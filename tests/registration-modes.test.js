'use strict';

/**
 * tests/registration-modes.test.js — REGISTRATION_MODE open | invite | closed
 * and admin-created accounts (2026-12-09). Each mode runs in its own child
 * process because the mode is read when server.js loads.
 *
 * Run with: node --test tests/registration-modes.test.js
 */

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jwt = require('jsonwebtoken');

const SERVER = path.join(__dirname, '..', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb_regmode_'));
const SECRET = 'registration-modes-test-secret-0123456789';
const children = [];
after(async () => {
  await Promise.all(children.map(c => new Promise(r => { if (c.exitCode !== null) return r(); c.once('exit', r); c.kill(); })));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows keeps the server's open DB locked until the process exits; leave the temp file */ }
});

// Starts server.js on an ephemeral port in a child process; resolves its base URL.
function startServer(name, env) {
  const script = `const app = require(${JSON.stringify(SERVER)});
    const s = app.listen(0, '127.0.0.1', () => console.log('PORT=' + s.address().port));`;
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, DB_PATH: path.join(TMP, `${name}.db`), PORT: '0', JWT_SECRET: SECRET,
      WEBHOOK_SECRET: 'registration-modes-webhook-0123456789', REGISTRATION_MODE: '', INVITE_CODES: '', ...env },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += d; const m = out.match(/PORT=(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    child.stderr.on('data', d => { out += d; });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${out}`)));
  });
}

async function call(base, method, p, body, token) {
  const r = await fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const PW = 'Str0ng!Passphrase#9';

describe('sign-up modes', () => {
  test('open (default): anyone can register', async () => {
    const base = await startServer('open', {});
    assert.equal((await call(base, 'GET', '/api/auth/registration')).json.mode, 'open');
    assert.equal((await call(base, 'POST', '/api/auth/register', { email: 'a@example.com', password: PW })).status, 201);
  });

  test('invite: needs one of INVITE_CODES', async () => {
    const base = await startServer('invite', { REGISTRATION_MODE: 'invite', INVITE_CODES: 'alpha-7f3k2q, beta-9x8w1z' });
    assert.equal((await call(base, 'GET', '/api/auth/registration')).json.mode, 'invite');
    assert.equal((await call(base, 'POST', '/api/auth/register', { email: 'b@example.com', password: PW })).status, 403);
    assert.equal((await call(base, 'POST', '/api/auth/register', { email: 'b@example.com', password: PW, invite_code: 'wrong-code' })).status, 403);
    assert.equal((await call(base, 'POST', '/api/auth/register', { email: 'b@example.com', password: PW, invite_code: 'beta-9x8w1z' })).status, 201);
  });

  test('invite with no codes, and unknown modes, fail closed', async () => {
    for (const [name, env] of [['nocodes', { REGISTRATION_MODE: 'invite' }], ['typo', { REGISTRATION_MODE: 'opne' }]]) {
      const base = await startServer(name, env);
      assert.equal((await call(base, 'GET', '/api/auth/registration')).json.mode, 'closed', name);
      assert.equal((await call(base, 'POST', '/api/auth/register', { email: `${name}@example.com`, password: PW })).status, 403, name);
    }
  });

  test('closed: no sign-up, but an admin can create accounts that can log in', async () => {
    const base = await startServer('closed', { REGISTRATION_MODE: 'closed' });
    assert.equal((await call(base, 'POST', '/api/auth/register', { email: 'c@example.com', password: PW })).status, 403);
    const admin = jwt.sign({ sub: 'admin-x', email: 'admin@example.com', role: 'admin' }, SECRET,
      { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });
    const student = jwt.sign({ sub: 'stu-x', email: 's@example.com', role: 'student' }, SECRET,
      { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });
    // template-v12: authRequired needs the token's user to exist (and be active) in the DB.
    const sqlite = new (require('better-sqlite3'))(path.join(TMP, 'closed.db'));
    sqlite.exec(`INSERT INTO users (id, email, role) VALUES ('admin-x', 'admin@example.com', 'admin'), ('stu-x', 's@example.com', 'student')`);
    sqlite.close();
    assert.equal((await call(base, 'POST', '/api/admin/users', { email: 'd@example.com', password: PW }, student)).status, 403);
    assert.equal((await call(base, 'POST', '/api/admin/users', { email: 'd@example.com', password: PW, role: 'root' }, admin)).status, 400);
    assert.equal((await call(base, 'POST', '/api/admin/users', { email: 'd@example.com', password: 'weak' }, admin)).status, 400);
    const created = await call(base, 'POST', '/api/admin/users', { email: 'D@example.com', password: PW, display_name: 'Dee' }, admin);
    assert.equal(created.status, 201);
    assert.equal(created.json.user.role, 'student');
    assert.equal((await call(base, 'POST', '/api/admin/users', { email: 'd@example.com', password: PW }, admin)).status, 409);
    assert.equal((await call(base, 'POST', '/api/auth/login', { email: 'd@example.com', password: PW })).status, 200);
  });
});
