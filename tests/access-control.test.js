'use strict';

/**
 * tests/access-control.test.js
 * Pins fixes from the 2026-12-09 security review:
 *  - progress and chapter completion (which issues a public certificate) need an
 *    active enrollment; a self-registered account could self-certify before;
 *  - the first certificate of a course no longer gets the number "...-00NaN";
 *  - /sb-ollama (localhost dev proxy) is off in production unless SB_OLLAMA_PROXY=enabled.
 * Runs the server with NODE_ENV=production on a fresh database (no demo seeds).
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jwt = require('jsonwebtoken');

const TEST_DB = path.join(os.tmpdir(), `sb_access_${Date.now()}.db`);
process.env.NODE_ENV = 'production';
process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'access-control-test-jwt-secret-0123456789';
process.env.WEBHOOK_SECRET = 'access-control-test-webhook-secret-0123456789';
process.env.LMS_API_KEY = '';
process.env.PORT = '0';
delete process.env.SB_OLLAMA_PROXY;
delete process.env.TRUST_PROXY;

let server; let base;
const tokenFor = (sub, role = 'student') => jwt.sign({ sub, email: `${sub}@example.com`, role },
  process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });

async function call(method, p, token, body) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null; try { json = await r.json(); } catch { /* not json */ }
  return { status: r.status, json };
}

before(async () => {
  const app = require('../server.js');
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  db.exec(`
    INSERT INTO users (id, email, display_name, password_hash, role, is_active, settings_json)
      VALUES ('u-out','u-out@example.com','Outsider','x','student',1,'{}'),
             ('u-in','u-in@example.com','Enrolled','x','student',1,'{}');
    INSERT INTO courses (id, slug, exam_code, title) VALUES ('c-ac','ac-course','AC-1','Access Course');
    INSERT INTO modules (id, course_id, slug, title, sort_order) VALUES ('m-ac','c-ac','ch1','Ch1',1);
    INSERT INTO course_enrollments (id, user_id, course_id, is_active) VALUES ('e-ac','u-in','c-ac',1);
  `);
  db.close();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  if (server) server.close();
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
});

describe('enrollment gates progress and certificates', () => {
  test('a non-enrolled student cannot save progress or complete a chapter', async () => {
    const t = tokenFor('u-out');
    assert.equal((await call('PUT', '/api/progress/ac-course/ch1', t, { quiz_score: 100 })).status, 404);
    const r = await call('POST', '/api/progress/ac-course/ch1/complete', t, {});
    assert.equal(r.status, 404);
    assert.equal((await call('GET', '/api/certificates', t)).json.length, 0);
  });

  test('an enrolled student completes and gets a well-formed certificate number', async () => {
    // template-v12: completion needs a recorded passing quiz attempt for the chapter.
    const t = tokenFor('u-in');
    assert.equal((await call('POST', '/api/progress/ac-course/ch1/complete', t, {})).status, 409);
    assert.equal((await call('POST', '/api/quiz/attempts', t,
      { course_slug: 'ac-course', module_slug: 'ch1', question_count: 10, correct_count: 8 })).status, 201);
    const r = await call('POST', '/api/progress/ac-course/ch1/complete', t, {});
    assert.equal(r.status, 200);
    // Sequence number plus an unguessable 8-character suffix.
    assert.match(r.json.certificate.certificate_number, /-\d{5}-[A-HJ-NP-Z2-9]{8}$/);
  });
});

describe('/sb-ollama in production', () => {
  test('is not served unless SB_OLLAMA_PROXY=enabled', async () => {
    const r = await call('POST', '/sb-ollama/api/chat', tokenFor('u-in'),
      { model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 404);
  });
});
