import { useEffect, useRef, useState } from 'react';
import { Headphones, Mic, MicOff, PhoneOff, Settings, Users, Volume2 } from 'lucide-react';
import { api, Avatar, Field, IconButton, Notice, titleOf, useAction } from './core';

const inputKey = 'discort:audio-input';
const outputKey = 'discort:audio-output';
const audioConstraints = deviceId => deviceId ? { deviceId: { exact: deviceId } } : true;
const voiceTones = {
  join: [523.25, 659.25, 783.99],
  leave: [659.25, 523.25, 349.23],
  mute: [493.88, 392],
  unmute: [440, 554.37],
};

function playTone(context, kind) {
  if (!context || context.state !== 'running') return;
  const start = context.currentTime;
  voiceTones[kind].forEach((frequency, index) => {
    const time = start + index * 0.075;
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    envelope.gain.setValueAtTime(0.001, time);
    envelope.gain.exponentialRampToValueAtTime(0.085, time + 0.018);
    envelope.gain.exponentialRampToValueAtTime(0.001, time + 0.14);
    oscillator.connect(envelope).connect(context.destination);
    oscillator.start(time);
    oscillator.stop(time + 0.15);
  });
}

export function useVoice(connection, status, notify) {
  const current = useRef(null);
  const sound = useRef(null);
  const [location, setLocation] = useState(null);
  const [peers, setPeers] = useState([]);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [listenOnly, setListenOnly] = useState(false);
  const [joining, setJoining] = useState(false);
  const [blockedAudio, setBlockedAudio] = useState(false);
  const [inputId, setInputId] = useState(() => localStorage.getItem(inputKey) || '');
  const [outputId, setOutputId] = useState(() => localStorage.getItem(outputKey) || '');
  const output = useRef(outputId);

  function prepareSound() {
    try {
      sound.current ??= new AudioContext();
      if (sound.current.state === 'suspended') void sound.current.resume().catch(() => {});
    } catch { /* Voice works in browsers without Web Audio. */ }
  }
  useEffect(() => () => {
    if (sound.current) void sound.current.close().catch(() => {});
    sound.current = null;
  }, []);

  function clear() {
    const session = current.current;
    current.current = null;
    if (session) {
      for (const id of session.peers.keys()) closePeer(session, id);
      session.stream.getTracks().forEach(track => track.stop());
    }
    setLocation(null); setPeers([]); setMuted(false); setDeafened(false); setListenOnly(false); setBlockedAudio(false);
  }
  function closePeer(session, id) {
    const remote = session.peers.get(id);
    if (!remote) return;
    remote.pc.onicecandidate = null;
    remote.pc.ontrack = null;
    remote.pc.close();
    remote.audio.pause();
    remote.audio.srcObject = null;
    session.peers.delete(id);
  }
  function peerFor(session, id) {
    if (session.peers.has(id)) return session.peers.get(id);
    const pc = new RTCPeerConnection({ iceServers: session.iceServers });
    const audio = new Audio();
    audio.muted = session.deafened;
    const remote = { pc, audio, pending: [] };
    session.peers.set(id, remote);
    const tracks = session.stream.getAudioTracks();
    if (tracks.length === 0) pc.addTransceiver('audio', { direction: 'recvonly' });
    for (const track of tracks) pc.addTrack(track, session.stream);
    pc.ontrack = event => {
      audio.srcObject = event.streams[0] || new MediaStream([event.track]);
      void startAudio(audio, session);
    };
    pc.onicecandidate = event => {
      if (event.candidate) void session.hub.invoke('VoiceSignal', id, 'candidate', event.candidate.toJSON()).catch(() => {});
    };
    return remote;
  }
  async function startAudio(audio, session) {
    if (output.current && typeof audio.setSinkId === 'function') {
      try { await audio.setSinkId(output.current); }
      catch {
        if (current.current === session) notify('Выбранное устройство вывода недоступно.', true);
        return;
      }
    }
    try { await audio.play(); }
    catch { if (current.current === session) setBlockedAudio(true); }
  }
  async function leave() {
    const session = current.current;
    clear();
    if (session) await session.hub.invoke('LeaveVoice').catch(() => {});
  }
  function disconnect() {
    if (!current.current) return;
    prepareSound();
    playTone(sound.current, 'leave');
    void leave();
  }
  useEffect(() => {
    if (!connection) return;
    async function signal(id, from, kind, data) {
      const session = current.current;
      if (!session || session.roomId !== id) return;
      const remote = peerFor(session, from);
      try {
        if (kind === 'candidate') {
          if (remote.pc.remoteDescription) await remote.pc.addIceCandidate(data);
          else remote.pending.push(data);
          return;
        }
        await remote.pc.setRemoteDescription(data);
        for (const entry of remote.pending.splice(0)) await remote.pc.addIceCandidate(entry);
        if (kind === 'offer') {
          const answer = await remote.pc.createAnswer();
          await remote.pc.setLocalDescription(answer);
          await connection.invoke('VoiceSignal', from, 'answer', remote.pc.localDescription.toJSON());
        }
      } catch {
        if (current.current === session && session.peers.has(from))
          notify('Не удалось установить аудиосвязь с участником.', true);
      }
    }
    function roster(id, list) {
      const session = current.current;
      if (!session || session.roomId !== id) return;
      const active = new Set(list.map(item => item.id));
      for (const known of session.peers.keys()) if (!active.has(known)) closePeer(session, known);
      setPeers(list);
    }
    function removed(id, reason) {
      if (current.current?.roomId !== id) return;
      playTone(sound.current, 'leave');
      clear();
      notify(reason, true);
    }
    connection.on('VoiceSignal', signal);
    connection.on('VoiceRoster', roster);
    connection.on('VoiceRemoved', removed);
    return () => {
      connection.off('VoiceSignal', signal);
      connection.off('VoiceRoster', roster);
      connection.off('VoiceRemoved', removed);
      void leave();
    };
  }, [connection, notify]);
  useEffect(() => {
    if (status !== 'online' && current.current) {
      playTone(sound.current, 'leave');
      clear();
      notify('Голосовое подключение прервано. Подключитесь заново.', true);
    }
  }, [status, notify]);

  async function join(room, server, receiveOnly = false) {
    if (joining || current.current?.roomId === room.id) return;
    if (!connection || status !== 'online') { notify('Дождитесь подключения к серверу.', true); return; }
    if (!window.RTCPeerConnection || (!receiveOnly && !navigator.mediaDevices?.getUserMedia)) {
      notify('Для микрофона откройте Discort через HTTPS или localhost.', true);
      return;
    }
    prepareSound();
    setJoining(true);
    try {
      await leave();
      const iceServers = await api('/voice/config');
      let stream;
      try {
        stream = receiveOnly ? new MediaStream() :
          await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(inputId) });
      } catch {
        throw new Error('Микрофон недоступен. Проверьте устройство в настройках звука или войдите как слушатель.');
      }
      const session = { roomId: room.id, hub: connection, stream, peers: new Map(), iceServers,
        micMuted: receiveOnly, deafened: false };
      current.current = session;
      const result = await connection.invoke('JoinVoice', room.id);
      if (current.current !== session) return;
      setLocation({ roomId: room.id, roomName: room.name, serverId: server.id, serverName: server.name });
      setListenOnly(receiveOnly); setMuted(receiveOnly);
      if (receiveOnly) await connection.invoke('VoiceMute', true);
      await Promise.all(result.peers.map(async remote => {
        const { pc } = peerFor(session, remote.id);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await connection.invoke('VoiceSignal', remote.id, 'offer', pc.localDescription.toJSON());
      }));
      if (current.current === session) playTone(sound.current, 'join');
    } catch (error) {
      await leave();
      const message = (error.message || '').split('HubException: ').at(-1);
      notify(message || 'Не удалось подключиться к голосу.', true);
    } finally { setJoining(false); }
  }
  function updateMute(session) {
    const next = session.micMuted || session.deafened;
    session.stream.getAudioTracks().forEach(track => { track.enabled = !next; });
    setMuted(next);
    void session.hub.invoke('VoiceMute', next).catch(() => {});
  }
  function toggleMute() {
    const session = current.current;
    if (!session || listenOnly || session.deafened) return;
    prepareSound();
    session.micMuted = !session.micMuted;
    updateMute(session);
    playTone(sound.current, session.micMuted ? 'mute' : 'unmute');
  }
  function toggleDeafen() {
    const session = current.current;
    if (!session) return;
    prepareSound();
    session.deafened = !session.deafened;
    for (const { audio } of session.peers.values()) audio.muted = session.deafened;
    setDeafened(session.deafened);
    updateMute(session);
    playTone(sound.current, session.deafened ? 'mute' : 'unmute');
  }
  async function unblock() {
    const audio = [...(current.current?.peers.values() || [])].map(peer => peer.audio).filter(item => item.srcObject);
    const results = await Promise.allSettled(audio.map(item => item.play()));
    setBlockedAudio(results.some(result => result.status === 'rejected'));
  }
  async function changeInput(id) {
    const session = current.current;
    const previous = session?.stream.getAudioTracks()[0];
    if (previous) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(id) });
      const next = stream.getAudioTracks()[0];
      if (current.current === session) {
        next.enabled = previous.enabled;
        session.stream.removeTrack(previous);
        session.stream.addTrack(next);
        const senders = [...session.peers.values()].flatMap(peer => peer.pc.getSenders())
          .filter(sender => sender.track === previous);
        const results = await Promise.allSettled(senders.map(sender => sender.replaceTrack(next)));
        if (current.current !== session) {
          previous.stop();
        } else if (results.some(result => result.status === 'rejected')) {
          previous.enabled = next.enabled;
          session.stream.removeTrack(next);
          session.stream.addTrack(previous);
          await Promise.allSettled([...session.peers.values()].flatMap(peer => peer.pc.getSenders())
            .filter(sender => sender.track === next)
            .map(sender => sender.replaceTrack(previous)));
          next.stop();
          throw new Error('Не удалось переключить микрофон в текущем звонке.');
        } else {
          previous.stop();
        }
      } else next.stop();
    }
    localStorage.setItem(inputKey, id);
    setInputId(id);
  }
  async function changeOutput(id) {
    const probe = new Audio();
    await probe.setSinkId(id);
    const previous = output.current;
    const audio = [...(current.current?.peers.values() || [])].map(peer => peer.audio);
    const results = await Promise.allSettled(audio.map(element => element.setSinkId(id)));
    if (results.some(result => result.status === 'rejected')) {
      await Promise.allSettled(audio.map(element => element.setSinkId(previous)));
      throw new Error('Не удалось переключить устройство вывода.');
    }
    output.current = id;
    localStorage.setItem(outputKey, id);
    setOutputId(id);
  }
  return { roomId: location?.roomId, location, peers, muted, deafened, listenOnly, joining, blockedAudio,
    unblock, join, disconnect, toggleMute, toggleDeafen,
    inputId, outputId, changeInput, changeOutput };
}

export function VoiceSettings({ voice }) {
  const [devices, setDevices] = useState([]);
  const { run, busy, error } = useAction();
  const media = navigator.mediaDevices;
  const canOutput = typeof HTMLMediaElement.prototype.setSinkId === 'function';
  useEffect(() => {
    if (!media?.enumerateDevices) return;
    let active = true;
    const refresh = () => media.enumerateDevices().then(list => {
      if (active) setDevices(list);
    }).catch(() => {});
    void refresh();
    media.addEventListener('devicechange', refresh);
    return () => { active = false; media.removeEventListener('devicechange', refresh); };
  }, [media]);

  function deviceSelect(kind, selected, change, disabled) {
    const options = devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default');
    return <select value={selected} disabled={disabled || busy || voice.joining}
      onChange={event => {
        const id = event.target.value;
        run(() => change(id));
      }}>
      <option value="">По умолчанию</option>
      {selected && !options.some(device => device.deviceId === selected) &&
        <option value={selected}>Выбранное устройство</option>}
      {options.map((device, index) => <option value={device.deviceId} key={device.deviceId}>
        {device.label || `Устройство ${index + 1}`}
      </option>)}
    </select>;
  }

  return <div className="stack">
    <Field label="Микрофон">{deviceSelect('audioinput', voice.inputId, voice.changeInput, !media)}</Field>
    <Field label="Устройство вывода" hint={canOutput ? undefined : 'Вывод управляется настройками звука системы.'}>
      {deviceSelect('audiooutput', voice.outputId, voice.changeOutput, !canOutput)}
    </Field>
    <div className="button-row">
      {media?.getUserMedia && <button className="button button--quiet" type="button" disabled={busy}
        onClick={() => run(async () => {
          const stream = await media.getUserMedia({ audio: true });
          try { setDevices(await media.enumerateDevices()); }
          finally { stream.getTracks().forEach(track => track.stop()); }
        })}>Показать устройства</button>}
      {canOutput && media?.selectAudioOutput && <button className="button button--quiet" type="button" disabled={busy}
        onClick={() => run(async () => {
          const device = await media.selectAudioOutput();
          await voice.changeOutput(device.deviceId);
          setDevices(await media.enumerateDevices());
        })}>Выбрать устройство вывода</button>}
    </div>
    {error && <Notice>{error}</Notice>}
  </div>;
}

export function VoiceRoom({ room, voice, members, open, access, toggleMembers }) {
  const membersById = new Map(members.map(person => [person.id, person]));
  return <div className="chat-pane">
    <div className="pane-header"><Volume2 size={22} /><div className="pane-title"><h1>{room.name}</h1>
      {room.topic && <span>{room.topic}</span>}</div><div className="pane-actions">
      {access.can_manage_channels && <IconButton icon={Settings} label="Настройки канала" onClick={() => open('room', { room })} />}
      <IconButton icon={Users} label="Показать или скрыть участников" onClick={toggleMembers} /></div>
    </div>
    <section className="page-scroll voice-page" aria-label={room.name}>
        <div className="voice-heading"><span className="empty-icon"><Headphones size={26} /></span>
          <h2>{room.name}</h2><p>В голосе · {voice.peers.length}/{room.max_voice_users || 8}</p></div>
        <div className="voice-participants">
          {voice.peers.map(peer => {
            const person = membersById.get(peer.userId) ?? { id: peer.userId, name: peer.name };
            return <div className="voice-tile" key={peer.id}>
              <Avatar person={person} size="xl" />
              <strong>{titleOf(person)}</strong>{peer.muted ? <MicOff size={16} /> : <Mic size={16} />}
            </div>;
          })}
        </div>
        {voice.blockedAudio && <button className="button button--quiet" onClick={voice.unblock}>Разрешить воспроизведение звука</button>}
        <div className="button-row voice-actions">
          {!voice.listenOnly && <button className="button button--quiet" disabled={voice.deafened} onClick={voice.toggleMute}>{voice.muted ? <MicOff size={17} /> : <Mic size={17} />}
            {voice.muted ? 'Включить микрофон' : 'Выключить микрофон'}</button>}
          <button className="button button--danger" onClick={voice.disconnect}><PhoneOff size={17} /> Отключиться</button>
        </div>
    </section>
  </div>;
}
