'use strict';
/**
 * template-v13: the server compresses responses and sets a cache policy for the study app's static files.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SERVER = path.join(__dirname, '..', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb_v13static_'));
let child; let port;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
/** Raw GET (fetch would decompress and hide Content-Encoding). */
const get = (p, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
    const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});

before(async () => {
  port = await freePort();
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, NODE_ENV: 'test', DB_PATH: path.join(TMP, 'sb.db'), PORT: String(port),
      JWT_SECRET: 'v13-static-test-jwt-secret-0123456789', WEBHOOK_SECRET: 'v13-static-webhook-0123456789',
      TRUST_PROXY: '', DATABASE_URL: '' },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  await new Promise((resolve, reject) => {
    const t = setInterval(() => { if (/running on/.test(out)) { clearInterval(t); resolve(); } }, 25);
    child.once('exit', () => { clearInterval(t); reject(new Error(`server exited early:\n${out}`)); });
  });
});

after(() => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may hold the DB open */ }
});

test('the study app page is gzip-compressed and revalidated on every visit', async () => {
  const r = await get('/', { 'Accept-Encoding': 'gzip' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], 'gzip');
  assert.equal(r.headers['cache-control'], 'no-cache');
  const plain = await get('/');
  assert.ok(!plain.headers['content-encoding'], 'no encoding when the client does not ask for one');
  assert.ok(r.body.length < plain.body.length / 2, 'gzip should at least halve the page');
});

test('hashed scripts are cached for a year, unversioned files for an hour', async () => {
  const v = await get('/quiz_data.js?v=0123456789');
  assert.equal(v.status, 200);
  assert.equal(v.headers['cache-control'], 'public, max-age=31536000, immutable');
  const u = await get('/quiz_data.js');
  assert.equal(u.headers['cache-control'], 'public, max-age=3600');
});

test('API JSON is compressed only above the threshold and streamed AI routes are never compressed', async () => {
  const h = await get('/health', { 'Accept-Encoding': 'gzip' });
  assert.equal(h.status, 200);
  assert.ok(!h.headers['content-encoding'], 'small responses are sent as they are');
  const ai = await get('/api/ai/health', { 'Accept-Encoding': 'gzip' });
  assert.ok(!ai.headers['content-encoding'], 'AI routes must not be compressed');
});
