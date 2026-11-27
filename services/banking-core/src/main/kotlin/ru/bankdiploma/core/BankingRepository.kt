package ru.bankdiploma.core

import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Repository
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant
import java.util.UUID

@Repository
class BankingRepository(private val jdbc: JdbcTemplate) {
    fun client(subject: String): UUID {
        val rows = jdbc.query("SELECT id, status FROM client WHERE identity_subject = ?", { rs, _ ->
            rs.getObject("id", UUID::class.java) to rs.getString("status")
        }, subject)
        val (id, status) = rows.singleOrNull() ?: throw BankFailure("CLIENT_ACCESS_DENIED", 403)
        if (status != "ACTIVE") throw BankFailure("CLIENT_ACCESS_DENIED", 403)
        return id
    }

    fun accounts(clientId: UUID): List<AccountView> = jdbc.query(
        "SELECT id, display_reference, display_name, currency, status, balance_minor FROM account WHERE owner_id = ? ORDER BY id",
        { rs, _ -> AccountView(rs.uuid("id"), rs.getString("display_reference"), rs.getString("display_name"), rs.getString("currency"), rs.getString("status"), rs.getLong("balance_minor")) },
        clientId,
    )

    fun recipient(reference: String): RecipientView? = jdbc.query(
        "SELECT id, display_reference FROM account WHERE display_reference = ? AND status = 'ACTIVE'",
        { rs, _ -> RecipientView(rs.uuid("id"), rs.getString("display_reference")) }, reference,
    ).singleOrNull()

    fun requireOwnedAccount(clientId: UUID, accountId: UUID) {
        val count = jdbc.queryForObject("SELECT count(*) FROM account WHERE id = ? AND owner_id = ?", Long::class.java, accountId, clientId)
        if (count != 1L) throw BankFailure("ACCOUNT_NOT_FOUND", 404)
    }

    internal fun reserve(clientId: UUID, request: TransferRequest, fingerprint: String, transferId: UUID): Boolean =
        jdbc.update(
            """INSERT INTO request_result(initiator_id, client_key, request_fingerprint, transfer_id)
               VALUES (?, ?, ?, ?) ON CONFLICT (initiator_id, client_key) DO NOTHING""",
            clientId, request.clientKey, fingerprint, transferId,
        ) == 1

    internal fun result(clientId: UUID, key: UUID): StoredResult? = jdbc.query(
        """SELECT t.*, r.client_key, r.request_fingerprint FROM request_result r
           JOIN transfer t ON t.id = r.transfer_id WHERE r.initiator_id = ? AND r.client_key = ?""",
        { rs, _ -> StoredResult(mapResult(rs), rs.getString("request_fingerprint")) }, clientId, key,
    ).singleOrNull()

    fun detail(clientId: UUID, transferId: UUID): TransferResult? = jdbc.query(
        """SELECT t.*, r.client_key FROM transfer t JOIN request_result r ON r.transfer_id = t.id
           JOIN account a ON a.id = t.source_account_id JOIN account b ON b.id = t.destination_account_id
           WHERE t.id = ? AND (a.owner_id = ? OR b.owner_id = ?)""",
        { rs, _ -> mapResult(rs) }, transferId, clientId, clientId,
    ).singleOrNull()

    internal fun lockAccounts(source: UUID, destination: UUID): List<Account> = jdbc.query(
        "SELECT id, owner_id, status, balance_minor FROM account WHERE id IN (?, ?) ORDER BY id FOR UPDATE",
        { rs, _ -> Account(rs.uuid("id"), rs.uuid("owner_id"), rs.getString("status"), rs.getLong("balance_minor")) },
        source, destination,
    )

    internal fun writeTransfer(clientId: UUID, request: TransferRequest, transferId: UUID): TransferResult {
        jdbc.update("UPDATE account SET balance_minor = balance_minor - ? WHERE id = ?", request.amountMinor, request.sourceAccountId)
        jdbc.update("UPDATE account SET balance_minor = balance_minor + ? WHERE id = ?", request.amountMinor, request.destinationAccountId)
        val recordedAt = jdbc.queryForObject(
            """INSERT INTO transfer(id, initiator_id, source_account_id, destination_account_id, amount_minor, currency)
               VALUES (?, ?, ?, ?, ?, 'RUB') RETURNING recorded_at""", Timestamp::class.java,
            transferId, clientId, request.sourceAccountId, request.destinationAccountId, request.amountMinor,
        )!!.toInstant()
        for ((account, delta) in listOf(request.sourceAccountId to -request.amountMinor, request.destinationAccountId to request.amountMinor)) {
            jdbc.update(
                "INSERT INTO entry(id, transfer_id, account_id, delta_minor, recorded_at) VALUES (?, ?, ?, ?, ?)",
                UUID.randomUUID(), transferId, account, delta, Timestamp.from(recordedAt),
            )
        }
        val eventId = UUID.randomUUID()
        jdbc.update(
            """INSERT INTO outbox_event(id, transfer_id, event_type, event_version, payload)
               VALUES (?, ?, 'TransferCommitted', 1, jsonb_build_object(
                   'eventId', CAST(? AS text), 'transferId', CAST(? AS text),
                   'sourceAccountId', CAST(? AS text), 'destinationAccountId', CAST(? AS text),
                   'amountMinor', CAST(? AS bigint), 'currency', 'RUB'))""",
            eventId, transferId, eventId, transferId, request.sourceAccountId, request.destinationAccountId, request.amountMinor,
        )
        return TransferResult(transferId, request.clientKey, request.sourceAccountId, request.destinationAccountId, request.amountMinor, "RUB", recordedAt)
    }

    fun history(clientId: UUID, accountId: UUID, from: Instant, to: Instant, limit: Int, before: Pair<Instant, UUID>?): List<HistoryEntry> {
        requireOwnedAccount(clientId, accountId)
        val cursorClause = if (before == null) "" else "AND (e.recorded_at, e.id) < (?, ?)"
        val arguments = mutableListOf<Any>(accountId, Timestamp.from(from), Timestamp.from(to))
        if (before != null) arguments.addAll(listOf(Timestamp.from(before.first), before.second))
        arguments.add(limit + 1)
        return jdbc.query(
            """SELECT e.*, t.currency, c.id AS counterparty, c.display_reference AS counterparty_reference
               FROM entry e JOIN transfer t ON t.id = e.transfer_id
               JOIN account c ON c.id = CASE WHEN e.delta_minor < 0 THEN t.destination_account_id ELSE t.source_account_id END
               WHERE e.account_id = ? AND e.recorded_at >= ? AND e.recorded_at < ? $cursorClause
               ORDER BY e.recorded_at DESC, e.id DESC LIMIT ?""",
            { rs, _ -> HistoryEntry(rs.uuid("id"), rs.uuid("transfer_id"), rs.uuid("counterparty"), rs.getString("counterparty_reference"), rs.getLong("delta_minor"), rs.getString("currency"), rs.getTimestamp("recorded_at").toInstant()) },
            *arguments.toTypedArray(),
        )
    }

    private fun mapResult(rs: ResultSet) = TransferResult(
        rs.uuid("id"), rs.uuid("client_key"), rs.uuid("source_account_id"), rs.uuid("destination_account_id"),
        rs.getLong("amount_minor"), rs.getString("currency"), rs.getTimestamp("recorded_at").toInstant(),
    )

    private fun ResultSet.uuid(name: String): UUID = getObject(name, UUID::class.java)
}
