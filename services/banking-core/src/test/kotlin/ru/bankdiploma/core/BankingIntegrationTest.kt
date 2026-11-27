package ru.bankdiploma.core

import com.fasterxml.jackson.databind.ObjectMapper
import com.nimbusds.jose.JWSAlgorithm
import com.nimbusds.jose.JWSHeader
import com.nimbusds.jose.JWSObject
import com.nimbusds.jose.Payload
import com.nimbusds.jose.crypto.RSASSASigner
import com.nimbusds.jose.jwk.JWKSet
import com.nimbusds.jose.jwk.RSAKey
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator
import com.nimbusds.jwt.JWTClaimsSet
import com.nimbusds.jwt.SignedJWT
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put
import org.springframework.test.web.servlet.result.MockMvcResultMatchers.status
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import org.testcontainers.containers.PostgreSQLContainer
import org.testcontainers.junit.jupiter.Container
import org.testcontainers.junit.jupiter.Testcontainers
import java.net.InetSocketAddress
import java.time.Instant
import java.util.Date
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@SpringBootTest
@AutoConfigureMockMvc
@Testcontainers
class BankingIntegrationTest {
    @Autowired lateinit var service: BankingService
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var http: MockMvc
    @Autowired lateinit var mapper: ObjectMapper
    @Autowired lateinit var transactionManager: PlatformTransactionManager

    companion object {
        private val alice = UUID.fromString("10000000-0000-0000-0000-000000000001")
        private val bob = UUID.fromString("10000000-0000-0000-0000-000000000002")
        private val charlie = UUID.fromString("10000000-0000-0000-0000-000000000003")
        private val accountA = UUID.fromString("20000000-0000-0000-0000-000000000001")
        private val accountB = UUID.fromString("20000000-0000-0000-0000-000000000002")
        private val accountC = UUID.fromString("20000000-0000-0000-0000-000000000003")
        private val signingKey = RSAKeyGenerator(2048).keyID("integration-test").generate()
        private val keys = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/jwks") { exchange ->
                val content = JWKSet(signingKey.toPublicJWK()).toString().toByteArray()
                exchange.responseHeaders.add("Content-Type", "application/json")
                exchange.sendResponseHeaders(200, content.size.toLong())
                exchange.responseBody.use { it.write(content) }
            }
            start()
        }
        private val issuer = "http://127.0.0.1:${keys.address.port}/test-issuer"

        @Container @JvmField
        val postgres = PostgreSQLContainer<Nothing>("postgres:17.9-alpine").apply {
            withCreateContainerCmdModifier { it.hostConfig!!.withMemory(192L*1024*1024).withMemorySwap(192L*1024*1024).withNanoCPUs(500_000_000L) }
        }

        @DynamicPropertySource @JvmStatic
        fun properties(registry: DynamicPropertyRegistry) {
            registry.add("spring.datasource.url") { postgres.jdbcUrl }
            registry.add("spring.datasource.username") { postgres.username }
            registry.add("spring.datasource.password") { postgres.password }
            registry.add("bank.security.issuer") { issuer }
            registry.add("bank.security.jwk-set-uri") { "http://127.0.0.1:${keys.address.port}/jwks" }
            registry.add("bank.security.audience") { "banking-core" }
        }

        @AfterAll @JvmStatic
        fun stopKeys() { keys.stop(0) }
    }

    @BeforeEach
    fun seed() {
        // Only the disposable Testcontainers database is connected here.
        jdbc.execute("DROP TRIGGER IF EXISTS injected_failure ON entry")
        jdbc.execute("DROP FUNCTION IF EXISTS fail_entry()")
        jdbc.execute("DROP SEQUENCE IF EXISTS injected_attempt_counter")
        jdbc.execute("TRUNCATE audit_event, outbox_event, entry, request_result, transfer, account, client CASCADE")
        for ((id, subject) in listOf(alice to "alice", bob to "bob", charlie to "charlie")) {
            jdbc.update("INSERT INTO client VALUES (?, ?, ?, 'ACTIVE')", id, subject, "Synthetic $subject")
        }
        for ((id, owner) in listOf(accountA to alice, accountB to bob, accountC to charlie)) {
            jdbc.update("INSERT INTO account(id, owner_id, currency, status, opening_balance_minor, balance_minor) VALUES (?, ?, 'RUB', 'ACTIVE', 10000, 10000)", id, owner)
        }
    }

    @Test
    fun `transfer commits balances entries result and outbox together`() {
        val request = request(2500)
        val result = transfer(request)
        assertThat(result.status).isEqualTo("COMMITTED")
        assertThat(result.amountMinor).isEqualTo(2500)
        assertThat(balance(accountA)).isEqualTo(7500)
        assertThat(balance(accountB)).isEqualTo(12500)
        assertThat(count("transfer")).isEqualTo(1)
        assertThat(count("entry")).isEqualTo(2)
        assertThat(count("request_result")).isEqualTo(1)
        assertThat(count("outbox_event")).isEqualTo(1)
        assertThat(service.result("alice", request.clientKey)).isEqualTo(result)
        assertIntegrity()
    }

    @Test
    fun `sequential and simultaneous repeats return exactly one result`() {
        val request = request(1000)
        val results = parallel(8) { transfer(request) }
        assertThat(results.distinct()).hasSize(1)
        assertThat(transfer(request)).isEqualTo(results.first())
        assertThat(count("transfer")).isEqualTo(1)
        assertThat(count("entry")).isEqualTo(2)
        assertThat(count("request_result")).isEqualTo(1)
        assertThat(count("outbox_event")).isEqualTo(1)
        assertThat(balance(accountA)).isEqualTo(9000)
        assertIntegrity()
    }

    @Test
    fun `committed key rejects altered payload and survives account blocking`() {
        val request = request(1000)
        val original = transfer(request)
        expectFailure("KEY_CONFLICT") { transfer(request.copy(amountMinor = 1001)) }
        expectFailure("KEY_CONFLICT") { transfer(request.copy(amountMinor = 0)) }
        expectFailure("KEY_CONFLICT") { transfer(request.copy(destinationAccountId = accountC)) }
        expectFailure("KEY_CONFLICT") { transfer(request.copy(destinationAccountId = accountA)) }
        jdbc.update("UPDATE account SET status = 'BLOCKED' WHERE id = ?", accountA)
        assertThat(transfer(request)).isEqualTo(original)
        assertThat(count("transfer")).isEqualTo(1)
        assertThat(count("audit_event")).isEqualTo(4)
        assertIntegrity()
    }

    @Test
    fun `same key with concurrent different payloads has one winner`() {
        val key = UUID.randomUUID()
        val results = parallel(2) { index ->
            runCatching { transfer(request(1000 + index.toLong(), key)) }
        }
        assertThat(results.count { it.isSuccess }).isEqualTo(1)
        assertThat((results.single { it.isFailure }.exceptionOrNull() as BankFailure).code).isEqualTo("KEY_CONFLICT")
        assertThat(count("transfer")).isEqualTo(1)
        assertIntegrity()
    }

    @Test
    fun `concurrent distinct keys cannot overdraw an account`() {
        val results = parallel(8) { runCatching { transfer(request(3000)) } }
        assertThat(results.count { it.isSuccess }).isEqualTo(3)
        assertThat(results.filter { it.isFailure }.map { (it.exceptionOrNull() as BankFailure).code }).containsOnly("INSUFFICIENT_FUNDS")
        assertThat(balance(accountA)).isEqualTo(1000)
        assertThat(count("transfer")).isEqualTo(3)
        assertThat(count("audit_event")).isEqualTo(5)
        assertIntegrity()
    }

    @Test
    fun `opposite transfers acquire locks in a common order`() {
        parallel(8) { index ->
            if (index % 2 == 0) transfer(request(100))
            else service.transfer("bob", request(100).copy(sourceAccountId = accountB, destinationAccountId = accountA), UUID.randomUUID())
        }
        assertThat(balance(accountA)).isEqualTo(10000)
        assertThat(balance(accountB)).isEqualTo(10000)
        assertThat(count("transfer")).isEqualTo(8)
        assertIntegrity()
    }

    @ParameterizedTest
    @ValueSource(longs = [0, -1, 9_000_000_000_000_001, Long.MAX_VALUE])
    fun `invalid money amounts do not reserve a key`(amount: Long) {
        expectFailure("INVALID_AMOUNT") { transfer(request(amount)) }
        assertNoMoneyEffect()
        assertThat(count("audit_event")).isEqualTo(1)
    }

    @Test
    fun `same source and destination are rejected`() {
        expectFailure("SAME_ACCOUNT") { transfer(request(100).copy(destinationAccountId = accountA)) }
        assertNoMoneyEffect()
    }

    @Test
    fun `blocked or missing destination cannot receive money`() {
        jdbc.update("UPDATE account SET status = 'BLOCKED' WHERE id = ?", accountB)
        expectFailure("ACCOUNT_BLOCKED") { transfer(request(100)) }
        expectFailure("DESTINATION_NOT_FOUND") { transfer(request(100).copy(destinationAccountId = UUID.randomUUID())) }
        assertNoMoneyEffect()
    }

    @Test
    fun `destination balance ceiling prevents overflow`() {
        jdbc.update("UPDATE account SET balance_minor = ?, opening_balance_minor = ? WHERE id = ?", MAX_MONEY, MAX_MONEY, accountB)
        expectFailure("BALANCE_LIMIT") { transfer(request(1)) }
        assertThat(balance(accountA)).isEqualTo(10000)
        assertThat(balance(accountB)).isEqualTo(MAX_MONEY)
        assertThat(count("transfer")).isZero()
        assertIntegrity()
    }

    @Test
    fun `foreign source and blocked client cannot send money`() {
        expectFailure("SOURCE_ACCESS_DENIED") { service.transfer("bob", request(100), UUID.randomUUID()) }
        jdbc.update("UPDATE client SET status = 'BLOCKED' WHERE id = ?", alice)
        expectFailure("CLIENT_ACCESS_DENIED") { transfer(request(100)) }
        assertNoMoneyEffect()
        assertThat(count("audit_event")).isEqualTo(2)
    }

    @Test
    fun `business rejection rolls back reservation and keeps independent audit`() {
        val request = request(20000)
        val attemptId = UUID.randomUUID()
        expectFailure("INSUFFICIENT_FUNDS") { service.transfer("alice", request, attemptId) }
        assertNoMoneyEffect()
        assertThat(jdbc.queryForObject("SELECT result_code FROM audit_event WHERE attempt_id = ?", String::class.java, attemptId)).isEqualTo("INSUFFICIENT_FUNDS")
        expectFailure("RESULT_NOT_FOUND") { service.result("alice", request.clientKey) }
        assertThat(count("request_result")).isZero()
    }

    @Test
    fun `failure after balance updates rolls back everything and permits same key retry`() {
        jdbc.execute("""CREATE FUNCTION fail_entry() RETURNS trigger LANGUAGE plpgsql AS ${'$'}${'$'}
            BEGIN RAISE EXCEPTION 'injected test failure' USING ERRCODE = 'P0001'; END; ${'$'}${'$'}""")
        jdbc.execute("CREATE TRIGGER injected_failure BEFORE INSERT ON entry FOR EACH ROW EXECUTE FUNCTION fail_entry()")
        val request = request(1000)
        val attemptId = UUID.randomUUID()
        expectFailure("PROCESSING_FAILED") { service.transfer("alice", request, attemptId) }
        assertNoMoneyEffect()
        assertThat(jdbc.queryForObject("SELECT result_code FROM audit_event WHERE attempt_id = ?", String::class.java, attemptId)).isEqualTo("PROCESSING_FAILED")
        jdbc.execute("DROP TRIGGER injected_failure ON entry")
        assertThat(transfer(request).status).isEqualTo("COMMITTED")
        assertIntegrity()
    }

    @ParameterizedTest
    @ValueSource(strings = ["40P01", "40001"])
    fun `recognized SQLSTATE retries the entire rolled back transfer once`(sqlState: String) {
        injectEntryFailure(sqlState, failures = 1)
        val result = transfer(request(1000))
        assertThat(result.status).isEqualTo("COMMITTED")
        // One failed first entry, then two committed entries in the second try.
        assertThat(injectedEntryAttempts()).isEqualTo(3)
        assertThat(balance(accountA)).isEqualTo(9000)
        assertThat(balance(accountB)).isEqualTo(11000)
        assertThat(count("transfer")).isEqualTo(1)
        assertThat(count("audit_event")).isZero()
        assertIntegrity()
    }

    @ParameterizedTest
    @ValueSource(strings = ["40P01", "40001"])
    fun `recognized SQLSTATE stops after three rollbacks and audits once`(sqlState: String) {
        injectEntryFailure(sqlState, failures = 100)
        val response = http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}")
            .contentType("application/json").content(mapper.writeValueAsString(request(1000))))
            .andExpect(status().isInternalServerError).andReturn().response
        assertApiError(response, "PROCESSING_FAILED")
        assertThat(injectedEntryAttempts()).isEqualTo(3)
        assertThat(count("audit_event")).isEqualTo(1)
        assertNoMoneyEffect()
    }

    @Test
    fun `HTTP unrelated SQLSTATE does not retry or turn a technical failure into a client error`() {
        injectEntryFailure("P0001", failures = 100)
        val request = request(1000)
        val response = http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}")
            .contentType("application/json").content(mapper.writeValueAsString(request)))
            .andExpect(status().isInternalServerError).andReturn().response
        assertApiError(response, "PROCESSING_FAILED")
        assertThat(mapper.readTree(response.contentAsString)["clientKey"].asText()).isEqualTo(request.clientKey.toString())
        assertThat(injectedEntryAttempts()).isEqualTo(1)
        assertThat(count("audit_event")).isEqualTo(1)
        assertNoMoneyEffect()
    }

    @Test
    fun `waiting duplicate takes over the same key after the first transaction rolls back`() {
        injectEntryFailure("P0001", failures = 1)
        val request = request(250)
        val firstAttemptId = UUID.randomUUID()
        val executor = Executors.newFixedThreadPool(2)
        val connection = jdbc.dataSource!!.connection
        try {
            connection.autoCommit = false
            connection.prepareStatement("SELECT id FROM account WHERE id = ? FOR UPDATE").use {
                it.setObject(1, accountA)
                it.executeQuery().close()
            }
            val first = executor.submit(Callable { runCatching { service.transfer("alice", request, firstAttemptId) } })
            awaitWaitingQuery("SELECT id, owner_id, status, balance_minor FROM account%")
            val second = executor.submit(Callable { transfer(request) })
            awaitWaitingQuery("INSERT INTO request_result%")
            connection.commit()
            val firstFailure = first.get(15, TimeUnit.SECONDS).exceptionOrNull()
            assertThat(firstFailure).isInstanceOfSatisfying(BankFailure::class.java) { assertThat(it.code).isEqualTo("PROCESSING_FAILED") }
            val committed = second.get(15, TimeUnit.SECONDS)
            assertThat(service.result("alice", request.clientKey)).isEqualTo(committed)
            assertThat(transfer(request)).isEqualTo(committed)
            assertThat(injectedEntryAttempts()).isEqualTo(3)
            assertThat(balance(accountA)).isEqualTo(9750)
            assertThat(balance(accountB)).isEqualTo(10250)
            assertThat(count("transfer")).isEqualTo(1)
            assertThat(count("entry")).isEqualTo(2)
            assertThat(count("request_result")).isEqualTo(1)
            assertThat(count("outbox_event")).isEqualTo(1)
            assertThat(count("audit_event")).isEqualTo(1)
            assertThat(jdbc.queryForObject("SELECT result_code FROM audit_event WHERE attempt_id = ?", String::class.java, firstAttemptId))
                .isEqualTo("PROCESSING_FAILED")
            assertIntegrity()
        } finally {
            connection.rollback()
            connection.close()
            executor.shutdownNow()
            check(executor.awaitTermination(15, TimeUnit.SECONDS))
        }
    }

    @Test
    fun `deferred foreign key prevents committing an unfinished reservation`() {
        assertThatThrownBy {
            TransactionTemplate(transactionManager).executeWithoutResult {
                jdbc.update("INSERT INTO request_result VALUES (?, ?, ?, ?)", alice, UUID.randomUUID(), "a".repeat(64), UUID.randomUUID())
            }
        }.hasRootCauseInstanceOf(java.sql.SQLException::class.java)
        assertThat(count("request_result")).isZero()
        assertNoMoneyEffect()
    }

    @Test
    fun `P18 failed key succeeds after top up through another transfer`() {
        val request = request(12000)
        expectFailure("INSUFFICIENT_FUNDS") { transfer(request) }
        service.transfer("bob", request(5000).copy(sourceAccountId = accountB, destinationAccountId = accountA), UUID.randomUUID())
        val result = transfer(request)
        assertThat(result.clientKey).isEqualTo(request.clientKey)
        assertThat(balance(accountA)).isEqualTo(3000)
        assertThat(balance(accountB)).isEqualTo(17000)
        assertThat(count("transfer")).isEqualTo(2)
        assertThat(transfer(request)).isEqualTo(result)
        assertIntegrity()
    }

    @Test
    fun `keys and result lookup are scoped to the initiator`() {
        val request = request(100)
        val result = transfer(request)
        expectFailure("RESULT_NOT_FOUND") { service.result("bob", request.clientKey) }
        val other = service.transfer("bob", request.copy(sourceAccountId = accountB, destinationAccountId = accountA), UUID.randomUUID())
        assertThat(other.transferId).isNotEqualTo(result.transferId)
        assertThat(service.result("bob", request.clientKey)).isEqualTo(other)
        assertThat(count("request_result")).isEqualTo(2)
        assertIntegrity()
    }

    @Test
    fun `not found during an in flight transfer is followed by its committed result`() {
        val request = request(250)
        val executor = Executors.newSingleThreadExecutor()
        val connection = jdbc.dataSource!!.connection
        try {
            connection.autoCommit = false
            connection.prepareStatement("SELECT id FROM account WHERE id = ? FOR UPDATE").use {
                it.setObject(1, accountA)
                it.executeQuery().close()
            }
            val pending = executor.submit(Callable { transfer(request) })
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            var waiting = false
            while (System.nanoTime() < deadline) {
                waiting = jdbc.queryForObject("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE 'SELECT id, owner_id, status, balance_minor FROM account%')""", Boolean::class.java)!!
                if (waiting) break
                Thread.sleep(10)
            }
            assertThat(waiting).describedAs("Transfer reached account lock with a pending reservation").isTrue()
            expectFailure("RESULT_NOT_FOUND") { service.result("alice", request.clientKey) }
            connection.commit()
            val result = pending.get(15, TimeUnit.SECONDS)
            assertThat(service.result("alice", request.clientKey)).isEqualTo(result)
            assertThat(transfer(request)).isEqualTo(result)
            assertIntegrity()
        } finally {
            connection.rollback()
            connection.close()
            executor.shutdownNow()
            check(executor.awaitTermination(15, TimeUnit.SECONDS))
        }
    }

    @Test
    fun `transfers between own accounts appear on both sides of history`() {
        jdbc.update("UPDATE account SET owner_id = ? WHERE id = ?", alice, accountC)
        val result = transfer(request(250).copy(destinationAccountId = accountC))
        assertThat(service.accounts("alice")).hasSize(2)
        val end = Instant.now().plusSeconds(10)
        val source = service.history("alice", accountA, Instant.EPOCH, end, 50, null).items.single()
        val destination = service.history("alice", accountC, Instant.EPOCH, end, 50, null).items.single()
        assertThat(source.transferId).isEqualTo(result.transferId)
        assertThat(destination.transferId).isEqualTo(result.transferId)
        assertThat(source.deltaMinor).isEqualTo(-250)
        assertThat(destination.deltaMinor).isEqualTo(250)
        assertIntegrity()
    }

    @Test
    fun `history is signed paged and filtered and hides other accounts`() {
        val outgoing = transfer(request(1000))
        val incoming = service.transfer("bob", request(300).copy(sourceAccountId = accountB, destinationAccountId = accountA), UUID.randomUUID())
        expectFailure("INSUFFICIENT_FUNDS") { transfer(request(99999)) }
        val all = service.history("alice", accountA, Instant.EPOCH, Instant.now().plusSeconds(10), 100, null)
        assertThat(all.items.map { it.deltaMinor }).containsExactly(300, -1000)
        assertThat(all.items.map { it.transferId }).containsExactly(incoming.transferId, outgoing.transferId)
        val first = service.history("alice", accountA, Instant.EPOCH, Instant.now().plusSeconds(10), 1, null)
        val second = service.history("alice", accountA, Instant.EPOCH, Instant.now().plusSeconds(10), 1, first.nextCursor)
        assertThat(first.items + second.items).isEqualTo(all.items)
        assertThat(second.nextCursor).isNull()
        val filtered = service.history("alice", accountA, outgoing.recordedAt, incoming.recordedAt, 50, null)
        assertThat(filtered.items.map { it.transferId }).containsExactly(outgoing.transferId)
        expectFailure("ACCOUNT_NOT_FOUND") { service.history("bob", accountA, Instant.EPOCH, Instant.now(), 50, null) }
        expectFailure("TRANSFER_NOT_FOUND") { service.detail("charlie", outgoing.transferId) }
        assertThat(service.detail("bob", outgoing.transferId)).isEqualTo(outgoing)
        assertIntegrity()
    }

    @Test
    fun `equal history timestamps have stable unique pagination`() {
        repeat(4) { transfer(request(100)) }
        jdbc.update("UPDATE entry SET recorded_at = '2026-01-01T00:00:00Z'")
        val pages = mutableListOf<HistoryEntry>()
        var cursor: String? = null
        do {
            val page = service.history("alice", accountA, Instant.EPOCH, Instant.parse("2030-01-01T00:00:00Z"), 1, cursor)
            pages.addAll(page.items)
            cursor = page.nextCursor
        } while (cursor != null)
        assertThat(pages).hasSize(4)
        assertThat(pages.map { it.entryId }.distinct()).hasSize(4)
    }

    @Test
    fun `malformed history query is rejected`() {
        expectFailure("INVALID_HISTORY_QUERY") { service.history("alice", accountA, Instant.EPOCH, Instant.now(), 101, null) }
        expectFailure("INVALID_HISTORY_QUERY") { service.history("alice", accountA, Instant.EPOCH, Instant.now(), 10, "not-a-cursor") }
        expectFailure("INVALID_HISTORY_QUERY") { service.history("alice", accountA, Instant.now(), Instant.EPOCH, 10, null) }
    }

    @Test
    fun `HTTP accepts signed JWT and returns only own accounts`() {
        val response = http.perform(get("/api/accounts").header("Authorization", "Bearer ${token()}"))
            .andExpect(status().isOk).andReturn().response
        val accounts = mapper.readTree(response.contentAsString)
        assertThat(accounts.size()).isEqualTo(1)
        assertThat(accounts[0]["id"].asText()).isEqualTo(accountA.toString())
        assertThat(response.getHeader("X-Attempt-Id")).isNotBlank()
        assertThat(accounts[0]["reference"].asText()).startsWith("D-")
        assertThat(accounts[0]["name"].asText()).isEqualTo("Счёт")
    }

    @Test
    fun `HTTP recipient lookup returns a server reference without another clients balance`() {
        jdbc.update("UPDATE account SET display_reference = 'B-001' WHERE id = ?", accountB)
        val response = http.perform(get("/api/recipients/B-001").header("Authorization", "Bearer ${token()}"))
            .andExpect(status().isOk).andReturn().response
        val recipient = mapper.readTree(response.contentAsString)
        assertThat(recipient.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("id", "reference")
        assertThat(recipient["id"].asText()).isEqualTo(accountB.toString())
        assertThat(recipient["reference"].asText()).isEqualTo("B-001")
        http.perform(get("/api/recipients/B-999").header("Authorization", "Bearer ${token()}" )).andExpect(status().isNotFound)
        http.perform(get("/api/recipients/B-001")).andExpect(status().isUnauthorized)
        http.perform(get("/api/recipients/B-001").header("Authorization", "Bearer ${token(roles=listOf("ADMIN"))}" )).andExpect(status().isForbidden)
        assertNoMoneyEffect()
    }

    @ParameterizedTest
    @ValueSource(strings = ["missing", "empty"])
    fun `HTTP missing or empty audience returns an audited authentication error`(audienceCase: String) {
        val accessToken = token(audience = null, emptyAudience = audienceCase == "empty")
        val payload = mapper.readTree(SignedJWT.parse(accessToken).payload.toString())
        assertThat(payload.has("aud")).isEqualTo(audienceCase == "empty")
        if (audienceCase == "empty") assertThat(payload["aud"].isArray && payload["aud"].isEmpty).isTrue()
        val response = http.perform(get("/api/accounts").header("Authorization", "Bearer $accessToken"))
            .andExpect(status().isUnauthorized).andReturn().response
        assertApiError(response, "UNAUTHENTICATED")
        assertThat(response.getHeader("WWW-Authenticate")).isEqualTo("Bearer")
        assertThat(count("audit_event")).isEqualTo(1)
        assertNoMoneyEffect()
    }

    @ParameterizedTest
    @ValueSource(strings = ["media-type", "method", "route", "accept"])
    fun `HTTP standard MVC errors keep their status headers and safe body`(scenario: String) {
        val (builder, expectedStatus, code) = when (scenario) {
            "media-type" -> Triple(post("/api/transfers").contentType("text/plain").content(mapper.writeValueAsString(request(100))), 415, "UNSUPPORTED_MEDIA_TYPE")
            "method" -> Triple(put("/api/transfers"), 405, "METHOD_NOT_ALLOWED")
            "route" -> Triple(get("/api/no-such-route"), 404, "ROUTE_NOT_FOUND")
            else -> Triple(get("/api/accounts").accept("text/plain"), 406, "NOT_ACCEPTABLE")
        }
        val response = http.perform(builder.header("Authorization", "Bearer ${token()}"))
            .andExpect(status().`is`(expectedStatus)).andReturn().response
        assertApiError(response, code)
        if (scenario == "method") assertThat(response.getHeader("Allow")?.split(',')?.map { it.trim() }).contains("POST")
        assertThat(count("audit_event")).isEqualTo(1)
        assertNoMoneyEffect()
    }

    @Test
    fun `HTTP rejects absent or invalid signature issuer audience expiry and excessive lifetime`() {
        http.perform(get("/api/accounts")).andExpect(status().isUnauthorized)
        val badKey = RSAKeyGenerator(2048).keyID("integration-test").generate()
        val invalid = listOf(
            token(key = badKey), token(tokenIssuer = "https://wrong.example"), token(audience = "different-service"),
            token(issuedAt = Instant.now().minusSeconds(70), expiresAt = Instant.now().minusSeconds(10)),
            token(expiresAt = Instant.now().plusSeconds(120)), token(roles = emptyList(), omitExpiry = true),
            token(issuedAt = Instant.now().plusSeconds(30), expiresAt = Instant.now().plusSeconds(60)),
        )
        invalid.forEach { http.perform(get("/api/accounts").header("Authorization", "Bearer $it")).andExpect(status().isUnauthorized) }
        assertThat(count("audit_event")).isEqualTo(8)
        assertNoMoneyEffect()
    }

    @Test
    fun `HTTP administrator cannot transfer even with CLIENT role`() {
        for (roles in listOf(listOf("ADMIN"), listOf("ADMIN", "CLIENT"), emptyList())) {
            http.perform(post("/api/transfers").header("Authorization", "Bearer ${token(roles = roles)}")
                .contentType("application/json").content(mapper.writeValueAsString(request(100))))
                .andExpect(status().isForbidden)
        }
        assertNoMoneyEffect()
        assertThat(count("audit_event")).isEqualTo(3)
    }

    @Test
    fun `HTTP rejects non integer amounts missing amounts and client supplied initiator`() {
        val valid = mapper.writeValueAsString(request(100))
        val invalid = listOf(
            valid.replace("\"amountMinor\":100", "\"amountMinor\":1.5"),
            valid.replace("\"amountMinor\":100", "\"amountMinor\":\"100\""),
            valid.replace("\"amountMinor\":100", "\"amountMinor\":null"),
            valid.replace(",\"amountMinor\":100", ""),
            valid.dropLast(1) + ",\"initiatorId\":\"$bob\"}",
        )
        invalid.forEach {
            http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}").contentType("application/json").content(it))
                .andExpect(status().isBadRequest)
        }
        assertNoMoneyEffect()
    }

    @Test
    fun `HTTP business rejection identifies attempt and key without finalizing intent`() {
        val request = request(20000)
        val response = http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}")
            .contentType("application/json").content(mapper.writeValueAsString(request)))
            .andExpect(status().isUnprocessableEntity).andReturn().response
        val error = mapper.readTree(response.contentAsString)
        assertThat(error["code"].asText()).isEqualTo("REJECTED_ATTEMPT")
        assertThat(error["reason"].asText()).isEqualTo("INSUFFICIENT_FUNDS")
        assertThat(error["clientKey"].asText()).isEqualTo(request.clientKey.toString())
        assertThat(error["attemptId"].asText()).isEqualTo(response.getHeader("X-Attempt-Id"))
        http.perform(get("/api/transfer-results/${request.clientKey}").header("Authorization", "Bearer ${token()}"))
            .andExpect(status().isNotFound)
        assertNoMoneyEffect()
    }

    @Test
    fun `HTTP successful repeat is stable and changed body conflicts`() {
        val request = request(125)
        val body = mapper.writeValueAsString(request)
        val first = http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}").contentType("application/json").content(body))
            .andExpect(status().isOk).andReturn().response.contentAsString
        val second = http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}").contentType("application/json").content(body))
            .andExpect(status().isOk).andReturn().response.contentAsString
        assertThat(second).isEqualTo(first)
        http.perform(post("/api/transfers").header("Authorization", "Bearer ${token()}").contentType("application/json")
            .content(mapper.writeValueAsString(request.copy(amountMinor = 126)))).andExpect(status().isConflict)
        assertThat(count("transfer")).isEqualTo(1)
        assertIntegrity()
    }

    @Test
    fun `HTTP verified subjects scope history results and transfer details`() {
        val request = request(1000)
        val result = transfer(request)
        val foreignHistory = http.perform(get("/api/accounts/$accountA/history")
            .param("from", "2020-01-01T00:00:00Z").param("to", "2030-01-01T00:00:00Z")
            .header("Authorization", "Bearer ${token(subject = "bob")}"))
            .andExpect(status().isNotFound).andReturn().response
        assertApiError(foreignHistory, "ACCOUNT_NOT_FOUND")
        val foreignKey = http.perform(get("/api/transfer-results/${request.clientKey}").header("Authorization", "Bearer ${token(subject = "bob")}"))
            .andExpect(status().isNotFound).andReturn().response
        assertApiError(foreignKey, "RESULT_NOT_FOUND")
        val outsider = http.perform(get("/api/transfers/${result.transferId}").header("Authorization", "Bearer ${token(subject = "charlie")}"))
            .andExpect(status().isNotFound).andReturn().response
        assertApiError(outsider, "TRANSFER_NOT_FOUND")
        val recipient = http.perform(get("/api/transfers/${result.transferId}").header("Authorization", "Bearer ${token(subject = "bob")}"))
            .andExpect(status().isOk).andReturn().response
        assertThat(mapper.readValue(recipient.contentAsString, TransferResult::class.java)).isEqualTo(result)
        assertThat(count("audit_event")).isEqualTo(3)
        assertThat(count("transfer")).isEqualTo(1)
        assertThat(balance(accountA)).isEqualTo(9000)
        assertThat(balance(accountB)).isEqualTo(11000)
        assertIntegrity()
    }

    private fun token(
        subject: String = "alice", tokenIssuer: String = issuer, audience: String? = "banking-core", emptyAudience: Boolean = false,
        roles: List<String> = listOf("CLIENT"), key: RSAKey = signingKey,
        issuedAt: Instant = Instant.now(), expiresAt: Instant = issuedAt.plusSeconds(60), omitExpiry: Boolean = false,
    ): String {
        val claims = JWTClaimsSet.Builder().subject(subject).issuer(tokenIssuer)
            .issueTime(Date.from(issuedAt)).claim("realm_access", mapOf("roles" to roles))
        if (audience != null) claims.audience(audience)
        if (!omitExpiry) claims.expirationTime(Date.from(expiresAt))
        // JWTClaimsSet omits an empty aud during serialization. Preserve [] in
        // the signed payload so the empty-claim regression differs from absence.
        val payload = claims.build().toJSONObject().apply { if (emptyAudience) put("aud", emptyList<String>()) }
        return JWSObject(JWSHeader.Builder(JWSAlgorithm.RS256).keyID(key.keyID).build(), Payload(payload))
            .apply { sign(RSASSASigner(key)) }.serialize()
    }

    private fun assertApiError(response: MockHttpServletResponse, code: String) {
        val error = mapper.readTree(response.contentAsString)
        val attemptId = UUID.fromString(response.getHeader("X-Attempt-Id"))
        assertThat(response.contentType).startsWith("application/json")
        assertThat(error.fieldNames().asSequence().toList()).containsExactlyInAnyOrder("code", "attemptId", "clientKey", "reason")
        assertThat(error["code"].asText()).isEqualTo(code)
        assertThat(error["attemptId"].asText()).isEqualTo(attemptId.toString())
        assertThat(error["reason"].isNull).isTrue()
        assertThat(jdbc.queryForObject("SELECT result_code FROM audit_event WHERE attempt_id = ?", String::class.java, attemptId)).isEqualTo(code)
    }

    private fun injectEntryFailure(sqlState: String, failures: Int) {
        require(sqlState in setOf("40P01", "40001", "P0001") && failures > 0)
        // Sequences are nontransactional: the counter survives each injected
        // rollback. Raising a SQLSTATE tests retry policy, not a real deadlock.
        jdbc.execute("CREATE SEQUENCE injected_attempt_counter")
        jdbc.execute("""CREATE FUNCTION fail_entry() RETURNS trigger LANGUAGE plpgsql AS ${'$'}${'$'}
            BEGIN
                IF nextval('injected_attempt_counter') <= $failures THEN
                    RAISE EXCEPTION 'controlled integration failure' USING ERRCODE = '$sqlState';
                END IF;
                RETURN NEW;
            END; ${'$'}${'$'}""")
        jdbc.execute("CREATE TRIGGER injected_failure BEFORE INSERT ON entry FOR EACH ROW EXECUTE FUNCTION fail_entry()")
    }

    private fun injectedEntryAttempts() = jdbc.queryForObject("SELECT last_value FROM injected_attempt_counter", Long::class.java)!!

    private fun awaitWaitingQuery(pattern: String) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (System.nanoTime() < deadline) {
            val waiting = jdbc.queryForObject("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ?)""", Boolean::class.java, pattern)!!
            if (waiting) return
            Thread.sleep(10)
        }
        error("Expected SQL did not reach the lock within 5 seconds: $pattern")
    }

    private fun request(amount: Long, key: UUID = UUID.randomUUID()) = TransferRequest(key, accountA, accountB, amount)
    private fun transfer(request: TransferRequest) = service.transfer("alice", request, UUID.randomUUID())
    private fun balance(id: UUID) = jdbc.queryForObject("SELECT balance_minor FROM account WHERE id = ?", Long::class.java, id)!!
    private fun count(table: String) = jdbc.queryForObject("SELECT count(*) FROM $table", Long::class.java)!!
    private fun expectFailure(code: String, block: () -> Unit) {
        assertThatThrownBy(block).isInstanceOfSatisfying(BankFailure::class.java) { assertThat(it.code).isEqualTo(code) }
    }

    private fun assertNoMoneyEffect() {
        for (table in listOf("transfer", "entry", "request_result", "outbox_event")) assertThat(count(table)).describedAs(table).isZero()
        assertThat(balance(accountA)).isEqualTo(10000)
        assertThat(balance(accountB)).isEqualTo(10000)
        assertIntegrity()
    }

    private fun assertIntegrity() {
        assertThat(jdbc.queryForObject("""SELECT count(*) FROM (
            SELECT a.id FROM account a LEFT JOIN entry e ON e.account_id = a.id
            GROUP BY a.id HAVING a.balance_minor <> a.opening_balance_minor + COALESCE(sum(e.delta_minor), 0)
        ) bad""", Long::class.java)!!).isZero()
        assertThat(jdbc.queryForObject("""SELECT count(*) FROM (
            SELECT t.id FROM transfer t LEFT JOIN entry e ON e.transfer_id = t.id
            GROUP BY t.id HAVING count(e.id) <> 2 OR sum(e.delta_minor) <> 0
        ) bad""", Long::class.java)!!).isZero()
        assertThat(jdbc.queryForObject("""SELECT count(*) FROM entry e JOIN transfer t ON e.transfer_id = t.id
            WHERE NOT ((e.account_id = t.source_account_id AND e.delta_minor = -t.amount_minor)
                OR (e.account_id = t.destination_account_id AND e.delta_minor = t.amount_minor))""", Long::class.java)!!).isZero()
        assertThat(jdbc.queryForObject("SELECT sum(balance_minor) - sum(opening_balance_minor) FROM account", Long::class.java)!!).isZero()
        assertThat(count("transfer")).isEqualTo(count("request_result")).isEqualTo(count("outbox_event"))
    }

    private fun <T> parallel(number: Int, block: (Int) -> T): List<T> {
        val start = CyclicBarrier(number)
        val executor = Executors.newFixedThreadPool(number)
        try {
            val futures = (0 until number).map { index -> executor.submit(Callable {
                start.await(15, TimeUnit.SECONDS)
                block(index)
            }) }
            return futures.map { it.get(30, TimeUnit.SECONDS) }
        } finally {
            executor.shutdownNow()
            check(executor.awaitTermination(10, TimeUnit.SECONDS))
        }
    }
}
