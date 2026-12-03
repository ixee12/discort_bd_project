import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { client, connect, event, origin, register, stopConnections, suffix } from './smoke-client.mjs';

try {
  const anonymous = client();
  assert.equal((await anonymous.request('/health')).status, 'ok');
  await anonymous.request('/state', 'GET', undefined, 401);
  const home = await fetch(origin);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<title>Discort<\/title>/);
  const owner = await register('owner');
  const first = await register('first');
  const second = await register('second');
  assert.equal((await owner.request('/state')).subscription.plan_type, 'FREE');
  const { id: serverId } = await owner.request('/servers', 'POST', { name: `Smoke ${suffix}`, visibility: 'private' });
  const server = `/servers/${serverId}`;
  const { server: serverInfo, rooms, access } = await owner.request(server);
  assert.equal(serverInfo.owner_id, owner.profile.id);
  assert.equal(access.role_id, 1);
  const text = rooms.find(room => room.room_type === 'text').id;
  const voice = rooms.find(room => room.room_type === 'voice').id;
  const messagePath = `/rooms/${text}/messages`;
  await first.request(messagePath, 'GET', undefined, 404);

  const { code } = await owner.request(server + '/invites', 'POST', { max_uses: 1 });
  const joined = await Promise.all([first, second].map(user => user.request('/invites/redeem', 'POST', { code }, null)));
  assert.deepEqual(joined.map(result => result.status).sort(), [200, 409]);
  const [member, outsider] = joined[0].status === 200 ? [first, second] : [second, first];
  await member.request('/invites/redeem', 'POST', { code });
  assert.equal((await owner.request(server + '/invites'))[0].uses_count, 1);
  const { id: category } = await owner.request(server + '/categories', 'POST', { name: 'Приватное' });
  const { id: locked } = await owner.request(server + '/rooms', 'POST',
    { name: 'модерация', category_id: category, min_role_id: 3 });
  assert.equal((await member.request(server)).rooms.some(room => room.id === locked), false);
  await member.request(`/rooms/${locked}/messages`, 'GET', undefined, 404);
  await owner.request(server + `/members/${member.profile.id}/role`, 'PUT', { role_id: 3 }, 204);
  assert.equal((await member.request(server)).rooms.some(room => room.id === locked), true);
  await member.request(server + `/bans/${owner.profile.id}`, 'PUT', {}, 403);
  await owner.request(server + `/members/${member.profile.id}/role`, 'PUT', { role_id: 4 }, 204);
  console.log('OK — accounts, server, concurrent invite redemption and channel permissions');

  const ownerHub = await connect(owner);
  const memberHub = await connect(member);
  const changed = event(memberHub, 'Changed', change => change.kind === 'room' && change.roomId === text);
  const { id: message } = await owner.request(messagePath, 'POST', { content: `Привет @${member.profile.username}! 👋` });
  await changed;
  assert.equal((await member.request('/inbox'))[0].kind, 'mention');
  assert.ok((await member.request(server)).rooms.find(room => room.id === text).unread);
  await member.request(`/rooms/${text}/read`, 'PUT', { message_id: message }, 204);
  assert.equal(Boolean((await member.request(server)).rooms.find(room => room.id === text).unread), false);
  assert.ok((await member.request('/inbox'))[0].read_at);
  await member.request(`/messages/${message}/reaction`, 'PUT', { emoji: '👍', active: true }, 204);
  await member.request(`/messages/${message}/reaction`, 'PUT', { emoji: '🎉', active: true }, 204);
  await owner.request(`/messages/${message}/pin`, 'PUT', { pinned: true }, 204);
  await owner.request(`/messages/${message}`, 'PUT', { content: 'Сохранённое сообщение' }, 204);
  const pinned = (await member.request(messagePath + '?pinned=true')).messages[0];
  assert.equal(pinned.content, 'Сохранённое сообщение');
  assert.equal(pinned.reactions.length, 2);
  const data = new FormData();
  data.set('reply_to_id', message);
  data.set('file', new Blob(['attachment-content']), 'note.txt');
  const { id: reply } = await member.request(messagePath, 'POST', data);
  const file = (await owner.request(messagePath)).messages.find(item => item.id === reply).attachments[0];
  assert.equal(await owner.request(file.file_url.slice(4)), 'attachment-content');
  await outsider.request(file.file_url.slice(4), 'GET', undefined, 404);
  console.log('OK — realtime chat, history, unread, pins, emoji, mentions, reply and private attachment');

  await owner.request(`/friends/${member.profile.id}/request`, 'PUT', {}, 204);
  await member.request(`/friends/${owner.profile.id}/accept`, 'PUT', {}, 204);
  const directSignal = event(memberHub, 'Changed', change => change.kind === 'direct' && change.users.includes(owner.profile.id));
  const direct = await owner.request(`/direct/${member.profile.id}`, 'POST', { content: 'Личное сообщение' });
  await directSignal;
  assert.equal((await member.request(`/direct/${owner.profile.id}`)).messages[0].id, direct.id);
  await member.request(`/direct/${owner.profile.id}/read`, 'PUT', { message_id: direct.id }, 204);
  assert.ok((await owner.request(`/direct/${member.profile.id}`)).messages[0].read_at);
  console.log('OK — friendship, private chat, realtime events and read receipts');

  await ownerHub.invoke('JoinVoice', voice);
  const participation = await memberHub.invoke('JoinVoice', voice);
  assert.equal(participation.peers[0].userId, owner.profile.id);
  const signal = event(ownerHub, 'VoiceSignal', (room, from, type) => room === voice && from === participation.connectionId && type === 'offer');
  await memberHub.invoke('VoiceSignal', participation.peers[0].id, 'offer', { type: 'offer', sdp: 'smoke' });
  await signal;
  const kicked = event(memberHub, 'VoiceRemoved', room => room === voice);
  await owner.request(server + `/members/${member.profile.id}/mute`, 'PUT', { muted: true, minutes: 1 }, 204);
  await kicked;
  await member.request(messagePath, 'POST', { content: 'Muted' }, 403);
  await owner.request(server + `/members/${member.profile.id}/mute`, 'PUT', { muted: false }, 204);
  const { code: unused } = await owner.request(server + '/invites', 'POST', { max_uses: 2 });
  await owner.request(server + `/bans/${member.profile.id}`, 'PUT', { reason: 'Smoke' }, 204);
  await member.request(server, 'GET', undefined, 404);
  await member.request('/invites/redeem', 'POST', { code: unused }, 403);
  assert.equal((await owner.request(server + '/invites')).find(item => item.code === unused).uses_count, 0);
  await owner.request(server + `/bans/${member.profile.id}`, 'DELETE', undefined, 204);
  await member.request('/invites/redeem', 'POST', { code: unused });
  await owner.request(server + `/categories/${category}`, 'DELETE', undefined, 204);
  assert.equal((await owner.request(server)).rooms.find(room => room.id === locked).category_id, null);
  await owner.request(server, 'DELETE', undefined, 204);
  await member.request(server, 'GET', undefined, 404);
  console.log('OK — voice signaling, mute, ban, invite rollback, unban and server deletion');

  const outbox = process.env.DISCORT_TEST_OUTBOX;
  if (outbox) {
    async function mailToken(kind) {
      const files = await readdir(outbox);
      for (const file of files) {
        const [address, , link] = (await readFile(join(outbox, file), 'utf8')).split('\n');
        if (address === outsider.profile.email && new URL(link).hash.startsWith(`#/${kind}/`))
          return link.split('/').at(-1);
      }
      throw new Error(`Missing ${kind} email in outbox`);
    }
    assert.equal((await outsider.request('/auth/capabilities')).email, true);
    await outsider.request('/auth/email/send', 'POST', undefined, 204);
    const verification = await mailToken('verify');
    await anonymous.request('/auth/email/verify', 'POST', { token: verification }, 204);
    assert.equal(Boolean((await outsider.request('/me')).email_verified), true);
    await anonymous.request('/auth/email/verify', 'POST', { token: verification }, 400);
    await anonymous.request('/auth/forgot', 'POST', { email: outsider.profile.email }, 204);
    const reset = await mailToken('reset');
    const replacement = 'Changed-' + randomUUID();
    await anonymous.request('/auth/reset', 'POST', { token: reset, password: replacement }, 204);
    await outsider.request('/me', 'GET', undefined, 401);
    await outsider.request('/auth/login', 'POST', { login: outsider.profile.username, password: replacement });
    assert.equal((await outsider.request('/me')).id, outsider.profile.id);
    console.log('OK — email verification, one-time reset tokens, new login and old session invalidation');
  }
} finally {
  await stopConnections();
}
