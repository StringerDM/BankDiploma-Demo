export interface Account { id: string; reference: string; name: string; currency: 'RUB'; status: 'ACTIVE'|'BLOCKED'; balanceMinor: number }
export interface Recipient { id: string; reference: string }
export interface TransferRequest { clientKey: string; sourceAccountId: string; destinationAccountId: string; amountMinor: number }
export interface TransferResult extends TransferRequest { transferId: string; currency: 'RUB'; recordedAt: string; status: 'COMMITTED' }
export interface HistoryEntry { entryId: string; transferId: string; counterpartyAccountId: string; counterpartyReference: string; deltaMinor: number; currency: 'RUB'; recordedAt: string }
export interface HistoryPage { items: HistoryEntry[]; nextCursor: string|null }
export interface BankNotification { id:string;transferId:string;amountMinor:number;currency:'RUB';recordedAt:string;receivedAt:string;readAt:string|null }
export interface NotificationPage {items:BankNotification[];nextCursor:string|null}
export type AccessStatus = 'ACTIVE'|'BLOCKED';
export interface AdminAccount { id:string; reference:string; status:AccessStatus }
export interface AdminClient { id:string; name:string; status:AccessStatus; accounts:AdminAccount[] }
export interface AdminCommand { id:string; commandKey:string; targetKind:'CLIENT'|'ACCOUNT'; targetId:string;
  targetLabel:string|null;
  desiredStatus:AccessStatus; status:'PENDING'|'COMPLETE'; attempts:number; lastError:string|null; createdAt:string; completedAt:string|null }
export interface AdminAudit { id:string; attemptId:string; actor:string|null; action:string; targetId:string|null;
  targetKind:'CLIENT'|'ACCOUNT'|null; targetLabel:string|null; desiredStatus:AccessStatus|null; commandId:string|null; code:string; recordedAt:string }
export interface AdminPage<T> { items:T[]; nextCursor:string|null }
export interface ApiError { code: string; attemptId: string; clientKey?: string|null; reason?: string|null }
export interface Intent { version: 1; subject: string; request: TransferRequest; sourceLabel: string; destinationLabel: string; createdAt: string }
