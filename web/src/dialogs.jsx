import { useState } from 'react';
import { Bell, Copy, CreditCard, Headphones, Link2, LogOut, Mail, Mic, Search, Shield, UserRound, X } from 'lucide-react';
import {
  api, Avatar, dateLabel, Empty, Field, IconButton, ImageField, inviteCode, Loading, Modal, Notice,
  post, put, remove, retentionLabels, statusNames, titleOf, useAction, useResource,
} from './core';
import { VoiceSettings } from './voice';

const settings = {
  'create-server': ['Создать сервер', ServerForm],
  'server-settings': ['Настройки сервера', ServerForm],
  join: ['Вступить на сервер', Join],
  category: ['Категория', Category],
  room: ['Канал', Room],
  'voice-join': ['Голосовой канал', JoinVoice],
  invites: ['Приглашения', Invites],
  bans: ['Баны сервера', Bans],
  'find-friend': ['Добавить друга', FindFriend],
  member: ['Профиль пользователя', Member],
  inbox: ['Уведомления', Inbox],
  profile: ['Настройки аккаунта', Profile],
  confirm: ['Подтверждение', Confirm],
};

export function Dialogs(props) {
  const { modal, close, server } = props;
  const [label, Component] = settings[modal.type];
  if (!server && ['server-settings', 'category', 'room', 'voice-join', 'invites', 'bans'].includes(modal.type)) return null;
  return <Modal title={modal.title || label} close={close} softShade={modal.type === 'voice-join'}
    wide={['profile', 'invites', 'inbox', 'server-settings'].includes(modal.type)}>
    <Component {...props} />
  </Modal>;
}

function JoinVoice({ modal, server, voice, close }) {
  const room = server.rooms.find(channel => channel.id === modal.room.id && channel.room_type === 'voice');
  function connect(receiveOnly) {
    void voice.join(room, server.server, receiveOnly);
    close();
  }
  const disabled = !room || server.access.muted || voice.joining;
  return <div className="stack">
    {!room && <Notice>Голосовой канал больше недоступен.</Notice>}
    {server.access.muted && <Notice>На сервере у вас действует мут.</Notice>}
    <div className="voice-join-actions">
      <button className="button button--primary" disabled={disabled} onClick={() => connect(false)}><Mic size={17} /> Голосовой чат</button>
      <button className="button button--quiet" disabled={disabled} onClick={() => connect(true)}><Headphones size={17} /> Только слушать</button>
    </div>
  </div>;
}

function Actions({ children, close, busy, label = 'Сохранить' }) {
  return <div className="form-actions">{children}<button type="button" className="button button--quiet" onClick={close}>Отмена</button>
    <button className="button button--primary" disabled={busy}>{busy ? 'Подождите…' : label}</button></div>;
}

function optionalNumber(value) { return value === '' || value === null || value === undefined ? null : Number(value); }
function formValues(event) { event.preventDefault(); return Object.fromEntries(new FormData(event.currentTarget)); }

function Join({ modal, close, refresh, selectServer }) {
  const { run, busy, error } = useAction();
  return <form className="stack" onSubmit={event => {
    const values = formValues(event);
    run(async () => { const { id } = await post('/invites/redeem', { code: inviteCode(values.code) }); refresh(); selectServer(id); close(); });
  }}>
    <Field label="Код или ссылка приглашения"><input data-autofocus name="code" required maxLength={250}
      defaultValue={modal.code || ''} placeholder="Вставьте код или ссылку" /></Field>
    {error && <Notice>{error}</Notice>}
    <Actions close={close} busy={busy} label="Вступить" />
  </form>;
}

function ServerForm({ modal, server, close, open, refresh, selectServer, goHome }) {
  const creating = modal.type === 'create-server';
  const current = creating ? null : server.server;
  const access = server?.access;
  const [icon, setIcon] = useState(current?.icon_url || null);
  const [banner, setBanner] = useState(current?.banner_url || null);
  const [notifications, setNotifications] = useState(current?.notification_level || 'all');
  const { run, busy, error } = useAction();
  const path = current && `/servers/${current.id}`;
  return <div className="stack">
    {(creating || access.can_manage_server) && <form className="stack" onSubmit={event => {
      const values = formValues(event);
      run(async () => {
        const body = { ...values, icon_url: icon, banner_url: banner, member_limit: Number(values.member_limit) };
        if (creating) {
          const { id } = await post('/servers', body);
          selectServer(id);
        } else await put(path, body);
        refresh(); close();
      });
    }}>
      <Field label="Название сервера"><input data-autofocus name="name" required maxLength={100} defaultValue={current?.name} /></Field>
      <Field label="Описание"><textarea name="description" rows={3} maxLength={1000} defaultValue={current?.description || ''} /></Field>
      <div className="form-grid">
        <Field label="Доступ"><select name="visibility" defaultValue={current?.visibility || 'private'}>
          <option value="private">По приглашению</option><option value="public">Открытый</option></select></Field>
        <Field label="Лимит участников"><input type="number" name="member_limit" min={1} max={100000} required defaultValue={current?.member_limit || 5000} /></Field>
      </div>
      <div className="form-grid"><ImageField label="Иконка сервера" value={icon} onChange={setIcon} round />
        <ImageField label="Баннер сервера" value={banner} onChange={setBanner} /></div>
      <Actions close={close} busy={busy} label={creating ? 'Создать сервер' : 'Сохранить сервер'} />
    </form>}
    {!creating && <>
      <form className="stack modal-section" onSubmit={event => {
        const values = formValues(event);
        run(async () => { await put(`${path}/membership/nickname`, values); refresh(); });
      }}>
        <Field label="Имя на сервере"><input name="nickname" maxLength={64} defaultValue={current.nickname || ''}
          placeholder="Как в профиле" /></Field>
        <button className="button button--quiet" disabled={busy}>Сохранить имя</button>
      </form>
      <div className="modal-section">
        <Field label="Уведомления сервера"><select value={notifications} disabled={busy} onChange={event => {
          const level = event.target.value;
          run(async () => { await put(`${path}/membership`, { level }); setNotifications(level); refresh(); });
        }}><option value="all">Все события</option><option value="mentions">Упоминания и ответы</option><option value="none">Без уведомлений</option></select></Field>
      </div>
      <button className="button button--danger button--full" type="button" onClick={() => {
        const owner = access.role_id === 1;
        open('confirm', {
          title: owner ? 'Удалить сервер?' : 'Покинуть сервер?',
          detail: owner ? `Каналы и переписка сервера «${current.name}» будут удалены.` : `Вы выйдете с сервера «${current.name}».`,
          execute: async () => { await remove(owner ? path : `${path}/membership`); refresh(); goHome(); },
        });
      }}><LogOut size={16} />{access.role_id === 1 ? 'Удалить сервер' : 'Покинуть сервер'}</button>
    </>}
    {error && <Notice>{error}</Notice>}
  </div>;
}

function Category({ modal, server, close, open, refresh }) {
  const category = modal.category;
  const path = `/servers/${server.server.id}/categories`;
  const { run, busy, error } = useAction();
  return <form className="stack" onSubmit={event => {
    const values = formValues(event);
    run(async () => {
      const body = { name: values.name, position: Number(values.position) };
      if (category) await put(`${path}/${category.id}`, body); else await post(path, body);
      refresh(); close();
    });
  }}>
    <Field label="Название категории"><input data-autofocus name="name" required maxLength={100} defaultValue={category?.name} /></Field>
    <Field label="Позиция" hint="Меньшие значения показываются выше"><input name="position" type="number" min={0}
      max={100000} defaultValue={category?.position ?? server.categories.length} required /></Field>
    {error && <Notice>{error}</Notice>}
    <Actions close={close} busy={busy} label={category ? 'Сохранить' : 'Создать'}>
      {category && <button type="button" className="button button--danger push" onClick={() => open('confirm', {
        title: 'Удалить категорию?', detail: 'Каналы из этой категории перейдут в общий список.',
        execute: async () => { await remove(`${path}/${category.id}`); refresh(); },
      })}>Удалить</button>}
    </Actions>
  </form>;
}

function Room({ modal, server, data, close, open, refresh, selectServer }) {
  const room = modal.room;
  const [type, setType] = useState(room?.room_type || 'text');
  const [customName, setCustomName] = useState(null);
  const name = customName ?? room?.name ?? defaultRoomName(type, server.rooms);
  const [icon, setIcon] = useState(room?.icon_url || null);
  const path = `/servers/${server.server.id}/rooms`;
  const { run, busy, error } = useAction();
  return <form className="stack" onSubmit={event => {
    const values = formValues(event);
    run(async () => {
      const body = {
        ...values, room_type: type, category_id: values.category_id || null, icon_url: icon,
        min_role_id: Number(values.min_role_id), position: Number(values.position),
        slowmode_seconds: optionalNumber(values.slowmode_seconds) || 0, max_voice_users: optionalNumber(values.max_voice_users),
        retention_seconds: Number(values.retention_seconds ?? 0),
      };
      if (room) await put(`${path}/${room.id}`, body);
      else {
        const created = await post(path, body);
        if (type !== 'voice') selectServer(server.server.id, created.id);
      }
      refresh(); close();
    });
  }}>
    <Field label="Название канала"><input name="name" data-autofocus required maxLength={100}
      value={name} onChange={event => setCustomName(event.target.value)} /></Field>
    <Field label="Описание"><textarea name="topic" maxLength={500} rows={2} defaultValue={room?.topic || ''} /></Field>
    <div className="form-grid">
      <Field label="Тип"><select value={type} onChange={event => setType(event.target.value)}>
        <option value="text">Текстовый</option><option value="voice">Голосовой</option><option value="announcement">Новостной</option>
      </select></Field>
      <Field label="Категория"><select name="category_id" defaultValue={room?.category_id || modal.category?.id || ''}>
        <option value="">Без категории</option>{server.categories.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></Field>
      <Field label="Минимальная роль"><select name="min_role_id" defaultValue={room?.min_role_id || 4}>
        {(data?.roles || []).filter(role => role.id >= server.access.role_id).map(role => <option key={role.id} value={role.id}>{role.name}</option>)}
      </select></Field>
      <Field label="Позиция"><input name="position" type="number" min={0} max={100000} required defaultValue={room?.position ?? server.rooms.length} /></Field>
      {type === 'voice' ? <Field label="Лимит участников" hint="По умолчанию 8"><input name="max_voice_users"
        type="number" min={1} max={8} defaultValue={room?.max_voice_users ?? ''} /></Field> :
        <Field label="Медленный режим, сек."><input name="slowmode_seconds" type="number" min={0} max={21600}
          defaultValue={room?.slowmode_seconds ?? 0} /></Field>}
      {type === 'text' && <Field label="Автоудаление сообщений" hint="Срок применяется к новым сообщениям.">
        <select name="retention_seconds" defaultValue={room?.retention_seconds ?? 0}>
          {Object.entries(retentionLabels).map(([seconds, label]) => <option key={seconds} value={seconds}>{label}</option>)}
        </select>
      </Field>}
      <ImageField label="Иконка канала" value={icon} onChange={setIcon} round />
    </div>
    {error && <Notice>{error}</Notice>}
    <Actions close={close} busy={busy} label={room ? 'Сохранить' : 'Создать канал'}>
      {room && <button type="button" className="button button--danger push" onClick={() => open('confirm', {
        title: 'Удалить канал?', detail: `Переписка канала «${room.name}» будет удалена.`,
        execute: async () => { await remove(`${path}/${room.id}`); refresh(); },
      })}>Удалить</button>}
    </Actions>
  </form>;
}

function defaultRoomName(type, rooms) {
  const labels = { text: 'Текстовый канал', voice: 'Голосовой канал', announcement: 'Новостной канал' };
  const existing = new Set(rooms.map(room => room.name.toLowerCase()));
  let number = 1;
  while (existing.has(`${labels[type]} #${number}`.toLowerCase())) number++;
  return `${labels[type]} #${number}`;
}

function Invites({ server, notify }) {
  const [revision, setRevision] = useState(0);
  const path = `/servers/${server.server.id}/invites`;
  const { data, error: loadError } = useResource(path, revision);
  const { run, busy, error } = useAction();
  async function copy(code) {
    const link = `${location.origin}/join/${code}`;
    try { await navigator.clipboard.writeText(link); notify('Ссылка скопирована'); }
    catch { notify('Выделите и скопируйте ссылку из списка.', true); }
  }
  return <div className="stack">
    <form className="stack modal-section" onSubmit={event => {
      const values = formValues(event);
      run(async () => {
        await post(path, { max_uses: optionalNumber(values.max_uses), expires_in_hours: optionalNumber(values.expires_in_hours) });
        setRevision(value => value + 1);
      });
    }}>
      <div className="form-grid">
        <Field label="Лимит активаций"><input name="max_uses" type="number" min={1} max={10000} placeholder="Без лимита" /></Field>
        <Field label="Действует, часов"><input name="expires_in_hours" type="number" min={1} max={8760} placeholder="Бессрочно" /></Field>
      </div>
      <button className="button button--primary" disabled={busy}><Link2 size={17} /> Создать приглашение</button>
    </form>
    {(error || loadError) && <Notice>{error || loadError}</Notice>}
    {!data && !loadError ? <Loading /> : data?.length === 0 ? <Empty icon={Link2} title="Приглашений пока нет" />
      : <div className="list">{data?.map(item => <div className="list-row invite-row" key={item.id}>
        <div className="grow"><input className="readonly" readOnly value={`${location.origin}/join/${item.code}`}
          aria-label="Ссылка приглашения" onFocus={event => event.target.select()} />
          <small>{item.available ? 'Активно' : 'Закрыто'} · {item.uses_count}/{item.max_uses ?? '∞'} · {item.expires_at ? dateLabel(item.expires_at) : 'бессрочно'}</small></div>
        <IconButton icon={Copy} label="Скопировать ссылку" onClick={() => copy(item.code)} />
        {item.is_active ? <IconButton icon={X} label="Отключить приглашение" disabled={busy} onClick={() => run(async () => {
          await remove(`${path}/${item.id}`); setRevision(value => value + 1);
        })} /> : null}
      </div>)}</div>}
  </div>;
}

function Bans({ server, version, refresh }) {
  const path = `/servers/${server.server.id}/bans`;
  const { data, error: loadError } = useResource(path, version);
  const { run, busy, error } = useAction();
  return <div className="stack">
    {(error || loadError) && <Notice>{error || loadError}</Notice>}
    {!data && !loadError ? <Loading /> : data?.length === 0 ? <Empty icon={Shield} title="Банов пока нет" />
      : <div className="list">{data?.map(item => <div className="list-row" key={item.user_id}>
        <Avatar person={{ ...item, id: item.user_id }} /><div className="grow"><strong>{titleOf(item)}</strong>
          <small>{item.revoked_at ? 'Снят' : !item.active ? 'Истёк' : item.expires_at ? `До ${dateLabel(item.expires_at)}` : 'Бессрочный'}
            {item.reason ? ` · ${item.reason}` : ''}</small></div>
        {item.active ? <button className="button button--quiet" disabled={busy} onClick={() => run(async () => {
          await remove(`${path}/${item.user_id}`); refresh();
        })}>Снять бан</button> : null}
      </div>)}</div>}
  </div>;
}

function FindFriend({ open, version }) {
  const [query, setQuery] = useState('');
  const { data, error } = useResource(query ? `/users/search?q=${encodeURIComponent(query)}` : null, version);
  return <div className="stack">
    <form className="search-form" onSubmit={event => setQuery(formValues(event).q.trim())}>
      <Search size={18} /><input data-autofocus name="q" aria-label="Имя пользователя" maxLength={64} required placeholder="Имя пользователя" />
      <button className="button button--quiet">Найти</button>
    </form>
    {error ? <Notice>{error}</Notice> : query && !data ? <Loading /> : data?.length === 0
      ? <Empty icon={Search} title="Пользователи не найдены" /> : <div className="list">
        {data?.map(person => <button className="list-row row-user" key={person.id} onClick={() => open('member', { person })}>
          <Avatar person={person} presence /><span><strong>{titleOf(person)}</strong><small>@{person.username}</small></span>
        </button>)}
      </div>}
  </div>;
}

function ProfileHeader({ person, showStatus = false }) {
  const banner = person.banner_url;
  return <div>
    {banner && <img className="profile-banner" src={banner} alt="" />}
    <div className={`member-profile${banner ? ' member-profile--banner' : ''}`}>
      <Avatar person={person} size="xl" presence />
      <div>
        <h3>{titleOf(person)}</h3>
        <p>@{person.username}{showStatus && ` · ${statusNames[person.status] || 'Не в сети'}`}</p>
      </div>
    </div>
  </div>;
}

function Member({ modal, data, me, server, close, open, refresh, selectDirect }) {
  const person = server?.members.find(item => item.id === modal.person.id) || modal.person;
  const relation = data?.friends.find(item => item.id === person.id);
  const self = me.id === person.id;
  const access = server?.access;
  const moderatable = Boolean(access?.can_moderate && person.role_id > access.role_id && !self);
  const changeRoles = Boolean(access?.can_manage_server && person.role_id > access.role_id && !self);
  const path = server && `/servers/${server.server.id}/members/${person.id}`;
  const { run, busy, error } = useAction();
  const [showBan, setShowBan] = useState(false);
  const [showMute, setShowMute] = useState(false);
  function relationAction(action) {
    run(async () => { await put(`/friends/${person.id}/${action}`, {}); refresh(); close(); });
  }
  return <div className="stack">
    <ProfileHeader person={person} showStatus />
    {person.bio && <p className="bio">{person.bio}</p>}
    {self ? <button className="button button--primary" onClick={() => open('profile')}>Настройки профиля</button> :
      <div className="button-row">
        {!relation && <button className="button button--primary" disabled={busy} onClick={() => relationAction('request')}>Добавить в друзья</button>}
        {relation?.relationship === 'pending' && (relation.requested_by === me.id
          ? <button className="button button--quiet" disabled={busy} onClick={() => relationAction('remove')}>Отозвать заявку</button>
          : <><button className="button button--primary" disabled={busy} onClick={() => relationAction('accept')}>Принять заявку</button>
            <button className="button button--quiet" disabled={busy} onClick={() => relationAction('remove')}>Отклонить</button></>)}
        {relation?.relationship === 'accepted' && <>
          <button className="button button--primary" onClick={() => { selectDirect(person.id); close(); }}>Написать</button>
          <button className="button button--quiet" disabled={busy} onClick={() => relationAction('remove')}>Удалить из друзей</button>
        </>}
        {relation?.relationship === 'blocked'
          ? <button className="button button--quiet" disabled={busy} onClick={() => relationAction('unblock')}>Разблокировать</button>
          : <button className="button button--quiet" disabled={busy} onClick={() => open('confirm', {
            title: 'Заблокировать пользователя?', detail: 'Личный диалог и дружба будут закрыты.',
            execute: async () => { await put(`/friends/${person.id}/block`, {}); refresh(); },
          })}>Заблокировать</button>}
      </div>}
    {changeRoles && <div className="modal-section"><Field label="Роль на сервере"><select key={person.role_id}
      defaultValue={person.role_id} disabled={busy} onChange={event => {
        const role = Number(event.target.value);
        run(async () => { await put(`${path}/role`, { role_id: role }); refresh(); });
      }}>
      {data.roles.filter(role => role.id > access.role_id).map(role => <option key={role.id} value={role.id}>{role.name}</option>)}
    </select></Field></div>}
    {moderatable && <div className="button-row">
      <button className="button button--quiet" disabled={busy} onClick={() => person.muted
        ? run(async () => { await put(`${path}/mute`, { muted: false }); refresh(); close(); })
        : setShowMute(!showMute)}>{person.muted ? 'Снять мут' : 'Выдать мут'}</button>
      <button className="button button--quiet" disabled={busy} onClick={() => open('confirm', {
        title: 'Исключить участника?', detail: `${titleOf(person)} будет исключён с сервера.`,
        execute: async () => { await remove(path); refresh(); },
      })}>Исключить</button>
      <button className="button button--danger" disabled={busy} onClick={() => setShowBan(!showBan)}>Забанить</button>
    </div>}
    {showMute && <form className="stack modal-section" onSubmit={event => {
      const values = formValues(event);
      run(async () => { await put(`${path}/mute`, { muted: true, minutes: optionalNumber(values.minutes) }); refresh(); close(); });
    }}><Field label="Длительность мута, минут"><input name="minutes" placeholder="Бессрочно" type="number" min={1} max={43200} /></Field>
      <button className="button button--primary" disabled={busy}>Подтвердить мут</button></form>}
    {showBan && <form className="stack modal-section" onSubmit={event => {
      const values = formValues(event);
      run(async () => {
        await put(`/servers/${server.server.id}/bans/${person.id}`, { reason: values.reason, minutes: optionalNumber(values.minutes) });
        refresh(); close();
      });
    }}><Field label="Длительность бана, минут"><input name="minutes" placeholder="Бессрочно" type="number" min={1} max={525600} /></Field>
      <Field label="Причина"><textarea name="reason" maxLength={500} rows={2} /></Field>
      <button className="button button--danger" disabled={busy}>Подтвердить бан</button></form>}
    {error && <Notice>{error}</Notice>}
  </div>;
}

const noticeText = { friend_request: 'Заявка в друзья', friend_accepted: 'Заявка принята', mention: 'Упоминание или ответ', direct: 'Личное сообщение', room: 'Новое сообщение' };

function Inbox({ close, version, refresh, selectServer, selectDirect, open, data }) {
  const { data: items, error: loadError } = useResource('/inbox', version);
  const { run, busy, error } = useAction();
  return <div className="stack">
    {(error || loadError) && <Notice>{error || loadError}</Notice>}
    {items?.some(item => !item.read_at) && <button className="button button--quiet" disabled={busy} onClick={() => run(async () => {
      await put('/inbox/read', {}); refresh();
    })}>Прочитать все</button>}
    {!items && !loadError ? <Loading /> : items?.length === 0 ? <Empty icon={Bell} title="Уведомлений пока нет" /> :
      <div className="list">{items?.map(item => <button className={`list-row row-user inbox-item ${item.read_at ? '' : 'inbox-item--new'}`}
        key={item.id} disabled={busy} onClick={() => run(async () => {
          if (!item.read_at) await put('/inbox/read', { id: item.id });
          refresh();
          if (item.server_id) { selectServer(item.server_id, item.room_id); close(); }
          else if (item.kind === 'direct' && data?.friends.some(person => person.id === item.actor_id && person.relationship === 'accepted')) {
            selectDirect(item.actor_id); close();
          } else open('member', { person: { ...item, id: item.actor_id } });
        })}>
        <Avatar person={{ ...item, id: item.actor_id }} /><span><strong>{noticeText[item.kind]}</strong>
          <small>{item.display_name}{item.room_name && ` · #${item.room_name}`} · {dateLabel(item.created_at)}</small></span>
      </button>)}</div>}
  </div>;
}

function Profile({ me, setMe, data, refresh, signOut, notify, open, emailEnabled, voice, appearance, setAppearance }) {
  const [tab, setTab] = useState('profile');
  const [avatar, setAvatar] = useState(me.avatar_url);
  const [banner, setBanner] = useState(me.banner_url);
  const [fieldErrors, setFieldErrors] = useState({});
  const { run, busy, error, setError } = useAction(err => {
    if (err.status !== 400) return false;
    const message = err.message;
    const field = message.startsWith('Отображаемое имя:') ? 'display_name'
      : message.startsWith('Пароль:') ? 'new_password'
      : ['Введите текущий пароль.', 'Текущий пароль введён неверно.'].includes(message) ? 'current_password' : null;
    if (!field) return false;
    setFieldErrors({ [field]: message });
    return true;
  });
  function clearFieldError(event) {
    if (fieldErrors[event.target.name]) setFieldErrors({});
  }
  const plan = data?.subscription;
  const statuses = { active: 'Активна', trial: 'Пробный период', expired: 'Истекла', cancelled: 'Отменена' };
  return <div className="stack">
    <div className="tabs profile-tabs">{[['profile', 'Профиль'], ['appearance', 'Внешний вид'], ['voice', 'Голос и звук'], ['security', 'Пароль'], ['plan', 'Подписка']].map(([id, text]) =>
      <button className={id === tab ? 'selected' : ''} key={id} onClick={() => { setTab(id); setError(''); setFieldErrors({}); }}>{text}</button>)}</div>
    {tab === 'voice' && <VoiceSettings voice={voice} />}
    {tab === 'appearance' && <div className="form-grid">
      <Field label="Тема"><select value={appearance.theme} onChange={event => {
        setAppearance({ ...appearance, theme: event.target.value });
      }}>
        <option value="dark">Тёмная</option><option value="light">Светлая</option>
      </select></Field>
      <Field label="Акцентный цвет"><select value={appearance.accent} onChange={event => {
        setAppearance({ ...appearance, accent: event.target.value });
      }}>
        <option value="purple">Фиолетовый</option><option value="blue">Синий</option><option value="red">Красный</option>
      </select></Field>
    </div>}
    {tab === 'profile' && <form className="stack" onInput={clearFieldError} onSubmit={event => {
      const values = formValues(event);
      setFieldErrors({});
      run(async () => { setMe(await put('/me', { ...values, avatar_url: avatar, banner_url: banner })); refresh(); notify('Профиль сохранён'); });
    }}>
      <ProfileHeader person={{ ...me, avatar_url: avatar, banner_url: banner }} />
      <Field label="Отображаемое имя" error={fieldErrors.display_name}><input name="display_name" maxLength={64} required defaultValue={me.display_name} /></Field>
      <Field label="О себе"><textarea name="bio" maxLength={500} rows={3} defaultValue={me.bio || ''} /></Field>
      <Field label="Статус"><select name="status" defaultValue={me.status}>{Object.entries(statusNames).map(([id, text]) =>
        <option key={id} value={id}>{text}</option>)}</select></Field>
      <div className="form-grid"><ImageField label="Аватар" value={avatar} onChange={setAvatar} round />
        <ImageField label="Баннер профиля" value={banner} onChange={setBanner} /></div>
      <div className="form-actions"><button className="button button--primary" disabled={busy}>Сохранить профиль</button></div>
    </form>}
    {tab === 'security' && <form className="stack" onInput={clearFieldError} onSubmit={event => {
      const form = event.currentTarget;
      const values = formValues(event);
      setFieldErrors({});
      run(async () => { await put('/me/password', values); form.reset(); notify('Пароль изменён'); });
    }}>
      <p className="inline-detail"><Mail size={17} />{me.email}</p>
      {me.email_verified ? <p className="muted">Почта подтверждена</p> : emailEnabled &&
      <div className="button-row"><button className="button button--quiet" type="button" disabled={busy} onClick={() => run(async () => {
        const current = await api('/me');
        setMe(current);
        if (current.email_verified) notify('Почта подтверждена');
        else { await post('/auth/email/send'); notify('Письмо с подтверждением отправлено'); }
      })}>Подтвердить почту</button></div>}
      <Field label="Текущий пароль" error={fieldErrors.current_password}><input name="current_password" type="password" autoComplete="current-password" required maxLength={128} /></Field>
      <Field label="Новый пароль" hint="От 10 символов" error={fieldErrors.new_password}><input name="new_password" type="password" autoComplete="new-password"
        required minLength={10} maxLength={128} /></Field>
      <div className="form-actions"><button className="button button--primary" disabled={busy}>Изменить пароль</button></div>
    </form>}
    {tab === 'plan' && <div className="stack">
      <div className="subscription"><CreditCard size={22} /><strong>{plan?.plan_type || 'FREE'}</strong>
        <span>{statuses[plan?.status] || 'Активна'}</span></div>
      {plan?.expires_at && <p>Истекает {dateLabel(plan.expires_at)}</p>}
      {plan && plan.plan_type !== 'FREE' && ['active', 'trial'].includes(plan.status) &&
        <button className="button button--danger" disabled={busy} onClick={() => open('confirm', {
          title: 'Отменить подписку?', detail: 'Автопродление будет отключено.',
          execute: async () => { await put('/me/subscription/cancel', {}); refresh(); },
        })}>Отменить подписку</button>}
    </div>}
    {error && <Notice>{error}</Notice>}
    <button className="button button--quiet button--full" disabled={busy} onClick={() => run(signOut)}><LogOut size={16} /> Выйти из аккаунта</button>
  </div>;
}

function Confirm({ modal, close }) {
  const { run, busy, error } = useAction();
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    run(async () => { await modal.execute(); close(); });
  }}>
    {modal.detail && <p>{modal.detail}</p>}
    {error && <Notice>{error}</Notice>}
    <div className="form-actions"><button type="button" className="button button--quiet" onClick={close}>Отмена</button>
      <button className="button button--danger" disabled={busy}>{busy ? 'Подождите…' : 'Подтвердить'}</button></div>
  </form>;
}
