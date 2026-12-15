'use strict';

/**
 * tests/v12-server-lockout.test.js — template-v12 review items 5 and 7 (auth input).
 *
 *  5. The account lockout is keyed on (email, client IP): failed logins from one
 *     address no longer lock the real user out everywhere. The per-IP auth limiter stays.
 *  7. Login and register refuse non-string email/password with 400 (they used to 500).
 *
 * TRUST_PROXY=1 lets the test pose as different clients with X-Forwarded-For.
 * The auth limiter allows 15 login/register calls per IP per 15 min: each IP below uses fewer.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_DB = path.join(os.tmpdir(), `sb_v10lock_${process.pid}_${Date.now()}.db`);
process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'ms-v10-lockout-test-jwt-secret-0123456789';
process.env.WEBHOOK_SECRET = 'ms-v10-lockout-test-webhook-0123456789';
process.env.TRUST_PROXY = '1';
process.env.CORS_ORIGIN = '*';
process.env.PORT = '0';
delete process.env.NODE_ENV;
delete process.env.IMPORTER_URL;

const PW = 'Right!Passphrase#42';
let server; let base;

async function login(ip, body) {
  const r = await fetch(base + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}

before(async () => {
  const app = require('../server.js');
  await app.locals.dbReady;
  const sqlite = new (require('better-sqlite3'))(TEST_DB);
  sqlite.prepare("INSERT INTO users (id, email, password_hash, role) VALUES ('victim', 'victim@example.com', ?, 'student')")
    .run(require('bcryptjs').hashSync(PW, 4));
  sqlite.close();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
});

describe('v10 #7: auth bodies are type-checked', () => {
  test('non-string email or password -> 400, not 500', async () => {
    assert.equal((await login('10.9.9.1', { email: ['victim@example.com'], password: PW })).status, 400);
    assert.equal((await login('10.9.9.1', { email: 'victim@example.com', password: { $ne: 1 } })).status, 400);
    const r = await fetch(base + '/api/auth/register', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.1' },
      body: JSON.stringify({ email: { a: 1 }, password: PW }) });
    assert.equal(r.status, 400);
  });
});

describe('v10 #5: lockout is per (email, IP)', () => {
  test('five failures lock that email from that IP only', async () => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await login('10.0.0.66', { email: 'victim@example.com', password: 'wrong' })).status, 401);
    }
    // Locked from the attacker's address, even with the right password...
    assert.equal((await login('10.0.0.66', { email: 'victim@example.com', password: PW })).status, 429);
    // ...but the real user, from their own address, still signs in.
    const ok = await login('10.0.0.7', { email: 'Victim@Example.com', password: PW });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.token);
  });
});
