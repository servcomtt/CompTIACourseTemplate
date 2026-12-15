/**
 * Study Buddy — Database Sync Client  v1.0
 * =========================================
 * Drop-in layer between the SPA and the Study Buddy API server.
 *
 * Load this BEFORE labs.js and the main inline <script>:
 *   <script src="db-client.js"></script>
 *
 * What it does:
 *   1. Wraps saveState() / loadSettings() / saveSettings() so every write
 *      also syncs to the server (best-effort, non-blocking).
 *   2. On page load, if the user is signed in, fetches server state and
 *      merges it with localStorage (server wins on conflicts).
 *   3. Injects a minimal login/register UI into the topbar when no token.
 *   4. Queues failed sync calls and retries them when back online.
 *   5. Falls back silently to localStorage-only when the server is unreachable.
 *
 * Configuration (set before this script loads, or rely on defaults):
 *   window.SB_API_URL  = 'http://localhost:3001'  // API server base URL
 *   window.SB_COURSE   = 'course-slug'             // current course slug (index.html sets it from course.config.js)
 */

(function () {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────

  // '' means same origin (index.html sets that when served over http/https); only an
  // unset value falls back to the dev server. (Before template-v9 '' fell through to
  // localhost:3001, so sign-in only worked on that address.)
  const API_URL    = typeof window.SB_API_URL === 'string' ? window.SB_API_URL : 'http://localhost:3001';
  const COURSE     = window.SB_COURSE    || 'course';
  const TOKEN_KEY  = 'sb_token';
  const USER_KEY   = 'sb_user';
  const QUEUE_KEY  = 'sb_sync_queue';

  // ── Token helpers ─────────────────────────────────────────────────────────

  function getToken()       { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } }
  function setToken(t)      { try { localStorage.setItem(TOKEN_KEY, t); } catch {} }
  function clearToken()     { try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch {} }
  function getUser()        { try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { return null; } }
  function setUser(u)       { try { localStorage.setItem(USER_KEY, JSON.stringify(u)); } catch {} }
  function isLoggedIn()     { return !!getToken(); }
  function _esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Fetch wrapper ─────────────────────────────────────────────────────────

  async function apiFetch(method, path, body) {
    const token = getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    // AbortSignal.timeout() is not available in Safari < 16 / Firefox < 100.
    // Use an AbortController + setTimeout for broad compatibility.
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), 8000);
    let res;
    try {
      res = await fetch(API_URL + path, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (res.status === 401) { clearToken(); renderAuthUI(); return null; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  // ── Offline sync queue ────────────────────────────────────────────────────
  // Holds {method, path, body} objects; drained on next online event.

  function enqueue(item) {
    try {
      const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      q.push({ ...item, ts: Date.now() });
      // Keep at most 50 queued items to avoid unbounded growth
      if (q.length > 50) q.splice(0, q.length - 50);
      localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    } catch {}
  }

  async function drainQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      if (!q.length) return;
      const failed = [];
      for (const item of q) {
        try { await apiFetch(item.method, item.path, item.body); }
        catch { failed.push(item); }
      }
      localStorage.setItem(QUEUE_KEY, JSON.stringify(failed));
    } catch {}
  }

  window.addEventListener('online', () => { if (isLoggedIn()) drainQueue(); });

  // ── Best-effort sync helper ────────────────────────────────────────────────
  // Sends to server; on failure, queues for later retry. Never throws.

  async function syncToServer(method, path, body) {
    if (!isLoggedIn()) return;
    try {
      await apiFetch(method, path, body);
    } catch {
      enqueue({ method, path, body });
    }
  }

  // ── Auth: login / register / logout ───────────────────────────────────────

  window.SbAuth = {

    async login(email, password) {
      const data = await apiFetch('POST', '/api/auth/login', { email, password });
      if (!data) return null;
      setToken(data.token);
      setUser(data.user);
      await SbAuth.syncFromServer();
      renderAuthUI();
      return data.user;
    },

    async register(email, password, display_name, invite_code) {
      const body = { email, password, display_name };
      if (invite_code) body.invite_code = invite_code;
      const data = await apiFetch('POST', '/api/auth/register', body);
      if (!data) return null;
      setToken(data.token);
      setUser(data.user);
      renderAuthUI();
      return data.user;
    },

    /** Full-page redirect to GitHub; the server sends the browser back with #sb_gh_ticket=… */
    startGithub(inviteCode) {
      const q = inviteCode ? '?invite=' + encodeURIComponent(inviteCode) : '';
      window.location.assign(API_URL + '/api/auth/github/start' + q);
    },

    /** Trades the one-time ticket from the GitHub redirect for the normal session token. */
    async finishGithub(ticket) {
      const data = await apiFetch('POST', '/api/auth/github/exchange', { ticket });
      if (!data) return null;
      setToken(data.token);
      setUser(data.user);
      await SbAuth.syncFromServer();
      renderAuthUI();
      return data.user;
    },

    logout() {
      clearToken();
      // Keep localStorage state so offline use still works
      renderAuthUI();
    },

    async syncFromServer() {
      if (!isLoggedIn()) return;
      try {
        // Pull settings
        const me = await apiFetch('GET', '/api/auth/me');
        if (me?.settings_json && Object.keys(me.settings_json).length) {
          try { localStorage.setItem('sx_settings', JSON.stringify(me.settings_json)); } catch {}
          if (typeof applySettings === 'function') applySettings(me.settings_json);
        }

        // Pull module progress
        const progress = await apiFetch('GET', `/api/progress/${COURSE}`);
        if (progress) {
          try {
            const localState = JSON.parse(localStorage.getItem(`${COURSE}_state`) || '{}');
            // Server wins: merge server data into local state
            for (const [slug, mp] of Object.entries(progress)) {
              if (!localState.progress) localState.progress = {};
              if (!localState.notes)    localState.notes    = {};
              if (!localState.topicsSeen) localState.topicsSeen = {};
              if (!localState.quizScore)  localState.quizScore  = {};
              if (!localState.quizCorrect)  localState.quizCorrect  = {};
              if (!localState.quizAttempted) localState.quizAttempted = {};
              if (!localState.fcIndex)   localState.fcIndex   = {};
              if (!localState.chTab)     localState.chTab     = {};
              if (!localState.completed) localState.completed = [];

              localState.progress[slug]      = mp.progress_pct;
              localState.notes[slug]         = mp.notes_text || '';
              localState.topicsSeen[slug]    = mp.topics_seen || [];
              localState.quizScore[slug]     = mp.quiz_score || 0;
              localState.quizCorrect[slug]   = mp.quiz_correct || 0;
              localState.quizAttempted[slug] = mp.quiz_attempted || 0;
              localState.fcIndex[slug]       = mp.flashcard_index || 0;
              localState.chTab[slug]         = mp.active_tab || 0;
              if (mp.is_complete && !localState.completed.includes(slug))
                localState.completed.push(slug);
            }
            localStorage.setItem(`${COURSE}_state`, JSON.stringify(localState));
            // Refresh the in-memory state object if the SPA has loaded it
            if (typeof state !== 'undefined' && typeof updateProgressUI === 'function') {
              try { Object.assign(state, localState); updateProgressUI(); } catch {}
            }
          } catch {}
        }
      } catch {
        // Server unreachable — silently use localStorage
      }
    }
  };

  // ── Patch saveState ────────────────────────────────────────────────────────
  // Called after every user interaction. We piggy-back server sync here.

  let _patchApplied    = false;
  let _pushDebounceId  = null;

  function patchSaveState() {
    if (_patchApplied) return;
    if (typeof saveState !== 'function') return; // not yet loaded
    _patchApplied = true;

    const _orig = saveState;
    window.saveState = function () {
      _orig();                          // always write localStorage first
      debouncedPushProgress();          // debounced fire-and-forget to server
    };
  }

  // Debounce: wait 2 s of inactivity before sending progress.
  // This prevents 8-requests-per-keystroke bursts when the user types notes.
  function debouncedPushProgress() {
    if (_pushDebounceId) clearTimeout(_pushDebounceId);
    _pushDebounceId = setTimeout(() => {
      _pushDebounceId = null;
      pushProgressToServer();
    }, 2000);
  }

  async function pushProgressToServer() {
    if (!isLoggedIn()) return;
    try {
      const s = JSON.parse(localStorage.getItem(`${COURSE}_state`) || '{}');
      const chapters = Object.keys(s.progress || {});
      for (const ch of chapters) {
        await syncToServer('PUT', `/api/progress/${COURSE}/${ch}`, {
          progress_pct:    s.progress?.[ch]       || 0,
          active_tab:      s.chTab?.[ch]          || 0,
          topics_seen:     s.topicsSeen?.[ch]     || [],
          topic_current:   s.topicCurrent?.[ch]   || 0,
          flashcard_index: s.fcIndex?.[ch]        || 0,
          quiz_index:      s.quizIndex?.[ch]      || 0,
          quiz_score:      s.quizScore?.[ch]      || null,
          quiz_correct:    s.quizCorrect?.[ch]    || 0,
          quiz_attempted:  s.quizAttempted?.[ch]  || 0,
          notes_text:      s.notes?.[ch]          || null
        });
      }
    } catch {}
  }

  // ── Patch saveSettings ─────────────────────────────────────────────────────

  function patchSaveSettings() {
    if (typeof saveSettings !== 'function') return;
    const _orig = saveSettings;
    window.saveSettings = function (s) {
      _orig(s);
      syncToServer('PATCH', '/api/auth/settings', { settings: s });
    };
  }

  // ── Auth UI ────────────────────────────────────────────────────────────────
  // Injects a tiny login widget into #topbar when no token is present.

  function renderAuthUI() {
    let container = document.getElementById('sb-auth-widget');
    if (!container) {
      container = document.createElement('div');
      container.id = 'sb-auth-widget';
      container.style.cssText = 'display:flex;align-items:center;gap:8px;margin-left:8px;flex-shrink:0';
      const topbarActions = document.querySelector('#topbar .topbar-actions');
      if (topbarActions) topbarActions.prepend(container);
    }

    if (isLoggedIn()) {
      const user = getUser();
      const safeEmail = _esc(user?.email || '');
      const safeName  = _esc(user?.display_name || user?.email || 'Signed in');
      container.innerHTML = `
        <span style="font-size:12px;color:var(--text-muted);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
              title="${safeEmail}">
          👤 ${safeName}
        </span>
        <button onclick="SbAuth.logout()"
          style="font-size:12px;padding:5px 10px;border-radius:6px;border:1.5px solid var(--border);
                 background:none;color:var(--text-muted);cursor:pointer">
          Sign out
        </button>`;
    } else {
      container.innerHTML = `
        <button onclick="SbUi.openAuthModal('login')"
          style="font-size:12px;padding:5px 14px;border-radius:6px;
                 border:1.5px solid var(--primary);background:none;
                 color:var(--primary);font-weight:600;cursor:pointer">
          Sign in
        </button>
        <button onclick="SbUi.openAuthModal('register')"
          style="font-size:12px;padding:5px 14px;border-radius:6px;
                 background:var(--primary);color:#fff;border:none;
                 font-weight:600;cursor:pointer">
          Register
        </button>`;
    }
  }

  // ── Auth Modal ─────────────────────────────────────────────────────────────

  window.SbUi = {

    openAuthModal(mode) {
      const fieldStyle = 'width:100%;padding:10px 12px;border:1.5px solid var(--border,#e0e0e0);border-radius:8px;font-size:14px;margin-bottom:10px;box-sizing:border-box;background:var(--card-bg,#fff);color:var(--text,#202124)';
      let modal = document.getElementById('sb-auth-modal-backdrop');
      const previouslyFocused = document.activeElement;
      function closeAuthModal() {
        document.body.style.overflow = '';
        if (modal && modal.parentNode) modal.remove();
        if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
          try { previouslyFocused.focus(); } catch { /* ignore */ }
        }
      }
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'sb-auth-modal-backdrop';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:500;display:flex;align-items:center;justify-content:center;padding:16px';
        modal.addEventListener('click', (e) => { if (e.target === modal) closeAuthModal(); });
        document.body.appendChild(modal);
      }
      modal.innerHTML = '';
      document.body.style.overflow = 'hidden';
      const isLogin = mode === 'login';
      const panel = document.createElement('div');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-labelledby', 'sb-auth-title');
      panel.style.cssText = 'background:var(--card-bg,#fff);color:var(--text,#202124);border-radius:16px;padding:32px;width:360px;max-width:96vw;max-height:90vh;overflow:auto;box-shadow:0 24px 64px rgba(0,0,0,0.28);font-family:inherit;position:relative';
      panel.innerHTML = `
        <button type="button" id="sb-auth-close" aria-label="Close"
          style="position:absolute;top:12px;right:12px;border:none;background:none;font-size:18px;cursor:pointer;color:var(--text-muted,#5f6368);line-height:1">✕</button>
        <h3 id="sb-auth-title" style="margin:0 0 6px;font-size:18px">${isLogin ? 'Sign In' : 'Create Account'}</h3>
        <p style="margin:0 0 20px;font-size:13px;color:var(--text-muted,#5f6368)">
          ${isLogin ? 'Sync your study progress across devices.' : 'Create a free account to save your progress.'}
        </p>
        ${!isLogin ? `<label for="sb-auth-name" style="display:block;font-size:12px;font-weight:600;margin-bottom:4px">Display name</label>
        <input id="sb-auth-name" type="text" autocomplete="nickname" placeholder="Optional"
          style="${fieldStyle}">` : ''}
        ${!isLogin ? `<div id="sb-auth-invite-wrap" hidden>
        <label for="sb-auth-invite" style="display:block;font-size:12px;font-weight:600;margin-bottom:4px">Invite code</label>
        <input id="sb-auth-invite" type="text" autocomplete="off" placeholder="From your invitation"
          style="${fieldStyle}"></div>` : ''}
        <label for="sb-auth-email" style="display:block;font-size:12px;font-weight:600;margin-bottom:4px">Email</label>
        <input id="sb-auth-email" type="email" autocomplete="username" placeholder="you@example.com" required
          style="${fieldStyle}">
        <label for="sb-auth-pass" style="display:block;font-size:12px;font-weight:600;margin-bottom:4px">Password</label>
        <input id="sb-auth-pass" type="password" autocomplete="${isLogin ? 'current-password' : 'new-password'}" placeholder="12+ chars, mixed case, digit, symbol" required
          style="${fieldStyle}">
        <div id="sb-auth-error" role="alert" style="color:#ea4335;font-size:12px;min-height:18px;margin-bottom:10px"></div>
        <button id="sb-auth-submit" type="button"
          style="width:100%;padding:11px;background:var(--primary,#1a73e8);color:#fff;border:none;
                 border-radius:8px;font-size:14px;font-weight:700;cursor:pointer;margin-bottom:12px">
          ${isLogin ? 'Sign In' : 'Create Account'}
        </button>
        <div id="sb-auth-github-wrap" hidden>
          <div aria-hidden="true" style="display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:12px;color:var(--text-muted,#5f6368)">
            <span style="flex:1;height:1px;background:var(--border,#e0e0e0)"></span>or<span style="flex:1;height:1px;background:var(--border,#e0e0e0)"></span>
          </div>
          <button id="sb-auth-github" type="button"
            style="width:100%;padding:10px;display:flex;align-items:center;justify-content:center;gap:8px;
                   background:#24292f;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;margin-bottom:12px">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
            Continue with GitHub
          </button>
        </div>
        <p style="text-align:center;font-size:12px;color:var(--text-muted,#5f6368);margin:0">
          ${isLogin
            ? `No account? <a href="#" onclick="SbUi.openAuthModal('register');return false"
                style="color:var(--primary,#1a73e8);font-weight:600">Register free</a>`
            : `Have an account? <a href="#" onclick="SbUi.openAuthModal('login');return false"
                style="color:var(--primary,#1a73e8);font-weight:600">Sign in</a>`}
        </p>`;

      modal.appendChild(panel);
      const emailField = document.getElementById('sb-auth-email');
      if (emailField) emailField.focus();

      document.getElementById('sb-auth-close').onclick = closeAuthModal;

      // Sign-up policy: show the invite field, or explain that sign-up is closed.
      // Also shows "Continue with GitHub" when the server has it configured (the
      // static GitHub Pages build has no server, so the button stays hidden there).
      apiFetch('GET', '/api/auth/registration').then(info => {
        const mode = info && info.mode;
        const ghWrap = document.getElementById('sb-auth-github-wrap');
        if (info && info.github === true && ghWrap && (isLogin || mode !== 'closed')) ghWrap.hidden = false;
        if (isLogin) return;
        const wrap = document.getElementById('sb-auth-invite-wrap');
        if (mode === 'invite' && wrap) wrap.hidden = false;
        if (mode === 'closed') {
          const btn = document.getElementById('sb-auth-submit');
          const errEl = document.getElementById('sb-auth-error');
          if (btn) btn.disabled = true;
          if (errEl) errEl.textContent = 'Sign-up is closed. Ask the site administrator for an account.';
        }
      }).catch(() => { /* offline or no server (static build): leave the form as is */ });

      document.getElementById('sb-auth-github').onclick = () => {
        const invite = document.getElementById('sb-auth-invite');
        const inviteWrap = document.getElementById('sb-auth-invite-wrap');
        const code = invite && inviteWrap && !inviteWrap.hidden ? invite.value.trim() : '';
        if (inviteWrap && !inviteWrap.hidden && !code) {
          document.getElementById('sb-auth-error').textContent = 'Enter your invite code first, then continue with GitHub.';
          invite.focus();
          return;
        }
        SbAuth.startGithub(code);
      };

      panel.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); closeAuthModal(); return; }
        if (e.key === 'Enter' && e.target && e.target.id !== 'sb-auth-submit') {
          document.getElementById('sb-auth-submit').click();
        }
        if (e.key === 'Tab') {
          const focusable = [...panel.querySelectorAll('button, [href], input, select, textarea')].filter(el => !el.disabled);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      });

      document.getElementById('sb-auth-submit').onclick = async () => {
        const email    = document.getElementById('sb-auth-email')?.value?.trim();
        const password = document.getElementById('sb-auth-pass')?.value;
        const name     = document.getElementById('sb-auth-name')?.value?.trim();
        const invite   = document.getElementById('sb-auth-invite')?.value?.trim();
        const errEl    = document.getElementById('sb-auth-error');
        const btn      = document.getElementById('sb-auth-submit');

        if (!email || !password) { errEl.textContent = 'Email and password are required.'; return; }
        btn.textContent = isLogin ? 'Signing in…' : 'Creating account…';
        btn.disabled = true;
        errEl.textContent = '';

        try {
          const user = isLogin
            ? await SbAuth.login(email, password)
            : await SbAuth.register(email, password, name || undefined, invite || undefined);
          if (user) {
            closeAuthModal();
            if (typeof updateProgressUI === 'function') updateProgressUI();
          } else {
            errEl.textContent = isLogin
              ? 'Sign in failed. Check your email and password.'
              : 'Could not create the account. Try a different email.';
            btn.textContent = isLogin ? 'Sign In' : 'Create Account';
            btn.disabled = false;
          }
        } catch (err) {
          errEl.textContent = err.message || 'Something went wrong. Try again.';
          btn.textContent = isLogin ? 'Sign In' : 'Create Account';
          btn.disabled = false;
        }
      };
    }
  };

  // ── Lab helpers ────────────────────────────────────────────────────────────
  //
  // Two execution modes are supported transparently:
  //
  //   DOCKER mode  (when window.SB_ORCH_URL is set)
  //     Provisions an isolated Docker container via the Lab Orchestrator,
  //     sends code to the container for real server-side execution, and
  //     reports completion back to the LMS via an orchestrator webhook.
  //
  //   SKULPT mode  (fallback — offline or no orchestrator configured)
  //     All Python runs in-browser via Skulpt.  Results are reported
  //     directly to the LMS API from the client.
  //
  // Public API (consumed by labs.js):
  //   SbLabs.startAttempt(activityId)          → { attempt_id, attempt_number }
  //   SbLabs.provision(activityId, labType)    → { session_id } | null
  //   SbLabs.execCode(sessionId, code, timeout) → { stdout, stderr, exit_code }
  //   SbLabs.resetSession(sessionId)           → void
  //   SbLabs.cleanupSession(sessionId)         → void
  //   SbLabs.submitAttempt(attemptId, opts)    → void  (LMS direct)
  //   SbLabs.submitDockerAttempt(sessionId, opts) → void (via orchestrator)
  //   SbLabs.logEvent(attemptId, type, payload) → void
  //   SbLabs.isDockerMode()                   → boolean

  const ORCH_URL = window.SB_ORCH_URL || null; // e.g. 'http://localhost:3002'

  /** Fetch helper that talks to the Lab Orchestrator (no auth header needed). */
  async function orchFetch(method, path, body) {
    if (!ORCH_URL) throw new Error('SB_ORCH_URL is not configured.');
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
      res = await fetch(ORCH_URL + path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } finally {
      clearTimeout(tid);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  window.SbLabs = {

    /** Returns true when a live Docker orchestrator is configured. */
    isDockerMode() { return !!ORCH_URL; },

    // ── LMS attempt management ───────────────────────────────────────────────

    /** Register a new attempt with the LMS and get back an attempt_id. */
    async startAttempt(activity_id) {
      if (!isLoggedIn()) return null;
      try {
        return await apiFetch('POST', '/api/labs/attempts', { activity_id });
      } catch { return null; }
    },

    /**
     * Submit final results directly to the LMS (Skulpt / offline path).
     * For the Docker path use submitDockerAttempt() instead.
     */
    async submitAttempt(attempt_id, { score, passed, time_spent_s, answer_json, feedback_json } = {}) {
      if (!isLoggedIn() || !attempt_id) return;
      await syncToServer('PUT', `/api/labs/attempts/${attempt_id}`, {
        status: 'submitted', score, passed: passed ? 1 : 0,
        time_spent_s, answer_json, feedback_json
      });
    },

    /** Fire-and-forget granular event logging to the LMS. */
    logEvent(attempt_id, event_type, payload = {}) {
      if (!isLoggedIn() || !attempt_id) return;
      syncToServer('POST', `/api/labs/attempts/${attempt_id}/events`, [
        { event_type, payload, ts: new Date().toISOString() }
      ]);
    },

    // ── Docker session management ────────────────────────────────────────────

    /**
     * Ask the orchestrator to provision (or reuse) a Docker container for
     * this user + activity.  Returns { session_id } on success, null on error.
     *
     * @param {string} activity_id  - matches labs.js LABS[ch].activities[n].id
     * @param {string} [lab_type]   - 'python' | 'sql'  (default 'python')
     * @param {string} [attempt_id] - LMS attempt_id so the orchestrator can
     *                                call the completion webhook correctly
     */
    async provision(activity_id, lab_type = 'python', attempt_id = null) {
      if (!ORCH_URL) return null;
      const user = getUser();
      if (!user) return null;
      try {
        return await orchFetch('POST', '/provision', {
          user_id: user.id,
          activity_id,
          lab_type,
          attempt_id
        });
      } catch (err) {
        console.warn('[SbLabs] provision failed:', err.message);
        return null;
      }
    },

    /**
     * Execute code inside a provisioned Docker container.
     * Returns { stdout, stderr, exit_code } — never throws.
     *
     * @param {string} session_id
     * @param {string} code         - Python (or SQL) source code
     * @param {number} [timeout=30] - per-execution timeout in seconds
     */
    async execCode(session_id, code, timeout = 30) {
      if (!ORCH_URL || !session_id) return { stdout: '', stderr: 'No active session.', exit_code: 1 };
      try {
        return await orchFetch('POST', `/exec/${session_id}`, { code, timeout });
      } catch (err) {
        return { stdout: '', stderr: err.message, exit_code: 1 };
      }
    },

    /**
     * Reset the /workspace directory inside the container to a clean state.
     * Call this when the student clicks a "Reset" or "Start Over" button.
     */
    async resetSession(session_id) {
      if (!ORCH_URL || !session_id) return;
      try { await orchFetch('POST', `/reset/${session_id}`, {}); } catch {}
    },

    /**
     * Destroy the container and free its resources.
     * Call this on page unload or when the user navigates away from the lab.
     */
    async cleanupSession(session_id) {
      if (!ORCH_URL || !session_id) return;
      try { await orchFetch('DELETE', `/cleanup/${session_id}`, null); } catch {}
    },

    /**
     * Submit final results through the orchestrator so it can call the LMS
     * webhook and mark the attempt as submitted server-side.
     *
     * @param {string} session_id
     * @param {{ score, passed, time_spent_s, answer_json, feedback_json }} opts
     */
    async submitDockerAttempt(session_id, { score, passed, time_spent_s, answer_json, feedback_json } = {}) {
      if (!ORCH_URL || !session_id) return;
      try {
        await orchFetch('POST', `/submit/${session_id}`, {
          score, passed: passed ? 1 : 0, time_spent_s, answer_json, feedback_json
        });
      } catch (err) {
        console.warn('[SbLabs] submitDockerAttempt failed:', err.message);
      }
    },

    /**
     * Fetch the signed-in user's attempt history for a specific activity.
     * Used by labs.js to populate the "Attempt History" zone in each lab card.
     * Returns an array (newest first) or null when offline / not signed in.
     */
    async getAttempts(activity_id) {
      if (!isLoggedIn()) return null;
      try {
        return await apiFetch('GET', `/api/labs/attempts?activity_id=${encodeURIComponent(activity_id)}&limit=4`);
      } catch { return null; }
    }
  };

  // ── Quiz recording helper ──────────────────────────────────────────────────
  // SbQuiz.record(quizType, moduleSlug, mode, questionCount, correctCount, score, answerJson)

  window.SbQuiz = {
    record({ quiz_type, module_slug, mode, question_count, correct_count, score, answer_json } = {}) {
      if (!isLoggedIn()) return;
      syncToServer('POST', '/api/quiz/attempts', {
        course_slug: COURSE, module_slug, quiz_type: quiz_type || 'chapter',
        mode: mode || 'training', question_count, correct_count, score, answer_json
      });
    }
  };

  // ── Certificate check ─────────────────────────────────────────────────────
  // SbCerts.get() → array of certificates for this user

  window.SbCerts = {
    async get() {
      if (!isLoggedIn()) return [];
      try { return (await apiFetch('GET', '/api/certificates')) || []; }
      catch { return []; }
    }
  };

  // ── GitHub sign-in return ─────────────────────────────────────────────────
  // The server redirects to /#sb_gh_ticket=<ticket> or /#sb_gh_error=<code>.
  // Read it, remove it from the address bar and history entry, then finish.

  const GITHUB_ERRORS = {
    denied: 'GitHub sign-in was cancelled.',
    state: 'The GitHub sign-in expired or was started in another tab. Try again.',
    no_verified_email: 'Your GitHub account needs a verified primary email address.',
    signup_closed: 'No account uses this GitHub email, and sign-up is closed. Ask the site administrator for an account.',
    invite_required: 'Sign-up needs an invite code. Open Register, enter the code, then continue with GitHub.',
    linked_elsewhere: 'The account with this email is already linked to a different GitHub account.',
    disabled: 'This account is disabled.',
    password_account: 'An account with this email already exists. Sign in with your email and password.',
  };

  async function handleGithubReturn() {
    const hash = window.location.hash || '';
    const m = hash.match(/^#sb_gh_(ticket|error)=([^&]*)$/);
    if (!m) return;
    try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch {}
    let message = null;
    if (m[1] === 'ticket') {
      try {
        const user = await SbAuth.finishGithub(decodeURIComponent(m[2]));
        if (!user) message = 'GitHub sign-in expired. Try again.';
      } catch (err) { message = err.message || 'GitHub sign-in failed. Try again.'; }
    } else {
      message = GITHUB_ERRORS[decodeURIComponent(m[2])] || 'GitHub sign-in failed. Try again.';
    }
    if (message) {
      SbUi.openAuthModal('login');
      const errEl = document.getElementById('sb-auth-error');
      if (errEl) errEl.textContent = message;
    }
  }

  // ── Initialise on DOM ready ───────────────────────────────────────────────

  function init() {
    // End-of-body load may miss DOMContentLoaded; run immediately when the document is ready.
    const boot = async () => {
      await handleGithubReturn();
      renderAuthUI();
      patchSaveState();
      patchSaveSettings();
      if (isLoggedIn()) {
        await SbAuth.syncFromServer();
        await drainQueue();
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }

  init();

})();
