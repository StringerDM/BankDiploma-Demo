package ru.bankdiploma.core

import java.time.Instant
import java.util.UUID

const val MAX_MONEY = 9_000_000_000_000_000L

data class TransferRequest(
    val clientKey: UUID,
    val sourceAccountId: UUID,
    val destinationAccountId: UUID,
    val amountMinor: Long,
)

data class TransferResult(
    val transferId: UUID,
    val clientKey: UUID,
    val sourceAccountId: UUID,
    val destinationAccountId: UUID,
    val amountMinor: Long,
    val currency: String,
    val recordedAt: Instant,
    val status: String = "COMMITTED",
)

data class AccountView(
    val id: UUID,
    val reference: String,
    val name: String,
    val currency: String,
    val status: String,
    val balanceMinor: Long,
)

data class RecipientView(val id: UUID, val reference: String)

data class HistoryEntry(
    val entryId: UUID,
    val transferId: UUID,
    val counterpartyAccountId: UUID,
    val counterpartyReference: String,
    val deltaMinor: Long,
    val currency: String,
    val recordedAt: Instant,
)

data class HistoryPage(val items: List<HistoryEntry>, val nextCursor: String?)

data class ApiError(
    val code: String,
    val attemptId: UUID,
    val clientKey: UUID? = null,
    val reason: String? = null,
)

class BankFailure(val code: String, val httpStatus: Int, val clientKey: UUID? = null) : RuntimeException(code)

internal data class Account(val id: UUID, val ownerId: UUID, val status: String, val balance: Long)
internal data class StoredResult(val result: TransferResult, val fingerprint: String)
