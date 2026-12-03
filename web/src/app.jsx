import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Bell, ChevronDown, Compass, Hash, Headphones, HeadphoneOff, House, Link2, LogIn, Megaphone,
  Mic, MicOff, PanelLeft, PhoneOff, Plus, Search, Settings, Shield, UserRoundPlus, Users, Volume2, WifiOff, X,
} from 'lucide-react';
import {
  api, Avatar, Brand, dateLabel, Empty, Field, IconButton, inviteCode, Loading, Notice, statusNames,
  titleOf, useAction, useRealtime, useResource,
} from './core';
import { Chat } from './chat';
import { AdminPanel } from './admin';
import { Dialogs } from './dialogs';
import { useVoice, VoiceRoom } from './voice';
import './style.css';

const appearanceKey = 'discort-appearance';
function savedAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(appearanceKey));
    return {
      theme: saved?.theme === 'dark' ? 'dark' : 'light',
      accent: ['blue', 'red'].includes(saved?.accent) ? saved.accent : 'purple',
    };
  } catch {
    return { theme: 'light', accent: 'purple' };
  }
}

function App() {
  const [me, setMe] = useState(undefined);
  const [appearance, setAppearance] = useState(savedAppearance);
  const [error, setError] = useState('');
  const [accountLink, setAccountLink] = useState(() => {
    const result = location.hash.match(/^#\/(verify|reset)\/([0-9a-f]{64})$/i);
    return result && { kind: result[1], token: result[2] };
  });
  const { data: capabilities } = useResource('/auth/capabilities');
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = appearance.theme;
    document.documentElement.dataset.accent = appearance.accent;
    document.querySelector('meta[name="theme-color"]').content = appearance.theme === 'dark' ? '#111114' : '#e8ebf0';
    try { localStorage.setItem(appearanceKey, JSON.stringify(appearance)); }
    catch { /* The selected appearance still applies to this page. */ }
  }, [appearance]);
  async function load() {
    setError('');
    try { setMe(await api('/me', { silent: true })); }
    catch (err) { if (err.status === 401) setMe(null); else setError(err.message); }
  }
  useEffect(() => {
    load();
    const reset = () => setMe(null);
    window.addEventListener('discort:unauthorized', reset);
    return () => window.removeEventListener('discort:unauthorized', reset);
  }, []);
  if (accountLink) return <AccountLink link={accountLink} finish={() => {
    history.replaceState({}, '', '/');
    setAccountLink(null);
    load();
  }} />;
  if (error) return <div className="entry"><Empty icon={WifiOff} title="Сервер недоступен"
    actions={<button className="button button--primary" onClick={load}>Повторить</button>}>{error}</Empty></div>;
  if (me === undefined) return <div className="entry"><Loading /></div>;
  if (me === null) return <AuthScreen onLogin={setMe} emailEnabled={capabilities?.email} />;
  return <Workspace key={me.id} me={me} setMe={setMe} emailEnabled={capabilities?.email}
    appearance={appearance} setAppearance={setAppearance} />;
}

function AuthScreen({ onLogin, emailEnabled }) {
  const [register, setRegister] = useState(false);
  const [recover, setRecover] = useState(false);
  const [sent, setSent] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const { error, busy, run, setError } = useAction(err => {
    const message = err.message;
    if (!register && !recover && message === 'Неверный логин или пароль.') {
      setFieldErrors({ login: true, password: message });
    } else if (register && err.status === 409) {
      setFieldErrors({ username: true, email: message });
    } else if (err.status === 400) {
      const field = Object.entries({
        'Имя пользователя:': 'username', 'Отображаемое имя:': 'display_name', 'Почта:': 'email',
        'Введите корректный адрес почты.': 'email', 'Пароль:': 'password', 'Логин:': 'login',
      }).find(([prefix]) => message.startsWith(prefix))?.[1];
      if (!field) return false;
      setFieldErrors({ [field]: message });
    } else return false;
    return true;
  });
  const joining = location.pathname.startsWith('/join/');
  function submit(event) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setFieldErrors({});
    run(async () => {
      if (recover) { await api('/auth/forgot', { method: 'POST', body, silent: true }); setSent(true); }
      else onLogin(await api(register ? '/auth/register' : '/auth/login', { method: 'POST', body, silent: true }));
    });
  }
  function toggle() { setRegister(!register); setError(''); setFieldErrors({}); }
  function recovery(value) { setRecover(value); setSent(false); setError(''); setFieldErrors({}); }
  return <main className="entry">
    <div className="auth-layout">
      <section className="auth-brand">
        <Brand />
        <h1>Ваше место для общения</h1>
      </section>
      <section className="auth-card" aria-labelledby="auth-title">
        <h2 id="auth-title">{recover ? 'Восстановление пароля' : register ? 'Создать аккаунт' : 'Войти в Discort'}</h2>
        {joining && <p className="muted">Войдите или зарегистрируйтесь, чтобы принять приглашение.</p>}
        {sent ? <Notice success>Если почта подтверждена, на неё придёт ссылка для сброса пароля.</Notice> :
        <form key={recover ? 'recover' : register ? 'register' : 'login'} onSubmit={submit} className="stack"
          onInput={event => {
            if (fieldErrors[event.target.name]) setFieldErrors({});
            if (error) setError('');
          }}>
          {recover ? <Field label="Почта аккаунта" error={fieldErrors.email}><input type="email" name="email" autoComplete="email" required maxLength={255} /></Field> : <>
          {register ? <>
            <Field label="Имя пользователя" invalid={fieldErrors.username === true}
              error={typeof fieldErrors.username === 'string' ? fieldErrors.username : undefined}
              patternMessage="От 3 до 32 символов: латинские буквы, цифры, точка, дефис или подчёркивание. Начните с буквы или цифры.">
              <input name="username" autoComplete="username" required minLength={3}
              maxLength={32} placeholder="alex" pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{2,31}" /></Field>
            <Field label="Отображаемое имя" error={fieldErrors.display_name}><input name="display_name" required maxLength={64} placeholder="Алекс" /></Field>
            <Field label="Почта" error={fieldErrors.email}><input type="email" name="email" autoComplete="email" required maxLength={255} /></Field>
          </> : <Field label="Имя пользователя или почта" invalid={fieldErrors.login === true}
            error={typeof fieldErrors.login === 'string' ? fieldErrors.login : undefined}>
            <input name="login" autoComplete="username" required maxLength={255} /></Field>}
          <Field label="Пароль" error={fieldErrors.password} hint={register ? 'От 10 символов' : null}><input type="password" name="password"
            autoComplete={register ? 'new-password' : 'current-password'} required minLength={register ? 10 : undefined} maxLength={128} /></Field>
          </>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button button--primary auth-submit" disabled={busy}>{busy ? 'Подождите…' : recover ? 'Отправить ссылку' : register ? 'Зарегистрироваться' : 'Войти'}</button>
        </form>}
        {recover ? <button className="text-button" onClick={() => recovery(false)}>Вернуться ко входу</button> :
        <div className="auth-toggle"><span>{register ? 'Уже есть аккаунт?' : 'Впервые здесь?'}</span>
          <button className="text-button" onClick={toggle}>{register ? 'Войти' : 'Зарегистрироваться'}</button>
          {!register && emailEnabled && <button className="text-button" onClick={() => recovery(true)}>Забыли пароль?</button>}
        </div>}
      </section>
    </div>
  </main>;
}

function AccountLink({ link, finish }) {
  const [done, setDone] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const { error, busy, run } = useAction(err => {
    if (err.status !== 400 || !err.message.startsWith('Пароль:')) return false;
    setPasswordError(err.message);
    return true;
  });
  const reset = link.kind === 'reset';
  return <main className="entry">
    <section className="account-link">
      <Brand />
      <h1>{reset ? 'Новый пароль' : 'Подтверждение почты'}</h1>
      {done ? <Notice success>{reset ? 'Пароль обновлён. Войдите с новым паролем.' : 'Почта подтверждена.'}</Notice> :
        <form className="stack" onSubmit={event => {
          event.preventDefault();
          setPasswordError('');
          const password = new FormData(event.currentTarget).get('password');
          run(async () => {
            await api(reset ? '/auth/reset' : '/auth/email/verify',
              { method: 'POST', body: { token: link.token, password }, silent: true });
            setDone(true);
          });
        }}>
          {reset && <Field label="Пароль" hint="От 10 символов" error={passwordError}><input name="password" type="password"
            autoComplete="new-password" minLength={10} maxLength={128} required onInput={() => setPasswordError('')} /></Field>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button button--primary" disabled={busy}>{reset ? 'Сохранить пароль' : 'Подтвердить почту'}</button>
        </form>}
      <button className="text-button" onClick={finish}>Перейти в Discort</button>
    </section>
  </main>;
}

const home = { page: 'friends' };
const discover = { page: 'discover' };
function savedRoute(navKey) {
  if (location.pathname.startsWith('/join/')) return home;
  if (location.pathname === '/admin') return { page: 'admin' };
  try {
    const value = JSON.parse(sessionStorage.getItem(navKey));
    if (['friends', 'discover', 'server', 'direct', 'admin'].includes(value?.page)) return value;
  } catch { /* Start in Discover with an empty history. */ }
  return discover;
}

function Workspace({ me, setMe, emailEnabled, appearance, setAppearance }) {
  const navKey = `discort-location:${me.id}`;
  const [route, setRoute] = useState(() => savedRoute(navKey));
  const [modal, setModal] = useState(() => {
    const token = location.pathname.startsWith('/join/') && inviteCode(location.pathname);
    return token ? { type: 'join', code: token } : null;
  });
  const [menu, setMenu] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [membersOpen, setMembersOpen] = useState(true);
  const [memberDrawer, setMemberDrawer] = useState(false);
  const [version, setVersion] = useState(0);
  const [serverVersion, setServerVersion] = useState(0);
  const [chatVersion, setChatVersion] = useState(0);
  const [notice, setNotice] = useState(null);
  const refreshState = useCallback(() => setVersion(v => v + 1), []);
  const refreshServer = useCallback(() => setServerVersion(v => v + 1), []);
  const refreshChat = useCallback(() => setChatVersion(v => v + 1), []);
  const notify = useCallback((message, error = false) => setNotice({ message, error }), []);
  const { connection, status } = useRealtime(event => {
    if (event.kind === 'account_banned') {
      setMe(null);
      return;
    }
    if (event.kind === 'voice') {
      if (route.page === 'server' && event.serverId === route.serverId) refreshServer();
      return;
    }
    refreshState();
    if (route.page === 'server' && (event.serverId === route.serverId || ['profile', 'reconnect'].includes(event.kind)))
      refreshServer();
    if ((event.kind === 'room' && event.roomId === route.roomId) ||
      (event.kind === 'direct' && event.users?.includes(route.userId)) || event.kind === 'reconnect')
      refreshChat();
  });
  const voice = useVoice(connection, status, notify);
  const state = useResource('/state', version);
  const server = useResource(route.page === 'server' ? `/servers/${route.serverId}` : null, serverVersion);
  const data = state.data;
  const serverData = server.data;
  const room = serverData?.rooms.find(item => item.id === route.roomId);
  const friend = data?.friends.find(item => item.id === route.userId && item.relationship === 'accepted');
  const onlineCount = serverData?.members.filter(member => member.status !== 'offline').length;

  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(null), 4200);
    return () => clearTimeout(timeout);
  }, [notice]);
  useEffect(() => {
    sessionStorage.setItem(navKey, JSON.stringify(route));
  }, [navKey, route]);
  useEffect(() => {
    if (room?.room_type === 'voice' && room.id !== voice.roomId) {
      setRoute(current => current.roomId === room.id ? { ...current, roomId: null } : current);
    }
  }, [room, voice.roomId]);
  useEffect(() => {
    if (!serverData?.access.muted_until || !serverData.access.muted) return;
    const delay = new Date(serverData.access.muted_until) - Date.now();
    const timer = setTimeout(refreshServer, Math.min(Math.max(delay + 250, 250), 2147483647));
    return () => clearTimeout(timer);
  }, [serverData?.access.muted, serverData?.access.muted_until, refreshServer]);

  function go(next) {
    if (next.page === 'admin') history.replaceState({}, '', '/admin');
    else if (location.pathname === '/admin') history.replaceState({}, '', '/');
    setRoute(next); setMenu(false); setSidebar(false); setMemberDrawer(false);
  }
  function open(type, options = {}) { setMenu(false); setModal({ type, ...options }); }
  function closeModal() {
    if (modal?.type === 'join' && location.pathname.startsWith('/join/')) history.replaceState({}, '', '/');
    setModal(null);
  }
  function refresh() { refreshState(); refreshServer(); refreshChat(); }
  const read = useCallback(() => { refreshState(); refreshServer(); }, [refreshState, refreshServer]);
  function selectServer(id, roomId = null) { go({ page: 'server', serverId: id, roomId }); }
  function selectChannel(channel) {
    if (channel.room_type === 'voice' && channel.id !== voice.roomId) {
      open('voice-join', { room: channel, title: channel.name });
    } else {
      selectServer(route.serverId, channel.id);
    }
  }
  function selectDirect(id) { go({ page: 'direct', userId: id }); }
  function toggleMembers() {
    if (matchMedia('(max-width: 1060px)').matches) setMemberDrawer(!memberDrawer);
    else setMembersOpen(!membersOpen);
  }
  async function signOut() {
    await api('/auth/logout', { method: 'POST' });
    sessionStorage.removeItem(navKey);
    setMe(null);
  }

  return <div className="app-shell">
    <header className="topbar">
      <div className="topbar-main">
        <IconButton className="mobile-panel" icon={PanelLeft} label="Открыть навигацию" onClick={() => setSidebar(!sidebar)} />
        <button className="brand-button" onClick={() => go(home)} aria-label="Discort — главная"><Brand /></button>
        <span className="topbar-divider" />
        <span className={`topbar-context${serverData ? ' server-name' : ''}`}>{serverData?.server.name ||
          ({ discover: 'Обзор серверов', admin: 'Админ-панель' }[route.page] || 'Личное пространство')}</span>
      </div>
      <div className="topbar-actions">
        {status !== 'online' && <span className={`link-state link-state--${status}`}><i />{status === 'connecting' ? 'Подключение…' : 'Связь прервана'}</span>}
        <IconButton icon={Bell} label={data?.unread ? `Уведомления (${data.unread})` : 'Уведомления'}
          className={data?.unread ? 'with-dot' : ''} onClick={() => open('inbox')} />
        {Boolean(me.platform_admin) && <IconButton icon={Shield} label="Админ-панель Discort"
          className={route.page === 'admin' ? 'selected' : ''} onClick={() => go({ page: 'admin' })} />}
      </div>
    </header>
    <div className="shell-content">
      {sidebar && <button className="mobile-shade" aria-label="Закрыть навигацию" onClick={() => setSidebar(false)} />}
      <div className={`nav-columns ${sidebar ? 'nav-columns--open' : ''}`}>
        <nav className="rail" aria-label="Серверы">
          <button className={`rail-item rail-item--home ${['friends', 'direct'].includes(route.page) ? 'active' : ''}`}
            title="Личное пространство" aria-label="Личное пространство" onClick={() => go(home)}><House size={21} /></button>
          <button className={`rail-item rail-item--action ${route.page === 'discover' ? 'active' : ''}`}
            title="Обзор серверов" aria-label="Обзор серверов" onClick={() => go({ page: 'discover' })}><Compass size={22} /></button>
          <button className="rail-item rail-item--action" title="Создать сервер" aria-label="Создать сервер" onClick={() => open('create-server')}><Plus size={23} /></button>
          <div className="rail-divider" />
          <div className="rail-server-list">
            {data?.servers.map(item => <button key={item.id}
              className={`rail-item rail-item--server ${route.serverId === item.id ? 'active' : ''} ${item.unread ? 'unread' : ''}`}
              title={item.name} aria-label={item.name} aria-current={route.serverId === item.id ? 'page' : undefined}
              onClick={() => selectServer(item.id)}><Avatar person={item} /></button>)}
          </div>
        </nav>
        <aside className="sidebar" aria-label={route.page === 'server' ? 'Каналы' : 'Личное пространство'}>
          {route.page === 'server' ? <>
            <div className="sidebar-head">
              <button className="server-menu-button" onClick={() => setMenu(!menu)} aria-expanded={menu} disabled={!serverData}>
                <span>{serverData?.server.name || 'Сервер'}</span><ChevronDown size={17} />
              </button>
              {menu && serverData && <div className="popover server-menu">
                {serverData.access.can_invite && <button onClick={() => open('invites')}><Link2 size={16} /> Приглашения</button>}
                {serverData.access.can_manage_channels && <button onClick={() => open('room')}><Hash size={16} /> Создать канал</button>}
                {serverData.access.can_manage_channels && <button onClick={() => open('category')}><Plus size={16} /> Создать категорию</button>}
                {serverData.access.can_moderate && <button onClick={() => open('bans')}><Users size={16} /> Баны</button>}
                <button onClick={() => open('server-settings')}><Settings size={16} /> Настройки сервера</button>
              </div>}
            </div>
            <div className="sidebar-scroll">
              {serverData && <ChannelList data={serverData} roomId={room?.room_type === 'voice' && room.id !== voice.roomId ? null : route.roomId} select={selectChannel}
                open={open} voiceId={voice.roomId} />}
              {!serverData && !server.error && <Loading />}
            </div>
          </> : <>
            <div className="sidebar-head"><span className="sidebar-heading">Пространство</span></div>
            <div className="sidebar-scroll">
              <div className="side-group">
                <button className={`side-item ${route.page === 'friends' ? 'selected' : ''}`} onClick={() => go(home)}><Users size={17} /> Друзья</button>
                <button className={`side-item ${route.page === 'discover' ? 'selected' : ''}`} onClick={() => go({ page: 'discover' })}><Compass size={17} /> Обзор серверов</button>
                <button className="side-item" onClick={() => open('join')}><Link2 size={17} /> Вступить по коду</button>
              </div>
              <div className="side-group">
                <div className="side-label"><span>Личные сообщения</span>
                  <IconButton icon={Plus} label="Найти друга" onClick={() => open('find-friend')} size={15} /></div>
                {data?.friends.filter(item => item.relationship === 'accepted').map(item => <button key={item.id}
                  className={`side-item ${route.userId === item.id ? 'selected' : ''}`} onClick={() => selectDirect(item.id)}>
                  <Avatar person={item} size="xs" presence /><span>{titleOf(item)}</span>
                  {item.unread > 0 && <span className="badge">{item.unread}</span>}
                </button>)}
                {data && !data.friends.some(item => item.relationship === 'accepted') && <p className="side-hint">Здесь будут ваши диалоги</p>}
              </div>
            </div>
          </>}
          {voice.location && <section className="voice-dock" aria-label="Текущий звонок">
            <div className="voice-dock-heading">
              <button className="voice-dock-location" onClick={() => selectServer(voice.location.serverId, voice.roomId)}>
                <Volume2 size={16} />
                <span><strong>Голос подключён</strong>
                  <small title={`${voice.location.serverName} / ${voice.location.roomName}`}>
                    {voice.location.serverName} / {voice.location.roomName}
                  </small>
                </span>
              </button>
              <IconButton icon={PhoneOff} label="Отключиться от голоса" onClick={voice.disconnect} />
            </div>
            <div className="voice-dock-controls">
              <IconButton icon={voice.muted ? MicOff : Mic} label={voice.deafened ? 'Микрофон выключен вместе с наушниками' : voice.muted ? 'Включить микрофон' : 'Выключить микрофон'}
                aria-pressed={voice.muted} disabled={voice.listenOnly || voice.deafened} onClick={voice.toggleMute} />
              <IconButton icon={voice.deafened ? HeadphoneOff : Headphones} label={voice.deafened ? 'Включить звук звонка' : 'Выключить звук звонка и микрофон'}
                aria-pressed={voice.deafened} onClick={voice.toggleDeafen} />
            </div>
          </section>}
          <button className="profile-button" onClick={() => open('profile')}>
            <Avatar person={me} presence />
            <span><strong>{titleOf(me)}</strong><small>@{me.username}</small></span>
            <Settings size={16} aria-hidden="true" />
          </button>
        </aside>
      </div>
      <main className="main-content">
        {route.page === 'admin' ? me.platform_admin ? <AdminPanel notify={notify} refresh={refresh} /> :
          <Empty icon={Shield} title="Доступ к админ-панели закрыт" actions={
            <button className="button button--quiet" onClick={() => go(home)}>На главную</button>} />
          : state.error && !data ? <Empty icon={WifiOff} title="Не удалось загрузить пространство"
          actions={<button className="button button--primary" onClick={refresh}>Повторить</button>}>{state.error}</Empty>
          : !data ? <Loading />
          : route.page === 'friends' ? <Friends me={me} friends={data.friends} open={open} direct={selectDirect} />
          : route.page === 'discover' ? <Discover go={selectServer} open={open} refresh={refreshState} />
          : route.page === 'direct' ? friend ? <Chat key={friend.id} me={me} friend={friend} version={chatVersion}
              refreshChat={refreshChat} onRead={read} open={open} /> : <Empty icon={Users} title="Диалог недоступен"
              actions={<button className="button button--primary" onClick={() => go(home)}>К списку друзей</button>} />
          : server.error ? <Empty icon={Hash} title="Сервер недоступен"
              actions={<button className="button button--primary" onClick={() => go(home)}>На главную</button>}>{server.error}</Empty>
          : !serverData ? <Loading />
          : !room || (room.room_type === 'voice' && room.id !== voice.roomId) ?
            <ServerOverview data={serverData} select={selectChannel} open={open} toggleMembers={toggleMembers} />
          : room.room_type === 'voice' ?
            <VoiceRoom key={room.id} room={room} voice={voice} members={serverData.members}
              open={open} access={serverData.access} toggleMembers={toggleMembers} />
          : <Chat key={room.id} me={me} room={room} server={serverData} version={chatVersion}
              refreshChat={refreshChat} onRead={read} open={open} toggleMembers={toggleMembers} />}
      </main>
      {serverData && ((membersOpen && !memberDrawer) || memberDrawer) && <>
        {memberDrawer && <button className="member-shade" aria-label="Закрыть участников" onClick={() => setMemberDrawer(false)} />}
        <aside className={`members ${memberDrawer ? 'members--drawer' : ''}`} aria-label="Участники">
          <div className="members-head"><div><Users size={17} /><h2>Участники</h2></div>
            <span>{serverData.members.length}</span>
            {memberDrawer && <IconButton icon={X} label="Закрыть участников" onClick={() => setMemberDrawer(false)} />}
          </div>
          <div className="members-scroll">
            <MemberGroup title={`В сети · ${onlineCount}`} people={serverData.members.filter(item => item.status !== 'offline')}
              roles={data?.roles} open={open} />
            <MemberGroup title={`Не в сети · ${serverData.members.length - onlineCount}`}
              people={serverData.members.filter(item => item.status === 'offline')} roles={data?.roles} open={open} />
          </div>
        </aside>
      </>}
    </div>
    {modal && <Dialogs key={`${modal.type}-${modal.person?.id || modal.room?.id || modal.category?.id || ''}`}
      modal={modal} close={closeModal} me={me} setMe={setMe} data={data} server={serverData} version={version} emailEnabled={emailEnabled}
      refresh={refresh} selectServer={selectServer} selectDirect={selectDirect} goHome={() => go(home)}
      signOut={signOut} notify={notify} open={open} voice={voice} appearance={appearance} setAppearance={setAppearance} />}
    {notice && <div className="toast"><Notice success={!notice.error}>{notice.message}</Notice></div>}
  </div>;
}

function ServerOverview({ data, select, open, toggleMembers }) {
  const { server, rooms, members, voice_participants: voiceParticipants } = data;
  const membersById = new Map(members.map(person => [person.id, person]));
  const recent = rooms.filter(room => room.last_message_at)
    .sort((a, b) => new Date(b.last_message_at) - new Date(a.last_message_at)).slice(0, 5);
  const activeVoice = rooms.filter(room => room.room_type === 'voice' && voiceParticipants?.[room.id]?.length);
  return <>
    <div className="pane-header"><Compass size={21} /><h1>Обзор сервера</h1>
      <div className="pane-actions"><IconButton icon={Users} label="Показать или скрыть участников" onClick={toggleMembers} /></div>
    </div>
    <div className="page-scroll"><div className="server-overview">
      <header className="server-overview-header">
        <Avatar person={server} size="lg" />
        <div><h2 className="server-name">{server.name}</h2>
          {server.description && <p>{server.description}</p>}
        </div>
      </header>
      {!rooms.length && data.access.can_manage_channels && <div>
        <button className="button button--primary" onClick={() => open('room')}>Создать канал</button>
      </div>}
      <div className="server-overview-sections">
        <section>
          <h3>Недавние сообщения</h3>
          {!recent.length ? <p className="muted">{rooms.length ? 'Пока нет сообщений в доступных каналах.' : 'Нет доступных каналов.'}</p> :
            <ul>{recent.map(room => <li key={room.id}>
              <button className="list-row server-overview-channel" onClick={() => select(room)}>
                {room.room_type === 'announcement' ? <Megaphone size={16} /> : <Hash size={16} />}
                <span>{room.name}{Boolean(room.unread) && <i className="unread-dot" aria-label="Непрочитанные сообщения" />}</span>
                <time dateTime={room.last_message_at}>{dateLabel(room.last_message_at)}</time>
              </button>
            </li>)}</ul>}
        </section>
        <section>
          <h3>Сейчас в голосе</h3>
          {!activeVoice.length ? <p className="muted">Голосовые каналы пока пусты.</p> :
            <ul>{activeVoice.map(room => <li key={room.id}>
              <button className="list-row server-overview-channel" onClick={() => select(room)}>
                <Volume2 size={16} /><span>{room.name}</span><small>{voiceParticipants[room.id].length} в голосе</small>
              </button>
              <ul className="server-overview-people">{voiceParticipants[room.id].map(({ user_id }) => {
                const person = membersById.get(user_id);
                return person && <li key={user_id}><Avatar person={person} size="xs" />{titleOf(person)}</li>;
              })}</ul>
            </li>)}</ul>}
        </section>
      </div>
    </div></div>
  </>;
}

function ChannelList({ data, roomId, select, open, voiceId }) {
  const membersById = new Map(data.members.map(person => [person.id, person]));
  const ungrouped = data.rooms.filter(room => !room.category_id);
  const categories = [...data.categories];
  if (ungrouped.length) categories.unshift({ id: null, name: 'Каналы' });
  return categories.map(category => {
    const rooms = data.rooms.filter(room => room.category_id === category.id);
    if (!rooms.length && !data.access.can_manage_channels) return null;
    return <div className="side-group" key={category.id || 'other'}>
      <div className="side-label side-label--category"><span>{category.name}</span>
        {data.access.can_manage_channels && <>
          <IconButton icon={Plus} size={15} label={`Добавить канал в ${category.name}`}
            onClick={() => open('room', { category })} />
          {category.id && <IconButton className="category-settings" icon={Settings} size={13} label={`Настроить категорию ${category.name}`}
            onClick={() => open('category', { category })} />}
        </>}
      </div>
      {rooms.map(room => {
        const isVoice = room.room_type === 'voice';
        const Icon = isVoice ? Volume2 : room.room_type === 'announcement' ? Megaphone : Hash;
        const participants = data.voice_participants?.[room.id] ?? [];
        return <div key={room.id}>
          <div className={`channel-row ${roomId === room.id ? 'selected' : ''}`}>
            <button className={`side-item ${!isVoice && room.unread ? 'is-unread' : ''}`}
              aria-label={isVoice ? `${room.name}, в голосе: ${participants.length}` : room.name}
              aria-current={roomId === room.id ? 'page' : undefined} onClick={() => select(room)}>
              {room.icon_url ? <Avatar person={room} size="xs" /> : <Icon size={17} />}
              <span>{room.name}</span>{voiceId === room.id && <i className="channel-connected" />}
              {isVoice ? <small className="channel-voice-count" aria-hidden="true">{participants.length}</small> :
                Boolean(room.unread) && roomId !== room.id && <i className="unread-dot" aria-label="Непрочитанные сообщения" />}
            </button>
            {data.access.can_manage_channels && <IconButton icon={Settings} size={14}
              label={`Настроить канал ${room.name}`} onClick={() => open('room', { room })} />}
          </div>
          {participants.length > 0 && <ul className="channel-voice-members" aria-label={`Участники канала ${room.name}`}>
            {participants.map(({ user_id, muted }) => {
              const person = membersById.get(user_id);
              if (!person) return null;
              return <li key={user_id}>
                <Avatar person={person} size="xs" />
                <span className="voice-participant-name">{titleOf(person)}</span>
                {muted && <span role="img" aria-label="Микрофон выключен"><MicOff size={13} aria-hidden="true" /></span>}
              </li>;
            })}
          </ul>}
        </div>;
      })}
    </div>;
  });
}

function MemberGroup({ title, people, roles, open }) {
  if (!people.length) return null;
  return <div className="member-group"><div className="side-label">{title}</div>
    {people.map(person => <button className="member" key={person.id} onClick={() => open('member', { person })}>
      <Avatar person={person} size="sm" presence />
      <span><strong>{titleOf(person)}</strong><small style={{ '--role-color': roles?.find(role => role.id === person.role_id)?.color }}>
        {roles?.find(role => role.id === person.role_id)?.name}{person.muted ? ' · Мут' : ''}
      </small></span>
    </button>)}
  </div>;
}

function Friends({ me, friends, open, direct }) {
  const [tab, setTab] = useState('all');
  const tabs = [
    ['all', 'Все'], ['online', 'В сети'], ['pending', 'Заявки'], ['blocked', 'Заблокированные'],
  ];
  const visible = friends.filter(person => tab === 'all' ? person.relationship === 'accepted'
    : tab === 'online' ? person.relationship === 'accepted' && person.status !== 'offline' : person.relationship === tab);
  const pending = friends.filter(person => person.relationship === 'pending' && person.requested_by !== me.id).length;
  const titles = { all: 'Добавьте первого друга', online: 'Сейчас никого нет в сети', pending: 'Заявок пока нет', blocked: 'Список пуст' };
  return <>
    <div className="pane-header"><Users size={21} /><h1>Друзья</h1></div>
    <div className="page-scroll">
      <section className="friends-page">
        <div className="page-heading"><div><h2>Друзья</h2><p>Личные сообщения и заявки в друзья</p></div>
          <button className="button button--primary" onClick={() => open('find-friend')}><UserRoundPlus size={17} /> Добавить друга</button>
        </div>
        <div className="tabs" aria-label="Списки друзей">{tabs.map(([id, label]) =>
          <button key={id} aria-pressed={tab === id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>
            {label}{id === 'pending' && pending > 0 && <span className="badge">{pending}</span>}
          </button>)}</div>
        {visible.length ? <div className="list">{visible.map(person => <div className="list-row" key={person.id}>
          <button className="row-user" onClick={() => person.relationship === 'accepted' ? direct(person.id) : open('member', { person })}>
            <Avatar person={person} presence /><span><strong>{titleOf(person)}</strong>
              <small>{tab === 'pending' ? (person.requested_by === me.id ? 'Исходящая заявка' : 'Входящая заявка') : `@${person.username} · ${statusNames[person.status]}`}</small></span>
          </button>
          <IconButton icon={Settings} label={`Действия для ${titleOf(person)}`} onClick={() => open('member', { person })} />
        </div>)}</div> : <Empty icon={Users} title={titles[tab]}>
          {tab === 'all' && 'Найдите человека по имени пользователя, чтобы отправить заявку.'}
        </Empty>}
      </section>
    </div>
  </>;
}

function Discover({ go, open, refresh }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const { data, error } = useResource(`/discover?q=${encodeURIComponent(search)}`);
  return <>
    <div className="pane-header"><Compass size={21} /><h1>Обзор серверов</h1></div>
    <div className="page-scroll"><section className="discover-page">
      <div className="page-heading"><div><h2>Обзор серверов</h2><p>Ищите по названию среди своих и открытых серверов</p></div>
        <button className="button button--quiet" onClick={() => open('join')}><Link2 size={16} /> Вступить по коду</button>
      </div>
      <form className="search-form" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); }}>
        <Search size={18} /><input aria-label="Название сервера" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Поиск серверов" maxLength={100} /><button className="button button--quiet">Найти</button>
      </form>
      {error ? <Notice>{error}</Notice> : !data ? <Loading /> : data.length === 0
        ? <Empty icon={Compass} title="Серверы не найдены" actions={<button className="button button--primary" onClick={() => open('create-server')}>Создать сервер</button>} />
        : <div className="server-grid">{data.map(item => <DiscoverCard key={item.id} item={item} go={go} refresh={refresh} />)}</div>}
    </section></div>
  </>;
}

function DiscoverCard({ item, go, refresh }) {
  const { run, busy, error } = useAction();
  return <article className="server-card">
    <div className="server-card-cover" style={item.banner_url ? { backgroundImage: `url("${item.banner_url}")` } : undefined} />
    <div className="server-card-body"><Avatar person={item} size="lg" /><h3 className="server-name">{item.name}</h3>
      {item.description && <p>{item.description}</p>}
      <div className="server-card-footer"><span><Users size={15} /> {item.member_count}{item.visibility === 'private' && ' · Закрытый'}</span>
        <button className="button button--quiet" disabled={busy} onClick={() => run(async () => {
          if (!item.is_member) await api(`/servers/${item.id}/join`, { method: 'POST' });
          refresh(); go(item.id);
        })}><LogIn size={16} /> {item.is_member ? 'Открыть' : 'Вступить'}</button></div>
      {error && <Notice>{error}</Notice>}
    </div>
  </article>;
}

createRoot(document.getElementById('root')).render(<App />);
