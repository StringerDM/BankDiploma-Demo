package ru.bankdiploma.core

import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.security.config.annotation.web.builders.HttpSecurity
import org.springframework.security.config.http.SessionCreationPolicy
import org.springframework.security.core.authority.SimpleGrantedAuthority
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator
import org.springframework.security.oauth2.core.OAuth2Error
import org.springframework.security.oauth2.core.OAuth2TokenValidator
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.security.oauth2.jwt.JwtDecoder
import org.springframework.security.oauth2.jwt.JwtIssuerValidator
import org.springframework.security.oauth2.jwt.JwtTimestampValidator
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter
import org.springframework.security.web.SecurityFilterChain
import org.springframework.security.authorization.AuthorizationDecision
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import java.time.Duration
import java.time.Instant
import java.util.UUID

const val ATTEMPT_ATTRIBUTE = "bank.attemptId"

fun HttpServletRequest.attemptId(): UUID = getAttribute(ATTEMPT_ATTRIBUTE) as UUID

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class AttemptFilter : OncePerRequestFilter() {
    override fun doFilterInternal(request: HttpServletRequest, response: HttpServletResponse, chain: FilterChain) {
        val attemptId = UUID.randomUUID()
        request.setAttribute(ATTEMPT_ATTRIBUTE, attemptId)
        response.setHeader("X-Attempt-Id", attemptId.toString())
        chain.doFilter(request, response)
    }
}

@Configuration
class SecurityConfig {
    @Bean
    fun jwtDecoder(
        @Value("\${bank.security.issuer}") issuer: String,
        @Value("\${bank.security.jwk-set-uri}") jwkSetUri: String,
        @Value("\${bank.security.audience}") audience: String,
    ): JwtDecoder {
        val decoder = NimbusJwtDecoder.withJwkSetUri(jwkSetUri).jwsAlgorithm(SignatureAlgorithm.RS256).build()
        val claims = OAuth2TokenValidator<Jwt> { jwt ->
            val issuedAt = jwt.issuedAt
            val expiresAt = jwt.expiresAt
            val hasExpectedAudience = jwt.audience?.contains(audience) == true
            val valid = hasExpectedAudience && !jwt.subject.isNullOrBlank() && jwt.subject.length <= 255 &&
                issuedAt != null && expiresAt != null && issuedAt < expiresAt &&
                Duration.between(issuedAt, expiresAt) <= Duration.ofSeconds(60) && issuedAt <= Instant.now().plusSeconds(5)
            if (valid) OAuth2TokenValidatorResult.success()
            else OAuth2TokenValidatorResult.failure(OAuth2Error("invalid_token"))
        }
        decoder.setJwtValidator(DelegatingOAuth2TokenValidator(JwtIssuerValidator(issuer), JwtTimestampValidator(Duration.ofSeconds(5)), claims))
        return decoder
    }

    @Bean
    fun securityFilterChain(http: HttpSecurity, mapper: ObjectMapper, audit: Audit): SecurityFilterChain {
        val converter = JwtAuthenticationConverter().apply {
            setJwtGrantedAuthoritiesConverter { jwt ->
                val realm = jwt.getClaimAsMap("realm_access") ?: emptyMap()
                val roles = realm["roles"] as? List<*> ?: emptyList<Any>()
                roles.filterIsInstance<String>().map { SimpleGrantedAuthority("ROLE_$it") }
            }
        }
        fun failure(request: HttpServletRequest, response: HttpServletResponse, status: Int, code: String, subject: String?) {
            audit.record(request.attemptId(), subject, "ACCESS", null, code)
            response.status = status
            response.contentType = "application/json"
            if (status == 401) response.setHeader("WWW-Authenticate", "Bearer")
            mapper.writeValue(response.outputStream, ApiError(code, request.attemptId()))
        }
        http.csrf { it.disable() }
            .sessionManagement { it.sessionCreationPolicy(SessionCreationPolicy.STATELESS) }
            .requestCache { it.disable() }
            .authorizeHttpRequests {
                it.requestMatchers("/api/admin", "/api/admin/**").access { authentication, _ ->
                    val principal = authentication.get()
                    val roles = principal.authorities.map { authority -> authority.authority }
                    AuthorizationDecision(principal.isAuthenticated && "ROLE_ADMIN" in roles && "ROLE_CLIENT" !in roles)
                }
                it.requestMatchers("/api/**").access { authentication, _ ->
                    val principal = authentication.get()
                    val roles = principal.authorities.map { authority -> authority.authority }
                    AuthorizationDecision(principal.isAuthenticated && "ROLE_CLIENT" in roles && "ROLE_ADMIN" !in roles)
                }.anyRequest().denyAll()
            }
            .exceptionHandling {
                it.authenticationEntryPoint { request, response, _ -> failure(request, response, 401, "UNAUTHENTICATED", null) }
                it.accessDeniedHandler { request, response, _ -> failure(request, response, 403, "ACCESS_DENIED", request.userPrincipal?.name) }
            }
            .oauth2ResourceServer {
                it.jwt { jwt -> jwt.jwtAuthenticationConverter(converter) }
                it.authenticationEntryPoint { request, response, _ -> failure(request, response, 401, "UNAUTHENTICATED", null) }
                it.accessDeniedHandler { request, response, _ -> failure(request, response, 403, "ACCESS_DENIED", request.userPrincipal?.name) }
            }
        return http.build()
    }
}
