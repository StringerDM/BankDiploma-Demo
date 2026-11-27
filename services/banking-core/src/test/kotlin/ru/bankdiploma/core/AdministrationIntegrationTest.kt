package ru.bankdiploma.core

import com.fasterxml.jackson.databind.ObjectMapper
import com.nimbusds.jose.JWSAlgorithm
import com.nimbusds.jose.JWSHeader
import com.nimbusds.jose.crypto.RSASSASigner
import com.nimbusds.jose.jwk.JWKSet
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator
import com.nimbusds.jwt.JWTClaimsSet
import com.nimbusds.jwt.SignedJWT
import com.sun.net.httpserver.HttpServer
import org.assertj.core.api.Assertions.*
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
import java.util.*
import java.util.concurrent.*

@SpringBootTest
@AutoConfigureMockMvc
@Testcontainers
class AdministrationIntegrationTest {
    @Autowired lateinit var admin: Administration
    @Autowired lateinit var bank: BankingService
    @Autowired lateinit var jdbc: JdbcTemplate
    @Autowired lateinit var http: MockMvc
    companion object {
        val client = UUID.fromString("10000000-0000-0000-0000-000000000001")
        val account = UUID.fromString("20000000-0000-0000-0000-000000000001")
        val other = UUID.fromString("20000000-0000-0000-0000-000000000002")
        val key = RSAKeyGenerator(2048).keyID("admin-test").generate()
        val json = ObjectMapper()
        @Volatile var mode = "OK"
        @Volatile var enabled = true
        @Volatile var sessions = true
        @Volatile var entered = CountDownLatch(1)
        @Volatile var release = CountDownLatch(1)
        val calls = CopyOnWriteArrayList<String>()
        val executor = Executors.newFixedThreadPool(4)
        val identity = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            this.executor = AdministrationIntegrationTest.executor
            createContext("/") { e ->
                val path = e.requestURI.path; val body = e.requestBody.readAllBytes().toString(Charsets.UTF_8)
                var status = 200; var payload = "{}"
                when {
                    path == "/jwks" -> payload = JWKSet(key.toPublicJWK()).toString()
                    path.endsWith("/token") -> {
                        calls.add("TOKEN")
                        if (mode == "TOKEN_FAIL") status = 503 else payload = "{\"access_token\":\"fixture-service-token\"}"
                    }
                    e.requestMethod == "PUT" -> {
                        calls.add("PUT")
                        if (mode == "HOLD") { entered.countDown(); release.await(3, TimeUnit.SECONDS) }
                        enabled = json.readTree(body).path("enabled").asBoolean()
                        if (mode == "LOST_ACK") { e.close(); return@createContext }
                        status = 204
                    }
                    path.endsWith("/logout") -> { calls.add("LOGOUT"); sessions = false; status = 204 }
                    path.endsWith("/sessions") -> { calls.add("SESSIONS"); payload = if (mode == "SESSION_FAIL" || sessions) "[{}]" else "[]" }
                    else -> { calls.add("USER"); payload = "{\"id\":\"${path.substringAfterLast('/')}\",\"enabled\":${if (mode == "CONFIRM_FAIL") !enabled else enabled}}" }
                }
                e.responseHeaders.add("Content-Type", "application/json")
                if (status == 204) e.sendResponseHeaders(status, -1) else {
                    val bytes = payload.toByteArray(); e.sendResponseHeaders(status, bytes.size.toLong()); e.responseBody.use { it.write(bytes) }
                }
                e.close()
            }
            start()
        }
        val origin = "http://127.0.0.1:${identity.address.port}"
        @Container @JvmField
        val postgres = PostgreSQLContainer<Nothing>("postgres:17.9-alpine").apply {
            withCreateContainerCmdModifier { it.hostConfig!!.withMemory(192L*1024*1024).withMemorySwap(192L*1024*1024).withNanoCPUs(500_000_000L) }
        }
        @DynamicPropertySource @JvmStatic fun properties(r: DynamicPropertyRegistry) {
            r.add("spring.datasource.url") { postgres.jdbcUrl }; r.add("spring.datasource.username") { postgres.username }; r.add("spring.datasource.password") { postgres.password }
            r.add("bank.security.issuer") { "$origin/issuer" }; r.add("bank.security.jwk-set-uri") { "$origin/jwks" }
            r.add("bank.admin.enabled") { "true" }; r.add("bank.admin.identity-url") { origin }; r.add("bank.admin.client-secret") { "synthetic-admin-secret-at-least-32-characters" }
        }
        @AfterAll @JvmStatic fun close() { release.countDown(); identity.stop(0); executor.shutdownNow() }
    }
    @BeforeEach fun seed() {
        mode = "OK"; enabled = true; sessions = true; calls.clear(); entered = CountDownLatch(1); release = CountDownLatch(1)
        jdbc.execute("DROP TRIGGER IF EXISTS admin_fail ON admin_transition")
        jdbc.execute("TRUNCATE admin_transition,admin_command,audit_event,outbox_event,entry,request_result,transfer,account,client CASCADE")
        jdbc.update("INSERT INTO client VALUES (?, 'alice', 'Alice', 'ACTIVE')", client)
        jdbc.update("INSERT INTO client VALUES (?, 'bob', 'Bob', 'ACTIVE')", UUID.randomUUID())
        jdbc.update("INSERT INTO account(id,owner_id,currency,status,opening_balance_minor,balance_minor,display_reference) VALUES (?,?,'RUB','ACTIVE',10000,10000,'QA-001')", account, client)
        jdbc.update("INSERT INTO account(id,owner_id,currency,status,opening_balance_minor,balance_minor,display_reference) VALUES (?,?,'RUB','ACTIVE',10000,10000,'QA-002')", other, client)
    }
    private fun change(kind: AdminTarget = AdminTarget.CLIENT, target: UUID = client, status: AccessStatus = AccessStatus.BLOCKED, key: UUID = UUID.randomUUID()) =
        admin.change("admin", kind, target, AccessChange(key, status), UUID.randomUUID())
    private fun token(roles: List<String> = listOf("ADMIN"), subject: String = "admin"): String {
        val now = Instant.now(); val claims = JWTClaimsSet.Builder().subject(subject).issuer("$origin/issuer").audience("banking-core")
            .issueTime(Date.from(now)).expirationTime(Date.from(now.plusSeconds(60))).claim("realm_access", mapOf("roles" to roles)).build()
        return SignedJWT(JWSHeader.Builder(JWSAlgorithm.RS256).keyID(key.keyID).build(), claims).apply { sign(RSASSASigner(key)) }.serialize()
    }
    private fun clientStatus() = jdbc.queryForObject("SELECT status FROM client WHERE id=?", String::class.java, client)
    private fun assertNoMoney() {
        assertThat(jdbc.queryForObject("SELECT count(*) FROM transfer", Int::class.java)).isZero()
        assertThat(jdbc.queryForObject("SELECT sum(balance_minor) FROM account", Long::class.java)).isEqualTo(20000L)
        assertThat(jdbc.queryForObject("SELECT count(*) FROM account WHERE owner_id=?", Int::class.java, client)).isEqualTo(2)
        assertThat(jdbc.queryForObject("SELECT identity_subject FROM client WHERE id=?", String::class.java, client)).isEqualTo("alice")
    }
    @Test fun `only unmixed admin can use administration and admin cannot use money`() {
        assertThat(http.perform(get("/api/admin/clients")).andReturn().response.status).isEqualTo(401)
        for (roles in listOf(listOf("CLIENT"), listOf("ADMIN","CLIENT"), emptyList()))
            assertThat(http.perform(get("/api/admin/clients").header("Authorization","Bearer ${token(roles)}")).andReturn().response.status).isEqualTo(403)
        assertThat(http.perform(get("/api/admin/clients").header("Authorization","Bearer ${token()}")).andReturn().response.status).isEqualTo(200)
        assertThat(http.perform(get("/api/accounts").header("Authorization","Bearer ${token()}")).andReturn().response.status).isEqualTo(403)
    }
    @Test fun `account block is atomic audited and does not close client sessions`() {
        val command = change(AdminTarget.ACCOUNT, account)
        assertThat(command.status).isEqualTo("COMPLETE"); assertThat(calls).isEmpty(); assertThat(enabled && sessions).isTrue()
        assertThat(clientStatus()).isEqualTo("ACTIVE")
        assertThatThrownBy { bank.transfer("alice", TransferRequest(UUID.randomUUID(),account,other,100),UUID.randomUUID()) }.isInstanceOf(BankFailure::class.java).hasMessage("ACCOUNT_BLOCKED")
        assertThat(admin.events(20,null).items.map { it.code }).contains("ACCOUNT_ACCESS_CHANGED","ACCOUNT_BLOCKED")
        change(AdminTarget.ACCOUNT, account, AccessStatus.ACTIVE); assertNoMoney()
    }
    @Test fun `same key is one command and changed payload conflicts`() {
        val k = UUID.randomUUID(); val first = change(AdminTarget.ACCOUNT, account, key=k)
        assertThat(change(AdminTarget.ACCOUNT,account,key=k)).isEqualTo(first)
        assertThatThrownBy { change(AdminTarget.ACCOUNT,account,AccessStatus.ACTIVE,k) }.hasMessage("ADMIN_KEY_CONFLICT")
        assertThatThrownBy { admin.result("another-admin",k) }.hasMessage("ADMIN_COMMAND_NOT_FOUND")
        assertThat(jdbc.queryForObject("SELECT count(*) FROM admin_command",Int::class.java)).isEqualTo(1); assertNoMoney()
    }
    @Test fun `confirmed client block disables identity closes sessions and keeps owners immutable`() {
        val c = change(); assertThat(c.status).isEqualTo("COMPLETE"); assertThat(enabled || sessions).isFalse()
        assertThat(clientStatus()).isEqualTo("BLOCKED"); assertThat(calls).containsExactly("TOKEN","PUT","LOGOUT","USER","SESSIONS")
        assertThat(admin.events(20,null).items.map { it.code }).contains("CLIENT_CHANGE_PENDING","IDENTITY_CHANGE_STARTED","CLIENT_BLOCK_CONFIRMED"); assertNoMoney()
    }
    @ParameterizedTest @ValueSource(strings=["TOKEN_FAIL","LOST_ACK","CONFIRM_FAIL","SESSION_FAIL"])
    fun `uncertain identity outcome remains pending and same command recovers`(failure: String) {
        mode = failure; val c = change(); assertThat(c.status).isEqualTo("PENDING"); assertThat(c.completedAt).isNull()
        assertThat(c.lastError).isNotNull(); assertThat(clientStatus()).isEqualTo("BLOCKED")
        assertThatThrownBy { change(status=AccessStatus.ACTIVE) }.hasMessage("ADMIN_COMMAND_PENDING")
        mode = "OK"; val recovered = admin.resume("second-admin",c.id,UUID.randomUUID())
        assertThat(recovered.id).isEqualTo(c.id); assertThat(recovered.status).isEqualTo("COMPLETE"); assertThat(recovered.attempts).isEqualTo(2)
        assertThat(enabled || sessions).isFalse(); assertNoMoney()
    }
    @Test fun `unblock keeps local denial until identity confirms`() {
        change(); mode = "TOKEN_FAIL"; val c = change(status=AccessStatus.ACTIVE)
        assertThat(c.status).isEqualTo("PENDING"); assertThat(clientStatus()).isEqualTo("BLOCKED")
        mode = "OK"; assertThat(admin.resume("admin",c.id,UUID.randomUUID()).status).isEqualTo("COMPLETE")
        assertThat(enabled).isTrue(); assertThat(clientStatus()).isEqualTo("ACTIVE"); assertNoMoney()
    }
    @Test fun `identity call holds no database transaction and replaced lease cannot complete`() {
        mode = "HOLD"; val pool = Executors.newSingleThreadExecutor()
        try {
            val running = pool.submit<AdminCommand> { change() }; assertThat(entered.await(5,TimeUnit.SECONDS)).isTrue()
            val id = jdbc.queryForObject("SELECT id FROM admin_command",UUID::class.java)!!
            // The independent connection can lock the client while identity HTTP waits.
            jdbc.execute("BEGIN; SET LOCAL lock_timeout='300ms'; SELECT id FROM client FOR UPDATE; COMMIT")
            jdbc.update("UPDATE admin_command SET lease_token=?, leased_until=clock_timestamp()-interval '1 second' WHERE id=?",UUID.randomUUID(),id)
            release.countDown(); assertThat(running.get(5,TimeUnit.SECONDS).status).isEqualTo("PENDING")
            mode = "OK"; assertThat(admin.resume("admin",id,UUID.randomUUID()).status).isEqualTo("COMPLETE"); assertNoMoney()
        } finally { release.countDown(); pool.shutdownNow() }
    }
    @Test fun `active lease suppresses parallel identity attempts`() {
        mode = "TOKEN_FAIL"; val c = change()
        jdbc.update("UPDATE admin_command SET lease_token=?,leased_until=clock_timestamp()+interval '20 seconds' WHERE id=?",UUID.randomUUID(),c.id)
        calls.clear(); assertThat(admin.resume("admin",c.id,UUID.randomUUID()).status).isEqualTo("PENDING"); assertThat(calls).isEmpty()
    }
    @Test fun `failed local audit rolls back account change and records refusal independently`() {
        jdbc.execute("CREATE OR REPLACE FUNCTION fail_admin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$")
        jdbc.execute("CREATE TRIGGER admin_fail BEFORE INSERT ON admin_transition FOR EACH ROW EXECUTE FUNCTION fail_admin()")
        assertThatThrownBy { change(AdminTarget.ACCOUNT,account) }.isInstanceOf(Exception::class.java)
        assertThat(jdbc.queryForObject("SELECT status FROM account WHERE id=?",String::class.java,account)).isEqualTo("ACTIVE")
        assertThat(jdbc.queryForObject("SELECT count(*) FROM admin_command",Int::class.java)).isZero()
        assertThat(admin.events(20,null).items.map { it.code }).contains("PROCESSING_FAILED"); assertNoMoney()
    }
    @Test fun `public partial response is 202 and saved result can be checked`() {
        mode = "TOKEN_FAIL"; val k = UUID.randomUUID()
        val r = http.perform(post("/api/admin/clients/$client/access").header("Authorization","Bearer ${token()}")
            .contentType("application/json").content("{\"commandKey\":\"$k\",\"status\":\"BLOCKED\"}")).andReturn().response
        assertThat(r.status).isEqualTo(202); assertThat(r.contentAsString).contains("PENDING").doesNotContain("fixture-service-token","synthetic-admin-secret")
        assertThat(http.perform(get("/api/admin/command-results/$k").header("Authorization","Bearer ${token()}")).andReturn().response.status).isEqualTo(200)
    }
    @Test fun `saved targets survive filtered client page and second admin handoff audit distinguishes directions`() {
        val bob = jdbc.queryForObject("SELECT id FROM client WHERE identity_subject='bob'",UUID::class.java)!!
        jdbc.update("INSERT INTO account(id,owner_id,currency,status,opening_balance_minor,balance_minor,display_reference) VALUES (?,?,'RUB','ACTIVE',0,0,'B-001')",UUID.randomUUID(),bob)
        mode="TOKEN_FAIL"
        val a=change(); val b=admin.change("admin",AdminTarget.CLIENT,bob,AccessChange(UUID.randomUUID(),AccessStatus.BLOCKED),UUID.randomUUID())
        assertThat(admin.clients("Ali",1,null).items.map { it.id }).containsExactly(client)
        val response=http.perform(get("/api/admin/commands").header("Authorization","Bearer ${token(subject="second-admin")}")).andReturn().response
        assertThat(response.status).isEqualTo(200)
        assertThat(response.contentAsString).contains("Alice","Bob",client.toString(),bob.toString()).doesNotContain("identity_subject","password","balanceMinor")
        mode="OK"
        val recovered=admin.resume("second-admin",b.id,UUID.randomUUID())
        assertThat(recovered.id).isEqualTo(b.id);assertThat(recovered.commandKey).isEqualTo(b.commandKey)
        assertThat(recovered.targetId).isEqualTo(bob);assertThat(recovered.targetLabel).isEqualTo("Bob")
        assertThat(admin.command(a.id).status).isEqualTo("PENDING")
        change(AdminTarget.ACCOUNT,account);change(AdminTarget.ACCOUNT,account,AccessStatus.ACTIVE)
        val events=admin.events(100,null).items.filter { it.code=="ACCOUNT_ACCESS_CHANGED" }
        assertThat(events.map { it.desiredStatus }).containsExactly(AccessStatus.ACTIVE,AccessStatus.BLOCKED)
        assertThat(events.map { it.targetLabel }).containsOnly("QA-001")
        assertThat(events.map { it.targetKind }).containsOnly(AdminTarget.ACCOUNT)
        assertThat(events.map { it.targetId }).containsOnly(account);assertNoMoney()
    }
    @ParameterizedTest @ValueSource(strings=["BLOCKED","ACTIVE"])
    fun `different admins racing same or opposite commands create one pending target`(secondStatus:String) {
        mode="TOKEN_FAIL"; val pool=Executors.newFixedThreadPool(2);val barrier=CyclicBarrier(3)
        try {
            val tasks=listOf("first-admin" to AccessStatus.BLOCKED,"second-admin" to AccessStatus.valueOf(secondStatus)).map { (actor,status) ->
                pool.submit<String> { barrier.await(5,TimeUnit.SECONDS)
                    try { admin.change(actor,AdminTarget.CLIENT,client,AccessChange(UUID.randomUUID(),status),UUID.randomUUID()).status }
                    catch(e:BankFailure) { e.code }
                }
            }
            barrier.await(5,TimeUnit.SECONDS)
            assertThat(tasks.map { it.get(10,TimeUnit.SECONDS) }).containsExactlyInAnyOrder("PENDING","ADMIN_COMMAND_PENDING")
            assertThat(admin.commands(20,null).items).hasSize(1)
            assertThat(calls).containsExactly("TOKEN");assertNoMoney()
        } finally { pool.shutdownNow() }
    }
    @Test fun `client list omits money and paged commands and audit have no duplicates`() {
        val clientPage = admin.clients("Ali",1,null); assertThat(clientPage.items).hasSize(1)
        val body = http.perform(get("/api/admin/clients").header("Authorization","Bearer ${token()}")).andReturn().response.contentAsString
        assertThat(body).doesNotContain("balance","identity_subject","password")
        repeat(3) { change(AdminTarget.ACCOUNT,account,if(it%2==0) AccessStatus.BLOCKED else AccessStatus.ACTIVE) }
        val p = admin.commands(2,null); val q = admin.commands(2,p.nextCursor); assertThat((p.items+q.items).map { it.id }).hasSize(3).doesNotHaveDuplicates()
        val e = admin.events(2,null); val f = admin.events(2,e.nextCursor); assertThat((e.items+f.items).map { it.id }).hasSize(3).doesNotHaveDuplicates()
        assertThatThrownBy { admin.events(20,"malformed") }.hasMessage("INVALID_ADMIN_QUERY"); assertNoMoney()
    }
}
