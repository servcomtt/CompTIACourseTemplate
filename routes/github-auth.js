'use strict';

/**
 * routes/github-auth.js — "Continue with GitHub" sign-in and sign-up (OAuth app).
 *
 * Flow (authorization code + PKCE, no GitHub token is ever stored):
 *   1. GET  /api/auth/github/start[?invite=CODE]
 *        Sets a short-lived, signed, HttpOnly cookie {state, PKCE verifier, invite}
 *        and redirects the browser to github.com/login/oauth/authorize
 *        (scope read:user user:email).
 *   2. GET  /api/auth/github/callback?code&state
 *        Checks state against the cookie, exchanges the code (client secret +
 *        PKCE verifier), reads /user and /user/emails, and needs a VERIFIED
 *        primary email. Then:
 *          - a user already linked to this GitHub id signs in;
 *          - else a GitHub-only learner account with that verified email (no
 *            password, role student) is linked and signs in. An account that
 *            has a password, or is an instructor or admin, is NEVER linked by
 *            email: anyone can sign up with a password for an address they do
 *            not own (emails are not verified), so linking would hand the
 *            address owner's GitHub sign-in to that account, or a GitHub
 *            account holder an admin's. The flow fails with
 *            #sb_gh_error=password_account: sign in with the password instead;
 *          - else an account is created when REGISTRATION_MODE allows it
 *            (open, or invite with a valid code passed to /start). The account
 *            has no password (password_hash NULL = GitHub-only).
 *        Redirects to PUBLIC_BASE_URL/#sb_gh_ticket=<60 s signed ticket>, or
 *        #sb_gh_error=<code> on failure. The fragment never reaches a server log.
 *   3. POST /api/auth/github/exchange {ticket}
 *        Trades the one-time ticket for the normal app JWT ({token, user}).
 *
 * Config (all server-side, see .env.example and docs/GITHUB_SIGN_IN.md):
 *   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET  — from the GitHub OAuth app
 *   PUBLIC_BASE_URL                        — e.g. https://study.example.com; the
 *     callback is PUBLIC_BASE_URL/api/auth/github/callback and must match the
 *     OAuth app's "Authorization callback URL" exactly.
 *   GITHUB_OAUTH_BASE / GITHUB_API_BASE    — test mocks only; ignored in production.
 * GitHub sign-in is off unless all three main values are set.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const STATE_COOKIE = 'sb_gh_oauth';
const COOKIE_PATH = '/api/auth/github';
const STATE_TTL_S = 600;          // the GitHub consent screen must be finished within 10 min
const TICKET_TTL_S = 60;          // the SPA exchanges the ticket right after the redirect
const TICKET_AUD = 'studybuddy-gh-ticket';
// Only learner accounts without a password may be linked to a GitHub identity by email.
const LINKABLE_ROLES = ['student'];

function loadConfig(isProduction) {
  const clientId = (process.env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GITHUB_CLIENT_SECRET || '').trim();
  const baseRaw = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  let publicBase = '';
  if (baseRaw) {
    try {
      const u = new URL(baseRaw);
      if (u.protocol === 'https:' || (!isProduction && u.protocol === 'http:')) publicBase = u.origin + u.pathname.replace(/\/+$/, '');
    } catch { /* invalid URL: treated as unset */ }
  }
  const override = (name, def) => {
    const v = (process.env[name] || '').trim().replace(/\/+$/, '');
    return v && !isProduction ? v : def;
  };
  const anySet = !!(clientId || clientSecret);
  const enabled = !!(clientId && clientSecret && publicBase);
  if (anySet && !enabled) {
    console.warn('[WARN] GitHub sign-in is off: set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and PUBLIC_BASE_URL'
      + (isProduction ? ' (PUBLIC_BASE_URL must be https in production).' : '.'));
  }
  return {
    enabled, clientId, clientSecret, publicBase,
    callbackUrl: publicBase + '/api/auth/github/callback',
    oauthBase: override('GITHUB_OAUTH_BASE', 'https://github.com'),
    apiBase: override('GITHUB_API_BASE', 'https://api.github.com'),
    secureCookie: publicBase.startsWith('https:'),
  };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function register(app, deps) {
  const {
    db, asyncHandler, securityLog, issueToken, uuid, now, isProduction, hmacKey,
    registrationMode, inviteCodeIndex, secretsEqual, limiter,
  } = deps;
  const cfg = loadConfig(isProduction());
  const usedTickets = new Map();   // jti -> expiry ms (single use within this process)

  // Signed cookie value: base64url(JSON).base64url(HMAC)
  const sign = (s) => b64url(crypto.createHmac('sha256', hmacKey).update('gh-oauth:' + s).digest());
  function packCookie(obj) { const body = b64url(JSON.stringify(obj)); return body + '.' + sign(body); }
  function unpackCookie(v) {
    if (!v || typeof v !== 'string') return null;
    const [body, mac] = v.split('.');
    if (!body || !mac || !secretsEqual(mac, sign(body))) return null;
    try {
      const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return o && typeof o === 'object' && o.exp > Date.now() ? o : null;
    } catch { return null; }
  }
  function setStateCookie(res, value, maxAge) {
    res.append('Set-Cookie', `${STATE_COOKIE}=${value}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`
      + (cfg.secureCookie ? '; Secure' : ''));
  }
  function backToApp(res, key, value) {
    res.set('Cache-Control', 'no-store');
    res.redirect(302, `${cfg.publicBase}/#${key}=${encodeURIComponent(value)}`);
  }

  async function ghJson(url, opts = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(url, { ...opts, signal: ctrl.signal, headers: {
        Accept: 'application/json', 'User-Agent': 'study-buddy-lms', ...(opts.headers || {}) } });
      const data = await r.json().catch(() => null);
      return { ok: r.ok, status: r.status, data };
    } finally { clearTimeout(t); }
  }

  // GET /api/auth/registration reports this so the sign-in form can show the button.
  app.locals.githubSignInEnabled = cfg.enabled;

  app.get('/api/auth/github/start', limiter, (req, res) => {
    if (!cfg.enabled) return res.status(404).json({ error: 'GitHub sign-in is not configured.' });
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const invite = typeof req.query.invite === 'string' ? req.query.invite.trim().slice(0, 200) : '';
    setStateCookie(res, packCookie({ state, verifier, invite, exp: Date.now() + STATE_TTL_S * 1000 }), STATE_TTL_S);
    const q = new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: cfg.callbackUrl, scope: 'read:user user:email',
      state, code_challenge: challenge, code_challenge_method: 'S256', allow_signup: 'true',
    });
    res.set('Cache-Control', 'no-store');
    res.redirect(302, `${cfg.oauthBase}/login/oauth/authorize?${q}`);
  });

  app.get('/api/auth/github/callback', limiter, asyncHandler(async (req, res) => {
    if (!cfg.enabled) return res.status(404).json({ error: 'GitHub sign-in is not configured.' });
    const saved = unpackCookie(readCookie(req, STATE_COOKIE));
    setStateCookie(res, '', 0);   // single use, whatever happens next
    const fail = (code, detail) => {
      securityLog('GITHUB_LOGIN_FAILED', { reason: code, ...(detail || {}), ip: req.ip });
      return backToApp(res, 'sb_gh_error', code);
    };
    if (typeof req.query.error === 'string') return fail('denied');
    const { code, state } = req.query;
    if (!saved || typeof state !== 'string' || !secretsEqual(state, saved.state)) return fail('state');
    if (typeof code !== 'string' || !code || code.length > 200) return fail('code');

    let tok;
    try {
      tok = await ghJson(`${cfg.oauthBase}/login/oauth/access_token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code,
          redirect_uri: cfg.callbackUrl, code_verifier: saved.verifier }),
      });
    } catch (err) { return fail('github_unreachable', { detail: err.message }); }
    const accessToken = tok.ok && tok.data && typeof tok.data.access_token === 'string' ? tok.data.access_token : '';
    if (!accessToken) return fail('exchange', { status: tok.status, gh: tok.data && tok.data.error });

    const auth = { Authorization: `Bearer ${accessToken}`, 'X-GitHub-Api-Version': '2022-11-28' };
    let profile, emails;
    try {
      [profile, emails] = await Promise.all([
        ghJson(`${cfg.apiBase}/user`, { headers: auth }),
        ghJson(`${cfg.apiBase}/user/emails`, { headers: auth }),
      ]);
    } catch (err) { return fail('github_unreachable', { detail: err.message }); }
    const gh = profile.ok && profile.data;
    if (!gh || !Number.isSafeInteger(gh.id)) return fail('profile', { status: profile.status });
    const primary = emails.ok && Array.isArray(emails.data)
      ? emails.data.find(e => e && e.primary && e.verified && typeof e.email === 'string') : null;
    if (!primary) return fail('no_verified_email', { githubId: gh.id });
    const email = primary.email.trim().toLowerCase();
    const githubId = String(gh.id);

    let user = await db.get('SELECT * FROM users WHERE github_id = ?', [githubId]);
    let event = 'GITHUB_LOGIN';
    if (!user) {
      const byEmail = await db.get('SELECT * FROM users WHERE email = ?', [email]);
      if (byEmail) {
        if (byEmail.github_id && byEmail.github_id !== githubId) return fail('linked_elsewhere', { userId: byEmail.id });
        const hasPassword = typeof byEmail.password_hash === 'string' && byEmail.password_hash.length > 0;
        if (hasPassword || !LINKABLE_ROLES.includes(byEmail.role)) {
          return fail('password_account', { userId: byEmail.id, githubId });
        }
        await db.run('UPDATE users SET github_id = ? WHERE id = ?', [githubId, byEmail.id]);
        user = { ...byEmail, github_id: githubId };
        event = 'GITHUB_LINKED';
      }
    }
    if (!user) {
      const mode = registrationMode();
      let inviteIndex = -1;
      if (mode === 'invite') inviteIndex = saved.invite ? inviteCodeIndex(saved.invite) : -1;
      if (mode === 'closed' || (mode === 'invite' && inviteIndex < 0)) {
        return fail(mode === 'closed' ? 'signup_closed' : 'invite_required', { githubId });
      }
      const id = uuid();
      const name = String(gh.name || gh.login || '').slice(0, 100) || null;
      const avatar = typeof gh.avatar_url === 'string' && /^https:\/\//.test(gh.avatar_url) ? gh.avatar_url.slice(0, 500) : null;
      await db.run(
        'INSERT INTO users (id, email, display_name, password_hash, role, avatar_url, github_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, email, name, null, 'student', avatar, githubId]);
      user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
      event = 'USER_REGISTERED';
      securityLog(event, { userId: id, email, via: 'github', ip: req.ip, ...(inviteIndex >= 0 ? { invite: inviteIndex + 1 } : {}) });
    }
    if (!user.is_active && user.is_active !== 1) return fail('disabled', { userId: user.id });
    if (event !== 'USER_REGISTERED') securityLog(event, { userId: user.id, email, ip: req.ip });

    const ticket = jwt.sign({ sub: user.id, jti: b64url(crypto.randomBytes(16)) }, hmacKey,
      { algorithm: 'HS256', expiresIn: TICKET_TTL_S, issuer: 'studybuddy-api', audience: TICKET_AUD });
    return backToApp(res, 'sb_gh_ticket', ticket);
  }));

  app.post('/api/auth/github/exchange', limiter, asyncHandler(async (req, res) => {
    if (!cfg.enabled) return res.status(404).json({ error: 'GitHub sign-in is not configured.' });
    const ticket = req.body && req.body.ticket;
    let claims;
    try {
      claims = jwt.verify(String(ticket || ''), hmacKey, { algorithms: ['HS256'], issuer: 'studybuddy-api', audience: TICKET_AUD });
    } catch {
      securityLog('GITHUB_TICKET_INVALID', { ip: req.ip });
      return res.status(401).json({ error: 'Sign-in link expired. Try again.' });
    }
    const t = Date.now();
    for (const [k, exp] of usedTickets) if (exp < t) usedTickets.delete(k);
    if (!claims.jti || usedTickets.has(claims.jti)) {
      securityLog('GITHUB_TICKET_REPLAY', { userId: claims.sub, ip: req.ip });
      return res.status(401).json({ error: 'Sign-in link already used.' });
    }
    usedTickets.set(claims.jti, claims.exp * 1000);
    const user = await db.get('SELECT * FROM users WHERE id = ?', [claims.sub]);
    if (!user || (!user.is_active && user.is_active !== 1)) return res.status(403).json({ error: 'Account disabled.' });
    await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [now(), user.id]);
    res.set('Cache-Control', 'no-store');
    res.json({ token: issueToken(user),
      user: { id: user.id, email: user.email, display_name: user.display_name, role: user.role } });
  }));

  return cfg;
}

module.exports = { register, loadConfig };
