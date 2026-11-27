package ru.bankdiploma.core

import org.slf4j.LoggerFactory
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.util.UUID

@Component
class Audit(jdbc: JdbcTemplate, transactionManager: PlatformTransactionManager) {
    private val jdbc = jdbc
    private val logger = LoggerFactory.getLogger(javaClass)
    private val transaction = TransactionTemplate(transactionManager).apply {
        propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        timeout = 5
    }

    fun record(attemptId: UUID, subject: String?, action: String, objectId: UUID?, code: String) {
        try {
            transaction.executeWithoutResult {
                jdbc.update(
                    """INSERT INTO audit_event(attempt_id, subject, action, object_id, result_code)
                       VALUES (?, ?, ?, ?, ?) ON CONFLICT (attempt_id) DO NOTHING""",
                    attemptId, subject?.take(255), action, objectId, code,
                )
            }
        } catch (failure: Exception) {
            // Do not log token, raw request or database exception text.
            logger.error("Audit unavailable: attempt={} code={} type={}", attemptId, code, failure.javaClass.simpleName)
        }
    }
}
