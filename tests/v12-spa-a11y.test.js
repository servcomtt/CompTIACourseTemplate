'use strict';
// template-v12: front-end review fixes (themes, quiz accessibility, keyboard access, OS preferences, navigation, print).
// Verified in headless Chromium with axe-core 4.x (wcag2a/aa, wcag21aa, best-practice) on the dashboard, a chapter, the practice
// setup, a choice question, a drop-down and a match question and the Settings dialog, in the default, dark, sepia and
// high-contrast themes: 0 violations (before: up to 19 contrast failures per page in dark, critical select-name on drop-downs).
// These static checks guard the wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const mainCss = (() => { const i = html.indexOf('<style>'); return html.slice(i, html.indexOf('</style>', i)).replace(/\/\*[\s\S]*?\*\//g, ''); })();
const rule = sel => {
  const m = mainCss.match(new RegExp('(?:^|[\\n}])\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
  assert.ok(m, 'rule ' + sel);
  return m[1];
};
function fnSource(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' missing');
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}

test('themed surfaces: no hard-coded white backgrounds on themed controls', () => {
  for (const sel of ['#topbar', '.pq-opt', '.pq-ix-chip', '.pq-ix-slot', '.pq-ix-tab', '.pq-mode-btn', '.pq-topic-btn', '.pq-qtype-btn', '.quiz-option',
    '.term-entry', '.term-search', '.gsearch-btn', '#gsearch-input', '.gs-chip', '.sb-ask-msg--ai', '.cm-card', '.co-card']) {
    const r = rule(sel);
    assert.doesNotMatch(r, /background:\s*(#fff\b|#ffffff\b|white\b)/i, sel);
    assert.match(r, /background:\s*var\(--card-bg\)/, sel);
  }
  // Buttons do not inherit the text colour: the themed ones set it (near-black text on a dark card was unreadable).
  for (const sel of ['.pq-ix-chip', '.pq-ix-slot', '.pq-ix-tab', '.pq-mode-btn', '.pq-topic-btn', '.pq-qtype-btn']) assert.match(rule(sel), /color:\s*var\(--text\)/, sel);
  assert.doesNotMatch(fnSource('pqRenderQuestion'), /background:#fff/, 'quiz images use the exhibit background variable');
  assert.match(rule('.pq-q-img'), /background: var\(--exhibit-bg\)/);
});

test('text on the primary fill uses --on-primary (black on the high-contrast yellow); dark theme blue/red text is readable', () => {
  assert.match(rule(':root'), /--on-primary: #fff;/);
  const hc = rule('body.theme-contrast');
  assert.match(hc, /--primary: #ffff00/);
  assert.match(hc, /--on-primary: #000/);
  for (const sel of ['.btn-primary', '.ch-tab.active', '.settings-pill.active', '.chapter-card .ch-badge', '.scenario-num', '.topic-table th', '.gs-chip[aria-pressed="true"]']) {
    assert.match(rule(sel), /color: var\(--on-primary\)/, sel);
  }
  assert.match(rule('#sidebar-header .book-badge'), /color: var\(--on-primary\)/);
  assert.match(mainCss, /body\.theme-dark \{ --primary-text: #58a6ff; --danger-text: #ff7b72; \}/);
  // Light-theme contrast items from the review.
  assert.match(rule('.topic-title'), /color: var\(--primary-text\)/);
  assert.match(rule('#bottom-nav .bn-item.active'), /color: var\(--primary-text\)/);
  assert.doesNotMatch(rule('.pq-src-n'), /opacity/);
  // Native controls follow the chosen theme rather than the OS (so no color-scheme meta tag that would fight it).
  assert.match(mainCss, /body\.theme-dark, body\.theme-contrast \{ color-scheme: dark; \}/);
  assert.doesNotMatch(html, /<meta name="color-scheme" content=/);
});

test('practice quiz: names, states and live feedback for assistive technology', () => {
  assert.match(html, /id="pq-feedback" role="status" aria-live="polite" tabindex="-1"/);
  assert.match(html, /id="pq-question-text" tabindex="-1"/);
  assert.match(html, /<span id="pq-timer" role="timer"/);
  const render = fnSource('pqRenderQuestion');
  assert.match(render, /btn\.type = 'button'/);
  assert.match(render, /setAttribute\('aria-pressed', 'false'\)/);
  assert.match(render, /alt="Exhibit \$\{n \+ 1\} of \$\{qImages\.length\} for question #/);
  assert.match(render, /loading="lazy" decoding="async"/);
  assert.match(fnSource('pqSelectOpt'), /setAttribute\('aria-pressed', 'true'\)/);
  assert.match(fnSource('pqPaintAnswered'), /setAttribute\('aria-pressed', selected\.includes\(l\)/);
  const tasks = html.match(/const PQ_TASKS = \{[\s\S]*?\n\};/)[0];
  assert.match(tasks, /sel\.setAttribute\('aria-label', lab\.textContent\)/, 'drop-downs are named by their row');
  assert.match(tasks, /slot\.setAttribute\('aria-label', g\.label \+ ': ' \+ \(st\.place\[i\] == null \? 'empty'/, 'match slots say what is placed');
  assert.match(tasks, /c\.setAttribute\('aria-pressed', st\.pick === k/, 'picked match chip');
  assert.match(tasks, /b\.setAttribute\('aria-pressed', st\.sel\.includes\(i\)/, 'hotspot lines');
  assert.equal((tasks.match(/const f = pqIxFocusState\(/g) || []).length, 2, 'match and order draw() record focus');
  assert.equal((tasks.match(/pqIxRestoreFocus\(f, /g) || []).length, 2, 'and restore it after the rebuild');
});

test('focus survives quiz re-renders (pqIxRestoreFocus) and moves to the question / feedback', () => {
  // Minimal DOM: buttons with dataset.k and disabled, zones with querySelectorAll/contains.
  const mk = (k, disabled) => ({ dataset: { k }, disabled, focused: false, focus() { ctx.document.activeElement = this; } });
  const zone = list => ({ list, querySelectorAll: () => list, contains: el => list.includes(el) });
  const ctx = { document: { activeElement: null } };
  vm.createContext(ctx);
  vm.runInContext(fnSource('pqIxFocusState') + fnSource('pqIxRestoreFocus'), ctx);
  // Same control after the rebuild (new node, same data-k).
  let bank = zone([mk('c0'), mk('c1')]), grid = zone([mk('s0')]);
  ctx.document.activeElement = bank.list[1];
  let f = ctx.pqIxFocusState([bank, grid]);
  bank = zone([mk('c0'), mk('c1')]);
  ctx.pqIxRestoreFocus(f, [bank, grid]);
  assert.equal(ctx.document.activeElement, bank.list[1]);
  // The control is gone (order step placed): the next enabled one in the same zone.
  ctx.document.activeElement = bank.list[0];
  f = ctx.pqIxFocusState([bank, grid]);
  const bank2 = zone([mk('c1')]);
  ctx.pqIxRestoreFocus(f, [bank2, grid]);
  assert.equal(ctx.document.activeElement, bank2.list[0]);
  // Same chip now disabled (used): nearest enabled in its zone, else another zone.
  ctx.document.activeElement = bank2.list[0];
  f = ctx.pqIxFocusState([bank2, grid]);
  const bank3 = zone([mk('c1', true)]);
  ctx.pqIxRestoreFocus(f, [bank3, grid]);
  assert.equal(ctx.document.activeElement, grid.list[0]);
  assert.match(fnSource('pqSubmit'), /pqFocusAfterAnswer\(\);/);
  assert.match(fnSource('pqGoTo'), /pqFocusQuestion\(\);/);
  assert.match(fnSource('pqStart'), /pqFocusQuestion\(\);/);
});

test('exam mode Next advances (pqGoTo refuses jumps in exams, so Next steps forward itself)', () => {
  const next = fnSource('pqNext');
  assert.match(next, /if \(pqState\.quizType === 'exam'\) \{[\s\S]*pqState\.current\+\+;[\s\S]*pqRenderQuestion\(\);/);
  const ctx = { pqState: { quizType: 'exam', current: 0, deck: [1, 2, 3] }, rendered: 0, document: { getElementById: () => null } };
  ctx.pqRenderQuestion = () => ctx.rendered++; ctx.pqFocusQuestion = () => {}; ctx.pqShowResults = () => {};
  vm.createContext(ctx);
  vm.runInContext(fnSource('pqGoTo') + next, ctx);
  vm.runInContext('pqNext(); pqNext();', ctx);
  assert.equal(ctx.pqState.current, 2);
  assert.equal(ctx.rendered, 2);
});

test('exam: beforeunload guard while a timed exam runs; timer announces 10 and 1 minute left', () => {
  assert.match(html, /window\.addEventListener\('beforeunload', e => \{[\s\S]*?pqState\.quizType !== 'exam' \|\| !pqState\.timer[\s\S]*?e\.preventDefault\(\);/);
  assert.match(fnSource('pqStart'), /left === 600 \|\| left === 60/);
});

test('keyboard: clickable div/span controls get role=button, tabindex and Enter/Space activation', () => {
  const list = html.match(/const SB_KBD_CONTROLS = \[[\s\S]*?\n\];/)[0];
  for (const sel of ['.scenario-q', '.flashcard-wrap', '.accordion-header', '.chapter-card .ch-title', '.settings-swatch', '.settings-pill', '.term-group-header', '.pq-review-toggle', '.next-step-card', '.topic-dot']) {
    assert.ok(list.includes(`sel: '${sel}'`), sel);
  }
  assert.match(list, /sel: '\.scenario-q', expanded:/);
  assert.match(list, /sel: '\.accordion-header', expanded:/);
  assert.match(list, /sel: '\.flashcard-wrap', pressed:/);
  const enh = fnSource('sbA11yEnhance');
  assert.match(enh, /setAttribute\('role', 'button'\)/);
  assert.match(enh, /setAttribute\('tabindex', '0'\)/);
  assert.match(enh, /'pre\.pq-exhibit, #pq-exhibit'[\s\S]*setAttribute\('role', 'region'\)/, 'scrollable exhibits are focusable regions');
  assert.match(html, /if \(e\.key !== 'Enter' && e\.key !== ' ' && e\.key !== 'Spacebar'\) return;[\s\S]*?hasAttribute\('data-sb-kbd'\)[\s\S]*?el\.click\(\);/);
  assert.match(html, /new MutationObserver\(/, 'controls rendered later are enhanced too');
  // Settings pills and swatches are toggle buttons in the static markup, kept in sync by syncSettingsUI.
  const pills = html.match(/<span class="settings-pill[^"]*"[^>]*>/g);
  assert.equal(pills.length, 8);
  for (const p of pills) assert.match(p, /role="button" tabindex="0" aria-pressed="(true|false)"/);
  const sw = html.match(/<div class="settings-swatch( active)?"[^>]*>/g);
  assert.equal(sw.length, 5, 'Auto, Default, Dark, Sepia, Contrast');
  for (const p of sw) assert.match(p, /role="button" tabindex="0" aria-pressed="(true|false)"/);
  assert.match(fnSource('syncSettingsUI'), /setAttribute\('aria-pressed'/);
  for (const id of ['spacing-slider', 'tog-motion', 'tog-bold', 'tog-links']) assert.match(html, new RegExp('id="' + id + '" aria-label="[^"]+"'), id);
});

test('a "Skip to content" link is the first focusable element and targets <main>', () => {
  const body = html.slice(html.indexOf('<body>'));
  assert.match(body, /^<body>\s*<a class="skip-link" href="#content">Skip to content<\/a>/);
  assert.match(html, /skip\.addEventListener\('click'[\s\S]*?main\.setAttribute\('tabindex', '-1'\)[\s\S]*?main\.focus\(\)/);
  assert.match(rule('.skip-link:focus'), /top: 12px/);
});

test('OS preferences: theme and reduced motion default to "auto"', () => {
  const d = html.match(/const SETTINGS_DEFAULTS = \{[\s\S]*?\};/)[0];
  assert.match(d, /theme:\s*'auto'/);
  assert.match(d, /reduceMotion:\s*'auto'/);
  const eff = fnSource('sbEffectiveSettings');
  const ctx = { sbPrefers: q => ctx.os[q] || false, os: {} };
  vm.createContext(ctx);
  vm.runInContext(eff, ctx);
  assert.equal(ctx.sbEffectiveSettings({ theme: 'auto', reduceMotion: 'auto' }).theme, 'default');
  ctx.os = { '(prefers-color-scheme: dark)': true, '(prefers-reduced-motion: reduce)': true };
  assert.equal(ctx.sbEffectiveSettings({ theme: 'auto', reduceMotion: 'auto' }).theme, 'dark');
  assert.equal(ctx.sbEffectiveSettings({ theme: 'auto', reduceMotion: 'auto' }).reduceMotion, true);
  assert.equal(ctx.sbEffectiveSettings({ theme: 'sepia', reduceMotion: '0' }).theme, 'sepia', 'an explicit choice wins');
  assert.equal(ctx.sbEffectiveSettings({ theme: 'sepia', reduceMotion: '0' }).reduceMotion, false);
  assert.match(fnSource('applySettings'), /sbEffectiveSettings\(s\)/);
  assert.match(html, /m\.addEventListener\('change', f\)/, 'live OS changes re-apply');
  assert.match(mainCss, /@media \(prefers-reduced-motion: reduce\) \{\s*body:not\(\.motion-ok\) \*/);
});

test('page changes update document.title and move focus to the page heading (not on first load)', () => {
  const i = html.indexOf('function showPage(');
  const sp = html.slice(i, html.indexOf('\n}\n', i)); // default parameter `options = {}` defeats the brace scan
  assert.match(sp, /document\.title = \(chapterTitles\[id\] \|\| id\) \+ ' · ' \+ COURSE\.shortName;/);
  assert.match(sp, /if \(sbRouteReady && options\.focus !== false\) sbFocusPageHeading\(\);/);
  assert.match(html, /<h2 id="topbar-title" tabindex="-1">/);
  assert.match(fnSource('sbFocusPageHeading'), /focus\(\{ preventScroll: true \}\)/);
  assert.match(html, /applyRouteFromUrl\(\);\s*sbRouteReady = true;/);
});

test('print stylesheet hides the app chrome and expands tab panels and scenario answers', () => {
  const p = mainCss.match(/@media print \{[\s\S]*?\n  \}/)[0];
  for (const sel of ['#sidebar', '#bottom-nav', '#topbar', '#sb-ask-region', '.ch-tab-bar']) assert.ok(p.includes(sel), sel);
  assert.match(p, /\.ch-tab-panel, \.scenario-a \{ display: block !important; \}/);
  assert.match(p, /a\[href\^="http"\]::after/);
});

test('CLS: the auth widget slot is in the markup and reserves its room before db-client.js fills it', () => {
  assert.match(html, /<div class="topbar-actions">\s*<div id="sb-auth-widget" style="display:flex;align-items:center;gap:8px;margin-left:8px;flex-shrink:0"><\/div>/);
  assert.match(rule('#sb-auth-widget:empty'), /min-width: 156px/);
});
