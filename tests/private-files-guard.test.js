'use strict';
// Guards: private content must never reach Docker images, the Pages deploy or git.
// The full question bank (content/study-spa/quiz_data_full.js) is intentionally public.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const lines = (f) => read(f).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

const REQUIRED_DOCKERIGNORE = [
  'content/private',
  'materials',
  'db/*.db*',
  '.env*',
  '.git',
  'presentations',
  'node_modules',
  'content/study-spa/sb-ollama-config.js',
  '**/sb-ollama-config.js',
];

test('.dockerignore exists and has all required entries', () => {
  assert.ok(fs.existsSync(path.join(root, '.dockerignore')), '.dockerignore missing');
  const entries = lines('.dockerignore');
  for (const req of REQUIRED_DOCKERIGNORE) {
    assert.ok(entries.includes(req), `.dockerignore missing entry: ${req}`);
  }
});

test('.dockerignore does not exclude the public full bank', () => {
  assert.ok(!lines('.dockerignore').some((e) => /quiz_data_full/.test(e)));
});

test('Dockerfile.lms does not COPY/ADD private paths', () => {
  const bad = /(content\/private|quiz_data_private|materials|presentations|\.env|\.git\b|db\/[^\s]*\.db)/;
  const offenders = read('Dockerfile.lms')
    .split(/\r?\n/)
    .filter((l) => /^\s*(COPY|ADD)\b/i.test(l) && bad.test(l));
  assert.deepEqual(offenders, []);
});

test('git does not track private files', (t) => {
  let out;
  try {
    out = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return t.skip('git unavailable');
  }
  const tracked = out.split(/\r?\n/).filter((f) =>
    /^content\/private\//.test(f) ||
    /(^|\/)quiz_data_private\.js$/.test(f) ||
    /(^|\/)qa\.txt$/i.test(f) ||
    (/^materials\//.test(f) && /\.pdf$/i.test(f)));
  assert.deepEqual(tracked, []);
});

test('pages.yml copies an explicit file list, includes the full bank, and has a leak guard', () => {
  const y = read('.github/workflows/pages.yml');
  const cps = y.split(/\r?\n/).filter((l) => /^\s*cp\s/.test(l));
  assert.ok(cps.length > 0, 'no cp commands found');
  for (const l of cps) {
    assert.ok(!/\bcp\s+(-\w+\s+)*\*/.test(l), `wildcard cp: ${l}`);
    assert.ok(!/\bcp\s+(-\w+\s+)*\.\s/.test(l), `cp of whole directory: ${l}`);
  }
  assert.ok(/\bquiz_data_full\.js\b/.test(cps.join('\n')), 'quiz_data_full.js not copied');
  assert.ok(/Leak guard/i.test(y), 'leak guard step missing');
  assert.ok(/content\/private/.test(y) && /quiz_data_private/.test(y), 'leak guard must check private references');
});

test('no workflow or config file references Vercel', () => {
  const files = ['.dockerignore', 'docker-compose.yml', 'Dockerfile.lms', '.env.example', 'package.json'];
  const wf = path.join(root, '.github', 'workflows');
  for (const f of fs.readdirSync(wf)) files.push(path.posix.join('.github/workflows', f));
  for (const f of files) {
    if (!fs.existsSync(path.join(root, f))) continue;
    assert.ok(!/vercel/i.test(read(f)), `${f} references vercel`);
  }
  assert.ok(!fs.existsSync(path.join(root, 'vercel.json')), 'vercel.json still present');
  assert.ok(!fs.existsSync(path.join(root, '.vercelignore')), '.vercelignore still present');
});
