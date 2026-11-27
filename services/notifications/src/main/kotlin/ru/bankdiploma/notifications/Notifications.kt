package ru.bankdiploma.notifications

import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.nio.charset.StandardCharsets.UTF_8
import java.security.MessageDigest
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant
import java.util.Base64
import java.util.UUID

data class TransferCommittedEvent(
    val eventId: UUID, val transferId: UUID, val sourceAccountId: UUID, val destinationAccountId: UUID,
    val amountMinor: Long, val currency: String, val eventType: String, val eventVersion: Int,
    val recordedAt: Instant, val recipients: List<String>,
)
data class DeliveryAck(val eventId: UUID, val status: String = "ACCEPTED")
data class NotificationView(
    val id: UUID, val transferId: UUID, val amountMinor: Long, val currency: String,
    val recordedAt: Instant, val receivedAt: Instant, val readAt: Instant?,
)
data class NotificationPage(val items: List<NotificationView>, val nextCursor: String?)
data class ApiError(val code: String, val attemptId: UUID)
class NotificationFailure(val code: String, val status: Int) : RuntimeException(code)

@Service
class Notifications(private val jdbc: JdbcTemplate, private val mapper: ObjectMapper, manager: PlatformTransactionManager) {
    private val transaction = TransactionTemplate(manager).apply { timeout = 5 }

    fun accept(event: TransferCommittedEvent): DeliveryAck {
        if (event.eventType != "TransferCommitted" || event.eventVersion != 1 || event.currency != "RUB" ||
            event.amountMinor !in 1..9_000_000_000_000_000L || event.sourceAccountId == event.destinationAccountId ||
            event.recipients.size !in 1..2 || event.recipients.distinct().size != event.recipients.size ||
            event.recipients.any { it.isBlank() || it.length > 255 }) throw NotificationFailure("INVALID_EVENT", 400)
        val payload = mapper.writeValueAsString(event.copy(recipients = event.recipients.sorted()))
        val fingerprint = MessageDigest.getInstance("SHA-256").digest(payload.toByteArray(UTF_8)).joinToString("") { "%02x".format(it) }
        transaction.executeWithoutResult {
            val inserted = jdbc.update("INSERT INTO received_event(event_id, fingerprint, payload) VALUES (?, ?, CAST(? AS jsonb)) ON CONFLICT DO NOTHING",
                event.eventId, fingerprint, payload)
            if (inserted == 0) {
                val previous = jdbc.queryForObject("SELECT fingerprint FROM received_event WHERE event_id = ?", String::class.java, event.eventId)
                if (previous != fingerprint) throw NotificationFailure("EVENT_CONFLICT", 409)
            } else for (subject in event.recipients) {
                jdbc.update("""INSERT INTO notification(id, event_id, recipient_subject, transfer_id, amount_minor, currency, recorded_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)""", UUID.randomUUID(), event.eventId, subject, event.transferId,
                    event.amountMinor, event.currency, Timestamp.from(event.recordedAt))
            }
        }
        // This acknowledgement is returned only after both records have committed.
        return DeliveryAck(event.eventId)
    }

    fun list(subject: String, limit: Int, cursor: String?): NotificationPage {
        if (limit !in 1..100) throw NotificationFailure("INVALID_QUERY", 400)
        val before = cursor?.let { decodeCursor(it) }
        val params = mutableListOf<Any>(subject)
        if (before != null) params.addAll(listOf(Timestamp.from(before.first), before.second))
        params.add(limit + 1)
        val rows = jdbc.query("""SELECT * FROM notification WHERE recipient_subject = ?
            ${if (before == null) "" else "AND (received_at, id) < (?, ?)"}
            ORDER BY received_at DESC, id DESC LIMIT ?""", { rs, _ -> view(rs) }, *params.toTypedArray())
        val items = rows.take(limit)
        val next = if (rows.size > limit) items.last().let {
            Base64.getUrlEncoder().withoutPadding().encodeToString("${it.receivedAt}|${it.id}".toByteArray(UTF_8))
        } else null
        return NotificationPage(items, next)
    }

    fun read(subject: String, id: UUID): NotificationView = jdbc.query(
        "UPDATE notification SET read_at = coalesce(read_at, clock_timestamp()) WHERE id = ? AND recipient_subject = ? RETURNING *",
        { rs, _ -> view(rs) }, id, subject,
    ).singleOrNull() ?: throw NotificationFailure("NOTIFICATION_NOT_FOUND", 404)

    private fun decodeCursor(cursor: String): Pair<Instant, UUID> = try {
        require(cursor.length <= 200)
        val parts = String(Base64.getUrlDecoder().decode(cursor), UTF_8).split('|')
        require(parts.size == 2)
        Instant.parse(parts[0]) to UUID.fromString(parts[1])
    } catch (_: Exception) { throw NotificationFailure("INVALID_QUERY", 400) }

    private fun view(rs: ResultSet) = NotificationView(
        rs.getObject("id", UUID::class.java), rs.getObject("transfer_id", UUID::class.java), rs.getLong("amount_minor"),
        rs.getString("currency"), rs.getTimestamp("recorded_at").toInstant(), rs.getTimestamp("received_at").toInstant(),
        rs.getTimestamp("read_at")?.toInstant(),
    )
}
