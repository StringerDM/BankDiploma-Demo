package ru.bankdiploma.core

import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.nio.charset.StandardCharsets.UTF_8
import java.security.MessageDigest
import java.sql.SQLException
import java.time.Instant
import java.util.Base64
import java.util.UUID

@Service
class BankingService(
    private val repository: BankingRepository,
    private val audit: Audit,
    transactionManager: PlatformTransactionManager,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val transaction = TransactionTemplate(transactionManager).apply {
        isolationLevel = TransactionDefinition.ISOLATION_READ_COMMITTED
        timeout = 10
    }

    fun transfer(subject: String, request: TransferRequest, attemptId: UUID): TransferResult {
        try {
            // Retry only a DB-confirmed deadlock/serialization rollback, never an
            // arbitrary connection failure (the outcome of COMMIT can be unknown).
            for (attempt in 1..3) {
                try {
                    return transaction.execute {
                        val clientId = repository.client(subject)
                        val fingerprint = fingerprint(request)
                        val transferId = UUID.randomUUID()
                        if (!repository.reserve(clientId, request, fingerprint, transferId)) {
                            val saved = checkNotNull(repository.result(clientId, request.clientKey))
                            val previous = saved.result
                            if (saved.fingerprint != fingerprint || previous.sourceAccountId != request.sourceAccountId ||
                                previous.destinationAccountId != request.destinationAccountId || previous.amountMinor != request.amountMinor) {
                                throw BankFailure("KEY_CONFLICT", 409, request.clientKey)
                            }
                            return@execute previous
                        }
                        if (request.amountMinor !in 1..MAX_MONEY) reject("INVALID_AMOUNT", request)
                        if (request.sourceAccountId == request.destinationAccountId) reject("SAME_ACCOUNT", request)
                        val accounts = repository.lockAccounts(request.sourceAccountId, request.destinationAccountId)
                        val source = accounts.find { it.id == request.sourceAccountId }
                        val destination = accounts.find { it.id == request.destinationAccountId }
                        if (source == null || source.ownerId != clientId) throw BankFailure("SOURCE_ACCESS_DENIED", 403, request.clientKey)
                        if (destination == null) reject("DESTINATION_NOT_FOUND", request)
                        if (source.status != "ACTIVE" || destination.status != "ACTIVE") reject("ACCOUNT_BLOCKED", request)
                        if (source.balance < request.amountMinor) reject("INSUFFICIENT_FUNDS", request)
                        if (destination.balance > MAX_MONEY - request.amountMinor) reject("BALANCE_LIMIT", request)
                        repository.writeTransfer(clientId, request, transferId)
                    }!!
                } catch (failure: Exception) {
                    if (attempt == 3 || !confirmedRetryableRollback(failure)) throw failure
                }
            }
            error("Retry loop exhausted")
        } catch (failure: Exception) {
            // TransactionTemplate has completed rollback before the independent audit.
            val code = if (failure is BankFailure) failure.code else "PROCESSING_FAILED"
            audit.record(attemptId, subject, "TRANSFER", request.sourceAccountId, code)
            if (failure is BankFailure) throw failure
            logger.error("Transfer outcome unresolved: attempt={} type={}", attemptId, failure.javaClass.simpleName)
            throw BankFailure("PROCESSING_FAILED", 500, request.clientKey)
        }
    }

    fun accounts(subject: String) = repository.accounts(repository.client(subject))

    fun recipient(subject: String, reference: String): RecipientView {
        repository.client(subject)
        if (!reference.matches(Regex("[A-Z0-9-]{3,40}"))) throw BankFailure("INVALID_RECIPIENT_REFERENCE", 400)
        return repository.recipient(reference) ?: throw BankFailure("RECIPIENT_NOT_FOUND", 404)
    }

    fun result(subject: String, key: UUID) = repository.result(repository.client(subject), key)?.result
        ?: throw BankFailure("RESULT_NOT_FOUND", 404, key)

    fun detail(subject: String, transferId: UUID) = repository.detail(repository.client(subject), transferId)
        ?: throw BankFailure("TRANSFER_NOT_FOUND", 404)

    fun history(subject: String, accountId: UUID, from: Instant, to: Instant, limit: Int, cursor: String?): HistoryPage {
        if (limit !in 1..100 || from >= to) throw BankFailure("INVALID_HISTORY_QUERY", 400)
        val before = cursor?.let { decodeCursor(it) }
        val rows = repository.history(repository.client(subject), accountId, from, to, limit, before)
        val items = rows.take(limit)
        val nextCursor = if (rows.size > limit) items.last().let {
            Base64.getUrlEncoder().withoutPadding().encodeToString("${it.recordedAt}|${it.entryId}".toByteArray(UTF_8))
        } else null
        return HistoryPage(items, nextCursor)
    }

    private fun decodeCursor(cursor: String): Pair<Instant, UUID> = try {
        require(cursor.length <= 200)
        val parts = String(Base64.getUrlDecoder().decode(cursor), UTF_8).split('|')
        require(parts.size == 2)
        Instant.parse(parts[0]) to UUID.fromString(parts[1])
    } catch (_: Exception) { throw BankFailure("INVALID_HISTORY_QUERY", 400) }

    private fun fingerprint(request: TransferRequest): String {
        val canonical = "v1|${request.sourceAccountId}|${request.destinationAccountId}|${request.amountMinor}|RUB"
        return MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray(UTF_8)).joinToString("") { "%02x".format(it) }
    }

    private fun reject(code: String, request: TransferRequest): Nothing = throw BankFailure(code, 422, request.clientKey)

    private fun confirmedRetryableRollback(failure: Throwable): Boolean =
        generateSequence(failure) { it.cause }.filterIsInstance<SQLException>().any { it.sqlState in setOf("40P01", "40001") }
}
