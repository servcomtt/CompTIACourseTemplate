# Plan: Microsoft Foundry as the Study Buddy AI chatbot

Status: **F1 server, F2 client and F3 report built 2026-12-09** (client changes ship as `scripts/apply-ai-client-patch.py`). F0 (Azure setup), F4 review and F5 pilot are still to do. Written 2026-12-09 against commit `c262253` (R0 hardening).

## 1. Goal and starting limits

Replace the Ollama backend of the AI features with a model deployed in Microsoft Foundry, with:

| Limit | Starting value | Env var (all tunable without code changes) |
|---|---|---|
| Max output tokens per reply | **500** | `AI_MAX_OUTPUT_TOKENS=500` |
| Token budget per chat session | **10,000** | `AI_CHAT_TOKEN_BUDGET=10000` |
| Per-user daily token cap (stops "new chat" loops) | 60,000 | `AI_USER_DAILY_TOKENS=60000` |
| History sent per turn | last 6 turns | `AI_HISTORY_TURNS=6` |
| Max characters per user message | 2,000 | `AI_MAX_INPUT_CHARS=2000` |

Then record usage for every call, and retune the numbers after a pilot (section 8).

## 2. What exists today (from the code)

- **Server** (`server.js` lines 248–396): `/sb-ollama/api/tags` and `/sb-ollama/api/chat` proxy to `OLLAMA_BASE_URL`, behind `authRequired` (JWT) + a 20 req/min `RateLimiter`. The chat body is rebuilt from a whitelist (`model`, `messages`, `stream`), max 100 messages / 256 KB, with header and idle timeouts. Streams Ollama NDJSON straight through.
- **Two AI callers in the SPA** (`content/study-spa/index.html`):
  1. **Ask Study Buddy popup** (~line 10650): the browser owns the system prompt (`SYS`) and the history (keeps 24 messages), sends the full history every turn, parses NDJSON `message.content`.
  2. **Practice-quiz AI tutor** (`pqStreamAiTutor`, ~line 9424): one-shot "quick-learning summary", 160–280 words (≈ 250–400 tokens), so it already fits a 500 cap.
- No token counting, no usage log, no per-chat concept anywhere.
- **Deployment matters:** the GitHub Pages build is static (no server), so it cannot hold a Foundry key. The chatbot will work only where `server.js` runs (local `npm run dev`, Docker). Pages keeps showing "AI unavailable".

## 3. Foundry choices (checked against Microsoft Learn, Dec 2026)

- **API:** the Azure OpenAI **v1** endpoint, `https://<resource>.openai.azure.com/openai/v1/` (or `.services.ai.azure.com/openai/v1/`). No `api-version` juggling. Microsoft recommends the **Responses API** (`POST /openai/v1/responses`); Chat Completions also works.
- **Model (recommendation):** **`gpt-5.4-mini`**, Global Standard deployment. GA, no access request, retirement date 2027-09-21. Fallback for lower cost: `gpt-5.4-nano`. Avoid `gpt-4.1-mini`/`gpt-4o-mini`: deprecated, retiring 2027-04-14. Re-check the [model retirement schedule](https://learn.microsoft.com/azure/foundry/openai/concepts/model-retirement-schedule) before deploying.
- **Reasoning tokens count against the 500 cap.** GPT-5.x models are reasoning models: `max_output_tokens` covers reasoning + visible text, and a capped request can come back `status: "incomplete"` with little or no visible text. So send `reasoning: { effort: "none" }` (GPT-5.4 family supports `none`; confirm for the exact deployment, else use `low`) and `text: { verbosity: "low" }`. Log `output_tokens_details.reasoning_tokens` to prove it stays near zero.
- **Parameters:** Responses API → `max_output_tokens: 500`. (Chat Completions would be `max_completion_tokens`; `max_tokens` is not accepted by reasoning models.) Do not send `temperature`/`top_p` to reasoning models.
- **Usage data:** Responses streaming ends with `response.completed` (or `response.incomplete`) carrying `usage.input_tokens`, `usage.output_tokens`, `output_tokens_details.reasoning_tokens`, `input_tokens_details.cached_tokens`. (Chat Completions needs `stream_options: { include_usage: true }`.) If the stream breaks, the usage event may never arrive, so the server must estimate (section 5).
- **State:** `store: false`. The app keeps history itself; nothing persists on the Azure side for conversation state.
- **Abuse tracking:** pass `safety_identifier` = an HMAC of the user id (not the email).
- **Auth:** API key in `.env` (`FOUNDRY_API_KEY`) for local and Docker. If the app later runs on Azure, switch to Microsoft Entra ID with a managed identity (scope `https://ai.azure.com/.default`) and drop the key. The key never reaches the browser.
- **Quota:** Global Standard Tier 1 gives `gpt-5.4-mini` 1,000,000 TPM / 1,000 RPM, far above a study app's needs. Set the deployment's capacity low (e.g. 50K TPM) as a hard ceiling on spend rate.
- **Content filter:** Foundry's default filter applies. Handle HTTP 400 `content_filter` and `incomplete_details.reason: "content_filter"` with a friendly message; tokens still count.

## 4. Architecture

```
Browser (SPA)                     server.js                             Foundry
 Ask popup / quiz tutor  ──POST /api/ai/chat (JWT, NDJSON)──▶  ai router  ──/openai/v1/responses──▶ gpt-5.4-mini
          ◀── {delta}… {done, usage, budget} ──────────────   budget check, prompt build,
                                                               usage write (ai_usage_events)
```

- New module **`routes/ai.js`** (fits the planned `server.js` router split in CLAUDE.md engineering plan item 3) with a small provider layer: `AI_PROVIDER=foundry|ollama`. Ollama stays for offline local dev; the existing `/sb-ollama` proxy stays until Foundry is proven, then is removed.
- Mount under **`/api/ai/*`** so it inherits the existing `/api` middleware order: CSRF header check, 1 MB body limit, global limiter. Add `authRequired` + its own `RateLimiter` (start 20/min, like Ollama).
- **The server owns the system prompts.** The client sends `feature: "chat" | "quiz_tutor"` and user text only; a `system`/`developer` role from the client is rejected (today the browser can send any system prompt, which is fine for free local Ollama but not for a paid model).
- Use Node 20's built-in `fetch` against the REST endpoint (same pattern as the Ollama proxy, no new dependency). The `openai` npm package is an option later if tool calls are added.
- The server translates Foundry SSE into the same simple NDJSON the client already parses, plus one final line: `{"done":true,"usage":{...},"budget":{"used":6210,"limit":10000,"remaining":3790},"truncated":false}`.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/ai/chats` | Start a chat (`feature`), returns `{chatId, budget}` |
| POST | `/api/ai/chats/:id/messages` | One turn: `{ text, history }` → NDJSON stream |
| GET | `/api/ai/chats/:id` | Budget status (for the meter after reload) |
| POST | `/api/ai/tutor` | One-shot quiz tutor (its own row in `ai_chats`, single turn) |
| GET | `/api/admin/reports/ai-usage` | Admin: usage stats for tuning (section 7) |
| GET | `/api/ai/health` | Replaces the Ollama `tags` health check: "configured / not configured" |

## 5. Enforcing the limits

**Definition (decided 2026-12-09):** a chat's budget counts **billed tokens: input + output of every turn**. That is what Azure charges, and the input grows each turn because history is resent.

Per turn, inside one DB transaction where possible:

1. Load the chat row; check owner = `req.user.id`, status `open`.
2. Build the prompt: server system prompt + last `AI_HISTORY_TURNS` turns + new text. Validate roles (`user`/`assistant` only), length caps, max messages.
3. Estimate input tokens conservatively (`ceil(chars / 3.5)` + 10 per message; good enough for a gate, real counts come back from Azure).
4. `remaining = budget − used`. If `remaining < estimate + 100` → **409** `{ error: "budget_reached" }` and close the chat (`close_reason='budget'`). Also check the per-user daily total.
5. `max_output_tokens = min(AI_MAX_OUTPUT_TOKENS, remaining − estimate)`, so the last turn shrinks instead of overrunning.
6. Call Foundry (stream). Forward deltas. On `response.completed`/`response.incomplete`, take real `usage`.
7. Write `ai_usage_events`, add `input_tokens + output_tokens` to `ai_chats.used_tokens`, increment `turns`.
8. If the stream breaks or the user closes the popup (the server aborts upstream, like the Ollama proxy does): record the **estimate** (input estimate + `chars/3.5` of text already sent) with `usage_estimated=1`, so the budget can't be dodged by disconnecting.

Overrun can be at most one turn's estimate error; the per-user daily cap and the deployment TPM cap are the outer walls.

`status: "incomplete"` with `reason: "max_output_tokens"` → the client shows the text plus "Answer cut at the length limit. Ask 'continue' for more."

## 6. Data model (SQLite **and** Postgres, per CLAUDE.md)

Add to `db/schema.sqlite.sql` and `db/schema.pg.sql`:

```sql
CREATE TABLE IF NOT EXISTS ai_chats (
  id            TEXT PRIMARY KEY,          -- uuid
  user_id       TEXT NOT NULL REFERENCES users(id),
  feature       TEXT NOT NULL,             -- 'chat' | 'quiz_tutor'
  token_budget  INTEGER NOT NULL,          -- copied from env at creation, so tuning doesn't change open chats
  used_tokens   INTEGER NOT NULL DEFAULT 0,
  turns         INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'open',   -- open | closed
  close_reason  TEXT,                           -- budget | user | idle
  created_at    TEXT NOT NULL,
  closed_at     TEXT
);

CREATE TABLE IF NOT EXISTS ai_usage_events (
  id                INTEGER PRIMARY KEY,   -- SERIAL in PG
  chat_id           TEXT NOT NULL REFERENCES ai_chats(id),
  user_id           TEXT NOT NULL,
  feature           TEXT NOT NULL,
  provider          TEXT NOT NULL,         -- foundry | ollama
  deployment        TEXT NOT NULL,         -- e.g. gpt-54-mini-chat
  turn_index        INTEGER NOT NULL,
  input_tokens      INTEGER NOT NULL,
  output_tokens     INTEGER NOT NULL,
  reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  max_output_tokens INTEGER NOT NULL,      -- the cap actually sent
  status            TEXT NOT NULL,         -- completed | incomplete | filtered | error | aborted | refused_budget
  incomplete_reason TEXT,                  -- max_output_tokens | content_filter
  usage_estimated   INTEGER NOT NULL DEFAULT 0,
  input_chars       INTEGER NOT NULL,
  latency_ms        INTEGER,               -- request → last byte
  ttft_ms           INTEGER,               -- request → first text delta
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_events(created_at);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_day ON ai_usage_events(user_id, created_at);
```

**No prompt or answer text is stored.** Only counts and lengths. This keeps learner questions private and the DB small. (If quality review is wanted later, add an opt-in sampled table with its own retention, as a separate decision.)

## 7. Telemetry and reporting

**In-app (primary source for tuning).** `GET /api/admin/reports/ai-usage?days=14` returns:

- Replies: count, p50 / p90 / p95 / max of `output_tokens`; **% of replies that hit the cap** (`incomplete_reason='max_output_tokens'`); mean reasoning tokens.
- Chats: turns per chat (p50/p90), tokens per chat (p50/p90/p95), **% of chats that hit the budget**, % of budget-hit users who start a new chat within 10 minutes (a sign the budget is too low).
- Per user per day: p50/p95 tokens, number of users hitting the daily cap.
- Cost estimate: `input × AI_PRICE_IN_PER_1M + output × AI_PRICE_OUT_PER_1M` (prices set in env from the Azure pricing page for the chosen model; not hard-coded).
- Split by `feature` (chat vs quiz tutor).

A small table on the existing admin reports page is enough; no charts needed for v1.

**Azure side (cross-check and alerts).**
- Azure portal → the Foundry resource → Monitoring → Metrics: `InputTokens` / `OutputTokens` (or `ProcessedPromptTokens` / `GeneratedTokens`), aggregation Sum, split by `ModelDeploymentName`. Weekly, compare with the app's totals; a gap > 5% means usage is being missed (e.g. aborted streams).
- Azure Cost Management **budget alert** on the resource group (e.g. 50% / 80% / 100% of a monthly amount).
- Optional: diagnostic settings → Log Analytics for KQL queries. Not needed for v1.

**Server log.** One `securityLog('AI_CALL', {...})` line per call with counts only (same convention as `OLLAMA_PROXY`), never the key, endpoint URL, or message text.

## 8. Pilot and tuning rules

Run the pilot for **2 weeks or 200 chats**, whichever comes later. Then apply:

| Signal | Threshold | Action |
|---|---|---|
| Replies hitting the 500 cap | > 10% | Raise to 700, **or** tighten the prompt ("answer in ≤ 200 words") if the cut answers were rambling |
| p95 reply output | < 300 | Lower cap to 400 (cap mainly protects against runaways) |
| Reasoning tokens per reply | mean > 20 | Effort isn't `none`; fix the request, don't raise the cap |
| Chats hitting the 10k budget | > 20% and users then open a new chat | Raise budget to 15k, or cut `AI_HISTORY_TURNS` to 4 (cheaper later turns, same budget) |
| Chats hitting the budget | < 3% | Budget is not the binding limit; leave it, or lower to 8k if cost matters |
| Users hitting daily cap | any legitimate user repeatedly | Raise daily cap |
| Quiz tutor output | p95 > 450 | Prompt asks 160–280 words; trim prompt, keep cap |

Change values only through env vars, one at a time, and note the change date so the report can compare before/after.

**Expected shape with today's prompts** (estimate, to check against real data): system ≈ 150 tokens, question ≈ 50, answer ≈ 300. Billed tokens per turn grow from ≈ 500 (turn 1) to ≈ 2,600 (turn 7), so a 10,000 budget lasts **about 6 turns** with full history. With history capped at 6 turns this barely changes inside one chat. If that feels short, the budget-definition decision below matters more than the number.

## 9. Decisions for the user

1. ~~What the 10,000 budget counts~~ **Decided 2026-12-09: input + output billed tokens** (≈ 6 turns per chat; real cost cap).
2. **Model:** `gpt-5.4-mini` (recommended) vs `gpt-5.4-nano` (cheaper, weaker explanations).
3. **Keep Ollama as a dev fallback?** Recommended yes, behind `AI_PROVIDER`.

## 10. Implementation phases (fits the R/P phase style in CLAUDE.md)

| Phase | Owner | Files | Work | Exit |
|---|---|---|---|---|
| **F0 Azure setup** | User | Azure portal, `.env` | Create Foundry resource + project; deploy `gpt-5.4-mini` (Global Standard, capacity ~50K TPM); copy endpoint + key into `.env`; set a Cost Management budget alert | `curl` to `/openai/v1/responses` with `max_output_tokens: 50` returns text |
| **F1 Server** | Sonnet agent | `routes/ai.js` (new), `server.js` (mount only), `db/schema.*.sql`, `.env.example`, `Dockerfile.lms` (copy `routes/`), `tests/ai-foundry.test.js`, `tests/security-regression.test.js` | Provider layer, endpoints, budget logic, usage writes, NDJSON translation, abort/estimate path | Tests below pass on Windows |
| **F2 Client** | Sonnet agent (only one editing `index.html`) | `content/study-spa/index.html` | Popup: create chat on open, send `{text, history}`, budget meter ("6,210 / 10,000"), "New chat" button, budget-reached and truncated messages; quiz tutor → `/api/ai/tutor`; health check → `/api/ai/health`; remove client-side system prompts | UI tests updated (`study-buddy-popup`, `ollama-auth-ui`) |
| **F3 Report** | Sonnet agent | `routes/ai.js` or admin router, admin page section | `/api/admin/reports/ai-usage` + table | Report returns correct percentiles on seeded rows |
| **F4 Review** | Opus (read-only) | — | Key never in responses/logs/static files; budget can't be bypassed (disconnect, new chat loop, forged history, system-role injection); both DB engines | Review doc in `docs/` |
| **F5 Pilot + tune** | User + report | `.env` | Run section 8 | Limits adjusted, decision noted in CLAUDE.md |

### Tests for F1 (mock Foundry with a local HTTP server, like the Ollama tests do)

- Unauthenticated → 401; wrong user's chat → 404.
- Client `system`/`developer` role → 400.
- Request sent upstream has `max_output_tokens ≤ 500`, `store:false`, `reasoning.effort`, no client-supplied system prompt.
- Budget: used 9,800 → 409 `budget_reached`; used 9,000 → cap shrinks below 500.
- `response.completed` usage is written exactly once; `used_tokens` updated.
- Client abort mid-stream → event row with `usage_estimated=1`, status `aborted`.
- `response.incomplete` (`max_output_tokens`) → `truncated:true` in the final line.
- Content-filter 400 → friendly error, row with status `filtered`.
- No message text in `ai_usage_events` or the log line; no key or endpoint in any response body.
- Per-user daily cap → 429.

## 11. Risks

- **Reasoning tokens eating the cap** → `effort: none`, verbosity low, monitor `reasoning_tokens`.
- **Budget bypass by new chats** → per-user daily cap + rate limiter + deployment TPM ceiling.
- **Missed usage on broken streams** → estimate path + weekly Azure metrics reconciliation.
- **Model retirement** → deployment name is env-configured (`FOUNDRY_DEPLOYMENT`); check the retirement schedule quarterly. Global Standard deployments auto-upgrade at retirement, which can change behavior; re-run the pilot report after any upgrade.
- **Key leak** → `.env` only (already gitignored and excluded from Docker images by R0); rotate via the portal's two keys; prefer managed identity if hosted on Azure.
- **GitHub Pages users get no AI** → expected; document it in README.

## Sources (Microsoft Learn, read 2026-12-09)

- v1 API and endpoints: https://learn.microsoft.com/azure/foundry/openai/api-version-lifecycle
- Responses API (streaming, store, errors): https://learn.microsoft.com/azure/foundry/openai/how-to/responses
- Reasoning models (max_output_tokens includes reasoning, effort values, model support): https://learn.microsoft.com/azure/foundry/openai/how-to/reasoning
- Chat completions and conversation management: https://learn.microsoft.com/azure/foundry/openai/how-to/chatgpt
- Quotas and tiers: https://learn.microsoft.com/azure/foundry/openai/quotas-limits
- Monitoring metrics: https://learn.microsoft.com/azure/foundry/openai/monitor-openai-reference
- Retirement schedule: https://learn.microsoft.com/azure/foundry/openai/concepts/model-retirement-schedule
