package ru.bankdiploma.core

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant
import java.util.Base64
import java.util.UUID

enum class AccessStatus { ACTIVE, BLOCKED }
enum class AdminTarget { CLIENT, ACCOUNT }
data class AccessChange(val commandKey: UUID, val status: AccessStatus)
data class AdminAccount(val id: UUID, val reference: String, val status: String)
data class AdminClient(val id: UUID, val name: String, val status: String, val accounts: List<AdminAccount>)
data class AdminPage<T>(val items: List<T>, val nextCursor: String?)
data class AdminCommand(val id: UUID, val commandKey: UUID, val targetKind: AdminTarget, val targetId: UUID,
    val targetLabel: String?,
    val desiredStatus: AccessStatus, val status: String, val attempts: Int, val lastError: String?,
    val createdAt: Instant, val completedAt: Instant?)
data class AdminAudit(val id: UUID, val attemptId: UUID, val actor: String?, val action: String,
    val targetId: UUID?, val targetKind: AdminTarget?, val targetLabel: String?, val desiredStatus: AccessStatus?,
    val commandId: UUID?, val code: String, val recordedAt: Instant)

@Service
@ConditionalOnProperty(name = ["bank.admin.enabled"], havingValue = "true")
class Administration(private val jdbc: JdbcTemplate, manager: PlatformTransactionManager,
    private val identity: IdentityAdministration, private val audit: Audit) {
    private val tx = TransactionTemplate(manager).apply { timeout = 5 }

    fun clients(query: String, limit: Int, cursor: UUID?): AdminPage<AdminClient> {
        if (query.length > 100 || limit !in 1..100) throw BankFailure("INVALID_ADMIN_QUERY", 400)
        val arguments = mutableListOf<Any>(query)
        if (cursor != null) arguments.add(cursor)
        arguments.add(limit + 1)
        val rows = jdbc.query("""SELECT c.id, c.display_name, c.status FROM client c
            WHERE EXISTS(SELECT 1 FROM account a WHERE a.owner_id=c.id)
            AND position(lower(?) in lower(c.display_name)) > 0 ${if (cursor == null) "" else "AND c.id > ?"}
            ORDER BY c.id LIMIT ?""", { rs, _ ->
            Triple(rs.getObject("id", UUID::class.java), rs.getString("display_name"), rs.getString("status"))
        }, *arguments.toTypedArray())
        val items = rows.take(limit).map { (id, name, status) ->
            AdminClient(id, name, status, jdbc.query("SELECT id, display_reference, status FROM account WHERE owner_id=? ORDER BY id",
                { rs, _ -> AdminAccount(rs.getObject("id", UUID::class.java), rs.getString("display_reference"), rs.getString("status")) }, id))
        }
        return AdminPage(items, if (rows.size > limit) items.last().id.toString() else null)
    }

    fun change(actor: String, kind: AdminTarget, target: UUID, request: AccessChange, attempt: UUID): AdminCommand {
        try {
            val command = tx.execute {
                findByKey(actor, request.commandKey)?.let { existing ->
                    sameRequest(existing, kind, target, request.status); return@execute existing
                }
                val subjects = if (kind == AdminTarget.CLIENT) jdbc.query("""SELECT c.identity_subject FROM client c
                    WHERE c.id=? AND EXISTS(SELECT 1 FROM account a WHERE a.owner_id=c.id) FOR UPDATE OF c""",
                    { rs, _ -> rs.getString(1) }, target)
                else jdbc.query("SELECT id::text FROM account WHERE id=? FOR UPDATE", { rs, _ -> rs.getString(1) }, target)
                if (subjects.size != 1) throw BankFailure("ADMIN_TARGET_NOT_FOUND", 404)
                // The target lock serializes different keys and opposite commands.
                findByKey(actor, request.commandKey)?.let { existing ->
                    sameRequest(existing, kind, target, request.status); return@execute existing
                }
                if (jdbc.queryForObject("SELECT count(*) FROM admin_command WHERE target_kind=? AND target_id=? AND status='PENDING'",
                        Int::class.java, kind.name, target) != 0) throw BankFailure("ADMIN_COMMAND_PENDING", 409)
                val id = UUID.randomUUID()
                val complete = kind == AdminTarget.ACCOUNT
                val inserted = jdbc.update("""INSERT INTO admin_command(id, actor_subject, command_key, target_kind, target_id,
                    desired_status, identity_subject, status, completed_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${if (complete) "clock_timestamp()" else "NULL"})
                    ON CONFLICT(actor_subject, command_key) DO NOTHING""", id, actor, request.commandKey, kind.name,
                    target, request.status.name, if (kind == AdminTarget.CLIENT) subjects.single() else null, if (complete) "COMPLETE" else "PENDING")
                if (inserted == 0) return@execute checkNotNull(findByKey(actor, request.commandKey)).also {
                    sameRequest(it, kind, target, request.status)
                }
                if (kind == AdminTarget.ACCOUNT) jdbc.update("UPDATE account SET status=? WHERE id=?", request.status.name, target)
                else if (request.status == AccessStatus.BLOCKED) jdbc.update("UPDATE client SET status='BLOCKED' WHERE id=?", target)
                transition(id, actor, attempt, if (complete) "ACCOUNT_ACCESS_CHANGED" else "CLIENT_CHANGE_PENDING")
                command(id)
            }!!
            return if (command.status == "PENDING") resume(actor, command.id, attempt) else command
        } catch (failure: Exception) {
            audit.record(attempt, actor, "ADMIN_CHANGE", target, if (failure is BankFailure) failure.code else "PROCESSING_FAILED")
            throw failure
        }
    }

    fun resume(actor: String, id: UUID, attempt: UUID): AdminCommand {
        val lease = tx.execute {
            val rows = jdbc.query("""SELECT identity_subject, desired_status FROM admin_command
                WHERE id=? AND target_kind='CLIENT' AND status='PENDING'
                AND (leased_until IS NULL OR leased_until <= clock_timestamp()) FOR UPDATE SKIP LOCKED""",
                { rs, _ -> rs.getString(1) to (rs.getString(2) == "BLOCKED") }, id)
            rows.singleOrNull()?.let { (subject, blocked) ->
                val token = UUID.randomUUID()
                jdbc.update("""UPDATE admin_command SET lease_token=?, leased_until=clock_timestamp()+interval '20 seconds',
                    attempts=least(attempts::bigint+1,2147483647)::integer WHERE id=?""", token, id)
                transition(id, actor, attempt, "IDENTITY_CHANGE_STARTED")
                Triple(token, subject, blocked)
            }
        } ?: return command(id)
        try {
            identity.setBlocked(lease.second, lease.third)
            tx.executeWithoutResult {
                // Lock the target before the command: same order as initial change.
                val target = command(id).targetId
                jdbc.queryForObject("SELECT id FROM client WHERE id=? FOR UPDATE", UUID::class.java, target)
                val updated = jdbc.update("""UPDATE admin_command SET status='COMPLETE', completed_at=clock_timestamp(),
                    lease_token=NULL, leased_until=NULL, last_error=NULL WHERE id=? AND status='PENDING' AND lease_token=?""", id, lease.first)
                if (updated == 1) {
                    jdbc.update("UPDATE client SET status=? WHERE id=?", if (lease.third) "BLOCKED" else "ACTIVE", target)
                    transition(id, actor, attempt, if (lease.third) "CLIENT_BLOCK_CONFIRMED" else "CLIENT_UNBLOCK_CONFIRMED")
                }
            }
        } catch (failure: Exception) {
            val code = if (failure is IdentityFailure) failure.code else "ADMIN_PROCESSING_FAILED"
            tx.executeWithoutResult {
                val updated = jdbc.update("""UPDATE admin_command SET lease_token=NULL, leased_until=NULL, last_error=?
                    WHERE id=? AND status='PENDING' AND lease_token=?""", code, id, lease.first)
                if (updated == 1) transition(id, actor, attempt, code)
            }
        }
        return command(id)
    }

    fun command(id: UUID): AdminCommand = jdbc.query("SELECT * FROM admin_command WHERE id=?", { rs, _ -> mapCommand(rs) }, id)
        .singleOrNull() ?: throw BankFailure("ADMIN_COMMAND_NOT_FOUND", 404)

    fun result(actor: String, key: UUID): AdminCommand = findByKey(actor, key) ?: throw BankFailure("ADMIN_COMMAND_NOT_FOUND", 404)

    fun commands(limit: Int, cursor: String?): AdminPage<AdminCommand> {
        if (limit !in 1..100) throw BankFailure("INVALID_ADMIN_QUERY", 400)
        val before = cursor?.let { decode(it) }
        val args = mutableListOf<Any>()
        if (before != null) args.addAll(listOf(Timestamp.from(before.first), before.second))
        args.add(limit + 1)
        val rows = jdbc.query("SELECT * FROM admin_command ${if (before == null) "" else "WHERE (created_at,id) < (?,?)"} ORDER BY created_at DESC,id DESC LIMIT ?",
            { rs, _ -> mapCommand(rs) }, *args.toTypedArray())
        val items = rows.take(limit)
        return AdminPage(items, if (rows.size > limit) items.last().let { encode(it.createdAt, it.id) } else null)
    }

    fun events(limit: Int, cursor: String?): AdminPage<AdminAudit> {
        if (limit !in 1..100) throw BankFailure("INVALID_ADMIN_QUERY", 400)
        val before = cursor?.let { decode(it) }
        val args = mutableListOf<Any>()
        if (before != null) args.addAll(listOf(Timestamp.from(before.first), before.second))
        args.add(limit + 1)
        val rows = jdbc.query("""SELECT * FROM (
            SELECT attempt_id AS id, attempt_id, subject AS actor, action, object_id AS target_id,
                NULL::text AS target_kind, NULL::text AS desired_status,
                NULL::uuid AS command_id, result_code, recorded_at FROM audit_event
            UNION ALL
            SELECT e.id, e.attempt_id, e.actor_subject AS actor, 'ADMIN_'||c.target_kind AS action,
                c.target_id, c.target_kind, c.desired_status, e.command_id, e.result_code, e.recorded_at
                FROM admin_transition e JOIN admin_command c ON c.id=e.command_id
            ) events ${if (before == null) "" else "WHERE (recorded_at,id) < (?,?)"} ORDER BY recorded_at DESC,id DESC LIMIT ?""",
            { rs, _ -> AdminAudit(rs.getObject("id", UUID::class.java), rs.getObject("attempt_id", UUID::class.java), rs.getString("actor"),
                rs.getString("action"), rs.getObject("target_id", UUID::class.java),
                rs.getString("target_kind")?.let { AdminTarget.valueOf(it) },
                rs.getString("target_kind")?.let { targetLabel(AdminTarget.valueOf(it), rs.getObject("target_id", UUID::class.java)) },
                rs.getString("desired_status")?.let { AccessStatus.valueOf(it) }, rs.getObject("command_id", UUID::class.java),
                rs.getString("result_code"), rs.getTimestamp("recorded_at").toInstant()) }, *args.toTypedArray())
        val items = rows.take(limit)
        return AdminPage(items, if (rows.size > limit) items.last().let { encode(it.recordedAt, it.id) } else null)
    }

    private fun findByKey(actor: String, key: UUID) = jdbc.query("SELECT * FROM admin_command WHERE actor_subject=? AND command_key=?",
        { rs, _ -> mapCommand(rs) }, actor, key).singleOrNull()
    private fun sameRequest(c: AdminCommand, kind: AdminTarget, target: UUID, status: AccessStatus) {
        if (c.targetKind != kind || c.targetId != target || c.desiredStatus != status) throw BankFailure("ADMIN_KEY_CONFLICT", 409)
    }
    private fun transition(id: UUID, actor: String, attempt: UUID, code: String) {
        jdbc.update("INSERT INTO admin_transition(id,command_id,attempt_id,actor_subject,result_code) VALUES (?,?,?,?,?)",
            UUID.randomUUID(), id, attempt, actor, code)
    }
    private fun mapCommand(rs: ResultSet) = AdminCommand(rs.getObject("id", UUID::class.java), rs.getObject("command_key", UUID::class.java),
        AdminTarget.valueOf(rs.getString("target_kind")), rs.getObject("target_id", UUID::class.java),
        targetLabel(AdminTarget.valueOf(rs.getString("target_kind")), rs.getObject("target_id", UUID::class.java)), AccessStatus.valueOf(rs.getString("desired_status")),
        rs.getString("status"), rs.getInt("attempts"), rs.getString("last_error"), rs.getTimestamp("created_at").toInstant(), rs.getTimestamp("completed_at")?.toInstant())
    // Current safe designation, not a historical name or a previously stored state.
    // Resolve the persisted UUID independently of client search/pagination.
    private fun targetLabel(kind: AdminTarget, id: UUID): String? = jdbc.query(
        if (kind == AdminTarget.CLIENT) "SELECT display_name FROM client WHERE id=?"
        else "SELECT display_reference FROM account WHERE id=?", { rs, _ -> rs.getString(1) }, id).singleOrNull()
    private fun encode(at: Instant, id: UUID) = Base64.getUrlEncoder().withoutPadding().encodeToString("$at|$id".toByteArray(Charsets.UTF_8))
    private fun decode(value: String): Pair<Instant, UUID> = try {
        require(value.length <= 200)
        val parts = String(Base64.getUrlDecoder().decode(value), Charsets.UTF_8).split('|'); require(parts.size == 2)
        Instant.parse(parts[0]) to UUID.fromString(parts[1])
    } catch (_: Exception) { throw BankFailure("INVALID_ADMIN_QUERY", 400) }
}
