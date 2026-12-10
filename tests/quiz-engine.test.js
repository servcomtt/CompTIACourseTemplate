'use strict';
// Practice-quiz engine (content/study-spa/index.html): exam constants (from course.config.js + meta.js), domain-weighted sampling,
// and the data-level behaviour of each interactive question type. DOM rendering is covered by headless runs;
// here the pure logic is sliced out of the page script and evaluated in a vm sandbox.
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

const course = require(path.join(__dirname, '..', 'course.config.js'));
const meta = require(path.join(__dirname, '..', 'content', 'src', 'meta.js'));
const TOPICS = meta.domains.map((d) => d.name);
const ctx = vm.createContext({ PQ_TOPICS: TOPICS, window: { PQ_TYPES: {} }, document: {} });
vm.runInContext(
  [
    slice('const PQ_EXAM_SECONDS', 'const PQ_STATS_KEY'),
    slice('function pqFmtClock', 'function pqDomainCountRequests'),
    slice('const PQ_TASKS = {', 'const pqIx ='),
    'this.__t = { PQ_EXAM_SECONDS, PQ_EXAM_MAX_Q, PQ_DOMAIN_WEIGHTS, PQ_DOMAIN_CHAPTERS, pqFmtClock, pqWeightedSample, pqFilterBySource, PQ_TASKS, pqInteractiveTabs };',
  ].join('\n'),
  ctx,
);
const T = ctx.__t;

const bank = (() => {
  const c = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(spa, 'quiz_data.js'), 'utf8') + '\nthis.B = QUIZ_BANK;', c);
  return c.B;
})();

test('exam timer and question cap come from course.config.js', () => {
  assert.equal(T.PQ_EXAM_SECONDS, course.exam.minutes * 60);
  assert.equal(T.PQ_EXAM_MAX_Q, course.exam.maxQuestions);
  assert.equal(T.pqFmtClock(T.PQ_EXAM_SECONDS), `${course.exam.minutes}:00`);
  assert.equal(T.pqFmtClock(65), '1:05');
  assert.ok(!/examTimeLeft\s*=\s*5400/.test(html), 'inherited Data+ 5,400 s timer must be gone');
});

test('domain weights match the exam objectives (meta.js) and map to chapters', () => {
  assert.deepEqual({ ...T.PQ_DOMAIN_WEIGHTS }, Object.fromEntries(meta.domains.map((d) => [d.name, d.pct])));
  assert.equal(Object.values(T.PQ_DOMAIN_WEIGHTS).reduce((a, b) => a + b, 0), 100);
  const chapters = Object.values(T.PQ_DOMAIN_CHAPTERS).flat().sort();
  assert.deepEqual(chapters, meta.chapters.map((c) => c.id).sort());
});

test('weighted sampling follows domain weights with distinct questions', () => {
  const pool = [];
  TOPICS.forEach((t, d) => { for (let i = 0; i < 200; i++) pool.push({ num: d * 1000 + i, topic: t }); });
  for (let run = 0; run < 20; run++) {
    const deck = T.pqWeightedSample(pool, 90);
    assert.equal(deck.length, 90);
    assert.equal(new Set(deck.map((q) => q.num)).size, 90);
    const n = {};
    deck.forEach((q) => { n[q.topic] = (n[q.topic] || 0) + 1; });
    TOPICS.forEach((t) => assert.ok(Math.abs(n[t] - (90 * T.PQ_DOMAIN_WEIGHTS[t]) / 100) <= 1, `${t}: ${n[t]}`));
  }
});

test('weighted sampling redistributes when a domain is short and caps at pool size', () => {
  const pool = [];
  TOPICS.forEach((t, d) => { const n = d === 0 ? 3 : 100; for (let i = 0; i < n; i++) pool.push({ num: d * 1000 + i, topic: t }); });
  const deck = T.pqWeightedSample(pool, 90);
  assert.equal(deck.length, 90);
  assert.equal(deck.filter((q) => q.topic === TOPICS[0]).length, 3);
  assert.equal(T.pqWeightedSample(pool.slice(0, 10), 90).length, 10);
});

test('shipped bank: every question belongs to one of the weighted domains', () => {
  assert.ok(bank.length >= course.contentMinimums.practiceBank, 'public practice bank below contentMinimums.practiceBank');
  bank.forEach((q) => assert.ok(T.PQ_DOMAIN_WEIGHTS[q.topic], `q${q.num} topic ${q.topic}`));
  // multi-select items must be answerable: at least as many options as required answers, and 2..8 options
  bank.filter((q) => q.ans.length > 1).forEach((q) => {
    assert.ok(q.opts.length >= q.ans.length + 1 && q.opts.length <= 8, `q${q.num} option count`);
  });
});

test('dropdown: valid shape, one point per row', () => {
  const t = { rows: [{ label: 'a', options: ['x', 'y'], answer: 'y' }, { label: 'b', options: ['x', 'y'], answer: 'x' }] };
  const k = T.PQ_TASKS.dropdown;
  assert.ok(k.valid(t));
  assert.equal(k.max(t), 2);
  assert.equal(k.earn(t, ['y', 'x']), 2);
  assert.equal(k.earn(t, ['y', 'y']), 1);
  assert.ok(!k.valid({ rows: [{ label: 'a', options: ['x'], answer: 'x' }] }), 'needs 2+ options');
  assert.ok(!k.valid({}));
});

test('match: one point per correctly matched target', () => {
  const t = { items: ['I1', 'I2', 'I3'], targets: [{ label: 'a', answer: 'I2' }, { label: 'b', answer: 'I1' }] };
  const k = T.PQ_TASKS.match;
  assert.ok(k.valid(t));
  assert.equal(k.max(t), 2);
  assert.equal(k.earn(t, ['I2', 'I1']), 2);
  assert.equal(k.earn(t, ['I2', 'I3']), 1);
  assert.ok(!k.valid({ items: ['a'], targets: [] }));
});

test('order: one point per step in the right position', () => {
  const t = { items: ['one', 'two', 'three'] };
  const k = T.PQ_TASKS.order;
  assert.ok(k.valid(t));
  assert.equal(k.max(t), 3);
  assert.equal(k.earn(t, ['one', 'two', 'three']), 3);
  assert.equal(k.earn(t, ['two', 'one', 'three']), 1);
  assert.equal(new Set(k.fresh(t).shuffled).size, 3);
});

test('hotspot: points for correct lines only, indexes must be in range', () => {
  const t = { lines: ['a', 'b', 'c', 'd'], answer: [1, 3] };
  const k = T.PQ_TASKS.hotspot;
  assert.ok(k.valid(t));
  assert.equal(k.max(t), 2);
  assert.equal(k.earn(t, [1, 3]), 2);
  assert.equal(k.earn(t, [0, 1]), 1);
  assert.ok(!k.valid({ lines: ['a'], answer: [5] }));
});

test('sim: tabs of tasks; exhibit-only tabs allowed; broken data degrades (null)', () => {
  const sim = {
    type: 'sim',
    tabs: [
      { title: 'log', exhibit: 'text', tasks: [] },
      { title: 'acl', tasks: [{ kind: 'dropdown', rows: [{ label: 'r', options: ['a', 'b'], answer: 'a' }] }] },
    ],
  };
  assert.equal(T.pqInteractiveTabs(sim).length, 2);
  assert.equal(T.pqInteractiveTabs({ type: 'sim', tabs: [{ title: 'only a log', tasks: [] }] }), null, 'needs at least one task');
  assert.equal(T.pqInteractiveTabs({ type: 'sim', tabs: [{ tasks: [{ kind: 'dropdown', rows: [] }] }] }), null);
  assert.equal(T.pqInteractiveTabs({ type: 'sim' }), null);
  assert.equal(T.pqInteractiveTabs({ type: 'unknown-type' }), null);
  const single = T.pqInteractiveTabs({ type: 'order', items: ['a', 'b'] });
  assert.equal(single.length, 1);
  assert.equal(single[0].tasks[0].kind, 'order');
});

test('question source filter: unseen, got wrong, and both', () => {
  const pool = [1, 2, 3, 4, 5].map((num) => ({ num, topic: TOPICS[0] }));
  const hist = { seen: { 1: 1, 2: 1, 3: 1 }, missed: { 2: 1, 4: 2 } };
  const nums = (src) => T.pqFilterBySource(pool, src, hist).map((q) => q.num);
  assert.deepEqual(nums('all'), [1, 2, 3, 4, 5]);
  assert.deepEqual(nums('unseen'), [5], 'q4 is in missed, so it counts as seen');
  assert.deepEqual(nums('missed'), [2, 4]);
  assert.deepEqual(nums('unseenOrMissed'), [2, 4, 5]);
  assert.deepEqual(T.pqFilterBySource(pool, 'unseen', {}).length, 5, 'no history: everything is unseen');
  assert.deepEqual(T.pqFilterBySource(pool, 'missed', undefined).length, 0);
});

test('practice quiz page wires the question-source choice', () => {
  for (const id of ['pq-src-all', 'pq-src-unseen', 'pq-src-missed', 'pq-src-unseenOrMissed']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /function pqGetPool\(\)\s*\{\s*return pqFilterBySource\(/);
  assert.match(html, /st\.seen\[a\.q\.num\] = 1;/, 'answered questions are recorded as seen');
});
