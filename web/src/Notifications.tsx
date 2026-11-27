import {useEffect,useRef,useState} from 'react';
import {api,errorMessage} from './api.ts';
import {money} from './money.ts';
import type {BankNotification,NotificationPage,TransferResult} from './types.ts';

export function Notifications(){
  const [items,setItems]=useState<BankNotification[]>([]),[cursor,setCursor]=useState<string|null>(null);
  const [loading,setLoading]=useState(false),[error,setError]=useState('');
  const [detail,setDetail]=useState<TransferResult|null>(null),[detailError,setDetailError]=useState('');
  const [opening,setOpening]=useState(false),[reading,setReading]=useState<string|null>(null);
  const listSequence=useRef(0),detailSequence=useRef(0),mounted=useRef(true);
  async function load(more=false){
    const seq=++listSequence.current;setLoading(true);setError('');
    try{
      const params=new URLSearchParams({limit:'20'});if(more&&cursor)params.set('cursor',cursor);
      const page=await api<NotificationPage>(`/notifications?${params}`);
      if(seq!==listSequence.current)return;
      setItems(old=>more?[...old,...page.items.filter(x=>!old.some(y=>y.id===x.id))]:page.items);setCursor(page.nextCursor);
    }catch(e){if(seq===listSequence.current)setError(errorMessage(e));}
    finally{if(seq===listSequence.current)setLoading(false);}
  }
  useEffect(()=>{mounted.current=true;void load();return()=>{mounted.current=false;listSequence.current++;detailSequence.current++;};},[]);
  async function read(item:BankNotification){
    setReading(item.id);setError('');
    try{const saved=await api<BankNotification>(`/notifications/${item.id}/read`,{});if(mounted.current)setItems(old=>old.map(x=>x.id===saved.id?saved:x));}
    catch(e){if(mounted.current)setError(errorMessage(e));}finally{if(mounted.current)setReading(null);}
  }
  async function open(item:BankNotification){
    const seq=++detailSequence.current;setOpening(true);setDetail(null);setDetailError('');
    try{const value=await api<TransferResult>(`/transfers/${item.transferId}`);if(seq===detailSequence.current)setDetail(value);}
    catch(e){if(seq===detailSequence.current)setDetailError(errorMessage(e));}
    finally{if(seq===detailSequence.current)setOpening(false);}
  }
  return <>
    <div className="section-title"><div><p className="eyebrow">Ваши операции</p><h1>Уведомления</h1></div><button className="secondary" disabled={loading||reading!==null} onClick={()=>void load()}>Обновить уведомления</button></div>
    <p className="muted">Сообщение может появиться позже результата перевода. Завершённые операции доступны в истории.</p>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {loading&&<p role="status">Загружаем уведомления…</p>}
    {!loading&&!error&&!items.length&&<section className="panel empty"><h2>Уведомлений пока нет</h2><p>Сообщения о завершённых переводах появятся здесь.</p></section>}
    <div className="notification-list">{items.map(item=><article className="panel notification" key={item.id} data-transfer-id={item.transferId}>
      <p className="eyebrow">{item.readAt?'Прочитано':'Новое уведомление'}</p><h2>Перевод выполнен</h2><p className="result-amount">{money(item.amountMinor)}</p>
      <p className="muted small">{new Date(item.recordedAt).toLocaleString('ru-RU')}</p>
      <div className="actions"><button className="secondary" disabled={opening} onClick={()=>void open(item)}>Открыть перевод</button>
        {!item.readAt&&<button className="link-button" disabled={loading||reading!==null} onClick={()=>void read(item)}>{reading===item.id?'Сохраняем…':'Отметить прочитанным'}</button>}</div>
    </article>)}</div>
    {cursor&&<button className="secondary" disabled={loading||reading!==null} onClick={()=>void load(true)}>Показать ещё уведомления</button>}
    {(detail||opening||detailError)&&<section className="panel receipt" aria-label="Перевод из уведомления"><div className="section-title"><h2>Детали перевода</h2><button className="link-button" onClick={()=>{detailSequence.current++;setDetail(null);setDetailError('');setOpening(false);}}>Закрыть</button></div>
      {opening&&<p role="status">Загружаем детали…</p>}{detailError&&<p className="field-error" role="alert">{detailError}</p>}
      {detail&&<><p className="success-text">Перевод выполнен</p><p className="result-amount">{money(detail.amountMinor)}</p><p className="small break">Номер операции: {detail.transferId}</p></>}
    </section>}
  </>;
}
