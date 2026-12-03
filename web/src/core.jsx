import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Check, Circle, LoaderCircle, Upload, X } from 'lucide-react';
import discortMask from './discort-mask.svg';
import { HubConnectionBuilder, LogLevel } from '@microsoft/signalr';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, options = {}) {
  const { body, method = 'GET', signal, silent = false } = options;
  const headers = { 'X-Discort-Request': '1' };
  if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, {
    method, signal, credentials: 'same-origin', headers,
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    if (response.status === 401 && !silent) window.dispatchEvent(new Event('discort:unauthorized'));
    const fallback = {
      400: 'Проверьте введённые данные.',
      401: 'Войдите в аккаунт.',
      403: 'Для этого действия недостаточно прав.',
      404: 'Запись недоступна или удалена.',
      413: 'Файл слишком большой.',
      429: 'Слишком много запросов. Повторите чуть позже.',
    };
    throw new ApiError(response.status, details.error || fallback[response.status] || 'Ошибка соединения. Попробуйте ещё раз.');
  }
  return response.status === 204 ? undefined : response.json();
}

export const put = (path, body) => api(path, { method: 'PUT', body });
export const post = (path, body) => api(path, { method: 'POST', body });
export const remove = (path) => api(path, { method: 'DELETE' });

export const titleOf = (item) => item?.nickname || item?.display_name || item?.name || item?.username || '';
export const statusNames = { online: 'В сети', idle: 'Отошёл', dnd: 'Не беспокоить', offline: 'Не в сети' };
export const retentionLabels = {
  0: 'Выключено', 30: '30 секунд', 300: '5 минут', 900: '15 минут', 3600: '1 час', 86400: '24 часа',
};

export function Avatar({ person, size = 'md', presence = false }) {
  const name = titleOf(person) || '?';
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => [...part][0]).join('').toUpperCase();
  const color = [...(person?.id || name)].reduce((value, char) => (value + char.codePointAt(0)) % 6, 0);
  return (
    <span className={`avatar avatar--${size} avatar--${color}`} aria-hidden="true">
      {person?.avatar_url || person?.icon_url
        ? <img src={person.avatar_url || person.icon_url} alt="" />
        : <span>{initials}</span>}
      {presence && <i className={`presence presence--${person?.status || 'offline'}`} />}
    </span>
  );
}

export function Brand({ text = true }) {
  return <span className="brand"><img className="brand-mark" src={discortMask} alt="" />
    {text && <span>Discort</span>}</span>;
}

export function IconButton({ icon: Icon, label, className = '', size = 18, ...props }) {
  return <button type="button" className={`icon-button ${className}`} title={label} aria-label={label} {...props}>
    <Icon size={size} aria-hidden="true" />
  </button>;
}

export function Empty({ icon: Icon = Circle, title, children, actions }) {
  return <div className="empty"><span className="empty-icon"><Icon size={31} strokeWidth={1.65} /></span>
    <h2>{title}</h2>{children && <p>{children}</p>}{actions && <div className="empty-actions">{actions}</div>}
  </div>;
}

export function Loading({ label = 'Загрузка…' }) {
  return <div className="loading" role="status"><LoaderCircle className="spin" size={20} /> {label}</div>;
}

export function Notice({ children, success = false }) {
  const Icon = success ? Check : AlertCircle;
  return <div role={success ? 'status' : 'alert'} className={`notice ${success ? 'notice--ok' : ''}`}>
    <Icon size={17} /> <span>{children}</span>
  </div>;
}

export function Modal({ title, children, close, wide = false, softShade = false }) {
  const label = useId();
  const panel = useRef(null);
  const closer = useRef(close);
  closer.current = close;
  useEffect(() => {
    const before = document.activeElement;
    const first = panel.current?.querySelector('[data-autofocus], input:not([type=hidden]), textarea, select, button');
    first?.focus();
    function keys(event) {
      if (event.key === 'Escape') closer.current();
      if (event.key !== 'Tab' || !panel.current) return;
      const focusable = [...panel.current.querySelectorAll('button:not(:disabled), input:not(:disabled):not([type=hidden]), [href], select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')]
        .filter(node => node.getClientRects().length > 0);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && (document.activeElement === first || !panel.current.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    }
    document.addEventListener('keydown', keys);
    return () => { document.removeEventListener('keydown', keys); before?.focus(); };
  }, []);
  return <div className={`modal-layer${softShade ? ' modal-layer--soft' : ''}`} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section ref={panel} className={`modal ${wide ? 'modal--wide' : ''}`} aria-modal="true" role="dialog" aria-labelledby={label}>
      <header className="modal-head"><h2 id={label}>{title}</h2><IconButton icon={X} label="Закрыть" onClick={close} /></header>
      <div className="modal-body">{children}</div>
    </section>
  </div>;
}

function validationMessage(input, patternMessage) {
  const { validity } = input;
  if (validity.badInput) return 'Введите число.';
  if (validity.valueMissing) return 'Заполните это поле.';
  if (validity.typeMismatch && input.type === 'email') return 'Введите корректный адрес почты.';
  if (validity.patternMismatch && patternMessage) return patternMessage;
  if (validity.tooShort) return `Минимум ${input.minLength} символов.`;
  if (validity.tooLong) return `Максимум ${input.maxLength} символов.`;
  if (validity.rangeUnderflow) return `Минимальное значение — ${input.min}.`;
  if (validity.rangeOverflow) return `Максимальное значение — ${input.max}.`;
  return input.validationMessage;
}

export function Field({ label, children, hint, error, invalid = false, patternMessage }) {
  const id = useId();
  const [localError, setLocalError] = useState('');
  const message = localError || error;
  const hasError = Boolean(message || invalid);
  const control = isValidElement(children) ? cloneElement(children, {
    'aria-invalid': hasError || undefined,
    'aria-describedby': [children.props['aria-describedby'], message ? id : null].filter(Boolean).join(' ') || undefined,
  }) : children;
  return <label className="field" onInvalid={event => {
    event.preventDefault();
    const input = event.target;
    setLocalError(validationMessage(input, patternMessage));
    if (input.form?.querySelector(':invalid:not(fieldset)') === input) input.focus();
  }} onInput={() => { if (localError) setLocalError(''); }}>
    <span>{label}</span>{control}
    {message ? <small className="field-error" id={id} role="alert">{message}</small> : hint && <small>{hint}</small>}
  </label>;
}

export function ImageField({ label, value, onChange, round }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function upload(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setError('');
    setBusy(true);
    try {
      const form = new FormData();
      form.set('file', file);
      onChange((await post('/images', form)).url);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return <div className="image-field">
    {value && <img className={round ? 'image-preview--round' : undefined} src={value} alt="" />}
    <label className="button button--quiet upload-button"><Upload size={16} /> {busy ? 'Загрузка…' : label}
      <input type="file" onChange={upload} accept="image/png,image/jpeg,image/gif,image/webp" disabled={busy} />
    </label>
    {value && <IconButton icon={X} label={`Удалить изображение: ${label}`} onClick={() => onChange(null)} />}
    {error && <Notice>{error}</Notice>}
  </div>;
}

export function useAction(onError) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  async function run(action) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    try { return await action(); }
    catch (err) { if (!onError?.(err)) setError(err.message || 'Не удалось выполнить действие.'); }
    finally { active.current = false; setBusy(false); }
  }
  return { run, busy, error, setError };
}

export function useResource(path, version = 0) {
  const [value, setValue] = useState({ path: null, data: null, error: '' });
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then(data => setValue({ path, data, error: '' }))
      .catch(error => {
        if (!controller.signal.aborted) setValue({ path, data: null, error: error.message });
      });
    return () => controller.abort();
  }, [path, version]);
  return value.path === path ? value : { data: null, error: '' };
}

export function useRealtime(onChange) {
  const notify = useRef(onChange);
  notify.current = onChange;
  const [connection, setConnection] = useState(null);
  const [status, setStatus] = useState('connecting');
  useEffect(() => {
    let active = true;
    let retry;
    const hub = new HubConnectionBuilder().withUrl('/hubs/chat')
      .configureLogging(LogLevel.Error).withAutomaticReconnect([0, 1500, 4000, 10000]).build();
    hub.on('Changed', event => notify.current(event));
    hub.onreconnecting(() => { if (active) setStatus('connecting'); });
    hub.onreconnected(() => {
      if (active) { setStatus('online'); notify.current({ kind: 'reconnect' }); }
    });
    hub.onclose(() => {
      if (active) { setStatus('offline'); notify.current({ kind: 'closed' }); retry = setTimeout(connect, 4500); }
    });
    async function connect() {
      try {
        await hub.start();
        if (active) {
          setConnection(hub);
          setStatus('online');
          notify.current({ kind: 'reconnect' });
        }
      } catch {
        if (active) { setStatus('offline'); retry = setTimeout(connect, 4500); }
      }
    }
    connect();
    return () => { active = false; clearTimeout(retry); void hub.stop(); };
  }, []);
  return { connection, status };
}

export function dateLabel(value, options = { dateStyle: 'medium', timeStyle: 'short' }) {
  return value ? new Intl.DateTimeFormat('ru-RU', options).format(new Date(value)) : '—';
}

export function inviteCode(text) {
  const value = text.trim();
  const match = value.match(/\/join\/([a-zA-Z0-9_-]{1,32})(?:[/?#]|$)/);
  return match?.[1] ?? value;
}
