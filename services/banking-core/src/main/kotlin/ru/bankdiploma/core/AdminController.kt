package ru.bankdiploma.core

import jakarta.servlet.http.HttpServletRequest
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.http.ResponseEntity
import org.springframework.security.core.annotation.AuthenticationPrincipal
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.web.bind.annotation.*
import java.util.UUID

@RestController
@RequestMapping("/api/admin")
@ConditionalOnProperty(name = ["bank.admin.enabled"], havingValue = "true")
class AdminController(private val admin: Administration) {
    @GetMapping("/clients")
    fun clients(@RequestParam(defaultValue = "") query: String, @RequestParam(defaultValue = "20") limit: Int,
        @RequestParam(required = false) cursor: UUID?) = admin.clients(query, limit, cursor)

    @PostMapping("/clients/{id}/access")
    fun client(@AuthenticationPrincipal jwt: Jwt, @PathVariable id: UUID, @RequestBody change: AccessChange, request: HttpServletRequest) =
        response(admin.change(jwt.subject, AdminTarget.CLIENT, id, change, request.attemptId()))
    @PostMapping("/accounts/{id}/access")
    fun account(@AuthenticationPrincipal jwt: Jwt, @PathVariable id: UUID, @RequestBody change: AccessChange, request: HttpServletRequest) =
        response(admin.change(jwt.subject, AdminTarget.ACCOUNT, id, change, request.attemptId()))
    @GetMapping("/command-results/{key}")
    fun result(@AuthenticationPrincipal jwt: Jwt, @PathVariable key: UUID) = admin.result(jwt.subject, key)
    @GetMapping("/commands/{id}")
    fun command(@PathVariable id: UUID) = admin.command(id)
    @GetMapping("/commands")
    fun commands(@RequestParam(defaultValue = "20") limit: Int, @RequestParam(required = false) cursor: String?) = admin.commands(limit, cursor)
    @PostMapping("/commands/{id}/retry")
    fun retry(@AuthenticationPrincipal jwt: Jwt, @PathVariable id: UUID, request: HttpServletRequest) = response(admin.resume(jwt.subject, id, request.attemptId()))
    @GetMapping("/audit")
    fun audit(@RequestParam(defaultValue = "50") limit: Int, @RequestParam(required = false) cursor: String?) = admin.events(limit, cursor)
    private fun response(command: AdminCommand) = ResponseEntity.status(if (command.status == "COMPLETE") 200 else 202).body(command)
}
