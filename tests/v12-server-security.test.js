'use strict';

/**
 * tests/v12-server-security.test.js — template-v12 server review fixes.
 *
 *  1. Chapter completion and certificates are decided on the server: a recorded quiz
 *     attempt at or above courses.passing_score per module; progress fields are
 *     type-checked and clamped; overall_score comes from recorded attempts.
 *  3. PUT /api/labs/attempts/:id takes learner fields only; results come from the webhook.
 *  4. authRequired checks the user still exists, is active, has the same token_version,
 *     and uses the role stored in the DB.
 *  7. Input checks: list paging, lab events (cap, transaction, server time), JSON 404,
 *     CORS 403, multer 400, settings size cap.
 *  8. Certificate numbers have a random suffix; numbers without one still verify.
 *  9. /ready checks the database.
 * 10. The importer results callback takes bodies over 1 MB, but only once authenticated.
 * (2 is in github-auth.test.js, 5 in v12-server-lockout.test.js, 6 in v12-server-shutdown.test.js.)
 *
 * The global limiter allows 100 /api requests a minute per IP: this file uses about 70.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const jwt = require('jsonwebtoken');

const TEST_DB = path.join(os.tmpdir(), `sb_v10sec_${process.pid}_${Date.now()}.db`);
process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'ms-v10-security-test-jwt-secret-0123456789';
process.env.WEBHOOK_SECRET = 'ms-v10-security-test-webhook-0123456789';
process.env.LMS_API_KEY = 'ms-v10-security-test-lms-key-0123456789';
process.env.CORS_ORIGIN = 'http://allowed.test';
process.env.AUTH_USER_CACHE_MS = '0';   // see DB changes at once
process.env.PORT = '0';
delete process.env.NODE_ENV;
delete process.env.TRUST_PROXY;
delete process.env.IMPORTER_URL;
delete process.env.PUBLIC_BASE_URL;

let server; let base; let sqlite;

const tokenFor = (sub, role = 'student', extra = {}) => jwt.sign({ sub, email: `${sub}@example.com`, role, ...extra },
  process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'studybuddy-api', audience: 'studybuddy-app', expiresIn: '5m' });

async function call(method, p, { token, body, headers = {}, raw } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { ...(raw === undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers };
}

before(async () => {
  const app = require('../server.js');
  await app.locals.dbReady;
  sqlite = new (require('better-sqlite3'))(TEST_DB);
  sqlite.exec(`
    INSERT INTO users (id, email, display_name, password_hash, role) VALUES
      ('u-a', 'u-a@example.com', 'Learner A', NULL, 'student'),
      ('u-b', 'u-b@example.com', 'Learner B', NULL, 'student'),
      ('u-c', 'u-c@example.com', 'Learner C', NULL, 'student'),
      ('u-adm', 'adm@example.com', 'Admin', NULL, 'admin');
    INSERT INTO courses (id, slug, exam_code, title, passing_score) VALUES ('c1', 'v10-course', 'V10-1', 'V10 Course', 70);
    INSERT INTO modules (id, course_id, slug, title, sort_order) VALUES ('m1', 'c1', 'ch1', 'Ch1', 1), ('m2', 'c1', 'ch2', 'Ch2', 2);
    INSERT INTO course_enrollments (id, user_id, course_id, is_active) VALUES ('e1', 'u-a', 'c1', 1);
    INSERT INTO labs (id, module_id, activity_id, title, lab_type) VALUES ('l1', 'm1', 'v10-lab-1', 'Lab 1', 'fill-blank');
    INSERT INTO user_lab_entitlements (id, user_id, lab_id) VALUES ('ent1', 'u-a', 'l1');
    INSERT INTO question_import_jobs (id, instructor_user_id, course_id, source_filename, source_type, status)
      VALUES ('job-1', 'u-adm', 'c1', 'big.pdf', 'pdf', 'processing');
  `);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try { sqlite.close(); } catch { /* closed */ }
  if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
});

// ── 1 + 8: completion and certificates ───────────────────────────────────────
describe('v10 #1: completion and certificates are decided on the server', () => {
  const A = () => tokenFor('u-a');

  test('PUT /api/progress type-checks and clamps numeric fields', async () => {
    assert.equal((await call('PUT', '/api/progress/v10-course/ch1', { token: A(), body: { progress_pct: '100' } })).status, 400);
    assert.equal((await call('PUT', '/api/progress/v10-course/ch1', { token: A(), body: { quiz_index: { $gt: 1 } } })).status, 400);
    assert.equal((await call('PUT', '/api/progress/v10-course/ch1', { token: A(), body: { topics_seen: ['x'] } })).status, 400);
    const ok = await call('PUT', '/api/progress/v10-course/ch1', { token: A(),
      body: { progress_pct: 250, quiz_score: 9999, active_tab: -3, flashcard_index: 4.6, topics_seen: [0, 1] } });
    assert.equal(ok.status, 200);
    const row = sqlite.prepare("SELECT progress_pct, quiz_score, active_tab, flashcard_index, is_complete FROM module_progress WHERE user_id = 'u-a' AND module_id = 'm1'").get();
    assert.deepEqual({ ...row }, { progress_pct: 100, quiz_score: 100, active_tab: 0, flashcard_index: 5, is_complete: 0 });
  });

  test('a client-side quiz_score of 100 does not complete a chapter: a recorded passing attempt does', async () => {
    let r = await call('POST', '/api/progress/v10-course/ch1/complete', { token: A() });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'quiz_not_passed');
    assert.equal(r.json.passing_score, 70);

    // The server works the score out from the counts; a sent `score` is ignored.
    r = await call('POST', '/api/quiz/attempts', { token: A(),
      body: { course_slug: 'v10-course', module_slug: 'ch1', question_count: 10, correct_count: 5, score: 100 } });
    assert.equal(r.status, 201);
    assert.equal(r.json.score, 50);
    assert.equal((await call('POST', '/api/progress/v10-course/ch1/complete', { token: A() })).status, 409);

    assert.equal((await call('POST', '/api/quiz/attempts', { token: A(),
      body: { course_slug: 'v10-course', module_slug: 'ch1', question_count: 10, correct_count: 11 } })).json.score, 100,
    'correct_count is clamped to question_count');
    assert.equal((await call('POST', '/api/quiz/attempts', { token: A(),
      body: { course_slug: 'v10-course', module_slug: 'ch1', quiz_type: 'bogus', question_count: 1 } })).status, 400);

    r = await call('POST', '/api/progress/v10-course/ch1/complete', { token: A() });
    assert.equal(r.status, 200);
    assert.equal(r.json.certificate, null, 'ch2 is not passed yet');
  });

  test('the certificate is issued when every module is passed; overall_score = mean of best attempts', async () => {
    await call('POST', '/api/quiz/attempts', { token: A(),
      body: { course_slug: 'v10-course', module_slug: 'ch2', question_count: 10, correct_count: 7 } });
    const r = await call('POST', '/api/progress/v10-course/ch2/complete', { token: A() });
    assert.equal(r.status, 200);
    const cert = r.json.certificate;
    assert.ok(cert);
    assert.equal(cert.overall_score, 85);   // (100 + 70) / 2
    assert.match(cert.certificate_number, /^SB-V10COU-\d{4}-\d{5}-[A-HJ-NP-Z2-9]{8}$/);
    const pub = await call('GET', `/api/certificates/${encodeURIComponent(cert.certificate_number)}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.overall_score, 85);
  });

  test('v10 #8: numbers issued before the suffix still verify', async () => {
    sqlite.prepare(`INSERT INTO completion_certificates (id, user_id, course_id, certificate_number, overall_score, modules_completed, total_modules)
      VALUES ('legacy-cert', 'u-b', 'c1', 'SB-V10COU-2025-00001', 90, 2, 2)`).run();
    const r = await call('GET', '/api/certificates/SB-V10COU-2025-00001');
    assert.equal(r.status, 200);
    assert.equal(r.json.certificate_number, 'SB-V10COU-2025-00001');
  });
});

// ── 3: labs ──────────────────────────────────────────────────────────────────
describe('v10 #3: learners cannot grade their own lab attempts', () => {
  let attemptId;
  test('PUT keeps answer_json/time_spent_s and ignores status, score, passed, feedback_json', async () => {
    const start = await call('POST', '/api/labs/attempts', { token: tokenFor('u-a'), body: { activity_id: 'v10-lab-1' } });
    assert.equal(start.status, 201);
    attemptId = start.json.attempt_id;
    const r = await call('PUT', `/api/labs/attempts/${attemptId}`, { token: tokenFor('u-a'),
      body: { status: 'submitted', score: 100, passed: 1, feedback_json: { ok: true }, time_spent_s: 42, answer_json: { a: 1 } } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.ignored.sort(), ['feedback_json', 'passed', 'score', 'status']);
    const row = sqlite.prepare('SELECT status, score, passed, time_spent_s, answer_json, submitted_at FROM lab_attempts WHERE id = ?').get(attemptId);
    assert.equal(row.status, 'in_progress');
    assert.equal(row.score, null);
    assert.equal(row.passed, null);
    assert.equal(row.submitted_at, null);
    assert.equal(row.time_spent_s, 42);
    assert.deepEqual(JSON.parse(row.answer_json), { a: 1 });
    assert.equal((await call('PUT', `/api/labs/attempts/${attemptId}`, { token: tokenFor('u-a'), body: { time_spent_s: 'x' } })).status, 400);
  });

  test('the webhook grades it, after which the learner cannot change it', async () => {
    const w = await call('POST', '/api/labs/webhook/complete', {
      headers: { 'X-Webhook-Secret': process.env.WEBHOOK_SECRET },
      body: { attempt_id: attemptId, user_id: 'u-a', activity_id: 'v10-lab-1', score: 80, passed: 1 } });
    assert.equal(w.status, 200);
    assert.equal(sqlite.prepare('SELECT status FROM lab_attempts WHERE id = ?').get(attemptId).status, 'submitted');
    assert.equal((await call('PUT', `/api/labs/attempts/${attemptId}`, { token: tokenFor('u-a'), body: { time_spent_s: 1 } })).status, 409);
  });

  test('v10 #7: lab events are capped, validated, inserted together and stamped by the server', async () => {
    const url = `/api/labs/attempts/${attemptId}/events`;
    const many = Array.from({ length: 101 }, () => ({ event_type: 'tick' }));
    assert.equal((await call('POST', url, { token: tokenFor('u-a'), body: many })).status, 413);
    assert.equal((await call('POST', url, { token: tokenFor('u-a'), body: [{ event_type: 'ok' }, { payload: 1 }] })).status, 400);
    const before = sqlite.prepare('SELECT COUNT(*) AS n FROM lab_event_log WHERE attempt_id = ?').get(attemptId).n;
    assert.equal(before, 1, 'only the webhook event; the rejected batches inserted nothing');
    const r = await call('POST', url, { token: tokenFor('u-a'),
      body: [{ event_type: 'step', ts: '1999-01-01T00:00:00.000Z', payload: { s: 1 } }, { event_type: 'step', ts: '1999-01-01T00:00:00.000Z' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.inserted, 2);
    const rows = sqlite.prepare("SELECT created_at FROM lab_event_log WHERE attempt_id = ? AND event_type = 'step'").all(attemptId);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.ok(!row.created_at.startsWith('1999'), row.created_at);
  });
});

// ── 4: sessions ──────────────────────────────────────────────────────────────
describe('v10 #4: sessions follow the account in the database', () => {
  test('a token for a user that does not exist is refused', async () => {
    assert.equal((await call('GET', '/api/auth/me', { token: tokenFor('ghost') })).status, 401);
  });

  test('a disabled user is signed out at once; re-enabling does not revive old tokens', async () => {
    const t = tokenFor('u-b');
    assert.equal((await call('GET', '/api/auth/me', { token: t })).status, 200);
    sqlite.prepare("UPDATE users SET is_active = 0 WHERE id = 'u-b'").run();
    assert.equal((await call('GET', '/api/auth/me', { token: t })).status, 401);
    sqlite.prepare("UPDATE users SET is_active = 1 WHERE id = 'u-b'").run();
    assert.equal(sqlite.prepare("SELECT token_version FROM users WHERE id = 'u-b'").get().token_version, 2);
    assert.equal((await call('GET', '/api/auth/me', { token: t })).status, 401, 'token_version moved on');
    assert.equal((await call('GET', '/api/auth/me', { token: tokenFor('u-b', 'student', { tv: 2 }) })).status, 200);
  });

  test('the role comes from the database, and a role change ends old sessions', async () => {
    // A student holding a token that claims admin gets nothing extra.
    assert.equal((await call('GET', '/api/admin/users', { token: tokenFor('u-c', 'admin') })).status, 403);
    const adminTok = tokenFor('u-adm', 'admin');
    assert.equal((await call('GET', '/api/admin/users', { token: adminTok })).status, 200);
    sqlite.prepare("UPDATE users SET role = 'student' WHERE id = 'u-adm'").run();
    assert.equal((await call('GET', '/api/admin/users', { token: adminTok })).status, 401);
    sqlite.prepare("UPDATE users SET role = 'admin' WHERE id = 'u-adm'").run();
  });

  test('changing the password ends other sessions and returns a fresh token', async () => {
    const bcrypt = require('bcryptjs');
    const PW = 'Old!Passphrase#123';
    sqlite.prepare("UPDATE users SET password_hash = ? WHERE id = 'u-c'").run(bcrypt.hashSync(PW, 4));
    const tv = sqlite.prepare("SELECT token_version FROM users WHERE id = 'u-c'").get().token_version;
    const old = tokenFor('u-c', 'student', { tv });
    const r = await call('PATCH', '/api/auth/password', { token: old, body: { current_password: PW, new_password: 'New!Passphrase#456' } });
    assert.equal(r.status, 200);
    assert.ok(r.json.token);
    assert.equal((await call('GET', '/api/auth/me', { token: old })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: r.json.token })).status, 200);
  });
});

// ── 7: input checks ──────────────────────────────────────────────────────────
describe('v10 #7: input checks and error shapes', () => {
  // The role test above bumped u-adm's token_version: sign with the current one.
  const adm = () => tokenFor('u-adm', 'admin',
    { tv: sqlite.prepare("SELECT token_version FROM users WHERE id = 'u-adm'").get().token_version });

  test('limit/offset are clamped instead of failing', async () => {
    for (const q of ['limit=abc&offset=-4', 'limit=0', 'limit=100000&offset=1.5']) {
      assert.equal((await call('GET', `/api/labs/attempts?${q}`, { token: tokenFor('u-a') })).status, 200, q);
    }
    const r = await call('GET', '/api/admin/users?limit=abc&offset=xyz', { token: adm() });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
    assert.equal((await call('GET', '/api/admin/question-bank?limit=-1&offset=-1', { token: adm() })).status, 200);
  });

  test('unknown /api paths get a JSON 404', async () => {
    const r = await call('GET', '/api/does-not-exist');
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(r.json.error, 'Not found.');
  });

  test('a rejected CORS origin is a 403 JSON, not a 500', async () => {
    const r = await call('GET', '/api/auth/registration', { headers: { Origin: 'http://evil.test' } });
    assert.equal(r.status, 403);
    assert.ok(r.json && r.json.error);
    assert.equal((await call('GET', '/api/auth/registration', { headers: { Origin: 'http://allowed.test' } })).status, 200);
  });

  test('an unsupported upload type is a 400, not a 500', async () => {
    const form = new FormData();
    form.append('file', new Blob(['MZ']), 'evil.exe');
    form.append('course_id', 'c1');
    const r = await fetch(base + '/api/admin/question-imports', { method: 'POST',
      headers: { Authorization: `Bearer ${adm()}`, 'X-Requested-With': 'test' }, body: form });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'Unsupported file type.');
  });

  test('settings must be an object of at most 64 KB', async () => {
    const t = tokenFor('u-a');
    assert.equal((await call('PATCH', '/api/auth/settings', { token: t, body: { settings: [1, 2] } })).status, 400);
    assert.equal((await call('PATCH', '/api/auth/settings', { token: t, body: { settings: { blob: 'x'.repeat(70 * 1024) } } })).status, 413);
    assert.equal((await call('PATCH', '/api/auth/settings', { token: t, body: { settings: { theme: 'dark' } } })).status, 200);
  });
});

// ── 9 + 10 ───────────────────────────────────────────────────────────────────
describe('v10 #9/#10: readiness and the importer callback', () => {
  test('/ready answers after a database round trip; /health stays a liveness check', async () => {
    const r = await call('GET', '/ready');
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ready');
    assert.equal((await call('GET', '/health')).json.status, 'ok');
  });

  test('a results body over 1 MB is accepted only with the service key, and stored in one go', async () => {
    const items = Array.from({ length: 300 }, (_, i) => ({ question_text: `Q${i} ` + 'x'.repeat(5000), option_json: ['a', 'b'] }));
    const raw = JSON.stringify({ status: 'review', items });
    assert.ok(Buffer.byteLength(raw) > 1024 * 1024);
    const url = '/api/admin/question-imports/job-1/results';
    assert.equal((await call('POST', url, { raw, headers: { 'Content-Type': 'application/json' } })).status, 401);
    const bad = await call('POST', url, { headers: { Authorization: `Bearer ${process.env.LMS_API_KEY}` },
      body: { items: [{ question_text: 'ok' }, { question_text: 42 }] } });
    assert.equal(bad.status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM question_import_items WHERE import_job_id = 'job-1'").get().n, 0);
    const r = await call('POST', url, { raw, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LMS_API_KEY}` } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.items_stored, 300);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM question_import_items WHERE import_job_id = 'job-1'").get().n, 300);
    assert.equal(sqlite.prepare("SELECT status FROM question_import_jobs WHERE id = 'job-1'").get().status, 'review');
    // Every other route keeps the 1 MB limit.
    assert.equal((await call('PATCH', '/api/auth/settings', { token: tokenFor('u-a'), raw, headers: { 'Content-Type': 'application/json' } })).status, 413);
  });
});
