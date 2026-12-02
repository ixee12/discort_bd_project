import { useState } from 'react';
import { Ban, History, Search, Server, Shield, ShieldCheck, Trash2, Users } from 'lucide-react';
import { Avatar, dateLabel, Empty, Field, Loading, Modal, Notice, post, put, titleOf, useAction, useResource } from './core';

const sections = {
  servers: { label: 'Серверы', icon: Server, search: 'Название, UUID или логин владельца', empty: 'Серверы не найдены' },
  users: { label: 'Аккаунты', icon: Users, search: 'Имя, логин или UUID пользователя', empty: 'Аккаунты не найдены' },
  audit: { label: 'Журнал', icon: History, empty: 'Действий пока нет' },
};

const commands = {
  delete: { title: 'Удалить сервер?', label: 'Удалить сервер', success: 'Сервер удалён',
    detail: 'Каналы, сообщения и приглашения сервера будут удалены.' },
  ban: { title: 'Заблокировать аккаунт?', label: 'Заблокировать', success: 'Аккаунт заблокирован',
    detail: 'Пользователь потеряет доступ ко всему Discort и будет отключён от активных сессий.' },
  unban: { title: 'Разблокировать аккаунт?', label: 'Разблокировать', success: 'Блокировка снята',
    detail: 'Пользователь сможет снова войти в Discort.' },
};

const auditLabels = { server_delete: 'Сервер удалён', account_ban: 'Аккаунт заблокирован', account_unban: 'Блокировка снята' };

export function AdminPanel({ notify, refresh }) {
  const [section, setSection] = useState('servers');
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState(null);
  const metadata = sections[section];
  const params = new URLSearchParams({ page });
  if (search && metadata.search) params.set('q', search);
  const { data, error } = useResource(`/admin/${section}?${params}`, version);
  function select(next) {
    setSection(next); setInput(''); setSearch(''); setPage(1);
  }
  function completed(message) {
    if (page > 1 && data?.items.length === 1 && selected?.type === 'delete') setPage(page - 1);
    setSelected(null);
    setVersion(value => value + 1);
    refresh();
    notify(message);
  }

  return <>
    <div className="pane-header"><Shield size={22} /><h1>Админ-панель Discort</h1></div>
    <div className="page-scroll">
      <section className="admin-page">
        <div className="tabs admin-tabs" aria-label="Разделы администрирования">
          {Object.entries(sections).map(([id, { label, icon: Icon }]) =>
            <button key={id} aria-pressed={section === id} className={section === id ? 'selected' : ''} onClick={() => select(id)}>
              <Icon size={16} /> {label}
            </button>)}
        </div>
        {metadata.search && <form className="search-form" onSubmit={event => {
          event.preventDefault(); setSearch(input.trim()); setPage(1);
        }}>
          <Search size={18} /><input aria-label={metadata.search} value={input}
            placeholder={metadata.search} onChange={event => setInput(event.target.value)} maxLength={100} />
          <button className="button button--quiet">Найти</button>
        </form>}
        {error ? <Notice>{error}</Notice> : !data ? <Loading /> : !data.items.length ?
          <Empty title={metadata.empty} icon={metadata.icon} /> : <ul className="admin-list">
            {data.items.map(item => <li key={item.id} className="admin-row">
              {section === 'servers' ? <ServerRow item={item} select={setSelected} /> :
                section === 'users' ? <UserRow item={item} select={setSelected} /> : <AuditRow item={item} />}
            </li>)}
          </ul>}
        {(page > 1 || data?.has_more) && <nav className="admin-paging" aria-label="Страницы">
          <button className="button button--quiet" disabled={page === 1} onClick={() => setPage(page - 1)}>Назад</button>
          <span>Страница {page}</span>
          <button className="button button--quiet" disabled={!data?.has_more} onClick={() => setPage(page + 1)}>Дальше</button>
        </nav>}
      </section>
    </div>
    {selected && <AdminConfirmation selection={selected} close={() => setSelected(null)} completed={completed} />}
  </>;
}

function ServerRow({ item, select }) {
  return <>
    <Avatar person={item} />
    <div className="admin-entry">
      <strong className="server-name">{item.name}</strong>
      <small>@{item.owner_username} · {item.member_count} уч. · {item.visibility === 'private' ? 'По приглашению' : 'Открытый'}</small>
    </div>
    <button className="button button--danger admin-action" aria-label={`Удалить сервер ${item.name}`}
      onClick={() => select({ type: 'delete', item })}><Trash2 size={16} /> Удалить</button>
  </>;
}

function UserRow({ item, select }) {
  return <>
    <Avatar person={item} />
    <div className="admin-entry">
      <strong>{titleOf(item)}</strong>
      <small>@{item.username}{Boolean(item.platform_admin) && ' · Администратор Discort'}</small>
      {Boolean(item.banned) && <p className="admin-blocked">
        {item.expires_at ? `Заблокирован до ${dateLabel(item.expires_at)}` : 'Заблокирован бессрочно'} · {item.reason}
      </p>}
    </div>
    {!item.platform_admin && (item.banned ?
      <button className="button button--quiet admin-action" aria-label={`Разблокировать @${item.username}`}
        onClick={() => select({ type: 'unban', item })}><ShieldCheck size={16} /> Разблокировать</button> :
      <button className="button button--danger admin-action" aria-label={`Заблокировать @${item.username}`}
        onClick={() => select({ type: 'ban', item })}><Ban size={16} /> Заблокировать</button>)}
  </>;
}

function AuditRow({ item }) {
  return <>
    <span className="admin-audit-icon" aria-hidden="true"><History size={18} /></span>
    <div className="admin-entry">
      <strong>{auditLabels[item.action]} · {item.target_name}</strong>
      <small>@{item.actor_username} · {dateLabel(item.created_at)}</small>
      <p>{item.reason}</p>
    </div>
  </>;
}

function AdminConfirmation({ selection, close, completed }) {
  const { item, type } = selection;
  const command = commands[type];
  const { busy, error, run } = useAction();
  return <Modal title={command.title} close={() => { if (!busy) close(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const reason = values.get('reason').trim();
      run(async () => {
        if (type === 'delete') await post(`/admin/servers/${item.id}/delete`, { reason });
        else if (type === 'ban') await put(`/admin/users/${item.id}/ban`, {
          reason, hours: values.get('hours') ? Number(values.get('hours')) : null,
        });
        else await put(`/admin/users/${item.id}/unban`, { reason });
        completed(command.success);
      });
    }}>
      <strong>{type === 'delete' ? item.name : `@${item.username}`}</strong>
      <p className="muted">{command.detail}</p>
      <Field label="Причина для журнала"><textarea data-autofocus name="reason" rows={3} maxLength={500} required /></Field>
      {type === 'ban' && <Field label="Срок блокировки, часов" hint="Оставьте пустым для бессрочной блокировки">
        <input type="number" name="hours" min={1} max={8760} />
      </Field>}
      {error && <Notice>{error}</Notice>}
      <div className="form-actions">
        <button type="button" className="button button--quiet" disabled={busy} onClick={close}>Отмена</button>
        <button className={`button ${type === 'unban' ? 'button--primary' : 'button--danger'}`} disabled={busy}>
          {busy ? 'Подождите…' : command.label}
        </button>
      </div>
    </form>
  </Modal>;
}
