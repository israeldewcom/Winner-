import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeWorld, client } from './helpers.js';

let world, app, api, outbox;
before(async () => {
  world = await fakeWorld();
  Object.assign(process.env, { DB_PATH: ':memory:', NODE_ENV: 'test', LOG_SILENT: 'true', APP_URL: 'http://localhost:4000', HOST: '127.0.0.1',
    RESEND_API_KEY: 'test-key', MAIL_FROM: 'NairaPay <pay@example.com>', MAIL_API_URL: world.url + '/mail', REQUIRE_EMAIL_VERIFICATION: 'true' });
  const { start } = await import('../src/server.js');
  outbox = await import('../src/modules/notifications.js');
  app = await start({ port: 0, worker: false });
  api = client(`http://127.0.0.1:${app.server.address().port}`);
});
after(async () => { await app.stop(); world.close(); });

const link = async () => { await outbox.flushOutbox(); return world.mail.at(-1).text.split('/').pop(); };
const creds = { name: 'Rock', email: 'rock@example.com', password: 'a-long-password' };

test('email must be verified, and reset links work once', async () => {
  assert.equal((await api('POST', '/api/auth/register', creds)).body.verifyEmail, true);
  const first = await link();
  assert.equal((await api('POST', '/api/auth/verify-email', { token: 'wrong' })).status, 400);
  assert.equal((await api('POST', '/api/auth/verify-email', { token: first })).status, 200);
  assert.equal((await api('POST', '/api/auth/login', creds)).status, 200);
  await api('POST', '/api/auth/forgot-password', { email: creds.email });
  const reset = await link();
  assert.equal((await api('POST', '/api/auth/reset-password', { token: reset, password: 'another-long-password' })).status, 200);
  assert.equal((await api('POST', '/api/auth/reset-password', { token: reset, password: 'third-long-password' })).status, 400);
  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { ...creds, password: 'another-long-password' })).status, 200);
});
