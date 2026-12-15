'use strict';
// Shared helpers for scripts/sync-template.js and tests/template-drift.test.js.
// The ENGINE is every file a course shares with CourseTemplate. A course never edits engine files directly:
// change them in CourseTemplate, bump its version, then sync. Generated regions inside engine files
// (@@BEGIN/@@END blocks, data-course spans, the LABS data in labs.js, the seeds content block) are course data
// and are ignored when comparing.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Paths are relative to the repo root, always with forward slashes. A trailing slash means "every file below".
const ENGINE = [
  'server.js',
  'routes/',
  'middleware/',
  'question-importer/server.js',
  'question-importer/parsers/',
  'question-importer/tests/',
  'question-importer/Dockerfile',
  'question-importer/package.json',
  'question-importer/package-lock.json',
  'db/schema.sqlite.sql',
  'db/schema.pg.sql',
  'db/schema.qbank.sqlite.sql',
  'db/schema.qbank.pg.sql',
  'db/seeds.sql',
  'scripts/build-content.js',
  'scripts/build-dist.js',
  'scripts/check-question-sync.js',
  'scripts/run-tests.js',
  'scripts/perf-smoke.js',
  'scripts/verify-bank.js',
  'scripts/compare-blind.js',
  'scripts/make-audit-inputs.js',
  'scripts/make-blind-inputs.js',
  'scripts/make-final-sample.js',
  'scripts/sync-template.js',
  'scripts/template-lib.js',
  'tests/*.test.js',
  'content/study-spa/index.html',
  'content/study-spa/labs.js',
  'content/study-spa/db-client.js',
  'content/study-spa/sb-ollama-config.SAMPLE.js',
  'content/study-spa/assets/',
  'index.html',
  '404.html',
  'Dockerfile.lms',
  'docker-compose.yml',
  '.dockerignore',
  '.gitignore',
  '.gitattributes',
  '.env.example',
  '.github/workflows/',
  'docs/OLLAMA_HTTPS.md',
  'docs/PERFORMANCE_TESTING.md',
  'docs/FOUNDRY_AI_CHATBOT_PLAN.md',
  'docs/SEARCH_PLAN.md',
  'docs/TEMPLATE.md',
  'docs/GITHUB_SIGN_IN.md',
];
// package-lock.json is not synced: each course runs `npm install` after a sync, which rewrites it from the merged package.json.
// package.json is merged, not copied: these keys come from the template, the rest (name, description, version) stay the course's.
// Files a sync removes from a course (template-v12). Dependabot runs in the template only: the template takes the
// updates, then every course gets them with a sync. Dependabot PRs on course repos edit engine files and break drift.
const RETIRED = ['.github/dependabot.yml'];
const PACKAGE_KEYS = ['main', 'scripts', 'engines', 'dependencies', 'optionalDependencies', 'devDependencies', 'overrides'];

const SKIP_DIRS = new Set(['node_modules', '.git']);

function walk(root, rel, out) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(root, r, out); else out.push(r);
  }
  return out;
}

/** Engine files that exist under `root`, as sorted relative paths. */
function engineFiles(root) {
  const out = new Set();
  for (const p of ENGINE) {
    if (p.endsWith('/')) walk(root, p.slice(0, -1), []).forEach((f) => out.add(f));
    else if (p.includes('*')) {
      const dir = path.posix.dirname(p);
      const re = new RegExp('^' + path.posix.basename(p).replace(/\./g, '\\.').replace(/\*/g, '[^/]*') + '$');
      const abs = path.join(root, dir);
      if (fs.existsSync(abs)) fs.readdirSync(abs, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).forEach((e) => out.add(`${dir}/${e.name}`));
    } else if (fs.existsSync(path.join(root, p))) out.add(p);
  }
  return [...out].sort();
}

/** File text with course data removed, so two courses on the same template version compare equal. */
function normalize(rel, buf) {
  if (/\.(png|jpe?g|gif|ico|woff2?|ttf|pdf)$/i.test(rel)) return buf;
  let t = buf.toString('utf8').replace(/\r\n/g, '\n');
  t = t.replace(/(<!--@@BEGIN (\w+)@@-->)[\s\S]*?(<!--@@END \2@@-->)/g, '$1$3');
  t = t.replace(/(\/\*@@BEGIN (\w+)@@\*\/)[\s\S]*?(\/\*@@END \2@@\*\/)/g, '$1$3');
  t = t.replace(/(<span data-course="\w+">)[^<]*(<\/span>)/g, '$1$2');
  t = t.replace(/(id="stat-cards">)[^<]*/, '$1');
  t = t.replace(/(-- @@BEGIN content@@)[\s\S]*?(-- @@END content@@)/, '$1$2');
  if (rel === 'content/study-spa/labs.js') { const k = t.indexOf('var LABS = {'); if (k >= 0) t = t.slice(0, k); }
  if (rel === 'index.html') t = t.replace(/<title>[^<]*<\/title>/, '<title></title>').replace(/(<h1>Opening )[^<]*(<\/h1>)/, '$1$2');
  return Buffer.from(t, 'utf8');
}

function hashFile(root, rel) {
  return crypto.createHash('sha256').update(normalize(rel, fs.readFileSync(path.join(root, rel)))).digest('hex').slice(0, 16);
}

function readManifest(root) {
  const f = path.join(root, 'template.manifest.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

module.exports = { ENGINE, RETIRED, PACKAGE_KEYS, engineFiles, normalize, hashFile, readManifest };
