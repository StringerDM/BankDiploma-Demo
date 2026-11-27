import {useEffect,useRef,useState} from 'react';
import {api,ApiFailure,errorMessage} from './api.ts';
import type {AccessStatus,AdminAudit,AdminClient,AdminCommand,AdminPage} from './types.ts';

type Intent={commandKey:string;kind:'CLIENT'|'ACCOUNT';id:string;status:AccessStatus;label:string};
const stateLabel=(status:AccessStatus)=>status==='ACTIVE'?'Доступен':'Заблокирован';
const codes:Record<string,string>={ACCOUNT_ACCESS_CHANGED:'Доступ к счёту изменён',CLIENT_CHANGE_PENDING:'Изменение доступа принято',
  IDENTITY_CHANGE_STARTED:'Проверяется доступ клиента',CLIENT_BLOCK_CONFIRMED:'Блокировка клиента подтверждена',
  CLIENT_UNBLOCK_CONFIRMED:'Доступ клиента восстановлен',IDENTITY_TIMEOUT:'Подтверждение доступа не получено вовремя',
  IDENTITY_UNAVAILABLE:'Сервис входа недоступен',IDENTITY_ACCESS_DENIED:'Сервис входа отклонил действие',
  IDENTITY_NOT_FOUND:'Учётная запись не найдена',IDENTITY_CONFIRMATION_FAILED:'Изменение доступа не подтверждено'};
const formatTime=(value:string)=>new Date(value).toLocaleString('ru-RU');
function Target({kind,id,label,status}:{kind:'CLIENT'|'ACCOUNT';id:string;label:string|null;status:AccessStatus}){
  return <div className="admin-target"><p><b>{kind==='CLIENT'?'Клиент':'Счёт'}: {label??'Обозначение недоступно'}</b></p>
    <p className="small break">Идентификатор {kind==='CLIENT'?'клиента':'счёта'}: {id}</p>
    <p>Действие: {status==='BLOCKED'?'заблокировать':'восстановить доступ'}</p></div>;
}
function params(limit:number,cursor:string|null,extra:Record<string,string>={}){
  const query=new URLSearchParams({limit:String(limit),...extra});if(cursor)query.set('cursor',cursor);return query;
}

export function AdminConsole(){
  const [tab,setTab]=useState<'clients'|'commands'|'audit'>('clients');
  const [query,setQuery]=useState(''),[filter,setFilter]=useState('');
  const [clients,setClients]=useState<AdminClient[]>([]),[clientCursor,setClientCursor]=useState<string|null>(null);
  const [commands,setCommands]=useState<AdminCommand[]>([]),[commandCursor,setCommandCursor]=useState<string|null>(null);
  const [events,setEvents]=useState<AdminAudit[]>([]),[eventCursor,setEventCursor]=useState<string|null>(null);
  const [loading,setLoading]=useState(false),[working,setWorking]=useState(false),[error,setError]=useState('');
  const [confirm,setConfirm]=useState<Intent|null>(null),[unknown,setUnknown]=useState<Intent|null>(null);
  const [receipt,setReceipt]=useState<AdminCommand|null>(null);
  const [retrying,setRetrying]=useState<AdminCommand|null>(null);
  const mounted=useRef(true),sequence=useRef(0);
  const confirmHeading=useRef<HTMLHeadingElement>(null),resultHeading=useRef<HTMLHeadingElement>(null);
  const unknownHeading=useRef<HTMLHeadingElement>(null),retryHeading=useRef<HTMLHeadingElement>(null);
  const trigger=useRef<HTMLElement|null>(null),returnFocus=useRef(false);

  useEffect(()=>{
    if(working)return;
    const heading=confirm?confirmHeading.current:unknown?unknownHeading.current:retrying?retryHeading.current:receipt?resultHeading.current:null;
    heading?.focus();
    if(returnFocus.current&&!confirm){trigger.current?.focus();returnFocus.current=false;}
  },[confirm,unknown,retrying,receipt,working]);

  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;sequence.current++;};},[]);
  async function load(more=false){
    const seq=++sequence.current;setLoading(true);setError('');
    try{
      if(tab==='clients'){
        const page=await api<AdminPage<AdminClient>>(`/admin/clients?${params(20,more?clientCursor:null,{query:filter})}`);
        if(seq!==sequence.current)return;setClients(old=>more?[...old,...page.items.filter(x=>!old.some(y=>x.id===y.id))]:page.items);setClientCursor(page.nextCursor);
      }else if(tab==='commands'){
        const page=await api<AdminPage<AdminCommand>>(`/admin/commands?${params(20,more?commandCursor:null)}`);
        if(seq!==sequence.current)return;setCommands(old=>more?[...old,...page.items.filter(x=>!old.some(y=>x.id===y.id))]:page.items);setCommandCursor(page.nextCursor);
      }else{
        const page=await api<AdminPage<AdminAudit>>(`/admin/audit?${params(50,more?eventCursor:null)}`);
        if(seq!==sequence.current)return;setEvents(old=>more?[...old,...page.items.filter(x=>!old.some(y=>x.id===y.id))]:page.items);setEventCursor(page.nextCursor);
      }
    }catch(e){if(seq===sequence.current)setError(errorMessage(e));}
    finally{if(seq===sequence.current)setLoading(false);}
  }
  useEffect(()=>{void load();return()=>{sequence.current++;};},[tab,filter]);
  function propose(kind:Intent['kind'],id:string,status:AccessStatus,label:string){
    trigger.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    setReceipt(null);setError('');setConfirm({commandKey:crypto.randomUUID(),kind,id,status,label});
  }
  function cancel(){returnFocus.current=true;setConfirm(null);}
  async function execute(intent:Intent,readOnly=false){
    setReceipt(null);setRetrying(null);setWorking(true);setError('');setConfirm(null);setUnknown(intent);
    try{
      const command=readOnly?await api<AdminCommand>(`/admin/command-results/${intent.commandKey}`)
        :await api<AdminCommand>(`/admin/${intent.kind==='CLIENT'?'clients':'accounts'}/${intent.id}/access`,{commandKey:intent.commandKey,status:intent.status});
      if(!mounted.current)return;setUnknown(null);setReceipt(command);
      if(command.status==='PENDING')setTab('commands');else await load();
    }catch(e){
      if(!mounted.current)return;setError(errorMessage(e));
      if(!readOnly&&e instanceof ApiFailure&&[400,403,404,409].includes(e.status))setUnknown(null);
    }finally{if(mounted.current)setWorking(false);}
  }
  async function retry(command:AdminCommand){
    setReceipt(null);setRetrying(command);setWorking(true);setError('');
    try{
      const result=await api<AdminCommand>(`/admin/commands/${command.id}/retry`,{});
      if(!mounted.current)return;setRetrying(null);setReceipt(result);await load();
    }catch(e){if(mounted.current)setError(errorMessage(e));}
    finally{if(mounted.current)setWorking(false);}
  }
  const disabled=loading||working||unknown!==null||confirm!==null;
  const cursor=tab==='clients'?clientCursor:tab==='commands'?commandCursor:eventCursor;
  return <main className="shell admin-console">
    <div className="section-title"><div><p className="eyebrow">Администратор</p><h1>Управление доступом</h1></div>
      <button className="secondary" disabled={loading||working} onClick={()=>void load()}>Обновить данные</button></div>
    <p className="muted">Блокировка счёта ограничивает переводы. Блокировка клиента также прекращает вход и его сеансы.</p>
    <nav className="tabs" aria-label="Администрирование">{([['clients','Клиенты'],['commands','Команды'],['audit','Аудит']] as const).map(([key,label])=>
      <button key={key} aria-current={tab===key?'page':undefined} disabled={working||confirm!==null} onClick={()=>setTab(key)}>{label}</button>)}</nav>
    {error&&<p className="notice error" role="alert">{error}</p>}{loading&&<p role="status">Загружаем данные…</p>}
    {unknown&&<section className="panel" aria-label="Результат административной команды уточняется"><h2 ref={unknownHeading} tabIndex={-1}>Результат уточняется</h2>
      <Target kind={unknown.kind} id={unknown.id} label={unknown.label} status={unknown.status}/>
      <p className="small break">Ключ команды: {unknown.commandKey}</p>
      <p>Ответ не получен. Проверьте сохранённый результат. Повтор использует тот же номер команды и действие.</p>
      <div className="actions"><button disabled={working} onClick={()=>void execute(unknown,true)}>Проверить результат</button>
        <button className="secondary" disabled={working} onClick={()=>void execute(unknown)}>Повторить ту же команду</button></div></section>}
    {retrying&&<section className="panel" aria-label="Повтор административной команды" data-command-id={retrying.id}>
      <h2 ref={retryHeading} tabIndex={-1}>{working?'Повторяем обработку':'Подтверждение повтора не получено'}</h2>
      <Target kind={retrying.targetKind} id={retrying.targetId} label={retrying.targetLabel} status={retrying.desiredStatus}/>
      <p className="small break">Номер команды: {retrying.id}</p>
      <p>При отсутствии ответа состояние могло измениться. Обновите список команд; повтор использует прежнюю команду.</p></section>}
    {receipt&&<section className="panel" role="status" aria-label="Результат административной команды" data-command-id={receipt.id}>
      <h2 ref={resultHeading} tabIndex={-1}>{receipt.status==='COMPLETE'?'Изменение подтверждено':'Изменение не завершено'}</h2>
      <Target kind={receipt.targetKind} id={receipt.targetId} label={receipt.targetLabel} status={receipt.desiredStatus}/>
      <p>{receipt.status==='PENDING'?'Полное прекращение или восстановление доступа пока не подтверждено. Повторите обработку в разделе «Команды».':'Команда завершена. Текущее состояние доступно в списке клиентов.'}</p>
      {receipt.lastError&&<p>{codes[receipt.lastError]??'Подтверждение не получено'}</p>}<p className="small break">Номер команды: {receipt.id}</p></section>}
    {confirm&&<section className="panel" role="dialog" aria-label="Подтверждение изменения доступа"><h2 ref={confirmHeading} tabIndex={-1}>Подтвердите изменение доступа</h2>
      <p>{confirm.label}: {confirm.status==='BLOCKED'?'заблокировать':'восстановить доступ'}.</p>
      {confirm.kind==='CLIENT'&&<p className="muted">Для блокировки также отключается вход и завершаются сеансы. Если подтверждение не получено, действие останется незавершённым.</p>}
      <div className="actions"><button disabled={working} onClick={()=>void execute(confirm)}>Подтвердить изменение</button>
        <button className="secondary" disabled={working} onClick={cancel}>Отмена</button></div></section>}
    {tab==='clients'&&<>
      <form className="admin-search" onSubmit={e=>{e.preventDefault();setFilter(query);}}><label>Имя клиента<input aria-label="Имя клиента" maxLength={100} value={query} onChange={e=>setQuery(e.target.value)} /></label><button className="secondary" disabled={loading||working}>Найти</button></form>
      {!loading&&!error&&!clients.length&&<p>Клиенты не найдены.</p>}
      {clients.map(client=><section className="panel admin-client" key={client.id} data-client-id={client.id}><div className="section-title"><div><h2>{client.name}</h2><p>Учётная запись: {stateLabel(client.status)}</p></div>
        <button className="secondary" disabled={disabled} onClick={()=>propose('CLIENT',client.id,client.status==='ACTIVE'?'BLOCKED':'ACTIVE',client.name)}>{client.status==='ACTIVE'?'Заблокировать клиента':'Восстановить доступ клиента'}</button></div>
        {client.accounts.map(account=><div className="admin-account" key={account.id} data-account-id={account.id}><div><b>{account.reference}</b><p>{stateLabel(account.status)}</p></div>
          <button className="link-button" disabled={disabled} onClick={()=>propose('ACCOUNT',account.id,account.status==='ACTIVE'?'BLOCKED':'ACTIVE',`Счёт ${account.reference}`)}>{account.status==='ACTIVE'?'Заблокировать счёт':'Разблокировать счёт'}</button></div>)}</section>)}
    </>}
    {tab==='commands'&&<>{!loading&&!error&&!commands.length&&<p>Команд пока нет.</p>}{commands.map(command=><article className="panel admin-command" key={command.id} data-command-id={command.id}>
      <h2>{command.targetKind==='CLIENT'?'Доступ клиента':'Доступ счёта'}: {command.desiredStatus==='BLOCKED'?'блокировка':'восстановление'}</h2>
      <Target kind={command.targetKind} id={command.targetId} label={command.targetLabel} status={command.desiredStatus}/>
      <p>{command.status==='COMPLETE'?'Завершено':'Не завершено'}</p><p className="muted small">{formatTime(command.createdAt)}</p>
      {command.lastError&&<p>{codes[command.lastError]??'Подтверждение не получено'}</p>}<p className="small break">Номер команды: {command.id}</p>
      {command.status==='PENDING'&&<button className="secondary" disabled={working||loading||unknown!==null} onClick={()=>void retry(command)}>Повторить обработку</button>}
    </article>)}</>}
    {tab==='audit'&&<>{!loading&&!error&&!events.length&&<p>Записей аудита пока нет.</p>}{events.map(event=><article className="panel admin-event" key={event.id} data-attempt-id={event.attemptId}>
      <p>{codes[event.code]??`Результат: ${event.code}`}</p><p className="muted small">{formatTime(event.recordedAt)}</p>
      {event.targetKind&&event.targetId&&event.desiredStatus&&<Target kind={event.targetKind} id={event.targetId} label={event.targetLabel} status={event.desiredStatus}/>}
      {!event.targetKind&&event.targetId&&<p className="small break">Объект попытки: {event.targetId}</p>}
      <p className="small break">Инициатор: {event.actor??'Не установлен'}</p><p className="small break">Попытка: {event.attemptId}</p>
      {event.commandId&&<p className="small break">Команда: {event.commandId}</p>}
    </article>)}</>}
    {cursor&&<button className="secondary" disabled={loading||working} onClick={()=>void load(true)}>Показать ещё</button>}
  </main>;
}
