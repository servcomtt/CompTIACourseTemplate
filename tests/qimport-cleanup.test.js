'use strict';

/**
 * tests/qimport-cleanup.test.js — the LMS deletes its copy of an uploaded
 * question-import file once it has been handed to the importer, or at once
 * when no importer is configured (2026-12-09). They used to stay on disk.
 *
 * Run with: node --test tests/qimport-cleanup.test.js
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jwt = require('jsonwebtoken');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb_qclean_'));
process.env.DB_PATH = path.join(TMP, 'q.db');
process.env.QIMPORT_DIR = path.join(TMP, 'uploads');
process.env.JWT_SECRET = 'qimport-cleanup-test-secret-0123456789';
process.env.WEBHOOK_SECRET = 'qimport-cleanup-webhook-0123456789';
process.env.LMS_API_KEY = 'qimport-cleanup-service-key-0123456789';
process.env.PORT = '0';
delete process.env.TRUST_PROXY;

let server; let base; let importer; let importerHits = 0;
const admin = jwt.sign({ sub: 'admin-q', email: 'a@example.com', role: 'admin' }, process.env.JWT_SECRET,
  { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });

function upload() {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'q.pdf');
  form.append('course_id', 'c-q');
  return fetch(`${base}/api/admin/question-imports`, {
    method: 'POST', body: form, headers: { Authorization: `Bearer ${admin}`, 'X-Requested-With': 'test' },
  });
}
const files = () => (fs.existsSync(process.env.QIMPORT_DIR) ? fs.readdirSync(process.env.QIMPORT_DIR) : []);
async function waitEmpty() {
  for (let i = 0; i < 250 && files().length; i++) await new Promise(r => setTimeout(r, 20));
  return files();
}

before(async () => {
  importer = http.createServer((req, res) => { importerHits++; req.resume(); req.on('end', () => res.end('{"status":"accepted"}')); });
  await new Promise(r => importer.listen(0, '127.0.0.1', r));
  process.env.IMPORTER_URL = `http://127.0.0.1:${importer.address().port}`;
  const app = require('../server.js');
  const db = new (require('better-sqlite3'))(process.env.DB_PATH);
  db.exec(`INSERT INTO courses (id, slug, exam_code, title) VALUES ('c-q','q-course','Q-1','Q course');
    INSERT INTO users (id, email, display_name, password_hash, role) VALUES ('admin-q','a@example.com','A','x','admin')`);
  db.close();
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections(); await new Promise(r => server.close(r));
  importer.closeAllConnections(); await new Promise(r => importer.close(r));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows keeps the server's open DB locked until the process exits; leave the temp file */ }
});

describe('question-import upload copies', () => {
  test('are deleted after being forwarded to the importer', async () => {
    const res = await upload();
    assert.equal(res.status, 201, await res.text());
    assert.deepEqual(await waitEmpty(), []);
    assert.equal(importerHits, 1);
  });

  test('are deleted when the request fails after the upload', async () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'q.pdf');
    const res = await fetch(`${base}/api/admin/question-imports`, {
      method: 'POST', body: form, headers: { Authorization: `Bearer ${admin}`, 'X-Requested-With': 'test' },
    });
    assert.equal(res.status, 400); // no course_id
    assert.deepEqual(await waitEmpty(), []);
  });

  test('are deleted at once when no importer is configured', async () => {
    const saved = process.env.IMPORTER_URL;
    delete process.env.IMPORTER_URL;
    try {
      const res = await upload();
      assert.equal(res.status, 201, await res.text());
      assert.deepEqual(await waitEmpty(), []);
    } finally {
      process.env.IMPORTER_URL = saved;
    }
  });
});
