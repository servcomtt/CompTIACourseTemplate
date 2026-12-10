'use strict';
// Global search engine (content/study-spa/index.html, SEARCH-ENGINE block): pure logic, no DOM.
// The block is sliced out of the page script and evaluated in a vm sandbox, like tests/quiz-engine.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const spa = path.join(__dirname, '..', 'content', 'study-spa');
const html = fs.readFileSync(path.join(spa, 'index.html'), 'utf8');
const a = html.indexOf('/* SEARCH-ENGINE-BEGIN');
const b = html.indexOf('/* SEARCH-ENGINE-END */');
assert.ok(a >= 0 && b > a, 'SEARCH-ENGINE block markers not found in index.html');

const ctx = vm.createContext({});
vm.runInContext(html.slice(a, b) + '\nthis.S = { searchBuild, searchQuery, searchNorm, searchPlain, searchRecentUpdate };', ctx);
const S = ctx.S;

const R = (list, q, max) => [...S.searchRecentUpdate(list, q, max)];
const mini = () => S.searchBuild({
  chapterTitles: { ch1: 'Ch 1' },
  acronymsList: [{ a: 'HSM', d: 'Hardware Security Module' }, { a: 'ACL', d: 'Access Control List' }],
  termGroups: [{ id: 'tg1', terms: [{ name: 'Zero Trust', def: 'Never trust, always verify.', subtypes: [{ name: 'Microsegmentation', def: 'Per-workload isolation.' }] }] }],
  TOPICS: { ch1: [{ title: 'Key Storage', keypoint: 'Keys live in hardware.', paragraphs: ['A <strong>hardware security module</strong> protects keys. Café &amp; bar.'] }] },
  flashcards: { ch1: [{ term: 'Policy', def: 'Mandatory high-level statement.' }] },
  quizzes: { ch1: [{ q: 'Which document is mandatory?', opts: ['Policy', 'Guideline'], ans: 0, exp: 'Policies are mandatory.' }] },
  QUIZ_BANK: [
    { num: 1, q: 'Which control isolates workloads?', opts: [['A', 'Firewall'], ['B', 'Microsegmentation']], ans: 'B' },
    { num: 2, q: 'Which control stores keys?', opts: [['A', 'Spreadsheet'], ['B', 'Vault']], ans: 'B' },
    { num: 3, q: 'Pick the best option for logging.', opts: [['A', 'Syslog'], ['B', 'Notes']], ans: 'A' },
  ],
  EXPLANATIONS: {
    1: { correct: '<strong>B)</strong> <strong>Microsegmentation</strong> is correct. It limits lateral movement.', wrong: '<strong>A)</strong> Firewall - perimeter only.' },
    2: { correct: '<strong>B)</strong> Vault is correct. Uses tamper-resistant hardware.', wrong: '' },
  },
  LABS: { ch1: { activities: [{ id: 'l1', type: 'click-match', title: 'Match the Document', items: [{ text: 'Use AES-256', category: 'Standard' }] }] } },
});

test('normalisation folds case, accents and punctuation; strips tags and entities', () => {
  assert.equal(S.searchNorm('  Café, AES-256! '), 'cafe aes 256');
  assert.equal(S.searchNorm(null), '');
  assert.equal(S.searchPlain('<b>A &amp; B</b> &#x27;x&#39; &lt;i&gt;'), "A & B 'x"+"' <i>");
});

test('short or empty queries return nothing', () => {
  const idx = mini();
  for (const q of ['', ' ', 'a', '!', null, undefined, '(((']) assert.equal(S.searchQuery(idx, q).total, 0, String(q));
});

test('groups results by kind and ranks an exact title above a body mention', () => {
  const r = S.searchQuery(mini(), 'zero trust');
  assert.equal(r.groups.term.items[0].title, 'Zero Trust');
  const r2 = S.searchQuery(mini(), 'hsm');
  assert.equal(r2.groups.term.items[0].title, 'HSM');
});

test('acronyms expand in both directions', () => {
  const idx = mini();
  const byName = S.searchQuery(idx, 'hardware security module');
  assert.ok(byName.groups.term.items.some(i => i.title === 'HSM'), 'spelled-out query finds the acronym entry');
  const byAcr = S.searchQuery(idx, 'ACL');
  assert.ok(byAcr.groups.term.items.some(i => i.title === 'ACL'));
  assert.ok(S.searchQuery(idx, 'hsm').groups.lesson, 'acronym query finds a lesson that only spells it out');
});

test('prefix match on the last word; earlier words need to be whole words or 4+ letter stems', () => {
  const idx = mini();
  assert.ok(S.searchQuery(idx, 'microseg').groups.term, 'prefix of the last word');
  const full = S.searchQuery(idx, 'microsegmentation lateral').groups.question.items[0];
  const stem = S.searchQuery(idx, 'microseg lateral').groups.question.items[0];
  assert.equal(full.ref.num, 1);
  assert.equal(stem.ref.num, 1, 'a 4+ letter non-final prefix still matches in AND mode');
  // "mic" is a short non-final prefix: no AND match, so only the weaker any-words fallback can return it.
  const short = S.searchQuery(idx, 'mic lateral').groups.question;
  assert.ok(!short || short.items[0].score < full.score, 'fallback matches rank below a full match');
});

test('accents fold: "cafe" finds "Café"', () => {
  assert.ok(S.searchQuery(mini(), 'cafe').groups.lesson);
});

test('a word found only in an explanation still returns the question, below a stem match', () => {
  const idx = mini();
  const r = S.searchQuery(idx, 'lateral');
  assert.equal(r.groups.question.items[0].ref.num, 1, 'explanation-only hit');
  const r2 = S.searchQuery(idx, 'keys');
  const q = r2.groups.question.items;
  assert.equal(q[0].ref.num, 2, 'stem match ranks first');
  const r3 = S.searchQuery(idx, 'tamper');
  assert.equal(r3.groups.question.items[0].ref.num, 2);
});

test('questions without an explanation do not break the index', () => {
  const r = S.searchQuery(mini(), 'syslog');
  assert.equal(r.groups.question.items[0].ref.num, 3);
});

test('answer-label boilerplate is not indexed', () => {
  const r = S.searchQuery(mini(), 'correct');
  assert.equal(r.total, 0, '"is correct" and "B)" labels are stripped from explanations');
});

test('chapter quizzes and labs are searchable', () => {
  const idx = mini();
  assert.ok(S.searchQuery(idx, 'mandatory').groups.question.items.some(i => i.ref.src === 'chapterQuiz'));
  assert.equal(S.searchQuery(idx, 'aes').groups.lab.items[0].ref.id, 'l1');
});

test('snippets carry highlight ranges that fall inside the snippet text', () => {
  const r = S.searchQuery(mini(), 'lateral');
  const sn = r.groups.question.items[0].snippet;
  assert.ok(sn.ranges.length >= 1);
  for (const [s, e] of sn.ranges) {
    assert.ok(s >= 0 && e <= sn.text.length && e > s);
    assert.equal(sn.text.slice(s, e).toLowerCase(), 'lateral');
  }
});

test('results expose the highlight tokens (including acronym expansions)', () => {
  assert.deepEqual([...S.searchQuery(mini(), 'zero trust').tokens], ['zero', 'trust']);
  assert.ok(S.searchQuery(mini(), 'hsm').tokens.includes('hardware'));
  assert.equal(S.searchQuery(mini(), 'a').tokens.length, 0);
});

test('perKind limits items but keeps the full total', () => {
  const r = S.searchQuery(mini(), 'control', { perKind: 1 });
  assert.equal(r.groups.question.items.length, 1);
  assert.ok(r.groups.question.total >= 2);
});

test('hostile and odd input never throws and never matches on its own markup', () => {
  const idx = mini();
  const hostile = ['<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '.*', '[a-z]+(', '\\', '\u0000\u0001', 'a'.repeat(5000), '"; DROP TABLE x;--', '__proto__', 'constructor'];
  for (const q of hostile) {
    let r;
    assert.doesNotThrow(() => { r = S.searchQuery(idx, q); }, q.slice(0, 20));
    assert.ok(r.total >= 0);
    for (const g of Object.values(r.groups)) for (const it of g.items) assert.ok(!/[<>]/.test(it.snippet.text) || /[<>]/.test(JSON.stringify(idx.recs.find(x => x.id === it.id).fields)), 'snippets contain no tags');
  }
});

test('missing or partial sources are tolerated', () => {
  assert.doesNotThrow(() => S.searchBuild());
  assert.doesNotThrow(() => S.searchBuild({ QUIZ_BANK: [null, {}, { num: 9 }], TOPICS: { ch1: [{}] }, LABS: { ch1: null } }));
  assert.equal(S.searchQuery(null, 'policy').total, 0);
});

// ---- real shipped content ----
const real = (() => {
  const stub = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : stub()), apply: () => stub() });
  const win = { addEventListener() {}, document: stub() };
  const c = vm.createContext({ window: win, document: win.document, console, localStorage: stub(), navigator: {}, setTimeout, clearTimeout });
  const reg = n => html.match(new RegExp('/\\*@@BEGIN ' + n + '@@\\*/([\\s\\S]*?)/\\*@@END ' + n + '@@\\*/'))[1];
  const code = ['acronymsList', 'flashcards', 'quizzes', 'termGroups', 'TOPICS', 'chapterTitles'].map(reg).join('\n')
    + ['quiz_data.js', 'explanations.js', 'quiz_data_full.js', 'labs.js'].filter(f => fs.existsSync(path.join(spa, f))).map(f => fs.readFileSync(path.join(spa, f), 'utf8')).join('\n')
    + '\nthis.src = { TOPICS, flashcards, quizzes, termGroups, acronymsList, QUIZ_BANK, EXPLANATIONS, LABS, chapterTitles };';
  vm.runInContext(code, c);
  return c.src;
})();

test('real content: index builds from every source and stays within the performance budget', () => {
  const t0 = Date.now();
  const idx = S.searchBuild(real);
  assert.ok(Date.now() - t0 < 2000, 'build under 2 s even on a slow CI box');
  const kinds = new Set(idx.recs.map(r => r.kind));
  for (const k of ['lesson', 'term', 'flashcard', 'question', 'lab']) assert.ok(kinds.has(k), k);
  assert.ok(idx.recs.filter(r => r.kind === 'question').length >= real.QUIZ_BANK.length);
  const t1 = Date.now();
  S.searchQuery(idx, 'encryption');
  assert.ok(Date.now() - t1 < 500);
});

test('real content: each chapter\'s first topic, the first acronym and flashcard are findable', () => {
  const idx = S.searchBuild(real);
  for (const [ch, topics] of Object.entries(real.TOPICS)) {
    if (topics[0]) assert.ok(S.searchQuery(idx, topics[0].title).groups.lesson, `${ch} first topic`);
  }
  if (real.acronymsList[0]) assert.ok(S.searchQuery(idx, real.acronymsList[0].a).total > 0, 'first acronym');
  const fc = Object.values(real.flashcards).flat()[0];
  if (fc) assert.ok(S.searchQuery(idx, fc.term).total > 0, 'first flashcard term');
  assert.equal(S.searchQuery(idx, '<img onerror=alert(1)>').total, 0);
});

// ---- UI wiring (static checks; behaviour was verified in headless Chrome, see docs/SEARCH_PLAN.md) ----
test('search UI: dialog, button and shortcuts are wired and never use innerHTML or eval', () => {
  for (const id of ['gsearch-btn', 'gsearch-overlay', 'gsearch-input', 'gsearch-results', 'gsearch-status', 'gsearch-close'])
    assert.ok(html.includes('id="' + id + '"'), id);
  assert.match(html, /role="combobox"/);
  assert.match(html, /role="listbox"/);
  assert.match(html, /aria-modal="true"/);
  const ui = html.slice(html.indexOf('/* SEARCH-UI-BEGIN'), html.indexOf('/* SEARCH-UI-END */'));
  assert.ok(ui.length > 1000, 'UI block present');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(ui), 'UI renders with textContent only');
  assert.ok(!/\beval\s*\(/.test(ui), 'no eval (CSP has no unsafe-eval)');
  // If the page sets a meta CSP it must not need eval for search to work (script-src has no 'unsafe-eval').
  const csp = html.match(/Content-Security-Policy"[^>]*content="([^"]*)"/);
  if (csp) assert.ok(!/unsafe-eval/.test(csp[1]) || !/\beval\b/.test(html.slice(html.indexOf('/* SEARCH-UI-BEGIN'), html.indexOf('/* SEARCH-UI-END */'))));
});

test('search navigation: every result kind is handled and the block renders without raw HTML injection', () => {
  const nav = html.slice(html.indexOf('/* SEARCH-NAV-BEGIN'), html.indexOf('/* SEARCH-NAV-END */'));
  assert.ok(nav.length > 1000, 'navigation block present');
  for (const fn of ['searchNavigate', 'searchGoLesson', 'searchGoFlashcard', 'searchGoTerm', 'searchGoAcronym', 'searchGoLab', 'searchShowDetail', 'searchAppendSafeHtml'])
    assert.ok(nav.includes('function ' + fn), fn);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(/.test(nav), 'no raw HTML sinks in the navigation block');
  // Explanations are rendered through the allow-list copier, which only knows these formatting tags.
  assert.match(nav, /SEARCH_SAFE_TAGS = \{ STRONG: 1, B: 1, EM: 1, I: 1, BR: 1, CODE: 1, UL: 1, OL: 1, LI: 1, P: 1 \}/);
  // Questions open read-only: the question view must not touch quiz progress state.
  const qv = nav.slice(nav.indexOf('function searchQuestionView'), nav.indexOf('function searchHideDetail'));
  assert.ok(!/state\.|saveState/.test(qv), 'question view does not read or write saved progress');
  // Every navigation target the handlers rely on exists in the page.
  for (const fn of ['showPage', 'showChTab', 'showTopic', 'updateCard', 'filterTerms', 'updateAcroCard'])
    assert.ok(new RegExp('function ' + fn + '\\(').test(html), 'page function ' + fn);
  assert.ok(html.includes('id="gsearch-detail"') && html.includes('id="gsearch-back"'));
});

test('kind filter option limits results to the chosen kinds', () => {
  const r = S.searchQuery(mini(), 'control', { kinds: ['question'] });
  assert.deepEqual(Object.keys(r.groups), ['question']);
  assert.equal(S.searchQuery(mini(), 'control', { kinds: ['lab'] }).total, 0);
});

test('recent searches: newest first, de-duplicated, capped, junk-tolerant', () => {
  assert.deepEqual(R(['A b', 'zero trust'], '  Zero   TRUST ', 3), ['Zero TRUST', 'A b']);
  assert.deepEqual(R(['1a', '2b', '3c'], '4d', 3), ['4d', '1a', '2b']);
  assert.deepEqual(R(['x'], 'a', 3), ['x'], 'a 1-character query is not remembered');
  assert.deepEqual(R(null, 'hello', 2), ['hello']);
  assert.deepEqual(R([1, null, '', ' ', 'ok', {}], '', 5), ['ok'], 'non-string and blank entries are dropped');
  assert.deepEqual(R(['x'.repeat(500)], 'yy', 5).map(x => x.length), [2, 100], 'entries are length-capped');
  assert.equal(R(undefined, undefined).length, 0);
});

test('search UI extras: chips, recent searches, browse fallback and ?q= deep link are wired', () => {
  const ui = html.slice(html.indexOf('/* SEARCH-UI-BEGIN'), html.indexOf('/* SEARCH-UI-END */'));
  assert.ok(html.includes('id="gsearch-chips"'));
  assert.match(ui, /aria-pressed/);
  assert.match(ui, /SEARCH_RECENT_KEY = COURSE\.storagePrefix \+ '_search_recent'/);
  assert.match(ui, /catch \(e\) \{ \/\* storage unavailable/, 'recent-search storage failures are swallowed');
  assert.match(ui, /action: 'page', page: 'terminology'/);
  assert.match(ui, /new URLSearchParams\(window\.location\.search\)\.get\('q'\)/);
  assert.match(ui, /searchParams\.delete\('q'\)/, 'the q parameter is removed once consumed');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(/.test(ui));
  // Only text goes into localStorage (a list of query strings), never result objects or HTML.
  assert.match(ui, /localStorage\.setItem\(SEARCH_RECENT_KEY, JSON\.stringify\(list\)\)/);
});

// ---- accessibility guards (axe-core 4.10 was run in headless Chrome at 320/360/768/1024/1440 px: 0 violations) ----
function lum(hex) {
  const c = hex.replace('#', '').match(/../g).map(h => parseInt(h, 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const blend = (fg, alpha, bg) => '#' + [0, 2, 4].map(i => Math.round(parseInt(fg.slice(1 + i, 3 + i), 16) * alpha + parseInt(bg.slice(1 + i, 3 + i), 16) * (1 - alpha)).toString(16).padStart(2, '0')).join('');
const cssVar = n => html.match(new RegExp('--' + n + ':\\s*(#[0-9a-fA-F]{6})'))[1];

test('search colours meet WCAG AA contrast (4.5:1) on the backgrounds they are drawn on', () => {
  const white = '#ffffff', active = blend(cssVar('primary'), 0.12, white);
  const pairs = [
    ['body text on white', cssVar('text'), white], ['muted text on white', cssVar('text-muted'), white],
    ['muted text on active row', cssVar('text-muted'), active], ['title text on active row', cssVar('text'), active],
    ['link-style rows on active row', cssVar('primary-text'), active], ['link-style rows on white', cssVar('primary-text'), white],
    ['selected chip', white, cssVar('primary')], ['correct flag on correct tint', cssVar('accent-text'), blend(cssVar('accent'), 0.10, white)],
  ];
  for (const [name, fg, bg] of pairs) assert.ok(ratio(fg, bg) >= 4.5, `${name}: ${ratio(fg, bg).toFixed(2)}:1`);
  assert.match(html, /\.gs-more \{ color: var\(--primary-text\)/, 'rows drawn on the active background use the theme-aware darker blue');
  assert.match(html, /\.gs-back \{[^}]*color: var\(--primary-text\)/);
});

test('search dialog makes the page behind it inert while open and restores only what it changed', () => {
  const ui = html.slice(html.indexOf('/* SEARCH-UI-BEGIN'), html.indexOf('/* SEARCH-UI-END */'));
  assert.match(ui, /function searchSetBackgroundInert/);
  assert.match(ui, /!el\.inert/, 'elements that were already inert are left alone');
  assert.match(ui, /searchSetBackgroundInert\(true\)/);
  assert.match(ui, /searchSetBackgroundInert\(false\);\s*\n\s*document\.body\.style\.overflow/, 'inert is lifted before focus returns to the opener');
});

test('search dialog keeps 44px touch targets and a 16px input (no mobile zoom)', () => {
  assert.match(html, /#gsearch-input \{[^}]*min-height: 44px[^}]*font-size: 16px/);
  assert.match(html, /\.gs-opt \{[^}]*min-height: 44px/);
  assert.match(html, /\.gs-chip \{[^}]*min-height: 44px/);
  assert.match(html, /\.gsearch-close \{[^}]*min-height: 44px; min-width: 44px/);
  assert.match(html, /\.gsearch-btn \{[^}]*min-height: 44px; min-width: 44px/);
});
