'use strict';

/**
 * tests/ai-site-cap.test.js — whole-site daily AI token cap and in-flight
 * reservations (2026-12-09). Parallel requests used to all pass the daily
 * checks before any usage was recorded.
 *
 * Run with: node --test tests/ai-site-cap.test.js
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_DB = path.join(os.tmpdir(), `sb_aisite_${Date.now()}.db`);
const FAKE_KEY = 'fake-foundry-key-site-cap';

process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'test-jwt-secret-for-testing-only';
process.env.PORT = '0';
process.env.LMS_API_KEY = 'test-lms-api-key';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';
process.env.AI_PROVIDER = 'foundry';
process.env.FOUNDRY_API_KEY = FAKE_KEY;
process.env.FOUNDRY_DEPLOYMENT = 'site-cap-test';
process.env.AI_MAX_OUTPUT_TOKENS = '500';
process.env.AI_USER_DAILY_TOKENS = '1000';
process.env.AI_SITE_DAILY_TOKENS = '3000';
process.env.AI_RATE_LIMIT_PER_MIN = '500';
delete process.env.TRUST_PROXY;
delete process.env.IMPORTER_URL;

const jwt = require('jsonwebtoken');
// template-v12: authRequired needs the token's user to exist (and be active) in the DB.
const authAs = sub => {
  sqlite.prepare('INSERT OR IGNORE INTO users (id, email, role) VALUES (?, ?, ?)').run(sub, `${sub}@example.com`, 'student');
  return { Authorization: `Bearer ${jwt.sign({ sub, email: `${sub}@example.com`, role: 'student' },
    process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' })}` };
};

let server; let port; let upstream; let sqlite;

// Fake Foundry: answers after 300 ms so two requests overlap.
function startFake() {
  return new Promise(resolve => {
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const ev = o => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
        ev({ type: 'response.output_text.delta', delta: 'ok' });
        ev({ type: 'response.completed', response: { status: 'completed',
          usage: { input_tokens: 320, output_tokens: 180, output_tokens_details: { reasoning_tokens: 0 }, input_tokens_details: { cached_tokens: 0 } } } });
        res.end();
      }, 300));
    });
    upstream.listen(0, '127.0.0.1', resolve);
  });
}

function request(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const s = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request({ method, hostname: '127.0.0.1', port, path: urlPath,
      headers: { ...(s ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) } : {}), ...headers } },
    res => { let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    r.on('error', reject);
    if (s) r.write(s);
    r.end();
  });
}

before(async () => {
  await startFake();
  process.env.FOUNDRY_ENDPOINT = `http://127.0.0.1:${upstream.address().port}`;
  const app = require('../server.js');
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  sqlite = new (require('better-sqlite3'))(TEST_DB);
});

after(async () => {
  try { sqlite.close(); } catch { /* ignore */ }
  upstream.closeAllConnections(); await new Promise(r => upstream.close(r));
  server.closeAllConnections(); await new Promise(r => server.close(r));
  for (const sfx of ['', '-wal', '-shm']) {
    try { fs.rmSync(TEST_DB + sfx, { force: true }); } catch { /* Windows keeps the server's open DB locked until the process exits; leave the temp file */ }
  }
});

describe('/api/ai daily caps', () => {
  test('parallel requests cannot both pass a per-user cap that fits only one', async () => {
    const ask = () => request('POST', '/api/ai/tutor', { headers: authAs('u-par'), body: { text: 'Why is B correct?' } });
    const results = await Promise.all([ask(), ask()]);
    const codes = results.map(r => r.status).sort();
    assert.deepEqual(codes, [200, 429], results.map(r => r.body).join('\n'));
    assert.match(results.find(r => r.status === 429).body, /daily_limit/);
  });

  test('the whole-site cap refuses once all users together reach it', async () => {
    const now = new Date().toISOString();
    sqlite.prepare(`INSERT INTO ai_chats (id, user_id, feature, token_budget, used_tokens, turns, status, created_at)
      VALUES ('c-other','u-other','chat',10000,2600,1,'closed',?)`).run(now);
    sqlite.prepare(`INSERT INTO ai_usage_events (chat_id, user_id, feature, provider, deployment, turn_index,
      input_tokens, output_tokens, status, created_at) VALUES ('c-other','u-other','chat','foundry','x',0,2000,600,'completed',?)`).run(now);
    const res = await request('POST', '/api/ai/tutor', { headers: authAs('u-fresh'), body: { text: 'Why is C correct?' } });
    assert.equal(res.status, 429, res.body);
    assert.match(res.body, /site_daily_limit/);
    const row = sqlite.prepare(`SELECT status FROM ai_usage_events WHERE user_id = 'u-fresh'`).get();
    assert.equal(row.status, 'refused_site_daily');
  });
});
