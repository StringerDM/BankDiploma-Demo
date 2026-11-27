import Keycloak from 'keycloak-js';
import { AUTH_TIMEOUT_MS, withAbort } from './deadline.ts';

function identityOrigin() {
  if (location.hostname !== 'localhost') return location.origin;
  const port = import.meta.env.VITE_IDENTITY_PORT ?? '18443';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Invalid local identity port');
  }
  return `${location.protocol}//localhost:${port}`;
}
export const identityUrl = identityOrigin();
const keycloak = new Keycloak({url: identityUrl, realm: 'bank', clientId: 'bank-web'});
export interface Identity { subject: string; name: string; client: boolean; admin: boolean }
export interface SessionStamp { generation: number; signal: AbortSignal }
let phase: 'initializing'|'active'|'closed' = 'initializing';
let generation = 0;
const lifetime = new AbortController();
let notice = '';
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());
const endedMessage = 'Сеанс завершён. Войдите снова; незавершённый перевод сохранён.';
const unavailableMessage = 'Сервис входа недоступен. Войдите снова; незавершённый перевод сохранён.';

export function currentIdentity(): Identity|null {
  if (phase !== 'active' || !keycloak.authenticated || !keycloak.subject) return null;
  return {subject: keycloak.subject, name: String(keycloak.tokenParsed?.given_name ?? keycloak.tokenParsed?.preferred_username ?? 'Клиент'),
    client: keycloak.hasRealmRole('CLIENT') && !keycloak.hasRealmRole('ADMIN'),
    admin: keycloak.hasRealmRole('ADMIN') && !keycloak.hasRealmRole('CLIENT')};
}
export function sessionStamp(): SessionStamp {
  const stamp = {generation, signal: lifetime.signal};
  assertSession(stamp);
  return stamp;
}
export function assertSession(stamp: SessionStamp) {
  if (stamp.generation !== generation || stamp.signal.aborted || !currentIdentity()) throw new Error(endedMessage);
}
export const authNotice = () => notice;
export const onAuthChange = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
// A closed page never reactivates its adapter. Explicit login navigates to
// Keycloak; a fresh callback page initializes a new session lifetime.
export const login = () => keycloak.login({redirectUri: `${location.origin}/`});
function closeSession(message: string) {
  phase = 'closed';
  generation++;
  notice = message;
  lifetime.abort(new Error(endedMessage));
  keycloak.clearToken();
  emit();
}
export function expireSession(stamp?: SessionStamp) {
  if (phase === 'active' && (!stamp || stamp.generation === generation)) closeSession(endedMessage);
}
keycloak.onAuthSuccess = () => { if (phase === 'closed') keycloak.clearToken(); };
keycloak.onAuthRefreshSuccess = () => {
  // setToken runs BEFORE this callback. Clear late tokens and never reopen the
  // phase, including after a logout not confirmed by the server.
  if (phase !== 'active') { keycloak.clearToken(); return; }
  emit();
};
keycloak.onAuthLogout = () => { if (phase === 'active') closeSession(endedMessage); };
keycloak.onAuthRefreshError = () => { if (phase === 'active') closeSession(unavailableMessage); };
keycloak.onTokenExpired = () => { if (phase === 'active') void accessToken().catch(() => {}); };

export async function initializeAuth() {
  try {
    await withAbort(keycloak.init({onLoad: 'check-sso', pkceMethod: 'S256', responseMode: 'query', checkLoginIframe: false}),
      AbortSignal.timeout(AUTH_TIMEOUT_MS));
    if (phase !== 'initializing') return;
    if (keycloak.authenticated && keycloak.subject) phase = 'active';
    else closeSession(keycloak.authenticated ? 'Сервис входа не передал идентификатор пользователя. Обратитесь к администратору стенда.' : '');
  } catch { closeSession(unavailableMessage); }
}
export async function accessToken(signal?: AbortSignal): Promise<string> {
  const stamp = sessionStamp();
  const deadline = AbortSignal.any([stamp.signal, AbortSignal.timeout(AUTH_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  try {
    deadline.throwIfAborted();
    await withAbort(keycloak.updateToken(10), deadline);
    assertSession(stamp);
    deadline.throwIfAborted();
    if (!keycloak.token) throw new Error(endedMessage);
    return keycloak.token;
  } catch {
    if (phase === 'active' && stamp.generation === generation) closeSession(unavailableMessage);
    throw new Error(endedMessage);
  }
}
export async function logout() {
  const refresh = keycloak.refreshToken;
  // Revoke local permission before awaiting network; cancel old API callers.
  closeSession('Завершаем сеанс…');
  try {
    if (!refresh) throw new Error();
    const response = await fetch(`${identityUrl}/realms/bank/protocol/openid-connect/logout`, {
      method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, credentials: 'omit',
      body: new URLSearchParams({client_id: 'bank-web', refresh_token: refresh}), signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error();
    notice = 'Сеанс завершён. Данные закрыты.';
  } catch { notice = 'Данные закрыты. Завершение сеанса на сервере не подтверждено. Повторите вход и выход, когда сервис станет доступен.'; }
  finally { keycloak.clearToken(); emit(); }
}
