import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { client, connect, event, password, register, stopConnections, suffix } from './smoke-client.mjs';

const assembly = process.env.DISCORT_TEST_ASSEMBLY ||
  fileURLToPath(new URL('../../server/bin/Debug/net10.0/Discort.dll', import.meta.url));
assert.ok(process.env.ConnectionStrings__Discort, 'Set ConnectionStrings__Discort for the isolated test database.');

function provision(command, account, expected = 0) {
  const result = spawnSync('dotnet', [assembly, command, account.profile.username], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr || command);
}

function disconnected(hub) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('The blocked account is still connected')), 5000);
    hub.onclose(() => { clearTimeout(timeout); resolve(); });
  });
}

const admin = await register('rootqa');
let granted = false;
try {
  const anonymous = client();
  await anonymous.request('/admin/servers', 'GET', undefined, 401);
  await admin.request('/admin/servers', 'GET', undefined, 403);
  provision('--grant-admin', admin);
  granted = true;
  assert.equal(Boolean((await admin.request('/me')).platform_admin), true);

  const owner = await register('ownerqa');
  const name = 'Admin smoke ' + suffix;
  const target = await owner.request('/servers', 'POST', { name, visibility: 'private' });
  const server = `/servers/${target.id}`;
  const serverAction = `/admin/servers/${target.id}/delete`;
  await owner.request('/admin/users', 'GET', undefined, 403);
  await owner.request(serverAction, 'POST', { reason: 'Forbidden' }, 403);
  const list = await admin.request(`/admin/servers?q=${target.id}`);
  assert.equal(list.items[0].owner_username, owner.profile.username);
  assert.equal(list.items[0].visibility, 'private');
  assert.equal((await admin.request(`/admin/users?q=${admin.profile.username}`)).items.length, 1);
  await admin.request(`/admin/users/${admin.profile.id}/ban`, 'PUT', { reason: 'Self-block' }, 403);
  console.log('OK — platform permissions are separate from server ownership');

  const serverData = await owner.request(server);
  const voice = serverData.rooms.find(room => room.room_type === 'voice').id;
  const ownerHub = await connect(owner);
  await ownerHub.invoke('JoinVoice', voice);
  const kicked = event(ownerHub, 'VoiceRemoved', room => room === voice);
  const left = disconnected(ownerHub);
  const userAction = `/admin/users/${owner.profile.id}`;
  await Promise.all([kicked, left, admin.request(userAction + '/ban', 'PUT',
    { reason: 'Moderation test', hours: 2 }, 204)]);
  await owner.request('/me', 'GET', undefined, 401);
  await anonymous.request('/auth/login', 'POST', { login: owner.profile.username, password }, 403);
  provision('--grant-admin', owner, 1);
  const blocked = (await admin.request(`/admin/users?q=${owner.profile.id}`)).items[0];
  assert.equal(Boolean(blocked.banned), true);
  assert.ok(blocked.expires_at);
  assert.equal(blocked.reason, 'Moderation test');

  await admin.request(userAction + '/unban', 'PUT', { reason: 'Review complete' }, 204);
  await owner.request('/me', 'GET', undefined, 401);
  const relogged = client();
  await relogged.request('/auth/login', 'POST', { login: owner.profile.username, password });
  assert.equal((await relogged.request(server)).server.id, target.id);
  console.log('OK — a global ban terminates chat and voice, and unban requires a new sign-in');

  await admin.request(serverAction, 'POST', { reason: 'Administrative removal' }, 204);
  await relogged.request(server, 'GET', undefined, 404);
  const audit = (await admin.request('/admin/audit')).items;
  for (const [action, id, reason] of [
    ['server_delete', target.id, 'Administrative removal'],
    ['account_ban', owner.profile.id, 'Moderation test'],
    ['account_unban', owner.profile.id, 'Review complete'],
  ]) assert.ok(audit.some(item => item.action === action && item.target_id === id &&
    item.actor_username === admin.profile.username && item.reason === reason));

  provision('--revoke-admin', admin);
  granted = false;
  await admin.request('/admin/audit', 'GET', undefined, 403);
  assert.equal(Boolean((await admin.request('/me')).platform_admin), false);
  console.log('OK — server deletion, durable audit and immediate revocation of elevated access');
} finally {
  await stopConnections();
  if (granted) provision('--revoke-admin', admin);
}
