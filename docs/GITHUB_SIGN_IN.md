# Sign in with GitHub

Learners can create an account or sign in with their GitHub account ("Continue with GitHub" in the
Sign In and Create Account dialogs). Added in template-v9. Code: `routes/github-auth.js`; client:
`content/study-spa/db-client.js`; tests: `tests/github-auth.test.js`.

## Where it works

- **Server deployments** (`node server.js`, Docker / `docker compose`): yes, once configured.
- **GitHub Pages builds**: no. Pages serves static files only, so there is no server to keep the
  client secret or to issue accounts. The button stays hidden there, as do email/password accounts,
  and progress stays in the browser.

## Setup (once per course and per site address)

1. On GitHub: **Settings > Developer settings > OAuth Apps > New OAuth App** (or the organization's
   settings, to own it as an org).
   - Homepage URL: the address learners open, e.g. `https://securityx.example.com`.
   - Authorization callback URL: `<that address>/api/auth/github/callback`. It must match exactly.
   - Leave "Enable Device Flow" off.
2. Copy the **Client ID**, then **Generate a new client secret** and copy it (shown once).
3. Put them in the server's environment (`.env` locally, the host's secret store in production):
   ```
   GITHUB_CLIENT_ID=Ov23li...
   GITHUB_CLIENT_SECRET=...        # secret: never commit, never put in the browser
   PUBLIC_BASE_URL=https://securityx.example.com
   ```
   `docker-compose.yml` passes all three through. Restart the server. `GET /api/auth/registration`
   now returns `"github": true` and the button appears.

One OAuth app has one callback URL, so make one app per site (and a separate one for
`http://localhost:3001` if you want it locally).

No GitHub Actions secrets or variables are needed: CI tests against a mock GitHub, and the Pages
workflow cannot use GitHub sign-in. If you later deploy the server from a workflow, store
`GITHUB_CLIENT_SECRET` as a repository or environment **secret** and the client id and
`PUBLIC_BASE_URL` as **variables**, and pass them to the deploy step.

## Behaviour

- Authorization code flow with PKCE (S256) and a signed, HttpOnly, SameSite=Lax state cookie
  (10 minutes). Scopes: `read:user user:email`. The GitHub access token is used once and never stored.
- The GitHub account needs a **verified primary email**.
- Matching: an account already linked to the GitHub user id signs in; otherwise an account with the
  same email is linked to it; otherwise a new student account is created if `REGISTRATION_MODE`
  allows (`open`; `invite` needs the invite code typed in the Create Account dialog first; `closed`
  creates none). An email already linked to a different GitHub account is refused.
- Accounts created through GitHub have no password (`password_hash` NULL): password login fails
  like a wrong password, and password change explains that the account uses GitHub.
- The server sends the browser back to `PUBLIC_BASE_URL/#sb_gh_ticket=...` (a 60-second, single-use
  signed ticket in the URL fragment, which is never sent to servers or logs). The app removes it from
  the address bar and trades it at `POST /api/auth/github/exchange` for the normal 4-hour session token.
- Errors come back as `#sb_gh_error=<code>` and show in the Sign In dialog.
- `users.github_id` is added to existing SQLite and PostgreSQL databases at startup.
- `GITHUB_OAUTH_BASE` / `GITHUB_API_BASE` point at a mock in tests and are ignored when
  `NODE_ENV=production`, where `PUBLIC_BASE_URL` must also be https.
