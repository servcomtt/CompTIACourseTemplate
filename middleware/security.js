'use strict';

const { randomUUID, timingSafeEqual } = require('crypto');

/**
 * OWASP Security Middleware for Study Buddy API
 *
 * Covers:
 *   A01:2025 – Broken Access Control         (CORS, auth checks)
 *   A02:2025 – Security Misconfiguration     (secure headers, disable x-powered-by)
 *   A03:2025 – Software Supply Chain Failures (tracked via SBOM/docs)
 *   A04:2025 – Cryptographic Failures        (HSTS, secret hygiene)
 *   A05:2025 – Injection                     (input sanitization)
 *   A07:2025 – Identification/Auth Failures (brute-force protection, password policy)
 *   A09:2025 – Security Logging & Monitoring (security event logger)
 *   A10:2025 – SSRF                          (service callback restrictions)
 */

// Code labs (course.config.js codeLabs.skulpt) load Skulpt from jsDelivr; allow exactly those two files.
let SKULPT_SRC = '';
try {
  const course = require('../course.config.js');
  if (course.codeLabs && course.codeLabs.skulpt) {
    SKULPT_SRC = ' https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt.min.js https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt-stdlib.js';
  }
} catch { /* no course config: no code labs */ }

function isProduction() {
  // Trimmed: a stray space in NODE_ENV must not silently disable the
  // production guards that refuse to start on a default secret.
  return String(process.env.NODE_ENV || '')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF\u180E]/g, '')
    .toLowerCase() === 'production';
}

function requestContext() {
  return (req, res, next) => {
    const incoming = typeof req.headers['x-request-id'] === 'string'
      ? req.headers['x-request-id'].trim()
      : '';
    const requestId = incoming && incoming.length <= 128 ? incoming : randomUUID();
    req.requestId = requestId;
    res.set('X-Request-Id', requestId);
    next();
  };
}

function parseAllowedOrigins(rawOrigins, fallback = 'http://localhost:3000,http://localhost:3001') {
  const source = typeof rawOrigins === 'string' && rawOrigins.trim()
    ? rawOrigins
    : fallback;

  return [...new Set(
    String(source)
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  )];
}

function createCorsOriginHandler(rawOrigins, fallback = 'http://localhost:3000,http://localhost:3001') {
  const allowedOrigins = parseAllowedOrigins(rawOrigins, fallback);
  const allowAll = allowedOrigins.includes('*');

  if (allowAll && isProduction()) {
    console.error('[SECURITY] CORS allows all origins in production — set CORS_ORIGIN to specific domains');
  }

  return (origin, callback) => {
    if (!origin || allowAll || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    securityLog('CORS_REJECTED', { origin });
    // status 403: the error handler answers 403 JSON instead of a 500.
    const err = new Error('Origin not allowed.');
    err.status = 403;
    return callback(err);
  };
}

function warnOnInsecureConfig(serviceName, checks = []) {
  const insecure = checks.filter((check) => {
    const value = typeof check.value === 'string' ? check.value.trim() : check.value;
    if (check.required && !value) return true;
    return (check.disallowedValues || []).includes(value);
  });

  if (!insecure.length) return;

  const label = insecure.map((check) => check.name).join(', ');
  const message = `[WARN] ${serviceName}: insecure configuration detected for ${label}.`;

  if (isProduction()) {
    console.error(message);
  } else {
    console.warn(message);
  }
}

// ── Rate Limiter (in-memory, suitable for single-instance) ───────────────────

class RateLimiter {
  constructor({ windowMs = 60000, maxRequests = 100, message = 'Too many requests.' } = {}) {
    this.windowMs    = windowMs;
    this.maxRequests = maxRequests;
    this.message     = message;
    this._store      = new Map();
    // Cleanup expired entries every 5 minutes
    this._timer = setInterval(() => this._cleanup(), 5 * 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  _cleanup() {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, entry] of this._store) {
      if (entry.resetAt < cutoff) this._store.delete(key);
    }
  }

  _getKey(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
  }

  middleware() {
    return (req, res, next) => {
      const key = this._getKey(req);
      const now = Date.now();
      let entry = this._store.get(key);

      if (!entry || now > entry.resetAt) {
        entry = { count: 0, resetAt: now + this.windowMs };
        this._store.set(key, entry);
      }

      entry.count++;

      // Set standard rate-limit headers
      res.set('X-RateLimit-Limit', String(this.maxRequests));
      res.set('X-RateLimit-Remaining', String(Math.max(0, this.maxRequests - entry.count)));
      res.set('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

      if (entry.count > this.maxRequests) {
        res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
        return res.status(429).json({ error: this.message });
      }
      next();
    };
  }
}

// ── Security Headers (OWASP A05 + A02) ──────────────────────────────────────

function securityHeaders() {
  return (req, res, next) => {
    // Prevent MIME sniffing
    res.set('X-Content-Type-Options', 'nosniff');

    // Prevent clickjacking
    res.set('X-Frame-Options', 'DENY');

    // XSS protection (legacy browsers)
    res.set('X-XSS-Protection', '0');  // Modern recommendation: disable buggy filter

    // Referrer policy — don't leak full URL
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');

    // Permissions policy — disable dangerous APIs
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

    // Isolate the browsing context from cross-origin popups. Safe for this SPA.
    res.set('Cross-Origin-Opener-Policy', 'same-origin');

    // Content Security Policy
    // index.html uses inline <script> blocks and onclick handlers. CSP3 ignores
    // 'unsafe-inline' once a nonce is present, which would freeze the UI. Emit a
    // nonce only after those scripts are extracted to external files.
    res.set('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'" + SKULPT_SRC,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
      "upgrade-insecure-requests",
    ].join('; '));

    // HSTS — force HTTPS (only in production)
    if (isProduction()) {
      res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }

    // Remove Express fingerprint
    res.removeHeader('X-Powered-By');

    next();
  };
}

// ── Input Sanitization (OWASP A03) ───────────────────────────────────────────

const DANGEROUS_PATTERNS = [
  /<script[\s>]/i,
  /javascript:/i,
  /on\w+\s*=/i,       // onclick=, onerror=, etc.
  /data:text\/html/i,
  /vbscript:/i,
];

function deepSanitize(obj) {
  // Do not HTML-encode request bodies. Encoding here mutated passwords that
  // contain '<' and quiz text that contains markup, while XSS still has to be
  // handled at render time. Prototype-pollution keys are dropped.
  if (typeof obj === 'string') return obj;
  if (Array.isArray(obj)) return obj.map(deepSanitize);
  if (obj && typeof obj === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      clean[k] = deepSanitize(v);
    }
    return clean;
  }
  return obj;
}

function inputSanitizer() {
  return (req, res, next) => {
    if (req.body && typeof req.body === 'object') {
      req.body = deepSanitize(req.body);
    }
    if (req.query && typeof req.query === 'object') {
      req.query = deepSanitize(req.query);
    }
    next();
  };
}

// ── Request Size Limiter (OWASP A04) ─────────────────────────────────────────

function bodySizeLimit(maxBytes = 1024 * 1024) {  // 1 MB default for JSON
  return (req, res, next) => {
    const contentType = String(req.headers['content-type'] || '');
    // Multipart uploads have their own multer fileSize cap (50 MB on import).
    // Applying the JSON 1 MB cap here rejected legitimate question-import files.
    if (contentType.toLowerCase().includes('multipart/form-data')) return next();
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    if (contentLength > maxBytes) {
      return res.status(413).json({ error: 'Request body too large.' });
    }
    next();
  };
}

// A secret copied from .env.example or left at a dev default is public (the
// example file is in the repository), so anyone could forge tokens with it.
const PLACEHOLDER_SECRET_RE = /^(replace[-_ ]?with|dev-|change[-_ ]?me|your[-_]|example|placeholder|secret$|password$)/i;
const MIN_SECRET_LENGTH = 16;
function isWeakSecret(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v.length < MIN_SECRET_LENGTH) return true;
  if (PLACEHOLDER_SECRET_RE.test(v)) return true;
  return /CHANGE[-_ ]?(ME|IN[-_ ]?PRODUCTION)/i.test(v);
}

function secretsEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length === 0 || right.length === 0) return false;
  if (left.length !== right.length) {
    timingSafeEqual(left, Buffer.alloc(left.length));
    return false;
  }
  return timingSafeEqual(left, right);
}

// ── Password Policy (OWASP A07) ─────────────────────────────────────────────

const PASSWORD_POLICY = {
  minLength:    12,
  maxLength:    128,
  requireUpper: true,
  requireLower: true,
  requireDigit: true,
  requireSpecial: true,
};

function validatePassword(password) {
  const errors = [];
  if (!password || typeof password !== 'string') {
    return { valid: false, errors: ['Password is required.'] };
  }
  if (password.length < PASSWORD_POLICY.minLength) {
    errors.push(`Password must be at least ${PASSWORD_POLICY.minLength} characters.`);
  }
  if (password.length > PASSWORD_POLICY.maxLength) {
    errors.push(`Password must be at most ${PASSWORD_POLICY.maxLength} characters.`);
  }
  if (PASSWORD_POLICY.requireUpper && !/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter.');
  }
  if (PASSWORD_POLICY.requireLower && !/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter.');
  }
  if (PASSWORD_POLICY.requireDigit && !/[0-9]/.test(password)) {
    errors.push('Password must contain at least one digit.');
  }
  if (PASSWORD_POLICY.requireSpecial && !/[^A-Za-z0-9]/.test(password)) {
    errors.push('Password must contain at least one special character.');
  }

  // Check for common weak passwords
  const COMMON_WEAK = ['password', '12345678', 'qwerty', 'admin', 'letmein', 'welcome', 'changeme'];
  if (COMMON_WEAK.some(w => password.toLowerCase().includes(w))) {
    errors.push('Password contains a commonly-used word and is too easy to guess.');
  }

  return { valid: errors.length === 0, errors };
}

// ── Email Validation (OWASP A03) ─────────────────────────────────────────────

function validateEmail(email) {
  if (!email || typeof email !== 'string') return false;
  // RFC 5322 simplified — reject obvious injection attempts
  const re = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  if (!re.test(email)) return false;
  if (email.length > 254) return false;   // RFC 5321 max
  return true;
}

// ── Security Event Logger (OWASP A09) ────────────────────────────────────────

function securityLog(event, details = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    event,
    ...details,
  };
  // In production, ship to SIEM/log aggregator
  console.log('[SECURITY]', JSON.stringify(entry));
}

// ── Account Lockout (OWASP A07) ─────────────────────────────────────────────

class AccountLockout {
  constructor({ maxAttempts = 5, lockoutMinutes = 15 } = {}) {
    this.maxAttempts    = maxAttempts;
    this.lockoutMs      = lockoutMinutes * 60 * 1000;
    this._store         = new Map();
    this._timer = setInterval(() => this._cleanup(), 10 * 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  _cleanup() {
    const now = Date.now();
    for (const [key, entry] of this._store) {
      if (now > entry.resetAt) this._store.delete(key);
    }
  }

  recordFailure(identifier) {
    const now = Date.now();
    let entry = this._store.get(identifier);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + this.lockoutMs };
      this._store.set(identifier, entry);
    }
    entry.count++;
    if (entry.count >= this.maxAttempts) {
      securityLog('ACCOUNT_LOCKED', { identifier, attempts: entry.count });
    }
    return entry.count;
  }

  isLocked(identifier) {
    const entry = this._store.get(identifier);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      this._store.delete(identifier);
      return false;
    }
    return entry.count >= this.maxAttempts;
  }

  reset(identifier) {
    this._store.delete(identifier);
  }
}

// ── CSRF Protection Header Check (OWASP A08) ────────────────────────────────
// For API-only servers: require a custom header on state-changing requests.
// Browsers won't send custom headers cross-origin without CORS preflight approval.

function csrfHeaderCheck() {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    // Check for custom header (any value) — proves request is from our app
    if (!req.headers['x-requested-with'] && !req.headers['x-csrf-token']) {
      // Allow if it's a same-origin request with JSON content type
      const ct = req.headers['content-type'] || '';
      if (ct.includes('application/json')) return next();
      return res.status(403).json({ error: 'Missing CSRF protection header.' });
    }
    next();
  };
}

// ── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  RateLimiter,
  isProduction,
  requestContext,
  parseAllowedOrigins,
  createCorsOriginHandler,
  warnOnInsecureConfig,
  securityHeaders,
  inputSanitizer,
  bodySizeLimit,
  validatePassword,
  validateEmail,
  securityLog,
  AccountLockout,
  csrfHeaderCheck,
  secretsEqual,
  isWeakSecret,
  PASSWORD_POLICY,
};
