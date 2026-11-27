package ru.bankdiploma.core

import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import org.testcontainers.containers.PostgreSQLContainer
import org.testcontainers.junit.jupiter.Container
import org.testcontainers.junit.jupiter.Testcontainers
import java.net.InetSocketAddress
import java.time.Duration
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@SpringBootTest(properties = ["bank.outbox.enabled=true", "bank.outbox.schedule=false"])
@Testcontainers
class OutboxRelayIntegrationTest {
    @Autowired lateinit var relay: OutboxRelay
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var service: BankingService
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var manager: PlatformTransactionManager
    companion object {
        private val secret = "outbox-test-secret-with-at-least-32-characters"
        private val alice = UUID.randomUUID(); private val bob = UUID.randomUUID()
        private val a = UUID.randomUUID(); private val b = UUID.randomUUID(); private val own = UUID.randomUUID()
        private val deliveries = AtomicInteger()
        @Volatile private var mode = "success"
        @Volatile private var handler: (String) -> Unit = {}
        private var firstRequest = CountDownLatch(1)
        private var resumeFirst = CountDownLatch(1)
        private val executor = Executors.newCachedThreadPool()
        private val receiver = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            this.executor = OutboxRelayIntegrationTest.executor
            createContext("/internal/events") { exchange ->
                val body = exchange.requestBody.readAllBytes().toString(Charsets.UTF_8)
                val call = deliveries.incrementAndGet()
                handler(body)
                check(exchange.requestHeaders.getFirst("Authorization") == "Bearer $secret")
                val eventId = ObjectMapper().readTree(body)["eventId"].asText()
                if (mode == "stale" && call == 1) { firstRequest.countDown(); resumeFirst.await(3, TimeUnit.SECONDS) }
                if (mode == "body-timeout") {
                    exchange.sendResponseHeaders(200, 0); exchange.responseBody.write("{".toByteArray()); exchange.responseBody.flush()
                    Thread.sleep(5000); exchange.close(); return@createContext
                }
                val status = if (mode == "offline" || (mode == "stale" && call == 1)) 503 else 200
                val bytes = """{"eventId":"${if (mode == "bad-ack") UUID.randomUUID() else eventId}","status":"ACCEPTED"}""".toByteArray()
                exchange.sendResponseHeaders(status, bytes.size.toLong()); exchange.responseBody.use { it.write(bytes) }
            }; start()
        }
        @Container @JvmField val postgres = PostgreSQLContainer<Nothing>("postgres:17.9-alpine").apply {
            withCreateContainerCmdModifier { it.hostConfig!!.withMemory(192L*1024*1024).withMemorySwap(192L*1024*1024).withNanoCPUs(500_000_000L) }
        }
        @DynamicPropertySource @JvmStatic fun properties(registry: DynamicPropertyRegistry) {
            registry.add("spring.datasource.url") { postgres.jdbcUrl }; registry.add("spring.datasource.username") { postgres.username }
            registry.add("spring.datasource.password") { postgres.password }; registry.add("bank.outbox.token") { secret }
            registry.add("bank.outbox.url") { "http://127.0.0.1:${receiver.address.port}/internal/events" }
        }
        @AfterAll @JvmStatic fun stop() { receiver.stop(0); executor.shutdownNow() }
    }
    @BeforeEach fun clear() {
        handler = {}; mode = "success"; deliveries.set(0); firstRequest = CountDownLatch(1); resumeFirst = CountDownLatch(1)
        jdbc.execute("TRUNCATE audit_event, outbox_event, entry, request_result, transfer, account, client CASCADE")
        for ((id, subject) in listOf(alice to "alice", bob to "bob")) jdbc.update("INSERT INTO client VALUES (?, ?, ?, 'ACTIVE')", id, subject, subject)
        for ((id, owner) in listOf(a to alice, b to bob, own to alice)) jdbc.update(
            "INSERT INTO account(id, owner_id, currency, status, opening_balance_minor, balance_minor) VALUES (?, ?, 'RUB', 'ACTIVE', 100000, 100000)", id, owner)
    }

    @Test fun `acknowledgement marks delivery without money locks or changes`() {
        val result = transfer()
        handler = { body ->
            val json = mapper.readTree(body)
            assertThat(json["transferId"].asText()).isEqualTo(result.transferId.toString())
            assertThat(json["recipients"].map { it.asText() }).containsExactly("alice", "bob")
            assertThat(json["eventVersion"].asInt()).isEqualTo(1)
            // A different connection can lock the outbox row during the HTTP call.
            jdbc.queryForObject("SELECT id FROM outbox_event FOR UPDATE NOWAIT", UUID::class.java)
        }
        assertThat(relay.dispatchOne()).isTrue()
        assertThat(status()).isEqualTo("DELIVERED")
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(deliveries.get()).isEqualTo(1)
        assertMoneyIntegrity(1)
    }
    @Test fun `unavailable receiver preserves success schedules retry and later delivers`() {
        val result = transfer(); mode = "offline"
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(status()).isEqualTo("PENDING")
        assertThat(jdbc.queryForObject("SELECT next_attempt_at > clock_timestamp() FROM outbox_event", Boolean::class.java)).isTrue()
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(deliveries.get()).isEqualTo(1)
        assertThat(service.detail("alice", result.transferId)).isEqualTo(result)
        due(); mode = "success"
        assertThat(relay.dispatchOne()).isTrue()
        assertThat(jdbc.queryForObject("SELECT attempts FROM outbox_event", Int::class.java)).isEqualTo(2)
        assertMoneyIntegrity(1)
    }
    @Test fun `invalid acknowledgement cannot mark an event delivered`() {
        transfer(); mode = "bad-ack"
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(status()).isEqualTo("PENDING")
        assertThat(jdbc.queryForObject("SELECT last_error FROM outbox_event", String::class.java)).isEqualTo("INVALID_ACK")
        due(); mode = "success"; assertThat(relay.dispatchOne()).isTrue()
        assertMoneyIntegrity(1)
    }
    @Test fun `expired lease is reclaimed and stale worker cannot reschedule delivered event`() {
        transfer(); mode = "stale"
        val pool = Executors.newSingleThreadExecutor()
        try {
            val old = pool.submit(Callable { relay.dispatchOne() })
            assertThat(firstRequest.await(2, TimeUnit.SECONDS)).isTrue()
            due(); assertThat(relay.dispatchOne()).isTrue()
            resumeFirst.countDown(); assertThat(old.get(5, TimeUnit.SECONDS)).isFalse()
            assertThat(status()).isEqualTo("DELIVERED")
            assertThat(jdbc.queryForObject("SELECT last_error FROM outbox_event", String::class.java)).isNull()
        } finally { resumeFirst.countDown(); pool.shutdownNow() }
        assertMoneyIntegrity(1)
    }
    @Test fun `multiple workers claim distinct events`() {
        repeat(8) { transfer() }
        val pool = Executors.newFixedThreadPool(8)
        try { assertThat((1..8).map { pool.submit(Callable { relay.dispatchOne() }) }.map { it.get(10, TimeUnit.SECONDS) }).allMatch { it } }
        finally { pool.shutdownNow() }
        assertThat(deliveries.get()).isEqualTo(8)
        assertThat(jdbc.queryForObject("SELECT count(*) FROM outbox_event WHERE delivery_status='DELIVERED' AND attempts=1", Long::class.java)).isEqualTo(8)
        assertMoneyIntegrity(8)
    }
    @Test fun `uncommitted and rolled back money transactions cannot be delivered`() {
        val tx = TransactionTemplate(manager)
        val pool = Executors.newSingleThreadExecutor()
        try {
            tx.executeWithoutResult { state ->
                transfer()
                assertThat(pool.submit(Callable { relay.dispatchOne() }).get(5, TimeUnit.SECONDS)).isFalse()
                state.setRollbackOnly()
            }
        } finally { pool.shutdownNow() }
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(deliveries.get()).isZero()
        assertMoneyIntegrity(0)
    }
    @Test fun `stalling response body is bounded by the whole delivery deadline`() {
        transfer(); mode = "body-timeout"
        val start = Instant.now()
        assertThat(relay.dispatchOne()).isFalse()
        assertThat(Duration.between(start, Instant.now()).toMillis()).isLessThan(6000)
        assertThat(status()).isEqualTo("PENDING")
        assertMoneyIntegrity(1)
    }
    @Test fun `own-account transfer emits a single recipient`() {
        transfer(destination = own)
        handler = { body -> assertThat(mapper.readTree(body)["recipients"].map { it.asText() }).containsExactly("alice") }
        assertThat(relay.dispatchOne()).isTrue()
        assertMoneyIntegrity(1)
    }
    private fun transfer(destination: UUID = b) = service.transfer("alice", TransferRequest(UUID.randomUUID(), a, destination, 100), UUID.randomUUID())
    private fun status() = jdbc.queryForObject("SELECT delivery_status FROM outbox_event", String::class.java)
    private fun due() { jdbc.update("UPDATE outbox_event SET next_attempt_at=clock_timestamp() - interval '1 second'") }
    private fun assertMoneyIntegrity(transfers: Int) {
        for ((table, expected) in listOf("transfer" to transfers, "request_result" to transfers, "outbox_event" to transfers, "entry" to transfers*2))
            assertThat(jdbc.queryForObject("SELECT count(*) FROM $table", Long::class.java)).isEqualTo(expected.toLong())
        assertThat(jdbc.queryForObject("""SELECT count(*) FROM account a WHERE a.balance_minor <>
            a.opening_balance_minor + coalesce((SELECT sum(e.delta_minor) FROM entry e WHERE e.account_id = a.id),0)""", Long::class.java)).isZero()
        assertThat(jdbc.queryForObject("SELECT sum(balance_minor)-sum(opening_balance_minor) FROM account", Long::class.java)).isZero()
    }
}
