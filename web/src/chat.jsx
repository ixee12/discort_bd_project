import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Download, File, Hash, Megaphone, MessageCircle, Paperclip, Pencil, Pin, Plus,
  Reply, Send, SmilePlus, Trash2, Users, X,
} from 'lucide-react';
import { api, Avatar, dateLabel, Empty, IconButton, Loading, Notice, post, put, remove, retentionLabels, statusNames, titleOf } from './core';

const emoji = ['👍', '❤️', '🔥', '😂', '🎉', '👀'];
const timeOptions = { hour: '2-digit', minute: '2-digit' };

export function Chat({ me, room, server, friend, version, refreshChat, onRead, open, toggleMembers }) {
  const [pinned, setPinned] = useState(false);
  const [wantedPages, setWantedPages] = useState(1);
  const [history, setHistory] = useState({ rows: [], more: false, loaded: false });
  const [error, setError] = useState('');
  const [composerError, setComposerError] = useState('');
  const [draft, setDraft] = useState('');
  const [file, setFile] = useState(null);
  const [reply, setReply] = useState(null);
  const [edit, setEdit] = useState(null);
  const [picker, setPicker] = useState(null);
  const [busy, setBusy] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const chat = useRef(null);
  const textarea = useRef(null);
  const upload = useRef(null);
  const atBottom = useRef(true);
  const restoreScroll = useRef(null);
  const lastRead = useRef(null);
  const messageRequestId = useRef(null);
  const base = friend ? `/direct/${friend.id}` : `/rooms/${room.id}/messages`;
  const readPath = friend ? `${base}/read` : `/rooms/${room.id}/read`;
  const moderator = Boolean(server?.access.can_moderate);
  const muted = Boolean(server?.access.muted);
  const canWrite = !muted && (!room || (server.access.can_send_messages && (room.room_type !== 'announcement' || moderator)));

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        let rows = [];
        let more = true;
        let before = '';
        for (let page = 0; page < wantedPages && more; page++) {
          const params = new URLSearchParams();
          if (pinned) params.set('pinned', 'true');
          if (before) params.set('before', before);
          const { messages, has_more } = await api(`${base}?${params}`, { signal: controller.signal });
          rows = [...messages, ...rows];
          more = has_more;
          before = rows[0]?.id;
        }
        if (!controller.signal.aborted) {
          setHistory({ rows, more, loaded: true });
          setError('');
        }
      } catch (err) {
        if (!controller.signal.aborted) { setError(err.message); setHistory({ rows: [], more: false, loaded: true }); }
      }
    }
    load();
    return () => controller.abort();
  }, [base, version, wantedPages, pinned]);

  useLayoutEffect(() => {
    if (!chat.current) return;
    if (restoreScroll.current && history.loaded) {
      const { height, top } = restoreScroll.current;
      chat.current.scrollTop = Math.max(0, top + chat.current.scrollHeight - height);
      restoreScroll.current = null;
      return;
    }
    if (atBottom.current) chat.current.scrollTop = chat.current.scrollHeight;
  }, [history]);

  const newest = history.rows.at(-1)?.id;
  useEffect(() => {
    function markRead() {
      if (!newest || pinned || !nearBottom || document.hidden || lastRead.current === newest) return;
      lastRead.current = newest;
      put(readPath, { message_id: newest }).then(onRead).catch(() => {
        if (lastRead.current === newest) lastRead.current = null;
      });
    }
    const timeout = setTimeout(markRead, 160);
    document.addEventListener('visibilitychange', markRead);
    return () => { clearTimeout(timeout); document.removeEventListener('visibilitychange', markRead); };
  }, [newest, pinned, nearBottom, readPath, onRead]);

  function scroll() {
    const node = chat.current;
    const bottom = node.scrollHeight - node.clientHeight - node.scrollTop < 96;
    atBottom.current = bottom;
    setNearBottom(bottom);
  }
  function older() {
    const node = chat.current;
    if (restoreScroll.current) return;
    restoreScroll.current = { height: node.scrollHeight, top: node.scrollTop };
    atBottom.current = false;
    setWantedPages(value => value + 1);
  }
  function editMessage(message) {
    setEdit(message);
    setReply(null);
    setFile(null);
    setDraft(message.content || '');
    textarea.current?.focus();
  }
  function clearComposer() {
    setDraft(''); setFile(null); setReply(null); setEdit(null);
    setComposerError(''); messageRequestId.current = null;
  }
  function addFile(event) {
    const selected = event.target.files[0];
    event.target.value = '';
    if (!selected) return;
    if (selected.size > 20 * 1024 * 1024) {
      setComposerError('Максимальный размер файла — 20 МБ.');
      return;
    }
    if (selected.size === 0) { setComposerError('Этот файл пустой.'); return; }
    setFile(selected);
    setComposerError('');
    messageRequestId.current = null;
  }
  async function send(event) {
    event?.preventDefault();
    if (busy || !canWrite || (!draft.trim() && !file && !edit?.attachments?.length)) return;
    setBusy(true); setComposerError('');
    const id = messageRequestId.current ||= makeId();
    try {
      if (edit) await put(friend ? `${base}/${edit.id}` : `/messages/${edit.id}`, { content: draft });
      else if (file) {
        const form = new FormData();
        form.set('id', id); form.set('content', draft); form.set('file', file);
        if (reply) form.set('reply_to_id', reply.id);
        await post(base, form);
      } else await post(base, { content: draft, reply_to_id: reply?.id, id });
      if (!edit) { atBottom.current = true; setNearBottom(true); }
      clearComposer();
      refreshChat();
      requestAnimationFrame(() => textarea.current?.focus());
    } catch (err) { setComposerError(err.message); }
    finally { setBusy(false); }
  }
  function keydown(event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault(); send();
    }
    if (event.key === 'Escape' && (reply || edit)) clearComposer();
  }
  async function messageAction(action) {
    setComposerError('');
    try { await action(); refreshChat(); }
    catch (err) { setComposerError(err.message); }
  }
  function reactTo(message, symbol, active) {
    setPicker(null);
    messageAction(() => put(`/messages/${message.id}/reaction`, { emoji: symbol, active }));
  }
  const title = friend ? titleOf(friend) : room.name;
  const HeadingIcon = room?.room_type === 'announcement' ? Megaphone : Hash;
  const retention = friend ? 86400 : room.retention_seconds;
  const subtitle = [friend ? statusNames[friend.status] : room.topic,
    retention > 0 ? `Автоудаление: ${retentionLabels[retention]}` : null].filter(Boolean).join(' · ');
  return <div className="chat-pane">
    <div className="pane-header">
      {friend ? <Avatar person={friend} size="sm" presence /> :
        room.icon_url ? <Avatar person={room} size="sm" /> : <HeadingIcon size={22} />}
      <div className="pane-title"><h1>{title}</h1>{subtitle && <span>{subtitle}</span>}</div>
      <div className="pane-actions">
        {friend ? <IconButton icon={Users} label={`Профиль ${title}`} onClick={() => open('member', { person: friend })} />
          : <>
            <IconButton icon={Pin} label="Закреплённые сообщения" className={pinned ? 'selected' : ''} aria-pressed={pinned}
              onClick={() => { setPinned(!pinned); setWantedPages(1); setPicker(null); atBottom.current = true; }} />
            <IconButton icon={Users} label="Показать или скрыть участников" onClick={toggleMembers} />
          </>}
      </div>
    </div>
    {pinned && <div className="pinned-banner"><Pin size={16} /> Закреплённые сообщения</div>}
    <div className="chat-history" ref={chat} onScroll={scroll} aria-label="Сообщения">
      {!history.loaded ? <Loading /> : error ? <Empty icon={MessageCircle} title="Не удалось загрузить сообщения"
        actions={<button className="button button--primary" onClick={refreshChat}>Повторить</button>}>{error}</Empty>
        : history.rows.length === 0 ? <Empty icon={pinned ? Pin : friend ? MessageCircle : HeadingIcon}
          title={pinned ? 'Закреплённых сообщений пока нет' : friend ? `Диалог с ${title}` : `Начало канала «${title}»`}>
          {!pinned && (canWrite ? 'Отправьте первое сообщение.' : room?.topic)}
        </Empty> : <div className="message-list">
          {history.more && <div className="older"><button className="button button--quiet" onClick={older}>Загрузить ещё</button></div>}
          {history.rows.map((message, index) => {
            const yesterday = history.rows[index - 1];
            const day = new Date(message.created_at).toLocaleDateString('ru-RU');
            const divider = !yesterday || new Date(yesterday.created_at).toLocaleDateString('ru-RU') !== day;
            const author = message.sender_id === me.id ? { ...me, nickname: message.nickname } : { ...message, id: message.sender_id };
            return <div key={message.id}>
              {divider && <div className="date-divider"><time dateTime={message.created_at}>{dateLabel(message.created_at, { dateStyle: 'long' })}</time></div>}
              <article className={`message ${message.is_pinned ? 'message--pinned' : ''}`}>
                <Avatar person={author} />
                <div className="message-main">
                  {message.reply_to_id && <div className="message-reference"><Reply size={14} />
                    <strong>{message.reply_name || 'Сообщение'}</strong><span>{message.reply_content || 'Вложение или удалённое сообщение'}</span></div>}
                  <div className="message-byline"><strong>{titleOf(author)}</strong>
                    <time dateTime={message.created_at}>{dateLabel(message.created_at, timeOptions)}</time>
                    {message.is_pinned ? <Pin size={13} aria-label="Закреплено" /> : null}
                    {(message.is_edited || message.edited_at) && <span>изменено</span>}
                  </div>
                  {message.content && <div className="message-content"><MessageText text={message.content} /></div>}
                  {message.attachments?.map(attachment => <Attachment key={attachment.id} attachment={attachment} />)}
                  {message.reactions?.length > 0 && <div className="reactions">
                    {message.reactions.map(reaction => <button type="button" key={reaction.emoji_code} aria-pressed={Boolean(reaction.mine)}
                      disabled={muted} onClick={() => reactTo(message, reaction.emoji_code, !reaction.mine)}>
                      <span>{reaction.emoji_code}</span>{reaction.count}</button>)}
                    {!muted && <IconButton icon={Plus} label="Добавить реакцию" size={15} onClick={() => setPicker(picker === message.id ? null : message.id)} />}
                  </div>}
                </div>
                <div className="message-actions" aria-label="Действия с сообщением">
                  {!friend && !muted && <IconButton icon={SmilePlus} size={16} label="Реакция" onClick={() => setPicker(picker === message.id ? null : message.id)} />}
                  {!friend && canWrite && <IconButton icon={Reply} size={16} label="Ответить" onClick={() => {
                    if (edit) clearComposer(); setReply(message); setEdit(null); textarea.current?.focus();
                  }} />}
                  {moderator && <IconButton icon={Pin} size={16} label={message.is_pinned ? 'Открепить' : 'Закрепить'}
                    onClick={() => messageAction(() => put(`/messages/${message.id}/pin`, { pinned: !message.is_pinned }))} />}
                  {message.sender_id === me.id && canWrite && <IconButton icon={Pencil} size={16} label="Редактировать сообщение" onClick={() => editMessage(message)} />}
                  {(message.sender_id === me.id || moderator) && <IconButton icon={Trash2} size={16} label="Удалить сообщение"
                    onClick={() => open('confirm', { title: 'Удалить сообщение?', detail: 'Оно исчезнет из переписки.',
                      execute: async () => { await remove(friend ? `${base}/${message.id}` : `/messages/${message.id}`); refreshChat(); } })} />}
                </div>
                {!friend && picker === message.id && <div className="emoji-popover" role="group" aria-label="Выберите реакцию">
                  {emoji.map(symbol => <button key={symbol} onClick={() => reactTo(message, symbol,
                    !message.reactions?.some(reaction => reaction.emoji_code === symbol && reaction.mine))}>{symbol}</button>)}
                  <IconButton icon={X} label="Закрыть реакции" size={14} onClick={() => setPicker(null)} />
                </div>}
              </article>
            </div>;
          })}
        </div>}
    </div>
    {!pinned && <div className="composer-wrap">
      {composerError && <Notice>{composerError}</Notice>}
      {!canWrite ? <div className="composer-disabled">{muted ? 'На сервере у вас действует мут.' : 'Публиковать в этом канале могут модераторы.'}</div>
        : <form className="composer" onSubmit={send}>
          {(reply || edit) && <div className="composer-context">{edit ? <Pencil size={15} /> : <Reply size={15} />}
            <span>{edit ? 'Редактирование сообщения' : `Ответ для ${reply.display_name}`}</span>
            <IconButton icon={X} size={17} label="Отменить" onClick={clearComposer} /></div>}
          {file && <div className="composer-context"><Paperclip size={15} /><span>{file.name}</span>
            <IconButton icon={X} size={17} label="Убрать файл" onClick={() => setFile(null)} /></div>}
          <div className="composer-line">
            {!friend && !edit && <><input type="file" ref={upload} onChange={addFile} hidden />
              <IconButton icon={Paperclip} label="Прикрепить файл" onClick={() => upload.current?.click()} /></>}
            <textarea rows={1} ref={textarea} value={draft} maxLength={4000} aria-label="Сообщение"
              placeholder={friend ? `Сообщение для ${title}` : `Сообщение в #${title}`}
              onKeyDown={keydown} onChange={event => { setDraft(event.target.value); messageRequestId.current = null; }} />
            <button type="submit" className="send-button" aria-label={edit ? 'Сохранить сообщение' : 'Отправить сообщение'}
              title={edit ? 'Сохранить сообщение' : 'Отправить сообщение'} disabled={busy || (!draft.trim() && !file && !edit?.attachments?.length)}>
              <Send size={18} />
            </button>
          </div>
        </form>}
    </div>}
  </div>;
}

function MessageText({ text }) {
  return text.split(/(@[a-zA-Z0-9_.-]{3,32})/g).map((part, index) =>
    part.startsWith('@') && /^@[a-zA-Z0-9_.-]{3,32}$/.test(part) ? <span className="mention" key={index}>{part}</span> : part);
}

function Attachment({ attachment }) {
  const image = attachment.mime_type.startsWith('image/');
  const size = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(attachment.file_size_bytes / 1024);
  return <div className="attachment">
    {image && <a href={attachment.file_url} target="_blank" rel="noreferrer"><img src={attachment.file_url} alt={attachment.file_name} loading="lazy" /></a>}
    <a className="attachment-link" href={`${attachment.file_url}?download=true`}>
      <File size={21} /><span>{attachment.file_name}<small>{size} КБ</small></span><Download size={18} />
    </a>
  </div>;
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
