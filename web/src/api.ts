import { accessToken, assertSession, expireSession, sessionStamp } from './auth.ts';
import { API_TIMEOUT_MS, withAbort } from './deadline.ts';
import type { ApiError } from './types.ts';
export class ApiFailure extends Error {
  status: number; data: ApiError|null; attemptId: string|null;
  constructor(status: number, data: ApiError|null, attemptId: string|null) {
    super('Запрос не выполнен.'); this.status = status; this.data = data; this.attemptId = attemptId;
  }
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const stamp = sessionStamp();
  // One deadline covers token acquisition, bank request AND response body.
  const signal = AbortSignal.any([stamp.signal, AbortSignal.timeout(API_TIMEOUT_MS)]);
  const token = await accessToken(signal);
  assertSession(stamp);
  signal.throwIfAborted();
  const response = await withAbort(fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'omit', cache: 'no-store',
    headers: {Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body), signal,
  }), signal);
  assertSession(stamp);
  signal.throwIfAborted();
  // Authentication has already failed when headers arrive. A stalled or
  // malformed body must not postpone closing this session.
  if (response.status === 401) {
    const attemptId = response.headers.get('X-Attempt-Id');
    expireSession(stamp);
    throw new ApiFailure(401, null, attemptId);
  }
  const data = await withAbort(response.json().catch(() => null), signal);
  assertSession(stamp);
  signal.throwIfAborted();
  if (!response.ok) {
    throw new ApiFailure(response.status, data, response.headers.get('X-Attempt-Id'));
  }
  if (data === null) throw new Error('Не удалось прочитать ответ.');
  return data as T;
}
const messages: Record<string, string> = {
  INSUFFICIENT_FUNDS: 'На счёте недостаточно средств.', ACCOUNT_BLOCKED: 'Один из счетов недоступен для перевода.',
  DESTINATION_NOT_FOUND: 'Счёт получателя не найден.', RECIPIENT_NOT_FOUND: 'Получатель с таким номером не найден.',
  BALANCE_LIMIT: 'Перевод превышает допустимый остаток получателя.', SAME_ACCOUNT: 'Выберите разные счета.',
  SOURCE_ACCESS_DENIED: 'Счёт списания недоступен.', CLIENT_ACCESS_DENIED: 'Доступ к счетам закрыт.',
  INVALID_HISTORY_QUERY: 'Проверьте период истории.',
  ADMIN_COMMAND_PENDING: 'Предыдущее изменение доступа ещё не завершено. Откройте команды и повторите его обработку.',
  ADMIN_KEY_CONFLICT: 'Номер команды уже связан с другим действием.', ADMIN_TARGET_NOT_FOUND: 'Клиент или счёт не найден.',
  ADMIN_COMMAND_NOT_FOUND: 'Команда пока не найдена. Проверьте результат или повторите то же действие.',
  INVALID_ADMIN_QUERY: 'Проверьте параметры поиска.',
};
export function errorMessage(error: unknown): string {
  if (error instanceof ApiFailure) return messages[error.data?.reason ?? error.data?.code ?? ''] ?? 'Не удалось выполнить запрос. Попробуйте ещё раз.';
  return 'Не удалось связаться с сервисом. Попробуйте ещё раз.';
}
