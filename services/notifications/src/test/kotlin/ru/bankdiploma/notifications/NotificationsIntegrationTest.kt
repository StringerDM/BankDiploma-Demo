package ru.bankdiploma.notifications

import com.fasterxml.jackson.databind.ObjectMapper
import com.nimbusds.jose.*
import com.nimbusds.jose.crypto.RSASSASigner
import com.nimbusds.jose.jwk.JWKSet
import com.nimbusds.jose.jwk.RSAKey
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator
import com.nimbusds.jwt.JWTClaimsSet
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.*
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*
import org.testcontainers.containers.PostgreSQLContainer
import org.testcontainers.junit.jupiter.Container
import org.testcontainers.junit.jupiter.Testcontainers
import java.net.InetSocketAddress
import java.time.Instant
import java.util.Date
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@SpringBootTest
@AutoConfigureMockMvc
@Testcontainers
class NotificationsIntegrationTest {
    @Autowired lateinit var notifications: Notifications
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var http: MockMvc
    @Autowired lateinit var mapper: ObjectMapper

    companion object {
        private val secret = "notification-test-secret-32-characters"
        private val key = RSAKeyGenerator(2048).keyID("notifications-test").generate()
        private val wrongKey = RSAKeyGenerator(2048).keyID("wrong-key").generate()
        private val keys = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/jwks") { exchange ->
                val bytes = JWKSet(key.toPublicJWK()).toString().toByteArray()
                exchange.responseHeaders.add("Content-Type", "application/json")
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }; start()
        }
        private val issuer = "http://127.0.0.1:${keys.address.port}/issuer"
        @Container @JvmField val postgres = PostgreSQLContainer<Nothing>("postgres:17.9-alpine").apply {
            withCreateContainerCmdModifier { it.hostConfig!!.withMemory(192L*1024*1024).withMemorySwap(192L*1024*1024).withNanoCPUs(500_000_000L) }
        }
        @DynamicPropertySource @JvmStatic fun properties(registry: DynamicPropertyRegistry) {
            registry.add("spring.datasource.url") { postgres.jdbcUrl }
            registry.add("spring.datasource.username") { postgres.username }
            registry.add("spring.datasource.password") { postgres.password }
            registry.add("notifications.delivery-token") { secret }
            registry.add("notifications.security.issuer") { issuer }
            registry.add("notifications.security.jwk-set-uri") { "http://127.0.0.1:${keys.address.port}/jwks" }
        }
        @AfterAll @JvmStatic fun stop() { keys.stop(0) }
    }

    @BeforeEach fun clear() {
        jdbc.execute("DROP TRIGGER IF EXISTS injected_failure ON notification")
        jdbc.execute("DROP FUNCTION IF EXISTS fail_notification()")
        jdbc.execute("TRUNCATE notification, received_event, audit_event CASCADE")
    }

    @Test fun `accept commits both recipients and replay preserves read state`() {
        val event = event()
        assertThat(notifications.accept(event)).isEqualTo(DeliveryAck(event.eventId))
        val item = notifications.list("alice", 20, null).items.single()
        val read = notifications.read("alice", item.id)
        assertThat(read.readAt).isNotNull()
        repeat(3) { notifications.accept(event.copy(recipients = event.recipients.reversed())) }
        assertThat(count("received_event")).isEqualTo(1)
        assertThat(count("notification")).isEqualTo(2)
        assertThat(notifications.list("alice", 20, null).items.single()).isEqualTo(read)
        assertThat(notifications.list("bob", 20, null).items.single().transferId).isEqualTo(event.transferId)
        assertThat(notifications.list("charlie", 20, null).items).isEmpty()
    }

    @Test fun `simultaneous copies create exactly one notification per recipient`() {
        val event = event()
        val pool = Executors.newFixedThreadPool(8)
        try {
            val futures = (1..16).map { pool.submit(Callable { notifications.accept(event) }) }
            assertThat(futures.map { it.get(15, TimeUnit.SECONDS) }.distinct()).containsExactly(DeliveryAck(event.eventId))
        } finally { pool.shutdownNow() }
        assertThat(count("received_event")).isEqualTo(1)
        assertThat(count("notification")).isEqualTo(2)
    }

    @Test fun `own transfer has one recipient and conflicting replay is rejected`() {
        val event = event().copy(recipients = listOf("alice"))
        notifications.accept(event)
        assertThat(count("notification")).isEqualTo(1)
        for (changed in listOf(event.copy(amountMinor = 1), event.copy(transferId = UUID.randomUUID()), event.copy(recipients = listOf("bob")))) {
            assertThatThrownBy { notifications.accept(changed) }.isInstanceOfSatisfying(NotificationFailure::class.java) {
                assertThat(it.code).isEqualTo("EVENT_CONFLICT")
            }
        }
        assertThat(count("notification")).isEqualTo(1)
    }

    @Test fun `failure on second recipient rolls back inbox and all notifications`() {
        jdbc.execute("""CREATE FUNCTION fail_notification() RETURNS trigger LANGUAGE plpgsql AS ${'$'}${'$'}
            BEGIN IF NEW.recipient_subject = 'bob' THEN RAISE EXCEPTION 'controlled failure'; END IF; RETURN NEW; END; ${'$'}${'$'}""")
        jdbc.execute("CREATE TRIGGER injected_failure BEFORE INSERT ON notification FOR EACH ROW EXECUTE FUNCTION fail_notification()")
        val event = event()
        assertThatThrownBy { notifications.accept(event) }.isInstanceOf(Exception::class.java)
        assertThat(count("received_event")).isZero()
        assertThat(count("notification")).isZero()
        jdbc.execute("DROP TRIGGER injected_failure ON notification")
        notifications.accept(event)
        assertThat(count("received_event")).isEqualTo(1)
        assertThat(count("notification")).isEqualTo(2)
    }

    @Test fun `read is idempotent scoped to JWT subject and has no foreign identifier disclosure`() {
        notifications.accept(event())
        val alice = notifications.list("alice", 20, null).items.single()
        val denial = http.perform(post("/api/notifications/${alice.id}/read").header("Authorization", "Bearer ${token("bob")}"))
            .andReturn().response
        assertThat(denial.status).isEqualTo(404)
        assertThat(mapper.readTree(denial.contentAsString)["code"].asText()).isEqualTo("NOTIFICATION_NOT_FOUND")
        assertThat(notifications.list("alice", 20, null).items.single().readAt).isNull()
        val first = notifications.read("alice", alice.id)
        assertThat(notifications.read("alice", alice.id)).isEqualTo(first)
    }

    @Test fun `keyset pages contain all owned records exactly once`() {
        repeat(5) { notifications.accept(event()) }
        val ids = mutableListOf<UUID>()
        var cursor: String? = null
        do {
            val page = notifications.list("alice", 2, cursor)
            ids.addAll(page.items.map { it.id }); cursor = page.nextCursor
        } while (cursor != null)
        assertThat(ids).hasSize(5).doesNotHaveDuplicates()
        val foreign = notifications.list("charlie", 2, null)
        assertThat(foreign.items).isEmpty()
        assertThat(foreign.nextCursor).isNull()
    }

    @Test fun `invalid paging arguments return safe client errors`() {
        for (query in listOf("limit=0", "limit=101", "cursor=invalid", "limit=abc")) {
            val r = http.perform(get("/api/notifications?$query").header("Authorization", "Bearer ${token()}"))
                .andReturn().response
            assertThat(r.status).isEqualTo(400)
            assertThat(r.getHeader("X-Attempt-Id")).isNotBlank()
            assertThat(r.contentAsString).doesNotContain("Exception", "jdbc", secret)
        }
    }

    @ParameterizedTest
    @ValueSource(strings = ["expired", "wrong-audience", "missing-audience", "empty-audience", "wrong-issuer", "long-life", "future-iat", "missing-exp", "missing-iat", "missing-sub", "wrong-signature", "admin", "both-roles", "no-role"])
    fun `public API rejects invalid tokens and non-client roles`(kind: String) {
        val r = http.perform(get("/api/notifications").header("Authorization", "Bearer ${token(kind = kind)}")).andReturn().response
        val forbidden = kind in setOf("admin", "both-roles", "no-role")
        assertThat(r.status).isEqualTo(if (forbidden) 403 else 401)
        val body = mapper.readTree(r.contentAsString)
        assertThat(body["code"].asText()).isEqualTo(if (forbidden) "ACCESS_DENIED" else "UNAUTHENTICATED")
        assertThat(body["attemptId"].asText()).isEqualTo(r.getHeader("X-Attempt-Id"))
        assertThat(jdbc.queryForObject("SELECT result_code FROM audit_event WHERE attempt_id = ?", String::class.java,
            UUID.fromString(r.getHeader("X-Attempt-Id")))).isEqualTo(if (forbidden) "ACCESS_DENIED" else "UNAUTHENTICATED")
    }

    @Test fun `internal delivery requires its credential and external JWT cannot ingest`() {
        for (authorization in listOf("", "Bearer invalid", "Bearer ${token()}")) {
            assertThat(http.perform(post("/internal/events").header("Authorization", authorization)
                .contentType("application/json").content(mapper.writeValueAsString(event()))).andReturn().response.status).isEqualTo(401)
        }
        assertThat(http.perform(get("/api/notifications").header("Authorization", "Bearer $secret")).andReturn().response.status).isEqualTo(401)
        assertThat(count("received_event")).isZero()
        val event = event()
        val r = http.perform(post("/internal/events").header("Authorization", "Bearer $secret")
            .contentType("application/json").content(mapper.writeValueAsString(event))).andReturn().response
        assertThat(r.status).isEqualTo(200)
        assertThat(mapper.readTree(r.contentAsString)["eventId"].asText()).isEqualTo(event.eventId.toString())
        assertThat(count("notification")).isEqualTo(2)
    }

    @Test fun `event validation rejects unsupported versions bad amounts recipients and extra fields`() {
        val event = event()
        val invalid = listOf(event.copy(eventVersion = 2), event.copy(eventType = "Unknown"), event.copy(amountMinor = 0),
            event.copy(amountMinor = 9_000_000_000_000_001L), event.copy(currency = "USD"), event.copy(recipients = emptyList()),
            event.copy(recipients = listOf("alice", "alice")), event.copy(recipients = listOf(" ")))
        for (bad in invalid) assertThat(http.perform(post("/internal/events").header("Authorization", "Bearer $secret")
            .contentType("application/json").content(mapper.writeValueAsString(bad))).andReturn().response.status).isEqualTo(400)
        val extra = mapper.valueToTree<com.fasterxml.jackson.databind.node.ObjectNode>(event).put("balanceMinor", 123)
        assertThat(http.perform(post("/internal/events").header("Authorization", "Bearer $secret")
            .contentType("application/json").content(mapper.writeValueAsString(extra))).andReturn().response.status).isEqualTo(400)
        assertThat(count("received_event")).isZero()
    }

    private fun event() = TransferCommittedEvent(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID(),
        2500, "RUB", "TransferCommitted", 1, Instant.now(), listOf("alice", "bob"))
    private fun count(table: String) = jdbc.queryForObject("SELECT count(*) FROM $table", Long::class.java)!!
    private fun token(subject: String = "alice", kind: String = "valid"): String {
        val now = Instant.now()
        val issued = when (kind) { "expired" -> now.minusSeconds(120); "future-iat" -> now.plusSeconds(30); else -> now.minusSeconds(1) }
        val expires = if (kind == "long-life") now.plusSeconds(120) else issued.plusSeconds(60)
        val roles = when (kind) { "admin" -> listOf("ADMIN"); "both-roles" -> listOf("CLIENT", "ADMIN"); "no-role" -> emptyList(); else -> listOf("CLIENT") }
        val claims = JWTClaimsSet.Builder().issuer(if (kind == "wrong-issuer") "$issuer/wrong" else issuer)
            .claim("realm_access", mapOf("roles" to roles))
        if (kind != "missing-sub") claims.subject(subject)
        if (kind != "missing-iat") claims.issueTime(Date.from(issued))
        if (kind != "missing-exp") claims.expirationTime(Date.from(expires))
        if (kind !in setOf("missing-audience", "empty-audience")) claims.audience(if (kind == "wrong-audience") "banking-core" else "notifications")
        val payload = claims.build().toJSONObject().apply { if (kind == "empty-audience") put("aud", emptyList<String>()) }
        val signingKey: RSAKey = if (kind == "wrong-signature") wrongKey else key
        return JWSObject(JWSHeader.Builder(JWSAlgorithm.RS256).keyID(signingKey.keyID).build(), Payload(payload))
            .apply { sign(RSASSASigner(signingKey)) }.serialize()
    }
}
