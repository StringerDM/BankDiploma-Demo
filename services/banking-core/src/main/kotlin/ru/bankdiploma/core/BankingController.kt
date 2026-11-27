package ru.bankdiploma.core

import jakarta.servlet.http.HttpServletRequest
import org.slf4j.LoggerFactory
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatusCode
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.security.core.annotation.AuthenticationPrincipal
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.bind.annotation.RestControllerAdvice
import org.springframework.web.context.request.ServletWebRequest
import org.springframework.web.context.request.WebRequest
import org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler
import java.time.Instant
import java.util.UUID

@RestController
@RequestMapping("/api")
class BankingController(private val service: BankingService) {
    @GetMapping("/accounts")
    fun accounts(@AuthenticationPrincipal jwt: Jwt) = service.accounts(jwt.subject)

    @GetMapping("/recipients/{reference}")
    fun recipient(@AuthenticationPrincipal jwt: Jwt, @PathVariable reference: String) = service.recipient(jwt.subject, reference)

    @PostMapping("/transfers")
    fun transfer(@AuthenticationPrincipal jwt: Jwt, @RequestBody body: TransferRequest, request: HttpServletRequest) =
        service.transfer(jwt.subject, body, request.attemptId())

    @GetMapping("/transfer-results/{key}")
    fun result(@AuthenticationPrincipal jwt: Jwt, @PathVariable key: UUID) = service.result(jwt.subject, key)

    @GetMapping("/transfers/{id}")
    fun detail(@AuthenticationPrincipal jwt: Jwt, @PathVariable id: UUID) = service.detail(jwt.subject, id)

    @GetMapping("/accounts/{id}/history")
    fun history(
        @AuthenticationPrincipal jwt: Jwt,
        @PathVariable id: UUID,
        @RequestParam from: Instant,
        @RequestParam to: Instant,
        @RequestParam(defaultValue = "50") limit: Int,
        @RequestParam(required = false) cursor: String?,
    ) = service.history(jwt.subject, id, from, to, limit, cursor)
}

@RestControllerAdvice
class ApiExceptionHandler(private val audit: Audit) : ResponseEntityExceptionHandler() {
    private val errorLogger = LoggerFactory.getLogger(javaClass)

    @ExceptionHandler(BankFailure::class)
    fun business(failure: BankFailure, request: HttpServletRequest): ResponseEntity<ApiError> {
        audit.record(request.attemptId(), request.userPrincipal?.name, "API", null, failure.code)
        val code = if (failure.httpStatus == 422) "REJECTED_ATTEMPT" else failure.code
        val reason = if (failure.httpStatus == 422) failure.code else null
        return ResponseEntity.status(failure.httpStatus).contentType(MediaType.APPLICATION_JSON)
            .body(ApiError(code, request.attemptId(), failure.clientKey, reason))
    }

    override fun handleExceptionInternal(
        ex: Exception, body: Any?, headers: HttpHeaders, statusCode: HttpStatusCode, request: WebRequest,
    ): ResponseEntity<Any>? {
        val servlet = request as ServletWebRequest
        if (servlet.response?.isCommitted == true) return null
        val incoming = servlet.request
        val code = when {
            statusCode.is5xxServerError -> "PROCESSING_FAILED"
            statusCode.value() == 404 -> "ROUTE_NOT_FOUND"
            statusCode.value() == 405 -> "METHOD_NOT_ALLOWED"
            statusCode.value() == 406 -> "NOT_ACCEPTABLE"
            statusCode.value() == 413 -> "PAYLOAD_TOO_LARGE"
            statusCode.value() == 415 -> "UNSUPPORTED_MEDIA_TYPE"
            else -> "INVALID_REQUEST"
        }
        audit.record(incoming.attemptId(), incoming.userPrincipal?.name, "API", null, code)
        if (statusCode.is5xxServerError) {
            errorLogger.error("API outcome unresolved: attempt={} type={}", incoming.attemptId(), ex.javaClass.simpleName)
        }
        // Keep MVC's status and protocol headers (Allow, Accept, ...), but never
        // expose exception details. Explicit JSON also permits a safe 406 body.
        val safeHeaders = HttpHeaders().apply { putAll(headers); contentType = MediaType.APPLICATION_JSON }
        return super.handleExceptionInternal(ex, ApiError(code, incoming.attemptId()), safeHeaders, statusCode, request)
    }

    @ExceptionHandler(Exception::class)
    fun unexpected(failure: Exception, request: HttpServletRequest): ResponseEntity<ApiError> {
        audit.record(request.attemptId(), request.userPrincipal?.name, "API", null, "PROCESSING_FAILED")
        errorLogger.error("API outcome unresolved: attempt={} type={}", request.attemptId(), failure.javaClass.simpleName)
        return ResponseEntity.internalServerError().contentType(MediaType.APPLICATION_JSON).body(ApiError("PROCESSING_FAILED", request.attemptId()))
    }
}
