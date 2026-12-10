# Plan: global search

## What exists today
- Two page-local filters: `filterTerms()` on the glossary (`content/study-spa/index.html:6629`) and `#qb-search` on the question bank (`:10514`).
- There is no global search and no search UI in the topbar (`#topbar`, `:1776`).
- Everything is client-side and works offline. All searchable content is already in the page as globals: `TOPICS`, `flashcards`, `quizzes`, `termGroups`, the acronyms list, `LABS`, `QUIZ_BANK` and `EXPLANATIONS`. `quiz_data_full.js` appends 665 more questions at load.
- Navigation entry points: `showPage(id, el, opts)` (`:7253`), `showTopic(ch, idx)` (`:7347`) and `remediationOpenTopic(ch, topicIdx)` (`:6964`).

(Line numbers are from 2026-12-08 and will drift; grep for the function names.)

## Decisions
1. **Scope:** one global search box in the topbar, opened with `/` or `Ctrl+K`. It returns grouped results: Lessons, Terms and acronyms, Flashcards, Questions and Labs.
2. **No server and no new dependency.** A small in-page index and a scorer keep it working on GitHub Pages and offline. The server API stays untouched, so there is no PostgreSQL or SQLite work.
3. **Private bank:** the index only covers what is already shipped. It never reads `content/private/`. Held questions are not in the bank, so they cannot leak.
4. **Not in the build output:** the index is built at runtime from the existing globals. That avoids a new generated file, a new entry in the `pages.yml` copy list and a build-marker change. Trade-off: a one-time build cost on first open, to be confirmed in S0.

## Files touched
- `content/study-spa/index.html` only, in hand-written regions outside the `@@BEGIN/@@END` markers (one agent edits this file at a time).
- `tests/search-engine.test.js` (new): scoring logic.
- `tests/ui-search.test.js` (new), or a Playwright spec if R1-E has landed.
- `README.md`: one line.

## Status (2026-12-09)
- **S0 done, S1 done.** Engine is in `content/study-spa/index.html` between `SEARCH-ENGINE-BEGIN/END` comments (outside the build markers); tests are in `tests/search-engine.test.js` (16 pass; full suite 219 pass on Windows Node 24). No UI yet (S2).
- **S0 measurements (Node, no browser on this machine):** 1,423 records (246 terms, 98 lessons, 170 flashcards, 877 questions = 790 bank + 87 chapter quiz, 32 labs), 1.19 M characters of text. Index build about 50 ms; a query takes about 10 to 25 ms. Lazy build is not needed. Headless-Chrome timing is still unmeasured; recheck in S2 on a real browser.
- **Corrections to earlier assumptions:** the bank has 790 questions, not about 1,500; there are 98 topics, not 88; the generic "not the best answer for this scenario" text is no longer in `explanations.js` or `quiz_data_full.js`. The boilerplate actually present is the answer label ("C)"), "is correct." and "Answer key:", and those are stripped from the index; `ZTA` is not in the official acronym list (190 entries), so "ZTA" returns nothing until the acronym backlog (P5) adds it.
- **Convention:** tests slice the block out of `index.html` with a vm sandbox, like `tests/quiz-engine.test.js`, so the engine has no `module.exports` guard.
- **Bug caught by a test:** a plain-object acronym map made the query `constructor` throw; the maps are now prototype-free.
- **Matching rules as built:** last query word matches as a prefix; earlier words must match exactly or as a prefix of a 4+ letter word; all words must match (AND). If nothing matches, a fallback accepts records where at least two words of 3+ letters, and at least half of them, match, at 30% score.

- **S2 done (UI), S3 not started.** Topbar Search button, a modal dialog (combobox + listbox ARIA, `aria-live` count, focus trap, Escape restores focus to the opener, 44 px targets, visible focus), `/` and `Ctrl+K` shortcuts (ignored while typing in a field or when Settings or Ask Study Buddy is open), 120 ms debounce, "Show N more" per group (cap 50), highlighted snippets built from ranges with `createElement`/`textContent` only. Code is in `index.html` between `SEARCH-UI-BEGIN/END`.
- **S2 verification (headless Chrome via a temporary page copy, since deleted):** open by `/`, `Ctrl+K` and click; Escape closes; focus returns to the Search button; arrow keys wrap; `aria-activedescendant` and `aria-selected` track; status line reads "25 results" / "No results"; hostile input produced no `img` or `script` nodes and no script ran; `/` is ignored inside a textarea; the Tab key cycles between input and close button. The desktop screenshot looked right. **Not verified:** mobile at 360 px (headless Chrome here cannot go below about 500 px wide, so the screenshot was cropped), a screen reader, and Edge/Firefox/Safari. R2 should cover 360 px with Playwright.
- **S3 done (navigation).** Code is in `index.html` between `SEARCH-NAV-BEGIN/END`.
  - Lesson: chapter page, Topics tab, that topic (not marked as read), focus on the slide.
  - Flashcard: chapter page, Flashcards tab, card set to the match (this saves the card position, as the card buttons already do).
  - Glossary term: Terminology page with the term typed into its filter. Acronym: Acronyms page at that card.
  - Lab: chapter page, Labs tab, scrolled to and focused on the lab card.
  - **Questions open read-only inside the dialog** (stem, exhibit, options with the correct one flagged, explanation) with a Back button; Escape goes back to the results first, then closes. This never reads or writes quiz progress. Interactive (sim, dropdown, etc.) questions show the stem, tab names and a note to practise them in Practice Quiz.
  - Explanation HTML is copied through an allow-list (`strong, b, em, i, br, code, ul, ol, li, p`, no attributes) from an inert DOMParser document, so nothing in an explanation can run.
- **S3 verification (headless Chrome, temporary page since deleted):** every kind landed on the right page, tab and item; the question view left `state.quizIndex` unchanged; Escape, Back and the Tab cycle work in the detail view; a hostile explanation snippet lost its script, image and handler.
- **Not done / deviations:** results are not deep-linkable by URL (chapter and tab are in the URL as before, the topic and flashcard index are not). That is the remaining S4 item along with `?q=`.

- **S4 done (extras), with one deviation.** Filter chips by type with counts (`aria-pressed`, keyboard reachable, focus stays on the chosen chip); recent searches (last 8, saved only when a result is opened, stored as a plain list of strings under `securityx_search_recent`, tolerant of blocked or corrupt storage, "Clear recent searches" option); a "Browse instead" fallback (Terminology, Acronym flashcards) when nothing matches; `?q=` deep link that opens the dialog and then removes the parameter so reload does not reopen it. **Not done: filter chips by domain.** Questions carry a domain tag but chapter-quiz questions do not, so a domain chip would silently hide them; it needs the per-question objective tags (roadmap P1) first.
- **S5 done (tests and gates).** `tests/search-engine.test.js` has 26 tests: tokenizing, ranking, acronym expansion, explanation-only hits, hostile input, partial sources, performance budget on the real content, recent-search helper, kind filter, and static checks that the UI, navigation and extras use no raw HTML sinks or `eval` and that the question view does not touch saved progress. Gates on Windows Node 24: `npm test` 241 pass, 0 fail; `build-content.js` changes nothing outside its markers; `check:question-sync` in sync. Browser behaviour was verified in headless Chrome for S2 to S4 (temporary page copies, deleted each time); there is no committed browser test because Playwright is not installed yet (R1-E/R2).
- **Mobile and accessibility pass (2026-12-09), search dialog.** Method: the page loaded in iframes of 320, 360, 768, 1024 and 1440 px in headless Chrome (an iframe gives a true layout width), with axe-core 4.10.2 (WCAG 2.0/2.1/2.2 A and AA plus best-practice rules, downloaded to a scratch folder, not added to the repo) run on the topbar, results, question view, recent-searches and no-results states. Result: **0 violations at every width.**
  - Fixed: "Show N more", "Browse" rows and the Back link were 3.84:1 on the highlighted row; they now use `--primary-dark` (about 6:1).
  - Added: the page behind the dialog is made `inert` while it is open (and restored on close, only for elements the dialog changed), because `aria-modal` alone does not stop screen-reader browsing of the background.
  - Verified: every control in the dialog is at least 44 by 44 px; input is 16 px (no iOS zoom); no clipped titles and no horizontal overflow of the dialog at any width, including a 100-character single word; the dialog is full-screen below 640 px.
  - axe "needs review" items, checked by hand: the close icon and note text are `#5f6368` on white (about 6:1).
  - Guarded by 3 new tests: contrast pairs computed from the page's own CSS variables, inert handling, and the 44 px and 16 px rules.
  - **Top bar overflow: fixed afterwards (2026-12-09).** Cause: `body` is a flex row and `#main` was a flex item with the default `min-width: auto`, so it grew to its widest content (448 px on the Dashboard) and dragged the top bar, with its action buttons, off the right edge; on top of that the bar itself never wrapped. Fix, in `index.html` CSS: `#main { min-width: 0 }`, `#topbar { flex-wrap: wrap }`, a shrinkable title, right-aligned wrapping action buttons, and on phones (640 px and below) the title, menu and Search button share row one while the action buttons use a compact second row (it becomes a third row at 320 px or when Sign in and Register show). Verified on 13 pages at 320, 360, 414, 768, 1024 and 1440 px: the top bar buttons are inside the viewport everywhere. Guarded by `tests/topbar-layout.test.js` (3 tests). Trade-off: the sticky bar is taller on phones (about 130 px) and between 641 and about 1100 px the action buttons may drop to a second row (120 px bar instead of 77 px).
  - **Other pages scrolled sideways (pre-existing page-content bugs): fixed too (2026-12-09).** Causes and fixes, all CSS in `index.html`: grid items defaulted to `min-width: auto`, so the Acronym page's flashcard controls stretched the two-column grid to 470 px and the page overflowed even at 1024 px (`.two-col > *, .three-col > * { min-width: 0 }`, `.flashcard-controls` now wraps; this also covers the chapter Flashcards tab); the Dashboard resume card's nowrap "Start learning" pill sat off-screen (`.dashboard-resume-card` wraps, body `flex: 1 1 180px`); Exam Domains rows had a fixed 220 px name column (`flex: 0 1 220px; min-width: 0`); hero stat tiles ("Total", "Source") were clipped at the hero's right edge on phones (`.exam-meta` wraps). Swept 54 page states (13 pages, the Dashboard resume variant, and all 6 tabs of all 8 chapters) at 320, 360, 414, 768, 1024 and 1440 px: no sideways scroll and the top bar buttons are inside the viewport in every state. Guarded by a 4th test in `tests/topbar-layout.test.js`.
  - **Whole-page colour contrast: fixed (2026-12-09).** axe-core's colour-contrast rule found 220 failing elements at 1440 px and 32 at 360 px on the first sweep (Dashboard, Exam Domains, Practice Quiz, Terminology, Acronyms, 2 chapters). Families and fixes: sidebar muted text 3.2 to 3.9:1 (`rgba(176,196,216,0.8)`, about 5 to 6:1); brand blue text on its own light tint 3.95 to 4.17:1 (new `--primary-text`, `#1557b0`); green, red and amber text on their tints, including the chapter-summary badge (`--accent-text`, `--danger-text`, `--warning-text`); orange, cyan and amber domain percentages and badges 2.2 to 3.3:1 (new `text` shade per domain in `content/src/meta.js` and `terms.js`, emitted by `scripts/build-content.js` as `var(--dtext-N, shade)`; the bright colours stay for bars and borders); the Dashboard "Start learning" pill 3.4:1 (dark translucent fill, 6.7:1); white text on bright-green fills (`#34a853`, 3.05:1) now on `--accent-text`; and the chapter 6 Python code-lab (`.ide-*` widgets, 2.1 to 3.8:1). **Dark and high-contrast themes keep exactly their previous colours** (the new variables point back to the brand colours there; verified by reading computed colours in all four themes). Final sweep, transitions disabled: **0 violations at 1440 and 360 px across the 13 pages plus all 6 tabs of all 8 chapters.** Guarded by `tests/contrast.test.js` (scans every stylesheet rule that sets colour and background and fails below 4.5:1, plus checks for the variables, themes, sidebar, pill and domain shades).
  - **Not covered by axe:** about 800 to 900 elements per sweep that axe reports as "needs review" because they sit over gradients, images or overlapping boxes (mostly the blue hero banners and notes areas), the dark, sepia and high-contrast themes (only their variable overrides were checked, not the whole page), tab states that need interaction (an opened scenario, a graded lab, the quiz results screens), and the real screen-reader pass. The sidebar landmark label and "content outside landmarks" findings are fixed (labelled `aside` + `nav`, `header`, single `main`, labelled assistant `aside`; axe landmark/region rules report nothing on 9 pages; `tests/landmarks.test.js`).
  - Still not covered: a real screen reader (NVDA, VoiceOver, TalkBack), real touch devices, Firefox and Safari, 200% zoom and forced-colours mode.
- **Still open:** a real screen-reader and device pass; domain chips (needs P1 objective tags); URL deep links to a topic or flashcard position.

## Steps

**S0. Measure (read-only).** Count searchable text per source and time a naive index build in headless Chrome. Check which `TOPICS` fields are HTML and need stripping (topic bodies are the bulk of the text).

**S1. Pure search module, written for testability.**
- `searchBuild(sources)` flattens each source into records `{kind, ch, ref, title, body, tags}`: strips HTML to text, lowercases, removes accents and punctuation.
- `searchQuery(index, q, opts)` tokenizes, then does prefix matching on the last token. AND across tokens, with an OR fallback at a lower score.
- Questions are indexed on stem, options and explanation text (decided 2026-12-08). Field weights: stem > options > explanation, so a stem hit outranks the same word in an explanation. Explanations come from `EXPLANATIONS`, keyed by question `num`; a question with no explanation is still indexed on stem and options.
- Scoring: title match > term or acronym exact match > body match. Exact acronym hits rank first, so "HSM" returns the glossary entry before lesson prose.
- Acronym expansion: "zero trust" also matches ZTA, and "ZTA" also matches the spelled-out form, using the existing acronyms list.
- Returns the top N per kind, with a snippet and highlight ranges.
- Plain functions with a `module.exports` guard, like the quiz engine, so `node --test` can import them.

**S2. UI.**
- Topbar input plus a dropdown panel, or a full-screen overlay on mobile (the bottom nav already exists).
- Debounce about 120 ms. Grouped results, with "show all" per group.
- Accessibility: combobox/listbox ARIA pattern, `aria-live` result count, arrow-key and Enter navigation, Escape to close, 44 px targets, visible focus (matches R1-4).
- Escaping: render with `textContent` and build highlights from ranges, never by injecting HTML (matches R1-1/R1-2).

**S3. Navigation on selection.**
- Lesson: `showPage(ch)`, then `showTopic(ch, idx)`.
- Term or acronym: open the glossary and scroll to it.
- Flashcard: open the chapter's flashcard tab at that card.
- Question: open it with its explanation, read-only (answering needs training mode).
- Lab: open the lab.
- Update the URL hash so results are linkable, using the existing `updateHash` option.

**S4. Extras (optional, in this order).** Recent searches in `safeStorage`; filter chips by kind and domain; a no-results state that suggests the glossary; `?q=` deep links.

**S5. Tests and gates.**
- Unit tests: a word found only in an explanation still returns the question, but ranks below a stem match; questions without an explanation do not break the index; tokenization and accent folding; prefix matching and ranking (acronym hit beats body hit, title hit beats body hit); acronym expansion; empty and one-character queries; hostile input (`<img onerror>`, regex metacharacters) must never throw or inject.
- UI test: load the page, search "zero trust", pick a lesson result, assert the right topic is visible and the keyboard path works.
- Gates: `node scripts/build-content.js` produces no diff outside the markers, then `npm run check:question-sync` and `npm test`.

## Risks
- Index size and startup cost: about 88 topics and about 1,500 questions should be fine. If S0 shows it is slow, build the index lazily on first focus.
- Explanation text adds noise (about 666 explanations carry generic wrong-option text such as "not the best answer for this scenario"). Drop those boilerplate phrases from the index, or down-weight them, so they do not match queries like "best" or "scenario". The P1 explanation rewrite will reduce this over time.
- Common words such as "access" match everywhere. Weight titles and glossary terms above body text.
- Held or retired questions are not in the loaded bank, so nothing extra needs filtering.
- Concurrent `index.html` edits: only one agent touches the file, and the build runs only after S2 finishes.

## Decisions made
1. Questions are searchable by stem, options and explanation text (decided 2026-12-08).

## Open questions (resolved)
1. Ship S0 to S3 as the first release and leave S4 for later? (Recommended.)
