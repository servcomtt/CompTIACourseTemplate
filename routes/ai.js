'use strict';

/**
 * routes/ai.js — Study Buddy AI chatbot (Microsoft Foundry, with Ollama for local dev).
 *
 * Plan: docs/FOUNDRY_AI_CHATBOT_PLAN.md. In short:
 *   - The browser never talks to the model. It calls /api/ai/* with its JWT; this
 *     module owns the system prompts, enforces the per-reply output cap, the
 *     per-chat token budget and the per-user daily cap, and logs token usage.
 *   - The chat budget counts billed tokens: input + output of every turn
 *     (decided 2026-12-09).
 *   - Only token counts are stored (ai_usage_events). Never message text.
 *
 * Wire format to the browser (application/x-ndjson), one JSON object per line:
 *   {"delta":"text…"}                                   (0..n times)
 *   {"done":true,"status":"completed|incomplete|filtered|error|aborted",
 *    "truncated":bool,"usage":{...},"budget":{...},"error"?:string}   (last line)
 * Errors before streaming starts are plain JSON with an HTTP status
 * (400, 401, 404, 409 budget_reached, 409 busy, 429 daily_limit, 502, 503).
 *
 * All limits are env vars so they can be tuned after the pilot without code changes.
 */

const crypto = require('crypto');
const { Readable } = require('stream');

// ── Config ────────────────────────────────────────────────────────────────────

const intEnv = (name, def, min = 1) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? n : def;
};

function loadConfig() {
  const foundryEndpoint = (process.env.FOUNDRY_ENDPOINT || '').trim().replace(/\/+$/, '');
  const foundryKey = (process.env.FOUNDRY_API_KEY || '').trim();
  const foundryDeployment = (process.env.FOUNDRY_DEPLOYMENT || '').trim();
  const foundryReady = !!(foundryEndpoint && foundryKey && foundryDeployment);
  let provider = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  if (provider !== 'foundry' && provider !== 'ollama') provider = foundryReady ? 'foundry' : 'ollama';
  return {
    provider,
    foundry: {
      // Accept either https://<res>.openai.azure.com or .../openai/v1
      url: foundryEndpoint
        ? (/\/openai\/v1$/i.test(foundryEndpoint) ? foundryEndpoint : foundryEndpoint + '/openai/v1') + '/responses'
        : '',
      key: foundryKey,
      deployment: foundryDeployment,
      ready: foundryReady,
      reasoningEffort: (process.env.AI_REASONING_EFFORT ?? 'none').trim(),   // '' = don't send
      verbosity: (process.env.AI_VERBOSITY ?? 'low').trim(),                 // '' = don't send
    },
    ollama: {
      base: (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, ''),
      model: (process.env.AI_OLLAMA_MODEL || 'llama3.2').trim(),
    },
    maxOutputTokens: intEnv('AI_MAX_OUTPUT_TOKENS', 500),
    chatTokenBudget: intEnv('AI_CHAT_TOKEN_BUDGET', 10000),
    tutorTokenBudget: intEnv('AI_TUTOR_TOKEN_BUDGET', 4000),
    userDailyTokens: intEnv('AI_USER_DAILY_TOKENS', 60000),
    // Whole-site cap per UTC day (all users together). 0 turns it off.
    siteDailyTokens: intEnv('AI_SITE_DAILY_TOKENS', 500000, 0),
    historyTurns: intEnv('AI_HISTORY_TURNS', 6, 0),
    maxInputChars: intEnv('AI_MAX_INPUT_CHARS', 2000),
    tutorMaxInputChars: intEnv('AI_TUTOR_MAX_INPUT_CHARS', 8000),
    minReplyTokens: intEnv('AI_MIN_REPLY_TOKENS', 100),
    headerTimeoutMs: intEnv('AI_HEADER_TIMEOUT_MS', 60000),
    idleTimeoutMs: intEnv('AI_IDLE_TIMEOUT_MS', 60000),
    rateLimitPerMin: intEnv('AI_RATE_LIMIT_PER_MIN', 20),
    priceInPer1M: parseFloat(process.env.AI_PRICE_IN_PER_1M) || null,
    priceOutPer1M: parseFloat(process.env.AI_PRICE_OUT_PER_1M) || null,
  };
}

// ── Prompts (server-owned; the client cannot send system/developer messages) ──

// Course identity comes from course.config.js at the repo root (the template engine is course-neutral).
const COURSE = require('../course.config.js');
const C_NAME = COURSE.name;
const C_SHORT = COURSE.shortName;
const C_CODE = COURSE.examCode;
const C_TOPICS = (COURSE.ai && COURSE.ai.topicArea) || 'concepts';

const PROMPTS = {
  chat:
    `You are Study Buddy, a ${C_NAME} (${C_CODE}) tutor. Only answer about ${C_SHORT} exam content, objectives, related ${C_TOPICS}, and ${C_SHORT} study strategy. If the question is not about ${C_NAME} study, say in one or two sentences that you only help with ${C_NAME} and ask them to rephrase—do not answer off-topic requests. For on-topic questions, keep answers concise, practical, and beginner-friendly; use short examples when they help. Keep each answer under about 250 words.`,
  quiz_tutor: [
    `You are Study Buddy, a ${C_NAME} (${C_CODE}) tutor. The learner just answered a practice question and already knows if they were right or wrong.`,
    '',
    'Write a QUICK-LEARNING summary for fast exam prep (busy adults). Use this exact section layout in plain text:',
    '',
    'RIGHT ANSWER',
    '• 2–4 short bullets: why the keyed correct answer fits the question and scenario.',
    '',
    'WRONG TURNS',
    '• If the learner was incorrect: 1–3 bullets on why their choice is weaker or wrong. If they were correct: one line starting with "Nice —" that confirms the key and points to one idea to remember.',
    '',
    'MEMORY HOOK',
    '• One memorable phrase, analogy, or "think of it as…" (under 25 words).',
    '',
    'EXAM TIP',
    `• One line on how this concept appears on ${C_SHORT} or common traps.`,
    '',
    'Rules: When the user message includes a course or bank explanation, treat it as authoritative—align with it and never contradict it.',
    'Total about 160–280 words. Short bullets only; no long paragraphs. Simple vocabulary.',
  ].join('\n'),
};

const FEATURES = new Set(['chat', 'quiz_tutor']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HISTORY_ITEMS = 40;
const MAX_HISTORY_ITEM_CHARS = 8000;

/** Conservative token estimate (real counts come back from the provider). */
function estimateTokens(chars) { return Math.ceil(chars / 3.5); }
function estimatePrompt(system, messages) {
  let chars = system.length;
  for (const m of messages) chars += m.content.length;
  return estimateTokens(chars) + 10 * (messages.length + 1);
}

// ── Providers ─────────────────────────────────────────────────────────────────
// Each returns { ok:false, kind, httpStatus, detail } or { ok:true, events }, where
// events is an async iterable of
//   { type:'delta', text } | { type:'end', status, usage, incompleteReason } | { type:'error', detail }
// usage = { input, output, reasoning, cached } or null when the provider sent none.

async function* readLines(body, onChunk) {
  const src = Readable.fromWeb(body);
  let buf = '';
  for await (const chunk of src) {
    onChunk();
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      yield line;
    }
  }
  if (buf) yield buf;
}

function foundryUsage(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    input: Number(u.input_tokens) || 0,
    output: Number(u.output_tokens) || 0,
    reasoning: Number(u.output_tokens_details && u.output_tokens_details.reasoning_tokens) || 0,
    cached: Number(u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0,
  };
}

async function startFoundry(cfg, { system, messages, maxOutput, safetyId, signal, onChunk }) {
  const body = {
    model: cfg.foundry.deployment,
    instructions: system,
    input: messages.map(m => ({ role: m.role, content: m.content })),
    max_output_tokens: maxOutput,
    store: false,
    stream: true,
    safety_identifier: safetyId,
  };
  if (cfg.foundry.reasoningEffort) body.reasoning = { effort: cfg.foundry.reasoningEffort };
  if (cfg.foundry.verbosity) body.text = { verbosity: cfg.foundry.verbosity };

  const r = await fetch(cfg.foundry.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': cfg.foundry.key },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    let text = '';
    try { text = await r.text(); } catch { /* ignore */ }
    const filtered = r.status === 400 && /content_filter|ResponsibleAIPolicyViolation/i.test(text);
    return {
      ok: false,
      kind: filtered ? 'filtered' : (r.status === 429 ? 'rate_limited' : 'upstream'),
      httpStatus: r.status,
      detail: text.slice(0, 300),
    };
  }
  async function* events() {
    for await (const line of readLines(r.body, onChunk)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(data); } catch { continue; }
      switch (ev.type) {
        case 'response.output_text.delta':
          if (typeof ev.delta === 'string' && ev.delta) yield { type: 'delta', text: ev.delta };
          break;
        case 'response.completed':
          yield { type: 'end', status: 'completed', usage: foundryUsage(ev.response && ev.response.usage) };
          return;
        case 'response.incomplete': {
          const reason = ev.response && ev.response.incomplete_details && ev.response.incomplete_details.reason;
          yield {
            type: 'end',
            status: reason === 'content_filter' ? 'filtered' : 'incomplete',
            incompleteReason: reason || null,
            usage: foundryUsage(ev.response && ev.response.usage),
          };
          return;
        }
        case 'response.failed':
          yield { type: 'error', detail: JSON.stringify((ev.response && ev.response.error) || {}).slice(0, 300),
            usage: foundryUsage(ev.response && ev.response.usage) };
          return;
        case 'error':
          yield { type: 'error', detail: String(ev.code || ev.message || 'error').slice(0, 300) };
          return;
        default:
          break;
      }
    }
  }
  return { ok: true, events: events() };
}

async function startOllama(cfg, { system, messages, maxOutput, signal, onChunk }) {
  const r = await fetch(`${cfg.ollama.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.ollama.model,
      stream: true,
      options: { num_predict: maxOutput },
      messages: [{ role: 'system', content: system }].concat(messages),
    }),
    signal,
  });
  if (!r.ok) {
    let text = '';
    try { text = await r.text(); } catch { /* ignore */ }
    return { ok: false, kind: 'upstream', httpStatus: r.status, detail: text.slice(0, 300) };
  }
  async function* events() {
    for await (const line of readLines(r.body, onChunk)) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      const piece = j.message && j.message.content;
      if (piece) yield { type: 'delta', text: piece };
      if (j.done) {
        const truncated = j.done_reason === 'length';
        yield {
          type: 'end',
          status: truncated ? 'incomplete' : 'completed',
          incompleteReason: truncated ? 'max_output_tokens' : null,
          usage: (j.prompt_eval_count != null || j.eval_count != null)
            ? { input: Number(j.prompt_eval_count) || 0, output: Number(j.eval_count) || 0, reasoning: 0, cached: 0 }
            : null,
        };
        return;
      }
    }
  }
  return { ok: true, events: events() };
}

// ── Stats helpers (admin report) ──────────────────────────────────────────────

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function dist(values) {
  const s = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return { n: 0, p50: null, p90: null, p95: null, max: null, mean: null };
  const sum = s.reduce((a, b) => a + b, 0);
  return { n: s.length, p50: pct(s, 50), p90: pct(s, 90), p95: pct(s, 95), max: s[s.length - 1], mean: Math.round(sum / s.length) };
}
const rate = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null); // percent, 1 decimal
const iso = v => (v instanceof Date ? v.toISOString() : String(v || ''));

// ── Registration ──────────────────────────────────────────────────────────────

/**
 * register(app, deps) — mounts /api/ai/* and /api/admin/reports/ai-usage.
 * Must be called after the /api middleware (CSRF check, body limits, global
 * limiter) is registered, like every other /api route.
 */
function register(app, { db, authRequired, adminRequired, asyncHandler, securityLog, RateLimiter, hmacKey }) {
  const cfg = loadConfig();
  const activeChats = new Set(); // one in-flight turn per chat (single process)
  // Tokens reserved by turns still streaming, so parallel requests cannot all pass
  // the daily caps before any of them is recorded (single process).
  const inFlight = { site: 0, users: new Map() };
  const reservedFor = userId => inFlight.users.get(userId) || 0;
  function reserve(userId, n) {
    inFlight.site += n;
    inFlight.users.set(userId, reservedFor(userId) + n);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inFlight.site -= n;
      const left = reservedFor(userId) - n;
      if (left > 0) inFlight.users.set(userId, left); else inFlight.users.delete(userId);
    };
  }
  const safetyIdFor = userId =>
    crypto.createHmac('sha256', String(hmacKey || 'studybuddy')).update(String(userId)).digest('hex').slice(0, 32);

  const aiLimiter = new RateLimiter({
    windowMs: 60000, maxRequests: cfg.rateLimitPerMin, message: 'Too many AI requests. Please slow down.',
  });
  app.use('/api/ai', aiLimiter.middleware(), authRequired);

  const budgetOf = chat => {
    const used = Number(chat.used_tokens) || 0;
    const limit = Number(chat.token_budget) || 0;
    return { used, limit, remaining: Math.max(0, limit - used) };
  };

  async function createChat(userId, feature) {
    const id = crypto.randomUUID();
    const budget = feature === 'quiz_tutor' ? cfg.tutorTokenBudget : cfg.chatTokenBudget;
    await db.run(
      `INSERT INTO ai_chats (id, user_id, feature, token_budget, used_tokens, turns, status, created_at)
       VALUES (?, ?, ?, ?, 0, 0, 'open', ?)`,
      [id, userId, feature, budget, new Date().toISOString()]
    );
    return { id, user_id: userId, feature, token_budget: budget, used_tokens: 0, turns: 0, status: 'open' };
  }

  async function getOwnChat(id, userId) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    const row = await db.get('SELECT * FROM ai_chats WHERE id = ? AND user_id = ?', [id, userId]);
    return row || null;
  }

  async function dailyUsed(userId) {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const row = await db.get(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM ai_usage_events
       WHERE user_id = ? AND created_at >= ?`,
      [userId, dayStart.toISOString()]
    );
    return Number(row && row.t) || 0;
  }

  async function siteDailyUsed() {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const row = await db.get(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM ai_usage_events WHERE created_at >= ?`,
      [dayStart.toISOString()]
    );
    return Number(row && row.t) || 0;
  }

  async function recordEvent(ev) {
    await db.run(
      `INSERT INTO ai_usage_events
        (chat_id, user_id, feature, provider, deployment, turn_index, input_tokens, output_tokens,
         reasoning_tokens, cached_tokens, max_output_tokens, status, incomplete_reason, usage_estimated,
         input_chars, latency_ms, ttft_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ev.chatId, ev.userId, ev.feature, cfg.provider, deploymentName(), ev.turnIndex,
        ev.input, ev.output, ev.reasoning || 0, ev.cached || 0, ev.maxOutput, ev.status,
        ev.incompleteReason || null, ev.estimated ? 1 : 0, ev.inputChars,
        ev.latencyMs == null ? null : ev.latencyMs, ev.ttftMs == null ? null : ev.ttftMs,
        new Date().toISOString()]
    );
    // Counts only — never message text, keys or endpoint URLs.
    securityLog('AI_CALL', {
      feature: ev.feature, provider: cfg.provider, status: ev.status,
      input: ev.input, output: ev.output, reasoning: ev.reasoning || 0,
      estimated: !!ev.estimated, latencyMs: ev.latencyMs,
    });
  }

  async function closeChat(chatId, reason) {
    await db.run(
      `UPDATE ai_chats SET status = 'closed', close_reason = ?, closed_at = ? WHERE id = ? AND status = 'open'`,
      [reason, new Date().toISOString(), chatId]
    );
  }

  function deploymentName() {
    return cfg.provider === 'foundry' ? (cfg.foundry.deployment || 'unset') : cfg.ollama.model;
  }

  function validateHistory(raw) {
    if (raw === undefined || raw === null) return { messages: [] };
    if (!Array.isArray(raw) || raw.length > MAX_HISTORY_ITEMS) return { error: `history must be an array (max ${MAX_HISTORY_ITEMS}).` };
    const out = [];
    for (const m of raw) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) return { error: 'Invalid history item.' };
      if (m.role === 'system' || m.role === 'developer') return { error: 'System messages are not accepted.' };
      if (m.role !== 'user' && m.role !== 'assistant') return { error: 'History roles must be user or assistant.' };
      if (typeof m.content !== 'string' || m.content.length > MAX_HISTORY_ITEM_CHARS) return { error: 'Invalid history content.' };
      if (m.content.trim()) out.push({ role: m.role, content: m.content });
    }
    // Keep the last N complete turns (a turn = one user + one assistant message).
    const keep = cfg.historyTurns * 2;
    let trimmed = keep > 0 ? out.slice(-keep) : [];
    while (trimmed.length && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
    return { messages: trimmed };
  }

  /** One model call against a chat. Sends JSON errors or an NDJSON stream. */
  async function runTurn(req, res, chat, text, history) {
    const userId = req.user.sub;
    const feature = chat.feature;
    const system = PROMPTS[feature];
    const messages = history.concat([{ role: 'user', content: text }]);
    const inputChars = system.length + messages.reduce((n, m) => n + m.content.length, 0);
    const turnIndex = Number(chat.turns) || 0;
    let estIn = estimatePrompt(system, messages);
    if (turnIndex > 0) {
      // The next prompt is at least the last prompt + last answer + the new text, so use
      // the last real counts as a floor (the char estimate can undercount).
      const last = await db.get(
        `SELECT input_tokens, output_tokens FROM ai_usage_events
         WHERE chat_id = ? AND status IN ('completed', 'incomplete') ORDER BY id DESC LIMIT 1`, [chat.id]);
      if (last && history.length) {
        estIn = Math.max(estIn, Number(last.input_tokens) + Number(last.output_tokens) + estimateTokens(text.length) + 10);
      }
    }
    const base = { chatId: chat.id, userId, feature, turnIndex, inputChars };

    if (cfg.provider === 'foundry' && !cfg.foundry.ready) {
      return res.status(503).json({ error: 'ai_not_configured', message: 'The AI service is not configured on this server.' });
    }

    // Per-user daily cap (stops "start a new chat" loops), then the whole-site cap.
    // From here to reserve() below the success path has no await, so the
    // in-flight reservations seen by these checks are current.
    const today = await dailyUsed(userId);
    const siteToday = cfg.siteDailyTokens > 0 ? await siteDailyUsed() : 0;
    if (cfg.siteDailyTokens > 0 && siteToday + inFlight.site + estIn + cfg.minReplyTokens > cfg.siteDailyTokens) {
      await recordEvent({ ...base, input: 0, output: 0, maxOutput: 0, status: 'refused_site_daily' });
      securityLog('AI_SITE_DAILY_CAP', { used: siteToday, cap: cfg.siteDailyTokens });
      return res.status(429).json({ error: 'site_daily_limit', message: 'The AI helper has reached today\'s limit for the whole site. It resets at midnight UTC.' });
    }
    if (today + reservedFor(userId) + estIn + cfg.minReplyTokens > cfg.userDailyTokens) {
      await recordEvent({ ...base, input: 0, output: 0, maxOutput: 0, status: 'refused_daily' });
      return res.status(429).json({ error: 'daily_limit', message: 'You have reached today\'s AI limit. It resets at midnight UTC.' });
    }

    // Per-chat budget: input + output billed tokens.
    const budget = budgetOf(chat);
    if (chat.status !== 'open' || budget.remaining < estIn + cfg.minReplyTokens) {
      if (chat.status === 'open') {
        await recordEvent({ ...base, input: 0, output: 0, maxOutput: 0, status: 'refused_budget' });
        await closeChat(chat.id, 'budget');
      }
      return res.status(409).json({
        error: 'budget_reached',
        message: 'This chat has used its token budget. Start a new chat to keep going.',
        budget: { ...budget, canContinue: false },
      });
    }
    const maxOutput = Math.max(1, Math.min(cfg.maxOutputTokens, budget.remaining - estIn));

    if (activeChats.has(chat.id)) {
      return res.status(409).json({ error: 'busy', message: 'Wait for the current answer to finish.' });
    }
    activeChats.add(chat.id);
    const release = reserve(userId, estIn + maxOutput);
    try {
      return await streamTurn();
    } finally {
      release();
      activeChats.delete(chat.id);
    }

    async function streamTurn() {

      const t0 = Date.now();
      let ttftMs = null;
      let outText = '';
      let finished = false;
      const ac = new AbortController();
      let clientGone = false;
      let idleTimer = null;
      const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
      const armIdle = () => { clearIdle(); idleTimer = setTimeout(() => ac.abort(), cfg.idleTimeoutMs); };
      res.on('close', () => { if (!finished) { clientGone = true; ac.abort(); } clearIdle(); });
      const headerTimer = setTimeout(() => ac.abort(), cfg.headerTimeoutMs);

      let endStatus = 'error';
      let usage = null;
      let incompleteReason = null;
      let errorMsg = null;

      try {
        let started;
        try {
          const start = cfg.provider === 'foundry' ? startFoundry : startOllama;
          started = await start(cfg, {
            system, messages, maxOutput, safetyId: safetyIdFor(userId), signal: ac.signal, onChunk: armIdle,
          });
        } finally {
          clearTimeout(headerTimer);
        }

        if (!started.ok) {
          finished = true;
          securityLog('AI_UPSTREAM', { provider: cfg.provider, httpStatus: started.httpStatus, kind: started.kind, detail: started.detail });
          if (started.kind === 'filtered') {
            // A blocked prompt: charge the input estimate so the budget can't be probed for free.
            await recordEvent({ ...base, input: estIn, output: 0, maxOutput, status: 'filtered',
              incompleteReason: 'content_filter', estimated: true, latencyMs: Date.now() - t0 });
            await addUsage(chat.id, estIn);
            return res.status(400).json({ error: 'filtered', message: 'That request was blocked by the content filter. Try rephrasing it.' });
          }
          await recordEvent({ ...base, input: 0, output: 0, maxOutput, status: 'error', latencyMs: Date.now() - t0 });
          if (started.kind === 'rate_limited') {
            return res.status(503).json({ error: 'ai_busy', message: 'The AI service is busy. Try again in a moment.' });
          }
          return res.status(502).json({ error: 'ai_unavailable', message: 'The AI service is unavailable right now.' });
        }

        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        armIdle();

        for await (const ev of started.events) {
          if (ev.type === 'delta') {
            if (ttftMs === null) ttftMs = Date.now() - t0;
            outText += ev.text;
            res.write(JSON.stringify({ delta: ev.text }) + '\n');
          } else if (ev.type === 'end') {
            endStatus = ev.status;
            usage = ev.usage;
            incompleteReason = ev.incompleteReason || null;
          } else if (ev.type === 'error') {
            endStatus = 'error';
            usage = ev.usage || null;
            errorMsg = 'The AI service stopped unexpectedly.';
            securityLog('AI_UPSTREAM', { provider: cfg.provider, kind: 'stream_error', detail: ev.detail });
          }
        }
        if (endStatus === 'error' && !errorMsg) {
          // Stream ended with no completion event.
          errorMsg = 'The AI service stopped unexpectedly.';
        }
      } catch (err) {
        endStatus = clientGone ? 'aborted' : 'error';
        if (!clientGone) {
          errorMsg = 'The AI service did not respond in time.';
          securityLog('AI_UPSTREAM', { provider: cfg.provider, kind: 'exception', detail: String(err && err.message).slice(0, 200) });
        }
        if (!res.headersSent && !clientGone) {
          finished = true;
          clearIdle();
          activeChats.delete(chat.id);
          await recordEvent({ ...base, input: 0, output: 0, maxOutput, status: 'error', latencyMs: Date.now() - t0 });
          return res.status(502).json({ error: 'ai_unavailable', message: 'The AI service is unavailable right now.' });
        }
      } finally {
        clearIdle();
      }

      // Usage: real counts if the provider sent them, otherwise a conservative estimate
      // (so disconnecting mid-answer can't dodge the budget).
      const estimated = !usage;
      const input = usage ? usage.input : estIn;
      const output = usage ? usage.output : estimateTokens(outText.length);
      try {
        await recordEvent({
          ...base, input, output, reasoning: usage ? usage.reasoning : 0, cached: usage ? usage.cached : 0,
          maxOutput, status: endStatus, incompleteReason, estimated,
          latencyMs: Date.now() - t0, ttftMs,
        });
        await addUsage(chat.id, input + output);
      } finally {
        activeChats.delete(chat.id);
      }

      const fresh = await db.get('SELECT * FROM ai_chats WHERE id = ?', [chat.id]);
      const b = budgetOf(fresh || chat);
      const canContinue = feature === 'chat'
        && b.remaining >= estimateTokens(system.length) + cfg.minReplyTokens + 50;
      if (!canContinue && feature === 'chat') await closeChat(chat.id, 'budget');
      if (feature === 'quiz_tutor') await closeChat(chat.id, 'single_turn');

      finished = true;
      if (!clientGone && !res.writableEnded) {
        const last = {
          done: true,
          status: endStatus,
          truncated: endStatus === 'incomplete' && incompleteReason === 'max_output_tokens',
          usage: { input, output, estimated },
          budget: { ...b, canContinue },
        };
        if (errorMsg) last.error = errorMsg;
        if (endStatus === 'filtered') last.error = 'Part of the answer was blocked by the content filter.';
        res.end(JSON.stringify(last) + '\n');
      }
    }
  }

  async function addUsage(chatId, tokens) {
    await db.run('UPDATE ai_chats SET used_tokens = used_tokens + ?, turns = turns + 1 WHERE id = ?', [tokens, chatId]);
  }

  // ── Routes ────────────────────────────────────────────────────────────────

  /** GET /api/ai/health — is the server-side AI available, and its limits. */
  app.get('/api/ai/health', (req, res) => {
    res.json({
      ok: true,
      provider: cfg.provider,
      configured: cfg.provider === 'ollama' || cfg.foundry.ready,
      limits: {
        maxOutputTokens: cfg.maxOutputTokens,
        chatTokenBudget: cfg.chatTokenBudget,
        maxInputChars: cfg.maxInputChars,
        tutorMaxInputChars: cfg.tutorMaxInputChars,
      },
    });
  });

  /** POST /api/ai/chats — start a chat. Body: { feature?: 'chat' } */
  app.post('/api/ai/chats', asyncHandler(async (req, res) => {
    const feature = (req.body && req.body.feature) || 'chat';
    if (feature !== 'chat') return res.status(400).json({ error: 'Only feature "chat" can be opened here.' });
    const chat = await createChat(req.user.sub, feature);
    res.status(201).json({ chatId: chat.id, budget: { ...budgetOf(chat), canContinue: true } });
  }));

  /** GET /api/ai/chats/:id — budget status. */
  app.get('/api/ai/chats/:id', asyncHandler(async (req, res) => {
    const chat = await getOwnChat(req.params.id, req.user.sub);
    if (!chat) return res.status(404).json({ error: 'Chat not found.' });
    res.json({ chatId: chat.id, status: chat.status, turns: Number(chat.turns) || 0,
      budget: { ...budgetOf(chat), canContinue: chat.status === 'open' } });
  }));

  /** POST /api/ai/chats/:id/messages — one turn. Body: { text, history? } */
  app.post('/api/ai/chats/:id/messages', asyncHandler(async (req, res) => {
    const body = req.body || {};
    for (const k of Object.keys(body)) {
      if (k !== 'text' && k !== 'history') return res.status(400).json({ error: `Field not allowed: ${k.slice(0, 40)}` });
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'text is required.' });
    if (text.length > cfg.maxInputChars) return res.status(400).json({ error: `Message too long (max ${cfg.maxInputChars} characters).` });
    const hist = validateHistory(body.history);
    if (hist.error) return res.status(400).json({ error: hist.error });
    const chat = await getOwnChat(req.params.id, req.user.sub);
    if (!chat || chat.feature !== 'chat') return res.status(404).json({ error: 'Chat not found.' });
    await runTurn(req, res, chat, text, hist.messages);
  }));

  /** POST /api/ai/tutor — one-shot practice-quiz summary. Body: { text } */
  app.post('/api/ai/tutor', asyncHandler(async (req, res) => {
    const body = req.body || {};
    for (const k of Object.keys(body)) {
      if (k !== 'text') return res.status(400).json({ error: `Field not allowed: ${k.slice(0, 40)}` });
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'text is required.' });
    if (text.length > cfg.tutorMaxInputChars) return res.status(400).json({ error: `Request too long (max ${cfg.tutorMaxInputChars} characters).` });
    const chat = await createChat(req.user.sub, 'quiz_tutor');
    await runTurn(req, res, chat, text, []);
  }));

  /** GET /api/admin/reports/ai-usage?days=14 — numbers for tuning the limits. */
  app.get('/api/admin/reports/ai-usage', adminRequired, asyncHandler(async (req, res) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 14));
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const events = await db.all(
      `SELECT chat_id, user_id, feature, input_tokens, output_tokens, reasoning_tokens, cached_tokens,
              max_output_tokens, status, incomplete_reason, usage_estimated, latency_ms, ttft_ms, created_at
       FROM ai_usage_events WHERE created_at >= ? ORDER BY created_at LIMIT 200000`, [since]);
    const chats = await db.all(
      `SELECT id, user_id, feature, token_budget, used_tokens, turns, status, close_reason, created_at, closed_at
       FROM ai_chats WHERE created_at >= ? AND turns > 0 LIMIT 100000`, [since]);
    res.json(buildReport({ days, since, events, chats, cfg }));
  }));

  return { config: cfg };
}

function buildReport({ days, since, events, chats, cfg }) {
  const n = v => Number(v) || 0;
  const replies = events.filter(e => e.status === 'completed' || e.status === 'incomplete');

  function replyStats(list) {
    return {
      count: list.length,
      outputTokens: dist(list.map(e => n(e.output_tokens))),
      inputTokens: dist(list.map(e => n(e.input_tokens))),
      reasoningTokensMean: dist(list.map(e => n(e.reasoning_tokens))).mean,
      capHitRatePct: rate(list.filter(e => e.incomplete_reason === 'max_output_tokens').length, list.length),
      latencyMs: dist(list.map(e => (e.latency_ms == null ? NaN : n(e.latency_ms)))),
      ttftMs: dist(list.map(e => (e.ttft_ms == null ? NaN : n(e.ttft_ms)))),
    };
  }

  const byStatus = {};
  for (const e of events) byStatus[e.status] = (byStatus[e.status] || 0) + 1;

  // Chats (only feature 'chat'; tutor rows are single-turn).
  const chatRows = chats.filter(c => c.feature === 'chat');
  const budgetClosed = chatRows.filter(c => c.close_reason === 'budget');
  // Did the user open another chat within 10 minutes of hitting the budget?
  const byUser = new Map();
  for (const c of chatRows) {
    if (!byUser.has(c.user_id)) byUser.set(c.user_id, []);
    byUser.get(c.user_id).push(Date.parse(iso(c.created_at)));
  }
  let restarted = 0;
  for (const c of budgetClosed) {
    const closedAt = Date.parse(iso(c.closed_at));
    if (!Number.isFinite(closedAt)) continue;
    if ((byUser.get(c.user_id) || []).some(t => t > closedAt && t - closedAt <= 10 * 60000)) restarted++;
  }

  // Per user per UTC day.
  const userDay = new Map();
  for (const e of events) {
    const key = e.user_id + '|' + iso(e.created_at).slice(0, 10);
    userDay.set(key, (userDay.get(key) || 0) + n(e.input_tokens) + n(e.output_tokens));
  }
  const dailyCapUserDays = new Set(events.filter(e => e.status === 'refused_daily')
    .map(e => e.user_id + '|' + iso(e.created_at).slice(0, 10))).size;

  const totals = events.reduce((t, e) => {
    t.input += n(e.input_tokens); t.output += n(e.output_tokens);
    if (n(e.usage_estimated)) t.estimatedEvents++;
    return t;
  }, { input: 0, output: 0, estimatedEvents: 0 });
  const cost = (cfg.priceInPer1M != null && cfg.priceOutPer1M != null)
    ? Math.round(((totals.input / 1e6) * cfg.priceInPer1M + (totals.output / 1e6) * cfg.priceOutPer1M) * 100) / 100
    : null;

  return {
    window: { days, since },
    limits: {
      provider: cfg.provider,
      maxOutputTokens: cfg.maxOutputTokens,
      chatTokenBudget: cfg.chatTokenBudget,
      tutorTokenBudget: cfg.tutorTokenBudget,
      userDailyTokens: cfg.userDailyTokens,
      siteDailyTokens: cfg.siteDailyTokens,
      historyTurns: cfg.historyTurns,
    },
    totals: { ...totals, events: events.length, estimatedCost: cost },
    byStatus,
    replies: replyStats(replies),
    byFeature: {
      chat: replyStats(replies.filter(e => e.feature === 'chat')),
      quiz_tutor: replyStats(replies.filter(e => e.feature === 'quiz_tutor')),
    },
    chats: {
      count: chatRows.length,
      turns: dist(chatRows.map(c => n(c.turns))),
      tokensPerChat: dist(chatRows.map(c => n(c.used_tokens))),
      budgetHitRatePct: rate(budgetClosed.length, chatRows.length),
      restartedAfterBudgetPct: rate(restarted, budgetClosed.length),
    },
    users: {
      activeUsers: new Set(events.map(e => e.user_id)).size,
      tokensPerUserDay: dist([...userDay.values()]),
      userDaysHittingDailyCap: dailyCapUserDays,
    },
  };
}

module.exports = { register, loadConfig, estimateTokens, buildReport, PROMPTS };
