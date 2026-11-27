// Bound the caller even when the underlying adapter does not support abort.
// Session invalidation must separately fence a late adapter callback.
export function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, {once: true});
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export const AUTH_TIMEOUT_MS = 8000;
export const API_TIMEOUT_MS = 12000;
