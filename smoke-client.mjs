import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HubConnectionBuilder, LogLevel } from '@microsoft/signalr';

export const origin = (process.env.DISCORT_TEST_URL || 'http://127.0.0.1:5080').replace(/\/$/, '');
export const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
export const password = 'Smoke-' + randomUUID();
const connections = [];

export function client() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(path, method = 'GET', body, expected = 200) {
      const headers = { 'X-Discort-Request': '1', ...(cookie && { Cookie: cookie }) };
      if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
      const response = await fetch(origin + '/api' + path, {
        method, headers, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
      });
      const session = response.headers.getSetCookie()[0];
      if (session) cookie = session.split(';')[0];
      const raw = await response.text();
      const json = raw && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw;
      if (expected !== null) assert.equal(response.status, expected, `${method} ${path} — ${raw}`);
      return expected === null ? { status: response.status, body: json } : json;
    },
  };
}

export function event(hub, name, test = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { hub.off(name, handler); reject(new Error(`Timed out waiting for ${name}`)); }, 5000);
    function handler(...args) {
      if (!test(...args)) return;
      clearTimeout(timeout);
      hub.off(name, handler);
      resolve(args);
    }
    hub.on(name, handler);
  });
}

export async function connect(user) {
  const hub = new HubConnectionBuilder().withUrl(origin + '/hubs/chat', { headers: { Cookie: user.cookie } })
    .configureLogging(LogLevel.Error).build();
  await hub.start();
  connections.push(hub);
  return hub;
}

export async function register(name) {
  const user = client();
  const username = name + suffix;
  const profile = await user.request('/auth/register', 'POST', { username, display_name: name, email: `${username}@example.test`, password });
  assert.equal(profile.username, username);
  return { ...user, get cookie() { return user.cookie; }, profile };
}

export function stopConnections() {
  return Promise.allSettled(connections.map(connection => connection.stop()));
}
