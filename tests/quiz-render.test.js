'use strict';
// Practice-quiz rendering guards (from the SecurityX format review, 2026-12-10) and two engine robustness fixes:
// option text is rendered as text, results escape question text, multi-select explanation letters are read in
// every stored form, the acronym deck survives an empty list, and the dashboard shows the real chapter count.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const spa = path.join(__dirname, '..', 'content', 'study-spa');
const html = fs.readFileSync(path.join(spa, 'index.html'), 'utf8');
function slice(from, to) {
  const a = html.indexOf(from);
  assert.ok(a >= 0, `marker not found: ${from}`);
  const b = html.indexOf(to, a);
  assert.ok(b > a, `end marker not found: ${to}`);
  return html.slice(a, b);
}

test('option text is rendered as text, not HTML', () => {
  const render = slice('function pqRenderQuestion()', 'function pqAnswerAt(');
  assert.ok(!/btn\.innerHTML\s*=/.test(render), 'option buttons must not use innerHTML');
  assert.ok(/textEl\.textContent\s*=\s*text/.test(render));
});

test('results lists escape question text', () => {
  const results = slice('function pqShowResults()', 'function pqToggleReview');
  assert.ok(!/\$\{q\.q\.substring/.test(results), 'q.q must go through pqEscapeHtml in the results lists');
});

test('multi-select explanation letters are read in every stored form', () => {
  const c = vm.createContext({});
  vm.runInContext(slice('function pqExtractExplanationLetters', 'function pqStripExampleSection') + '\nthis.f = pqExtractExplanationLetters;', c);
  const f = c.f;
  assert.deepEqual([...f('<strong>A)</strong> x <strong>C)</strong> y')], ['A', 'C']);
  assert.deepEqual([...f('<strong>A and F)</strong> because')], ['A', 'F']);
  assert.deepEqual([...f('<strong>A, C and E)</strong>')], ['A', 'C', 'E']);
  assert.deepEqual([...f('<strong>G)</strong> <strong>H)</strong>')], ['G', 'H']);
});

test('practice quiz page has a readable title', () => {
  assert.ok(/practiceQuiz:\s*'Practice Quiz'/.test(html));
});

test('acronym deck works with an empty acronym list', () => {
  const el = () => ({ textContent: '', classList: { remove() {}, toggle() {} } });
  const els = {};
  const c = vm.createContext({
    acronymsList: [], acroOrder: [], acroIndex: 0,
    document: { getElementById: (id) => (els[id] = els[id] || el()) },
  });
  vm.runInContext(slice('function updateAcroCard()', 'function flipAcro') + slice('function nextAcro', '\n') + slice('function prevAcro', '\n') + '\nthis.t = { updateAcroCard, nextAcro, prevAcro };', c);
  c.t.updateAcroCard(); c.t.nextAcro(); c.t.prevAcro();
  assert.equal(els['acro-counter'].textContent, '0 / 0');
});

test('dashboard chapter count comes from the course, not a fixed number', () => {
  assert.match(html, /<div class="stat-val"><span data-course="chapterCount">\d+<\/span><\/div><div class="stat-label">Total Chapters/);
});
