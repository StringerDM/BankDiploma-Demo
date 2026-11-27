package ru.bankdiploma.core

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.stereotype.Component
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets.UTF_8
import java.time.Duration
import java.util.concurrent.TimeUnit

class IdentityFailure(val code: String) : RuntimeException(code)

/** No money transaction is held while calling identity administration. */
@Component
@ConditionalOnProperty(name = ["bank.admin.enabled"], havingValue = "true")
class IdentityAdministration(
    private val mapper: ObjectMapper,
    @Value("\${bank.admin.identity-url}") origin: String,
    @Value("\${bank.admin.realm:bank}") private val realm: String,
    @Value("\${bank.admin.client-id:bank-admin-service}") private val clientId: String,
    @Value("\${bank.admin.client-secret}") private val secret: String,
) {
    private val base = origin.trimEnd('/')
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(1))
        .followRedirects(HttpClient.Redirect.NEVER).build()
    init {
        require(URI.create(base).scheme in setOf("http", "https"))
        require(realm.matches(Regex("[A-Za-z0-9_-]+"))); require(secret.length >= 32)
    }

    fun setBlocked(subject: String, blocked: Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(6)
        fun call(path: String, method: String, body: String?, token: String?, expected: Int): JsonNode? {
            val remaining = minOf(TimeUnit.SECONDS.toNanos(2), deadline - System.nanoTime())
            if (remaining <= 0) throw IdentityFailure("IDENTITY_TIMEOUT")
            val request = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofNanos(remaining))
            if (token != null) request.header("Authorization", "Bearer $token")
            if (body != null) request.header("Content-Type", if (token == null) "application/x-www-form-urlencoded" else "application/json")
            request.method(method, body?.let { HttpRequest.BodyPublishers.ofString(it) } ?: HttpRequest.BodyPublishers.noBody())
            val pending = http.sendAsync(request.build(), HttpResponse.BodyHandlers.ofString())
            val response = try { pending.get(remaining, TimeUnit.NANOSECONDS) } finally { pending.cancel(true) }
            if (response.statusCode() != expected) throw IdentityFailure(when (response.statusCode()) {
                404 -> "IDENTITY_NOT_FOUND"; 401, 403 -> "IDENTITY_ACCESS_DENIED"; else -> "IDENTITY_UNAVAILABLE"
            })
            return if (response.body().isBlank()) null else mapper.readTree(response.body())
        }
        try {
            val form = mapOf("grant_type" to "client_credentials", "client_id" to clientId, "client_secret" to secret)
                .entries.joinToString("&") { "${it.key}=${URLEncoder.encode(it.value, UTF_8)}" }
            val token = call("/realms/$realm/protocol/openid-connect/token", "POST", form, null, 200)
                ?.path("access_token")?.asText()?.takeIf { it.isNotBlank() } ?: throw IdentityFailure("IDENTITY_UNAVAILABLE")
            val user = "/admin/realms/$realm/users/${URLEncoder.encode(subject, UTF_8)}"
            call(user, "PUT", mapper.writeValueAsString(mapOf("enabled" to !blocked)), token, 204)
            if (blocked) call("$user/logout", "POST", null, token, 204)
            val representation = call(user, "GET", null, token, 200)
            if (representation == null || representation.path("id").asText() != subject ||
                !representation.path("enabled").isBoolean || representation.path("enabled").asBoolean() != !blocked)
                throw IdentityFailure("IDENTITY_CONFIRMATION_FAILED")
            if (blocked) {
                val sessions = call("$user/sessions", "GET", null, token, 200)
                if (sessions?.isArray != true || !sessions.isEmpty) throw IdentityFailure("IDENTITY_CONFIRMATION_FAILED")
            }
        } catch (failure: IdentityFailure) { throw failure }
        catch (failure: Exception) {
            if (failure is InterruptedException) Thread.currentThread().interrupt()
            throw IdentityFailure(if (failure is java.util.concurrent.TimeoutException) "IDENTITY_TIMEOUT" else "IDENTITY_UNAVAILABLE")
        }
    }
}
