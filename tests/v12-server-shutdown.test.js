'use strict';

/**
 * tests/v12-server-shutdown.test.js — template-v12 review items 4 (migration) and 6.
 *
 *  4. An older SQLite database gains users.token_version and its trigger at startup.
 *  6. SIGTERM: the server stops taking connections, lets the in-flight request finish,
 *     closes the database and exits 0.
 *
 * Runs `node server.js` as the main module (the real start-up path) in a child process.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jwt = require('jsonwebtoken');

const SERVER = path.join(__dirname, '..', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb_v10shut_'));
const DB = path.join(TMP, 'legacy.db');
const SECRET = 'ms-v10-shutdown-test-jwt-secret-0123456789';
let upstream; let child; let port;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

before(async () => {
  // A users table from before token_version (and github_id) existed.
  const Database = require('better-sqlite3');
  const old = new Database(DB);
  old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, display_name TEXT,
    password_hash TEXT, avatar_url TEXT, role TEXT NOT NULL DEFAULT 'student', is_active INTEGER NOT NULL DEFAULT 1,
    settings_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT NOT NULL DEFAULT 'x', last_seen_at TEXT);
    INSERT INTO users (id, email) VALUES ('old-user', 'old@example.com');`);
  old.close();

  // Slow fake Ollama: the in-flight request the shutdown must wait for.
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"done":true}');
    }, 800));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  port = await freePort();
});

after(async () => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  upstream.closeAllConnections();
  await new Promise(r => upstream.close(r));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may hold the DB open */ }
});

describe('v10 #4 + #6: startup migration and graceful shutdown', () => {
  // Windows has no POSIX signals: child.kill('SIGTERM') there ends the process outright.
  test('migrates the old database, then drains the in-flight request on SIGTERM and exits 0',
    { skip: process.platform === 'win32' && 'POSIX signals are not delivered on Windows' }, async () => {
    child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, NODE_ENV: 'test', DB_PATH: DB, PORT: String(port), JWT_SECRET: SECRET,
        WEBHOOK_SECRET: 'ms-v10-shutdown-webhook-0123456789', OLLAMA_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
        SB_OLLAMA_PROXY: '', TRUST_PROXY: '', DATABASE_URL: '' },
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const exited = new Promise(r => child.once('exit', (code, signal) => r({ code, signal })));
    await new Promise((resolve, reject) => {
      const t = setInterval(() => { if (/running on/.test(out)) { clearInterval(t); resolve(); } }, 25);
      child.once('exit', () => { clearInterval(t); reject(new Error(`server exited early:\n${out}`)); });
    });

    // Migration: the column and its trigger exist, and pre-v10 tokens (no tv) still work.
    const Database = require('better-sqlite3');
    const db = new Database(DB, { readonly: true });
    assert.ok(db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'token_version'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_users_token_version'").get());
    db.close();
    const token = jwt.sign({ sub: 'old-user', email: 'old@example.com', role: 'student' }, SECRET,
      { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base + '/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })).status, 200);

    // Start a slow request, then SIGTERM while it is in flight.
    const inflight = fetch(base + '/sb-ollama/api/chat', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }] }) });
    await new Promise(r => setTimeout(r, 200));
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 100));
    await assert.rejects(fetch(base + '/health', { headers: { Connection: 'close' } }), 'no new connections after SIGTERM');

    const res = await inflight;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { done: true });
    const { code } = await exited;
    assert.equal(code, 0, out);
    assert.match(out, /\[SHUTDOWN\] SIGTERM/);
    assert.match(out, /\[SHUTDOWN\] done\./);
  });
});
