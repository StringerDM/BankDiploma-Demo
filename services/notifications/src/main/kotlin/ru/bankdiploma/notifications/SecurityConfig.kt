package ru.bankdiploma.notifications

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.security.authorization.AuthorizationDecision
import org.springframework.security.config.annotation.web.builders.HttpSecurity
import org.springframework.security.config.http.SessionCreationPolicy
import org.springframework.security.core.authority.SimpleGrantedAuthority
import org.springframework.security.oauth2.core.*
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm
import org.springframework.security.oauth2.jwt.*
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter
import org.springframework.security.web.SecurityFilterChain
import org.springframework.security.web.authentication.AnonymousAuthenticationFilter
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import java.util.UUID

fun HttpServletRequest.attemptId(): UUID = getAttribute("notification.attemptId") as UUID

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class AttemptFilter : OncePerRequestFilter() {
    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        val id = UUID.randomUUID()
        request.setAttribute("notification.attemptId", id)
        response.setHeader("X-Attempt-Id", id.toString())
        chain.doFilter(request, response)
    }
}

@Configuration
class SecurityConfig(private val audit: Audit) {
    @Bean
    fun jwtDecoder(@Value("\${notifications.security.issuer}") issuer: String,
        @Value("\${notifications.security.jwk-set-uri}") jwks: String,
        @Value("\${notifications.security.audience}") audience: String): JwtDecoder {
        val decoder = NimbusJwtDecoder.withJwkSetUri(jwks).jwsAlgorithm(SignatureAlgorithm.RS256).build()
        val claims = OAuth2TokenValidator<Jwt> { jwt ->
            val issuedAt = jwt.issuedAt
            val expiresAt = jwt.expiresAt
            val valid = jwt.audience?.contains(audience) == true && !jwt.subject.isNullOrBlank() && jwt.subject.length <= 255 &&
                issuedAt != null && expiresAt != null && issuedAt < expiresAt &&
                Duration.between(issuedAt, expiresAt) <= Duration.ofSeconds(60) && issuedAt <= Instant.now().plusSeconds(5)
            if (valid) OAuth2TokenValidatorResult.success() else OAuth2TokenValidatorResult.failure(OAuth2Error("invalid_token"))
        }
        decoder.setJwtValidator(DelegatingOAuth2TokenValidator(JwtIssuerValidator(issuer), JwtTimestampValidator(Duration.ofSeconds(5)), claims))
        return decoder
    }

    private fun failure(mapper: ObjectMapper, request: HttpServletRequest, response: HttpServletResponse, status: Int, code: String) {
        audit.record(request.attemptId(), request.userPrincipal?.name, "ACCESS", code)
        response.status = status
        response.contentType = "application/json"
        if (status == 401) response.setHeader("WWW-Authenticate", "Bearer")
        mapper.writeValue(response.outputStream, ApiError(code, request.attemptId()))
    }

    @Bean @Order(1)
    fun internal(http: HttpSecurity, mapper: ObjectMapper,
        @Value("\${notifications.delivery-token}") token: String): SecurityFilterChain {
        require(token.length >= 32)
        val filter = object : OncePerRequestFilter() {
            override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
                val header = request.getHeader("Authorization") ?: ""
                if (!MessageDigest.isEqual(header.toByteArray(), "Bearer $token".toByteArray())) {
                    failure(mapper, request, response, 401, "UNAUTHENTICATED")
                    return
                }
                chain.doFilter(request, response)
            }
        }
        http.securityMatcher("/internal/**").csrf { it.disable() }
            .sessionManagement { it.sessionCreationPolicy(SessionCreationPolicy.STATELESS) }
            .requestCache { it.disable() }.authorizeHttpRequests { it.anyRequest().permitAll() }
            .addFilterBefore(filter, AnonymousAuthenticationFilter::class.java)
        return http.build()
    }

    @Bean @Order(2)
    fun external(http: HttpSecurity, mapper: ObjectMapper): SecurityFilterChain {
        val converter = JwtAuthenticationConverter().apply {
            setJwtGrantedAuthoritiesConverter { jwt ->
                val roles = (jwt.getClaimAsMap("realm_access") ?: emptyMap())["roles"] as? List<*> ?: emptyList<Any>()
                roles.filterIsInstance<String>().map { SimpleGrantedAuthority("ROLE_$it") }
            }
        }
        http.csrf { it.disable() }.sessionManagement { it.sessionCreationPolicy(SessionCreationPolicy.STATELESS) }
            .requestCache { it.disable() }.authorizeHttpRequests {
                it.requestMatchers("/api/notifications", "/api/notifications/**").access { authentication, _ ->
                    val principal = authentication.get()
                    val roles = principal.authorities.map { authority -> authority.authority }
                    AuthorizationDecision(principal.isAuthenticated && "ROLE_CLIENT" in roles && "ROLE_ADMIN" !in roles)
                }.anyRequest().denyAll()
            }.exceptionHandling {
                it.authenticationEntryPoint { request, response, _ -> failure(mapper, request, response, 401, "UNAUTHENTICATED") }
                it.accessDeniedHandler { request, response, _ -> failure(mapper, request, response, 403, "ACCESS_DENIED") }
            }.oauth2ResourceServer {
                it.jwt { jwt -> jwt.jwtAuthenticationConverter(converter) }
                it.authenticationEntryPoint { request, response, _ -> failure(mapper, request, response, 401, "UNAUTHENTICATED") }
                it.accessDeniedHandler { request, response, _ -> failure(mapper, request, response, 403, "ACCESS_DENIED") }
            }
        return http.build()
    }
}
