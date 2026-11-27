package ru.bankdiploma.core

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.context.annotation.Configuration
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.scheduling.annotation.EnableScheduling
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.UUID
import java.util.concurrent.TimeUnit

/** No remote call or notification failure participates in BankingService.transfer. */
@Component
@ConditionalOnProperty(name = ["bank.outbox.enabled"], havingValue = "true")
class OutboxRelay(
    private val jdbc: JdbcTemplate,
    transactionManager: PlatformTransactionManager,
    private val mapper: ObjectMapper,
    @Value("\${bank.outbox.url}") url: String,
    @param:Value("\${bank.outbox.token}") private val token: String,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val endpoint = URI.create(url)
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2))
        .followRedirects(HttpClient.Redirect.NEVER).build()
    private val tx = TransactionTemplate(transactionManager).apply {
        propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        timeout = 5
    }

    init { require(token.length >= 32); require(endpoint.scheme in setOf("http", "https")) }

    // Public for deterministic integration tests; all coordination lives in DB.
    fun dispatchOne(): Boolean {
        val lease = tx.execute {
            val rows = jdbc.query(
                """SELECT o.id, o.payload::text, o.event_type, o.event_version, t.recorded_at,
                          ca.identity_subject AS sender, cb.identity_subject AS receiver
                   FROM outbox_event o JOIN transfer t ON t.id = o.transfer_id
                   JOIN account a ON a.id = t.source_account_id JOIN client ca ON ca.id = a.owner_id
                   JOIN account b ON b.id = t.destination_account_id JOIN client cb ON cb.id = b.owner_id
                   WHERE o.delivery_status = 'PENDING' AND o.next_attempt_at <= clock_timestamp()
                   ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED""",
                { rs, _ ->
                    val event = mapper.readTree(rs.getString("payload")) as ObjectNode
                    event.put("eventType", rs.getString("event_type"))
                    event.put("eventVersion", rs.getInt("event_version"))
                    event.put("recordedAt", rs.getTimestamp("recorded_at").toInstant().toString())
                    val recipients = event.putArray("recipients")
                    listOf(rs.getString("sender"), rs.getString("receiver")).distinct().forEach { recipients.add(it) }
                    Lease(rs.getObject("id", UUID::class.java), UUID.randomUUID(), mapper.writeValueAsString(event))
                },
            )
            rows.singleOrNull()?.also {
                jdbc.update("""UPDATE outbox_event SET lease_token = ?,
                    attempts = CASE WHEN attempts < 2147483647 THEN attempts + 1 ELSE attempts END,
                    next_attempt_at = clock_timestamp() + interval '15 seconds' WHERE id = ?""", it.token, it.id)
            }
        } ?: return false

        var error = "DELIVERY_FAILED"
        try {
            val request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(4))
                .header("Authorization", "Bearer $token").header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(lease.body)).build()
            val pending = http.sendAsync(request, HttpResponse.BodyHandlers.ofString())
            val response = try { pending.get(4, TimeUnit.SECONDS) } finally { pending.cancel(true) }
            error = "HTTP_${response.statusCode()}"
            if (response.statusCode() == 200) {
                error = "INVALID_ACK"
                val ack = mapper.readTree(response.body())
                if (ack.path("eventId").asText() == lease.id.toString() && ack.path("status").asText() == "ACCEPTED") {
                    tx.executeWithoutResult {
                        jdbc.update("""UPDATE outbox_event SET delivery_status = 'DELIVERED', lease_token = NULL,
                            last_error = NULL WHERE id = ? AND lease_token = ? AND delivery_status = 'PENDING'""", lease.id, lease.token)
                    }
                    return true
                }
            }
        } catch (failure: Exception) {
            if (failure is InterruptedException) Thread.currentThread().interrupt()
            error = if (failure is java.util.concurrent.TimeoutException) "TIMEOUT" else "DELIVERY_FAILED"
        }
        tx.executeWithoutResult {
            jdbc.update("""UPDATE outbox_event SET lease_token = NULL, last_error = ?,
                next_attempt_at = clock_timestamp() + make_interval(secs =>
                    least(60, power(2, least(attempts - 1, 6)))::double precision)
                WHERE id = ? AND lease_token = ? AND delivery_status = 'PENDING'""", error, lease.id, lease.token)
        }
        logger.warn("Outbox pending: event={} code={}", lease.id, error)
        return false
    }

    private data class Lease(val id: UUID, val token: UUID, val body: String)
}

@Configuration
@EnableScheduling
@ConditionalOnProperty(name = ["bank.outbox.enabled"], havingValue = "true")
class OutboxScheduling

@Component
@ConditionalOnProperty(name = ["bank.outbox.enabled", "bank.outbox.schedule"], havingValue = "true", matchIfMissing = false)
class OutboxPoller(private val relay: OutboxRelay) {
    private val logger = LoggerFactory.getLogger(javaClass)
    @Scheduled(fixedDelayString = "\${bank.outbox.poll-ms:1000}")
    fun poll() {
        try { repeat(10) { if (!relay.dispatchOne()) return } }
        catch (failure: Exception) { logger.error("Outbox poll failed: type={}", failure.javaClass.simpleName) }
    }
}
