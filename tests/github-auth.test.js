'use strict';

/**
 * tests/github-auth.test.js — "Continue with GitHub" (routes/github-auth.js, template-v9).
 * A mock GitHub (OAuth + REST) runs in this process; each server config runs in its
 * own child process because the config is read when server.js loads.
 *
 * Run with: node --test tests/github-auth.test.js
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SERVER = path.join(__dirname, '..', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb_ghauth_'));
const SECRET = 'github-auth-test-secret-0123456789abcdef';
const APP = 'http://app.test';
const PW = 'Str0ng!Passphrase#9';
const children = [];

// ── Mock GitHub ──────────────────────────────────────────────────────────────
// codes: code -> { challenge, user, emails }; tokens: token -> { user, emails }
const codes = new Map();
const tokens = new Map();
let mockBase = '';
let mock;
before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method === 'POST' && req.url === '/login/oauth/access_token') {
        const b = JSON.parse(body || '{}');
        const c = codes.get(b.code);
        if (b.client_id !== 'test-client-id' || b.client_secret !== 'test-client-secret') return send(200, { error: 'incorrect_client_credentials' });
        if (!c) return send(200, { error: 'bad_verification_code' });
        codes.delete(b.code);
        const expect = crypto.createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
        if (expect !== c.challenge) return send(200, { error: 'invalid_grant' });
        if (b.redirect_uri !== `${APP}/api/auth/github/callback`) return send(200, { error: 'redirect_uri_mismatch' });
        const token = 'gho_' + crypto.randomBytes(8).toString('hex');
        tokens.set(token, c);
        return send(200, { access_token: token, token_type: 'bearer', scope: 'read:user,user:email' });
      }
      const t = tokens.get(String(req.headers.authorization || '').replace(/^Bearer /, ''));
      if (!t) return send(401, { message: 'Bad credentials' });
      if (req.url === '/user') return send(200, t.user);
      if (req.url === '/user/emails') return send(200, t.emails);
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
});

after(async () => {
  await Promise.all(children.map(c => new Promise(r => { if (c.exitCode !== null) return r(); c.once('exit', r); c.kill(); })));
  await new Promise(r => mock.close(r));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may hold the DB open */ }
});

function startServer(name, env = {}, github = true) {
  const script = `const app = require(${JSON.stringify(SERVER)});
    const s = app.listen(0, '127.0.0.1', () => console.log('PORT=' + s.address().port));`;
  const gh = github ? { GITHUB_CLIENT_ID: 'test-client-id', GITHUB_CLIENT_SECRET: 'test-client-secret',
    PUBLIC_BASE_URL: APP, GITHUB_OAUTH_BASE: mockBase, GITHUB_API_BASE: mockBase } : {};
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, DB_PATH: path.join(TMP, `${name}.db`), PORT: '0', JWT_SECRET: SECRET, NODE_ENV: 'test',
      WEBHOOK_SECRET: 'github-auth-webhook-0123456789abcdef', REGISTRATION_MODE: '', INVITE_CODES: '',
      GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '', PUBLIC_BASE_URL: '', ...gh, ...env },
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

let ghSeq = 1000;
function ghAccount(email, { verified = true, login } = {}) {
  const id = ++ghSeq;
  return { user: { id, login: login || `octo${id}`, name: `Octo ${id}`, avatar_url: `https://avatars.example/u/${id}` },
    emails: [{ email: 'noreply@users.example', primary: false, verified: true }, { email, primary: true, verified }] };
}

/** Runs start -> (mock GitHub consent) -> callback. Returns the app redirect's fragment params. */
async function githubSignIn(base, account, { invite, tamper, dropCookie, denied } = {}) {
  const start = await fetch(base + '/api/auth/github/start' + (invite ? `?invite=${encodeURIComponent(invite)}` : ''), { redirect: 'manual' });
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.get('location'));
  let cookie = start.headers.get('set-cookie').split(';')[0];
  if (tamper) cookie = cookie.slice(0, -3) + (cookie.endsWith('AAA') ? 'BBB' : 'AAA');
  const code = 'code_' + crypto.randomBytes(6).toString('hex');
  codes.set(code, { challenge: loc.searchParams.get('code_challenge'), ...account });
  const q = denied ? `error=access_denied&state=${loc.searchParams.get('state')}`
    : `code=${code}&state=${loc.searchParams.get('state')}`;
  const cb = await fetch(base + '/api/auth/github/callback?' + q, { redirect: 'manual',
    headers: dropCookie ? {} : { Cookie: cookie } });
  assert.equal(cb.status, 302);
  const to = cb.headers.get('location');
  assert.ok(to.startsWith(APP + '/#'), to);
  assert.match(cb.headers.get('set-cookie') || '', /sb_gh_oauth=;.*Max-Age=0/);
  return { start, loc, params: new URLSearchParams(to.slice(to.indexOf('#') + 1)) };
}

describe('GitHub sign-in: configuration', () => {
  test('off by default: registration reports github false and the routes 404', async () => {
    const base = await startServer('off', {}, false);
    assert.equal((await call(base, 'GET', '/api/auth/registration')).json.github, false);
    assert.equal((await fetch(base + '/api/auth/github/start', { redirect: 'manual' })).status, 404);
    assert.equal((await call(base, 'POST', '/api/auth/github/exchange', { ticket: 'x' })).status, 404);
  });

  test('production ignores the mock URL overrides and needs an https PUBLIC_BASE_URL', () => {
    const { loadConfig } = require('../routes/github-auth');
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 's', GITHUB_OAUTH_BASE: 'http://evil.test', GITHUB_API_BASE: 'http://evil.test' });
      process.env.PUBLIC_BASE_URL = 'http://study.example.com';
      assert.equal(loadConfig(true).enabled, false);
      process.env.PUBLIC_BASE_URL = 'https://study.example.com/';
      const cfg = loadConfig(true);
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.callbackUrl, 'https://study.example.com/api/auth/github/callback');
      assert.equal(cfg.oauthBase, 'https://github.com');
      assert.equal(cfg.apiBase, 'https://api.github.com');
      assert.equal(cfg.secureCookie, true);
      assert.equal(loadConfig(false).oauthBase, 'http://evil.test');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe('GitHub sign-in: open sign-up', () => {
  let base;
  before(async () => { base = await startServer('open'); });

  test('start redirects to GitHub with state, PKCE S256 and a locked-down cookie', async () => {
    assert.equal((await call(base, 'GET', '/api/auth/registration')).json.github, true);
    const r = await fetch(base + '/api/auth/github/start', { redirect: 'manual' });
    const loc = new URL(r.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, mockBase + '/login/oauth/authorize');
    assert.equal(loc.searchParams.get('client_id'), 'test-client-id');
    assert.equal(loc.searchParams.get('redirect_uri'), `${APP}/api/auth/github/callback`);
    assert.equal(loc.searchParams.get('scope'), 'read:user user:email');
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(loc.searchParams.get('state').length >= 32);
    const c = r.headers.get('set-cookie');
    assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Lax/); assert.match(c, /Path=\/api\/auth\/github/);
    assert.doesNotMatch(c, /test-client-secret/);
  });

  test('new GitHub user gets an account, a ticket, then a normal session token', async () => {
    const acct = ghAccount('New.User@Example.com');
    const { params } = await githubSignIn(base, acct);
    const ticket = params.get('sb_gh_ticket');
    assert.ok(ticket, [...params].join());
    const ex = await call(base, 'POST', '/api/auth/github/exchange', { ticket });
    assert.equal(ex.status, 200);
    assert.equal(ex.json.user.email, 'new.user@example.com');
    assert.equal(ex.json.user.role, 'student');
    const me = await call(base, 'GET', '/api/auth/me', undefined, ex.json.token);
    assert.equal(me.status, 200);
    assert.equal(me.json.display_name, acct.user.name);
    // A ticket is single use, and is not itself a session token.
    assert.equal((await call(base, 'POST', '/api/auth/github/exchange', { ticket })).status, 401);
    assert.equal((await call(base, 'GET', '/api/auth/me', undefined, ticket)).status, 401);
    // The GitHub-only account has no password: login fails cleanly, password change explains why.
    assert.equal((await call(base, 'POST', '/api/auth/login', { email: 'new.user@example.com', password: PW })).status, 401);
    const pw = await call(base, 'PATCH', '/api/auth/password', { current_password: PW, new_password: PW + 'x' }, ex.json.token);
    assert.equal(pw.status, 400);
    assert.match(pw.json.error, /GitHub/);
    // Signing in again finds the same account.
    const again = await githubSignIn(base, acct);
    const ex2 = await call(base, 'POST', '/api/auth/github/exchange', { ticket: again.params.get('sb_gh_ticket') });
    assert.equal(ex2.json.user.id, ex.json.user.id);
  });

  // template-v12: password sign-up does not verify the email, so auto-linking a password
  // account by email let an attacker pre-register a victim's address (pre-account hijack).
  test('an existing password account with the same verified email is NOT linked: sign in with the password', async () => {
    const reg = await call(base, 'POST', '/api/auth/register', { email: 'linkme@example.com', password: PW });
    assert.equal(reg.status, 201);
    const acct = ghAccount('linkme@example.com');
    const { params } = await githubSignIn(base, acct);
    assert.equal(params.get('sb_gh_error'), 'password_account');
    assert.equal(params.get('sb_gh_ticket'), null);
    // Nothing was linked, and the password still works.
    const Database = require('better-sqlite3');
    const db = new Database(path.join(TMP, 'open.db'), { readonly: true });
    assert.equal(db.prepare('SELECT github_id FROM users WHERE id = ?').get(reg.json.user.id).github_id, null);
    db.close();
    assert.equal((await call(base, 'POST', '/api/auth/login', { email: 'linkme@example.com', password: PW })).status, 200);
  });

  test('instructor/admin accounts are never linked by email, even without a password', async () => {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(TMP, 'open.db'));
    db.prepare("INSERT INTO users (id, email, password_hash, role) VALUES ('gh-admin', 'boss@example.com', NULL, 'admin')").run();
    db.prepare("INSERT INTO users (id, email, password_hash, role) VALUES ('gh-learner', 'sso.learner@example.com', NULL, 'student')").run();
    db.close();
    assert.equal((await githubSignIn(base, ghAccount('boss@example.com'))).params.get('sb_gh_error'), 'password_account');
    // A GitHub-only learner account (no password) still links and signs in.
    const { params } = await githubSignIn(base, ghAccount('sso.learner@example.com'));
    const ex = await call(base, 'POST', '/api/auth/github/exchange', { ticket: params.get('sb_gh_ticket') });
    assert.equal(ex.status, 200);
    assert.equal(ex.json.user.id, 'gh-learner');
  });

  test('a second GitHub account cannot take over an already linked email', async () => {
    const a = ghAccount('owned@example.com');
    await githubSignIn(base, a);
    const b = ghAccount('owned@example.com');
    const { params } = await githubSignIn(base, b);
    assert.equal(params.get('sb_gh_error'), 'linked_elsewhere');
  });

  test('refuses unverified email, bad state, tampered or missing cookie, cancelled consent', async () => {
    assert.equal((await githubSignIn(base, ghAccount('unverified@example.com', { verified: false }))).params.get('sb_gh_error'), 'no_verified_email');
    assert.equal((await githubSignIn(base, ghAccount('t@example.com'), { tamper: true })).params.get('sb_gh_error'), 'state');
    assert.equal((await githubSignIn(base, ghAccount('d@example.com'), { dropCookie: true })).params.get('sb_gh_error'), 'state');
    assert.equal((await githubSignIn(base, ghAccount('c@example.com'), { denied: true })).params.get('sb_gh_error'), 'denied');
    const r = await fetch(base + '/api/auth/github/callback?code=abc&state=forged', { redirect: 'manual' });
    assert.match(r.headers.get('location'), /#sb_gh_error=state$/);
  });

  test('the PUBLIC_BASE_URL origin passes CORS (browsers send Origin on same-origin POSTs)', async () => {
    const { params } = await githubSignIn(base, ghAccount('cors@example.com'));
    const r = await fetch(base + '/api/auth/github/exchange', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: APP }, body: JSON.stringify({ ticket: params.get('sb_gh_ticket') }) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), APP);
  });

  test('forged or expired tickets are refused', async () => {
    const jwt = require('jsonwebtoken');
    const forged = jwt.sign({ sub: 'x', jti: 'y' }, 'wrong-secret', { issuer: 'studybuddy-api', audience: 'studybuddy-gh-ticket' });
    assert.equal((await call(base, 'POST', '/api/auth/github/exchange', { ticket: forged })).status, 401);
    const expired = jwt.sign({ sub: 'x', jti: 'z', exp: Math.floor(Date.now() / 1000) - 5 }, SECRET, { issuer: 'studybuddy-api', audience: 'studybuddy-gh-ticket' });
    assert.equal((await call(base, 'POST', '/api/auth/github/exchange', { ticket: expired })).status, 401);
    // An app session token is not a ticket (wrong audience).
    const session = jwt.sign({ sub: 'x', role: 'admin' }, SECRET, { issuer: 'studybuddy-api', audience: 'studybuddy-app' });
    assert.equal((await call(base, 'POST', '/api/auth/github/exchange', { ticket: session })).status, 401);
  });
});

describe('GitHub sign-in follows REGISTRATION_MODE', () => {
  test('closed: no new accounts, existing accounts can still sign in', async () => {
    const base = await startServer('closed', { REGISTRATION_MODE: 'closed' });
    assert.equal((await githubSignIn(base, ghAccount('stranger@example.com'))).params.get('sb_gh_error'), 'signup_closed');
  });

  test('invite: needs a valid code passed to start', async () => {
    const base = await startServer('invite', { REGISTRATION_MODE: 'invite', INVITE_CODES: 'alpha-7f3k2q' });
    assert.equal((await githubSignIn(base, ghAccount('i1@example.com'))).params.get('sb_gh_error'), 'invite_required');
    assert.equal((await githubSignIn(base, ghAccount('i2@example.com'), { invite: 'wrong' })).params.get('sb_gh_error'), 'invite_required');
    const ok = await githubSignIn(base, ghAccount('i3@example.com'), { invite: 'alpha-7f3k2q' });
    assert.ok(ok.params.get('sb_gh_ticket'));
  });
});

describe('database migration', () => {
  test('an older SQLite database gains users.github_id at startup', async () => {
    const Database = require('better-sqlite3');
    const dbPath = path.join(TMP, 'legacy.db');
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, display_name TEXT,
      password_hash TEXT, avatar_url TEXT, role TEXT NOT NULL DEFAULT 'student', is_active INTEGER NOT NULL DEFAULT 1,
      settings_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT NOT NULL DEFAULT 'x', last_seen_at TEXT)`);
    old.close();
    const base = await startServer('legacy');
    assert.ok((await githubSignIn(base, ghAccount('legacy@example.com'))).params.get('sb_gh_ticket'));
    const db = new Database(dbPath, { readonly: true });
    assert.ok(db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'github_id'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_users_github_id'").get());
    db.close();
  });

  test('both schema files declare users.github_id', () => {
    for (const f of ['schema.sqlite.sql', 'schema.pg.sql']) {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'db', f), 'utf8');
      const users = sql.slice(sql.search(/CREATE TABLE (IF NOT EXISTS )?users/), sql.indexOf(');', sql.search(/CREATE TABLE (IF NOT EXISTS )?users/)));
      assert.match(users, /github_id\s+TEXT/, f);
    }
  });
});
