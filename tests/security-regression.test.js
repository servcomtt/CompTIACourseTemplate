'use strict';

/**
 * tests/security-regression.test.js
 * Regression tests pinning the fixes for confirmed vulnerabilities.
 *
 * Each test here maps to a finding that was reproduced against a running
 * server. They exist so a future refactor cannot quietly reopen one.
 *
 * Budget note: the global limiter allows 100 requests/minute per IP and the
 * main suite already spends ~62 of those in the same window and process. These
 * tests are written to consume roughly six, so keep them cheap if you add more.
 *
 * Run with: node --test tests/security-regression.test.js
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http   = require('node:http');
const fs     = require('node:fs');
const path   = require('node:path');
const os     = require('node:os');

const TEST_DB = path.join(os.tmpdir(), `sb_secreg_${Date.now()}.db`);

process.env.DB_PATH        = TEST_DB;
process.env.JWT_SECRET     = 'test-jwt-secret-for-testing-only';
process.env.PORT           = '0';
process.env.CORS_ORIGIN    = '*';
process.env.LMS_API_KEY    = 'test-lms-api-key';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';
// TRUST_PROXY must stay unset: these tests assert the default (untrusted) shape.
delete process.env.TRUST_PROXY;
delete process.env.IMPORTER_URL;

let server;
let port;

// Fake Ollama upstream (ephemeral port). OLLAMA_* env must be set before server.js loads.
process.env.OLLAMA_HEADER_TIMEOUT_MS = '300';
process.env.OLLAMA_IDLE_TIMEOUT_MS = '400';
const upstream = { server: null, mode: 'ok', aborted: 0, hits: 0 };
function startFakeOllama() {
  return new Promise(resolve => {
    upstream.server = http.createServer((req, res) => {
      if (req.url !== '/api/chat') { res.statusCode = 404; return res.end(); }
      upstream.hits++;
      req.resume();
      res.on('close', () => { if (!res.writableFinished) upstream.aborted++; });
      if (upstream.mode === 'steady') {
        // 8 chunks x 100ms = 800ms total: longer than the 300ms header timeout, no gap > idle timeout.
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        let n = 0;
        const t = setInterval(() => {
          if (res.destroyed) return clearInterval(t);
          res.write(JSON.stringify({ n: n++ }) + '\n');
          if (n === 8) { clearInterval(t); res.end(); }
        }, 100);
        res.on('close', () => clearInterval(t));
      } else if (upstream.mode === 'hang') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write('{"n":0}\n'); // then never write again
      } else if (upstream.mode === 'noheaders') {
        // never respond
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"done":true}');
      }
    });
    upstream.server.listen(0, '127.0.0.1', resolve);
  });
}

function request(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    const opts = {
      method,
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      headers: {
        ...(bodyStr ? { 'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(bodyStr) } : {}),
        ...headers,
      },
    };
    const r = http.request(opts, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (bodyStr) r.write(bodyStr);
    r.end();
  });
}

before(async () => {
  await startFakeOllama();
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${upstream.server.address().port}`;
  const app = require('../server.js');
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  // template-v12: authRequired needs the token's user ('u-test' below) to exist in the DB.
  const sqlite = new (require('better-sqlite3'))(TEST_DB);
  sqlite.exec(`INSERT INTO users (id, email, role) VALUES ('u-test', 't@example.com', 'student')`);
  sqlite.close();
});

after(async () => {
  upstream.server.closeAllConnections();
  await new Promise(resolve => upstream.server.close(resolve));
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(TEST_DB + suffix, { force: true }); } catch { /* already gone */ }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Rate-limit identity spoofing
//
// `app.set('trust proxy', 1)` was unconditional, so a direct client could send
// its own X-Forwarded-For and be treated as a new source IP on every request —
// a fresh 100-request bucket each time, defeating the global, auth and
// registration limiters.
//
// Two requests is enough to prove it: if the header were trusted, each spoofed
// IP would get its own bucket and both would report the same remaining count.
// ─────────────────────────────────────────────────────────────────────────────
describe('regression: X-Forwarded-For cannot buy a fresh rate-limit bucket', () => {
  test('remaining count keeps falling across different spoofed client IPs', async () => {
    const first  = await request('GET', '/api/courses', {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    const second = await request('GET', '/api/courses', {
      headers: { 'X-Forwarded-For': '203.0.113.11' },
    });

    const a = Number(first.headers['x-ratelimit-remaining']);
    const b = Number(second.headers['x-ratelimit-remaining']);

    assert.ok(Number.isInteger(a) && Number.isInteger(b),
      'expected X-RateLimit-Remaining on both responses');
    assert.ok(b < a,
      `spoofed X-Forwarded-For got its own bucket: remaining went ${a} -> ${b}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Project source must never be retrievable over HTTP
//
// Three apps served their whole project directory as the SPA web root, exposing
// server.js, package-lock.json, middleware/, db/ and node_modules/. The other
// forks scope the static mount to a content directory. Either way the invariant
// is the same, so this test is safe to run in every fork.
// ─────────────────────────────────────────────────────────────────────────────
describe('regression: project files are not served over HTTP', () => {
  const forbidden = [
    '/server.js',
    '/package.json',
    '/package-lock.json',
    '/middleware/security.js',
    '/db/schema.sqlite.sql',
    '/node_modules/express/package.json',
    '/.env',

    // Percent-encoded forms. express.static decodes before resolving a file,
    // so a guard that matches the raw req.path blocks the plain spelling and
    // serves the encoded one. These pin the decode-then-match behaviour.
    '/%73erver.js',
    '/%2573erver.js',
    '/%64b/schema.sqlite.sql',
    '/%64%62/schema.sqlite.sql',
    '/%6diddleware/security.js',
    '/%6eode_modules/express/package.json',
    '/assets/../db/schema.sqlite.sql',
  ];

  for (const target of forbidden) {
    test(`does not serve ${target}`, async () => {
      const res = await request('GET', target);
      assert.notEqual(res.status, 200, `${target} was served with 200`);
    });
  }

  test('the SPA itself still loads', async () => {
    const res = await request('GET', '/');
    assert.ok(res.status === 200 || res.status === 304,
      `SPA root returned ${res.status}; the path deny-list may be over-blocking`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Service-to-service auth on the importer callback
//
// The guard read `if (LMS_API_KEY && incoming !== LMS_API_KEY)`, so an unset
// key skipped the comparison entirely and left the route anonymous. It must
// reject a missing or wrong key, and must fail closed when unconfigured.
// ─────────────────────────────────────────────────────────────────────────────
describe('regression: importer callback rejects unauthenticated writes', () => {
  const target = '/api/admin/question-imports/00000000-0000-0000-0000-000000000000/results';

  test('rejects a call with no Authorization header', async () => {
    const res = await request('POST', target, { body: { status: 'completed', items: [] } });
    assert.equal(res.status, 401);
  });

  test('rejects a call with the wrong service key', async () => {
    const res = await request('POST', target, {
      headers: { Authorization: 'Bearer not-the-key' },
      body: { status: 'completed', items: [] },
    });
    assert.equal(res.status, 401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Lab webhook shared secret
//
// The orchestrator reports lab completion here. Without the secret a caller
// could forge a passing lab result for any attempt.
// ─────────────────────────────────────────────────────────────────────────────
describe('regression: lab webhook requires its shared secret', () => {
  test('rejects a completion with no webhook secret', async () => {
    const res = await request('POST', '/api/labs/webhook/complete', {
      body: { attempt_id: 'x', user_id: 'y', score: 100, passed: 1 },
    });
    assert.equal(res.status, 401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ollama proxy: was an open, unauthenticated, unrestricted relay (any model,
// any body field, no size cap) to the host's Ollama. It now needs a Bearer JWT,
// whitelists body fields, checks the model allowlist and caps the body size.
// ─────────────────────────────────────────────────────────────────────────────
describe('regression: /sb-ollama proxy is authenticated and constrained', () => {
  const jwt = require('jsonwebtoken');
  const token = () => jwt.sign({ sub: 'u-test', email: 't@example.com', role: 'student' },
    process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });
  const auth = () => ({ Authorization: `Bearer ${token()}` });
  const good = { model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }] };

  test('unauthenticated POST /sb-ollama/api/chat returns 401', async () => {
    const res = await request('POST', '/sb-ollama/api/chat', { body: good });
    assert.equal(res.status, 401);
  });

  test('unauthenticated GET /sb-ollama/api/tags returns 401', async () => {
    const res = await request('GET', '/sb-ollama/api/tags');
    assert.equal(res.status, 401);
  });

  test('a model outside the allowlist is rejected', async () => {
    const res = await request('POST', '/sb-ollama/api/chat', {
      headers: auth(), body: { ...good, model: 'evil-model:latest' },
    });
    assert.equal(res.status, 400);
  });

  test('extra body fields (e.g. keep_alive, options) are rejected', async () => {
    const res = await request('POST', '/sb-ollama/api/chat', {
      headers: auth(), body: { ...good, keep_alive: -1 },
    });
    assert.equal(res.status, 400);
  });

  test('an oversized body is rejected with 413', async () => {
    const res = await request('POST', '/sb-ollama/api/chat', {
      headers: auth(),
      body: { ...good, messages: [{ role: 'user', content: 'x'.repeat(300 * 1024) }] },
    });
    assert.equal(res.status, 413);
  });

  test('paths other than tags/chat are not proxied', async () => {
    const res = await request('POST', '/sb-ollama/api/pull', { headers: auth(), body: { name: 'llama3.2' } });
    assert.equal(res.status, 404);
  });
});

describe('regression: /sb-ollama model tag validation, timeouts, disconnects', () => {
  const jwt = require('jsonwebtoken');
  const auth = () => ({ Authorization: 'Bearer ' + jwt.sign({ sub: 'u-test', email: 't@example.com', role: 'student' },
    process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' }) });
  const msgs = [{ role: 'user', content: 'hi' }];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // NB: the proxy limiter allows 20 req/min per IP; keep the request count in this block small.

  test('malformed model names are rejected with 400', async () => {
    for (const model of ['llama3.2:../../x', 'Llama3.2', 'library/llama3.2', 'llama3.2: 70b', 'llama3.2\n']) {
      const res = await request('POST', '/sb-ollama/api/chat', { headers: auth(), body: { model, messages: msgs } });
      assert.equal(res.status, 400, JSON.stringify(model));
    }
  });

  test('untagged allowlist entry intentionally matches a well-formed tag (llama3.2:70b)', async () => {
    upstream.mode = 'ok';
    const res = await request('POST', '/sb-ollama/api/chat', { headers: auth(), body: { model: 'llama3.2:70b', messages: msgs } });
    assert.equal(res.status, 200);
  });

  test('a stream longer than the header timeout is not cut while chunks keep arriving', async () => {
    upstream.mode = 'steady';
    const res = await request('POST', '/sb-ollama/api/chat', { headers: auth(), body: { model: 'llama3.2', messages: msgs } });
    assert.equal(res.status, 200);
    assert.equal(res.body.trim().split('\n').length, 8);
  });

  test('client disconnect aborts the upstream request', async () => {
    upstream.mode = 'hang';
    upstream.aborted = 0;
    const bodyStr = JSON.stringify({ model: 'llama3.2', messages: msgs });
    await new Promise((resolve, reject) => {
      const r = http.request({ method: 'POST', hostname: '127.0.0.1', port, path: '/sb-ollama/api/chat',
        headers: { ...auth(), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } }, res => {
        res.once('data', () => { r.destroy(); resolve(); });
      });
      r.on('error', () => {});
      r.end(bodyStr);
      setTimeout(() => reject(new Error('no first chunk')), 3000).unref();
    });
    for (let i = 0; i < 20 && upstream.aborted === 0; i++) await sleep(50);
    assert.equal(upstream.aborted, 1, 'upstream was not aborted after client disconnect');
  });

  test('a response-header stall returns 502 with a generic hint (no internal URL)', async () => {
    upstream.mode = 'noheaders';
    const res = await request('POST', '/sb-ollama/api/chat', { headers: auth(), body: { model: 'llama3.2', messages: msgs } });
    assert.equal(res.status, 502);
    assert.ok(!res.body.includes('127.0.0.1') && !res.body.includes(String(upstream.server.address().port)), res.body);
  });
});

describe('regression: CSP no longer lists the retired :3002 lab-orchestrator origin', () => {
  test('connect-src is self-only and the SPA essentials remain', async () => {
    const res = await request('GET', '/api/courses');
    const csp = res.headers['content-security-policy'];
    assert.ok(csp, 'CSP header present');
    assert.ok(!csp.includes(':3002'), csp);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self' 'unsafe-inline'/);
    assert.match(csp, /connect-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
  });
});

// The dead /notebooks static mount (serving content/notebooks) was removed.
describe('regression: /notebooks static route is gone', () => {
  test('GET /notebooks/ does not serve a directory or file', async () => {
    const res = await request('GET', '/notebooks/anything.ipynb');
    assert.notEqual(res.status, 200);
  });
});
