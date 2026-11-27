import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { authNotice, currentIdentity, login, logout, onAuthChange } from './auth.ts';
import type { Identity } from './auth.ts';
import { api, ApiFailure, errorMessage } from './api.ts';
import { money, parseAmount } from './money.ts';
import { useTransfer } from './useTransfer.ts';
import { Notifications } from './Notifications.tsx';
import { AdminConsole } from './AdminConsole.tsx';
import type { Account, HistoryEntry, HistoryPage, Recipient, TransferResult } from './types.ts';

const accountLabel = (a: Account) => `${a.name} · ${a.reference}`;
const dateTime = (value: string) => new Date(value).toLocaleString('ru-RU');

export default function App() {
  const [identity, setIdentity] = useState(currentIdentity);
  const [notice, setNotice] = useState(authNotice);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => onAuthChange(() => { setIdentity(currentIdentity()); setNotice(authNotice()); }), []);
  async function leave() { setLeaving(true); await logout(); setLeaving(false); }
  return <>
    <header className="topbar"><div className="shell topbar-inner"><a href="/" className="brand"><span className="brand-icon">У</span> Учебный банк</a>
      <span className="demo-badge">Демонстрационный стенд</span>
      {identity && <div className="user"><span>{identity.name}</span><button className="link-button" onClick={() => void leave()} disabled={leaving}>Выйти</button></div>}
    </div></header>
    {leaving ? <main className="shell"><section className="panel"><h1>Завершаем сеанс…</h1><p role="status">Доступ к счетам закрыт. Ожидаем подтверждение выхода.</p></section></main> : !identity ? <main className="shell landing"><section className="welcome panel"><p className="eyebrow">Личный кабинет</p><h1>Ваши счета.<br/>Понятные переводы.</h1><p>Управляйте учебными счетами, переводите средства и просматривайте историю операций.</p>
      {notice && <p className="notice" role="status">{notice}</p>}
      <button className="primary" onClick={() => void login()}>Войти в личный кабинет <span aria-hidden="true">→</span></button>
      <p className="muted small">Вход с паролем и одноразовым кодом. Все клиенты и средства на этом стенде — синтетические.</p>
    </section><aside className="welcome-aside"><span className="eyebrow">Простой маршрут</span><ol><li><b>01</b><div>Войдите в свой кабинет<small>Пароль и второй фактор</small></div></li><li><b>02</b><div>Проверьте реквизиты<small>Счёт, получатель и сумма</small></div></li><li><b>03</b><div>Получите результат<small>Операция сохранится в истории</small></div></li></ol></aside></main>
      : identity.admin ? <AdminConsole key={identity.subject}/>
      : !identity.client ? <main className="shell"><section className="panel"><h1>Клиентские счета недоступны</h1><p>Эта учётная запись не предназначена для выполнения переводов. Войдите как клиент.</p></section></main>
      : <Bank key={identity.subject} identity={identity}/>}
    <footer className="shell footer"><span>ВКР · Система онлайн-банкинга</span><span>Учебный прототип. Без подключения к реальным счетам.</span></footer>
  </>;
}

function Bank({identity}: {identity: Identity}) {
  const [tab, setTab] = useState<'accounts'|'transfer'|'history'|'notifications'>('accounts');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountError, setAccountError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const transfer = useTransfer(identity.subject, () => setRevision(v => v + 1));
  useEffect(() => {
    let active = true; setLoading(true); setAccountError('');
    api<Account[]>('/accounts').then(data => { if (active) setAccounts([...data].sort((a,b) => a.reference.localeCompare(b.reference))); })
      .catch(error => { if (active) setAccountError(errorMessage(error)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);
  useEffect(() => { if (transfer.pending || transfer.result) setTab('transfer'); }, [transfer.pending, transfer.result]);
  return <main className="shell">
    <nav className="tabs" aria-label="Разделы кабинета">{([['accounts', 'Счета'], ['transfer', 'Перевод'], ['history', 'История'], ['notifications', 'Уведомления']] as const).map(([value,label]) => <button key={value} aria-current={tab === value ? 'page' : undefined} onClick={() => setTab(value)}>{label}</button>)}</nav>
    {accountError && <div className="notice error" role="alert">{accountError} <button className="link-button" onClick={() => setRevision(v => v+1)}>Обновить счета</button></div>}
    {tab === 'accounts' && <><div className="section-title"><div><p className="eyebrow">Обзор</p><h1>Мои счета</h1></div><button className="primary" disabled={loading || !!accountError || !accounts.length} onClick={() => setTab('transfer')}>Перевести средства <span aria-hidden="true">↗</span></button></div>
      <p className="muted">Средства в рублях. Доступны только ваши счета.</p>
      {loading ? <p role="status">Загружаем счета…</p> : !accountError && <div className="account-grid">{accounts.length ? accounts.map((a,i) => <article className={`account-card ${i === 0 ? 'featured' : ''}`} key={a.id}>
        <div className="card-top"><span className="account-symbol" aria-hidden="true">{i === 0 ? '↗' : '◇'}</span><span className="currency">RUB</span></div>
        <h2>{a.name}</h2><p className="account-reference">{a.reference} · Учебный счёт</p><strong className="balance">{money(a.balanceMinor)}</strong><p className="account-state">{a.status === 'ACTIVE' ? 'Доступен для переводов' : 'Переводы ограничены'}</p>
      </article>) : <p>У вас пока нет счетов.</p>}</div>}
      <section className="info-strip"><span aria-hidden="true">↔</span><div><b>Переводы внутри учебного банка</b><p>Между своими счетами или другому клиенту по демонстрационному номеру. Без комиссии.</p></div></section>
    </>}
    {tab === 'transfer' && <><div className="section-title"><div><p className="eyebrow">Внутри учебного банка · без комиссии</p><h1>Перевод средств</h1></div></div>
      {transfer.storageError && <p className="notice error" role="alert">{transfer.storageError}</p>}
      {!transfer.leader && <p className="notice" role="status">Переводом управляет другая вкладка. Закройте её, чтобы продолжить здесь.</p>}
      {transfer.result ? <section className="panel result"><span className="result-mark" aria-hidden="true">✓</span><h2>Перевод выполнен</h2><p className="result-amount">{money(transfer.result.value.amountMinor)}</p>
        <Summary source={transfer.result.intent.sourceLabel} destination={transfer.result.intent.destinationLabel} amount={transfer.result.value.amountMinor}/><p className="muted small">{dateTime(transfer.result.value.recordedAt)} · Номер операции <span className="break">{transfer.result.value.transferId}</span></p>
        <div className="actions"><button className="primary" onClick={transfer.clearResult}>Новый перевод</button><button className="secondary" onClick={() => setTab('history')}>Посмотреть историю</button></div></section>
        : transfer.pending ? <Pending transfer={transfer}/>
        : <TransferForm accounts={accounts} disabled={loading || !!accountError || !transfer.leader || !!transfer.storageError} begin={transfer.begin}/>}
      {transfer.message && <p className="notice" role="status">{transfer.message}</p>}
    </>}
    {tab === 'history' && <History accounts={accounts} revision={revision}/>}
    {tab === 'notifications' && <Notifications/>}
  </main>;
}

function Summary({source,destination,amount}: {source:string;destination:string;amount:number}) {
  return <dl className="summary"><div><dt>Откуда</dt><dd>{source}</dd></div><div><dt>Куда</dt><dd>{destination}</dd></div><div><dt>Сумма</dt><dd>{money(amount)}</dd></div><div><dt>Комиссия</dt><dd>Без комиссии</dd></div></dl>;
}

function Pending({transfer}: {transfer: ReturnType<typeof useTransfer>}) {
  const [confirmRetry, setConfirmRetry] = useState(false);
  const intent = transfer.pending!;
  return <section className="panel pending" aria-live="polite"><span className="eyebrow">Сохранённый перевод</span><h2>{transfer.busy ? 'Ожидаем ответ' : 'Результат уточняется'}</h2>
    <p>Не создавайте повторный перевод. Мы сохранили реквизиты и проверяем результат этой операции.</p>
    <Summary source={intent.sourceLabel} destination={intent.destinationLabel} amount={intent.request.amountMinor}/>
    <div className="actions"><button className="primary" disabled={!transfer.leader || transfer.busy} onClick={() => void transfer.check()}>Проверить результат</button><button className="secondary" disabled={!transfer.leader || transfer.busy} onClick={() => setConfirmRetry(true)}>Повторить этот запрос</button></div>
    {confirmRetry && <div className="notice"><p>Повтор может выполнить перевод, если ранее он не был выполнен. Счета и сумма останутся прежними.</p><button className="primary" disabled={transfer.busy || !transfer.leader} onClick={() => { setConfirmRetry(false); transfer.retry(); }}>Подтвердить повтор</button> <button className="link-button" onClick={() => setConfirmRetry(false)}>Продолжить ожидание</button></div>}
    <p className="small muted">Отсутствие результата не означает отмену. Ожидание не ограничено временем.</p>
  </section>;
}

function TransferForm({accounts, disabled, begin}: {accounts: Account[];disabled:boolean;begin:ReturnType<typeof useTransfer>['begin']}) {
  const available = accounts.filter(a => a.status === 'ACTIVE');
  const [sourceId, setSourceId] = useState(''), [destinationId, setDestinationId] = useState('');
  const [mode, setMode] = useState<'own'|'other'>('own');
  const [reference,setReference] = useState(''), [amountText,setAmountText] = useState('');
  type Field = 'source'|'destination'|'reference'|'amount';
  const [error,setError] = useState<{field:Field|null;message:string}|null>(null), [checking,setChecking] = useState(false);
  const [confirmation,setConfirmation] = useState<{source:Account;destination:Recipient;label:string;amount:number}|null>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const sourceInput = useRef<HTMLSelectElement>(null), destinationInput = useRef<HTMLSelectElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null), amountInput = useRef<HTMLInputElement>(null);
  const errorMessageElement = useRef<HTMLParagraphElement>(null), wasConfirming = useRef(false);
  const source = available.find(a => a.id === sourceId) ?? available[0];
  const destination = available.find(a => a.id === destinationId && a.id !== source?.id) ?? available.find(a => a.id !== source?.id);
  useEffect(() => { if (!disabled) sourceInput.current?.focus(); }, [disabled]);
  useEffect(() => {
    if (confirmation) confirmationHeading.current?.focus();
    else if (wasConfirming.current) amountInput.current?.focus();
    wasConfirming.current = !!confirmation;
  }, [confirmation]);
  useEffect(() => {
    if (!error || checking || disabled) return;
    const target = error.field === 'source' ? sourceInput.current : error.field === 'destination' ? destinationInput.current
      : error.field === 'reference' ? referenceInput.current : error.field === 'amount' ? amountInput.current : errorMessageElement.current;
    target?.focus();
  }, [error,checking,disabled]);
  const invalid = (field:Field) => error?.field === field;
  const describedBy = (field:Field) => invalid(field) ? 'transfer-error' : undefined;
  async function prepare(event: FormEvent) {
    event.preventDefault(); setError(null);
    let field:Field = 'source';
    try {
      if (!source) throw new Error('Выберите счёт списания.');
      field = 'amount';
      const amount = parseAmount(amountText);
      if (amount > source.balanceMinor) throw new Error('На счёте недостаточно средств.');
      setChecking(true);
      field = mode === 'own' ? 'destination' : 'reference';
      const recipient = mode === 'own' ? destination : await api<Recipient>(`/recipients/${encodeURIComponent(reference.trim().toUpperCase())}`);
      if (!recipient) throw new Error('Выберите счёт получателя.');
      if (recipient.id === source.id) throw new Error('Выберите разные счета.');
      setConfirmation({source,destination:recipient,label: mode === 'own' ? accountLabel(destination!) : `Учебный счёт · ${recipient.reference}`,amount});
    } catch (failure) {
      // A service/network failure is not evidence that the entered value is invalid.
      const invalidField = failure instanceof ApiFailure ? (failure.status === 404 ? field : null)
        : failure instanceof Error && failure.constructor === Error ? field : null;
      setError({field:invalidField,message:failure instanceof Error && failure.constructor === Error ? failure.message : errorMessage(failure)});
    }
    finally { setChecking(false); }
  }
  return <div className="transfer-layout"><section className="panel"><p className="eyebrow">Шаг 1 из 2</p><h2>Заполните реквизиты</h2>
    <form onSubmit={event => void prepare(event)}><fieldset disabled={disabled || checking || !!confirmation}>
      <div className="segmented"><button type="button" aria-pressed={mode==='own'} onClick={() => setMode('own')}>Между своими</button><button type="button" aria-pressed={mode==='other'} onClick={() => setMode('other')}>Другому клиенту</button></div>
      <label>Счёт списания<select ref={sourceInput} aria-invalid={invalid('source') || undefined} aria-describedby={describedBy('source')} value={source?.id ?? ''} onChange={e => setSourceId(e.target.value)}>{available.map(a => <option value={a.id} key={a.id}>{accountLabel(a)}</option>)}</select></label>
      <p className="field-hint">{source ? `Доступно ${money(source.balanceMinor)}` : 'Нет доступного счёта'}</p>
      {mode === 'own' ? <label>Счёт получателя<select ref={destinationInput} aria-invalid={invalid('destination') || undefined} aria-describedby={describedBy('destination')} value={destination?.id ?? ''} onChange={e => setDestinationId(e.target.value)}>{available.filter(a => a.id !== source?.id).map(a => <option value={a.id} key={a.id}>{accountLabel(a)}</option>)}</select></label>
        : <label>Демонстрационный номер получателя<input ref={referenceInput} aria-invalid={invalid('reference') || undefined} aria-describedby={invalid('reference') ? 'recipient-hint transfer-error' : 'recipient-hint'} value={reference} onChange={e => setReference(e.target.value)} placeholder="Например, B-001" maxLength={40} required autoComplete="off"/><span id="recipient-hint" className="field-hint">Точный номер учебного счёта, который сообщил получатель.</span></label>}
      <label>Сумма, ₽<input ref={amountInput} aria-invalid={invalid('amount') || undefined} value={amountText} onChange={e => setAmountText(e.target.value)} inputMode="decimal" placeholder="0,00" required aria-describedby={describedBy('amount')}/></label>
      {error && <p ref={errorMessageElement} tabIndex={-1} id="transfer-error" className="field-error" role="alert">{error.message}</p>}
      <button className="primary wide" type="submit">{checking ? 'Проверяем…' : 'Продолжить'}</button>
    </fieldset></form>
  </section><section className={`panel confirmation ${confirmation ? 'ready' : ''}`}><p className="eyebrow">Шаг 2 из 2</p><h2 ref={confirmationHeading} tabIndex={-1}>Проверьте и подтвердите</h2>
    {confirmation ? <><Summary source={accountLabel(confirmation.source)} destination={confirmation.label} amount={confirmation.amount}/><p className="small muted">Проверьте счета и сумму. После отправки изменить реквизиты этого перевода нельзя.</p>
      <button className="primary wide" disabled={disabled} onClick={() => begin({sourceAccountId:confirmation.source.id,destinationAccountId:confirmation.destination.id,amountMinor:confirmation.amount}, accountLabel(confirmation.source), confirmation.label)}>Перевести {money(confirmation.amount)}</button>
      <button className="link-button wide" onClick={() => setConfirmation(null)}>Вернуться к редактированию</button></>
      : <div className="confirmation-placeholder"><span aria-hidden="true">↔</span><p>Здесь появятся реквизиты.<br/>Средства отправятся только после вашего подтверждения.</p></div>}
  </section></div>;
}

function History({accounts,revision}: {accounts:Account[];revision:number}) {
  const [selected,setSelected] = useState(''), [from,setFrom] = useState('2020-01-01');
  const [to,setTo] = useState(new Date().toLocaleDateString('en-CA'));
  const [period,setPeriod] = useState({from,to});
  const [items,setItems] = useState<HistoryEntry[]>([]), [cursor,setCursor] = useState<string|null>(null);
  const [error,setError] = useState(''), [loading,setLoading] = useState(false);
  const [detail,setDetail] = useState<{entry:HistoryEntry;value:TransferResult}|null>(null);
  const [detailLoading,setDetailLoading] = useState(false), [detailError,setDetailError] = useState('');
  const requestSequence = useRef(0);
  const detailRequestSequence = useRef(0);
  const account = accounts.find(a => a.id===selected) ?? accounts[0];
  const query = () => {
    const start = new Date(`${period.from}T00:00:00`), end = new Date(`${period.to}T00:00:00`); end.setDate(end.getDate()+1);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start>=end) throw new Error('Проверьте даты периода.');
    return new URLSearchParams({from:start.toISOString(),to:end.toISOString(),limit:'10'});
  };
  async function load(more = false) {
    if (!account) return;
    const sequence = ++requestSequence.current;
    setLoading(true); setError('');
    try {
      const params = query(); if (more && cursor) params.set('cursor',cursor);
      const page = await api<HistoryPage>(`/accounts/${account.id}/history?${params}`);
      if (sequence !== requestSequence.current) return;
      setItems(old => more ? [...old,...page.items] : page.items); setCursor(page.nextCursor);
    } catch (failure) { if (sequence===requestSequence.current) setError(failure instanceof Error && !(failure instanceof Object && 'status' in failure) ? failure.message : errorMessage(failure)); }
    finally { if (sequence===requestSequence.current) setLoading(false); }
  }
  function closeDetail() {
    detailRequestSequence.current++;
    setDetail(null); setDetailLoading(false); setDetailError('');
  }
  useEffect(() => {
    setItems([]); setCursor(null); closeDetail(); void load();
    return () => { requestSequence.current++; detailRequestSequence.current++; };
  }, [account?.id,period,revision]);
  async function openDetail(entry:HistoryEntry) {
    const sequence=++detailRequestSequence.current;
    setDetail(null); setDetailError(''); setDetailLoading(true);
    try {
      const value=await api<TransferResult>(`/transfers/${entry.transferId}`);
      if (sequence===detailRequestSequence.current) setDetail({entry,value});
    } catch { if (sequence===detailRequestSequence.current) setDetailError('Не удалось загрузить детали операции.'); }
    finally { if (sequence===detailRequestSequence.current) setDetailLoading(false); }
  }
  return <><div className="section-title"><div><p className="eyebrow">Завершённые операции</p><h1>История переводов</h1></div></div>
    <form className="panel filters" onSubmit={e => { e.preventDefault(); closeDetail(); setPeriod({from,to}); }}><label>Счёт<select value={account?.id ?? ''} onChange={e => { closeDetail(); setSelected(e.target.value); }}>{accounts.map(a=><option value={a.id} key={a.id}>{accountLabel(a)}</option>)}</select></label><label>С<input type="date" value={from} onChange={e=>setFrom(e.target.value)} required/></label><label>По<input type="date" value={to} onChange={e=>setTo(e.target.value)} required/></label><button className="secondary" disabled={loading}>Показать</button></form>
    {error && <p className="notice error" role="alert">{error}</p>}
    {loading && <p role="status">Загружаем историю…</p>}
    {!loading && !error && !items.length && <section className="panel empty"><h2>За этот период переводов нет</h2><p>После завершения операции она появится здесь.</p></section>}
    <div className="history-list">{items.map(entry=><button className="history-row" key={entry.entryId} onClick={()=>void openDetail(entry)}><span className={`operation-icon ${entry.deltaMinor>0?'incoming':''}`} aria-hidden="true">{entry.deltaMinor>0?'↙':'↗'}</span><span className="operation-label"><b>{entry.deltaMinor>0?'Входящий перевод':'Исходящий перевод'}</b><small>{entry.counterpartyReference} · {dateTime(entry.recordedAt)}</small></span><span className={`operation-amount ${entry.deltaMinor>0?'positive':''}`}>{entry.deltaMinor>0?'+':''}{money(entry.deltaMinor)}</span><span aria-hidden="true">›</span></button>)}</div>
    {cursor && <button className="secondary" disabled={loading} onClick={()=>void load(true)}>Показать ещё</button>}
    {(detail || detailLoading || detailError) && <section className="panel receipt" aria-label="Детали перевода"><div className="section-title"><h2>Детали перевода</h2><button className="link-button" onClick={closeDetail}>Закрыть</button></div>
      {detailLoading && <p role="status">Загружаем детали…</p>}
      {detailError && <p className="field-error" role="alert">{detailError}</p>}
      {detail && <><p className="success-text">Выполнен</p><Summary source={detail.entry.deltaMinor<0 ? accountLabel(account!) : detail.entry.counterpartyReference} destination={detail.entry.deltaMinor>0 ? accountLabel(account!) : detail.entry.counterpartyReference} amount={detail.value.amountMinor}/><p className="muted small break">Номер операции: {detail.value.transferId}</p></>}
    </section>}
  </>;
}
