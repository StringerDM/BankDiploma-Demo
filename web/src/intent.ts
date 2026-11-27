import type { Intent, TransferResult } from './types.ts';
import { MAX_MONEY } from './money.ts';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const intentKey = (subject: string) => `bank.intent.v1:bank:${subject}`;
export function readIntent(storage: Pick<Storage, 'getItem'>, subject: string): Intent|null {
  const text = storage.getItem(intentKey(subject));
  if (text === null) return null;
  const value = JSON.parse(text) as Intent;
  const r = value?.request;
  if (value.version !== 1 || value.subject !== subject || !r || !uuid.test(r.clientKey) || !uuid.test(r.sourceAccountId) || !uuid.test(r.destinationAccountId) ||
      r.sourceAccountId === r.destinationAccountId || !Number.isSafeInteger(r.amountMinor) || r.amountMinor <= 0 || r.amountMinor > MAX_MONEY ||
      typeof value.sourceLabel !== 'string' || typeof value.destinationLabel !== 'string' || typeof value.createdAt !== 'string') {
    throw new Error('Сохранённый перевод не удалось прочитать. Новая отправка заблокирована.');
  }
  return value;
}
export function matchesResult(intent: Intent, result: TransferResult): boolean {
  const r = intent.request;
  return result?.status === 'COMMITTED' && result.currency === 'RUB' && uuid.test(result.transferId) &&
    result.clientKey === r.clientKey && result.sourceAccountId === r.sourceAccountId &&
    result.destinationAccountId === r.destinationAccountId && result.amountMinor === r.amountMinor;
}
