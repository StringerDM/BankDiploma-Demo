import { useEffect, useRef, useState } from 'react';
import { api, ApiFailure, errorMessage } from './api.ts';
import { currentIdentity } from './auth.ts';
import { intentKey, matchesResult, readIntent } from './intent.ts';
import type { Intent, TransferRequest, TransferResult } from './types.ts';

export function useTransfer(subject: string, refresh: () => void) {
  const [pending, setPending] = useState<Intent|null>(null);
  const [result, setResult] = useState<{intent: Intent; value: TransferResult}|null>(null);
  const [leader, setLeader] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [storageError, setStorageError] = useState('');
  const alive = useRef(true), ownsLock = useRef(false), working = useRef(false);
  const refreshRef = useRef(refresh); refreshRef.current = refresh;
  const permitted = () => alive.current && ownsLock.current && currentIdentity()?.subject === subject;
  const sync = () => {
    try { setPending(readIntent(localStorage, subject)); setStorageError(''); }
    catch { setStorageError('Не удалось прочитать сохранённый перевод. Новая отправка заблокирована.'); }
  };
  useEffect(() => {
    alive.current = true;
    sync();
    if (!navigator.locks) { setStorageError('Для отправки нужен браузер с поддержкой безопасной работы нескольких вкладок.'); return; }
    let release: (() => void)|undefined;
    const cancel = new AbortController();
    navigator.locks.request(`bank.transfer:bank:${subject}`, {signal: cancel.signal}, async () => {
      if (!alive.current) return;
      ownsLock.current = true; setLeader(true); sync();
      await new Promise<void>(resolve => { release = resolve; });
    }).catch(error => { if (error.name !== 'AbortError' && alive.current) setStorageError('Не удалось открыть перевод в этой вкладке.'); });
    const onStorage = (event: StorageEvent) => {
      if (event.key === intentKey(subject) || event.key === null) { sync(); refreshRef.current(); }
    };
    window.addEventListener('storage', onStorage);
    return () => { alive.current = false; ownsLock.current = false; cancel.abort(); release?.(); window.removeEventListener('storage', onStorage); };
  }, [subject]);

  function complete(intent: Intent, value: TransferResult) {
    if (!permitted()) return;
    if (!matchesResult(intent, value)) throw new Error('Result mismatch');
    if (readIntent(localStorage, subject)?.request.clientKey !== intent.request.clientKey) throw new Error('Stored intent changed');
    localStorage.removeItem(intentKey(subject));
    setPending(null); setResult({intent, value}); setMessage(''); refreshRef.current();
  }
  async function perform(intent: Intent, first: boolean) {
    if (!permitted() || working.current) return;
    working.current = true; setBusy(true); setMessage('');
    try { complete(intent, await api<TransferResult>('/transfers', intent.request)); }
    catch (error) {
      if (!permitted()) return;
      if (first && error instanceof ApiFailure && error.status === 422 && error.data?.code === 'REJECTED_ATTEMPT' &&
          error.data.clientKey === intent.request.clientKey && error.attemptId && error.attemptId === error.data.attemptId) {
        try { localStorage.removeItem(intentKey(subject)); setPending(null); setMessage(errorMessage(error)); }
        catch { setStorageError('Не удалось обновить сохранённый перевод. Новая отправка заблокирована.'); }
      } else { setMessage('Результат пока неизвестен. Счета и сумма сохранены; новый перевод недоступен до уточнения.'); }
    } finally { working.current = false; if (alive.current) setBusy(false); }
  }
  function begin(request: Omit<TransferRequest, 'clientKey'>, sourceLabel: string, destinationLabel: string) {
    if (!permitted() || working.current || storageError) return;
    try {
      if (readIntent(localStorage, subject)) { sync(); return; }
      const intent: Intent = {version: 1, subject, request: {...request, clientKey: crypto.randomUUID()}, sourceLabel, destinationLabel, createdAt: new Date().toISOString()};
      // Existence means unresolved after reload. Persist BEFORE any HTTP send.
      localStorage.setItem(intentKey(subject), JSON.stringify(intent));
      setPending(intent); setResult(null); void perform(intent, true);
    } catch { setStorageError('Не удалось сохранить перевод в браузере. Деньги не отправлены.'); }
  }
  async function check() {
    if (!permitted() || working.current || !pending) return;
    working.current = true; setBusy(true);
    try { complete(pending, await api<TransferResult>(`/transfer-results/${pending.request.clientKey}`)); }
    catch { if (alive.current) setMessage('Подтверждения пока нет. Это не означает отмену перевода.'); }
    finally { working.current = false; if (alive.current) setBusy(false); }
  }
  function retry() {
    if (!permitted() || working.current || storageError) return;
    try { const stored = readIntent(localStorage, subject); if (stored) void perform(stored, false); }
    catch { setStorageError('Не удалось прочитать сохранённый перевод.'); }
  }
  useEffect(() => {
    if (!pending || !leader) return;
    const timer = window.setInterval(() => { void check(); }, 5000);
    return () => clearInterval(timer);
  }, [pending, leader]);
  return {pending, result, leader, busy, message, storageError, begin, check, retry, clearResult: () => setResult(null)};
}
