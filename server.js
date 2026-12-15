/**
 * Study Buddy — API Server
 * Node.js + Express
 *
 * Database: SQLite via better-sqlite3 (default, zero-config).
 *           Set DATABASE_URL=postgres://... to switch to PostgreSQL (pg).
 *
 * Auth:     JWT (HS256). Tokens issued on login, verified on every
 *           protected route. Pass in Authorization: Bearer <token>.
 *
 * Usage:
 *   npm install
 *   node server.js           # starts on PORT (default 3001)
 *
 * Environment variables (all optional):
 *   PORT           HTTP port (default 3001)
 *   DATABASE_URL   postgres://user:pass@host/db  (omit = SQLite)
 *   DB_PATH        Path to SQLite file (default ./db/studybuddy.db)
 *   JWT_SECRET     Signing secret (default: insecure dev value — CHANGE IN PROD)
 *   CORS_ORIGIN    Allowed origin (default http://localhost:3000)
 *   CERT_PREFIX    Certificate number prefix (default SB)
 */

'use strict';

const express    = require('express');
const compression = require('compression');
const cors       = require('cors');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const path       = require('path');
const fs         = require('fs');
const multer     = require('multer');
const { Readable } = require('stream');
const crypto     = require('crypto');

// ── OWASP Security Middleware ────────────────────────────────────────────────
const {
  RateLimiter, securityHeaders, inputSanitizer, bodySizeLimit,
  validatePassword, validateEmail, securityLog, AccountLockout,
  csrfHeaderCheck, requestContext, createCorsOriginHandler,
  isProduction,
  warnOnInsecureConfig,
  secretsEqual,
  isWeakSecret,
} = require('./middleware/security');

// ── Database abstraction ──────────────────────────────────────────────────────

let sqliteSyncAll = () => [];
let db;
const IS_PG = !!process.env.DATABASE_URL;

// PostgreSQL uses $1,$2,... placeholders; SQLite uses ?.
// normalizeSql() converts ? → $N when targeting PostgreSQL.
function normalizeSql(sql) {
  if (!IS_PG) return sql;
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// token_version (template-v12): every JWT carries the user's token_version as `tv`.
// authRequired rejects a token whose tv no longer matches, so bumping it ends every
// session of that user. A trigger bumps it whenever role, is_active or password_hash
// changes (API, admin tooling or a manual SQL fix alike).
const SQLITE_TOKEN_VERSION_TRIGGER = `
CREATE TRIGGER IF NOT EXISTS trg_users_token_version
AFTER UPDATE OF role, is_active, password_hash ON users
WHEN OLD.role IS NOT NEW.role OR OLD.is_active IS NOT NEW.is_active OR OLD.password_hash IS NOT NEW.password_hash
BEGIN
  UPDATE users SET token_version = token_version + 1 WHERE id = NEW.id;
END;`;
const PG_TOKEN_VERSION_MIGRATION = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
CREATE OR REPLACE FUNCTION bump_token_version()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.is_active IS DISTINCT FROM OLD.is_active
     OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    NEW.token_version := COALESCE(OLD.token_version, 0) + 1;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_users_token_version ON users;
CREATE TRIGGER trg_users_token_version
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION bump_token_version();`;

// db.batch([[sql, params], ...]) runs the statements in ONE transaction (all or nothing).
// SQLite: better-sqlite3's synchronous transaction, so no other request's statements can
// interleave. Postgres: one pooled client with BEGIN/COMMIT.
// db.ready resolves once startup migrations have finished (await it before listen()).
// db.close() ends the pool / closes the SQLite file (graceful shutdown).
let dbReady = Promise.resolve();

if (IS_PG) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  // An idle client that loses its connection emits 'error' on the pool. Without a
  // listener that is an unhandled 'error' event and the whole process exits.
  pool.on('error', (err) => console.error('[DB] idle Postgres client error:', err.message));
  // Thin wrapper: run(sql, params) for mutations, all(sql, params) for queries
  db = {
    run: (sql, params = []) => pool.query(normalizeSql(sql), params),
    all: async (sql, params = []) => { const r = await pool.query(normalizeSql(sql), params); return r.rows; },
    get: async (sql, params = []) => { const r = await pool.query(normalizeSql(sql), params); return r.rows[0]; },
    exec: (sql) => pool.query(sql),
    batch: async (statements) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [sql, params = []] of statements) await client.query(normalizeSql(sql), params);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  // Startup migrations for databases created from an older schema.pg.sql. server.js
  // awaits these before listening. github_id (template-v9) is best effort as before;
  // token_version (v12) is required: without it every authenticated request fails.
  dbReady = (async () => {
    try {
      await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS github_id TEXT; '
        + 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users (github_id)');
    } catch (err) { console.warn('[WARN] users.github_id migration skipped:', err.message); }
    await pool.query(PG_TOKEN_VERSION_MIGRATION);
  })();
} else {
  const Database = require('better-sqlite3');
  const dbPath   = process.env.DB_PATH || path.join(__dirname, 'db', 'studybuddy.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite   = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  // Wrap synchronous better-sqlite3 in async-compatible API
  db = {
    run: (sql, params = []) => Promise.resolve(sqlite.prepare(sql).run(...params)),
    all: (sql, params = []) => Promise.resolve(sqlite.prepare(sql).all(...params)),
    get: (sql, params = []) => Promise.resolve(sqlite.prepare(sql).get(...params)),
    exec: (sql) => { sqlite.exec(sql); return Promise.resolve(); },
    batch: (statements) => {
      try {
        sqlite.transaction(() => {
          for (const [sql, params = []] of statements) sqlite.prepare(sql).run(...params);
        })();
        return Promise.resolve();
      } catch (err) { return Promise.reject(err); }
    },
    close: () => { if (sqlite.open) sqlite.close(); return Promise.resolve(); },
  };
  sqliteSyncAll = (sql, params = []) => sqlite.prepare(sql).all(...params);

  // Bootstrap schema if db is empty
  const schemaPath = path.join(__dirname, 'db', 'schema.sqlite.sql');
  if (fs.existsSync(schemaPath)) {
    const schemaSQL = fs.readFileSync(schemaPath, 'utf8');
    sqlite.exec(schemaSQL);
  }
  // Bootstrap question bank schema
  const qbankSchemaPath = path.join(__dirname, 'db', 'schema.qbank.sqlite.sql');
  if (fs.existsSync(qbankSchemaPath)) {
    const qbankSQL = fs.readFileSync(qbankSchemaPath, 'utf8');
    sqlite.exec(qbankSQL);
  }
  // Startup migrations. Older databases were created before these columns existed;
  // CREATE TABLE IF NOT EXISTS does not add them.
  //   template-v9: users.github_id for "Continue with GitHub".
  //   template-v12: users.token_version (session revocation) and its trigger.
  try {
    const cols = sqlite.prepare('PRAGMA table_info(users)').all().map(c => c.name);
    if (!cols.includes('github_id')) sqlite.exec('ALTER TABLE users ADD COLUMN github_id TEXT');
    sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users (github_id)');
    if (!cols.includes('token_version')) sqlite.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
    sqlite.exec(SQLITE_TOKEN_VERSION_TRIGGER);
  } catch (err) { if (!/no such table/.test(err.message)) throw err; }
}

// ── Config ────────────────────────────────────────────────────────────────────

const PORT           = parseInt(process.env.PORT || '3001', 10);
const JWT_SECRET     = process.env.JWT_SECRET     || 'dev-secret-CHANGE-IN-PRODUCTION';
const CORS_ORIGIN    = process.env.CORS_ORIGIN    || 'http://localhost:3000';
const CERT_PREFIX    = process.env.CERT_PREFIX    || 'SB';
const WEBHOOK_SECRET  = process.env.WEBHOOK_SECRET  || 'dev-webhook-secret-CHANGE-ME';
const IMPORTER_URL    = (process.env.IMPORTER_URL   || 'http://localhost:3003').replace(/\/$/, '');
const LMS_API_KEY     = process.env.LMS_API_KEY     || '';
const QIMPORT_DIR     = process.env.QIMPORT_DIR     || path.join(__dirname, 'uploads', 'question-imports');
const CONTENT_DIR = path.join(__dirname, 'content');
const STUDY_SPA_DIR = path.join(CONTENT_DIR, 'study-spa');
/** Ollama HTTP API (server-side only). Browser uses same-origin /sb-ollama/* when study-spa is served from this LMS. */
const OLLAMA_INTERNAL_BASE = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');

/** Node fetch errors are often TypeError("fetch failed") with the real reason on err.cause (e.g. ECONNREFUSED). */
function ollamaProxyFailure(err) {
  const cause = err && err.cause;
  const code = cause && cause.code;
  const detail = [err && err.message, cause && cause.message].filter(Boolean).join(' — ');
  // Generic on purpose: never leak the internal Ollama URL or error codes to clients (details go to securityLog).
  const hint = 'The AI service is unavailable. Check that Ollama is running and OLLAMA_BASE_URL is correct on the server.';
  return { detail: detail || String(err), code: code || null, hint };
}

// Multer storage for question-import file uploads
const _qimportStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(QIMPORT_DIR, { recursive: true });
    cb(null, QIMPORT_DIR);
  },
  filename: (_req, file, cb) => {
    const ext  = path.extname(file.originalname).toLowerCase();
    cb(null, uuidv4() + ext);
  },
});
const _qimportUpload = multer({
  storage: _qimportStorage,
  limits : { fileSize: 50 * 1024 * 1024 },  // 50 MB
  fileFilter: (_req, file, cb) => {
    const ok = /\.(pdf|docx|doc|png|jpg|jpeg|tiff|bmp)$/i.test(file.originalname);
    if (ok) return cb(null, true);
    const err = new Error('Unsupported file type.');
    err.status = 400;
    cb(err, false);
  },
});

warnOnInsecureConfig('lms', [
  { name: 'JWT_SECRET', value: JWT_SECRET, disallowedValues: ['dev-secret-CHANGE-IN-PRODUCTION'] },
  { name: 'WEBHOOK_SECRET', value: WEBHOOK_SECRET, disallowedValues: ['dev-webhook-secret-CHANGE-ME'] },
  { name: 'LMS_API_KEY', value: LMS_API_KEY, disallowedValues: ['dev-lms-api-key-CHANGE-ME'] },
]);

if (JWT_SECRET === 'dev-secret-CHANGE-IN-PRODUCTION') {
  if (isProduction()) { console.error('[FATAL] JWT_SECRET must be set in production.'); process.exit(1); }
  console.warn('[WARN] Using default JWT_SECRET. Set JWT_SECRET env var before production use.');
}
if (WEBHOOK_SECRET === 'dev-webhook-secret-CHANGE-ME') {
  if (isProduction()) { console.error('[FATAL] WEBHOOK_SECRET must be set in production.'); process.exit(1); }
  console.warn('[WARN] Using default WEBHOOK_SECRET. Set WEBHOOK_SECRET env var before production use.');
}
// Production also refuses the .env.example placeholders and short values: those
// strings are published in the repository, so a JWT signed with one is forgeable.
// LMS_API_KEY may stay empty (importer integration off) but not weak.
if (isProduction()) {
  const weak = [
    ['JWT_SECRET', JWT_SECRET],
    ['WEBHOOK_SECRET', WEBHOOK_SECRET],
    ...(LMS_API_KEY ? [['LMS_API_KEY', LMS_API_KEY]] : []),
  ].filter(([, v]) => isWeakSecret(v)).map(([n]) => n);
  if (weak.length) {
    console.error(`[FATAL] ${weak.join(', ')} is a placeholder or shorter than 16 characters. Set a long random value (e.g. openssl rand -hex 32).`);
    process.exit(1);
  }
}

// ── Sign-up policy ───────────────────────────────────────────────────────────
// REGISTRATION_MODE: open (default, preview) | invite (needs a code from
// INVITE_CODES) | closed (only admins create accounts, POST /api/admin/users).
// An unknown value fails closed. Invite mode with no codes also acts as closed.
const REGISTRATION_MODES = ['open', 'invite', 'closed'];
const REGISTRATION_MODE_RAW = String(process.env.REGISTRATION_MODE || 'open').trim().toLowerCase();
const REGISTRATION_MODE = REGISTRATION_MODES.includes(REGISTRATION_MODE_RAW) ? REGISTRATION_MODE_RAW : 'closed';
if (REGISTRATION_MODE !== REGISTRATION_MODE_RAW) {
  console.warn(`[WARN] REGISTRATION_MODE "${REGISTRATION_MODE_RAW}" is not one of ${REGISTRATION_MODES.join(', ')}; sign-up is closed.`);
}
const INVITE_CODES = String(process.env.INVITE_CODES || '')
  .split(',').map(c => c.trim()).filter(Boolean);
if (REGISTRATION_MODE === 'invite' && !INVITE_CODES.length) {
  console.warn('[WARN] REGISTRATION_MODE=invite but INVITE_CODES is empty; nobody can sign up.');
}
function effectiveRegistrationMode() {
  return REGISTRATION_MODE === 'invite' && !INVITE_CODES.length ? 'closed' : REGISTRATION_MODE;
}
/** Index of the matching invite code, or -1. Compares every code in constant time. */
function inviteCodeIndex(code) {
  let found = -1;
  INVITE_CODES.forEach((c, i) => { if (secretsEqual(code, c) && found < 0) found = i; });
  return found;
}

// ── Refuse demo seed accounts in production ──────────────────────────────────
// db/seeds.sql ships two accounts whose bcrypt hash is the well-known hash of
// the password "password" (NOT "changeme123", which older comments claimed).
// We reject rows matching the exact hash, or verifying against either password.
// A row with a NULL / non-string password_hash is an SSO-only account: it cannot
// be logged into with a password, so it is NOT flagged (and must not crash).
const DEMO_SEED_EMAILS = ['admin@studybuddy.local', 'student@studybuddy.local'];
const DEMO_SEED_HASH = '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi';
const DEMO_SEED_PASSWORDS = ['changeme123', 'password'];
function demoAccountsFound(rows) {
  return rows.filter(r => typeof r.password_hash === 'string'
    && (r.password_hash === DEMO_SEED_HASH
      || DEMO_SEED_PASSWORDS.some(pw => bcrypt.compareSync(pw, r.password_hash)))).map(r => r.email);
}
function failOnDemoAccounts(found) {
  if (!found.length) return;
  console.error(`[FATAL] Demo seed accounts with the default password exist in production: ${found.join(', ')}. Delete them or change their passwords.`);
  process.exit(1);
}
if (isProduction()) {
  const q = `SELECT email, password_hash FROM users WHERE email IN (${DEMO_SEED_EMAILS.map(() => '?').join(',')}) OR password_hash = ?`;
  const params = [...DEMO_SEED_EMAILS, DEMO_SEED_HASH];
  if (IS_PG) {
    // Part of dbReady, so the server does not take traffic before the check has run.
    dbReady = dbReady.then(() => db.all(q, params)
      .then(rows => failOnDemoAccounts(demoAccountsFound(rows)))
      .catch(err => console.warn('[WARN] Demo-account check skipped:', err.message)));
  } else {
    let rows = [];
    try { rows = sqliteSyncAll(q, params); } catch (err) { if (!/no such table/.test(err.message)) throw err; }
    failOnDemoAccounts(demoAccountsFound(rows));
  }
}

// ── Express app ───────────────────────────────────────────────────────────────

const app = express();

// ── OWASP A05: Security Misconfiguration — disable fingerprinting ────────────
app.disable('x-powered-by');

// template-v13: gzip/deflate responses (the study app's HTML and data scripts shrink to about a quarter).
// Streamed AI replies (/api/ai, /sb-ollama) are left uncompressed so each token reaches the browser at once.
app.use(compression({
  threshold: 1024,
  filter: (req, res) => !/^\/(api\/ai|sb-ollama)(\/|$)/.test(req.path) && compression.filter(req, res),
}));
// Only trust X-Forwarded-For when a reverse proxy is actually in front of this
// process. Trusting it unconditionally let any direct client set the header and
// hand itself a fresh rate-limit and lockout bucket on every request.
// Set TRUST_PROXY to the hop count (or "true") when deploying behind a proxy.
const TRUST_PROXY = process.env.TRUST_PROXY || '';
if (TRUST_PROXY) {
  app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? parseInt(TRUST_PROXY, 10) : TRUST_PROXY);
} else {
  app.set('trust proxy', false);
}

// Request correlation (supports inbound X-Request-ID from gateways / Next.js)
app.use(requestContext());

// ── OWASP A05/A02: Security Headers ─────────────────────────────────────────
app.use(securityHeaders());

// ── OWASP A04: Rate Limiting — general API ──────────────────────────────────
const globalLimiter = new RateLimiter({ windowMs: 60000, maxRequests: 100, message: 'Too many requests. Please slow down.' });
app.use('/api/', globalLimiter.middleware());

// ── OWASP A07: Strict rate limit on auth endpoints ──────────────────────────
const authLimiter = new RateLimiter({ windowMs: 900000, maxRequests: 15, message: 'Too many auth attempts. Try again in 15 minutes.' });
app.use('/api/auth/login', authLimiter.middleware());
app.use('/api/auth/register', authLimiter.middleware());

// ── OWASP A07: Account lockout tracker ──────────────────────────────────────
const accountLockout = new AccountLockout({ maxAttempts: 5, lockoutMinutes: 15 });

// ── OWASP A01: CORS — strict origin ────────────────────────────────────────
// CORS_ORIGIN may be a comma-separated list; a rejected origin is logged
// rather than failing silently.
app.use(cors({
  // PUBLIC_BASE_URL (the address learners open) is always allowed: browsers send an
  // Origin header on same-origin POSTs, e.g. the GitHub sign-in ticket exchange.
  origin: createCorsOriginHandler([CORS_ORIGIN, publicOrigin()].filter(Boolean).join(',')),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token', 'X-Request-Id'],
  maxAge: 600,  // cache preflight for 10 min
}));

// ── OWASP A08: CSRF protection header check ─────────────────────────────────
app.use('/api/', csrfHeaderCheck());

// ── OWASP A04: Body size limit (1 MB) ──────────────────────────────────────
// The importer's results callback is the one exception: it authenticates with
// LMS_API_KEY first and then parses its own body with a 20 MB limit (see the route).
const IMPORTER_RESULTS_PATH = /^\/api\/admin\/question-imports\/[^/]+\/results\/?$/;
const isImporterResults = (req) => req.method === 'POST' && IMPORTER_RESULTS_PATH.test(req.path);
const skipForImporterResults = (mw) => (req, res, next) => (isImporterResults(req) ? next() : mw(req, res, next));
app.use(skipForImporterResults(bodySizeLimit(1 * 1024 * 1024)));
app.use(skipForImporterResults(express.json({ limit: '1mb' })));

// ── OWASP A03: Input sanitization ───────────────────────────────────────────
app.use(inputSanitizer());

// ── Ollama proxy (same-origin for study-spa — avoids browser CORS: localhost:PORT → 127.0.0.1:11434)
//
// Access-control decision: the proxy is ALWAYS behind authRequired (Bearer JWT)
// plus its own rate limiter, in every environment. A loopback-only dev bypass
// was rejected: it is trivially defeated behind a reverse proxy / tunnel (the
// peer is 127.0.0.1) and would make dev and prod behave differently. Local dev
// still works: log in to the app and the SPA sends its token.
// Only /api/tags (GET) and /api/chat (POST) are forwarded. The chat body is
// rebuilt from a whitelist (model, messages, stream); anything else -> 400.
// `model` must be in OLLAMA_ALLOWED_MODELS (comma-separated; an entry without a
// tag such as "llama3.2" also matches "llama3.2:3b").
const OLLAMA_ALLOWED_MODELS = (process.env.OLLAMA_ALLOWED_MODELS ||
  'llama3.2,llama3.1,llama3,mistral,qwen2.5,phi3,gemma2,gemma3')
  .split(',').map(m => m.trim().toLowerCase()).filter(Boolean);
const OLLAMA_MAX_BODY_BYTES = 256 * 1024;
const OLLAMA_MAX_MESSAGES = 100;
// Time to response headers, and max silence between streamed chunks. Env-overridable (tests use small values).
const envMs = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
const OLLAMA_HEADER_TIMEOUT_MS = envMs(process.env.OLLAMA_HEADER_TIMEOUT_MS, 120_000);
const OLLAMA_IDLE_TIMEOUT_MS = envMs(process.env.OLLAMA_IDLE_TIMEOUT_MS, 120_000);
const OLLAMA_MODEL_FORMAT = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})?$/;
const OLLAMA_CHAT_FIELDS = new Set(['model', 'messages', 'stream']);

function ollamaModelAllowed(model) {
  if (typeof model !== 'string' || !model || model.length > 100) return false;
  // Strict format first (lowercase only, no path separators/whitespace/traversal).
  if (!OLLAMA_MODEL_FORMAT.test(model)) return false;
  const m = model;
  // Intended: an untagged allowlist entry (e.g. "llama3.2") also matches any
  // validly formatted tag ("llama3.2:70b"); tagged entries must match exactly.
  const base = m.split(':')[0];
  return OLLAMA_ALLOWED_MODELS.some(a => a === m || (!a.includes(':') && a === base));
}

/** Returns { error } or { body } (a freshly built, whitelisted object). */
function validateOllamaChatBody(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'JSON object body required.' };
  for (const k of Object.keys(raw)) {
    if (!OLLAMA_CHAT_FIELDS.has(k)) return { error: `Field not allowed: ${k.slice(0, 40)}` };
  }
  if (!ollamaModelAllowed(raw.model)) return { error: 'Model not allowed.' };
  const { messages } = raw;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > OLLAMA_MAX_MESSAGES) {
    return { error: 'messages must be a non-empty array (max 100).' };
  }
  const cleanMessages = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)
        || !['system', 'user', 'assistant'].includes(msg.role)
        || typeof msg.content !== 'string') {
      return { error: 'Each message needs a valid role and string content.' };
    }
    cleanMessages.push({ role: msg.role, content: msg.content });
  }
  if (raw.stream !== undefined && typeof raw.stream !== 'boolean') return { error: 'stream must be boolean.' };
  const body = { model: raw.model, messages: cleanMessages };
  if (raw.stream !== undefined) body.stream = raw.stream;
  return { body };
}

const ollamaLimiter = new RateLimiter({ windowMs: 60000, maxRequests: 20, message: 'Too many AI requests. Please slow down.' });
// The SPA only uses this proxy when served from localhost. In production it is
// off unless SB_OLLAMA_PROXY=enabled: any self-registered account could otherwise
// send its own system prompt to the model with no token budget (routes/ai.js
// is the budgeted path for deployed use).
const SB_OLLAMA_PROXY_ON = !isProduction() || /^(1|true|enabled|on)$/i.test(String(process.env.SB_OLLAMA_PROXY || '').trim());
app.use('/sb-ollama', (req, res, next) => (SB_OLLAMA_PROXY_ON ? next() : res.status(404).json({ error: 'Not found.' })));
app.use('/sb-ollama', ollamaLimiter.middleware(), authRequired);

app.get('/sb-ollama/api/tags', async (_req, res) => {
  try {
    const response = await fetch(`${OLLAMA_INTERNAL_BASE}/api/tags`, {
      signal: AbortSignal.timeout(10_000),
    });
    res.status(response.status);
    const ct = response.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    const { detail, code, hint } = ollamaProxyFailure(err);
    securityLog('OLLAMA_PROXY', {
      path: '/sb-ollama/api/tags',
      target: OLLAMA_INTERNAL_BASE,
      err: detail,
      code,
    });
    res.status(502).json({
      error: 'Unable to reach Ollama',
      hint,
    });
  }
});

app.post('/sb-ollama/api/chat', async (req, res) => {
  const declared = parseInt(req.headers['content-length'] || '0', 10);
  if (declared > OLLAMA_MAX_BODY_BYTES) return res.status(413).json({ error: 'Request body too large.' });
  const checked = validateOllamaChatBody(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const payload = JSON.stringify(checked.body);
  if (Buffer.byteLength(payload) > OLLAMA_MAX_BODY_BYTES) return res.status(413).json({ error: 'Request body too large.' });
  const ac = new AbortController();
  let idleTimer = null;
  let finished = false;
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  const armIdle = () => { clearIdle(); idleTimer = setTimeout(() => ac.abort(), OLLAMA_IDLE_TIMEOUT_MS); };
  // Client went away before we finished: stop the upstream generation too.
  res.on('close', () => { clearIdle(); if (!finished) ac.abort(); });
  const headerTimer = setTimeout(() => ac.abort(), OLLAMA_HEADER_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(`${OLLAMA_INTERNAL_BASE}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: ac.signal,
      });
    } finally {
      clearTimeout(headerTimer);
    }
    res.status(response.status);
    const ct = response.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    if (response.body) {
      const src = Readable.fromWeb(response.body);
      armIdle();
      src.on('data', armIdle);
      src.on('error', () => { clearIdle(); res.destroy(); });
      src.on('end', () => { finished = true; clearIdle(); });
      src.pipe(res);
    } else {
      finished = true;
      res.end();
    }
  } catch (err) {
    const { detail, code, hint } = ollamaProxyFailure(err);
    securityLog('OLLAMA_PROXY', {
      path: '/sb-ollama/api/chat',
      target: OLLAMA_INTERNAL_BASE,
      err: detail,
      code,
    });
    if (!res.headersSent) {
      res.status(502).json({
        error: 'Unable to reach Ollama',
        hint,
      });
    } else {
      res.destroy();
    }
  }
});

// Anything else under /sb-ollama is not proxied.
app.use('/sb-ollama', (_req, res) => res.status(404).json({ error: 'Not found.' }));

// ── AI chatbot: /api/ai/* (Microsoft Foundry, or Ollama for local dev) ─────────
// Server-owned prompts, 500-token reply cap, per-chat token budget, per-user daily
// cap and token-count telemetry. See routes/ai.js and docs/FOUNDRY_AI_CHATBOT_PLAN.md.
require('./routes/ai').register(app, {
  db, authRequired, adminRequired, asyncHandler, securityLog, RateLimiter, hmacKey: JWT_SECRET,
});

// Serve static files for the study SPA
// template-v13 cache policy: pages are revalidated on every visit; scripts and styles requested with a content
// hash (?v=, written by build-content.js) never change at that URL, so browsers keep them for a year; anything
// else (images, unversioned files) for an hour.
app.use(express.static(STUDY_SPA_DIR, {
  dotfiles: 'deny',         // Block .env, .git, etc.
  index: 'index.html',
  setHeaders(res, filePath) {
    if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(js|css)$/i.test(filePath) && /[?&]v=[0-9a-f]{6,}/.test(res.req.originalUrl || '')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    else res.setHeader('Cache-Control', 'public, max-age=3600');
  },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function now() { return new Date().toISOString(); }
function uuid() { return uuidv4(); }

/** Origin of PUBLIC_BASE_URL, or '' when unset or invalid. */
function publicOrigin() {
  try { return process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL.trim()).origin : ''; } catch { return ''; }
}

function issueToken(user) {
  return jwt.sign(
    // tv = users.token_version at sign-in; authRequired rejects the token once it changes.
    { sub: user.id, email: user.email, role: user.role, tv: Number(user.token_version) || 0 },
    JWT_SECRET,
    {
      expiresIn: '4h',              // OWASP A07: shorter token lifetime
      issuer:    'studybuddy-api',   // OWASP A02: validate issuer on verify
      audience:  'studybuddy-app',   // OWASP A02: validate audience on verify
    }
  );
}

// JSON column helper (SQLite stores JSON as TEXT)
function parseJson(val, fallback = null) {
  if (val == null) return fallback;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function jsonCol(val) {
  if (val == null) return null;            // preserve SQL NULL — don't stringify to "null"
  return IS_PG ? val : JSON.stringify(val);
}

// Certificate number: SB-SECURI-2026-00042-7K2QF9XM. The random base32 suffix makes
// numbers unguessable, so the public verify route cannot be used to list learners.
// Numbers issued before template-v12 have no suffix; they are looked up as stored
// and keep verifying.
const CERT_SUFFIX_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I
function randomCertSuffix(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += CERT_SUFFIX_ALPHABET[bytes[i] % CERT_SUFFIX_ALPHABET.length];
  return out;
}
async function nextCertNumber(courseSlug) {
  const year = new Date().getFullYear();
  const count = await db.get(
    'SELECT COUNT(*) AS n FROM completion_certificates WHERE course_id IN (SELECT id FROM courses WHERE slug = ?)',
    [courseSlug]
  );
  const seq = (count ? Number(count.n ?? count.count ?? 0) : 0) + 1;
  const slug = courseSlug.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 6);
  return `${CERT_PREFIX}-${slug}-${year}-${String(seq).padStart(5, '0')}-${randomCertSuffix()}`;
}

// ── Input helpers ─────────────────────────────────────────────────────────────

/**
 * Integer body field. undefined/null -> def. A finite number is rounded and clamped
 * to [min, max]. Anything else (string, object, NaN) -> { error }.
 */
function intField(body, name, min, max, def) {
  const v = body[name];
  if (v === undefined || v === null) return { value: def };
  if (typeof v !== 'number' || !Number.isFinite(v)) return { error: `${name} must be a number.` };
  return { value: Math.min(max, Math.max(min, Math.round(v))) };
}

/** ?limit / ?offset for list routes: limit 1-200 (default defLimit), offset integer >= 0. */
function pageParams(query, defLimit = 50) {
  const lim = parseInt(Array.isArray(query.limit) ? query.limit[0] : query.limit, 10);
  const off = parseInt(Array.isArray(query.offset) ? query.offset[0] : query.offset, 10);
  return {
    limit: Number.isFinite(lim) ? Math.min(200, Math.max(1, lim)) : defLimit,
    offset: Number.isFinite(off) && off > 0 ? Math.min(off, 1e9) : 0,
  };
}

// Active, unexpired enrollment for a course, by slug. Admins and instructors
// are not limited. Returns the course row ({ id }) or null.
async function enrolledCourse(user, courseSlug) {
  if (user.role === 'admin' || user.role === 'instructor') {
    return db.get('SELECT id FROM courses WHERE slug = ?', [courseSlug]);
  }
  const row = await db.get(
    `SELECT c.id, e.expires_at FROM courses c
     JOIN course_enrollments e ON e.course_id = c.id AND e.user_id = ? AND e.is_active = 1
     WHERE c.slug = ?`,
    [user.sub, courseSlug]
  );
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
  return { id: row.id };
}

// ── Auth middleware ───────────────────────────────────────────────────────────

// The JWT signature alone is not enough: the account must still exist and be active,
// the token's tv must match users.token_version (bumped on password, role or
// is_active changes), and the role used for access checks is the one in the DB now,
// not the one in the token. Rows are cached for AUTH_USER_CACHE_MS (default 15 s,
// max 60 s, 0 = off) so this costs at most one primary-key lookup per user per window.
const AUTH_USER_CACHE_MS = (() => {
  const n = parseInt(process.env.AUTH_USER_CACHE_MS ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 60_000) : 15_000;
})();
const _authUserCache = new Map();   // user id -> { row, at }
async function loadAuthUser(id) {
  if (AUTH_USER_CACHE_MS > 0) {
    const hit = _authUserCache.get(id);
    if (hit && Date.now() - hit.at < AUTH_USER_CACHE_MS) return hit.row;
  }
  const row = await db.get('SELECT id, email, role, is_active, token_version FROM users WHERE id = ?', [id]);
  if (row && AUTH_USER_CACHE_MS > 0) {
    if (_authUserCache.size >= 10_000) _authUserCache.clear();
    _authUserCache.set(id, { row, at: Date.now() });
  }
  return row || null;
}
/** Drop a user's cached row after changing it in this process. */
function forgetAuthUser(id) { _authUserCache.delete(id); }
const isActiveRow = (u) => u.is_active === true || Number(u.is_active) === 1;

function authRequired(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header.' });
  }
  let claims;
  try {
    claims = jwt.verify(header.slice(7), JWT_SECRET, {
      algorithms: ['HS256'],          // OWASP A02: reject 'none' and RS* alg-switching
      issuer:     'studybuddy-api',   // OWASP A02: validate issuer
      audience:   'studybuddy-app',   // OWASP A02: validate audience
    });
  } catch (err) {
    securityLog('AUTH_FAILURE', { path: req.path, reason: err.message, ip: req.ip });
    return res.status(401).json({ error: 'Token expired or invalid.' });
  }
  if (!claims || typeof claims.sub !== 'string' || !claims.sub) {
    return res.status(401).json({ error: 'Token expired or invalid.' });
  }
  loadAuthUser(claims.sub).then((u) => {
    // Tokens from before template-v12 carry no tv: they match version 0 only.
    const tv = Number.isInteger(claims.tv) ? claims.tv : 0;
    let reason = null;
    if (!u) reason = 'user_missing';
    else if (!isActiveRow(u)) reason = 'user_disabled';
    else if ((Number(u.token_version) || 0) !== tv) reason = 'token_revoked';
    if (reason) {
      securityLog('AUTH_FAILURE', { path: req.path, reason, userId: claims.sub, ip: req.ip });
      return res.status(401).json({ error: 'Session ended. Sign in again.' });
    }
    req.user = { ...claims, email: u.email, role: u.role };
    next();
  }, next);
}

function adminRequired(req, res, next) {
  authRequired(req, res, (err) => {
    if (err) return next(err);
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin role required.' });
    }
    next();
  });
}

// ── Async handler wrapper ─────────────────────────────────────────────────────
// Catches async errors and forwards them to the Express error handler below.
// NOTE: The actual error-handler middleware is registered AFTER all routes.

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}


// =============================================================================
// AUTH ROUTES
// =============================================================================

/** GET /api/auth/registration — which sign-up policy is in force (for the sign-up form). */
app.get('/api/auth/registration', (_req, res) => {
  res.json({ mode: effectiveRegistrationMode(), github: !!app.locals.githubSignInEnabled });
});

// ── "Continue with GitHub" (OAuth app; off unless GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
// and PUBLIC_BASE_URL are set). See routes/github-auth.js and docs/GITHUB_SIGN_IN.md.
const githubLimiter = new RateLimiter({ windowMs: 900000, maxRequests: 60, message: 'Too many sign-in attempts. Try again in 15 minutes.' });
require('./routes/github-auth').register(app, {
  db, asyncHandler, securityLog, issueToken, uuid, now, isProduction, hmacKey: JWT_SECRET,
  registrationMode: effectiveRegistrationMode, inviteCodeIndex, secretsEqual,
  limiter: githubLimiter.middleware(),
});

/** POST /api/auth/register */
app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const { email, password, display_name, invite_code } = req.body;

  const mode = effectiveRegistrationMode();
  if (mode === 'closed') {
    securityLog('REGISTER_CLOSED', { ip: req.ip });
    return res.status(403).json({ error: 'Sign-up is closed. Ask the site administrator for an account.' });
  }
  let inviteIndex = -1;
  if (mode === 'invite') {
    inviteIndex = typeof invite_code === 'string' ? inviteCodeIndex(invite_code.trim()) : -1;
    if (inviteIndex < 0) {
      securityLog('REGISTER_BAD_INVITE', { ip: req.ip });
      return res.status(403).json({ error: 'A valid invite code is required to sign up.' });
    }
  }

  if (!email || !password) return res.status(400).json({ error: 'email and password required.' });
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password must be strings.' });
  }

  // OWASP A03: Validate email format
  if (!validateEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format.' });
  }

  // OWASP A07: Enforce strong password policy
  const pwCheck = validatePassword(password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.errors.join(' ') });
  }

  // OWASP A03: Sanitize display name length
  const safeName = display_name ? String(display_name).slice(0, 100) : null;

  const exists = await db.get('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
  if (exists) {
    // OWASP A07: Don't reveal whether email exists — use generic message
    securityLog('REGISTER_DUPLICATE', { email: email.toLowerCase(), ip: req.ip });
    return res.status(409).json({ error: 'Registration failed. Please try a different email.' });
  }

  // OWASP A02: Use higher bcrypt cost factor
  const hash = await bcrypt.hash(password, 12);
  const id   = uuid();
  await db.run(
    'INSERT INTO users (id, email, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?)',
    [id, email.toLowerCase(), safeName, hash, 'student']
  );
  const user  = await db.get('SELECT id, email, display_name, role, token_version FROM users WHERE id = ?', [id]);
  // Log which invite (by position in INVITE_CODES), never the code itself.
  securityLog('USER_REGISTERED', { userId: id, email: email.toLowerCase(), ip: req.ip,
    ...(inviteIndex >= 0 ? { invite: inviteIndex + 1 } : {}) });
  const { token_version: _tv, ...publicUser } = user;
  res.status(201).json({ token: issueToken(user), user: publicUser });
}));


/** POST /api/auth/login */
app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required.' });
  if (typeof email !== 'string' || typeof password !== 'string' || email.length > 320 || password.length > 1024) {
    return res.status(400).json({ error: 'email and password must be strings.' });
  }

  const emailLower = email.toLowerCase();
  // The lockout is per (email, client IP): failures from one address cannot lock the
  // real user out from theirs. The per-IP authLimiter stays the main brute-force control.
  const lockKey = `${emailLower}|${req.ip || ''}`;

  // OWASP A07: Check account lockout BEFORE querying DB
  if (accountLockout.isLocked(lockKey)) {
    securityLog('LOGIN_LOCKED', { email: emailLower, ip: req.ip });
    return res.status(429).json({ error: 'Account temporarily locked due to too many failed attempts. Try again later.' });
  }

  const user = await db.get('SELECT * FROM users WHERE email = ?', [emailLower]);

  // OWASP A07: Timing-safe — always hash-compare even if user not found
  const dummyHash = '$2a$12$LJ3m4ys3Lg7E0xEOEDr5g.0000000000000000000000000000000';
  // A GitHub-only account has no password (password_hash NULL): compare against the
  // dummy hash so it fails the same way, in the same time, as a wrong password.
  const hasHash = !!user && typeof user.password_hash === 'string' && user.password_hash.length > 0;
  const hashToCompare = hasHash ? user.password_hash : dummyHash;
  const valid = (await bcrypt.compare(password, hashToCompare)) && hasHash;

  if (!user || !valid) {
    accountLockout.recordFailure(lockKey);
    securityLog('LOGIN_FAILED', { email: emailLower, ip: req.ip });
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  if (!user.is_active && user.is_active !== 1) {
    securityLog('LOGIN_DISABLED_ACCOUNT', { email: emailLower, ip: req.ip });
    return res.status(403).json({ error: 'Account disabled.' });
  }

  // Success — clear lockout counter
  accountLockout.reset(lockKey);

  await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [now(), user.id]);
  securityLog('LOGIN_SUCCESS', { userId: user.id, email: emailLower, ip: req.ip });
  res.json({
    token: issueToken(user),
    user: { id: user.id, email: user.email, display_name: user.display_name, role: user.role }
  });
}));


/** GET /api/auth/me */
app.get('/api/auth/me', authRequired, asyncHandler(async (req, res) => {
  const user = await db.get(
    'SELECT id, email, display_name, role, avatar_url, settings_json, created_at, last_seen_at FROM users WHERE id = ?',
    [req.user.sub]
  );
  if (!user) return res.status(404).json({ error: 'User not found.' });
  user.settings_json = parseJson(user.settings_json, {});
  res.json(user);
}));


/** PATCH /api/auth/settings — save accessibility settings */
const SETTINGS_MAX_BYTES = 64 * 1024;
app.patch('/api/auth/settings', authRequired, asyncHandler(async (req, res) => {
  const settings = req.body.settings ?? {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: 'settings must be an object.' });
  }
  if (Buffer.byteLength(JSON.stringify(settings)) > SETTINGS_MAX_BYTES) {
    return res.status(413).json({ error: 'settings is too large (64 KB max).' });
  }
  await db.run(
    'UPDATE users SET settings_json = ?, updated_at = ? WHERE id = ?',
    [jsonCol(settings), now(), req.user.sub]
  );
  res.json({ ok: true });
}));


/** PATCH /api/auth/password */
app.patch('/api/auth/password', authRequired, asyncHandler(async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: 'Both passwords required.' });
  if (typeof current_password !== 'string' || typeof new_password !== 'string') {
    return res.status(400).json({ error: 'Passwords must be strings.' });
  }

  // OWASP A07: Enforce strong password policy on change
  const pwCheck = validatePassword(new_password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.errors.join(' ') });
  }

  const user = await db.get('SELECT password_hash FROM users WHERE id = ?', [req.user.sub]);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (typeof user.password_hash !== 'string' || !user.password_hash) {
    return res.status(400).json({ error: 'This account signs in with GitHub and has no password to change.' });
  }
  const valid = await bcrypt.compare(current_password, user.password_hash);
  if (!valid) {
    securityLog('PASSWORD_CHANGE_FAILED', { userId: req.user.sub, ip: req.ip });
    return res.status(401).json({ error: 'Current password incorrect.' });
  }

  // OWASP A02: Use higher bcrypt cost factor
  const hash = await bcrypt.hash(new_password, 12);
  // The token_version trigger bumps the version with the new hash: every session
  // signed in before this (other devices, a stolen token) ends. The caller gets a
  // fresh token for the new version so this session carries on.
  await db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [hash, now(), req.user.sub]);
  forgetAuthUser(req.user.sub);
  const fresh = await db.get('SELECT id, email, role, token_version FROM users WHERE id = ?', [req.user.sub]);
  securityLog('PASSWORD_CHANGED', { userId: req.user.sub, ip: req.ip });
  res.json({ ok: true, token: issueToken(fresh) });
}));


// =============================================================================
// COURSE ROUTES
// =============================================================================

/** GET /api/courses — list active courses the user is enrolled in */
app.get('/api/courses', authRequired, asyncHandler(async (req, res) => {
  const courses = await db.all(
    `SELECT c.id, c.slug, c.exam_code, c.title, c.description, c.vendor,
            c.version, c.chapter_count, c.passing_score, e.enrolled_at, e.expires_at
     FROM courses c
     JOIN course_enrollments e ON e.course_id = c.id AND e.user_id = ? AND e.is_active = 1
     WHERE c.is_active = 1
     ORDER BY c.title`,
    [req.user.sub]
  );
  res.json(courses);
}));

/** GET /api/admin/courses — list ALL courses (admin only, for dropdowns) */
app.get('/api/admin/courses', adminRequired, asyncHandler(async (req, res) => {
  const courses = await db.all(
    `SELECT id, slug, exam_code, title, vendor, chapter_count FROM courses WHERE is_active = 1 ORDER BY title`,
    []
  );
  res.json({ courses });
}));

/** GET /api/admin/courses/:courseId/modules — list modules for a course (admin only) */
app.get('/api/admin/courses/:courseId/modules', adminRequired, asyncHandler(async (req, res) => {
  const modules = await db.all(
    `SELECT id, slug, title, sort_order FROM modules WHERE course_id = ? AND is_active = 1 ORDER BY sort_order`,
    [req.params.courseId]
  );
  res.json({ modules });
}));


/** GET /api/courses/:slug — course detail + modules */
app.get('/api/courses/:slug', authRequired, asyncHandler(async (req, res) => {
  const course = await db.get(
    `SELECT c.* FROM courses c
     JOIN course_enrollments e ON e.course_id = c.id AND e.user_id = ? AND e.is_active = 1
     WHERE c.slug = ? AND c.is_active = 1`,
    [req.user.sub, req.params.slug]
  );
  if (!course) return res.status(404).json({ error: 'Course not found or not enrolled.' });

  const modules = await db.all(
    `SELECT id, slug, title, sort_order, topic_count, flashcard_count, quiz_question_count
     FROM modules WHERE course_id = ? AND is_active = 1 ORDER BY sort_order`,
    [course.id]
  );
  res.json({ ...course, modules });
}));


// =============================================================================
// PROGRESS ROUTES
// =============================================================================

/** GET /api/progress/:courseSlug — all module progress for current user + course */
app.get('/api/progress/:courseSlug', authRequired, asyncHandler(async (req, res) => {
  const course = await db.get('SELECT id FROM courses WHERE slug = ?', [req.params.courseSlug]);
  if (!course) return res.status(404).json({ error: 'Course not found.' });

  const rows = await db.all(
    `SELECT mp.*, m.slug AS module_slug
     FROM module_progress mp
     JOIN modules m ON m.id = mp.module_id
     WHERE mp.user_id = ? AND mp.course_id = ?`,
    [req.user.sub, course.id]
  );

  // Convert to { ch1: {...}, ch2: {...} } map matching client state shape
  const result = {};
  rows.forEach(r => {
    result[r.module_slug] = {
      progress_pct:    r.progress_pct,
      active_tab:      r.active_tab,
      topics_seen:     parseJson(r.topics_seen, []),
      topic_current:   r.topic_current,
      flashcard_index: r.flashcard_index,
      quiz_index:      r.quiz_index,
      quiz_score:      r.quiz_score,
      quiz_correct:    r.quiz_correct,
      quiz_attempted:  r.quiz_attempted,
      notes_text:      r.notes_text,
      is_complete:     !!r.is_complete,
      completed_at:    r.completed_at,
      last_active_at:  r.last_active_at
    };
  });
  res.json(result);
}));


const NOTES_MAX_CHARS = 50_000;

/** PUT /api/progress/:courseSlug/:moduleSlug — upsert module progress */
app.put('/api/progress/:courseSlug/:moduleSlug', authRequired, asyncHandler(async (req, res) => {
  const { courseSlug, moduleSlug } = req.params;

  // Only enrolled learners record progress (it drives certificate issuance).
  const course = await enrolledCourse(req.user, courseSlug);
  if (!course) return res.status(404).json({ error: 'Course not found or not enrolled.' });

  const module = await db.get(
    'SELECT id FROM modules WHERE course_id = ? AND slug = ?', [course.id, moduleSlug]
  );
  if (!module) return res.status(404).json({ error: 'Module not found.' });

  const p = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  // Type-check and clamp every numeric field. These are the learner's place in the
  // chapter (restored on another device); none of them decides completion or
  // certificates, which come from server-recorded quiz attempts (see /complete).
  const IDX_MAX = 100_000;
  const fields = {
    active_tab:      intField(p, 'active_tab', 0, 100, 0),
    topic_current:   intField(p, 'topic_current', 0, IDX_MAX, 0),
    flashcard_index: intField(p, 'flashcard_index', 0, IDX_MAX, 0),
    quiz_index:      intField(p, 'quiz_index', 0, IDX_MAX, 0),
    quiz_score:      intField(p, 'quiz_score', 0, 100, null),   // display only, never used for certificates
    quiz_correct:    intField(p, 'quiz_correct', 0, IDX_MAX, 0),
    quiz_attempted:  intField(p, 'quiz_attempted', 0, IDX_MAX, 0),
    progress_pct:    intField(p, 'progress_pct', 0, 100, 0),
  };
  const bad = Object.values(fields).find(f => f.error);
  if (bad) return res.status(400).json({ error: bad.error });
  const v = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.value]));
  if (p.topics_seen != null && (!Array.isArray(p.topics_seen) || p.topics_seen.length > 1000
      || !p.topics_seen.every(t => Number.isInteger(t) && t >= 0 && t <= IDX_MAX))) {
    return res.status(400).json({ error: 'topics_seen must be an array of up to 1000 non-negative integers.' });
  }
  if (p.notes_text != null && typeof p.notes_text !== 'string') {
    return res.status(400).json({ error: 'notes_text must be a string.' });
  }
  if (typeof p.notes_text === 'string' && p.notes_text.length > NOTES_MAX_CHARS) {
    return res.status(413).json({ error: `notes_text is too long (${NOTES_MAX_CHARS} characters max).` });
  }

  const existing = await db.get(
    'SELECT id FROM module_progress WHERE user_id = ? AND module_id = ?',
    [req.user.sub, module.id]
  );

  const topicsSeen = jsonCol(Array.isArray(p.topics_seen) ? p.topics_seen : []);
  const notes = typeof p.notes_text === 'string' ? p.notes_text : null;
  const ts = now();

  if (existing) {
    await db.run(
      `UPDATE module_progress SET
        active_tab = ?, topics_seen = ?, topic_current = ?,
        flashcard_index = ?, quiz_index = ?, quiz_score = ?,
        quiz_correct = ?, quiz_attempted = ?,
        progress_pct = ?, notes_text = ?,
        last_active_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        v.active_tab, topicsSeen, v.topic_current,
        v.flashcard_index, v.quiz_index, v.quiz_score,
        v.quiz_correct, v.quiz_attempted,
        v.progress_pct, notes,
        ts, ts,
        existing.id
      ]
    );
  } else {
    await db.run(
      `INSERT INTO module_progress
        (id, user_id, module_id, course_id, active_tab, topics_seen, topic_current,
         flashcard_index, quiz_index, quiz_score, quiz_correct, quiz_attempted,
         progress_pct, notes_text, last_active_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        uuid(), req.user.sub, module.id, course.id,
        v.active_tab, topicsSeen, v.topic_current,
        v.flashcard_index, v.quiz_index, v.quiz_score,
        v.quiz_correct, v.quiz_attempted,
        v.progress_pct, notes,
        ts, ts
      ]
    );
  }
  res.json({ ok: true });
}));


/** POST /api/progress/:courseSlug/:moduleSlug/complete — mark chapter complete */
app.post('/api/progress/:courseSlug/:moduleSlug/complete', authRequired, asyncHandler(async (req, res) => {
  const { courseSlug, moduleSlug } = req.params;
  // Completing a chapter can issue a public certificate, so require enrollment.
  const course = await enrolledCourse(req.user, courseSlug);
  const module = await db.get('SELECT id FROM modules WHERE course_id = ? AND slug = ?', [course?.id, moduleSlug]);
  if (!course || !module) return res.status(404).json({ error: 'Not found.' });

  // Completion is decided here, not by the client: the learner needs a recorded
  // quiz attempt for this module scoring at least the course passing score.
  const passing = await coursePassingScore(course.id);
  const best = await bestModuleScore(req.user.sub, module.id);
  if (best == null || best < passing) {
    return res.status(409).json({
      error: `Pass this chapter's quiz with at least ${passing}% before completing it.`,
      code: 'quiz_not_passed', passing_score: passing, best_score: best,
    });
  }

  const ts = now();
  await db.run(
    `INSERT INTO module_progress (id, user_id, module_id, course_id, progress_pct, is_complete, completed_at, last_active_at, updated_at)
     VALUES (?, ?, ?, ?, 100, 1, ?, ?, ?)
     ON CONFLICT (user_id, module_id) DO UPDATE SET
       progress_pct = 100, is_complete = 1, completed_at = ?, last_active_at = ?, updated_at = ?`,
    [uuid(), req.user.sub, module.id, course.id, ts, ts, ts, ts, ts, ts]
  );

  // Check if all modules complete → auto-issue certificate
  const allMods = await db.all('SELECT id FROM modules WHERE course_id = ? AND is_active = 1', [course.id]);
  const doneMods = await db.all(
    'SELECT id FROM module_progress WHERE user_id = ? AND course_id = ? AND is_complete = 1',
    [req.user.sub, course.id]
  );
  let certificate = null;
  if (allMods.length && doneMods.length >= allMods.length) {
    const existing = await db.get(
      'SELECT * FROM completion_certificates WHERE user_id = ? AND course_id = ? AND is_valid = 1',
      [req.user.sub, course.id]
    );
    if (!existing) {
      // issueCertificate re-checks every module against the server-recorded attempts.
      certificate = await issueCertificate(req.user.sub, course.id, courseSlug);
    } else {
      certificate = existing;
    }
  }
  res.json({ ok: true, certificate });
}));


// =============================================================================
// LAB ROUTES
// =============================================================================

/** GET /api/labs/:courseSlug/:moduleSlug — list labs for a module */
app.get('/api/labs/:courseSlug/:moduleSlug', authRequired, asyncHandler(async (req, res) => {
  const { courseSlug, moduleSlug } = req.params;
  const labs = await db.all(
    `SELECT l.id, l.activity_id, l.title, l.lab_type, l.instructions,
            l.max_score, l.passing_score, l.time_limit_s,
            (SELECT COUNT(*) FROM lab_attempts la
             WHERE la.lab_id = l.id AND la.user_id = ? AND la.status = 'submitted') AS attempts_submitted,
            (SELECT MAX(la.score) FROM lab_attempts la
             WHERE la.lab_id = l.id AND la.user_id = ? AND la.status = 'submitted') AS best_score
     FROM labs l
     JOIN modules m ON m.id = l.module_id
     JOIN courses c ON c.id = m.course_id
     WHERE c.slug = ? AND m.slug = ? AND l.is_active = 1
     ORDER BY l.sort_order`,
    [req.user.sub, req.user.sub, courseSlug, moduleSlug]
  );
  res.json(labs);
}));


/** POST /api/labs/attempts — start a new lab attempt */
app.post('/api/labs/attempts', authRequired, asyncHandler(async (req, res) => {
  const { activity_id } = req.body;
  if (!activity_id) return res.status(400).json({ error: 'activity_id required.' });

  const lab = await db.get('SELECT * FROM labs WHERE activity_id = ? AND is_active = 1', [activity_id]);
  if (!lab) return res.status(404).json({ error: 'Lab not found.' });

  // Check entitlement (skip for admins/instructors)
  if (req.user.role === 'student') {
    const ent = await db.get(
      `SELECT id, expires_at, max_attempts FROM user_lab_entitlements
       WHERE user_id = ? AND lab_id = ?`,
      [req.user.sub, lab.id]
    );
    if (!ent) return res.status(403).json({ error: 'Not entitled to this lab.' });
    if (ent.expires_at && new Date(ent.expires_at) < new Date())
      return res.status(403).json({ error: 'Lab entitlement expired.' });
    if (ent.max_attempts != null) {
      const used = await db.get(
        'SELECT COUNT(*) AS n FROM lab_attempts WHERE user_id = ? AND lab_id = ? AND status = ?',
        [req.user.sub, lab.id, 'submitted']
      );
      const n = Number(used?.n || used?.count || 0);
      if (n >= ent.max_attempts)
        return res.status(403).json({ error: `Maximum ${ent.max_attempts} attempt(s) reached.` });
    }
  }

  const prevAttempts = await db.get(
    'SELECT COUNT(*) AS n FROM lab_attempts WHERE user_id = ? AND lab_id = ?',
    [req.user.sub, lab.id]
  );
  const attemptNum = Number(prevAttempts?.n || prevAttempts?.count || 0) + 1;
  const id = uuid();

  await db.run(
    `INSERT INTO lab_attempts (id, user_id, lab_id, attempt_number, status, started_at, created_at)
     VALUES (?, ?, ?, ?, 'in_progress', ?, ?)`,
    [id, req.user.sub, lab.id, attemptNum, now(), now()]
  );
  res.status(201).json({ attempt_id: id, attempt_number: attemptNum, lab });
}));


/**
 * PUT /api/labs/attempts/:id — save the learner's work on an attempt.
 * Learner fields only: answer_json and time_spent_s. status, score, passed and
 * feedback_json are results, set only by the trusted grader (the orchestrator's
 * POST /api/labs/webhook/complete). They are ignored here and listed in `ignored`.
 */
const LAB_LEARNER_FIELDS = ['answer_json', 'time_spent_s'];
const LAB_RESULT_FIELDS = ['status', 'score', 'passed', 'feedback_json'];
app.put('/api/labs/attempts/:id', authRequired, asyncHandler(async (req, res) => {
  const attempt = await db.get(
    'SELECT * FROM lab_attempts WHERE id = ? AND user_id = ?',
    [req.params.id, req.user.sub]
  );
  if (!attempt) return res.status(404).json({ error: 'Attempt not found.' });
  if (attempt.status !== 'in_progress')
    return res.status(409).json({ error: attempt.status === 'submitted' ? 'Attempt already submitted.' : 'Attempt is closed.' });

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const ts = intField(body, 'time_spent_s', 0, 7 * 24 * 3600, null);
  if (ts.error) return res.status(400).json({ error: ts.error });
  if (body.answer_json !== undefined && Buffer.byteLength(JSON.stringify(body.answer_json ?? null)) > 256 * 1024) {
    return res.status(413).json({ error: 'answer_json is too large.' });
  }
  const ignored = LAB_RESULT_FIELDS.filter(k => body[k] !== undefined);
  if (ignored.length) {
    securityLog('LAB_RESULT_FIELDS_IGNORED', { userId: req.user.sub, attemptId: attempt.id, fields: ignored, ip: req.ip });
  }
  await db.run(
    'UPDATE lab_attempts SET time_spent_s = ?, answer_json = ? WHERE id = ?',
    [
      ts.value ?? attempt.time_spent_s,
      body.answer_json !== undefined ? jsonCol(body.answer_json) : jsonCol(parseJson(attempt.answer_json, null)),
      attempt.id,
    ]
  );
  res.json({ ok: true, status: attempt.status, ...(ignored.length ? { ignored } : {}) });
}));


/** POST /api/labs/attempts/:id/events — append to event log (max 100 per request, one transaction, server time) */
const LAB_EVENTS_MAX = 100;
app.post('/api/labs/attempts/:id/events', authRequired, asyncHandler(async (req, res) => {
  const attempt = await db.get(
    'SELECT id, lab_id FROM lab_attempts WHERE id = ? AND user_id = ?',
    [req.params.id, req.user.sub]
  );
  if (!attempt) return res.status(404).json({ error: 'Attempt not found.' });

  const events = Array.isArray(req.body) ? req.body : [req.body];
  if (events.length > LAB_EVENTS_MAX) {
    return res.status(413).json({ error: `At most ${LAB_EVENTS_MAX} events per request.` });
  }
  for (const e of events) {
    if (!e || typeof e !== 'object' || Array.isArray(e)
        || typeof e.event_type !== 'string' || !e.event_type || e.event_type.length > 64) {
      return res.status(400).json({ error: 'Each event needs an event_type string (max 64 characters).' });
    }
  }
  // created_at is always the server's clock; a client-sent `ts` is ignored.
  const ts = now();
  await db.batch(events.map(e => [
    `INSERT INTO lab_event_log (attempt_id, user_id, lab_id, event_type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [attempt.id, req.user.sub, attempt.lab_id, e.event_type,
     jsonCol(e.payload ?? null), ts],
  ]));
  res.json({ ok: true, inserted: events.length });
}));


/** GET /api/labs/attempts — current user's attempt history */
app.get('/api/labs/attempts', authRequired, asyncHandler(async (req, res) => {
  const { activity_id } = req.query;
  const { limit, offset } = pageParams(req.query, 20);
  const params = [req.user.sub];
  let where = 'la.user_id = ?';
  if (activity_id) { where += ' AND l.activity_id = ?'; params.push(String(activity_id)); }
  params.push(limit, offset);

  const rows = await db.all(
    `SELECT la.id, la.attempt_number, la.status, la.score, la.passed,
            la.time_spent_s, la.started_at, la.submitted_at,
            l.activity_id, l.title AS lab_title, l.lab_type
     FROM lab_attempts la
     JOIN labs l ON l.id = la.lab_id
     WHERE ${where}
     ORDER BY la.created_at DESC
     LIMIT ? OFFSET ?`,
    params
  );
  res.json(rows);
}));


// =============================================================================
// QUIZ ATTEMPT ROUTES
// =============================================================================

/** POST /api/quiz/attempts — record a completed quiz attempt */
const QUIZ_TYPES = ['chapter', 'practice', 'acronym'];
const QUIZ_MODES = ['training', 'exam'];
app.post('/api/quiz/attempts', authRequired, asyncHandler(async (req, res) => {
  const { course_slug, module_slug, quiz_type, mode, topics_filter, answer_json } = req.body;
  if (typeof course_slug !== 'string') return res.status(400).json({ error: 'course_slug required.' });
  if (quiz_type != null && !QUIZ_TYPES.includes(quiz_type)) {
    return res.status(400).json({ error: `quiz_type must be one of ${QUIZ_TYPES.join(', ')}.` });
  }
  if (mode != null && !QUIZ_MODES.includes(mode)) {
    return res.status(400).json({ error: `mode must be one of ${QUIZ_MODES.join(', ')}.` });
  }
  const qc = intField(req.body, 'question_count', 0, 1000, 0);
  if (qc.error) return res.status(400).json({ error: qc.error });
  const cc = intField(req.body, 'correct_count', 0, qc.value, 0);
  if (cc.error) return res.status(400).json({ error: cc.error });
  if (answer_json != null && Buffer.byteLength(JSON.stringify(answer_json)) > 256 * 1024) {
    return res.status(413).json({ error: 'answer_json is too large.' });
  }

  const course = await db.get('SELECT id FROM courses WHERE slug = ?', [course_slug]);
  if (!course) return res.status(404).json({ error: 'Course not found.' });

  let module_id = null;
  if (module_slug) {
    const mod = await db.get('SELECT id FROM modules WHERE course_id = ? AND slug = ?', [course.id, String(module_slug)]);
    module_id = mod?.id || null;
  }

  // The stored score is worked out here from the counts (0-100, two decimals); a
  // client-sent `score` is ignored. Chapter completion and certificates read it.
  const score = qc.value > 0 ? Math.round((10000 * cc.value) / qc.value) / 100 : null;
  const id = uuid();
  await db.run(
    `INSERT INTO quiz_attempts
      (id, user_id, course_id, module_id, quiz_type, mode, question_count,
       correct_count, score, topics_filter, answer_json, completed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, req.user.sub, course.id, module_id,
      quiz_type || 'chapter', mode || 'training',
      qc.value, cc.value, score,
      jsonCol(topics_filter || null), jsonCol(answer_json || null),
      now(), now()
    ]
  );
  res.status(201).json({ attempt_id: id, score });
}));


// =============================================================================
// CERTIFICATE ROUTES
// =============================================================================

/** courses.passing_score (percent), or 70 when unset. */
async function coursePassingScore(courseId) {
  const row = await db.get('SELECT passing_score FROM courses WHERE id = ?', [courseId]);
  const n = Number(row?.passing_score);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 70;
}

/** Best server-recorded quiz score (0-100) for a user on a module, or null if none. */
async function bestModuleScore(userId, moduleId) {
  const row = await db.get(
    `SELECT MAX(score) AS best FROM quiz_attempts
     WHERE user_id = ? AND module_id = ? AND question_count > 0 AND completed_at IS NOT NULL`,
    [userId, moduleId]
  );
  return row && row.best != null ? Number(row.best) : null;
}

const isUniqueViolation = (err) => !!err && (err.code === '23505' || /UNIQUE constraint failed/i.test(err.message || ''));

/**
 * Issue a certificate when every active module of the course has a recorded quiz
 * attempt at or above the passing score. overall_score is the average of the best
 * attempt per module. Returns null when the learner does not qualify.
 */
async function issueCertificate(userId, courseId, courseSlug) {
  const mods = await db.all('SELECT id FROM modules WHERE course_id = ? AND is_active = 1', [courseId]);
  if (!mods.length) return null;
  const passing = await coursePassingScore(courseId);
  const scores = [];
  for (const m of mods) {
    const best = await bestModuleScore(userId, m.id);
    if (best == null || best < passing) return null;
    scores.push(best);
  }
  const avgScore = Math.round(scores.reduce((sum, n) => sum + n, 0) / scores.length);

  const id = uuid();
  const ts = now();
  // Two completions at the same moment can draw the same sequence number; the
  // random suffix makes that practically impossible, and a clash is retried.
  for (let attempt = 0; ; attempt++) {
    const certNum = await nextCertNumber(courseSlug);
    try {
      await db.run(
        `INSERT INTO completion_certificates
          (id, user_id, course_id, certificate_number, overall_score,
           modules_completed, total_modules, issued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, userId, courseId, certNum, avgScore, mods.length, mods.length, ts]
      );
      return { id, certificate_number: certNum, overall_score: avgScore, issued_at: ts };
    } catch (err) {
      if (!isUniqueViolation(err) || attempt >= 2) throw err;
    }
  }
}


/** GET /api/certificates — current user's certificates */
app.get('/api/certificates', authRequired, asyncHandler(async (req, res) => {
  const certs = await db.all(
    `SELECT cc.*, c.title AS course_title, c.slug AS course_slug, c.exam_code
     FROM completion_certificates cc
     JOIN courses c ON c.id = cc.course_id
     WHERE cc.user_id = ? AND cc.is_valid = 1
     ORDER BY cc.issued_at DESC`,
    [req.user.sub]
  );
  res.json(certs);
}));


/** GET /api/certificates/:certNumber — verify a certificate (public) */
app.get('/api/certificates/:certNumber', asyncHandler(async (req, res) => {
  const cert = await db.get(
    `SELECT cc.certificate_number, cc.overall_score, cc.modules_completed,
            cc.total_modules, cc.issued_at, cc.is_valid,
            u.display_name AS student_name,
            c.title AS course_title, c.exam_code
     FROM completion_certificates cc
     JOIN users u ON u.id = cc.user_id
     JOIN courses c ON c.id = cc.course_id
     WHERE cc.certificate_number = ?`,
    [req.params.certNumber]
  );
  if (!cert) return res.status(404).json({ error: 'Certificate not found.' });
  res.json(cert);
}));


// =============================================================================
// ADMIN / REPORTING ROUTES
// =============================================================================

/** GET /api/admin/users — paginated user list */
app.get('/api/admin/users', adminRequired, asyncHandler(async (req, res) => {
  const { search } = req.query;
  const { limit, offset } = pageParams(req.query, 50);
  const params = [];
  let where = '1=1';
  if (search) { where += ' AND (u.email LIKE ? OR u.display_name LIKE ?)'; params.push(`%${search}%`, `%${search}%`); }
  params.push(limit, offset);

  const users = await db.all(
    `SELECT u.id, u.email, u.display_name, u.role, u.is_active,
            u.created_at, u.last_seen_at,
            COUNT(e.id) AS enrolled_courses
     FROM users u
     LEFT JOIN course_enrollments e ON e.user_id = u.id AND e.is_active = 1
     WHERE ${where}
     GROUP BY u.id, u.email, u.display_name, u.role, u.is_active, u.created_at, u.last_seen_at
     ORDER BY u.created_at DESC
     LIMIT ? OFFSET ?`,
    params
  );
  res.json(users);
}));


/** POST /api/admin/users — create an account (the only way in when sign-up is closed). */
app.post('/api/admin/users', adminRequired, asyncHandler(async (req, res) => {
  const { email, password, display_name, role = 'student' } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required.' });
  if (!validateEmail(email)) return res.status(400).json({ error: 'Invalid email format.' });
  if (!['student', 'instructor', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'role must be student, instructor or admin.' });
  }
  const pwCheck = validatePassword(password);
  if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.errors.join(' ') });

  const emailLower = email.toLowerCase();
  const exists = await db.get('SELECT id FROM users WHERE email = ?', [emailLower]);
  if (exists) return res.status(409).json({ error: 'An account with this email already exists.' });

  const id = uuid();
  const hash = await bcrypt.hash(password, 12);
  await db.run(
    'INSERT INTO users (id, email, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?)',
    [id, emailLower, display_name ? String(display_name).slice(0, 100) : null, hash, role]
  );
  securityLog('USER_CREATED_BY_ADMIN', { userId: id, role, by: req.user.sub, ip: req.ip });
  const user = await db.get('SELECT id, email, display_name, role, is_active, created_at FROM users WHERE id = ?', [id]);
  res.status(201).json({ user });
}));


/** GET /api/admin/users/:userId/progress — one user's full progress */
app.get('/api/admin/users/:userId/progress', adminRequired, asyncHandler(async (req, res) => {
  const rows = await db.all(
    `SELECT mp.*, m.slug AS module_slug, m.title AS module_title, c.slug AS course_slug
     FROM module_progress mp
     JOIN modules m ON m.id = mp.module_id
     JOIN courses c ON c.id = mp.course_id
     WHERE mp.user_id = ?
     ORDER BY c.slug, m.sort_order`,
    [req.params.userId]
  );
  rows.forEach(r => { r.topics_seen = parseJson(r.topics_seen, []); });
  res.json(rows);
}));


/** GET /api/admin/reports/completion — completion rates per module */
app.get('/api/admin/reports/completion', adminRequired, asyncHandler(async (req, res) => {
  const { course_slug } = req.query;
  const params = course_slug ? [course_slug] : [];
  const courseFilter = course_slug ? 'AND c.slug = ?' : '';

  const rows = await db.all(
    `SELECT c.slug AS course_slug, m.slug AS module_slug, m.title,
            COUNT(DISTINCT e.user_id)                                              AS enrolled,
            COUNT(DISTINCT mp.user_id) FILTER (WHERE mp.is_complete = 1)          AS completed,
            ROUND(AVG(mp.progress_pct), 1)                                         AS avg_progress,
            ROUND(AVG(mp.quiz_score), 1)                                           AS avg_quiz_score
     FROM courses c
     JOIN modules m                  ON m.course_id = c.id AND m.is_active = 1
     JOIN course_enrollments e       ON e.course_id = c.id AND e.is_active = 1
     LEFT JOIN module_progress mp    ON mp.module_id = m.id AND mp.user_id = e.user_id
     WHERE c.is_active = 1 ${courseFilter}
     GROUP BY c.slug, m.id, m.slug, m.title
     ORDER BY c.slug, m.sort_order`,
    params
  );
  res.json(rows);
}));


/** GET /api/admin/reports/labs — lab performance */
app.get('/api/admin/reports/labs', adminRequired, asyncHandler(async (req, res) => {
  const rows = await db.all(
    `SELECT l.activity_id, l.title, l.lab_type,
            m.slug AS module_slug, c.slug AS course_slug,
            COUNT(la.id)                                                           AS total_attempts,
            COUNT(la.id) FILTER (WHERE la.status = 'submitted')                   AS submitted,
            COUNT(la.id) FILTER (WHERE la.passed = 1)                             AS passed,
            ROUND(100.0 * COUNT(la.id) FILTER (WHERE la.passed = 1)
                       / NULLIF(COUNT(la.id) FILTER (WHERE la.status='submitted'),0),1) AS pass_rate,
            ROUND(AVG(la.score) FILTER (WHERE la.status = 'submitted'), 1)         AS avg_score,
            ROUND(AVG(la.time_spent_s) FILTER (WHERE la.status = 'submitted'), 0)  AS avg_time_s,
            COUNT(DISTINCT la.user_id)                                             AS unique_users
     FROM labs l
     JOIN modules m    ON m.id = l.module_id
     JOIN courses c    ON c.id = m.course_id
     LEFT JOIN lab_attempts la ON la.lab_id = l.id
     GROUP BY l.id, l.activity_id, l.title, l.lab_type, m.slug, c.slug
     ORDER BY pass_rate ASC NULLS LAST`,
    []
  );
  res.json(rows);
}));


/** GET /api/admin/reports/activity — daily active users (last 30 days) */
app.get('/api/admin/reports/activity', adminRequired, asyncHandler(async (req, res) => {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const rows = await db.all(
    `SELECT substr(last_active_at, 1, 10) AS activity_date,
            course_id,
            COUNT(DISTINCT user_id)       AS dau
     FROM module_progress
     WHERE last_active_at >= ?
     GROUP BY substr(last_active_at, 1, 10), course_id
     ORDER BY activity_date DESC`,
    [cutoff]
  );
  res.json(rows);
}));


/** POST /api/admin/enroll — enroll a user in a course */
app.post('/api/admin/enroll', adminRequired, asyncHandler(async (req, res) => {
  const { user_id, course_slug, expires_at } = req.body;
  if (!user_id || !course_slug) return res.status(400).json({ error: 'user_id and course_slug required.' });

  const course = await db.get('SELECT id FROM courses WHERE slug = ?', [course_slug]);
  if (!course) return res.status(404).json({ error: 'Course not found.' });

  await db.run(
    `INSERT INTO course_enrollments (id, user_id, course_id, enrolled_by, expires_at, is_active)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (user_id, course_id) DO UPDATE SET is_active = 1, expires_at = ?, enrolled_by = ?`,
    [uuid(), user_id, course.id, req.user.sub, expires_at || null,
     expires_at || null, req.user.sub]
  );

  // Auto-grant all lab entitlements for this course
  const labs = await db.all(
    'SELECT l.id FROM labs l JOIN modules m ON m.id = l.module_id WHERE m.course_id = ? AND l.is_active = 1',
    [course.id]
  );
  for (const lab of labs) {
    await db.run(
      `INSERT INTO user_lab_entitlements (id, user_id, lab_id, granted_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, lab_id) DO NOTHING`,
      [uuid(), user_id, lab.id, req.user.sub]
    );
  }
  res.json({ ok: true, labs_granted: labs.length });
}));


// =============================================================================
// HEALTH + WEBHOOK ROUTES
// =============================================================================

/**
 * GET /health
 * Simple liveness probe used by Docker healthcheck and load balancers.
 */
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

/**
 * GET /ready
 * Readiness probe: 200 only when the database answers SELECT 1 within 2 s, else 503.
 * Use it for load-balancer / orchestrator readiness; /health stays the liveness probe.
 */
app.get('/ready', async (_req, res) => {
  let timer;
  try {
    await Promise.race([
      db.get('SELECT 1 AS ok'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 2000); }),
    ]);
    res.json({ status: 'ready', ts: new Date().toISOString() });
  } catch (err) {
    securityLog('READINESS_FAILED', { reason: err.message });
    res.status(503).json({ status: 'unavailable', error: 'Database not reachable.' });
  } finally {
    clearTimeout(timer);
  }
});


/**
 * POST /api/labs/webhook/complete
 * Called by the Lab Orchestrator when a student submits a lab exercise
 * inside a Docker container.  Verifies the shared WEBHOOK_SECRET header,
 * then records the final result in the lab_attempts table. This is the only
 * route that sets status 'submitted', score and passed: the learner's
 * PUT /api/labs/attempts/:id accepts answer_json and time_spent_s only.
 *
 * Body (sent by orchestrator/server.js):
 *   attempt_id, user_id, activity_id,
 *   score, passed, time_spent_s, answer_json, feedback_json
 */
app.post('/api/labs/webhook/complete', asyncHandler(async (req, res) => {
  // ── Authenticate the orchestrator ─────────────────────────────────────────
  const incoming = req.headers['x-webhook-secret'];
  if (!secretsEqual(incoming, WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid or missing webhook secret.' });
  }

  const {
    attempt_id, user_id, activity_id,
    score, passed, time_spent_s,
    answer_json, feedback_json
  } = req.body;

  if (!attempt_id) return res.status(400).json({ error: 'attempt_id is required.' });

  // ── Validate attempt belongs to the user ──────────────────────────────────
  const attempt = await db.get(
    'SELECT id, status FROM lab_attempts WHERE id = ? AND user_id = ?',
    [attempt_id, user_id]
  );
  if (!attempt) return res.status(404).json({ error: 'Attempt not found.' });
  if (attempt.status === 'submitted')
    return res.status(409).json({ error: 'Attempt already submitted.' });

  // ── Persist result ────────────────────────────────────────────────────────
  const ts = now();
  await db.run(
    `UPDATE lab_attempts SET
       status       = 'submitted',
       score        = ?,
       passed       = ?,
       time_spent_s = ?,
       answer_json  = ?,
       feedback_json = ?,
       submitted_at = ?
     WHERE id = ?`,
    [
      score        ?? null,
      passed       ?? 0,
      time_spent_s ?? null,
      jsonCol(answer_json   || null),
      jsonCol(feedback_json || null),
      ts,
      attempt_id
    ]
  );

  // ── Log a completion event ────────────────────────────────────────────────
  const labRow = await db.get(
    'SELECT lab_id FROM lab_attempts WHERE id = ?', [attempt_id]
  );
  if (labRow) {
    await db.run(
      `INSERT INTO lab_event_log (attempt_id, user_id, lab_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, 'docker_submit', ?, ?)`,
      [attempt_id, user_id, labRow.lab_id,
       jsonCol({ activity_id, score, passed, time_spent_s }),
       ts]
    );
  }

  console.log(`[WEBHOOK] Lab submitted — attempt ${attempt_id} | score ${score} | passed ${passed}`);
  res.json({ ok: true, attempt_id });
}));


// =============================================================================
// QUESTION BANK — IMPORT JOBS
// =============================================================================

/**
 * POST /api/admin/question-imports
 * Create a new import job and forward the uploaded file to the importer service.
 * Body: multipart/form-data  — file, course_id, module_id?, parsing_mode?
 */
app.post(
  '/api/admin/question-imports',
  adminRequired,
  _qimportUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    // The upload is only a hand-off copy: the importer keeps what it needs. It is
    // deleted once forwarded, and on every other path (no importer, bad input,
    // errors), so uploaded documents do not pile up on the LMS disk.
    const removeUpload = () => fs.promises.unlink(req.file.path).catch(() => { /* already gone */ });
    let handedOff = false;
    try {
      const { course_id, module_id, parsing_mode } = req.body;
      if (!course_id) return res.status(400).json({ error: 'course_id is required.' });

      // Detect source_type from mime
      const mime = req.file.mimetype;
      let source_type = 'mixed';
      if (mime === 'application/pdf') source_type = 'pdf';
      else if (mime.includes('word') || mime.includes('docx')) source_type = 'docx';
      else if (mime.startsWith('image/')) source_type = 'image';

      const jobId = uuid();
      const ts    = now();

      await db.run(
        `INSERT INTO question_import_jobs
           (id, instructor_user_id, course_id, module_id, source_filename, source_type,
            status, parsing_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        [jobId, req.user.sub, course_id, module_id || null,
         req.file.originalname, source_type, parsing_mode || 'auto', ts]
      );

      // Forward to importer microservice asynchronously
      // The importer only accepts authenticated calls, so without the shared
      // secret the integration is reported as unavailable rather than attempted.
      const importerAvailable = !!process.env.IMPORTER_URL && !!LMS_API_KEY;
      if (process.env.IMPORTER_URL && !LMS_API_KEY) {
        securityLog('QUESTION_IMPORT_DISABLED', {
          requestId: req.requestId,
          reason: 'LMS_API_KEY is not configured.',
          path: req.path,
        });
      }
      if (importerAvailable) {
        // Fire-and-forget — importer POSTs results back via /api/admin/question-imports/:id/results
        //
        // Built-in FormData rather than the form-data package: the latter is a Node
        // stream, and handing it to fetch() as a body sent a truncated request that
        // the importer's multer rejected. The built-in also escapes the filename
        // itself, so the attacker-controlled req.file.originalname can no longer
        // inject CRLF into the multipart headers (GHSA-hmw2-7cc7-3qxx).
        const form = new FormData();
        form.append('file', await fs.openAsBlob(req.file.path, { type: mime }), req.file.originalname);
        form.append('job_id', jobId);
        form.append('parsing_mode', parsing_mode || 'auto');

        const fetchFn = globalThis.fetch || require('node-fetch');
        handedOff = true;
        fetchFn(`${IMPORTER_URL}/parse`, {
          method  : 'POST',
          // Content-Type (with boundary) is set by fetch from the FormData body.
          headers : {
            // /parse is guarded by the same shared secret the importer uses when
            // calling back into /api/admin/question-imports/:id/results.
            Authorization: `Bearer ${LMS_API_KEY}`,
          },
          body    : form,
        }).catch(err => console.error('[QImport] Failed to reach importer service:', err.message))
          .finally(removeUpload);
      }

      const job = await db.get('SELECT * FROM question_import_jobs WHERE id = ?', [jobId]);
      res.status(201).json({ job, importer_queued: importerAvailable });
    } finally {
      if (!handedOff) await removeUpload();
    }
  })
);

/**
 * GET /api/admin/question-imports/:id
 * Get job status + counters.
 */
app.get('/api/admin/question-imports/:id', adminRequired, asyncHandler(async (req, res) => {
  const job = await db.get('SELECT * FROM question_import_jobs WHERE id = ?', [req.params.id]);
  if (!job) return res.status(404).json({ error: 'Import job not found.' });
  if (job.error_log) job.error_log = parseJson(job.error_log, []);
  res.json({ job });
}));

/**
 * POST /api/admin/question-imports/:id/results  (called by importer microservice)
 * Receives parsed question items and image assets from the importer.
 * Protected by LMS_API_KEY (Bearer token) instead of user JWT.
 */
// Service-to-service auth for the importer callback. Runs BEFORE the body is read:
// the route's 20 MB JSON limit is only ever spent on an authenticated caller.
function importerAuth(req, res, next) {
  // Fails closed: an unset LMS_API_KEY used to skip the comparison entirely,
  // leaving this route open to anyone.
  if (!LMS_API_KEY) {
    securityLog('QUESTION_IMPORT_CALLBACK_REJECTED', {
      requestId: req.requestId,
      reason: 'LMS_API_KEY is not configured.',
      path: req.path,
      ip: req.ip,
    });
    return res.status(503).json({ error: 'Question importer integration is not configured.' });
  }

  const incoming = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!secretsEqual(incoming, LMS_API_KEY)) {
    securityLog('QUESTION_IMPORT_CALLBACK_REJECTED', {
      requestId: req.requestId,
      reason: 'Invalid service API key.',
      path: req.path,
      ip: req.ip,
    });
    return res.status(401).json({ error: 'Invalid service API key.' });
  }
  next();
}
const IMPORT_RESULTS_MAX_ITEMS = 5000;
const IMPORT_RESULTS_MAX_ASSETS = 5000;
const IMPORT_JOB_STATUSES = ['pending', 'processing', 'review', 'failed', 'published'];

app.post('/api/admin/question-imports/:id/results',
  importerAuth,
  express.json({ limit: '20mb' }),
  inputSanitizer(),
  asyncHandler(async (req, res) => {
  const { id } = req.params;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const { status, items = [], image_assets = [], error_message, ocr_used, total_detected } = body;
  if (!Array.isArray(items) || !Array.isArray(image_assets)) {
    return res.status(400).json({ error: 'items and image_assets must be arrays.' });
  }
  if (items.length > IMPORT_RESULTS_MAX_ITEMS || image_assets.length > IMPORT_RESULTS_MAX_ASSETS) {
    return res.status(413).json({ error: `At most ${IMPORT_RESULTS_MAX_ITEMS} items and ${IMPORT_RESULTS_MAX_ASSETS} image assets per job.` });
  }
  if (status != null && !IMPORT_JOB_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of ${IMPORT_JOB_STATUSES.join(', ')}.` });
  }
  if (items.some(q => !q || typeof q !== 'object' || typeof q.question_text !== 'string')
      || image_assets.some(a => !a || typeof a !== 'object' || typeof a.storage_path !== 'string')) {
    return res.status(400).json({ error: 'Each item needs question_text and each asset a storage_path (strings).' });
  }

  const job = await db.get('SELECT id FROM question_import_jobs WHERE id = ?', [id]);
  if (!job) return res.status(404).json({ error: 'Import job not found.' });

  const ts = now();
  const statements = [];

  // Image assets first so items can reference them
  for (const a of image_assets) {
    statements.push([
      `INSERT INTO question_assets
         (id, import_job_id, storage_path, original_filename, mime_type, width, height, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [uuid(), id, a.storage_path, a.original_filename || null,
       a.mime_type || 'image/png', a.width || null, a.height || null, ts],
    ]);
  }

  // Question items
  items.forEach((q, i) => {
    statements.push([
      `INSERT INTO question_import_items
         (id, import_job_id, detected_question_number, question_text,
          option_json, correct_answer_json, explanation_text,
          question_type, confidence_score, raw_ocr_text,
          review_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [uuid(), id,
       q.detected_question_number || (i + 1),
       q.question_text,
       typeof q.option_json === 'string'         ? q.option_json         : jsonCol(q.option_json),
       typeof q.correct_answer_json === 'string' ? q.correct_answer_json : jsonCol(q.correct_answer_json),
       q.explanation_text || null,
       q.question_type || 'single',
       q.confidence_score ?? 0,
       q.raw_ocr_text || null,
       ts],
    ]);
  });

  // Job status, in the same transaction: a failed insert leaves the job untouched.
  const errorLog = error_message ? JSON.stringify([String(error_message).slice(0, 2000)]) : null;
  statements.push([
    `UPDATE question_import_jobs
     SET status = ?, total_detected = ?, ocr_used = ?,
         error_log = ?, completed_at = ?
     WHERE id = ?`,
    [status || 'review',
     Number.isFinite(total_detected) ? total_detected : items.length,
     ocr_used ? 1 : 0,
     errorLog,
     status === 'failed' || status === 'review' || !status ? ts : null,
     id],
  ]);
  await db.batch(statements);

  res.json({ ok: true, items_stored: items.length, assets_stored: image_assets.length });
}));

/**
 * GET /api/admin/question-imports/:id/items
 * List all extracted question items for a job.
 */
app.get('/api/admin/question-imports/:id/items', adminRequired, asyncHandler(async (req, res) => {
  const { review_status } = req.query;
  const params = [req.params.id];
  let sql = `SELECT * FROM question_import_items WHERE import_job_id = ?`;
  if (review_status) { sql += ' AND review_status = ?'; params.push(review_status); }
  sql += ' ORDER BY detected_question_number ASC';

  const items = await db.all(sql, params);
  items.forEach(item => {
    item.option_json         = parseJson(item.option_json, []);
    item.correct_answer_json = parseJson(item.correct_answer_json, []);
  });
  res.json({ items });
}));

/**
 * PATCH /api/admin/question-imports/:id/items/:itemId
 * Edit a single extracted question (stem, options, answer, type, difficulty, domain).
 */
app.patch('/api/admin/question-imports/:id/items/:itemId', adminRequired, asyncHandler(async (req, res) => {
  const { itemId } = req.params;
  const allowed = ['question_text','option_json','correct_answer_json','explanation_text',
                   'question_type','difficulty','domain','reviewer_note','review_status'];
  const updates = [];
  const vals    = [];

  for (const key of allowed) {
    if (key in req.body) {
      updates.push(`${key} = ?`);
      vals.push(['option_json','correct_answer_json'].includes(key)
        ? (typeof req.body[key] === 'string' ? req.body[key] : jsonCol(req.body[key]))
        : req.body[key]);
    }
  }
  if (updates.length === 0) return res.status(400).json({ error: 'No valid fields to update.' });

  vals.push(itemId);
  await db.run(`UPDATE question_import_items SET ${updates.join(', ')} WHERE id = ?`, vals);

  const item = await db.get('SELECT * FROM question_import_items WHERE id = ?', [itemId]);
  if (!item) return res.status(404).json({ error: 'Item not found.' });
  item.option_json         = parseJson(item.option_json, []);
  item.correct_answer_json = parseJson(item.correct_answer_json, []);
  res.json({ item });
}));

/**
 * POST /api/admin/question-imports/:id/items/:itemId/approve
 * Mark a single item as approved (does NOT publish to question_bank yet).
 */
app.post('/api/admin/question-imports/:id/items/:itemId/approve', adminRequired, asyncHandler(async (req, res) => {
  await db.run(
    `UPDATE question_import_items SET review_status = 'approved' WHERE id = ? AND import_job_id = ?`,
    [req.params.itemId, req.params.id]
  );
  // Update job counter
  const cnt = await db.get(
    `SELECT COUNT(*) AS n FROM question_import_items
     WHERE import_job_id = ? AND review_status = 'approved'`, [req.params.id]
  );
  await db.run(
    `UPDATE question_import_jobs SET total_approved = ? WHERE id = ?`,
    [cnt ? Number(cnt.n || cnt.count) : 0, req.params.id]
  );
  res.json({ ok: true });
}));

/**
 * POST /api/admin/question-imports/:id/publish
 * Publish all approved items from this job into question_bank.
 */
app.post('/api/admin/question-imports/:id/publish', adminRequired, asyncHandler(async (req, res) => {
  const job = await db.get('SELECT * FROM question_import_jobs WHERE id = ?', [req.params.id]);
  if (!job) return res.status(404).json({ error: 'Import job not found.' });

  const items = await db.all(
    `SELECT * FROM question_import_items WHERE import_job_id = ? AND review_status = 'approved'`,
    [req.params.id]
  );

  let published = 0;
  const ts = now();

  for (const item of items) {
    // Skip items already published to question_bank (idempotent)
    const alreadyPublished = await db.get(
      `SELECT id FROM question_bank WHERE source_import_item_id = ?`, [item.id]
    );
    if (alreadyPublished) { published++; continue; }

    const qid = uuid();
    await db.run(
      `INSERT INTO question_bank
         (id, course_id, module_id, domain, question_text, option_json, answer_json,
          explanation_text, difficulty, question_type, status, version,
          source_import_item_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 1, ?, ?, ?, ?)`,
      [qid,
       job.course_id,
       job.module_id || null,
       item.domain   || null,
       item.question_text,
       item.option_json,
       item.correct_answer_json,
       item.explanation_text || null,
       item.difficulty || 'medium',
       item.question_type || 'single',
       item.id,
       req.user.sub,
       ts, ts]
    );

    // Write revision record
    await db.run(
      `INSERT INTO question_revisions
         (question_id, changed_by, change_type, new_data_json, changed_at)
       VALUES (?, ?, 'import', ?, ?)`,
      [qid, req.user.sub,
       jsonCol({ source_item_id: item.id, job_id: job.id }),
       ts]
    );

    // Mark source item as published via reviewer_note (review_status CHECK only allows
    // 'pending'|'approved'|'rejected'|'duplicate'; we use reviewer_note as a published marker)
    await db.run(
      `UPDATE question_import_items
       SET reviewer_note = COALESCE(reviewer_note || ' ', '') || '[published:' || ? || ']'
       WHERE id = ?`,
      [qid, item.id]
    );

    published++;
  }

  await db.run(
    `UPDATE question_import_jobs
     SET status = 'published', total_published = ?, completed_at = ?
     WHERE id = ?`,
    [published, ts, req.params.id]
  );

  res.json({ ok: true, published });
}));


// =============================================================================
// QUESTION BANK — CRUD
// =============================================================================

/**
 * GET /api/admin/question-bank
 * List questions with optional filters: course_id, module_id, domain, difficulty, status, q (text search)
 */
app.get('/api/admin/question-bank', adminRequired, asyncHandler(async (req, res) => {
  const { course_id, module_id, domain, difficulty, status, q } = req.query;
  const { limit, offset } = pageParams(req.query, 50);

  let sql    = `SELECT qb.*, c.slug AS course_slug FROM question_bank qb JOIN courses c ON c.id = qb.course_id WHERE 1=1`;
  const params = [];

  if (course_id) { sql += ' AND qb.course_id = ?';  params.push(course_id); }
  if (module_id) { sql += ' AND qb.module_id = ?';  params.push(module_id); }
  if (domain)    { sql += ' AND qb.domain = ?';     params.push(domain); }
  if (difficulty){ sql += ' AND qb.difficulty = ?'; params.push(difficulty); }
  if (status)    { sql += ' AND qb.status = ?';     params.push(status); }
  if (q)         { sql += ` AND qb.question_text LIKE ?`; params.push(`%${q}%`); }

  // Build count query using the same WHERE clauses and params (safe, parameterized)
  let countSql = `SELECT COUNT(*) AS n FROM question_bank qb JOIN courses c ON c.id = qb.course_id WHERE 1=1`;
  const countParams = [];
  if (course_id) { countSql += ' AND qb.course_id = ?';  countParams.push(course_id); }
  if (module_id) { countSql += ' AND qb.module_id = ?';  countParams.push(module_id); }
  if (domain)    { countSql += ' AND qb.domain = ?';     countParams.push(domain); }
  if (difficulty){ countSql += ' AND qb.difficulty = ?'; countParams.push(difficulty); }
  if (status)    { countSql += ' AND qb.status = ?';     countParams.push(status); }
  if (q)         { countSql += ' AND qb.question_text LIKE ?'; countParams.push(`%${q}%`); }

  const total = await db.get(countSql, countParams);

  sql += ' ORDER BY qb.created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const questions = await db.all(sql, params);
  questions.forEach(qrow => {
    qrow.option_json = parseJson(qrow.option_json, []);
    qrow.answer_json = parseJson(qrow.answer_json, []);
  });

  res.json({ questions, total: total ? Number(total.n || total.count) : 0 });
}));

/**
 * POST /api/admin/question-bank
 * Manually create a question.
 */
app.post('/api/admin/question-bank', adminRequired, asyncHandler(async (req, res) => {
  const { course_id, module_id, domain, question_text, option_json,
          answer_json, explanation_text, difficulty, question_type } = req.body;

  if (!course_id || !question_text || !option_json || !answer_json) {
    return res.status(400).json({ error: 'course_id, question_text, option_json, answer_json required.' });
  }

  const qid = uuid();
  const ts  = now();

  await db.run(
    `INSERT INTO question_bank
       (id, course_id, module_id, domain, question_text, option_json, answer_json,
        explanation_text, difficulty, question_type, status, version,
        created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 1, ?, ?, ?, ?)`,
    [qid, course_id, module_id || null, domain || null, question_text,
     typeof option_json === 'string' ? option_json : jsonCol(option_json),
     typeof answer_json === 'string' ? answer_json : jsonCol(answer_json),
     explanation_text || null,
     difficulty || 'medium',
     question_type || 'single',
     req.user.sub, req.user.sub, ts, ts]
  );

  await db.run(
    `INSERT INTO question_revisions (question_id, changed_by, change_type, new_data_json, changed_at)
     VALUES (?, ?, 'create', ?, ?)`,
    [qid, req.user.sub, jsonCol({ question_text, difficulty, question_type }), ts]
  );

  const question = await db.get('SELECT * FROM question_bank WHERE id = ?', [qid]);
  question.option_json = parseJson(question.option_json, []);
  question.answer_json = parseJson(question.answer_json, []);
  res.status(201).json({ question });
}));

/**
 * PATCH /api/admin/question-bank/:questionId
 * Edit an existing question (increments version, writes revision record).
 */
app.patch('/api/admin/question-bank/:questionId', adminRequired, asyncHandler(async (req, res) => {
  const { questionId } = req.params;
  const existing = await db.get('SELECT * FROM question_bank WHERE id = ?', [questionId]);
  if (!existing) return res.status(404).json({ error: 'Question not found.' });

  const allowed = ['domain','question_text','option_json','answer_json','explanation_text',
                   'difficulty','question_type','status','module_id'];
  const updates = ['version = version + 1', 'updated_by = ?', 'updated_at = ?'];
  const vals    = [req.user.sub, now()];

  for (const key of allowed) {
    if (key in req.body) {
      updates.push(`${key} = ?`);
      vals.push(['option_json','answer_json'].includes(key)
        ? (typeof req.body[key] === 'string' ? req.body[key] : jsonCol(req.body[key]))
        : req.body[key]);
    }
  }

  vals.push(questionId);
  await db.run(`UPDATE question_bank SET ${updates.join(', ')} WHERE id = ?`, vals);

  // Revision snapshot
  const prevJson = jsonCol({
    question_text: existing.question_text,
    option_json  : existing.option_json,
    answer_json  : existing.answer_json,
    difficulty   : existing.difficulty,
    status       : existing.status,
    version      : existing.version,
  });
  await db.run(
    `INSERT INTO question_revisions (question_id, changed_by, change_type, previous_data_json, new_data_json, changed_at)
     VALUES (?, ?, 'edit', ?, ?, ?)`,
    [questionId, req.user.sub, prevJson, jsonCol(req.body), now()]
  );

  const question = await db.get('SELECT * FROM question_bank WHERE id = ?', [questionId]);
  question.option_json = parseJson(question.option_json, []);
  question.answer_json = parseJson(question.answer_json, []);
  res.json({ question });
}));

/**
 * DELETE /api/admin/question-bank/:questionId
 * Archive (soft-delete) a question.
 */
app.delete('/api/admin/question-bank/:questionId', adminRequired, asyncHandler(async (req, res) => {
  const { questionId } = req.params;
  const existing = await db.get('SELECT id, status FROM question_bank WHERE id = ?', [questionId]);
  if (!existing) return res.status(404).json({ error: 'Question not found.' });

  const ts = now();
  await db.run(
    `UPDATE question_bank SET status = 'archived', updated_at = ?, updated_by = ? WHERE id = ?`,
    [ts, req.user.sub, questionId]
  );
  await db.run(
    `INSERT INTO question_revisions (question_id, changed_by, change_type, previous_data_json, changed_at)
     VALUES (?, ?, 'archive', ?, ?)`,
    [questionId, req.user.sub, jsonCol({ previous_status: existing.status }), ts]
  );
  res.json({ ok: true, archived: questionId });
}));

/**
 * GET /api/admin/question-bank/:questionId/revisions
 * Full edit history for a question.
 */
app.get('/api/admin/question-bank/:questionId/revisions', adminRequired, asyncHandler(async (req, res) => {
  const revisions = await db.all(
    `SELECT r.*, u.display_name AS changed_by_name
     FROM question_revisions r
     LEFT JOIN users u ON u.id = r.changed_by
     WHERE r.question_id = ?
     ORDER BY r.changed_at DESC`,
    [req.params.questionId]
  );
  revisions.forEach(r => {
    r.previous_data_json = parseJson(r.previous_data_json, null);
    r.new_data_json      = parseJson(r.new_data_json, null);
  });
  res.json({ revisions });
}));

/**
 * POST /api/admin/question-bank/export-js
 * Export published questions for a course as a JS module (QUIZ_BANK format).
 * Body: { course_id, module_id? }
 */
app.post('/api/admin/question-bank/export-js', adminRequired, asyncHandler(async (req, res) => {
  const { course_id, module_id } = req.body;
  if (!course_id) return res.status(400).json({ error: 'course_id required.' });

  const params = [course_id];
  let sql = `SELECT * FROM question_bank WHERE course_id = ? AND status = 'published'`;
  if (module_id) { sql += ' AND module_id = ?'; params.push(module_id); }
  sql += ' ORDER BY created_at ASC';

  const questions = await db.all(sql, params);

  // Build QUIZ_BANK JS structure
  const exportData = questions.map(q => ({
    id          : q.id,
    domain      : q.domain,
    difficulty  : q.difficulty,
    type        : q.question_type,
    question    : q.question_text,
    options     : parseJson(q.option_json, []),
    answer      : parseJson(q.answer_json, []),
    explanation : q.explanation_text || '',
  }));

  const jsContent = `// Auto-generated by Study Buddy Question Bank Export\n// Course: ${course_id}\n// Generated: ${now()}\n// Questions: ${exportData.length}\n\nconst QUIZ_BANK = ${JSON.stringify(exportData, null, 2)};\n\nif (typeof module !== 'undefined') module.exports = QUIZ_BANK;\n`;

  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Content-Disposition', `attachment; filename="quiz_bank_${course_id}.js"`);
  res.send(jsContent);
}));


// =============================================================================
// ERROR HANDLER  — must be registered AFTER all routes
// =============================================================================

// Unknown /api/* paths get a JSON 404, not Express's HTML page.
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const requestId = req.requestId || uuidv4();
  // Upload errors are the client's: file too large -> 413, anything else multer
  // rejects (too many files, unexpected field) -> 400.
  if (err instanceof multer.MulterError) {
    err.status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  }
  // OWASP A09: Log full error server-side
  securityLog('SERVER_ERROR', {
    path: req.path,
    method: req.method,
    status: err.status || 500,
    message: err.message,
    ip: req.ip,
    requestId,
  });
  console.error('[ERROR]', requestId, err.message);

  // OWASP A05: Never leak stack traces or internal details to client
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  const clientMessage = status >= 500
    ? 'Internal server error.'   // Generic message for 5xx
    : (err.message || 'Request failed.');
  res.status(status).json({ error: clientMessage, requestId });
});


// =============================================================================
// START SERVER
// =============================================================================

/**
 * Graceful shutdown: stop accepting connections, let in-flight requests finish
 * (up to SHUTDOWN_GRACE_MS, default 10 s), then close the Postgres pool or SQLite
 * file. A second signal, or the grace period running out, forces the exit.
 */
function installGracefulShutdown(server, { graceMs = envMs(process.env.SHUTDOWN_GRACE_MS, 10_000), exit = process.exit } = {}) {
  let closing = false;
  const shutdown = (signal) => {
    if (closing) { console.warn(`[SHUTDOWN] ${signal} again: exiting now.`); return exit(1); }
    closing = true;
    console.log(`[SHUTDOWN] ${signal}: no new connections; waiting up to ${graceMs} ms for open requests.`);
    const force = setTimeout(() => {
      console.warn('[SHUTDOWN] grace period over: closing remaining connections.');
      if (server.closeAllConnections) server.closeAllConnections();
    }, graceMs);
    force.unref();
    server.close(async () => {
      clearTimeout(force);
      try { await db.close(); } catch (err) { console.error('[SHUTDOWN] closing the database failed:', err.message); }
      console.log('[SHUTDOWN] done.');
      exit(0);
    });
    // Keep-alive sockets with no request in flight would hold close() open.
    if (server.closeIdleConnections) server.closeIdleConnections();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return shutdown;
}

// Only auto-listen when run directly (not when required by tests)
if (require.main === module) {
  // Wait for startup migrations (and, on Postgres, the production demo-account
  // check) before taking traffic. A failed required migration stops the process.
  dbReady.then(() => {
    const server = app.listen(PORT, () => {
      console.log(`Study Buddy API running on http://localhost:${PORT}`);
      // Never print the Postgres password: mask the userinfo part of DATABASE_URL.
      console.log(`  Database : ${IS_PG ? String(process.env.DATABASE_URL).replace(/\/\/[^@/]*@/, '//***@') : (process.env.DB_PATH || './db/studybuddy.db')}`);
      console.log(`  CORS     : ${CORS_ORIGIN}`);
    });
    installGracefulShutdown(server);
  }, (err) => {
    console.error('[FATAL] Database migration failed:', err.message);
    process.exit(1);
  });
}

// For tests: app.locals.dbReady (startup migrations), app.locals.closeDb,
// app.locals.installGracefulShutdown(server, { graceMs, exit }).
app.locals.dbReady = dbReady;
app.locals.closeDb = () => db.close();
app.locals.installGracefulShutdown = installGracefulShutdown;

module.exports = app; // for testing
