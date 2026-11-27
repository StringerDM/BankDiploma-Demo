package ru.bankdiploma.notifications

import org.slf4j.LoggerFactory
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.util.UUID

@Component
class Audit(private val jdbc: JdbcTemplate, manager: PlatformTransactionManager) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val tx = TransactionTemplate(manager).apply {
        propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW; timeout = 5
    }
    fun record(id: UUID, subject: String?, action: String, code: String) {
        try {
            tx.executeWithoutResult {
                jdbc.update("INSERT INTO audit_event(attempt_id, subject, action, result_code) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
                    id, subject?.take(255), action, code)
            }
        } catch (failure: Exception) {
            logger.error("Notification audit unavailable: attempt={} code={} type={}", id, code, failure.javaClass.simpleName)
        }
    }
}
