# Study Buddy course template

`CourseTemplate` is the master copy of the code every CompTIA Study Buddy app shares (the **engine**). Each course
folder (SecurityX, DataPlus, …) holds its own **content and settings** and gets the engine by syncing from here.

## What is engine and what is course

| Engine (synced from the template, never edited in a course) | Course-owned (never overwritten by a sync) |
|---|---|
| `server.js`, `routes/`, `middleware/` | `course.config.js` (except its `templateVersion` line) |
| `scripts/build-content.js`, `check-question-sync.js`, `run-tests.js`, verification scripts, `sync-template.js`, `template-lib.js` | `content/src/` (meta, chapters, terms, acronyms, manifest) |
| `tests/*.test.js` (top level) | `tests/course/` (course-specific regression tests) |
| `content/study-spa/index.html` (outside generated regions), `labs.js` (engine part), `db-client.js`, `assets/` | `content/study-spa/quiz_data_full.js`, `quiz_images/`, `content/private/`, `materials/` |
| `db/schema.*.sql`, `db/seeds.sql` (outside the content block) | `scripts/import-private-qa.py` (domain keywords differ per exam) |
| `Dockerfile.lms`, `docker-compose.yml`, `.github/workflows/`, `.env.example`, `.dockerignore`, `.gitignore` | `README.md`, `CLAUDE.md`, course docs |
| `package.json` keys `main`, `scripts`, `engines`, `dependencies`, `optionalDependencies`, `devDependencies`; `package-lock.json` | `package.json` `name`, `description`, `version` |

The full list is `ENGINE` in `scripts/template-lib.js`. Generated files (`quiz_data.js`, `explanations.js`,
`question_images.js`, `content/question-bank/questions.json`, the generated regions of `index.html`, the LABS data in
`labs.js`, the content block of `seeds.sql`) are rebuilt from the course's own content by `build-content.js`.

## Course settings

Everything that names or sizes a course lives in `course.config.js`: slug, storage prefix, names, exam code, exam
length and question cap, practice pass line, AI topic area, code-lab runtime (Skulpt, which also widens the CSP), seed ids, outline counts and content minimums for the
tests, and bank-quality allowlists. Domains, weights, objectives and chapters live in `content/src/meta.js`.
`build-content.js` writes them into `index.html` (`window.COURSE`, sidebar brand, exam constants, `data-course`
text) and `routes/ai.js` reads them for the server-side AI prompts.

Never change `storagePrefix` after learners have used a course: their saved progress is keyed by it.

## Start a new course

1. Copy this folder, delete `.git`, `node_modules`, and replace `course.config.js` values and `content/src/` with the course's own.
2. `node scripts/build-content.js`, `npm run check:question-sync`, `npm test`.

## Change the engine

1. Make the change here, in `CourseTemplate`, with tests. The sample course must still build and pass.
2. Bump `templateVersion` in this folder's `course.config.js` (for example `template-v2`), run
   `node scripts/sync-template.js --write-manifest`, commit and tag.
3. For each course: `node scripts/sync-template.js ../<Course>` (dry run), then `--apply`, then in the course
   `npm run check:question-sync && npm test`, review the diff, commit.

`tests/template-drift.test.js` fails in a course whose engine files no longer match the template version it records,
so an edit made directly in a course is caught. Move that edit into the template instead.

## template-v16

Clearer topic navigation inside a chapter's Topics tab (`scripts/build-content.js` chapter markup, `content/study-spa/index.html`).

- A jump row above the topic: Previous, a "Go to topic" list of every topic title, Next.
- Numbered topic buttons replace the small dots. Covered topics show a check mark and the current one is filled and
  underlined, so state does not depend on colour alone. Each has the topic title as its name.
- Below the topic, a bordered bar with two large buttons that name the previous and next topic ("2. Title") and a
  "3 / 8" position. On the last topic Next reads "All topics covered" and continues to the Scenarios tab.
- Left/Right arrow keys move between topics while the Topics tab is open (not while typing, in a dialog, or on a
  control that uses arrows). Moving from the bottom bar scrolls to the new topic's start and focuses its title; a
  live region announces "Topic N of M: title".
- Tests: `tests/topic-nav.test.js`.

## template-v12

Fixes from the December 2026 engine review (plan: Claude Doc "Course apps engine review and improvement plan").

**Study app (`content/study-spa/index.html`)**
- Saved progress goes through one safe store (`sbCreateStore`): a full or blocked localStorage no longer throws, damaged
  JSON is repaired with defaults instead of wiping progress, old per-question history is pruned. Reset clears every key
  of the course prefix.
- Accessibility: labels and `aria-pressed` on controls, a live region for quiz feedback, focus moves to the page heading
  on navigation and back to the opener when a dialog closes, keyboard handling for clickable cards, a skip link, lazy
  images with alt text, a `timer` role. axe reports 0 violations in light, dark and high-contrast themes.
- Auto theme follows the system, `prefers-reduced-motion` is respected, print styles, `document.title` per page,
  a warning before leaving a running exam. Exam mode: Next no longer skips a question after a review.
- Data scripts carry a content hash (`quiz_data_full.js?v=<hash>`), written by `build-content.js`, so a new question set
  reaches learners without a hard refresh.

**Server (`server.js`, `routes/`, `middleware/`, schemas)**
- Sessions can be revoked: `users.token_version` (bumped by a trigger on password, role or active changes) is checked on
  every request. Lookups are cached for `AUTH_USER_CACHE_MS` (default 15000, 0 = off). A password change returns a new
  token. Tokens from before v12 keep working until the version changes.
- Certificates need a passing recorded quiz attempt (409 `quiz_not_passed`); the server computes the score.
- GitHub sign-in never links to an account that has a password or is not a student (`#sb_gh_error=password_account`).
- Login lockout is keyed on email and IP. Lab saves accept learner fields only. Settings are capped at 64 KB.
  Pagination is clamped. Unknown `/api/*` paths return JSON 404, CORS rejections 403, upload errors 413/400.
- `GET /ready` checks the database (use it for container health checks; `/health` stays a liveness check).
- Graceful shutdown on SIGTERM/SIGINT: open requests finish for up to `SHUTDOWN_GRACE_MS` (default 10000).

**Build and CI**
- Pages deploys only after CI passes on a push to main (`workflow_run`), or by hand (workflow_dispatch).
- The Pages leak guard checks folders and file types (private/, materials/, exhibits/, PDFs, databases, keys, .env,
  held-back sets) instead of words in file names, so a lesson image named `...private...png` deploys.
- CI: job timeouts, `npm ci`, invalid JSON fails the lint job, the test runner passes `--test-force-exit`.
- `.gitattributes` stores text with LF endings.
- `nodemon` is a dev dependency; the package name is `ms-course-template`.
- Sync removes `.github/dependabot.yml` from courses (`RETIRED` in `scripts/template-lib.js`). Dependabot runs on the
  template only; courses get the updates with a sync.

### Also in template-v12

- CI secret scan: a value must have no spaces to count as a possible secret, so UI messages such as
  `password_account: 'An account with this email…'` no longer fail the Lint job.
- actions/setup-node v7 in CI and Pages (from Dependabot on the template).

## template-v13

Smaller sites, with the readable sources unchanged.

- `scripts/build-dist.js` builds the GitHub Pages site (it replaces the copy step in `pages.yml`; run it locally with
  `npm ci && node scripts/build-dist.js`, output in `dist/`, which git ignores):
  - copies the same explicit allowlist as before, plus `topic_images/` (Server+ lesson figures were missing on Pages);
  - moves the generated course data out of `index.html` into `course-data.js`, the engine scripts into `app-N.js` and
    the styles into `app.css`, all minified and versioned with a content hash, so browsers cache engine and course
    content separately and a change to one does not re-download the other;
  - minifies the data scripts and drops HTML comments;
  - converts PNG/JPEG/GIF lesson and question images to WebP (max 1600 px wide) when that saves at least 15 %, and
    rewrites every reference. Typical result: Server+ 7.5 MB to 3.9 MB, Cloud+ 4.2 MB to 2.2 MB.
- New dev dependencies `esbuild` and `sharp` (prebuilt binaries, installed with `npm ci --ignore-scripts` in Pages).
- Server: `compression` (gzip; streamed AI routes are excluded) and a cache policy for the study app: HTML
  `no-cache`, scripts/styles with `?v=<hash>` one year `immutable`, everything else one hour.
- Tests: `tests/build-dist.test.js` (skips without esbuild/sharp), `tests/ms-v12-server-static.test.js`; the Pages
  guard test now checks the allowlist in `build-dist.js`.

## template-v14

- Security: `overrides: { minimatch: '^11.0.13' }` in the root and `question-importer` package.json (nodemon pulled
  minimatch 10, open Dependabot alerts GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4). `overrides` is now one of the
  package.json keys a sync merges into courses. After syncing, run `npm install` in the course so its lock file
  picks the patched versions (this also lifts `qs` past 6.16.0 where an older course lock still held it).
  Same change as ms-template-v13.
- Test: `tests/v14-deps.test.js`.

## template-v15

- GitHub Actions brought to the versions MSCourseTemplate uses: checkout v7, cache v6, configure-pages v6,
  upload-pages-artifact v5, deploy-pages v5. deploy-pages v4 kept failing with "Fetching artifact metadata failed"
  although the artifact had been uploaded.
