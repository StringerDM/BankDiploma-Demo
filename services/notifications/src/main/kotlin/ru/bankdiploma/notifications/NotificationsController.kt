package ru.bankdiploma.notifications

import jakarta.servlet.http.HttpServletRequest
import org.slf4j.LoggerFactory
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatusCode
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.security.core.annotation.AuthenticationPrincipal
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.web.bind.annotation.*
import org.springframework.web.context.request.ServletWebRequest
import org.springframework.web.context.request.WebRequest
import org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler
import java.util.UUID

@RestController
class NotificationsController(private val notifications: Notifications) {
    @PostMapping("/internal/events")
    fun receive(@RequestBody event: TransferCommittedEvent) = notifications.accept(event)

    @GetMapping("/api/notifications")
    fun list(@AuthenticationPrincipal jwt: Jwt, @RequestParam(defaultValue = "20") limit: Int,
        @RequestParam(required = false) cursor: String?) = notifications.list(jwt.subject, limit, cursor)

    @PostMapping("/api/notifications/{id}/read")
    fun read(@AuthenticationPrincipal jwt: Jwt, @PathVariable id: UUID) = notifications.read(jwt.subject, id)
}

@RestControllerAdvice
class Errors(private val audit: Audit) : ResponseEntityExceptionHandler() {
    private val errorLogger = LoggerFactory.getLogger(javaClass)
    @ExceptionHandler(NotificationFailure::class)
    fun failure(failure: NotificationFailure, request: HttpServletRequest): ResponseEntity<ApiError> {
        audit.record(request.attemptId(), request.userPrincipal?.name, "API", failure.code)
        return ResponseEntity.status(failure.status).contentType(MediaType.APPLICATION_JSON).body(ApiError(failure.code, request.attemptId()))
    }

    override fun handleExceptionInternal(ex: Exception, body: Any?, headers: HttpHeaders, statusCode: HttpStatusCode, request: WebRequest): ResponseEntity<Any>? {
        val servlet = request as ServletWebRequest
        if (servlet.response?.isCommitted == true) return null
        val code = when (statusCode.value()) { 404 -> "ROUTE_NOT_FOUND"; 405 -> "METHOD_NOT_ALLOWED"; 415 -> "UNSUPPORTED_MEDIA_TYPE"; else -> "INVALID_REQUEST" }
        audit.record(servlet.request.attemptId(), servlet.request.userPrincipal?.name, "API", code)
        val safe = HttpHeaders().apply { putAll(headers); contentType = MediaType.APPLICATION_JSON }
        return super.handleExceptionInternal(ex, ApiError(code, servlet.request.attemptId()), safe, statusCode, request)
    }

    @ExceptionHandler(Exception::class)
    fun unexpected(failure: Exception, request: HttpServletRequest): ResponseEntity<ApiError> {
        audit.record(request.attemptId(), request.userPrincipal?.name, "API", "PROCESSING_FAILED")
        errorLogger.error("Notification API failed: attempt={} type={}", request.attemptId(), failure.javaClass.simpleName)
        return ResponseEntity.internalServerError().body(ApiError("PROCESSING_FAILED", request.attemptId()))
    }
}
