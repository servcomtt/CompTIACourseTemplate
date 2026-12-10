'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const spa = path.join(root, 'content', 'study-spa');
const meta = require(path.join(root, 'content', 'src', 'meta.js'));
const course = require(path.join(root, 'course.config.js'));
const MIN = course.contentMinimums;

function loadBank() {
  const sandbox = { module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(spa, 'quiz_data.js'), 'utf8') + '\nthis.QUIZ_BANK = QUIZ_BANK;', sandbox);
  vm.runInContext(fs.readFileSync(path.join(spa, 'explanations.js'), 'utf8') + '\nthis.EXPL = EXPLANATIONS;', sandbox);
  return { bank: sandbox.QUIZ_BANK, expl: sandbox.EXPL };
}

test('course outline matches course.config.js (chapters, domains, objectives)', () => {
  assert.equal(meta.chapters.length, course.outline.chapters);
  assert.equal(meta.domains.length, course.outline.domains);
  assert.equal(meta.domains.reduce((n, d) => n + d.objectives.length, 0), course.outline.objectives);
  assert.equal(meta.domains.reduce((n, d) => n + d.pct, 0), 100);
  const mapped = meta.chapters.flatMap((c) => c.objectives.map((o) => o.num)).sort();
  assert.deepEqual(mapped, Object.keys(meta.objectives).sort());
});

test('every chapter has all six study sections of content', () => {
  for (const c of meta.chapters) {
    const d = require(path.join(root, 'content', 'src', c.id + '.js'));
    assert.ok(d.topics.length >= MIN.topics, `${c.id} topics`);
    assert.ok(d.scenarios.length >= MIN.scenarios, `${c.id} scenarios`);
    assert.ok(d.labs.length >= MIN.labs, `${c.id} labs`);
    assert.ok(d.flashcards.length >= MIN.flashcards, `${c.id} flashcards`);
    assert.ok(d.quiz.length >= MIN.quiz, `${c.id} quiz`);
    for (const q of d.quiz) {
      assert.ok(q.ans >= 0 && q.ans < q.opts.length, `${c.id} quiz answer index`);
      assert.ok(q.topicIdx >= 0 && q.topicIdx < d.topics.length, `${c.id} quiz topicIdx`);
      assert.ok(q.exp && q.exp.length > 10, `${c.id} quiz explanation`);
    }
    for (const l of d.labs) {
      if (l.type === 'click-match') for (const it of l.items) assert.ok(l.categories.includes(it.category), `${l.id} category`);
      if (l.type === 'click-order') assert.deepEqual([...l.items].sort(), [...l.answer].sort(), `${l.id} order set`);
      if (l.type === 'fill-blank') for (const q of l.questions) assert.ok(q.prompt.includes('_____') && q.answer, `${l.id} blank`);
    }
  }
});

test('practice bank: unique numbers, valid answer keys, explanation for each', () => {
  const { bank, expl } = loadBank();
  assert.ok(bank.length >= MIN.practiceBank);
  const seen = new Set();
  for (const q of bank) {
    assert.ok(!seen.has(q.num), 'duplicate num ' + q.num);
    seen.add(q.num);
    const letters = q.opts.map((o) => o[0]);
    for (const L of q.ans.split('')) assert.ok(letters.includes(L), `Q${q.num} answer ${L} not in options`);
    assert.ok(meta.domains.some((d) => d.name === q.topic), `Q${q.num} unknown domain ${q.topic}`);
    assert.ok(expl[String(q.num)], `Q${q.num} missing explanation`);
  }
});

// Names and exam codes of the other Study Buddy courses; the course's own (course.config.js) are skipped.
const OWN = [course.examCode, course.name, course.shortName, course.slug].map((x) => String(x).toLowerCase());
const OTHER_COURSES = ['DA0-00', 'SY0-7', 'CAS-00', 'CV0-00', 'SK0-00', 'CY0-00', 'DataPlus', 'Data+ ', 'SecurityX', 'Security+ ', 'Server+ ', 'Cloud+ ', 'SecAI+', 'dsb_settings']
  .filter((m) => !OWN.some((o) => o.includes(m.trim().toLowerCase())));
test('no leftover branding from other courses in shipped frontend files', () => {
  const files = ['index.html', 'labs.js', 'db-client.js', 'quiz_data.js', 'explanations.js'].map((f) => path.join(spa, f));
  files.push(path.join(root, 'db', 'seeds.sql'), path.join(root, 'index.html'));
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    for (const m of OTHER_COURSES) assert.ok(!t.toLowerCase().includes(m.toLowerCase()), `stale "${m}" in ${path.basename(f)}`);
  }
});

test('chapter counts agree between content, seeds and dashboard', () => {
  const html = fs.readFileSync(path.join(spa, 'index.html'), 'utf8');
  const seeds = fs.readFileSync(path.join(root, 'db', 'seeds.sql'), 'utf8');
  for (const c of meta.chapters) {
    const d = require(path.join(root, 'content', 'src', c.id + '.js'));
    assert.ok(html.includes(`Topic 1 of ${d.topics.length}`), `${c.id} topic count in html`);
    assert.ok(seeds.includes(`'${c.id}', ${JSON.stringify(c.title).replace(/"/g, "'")}`) || seeds.includes(`${d.topics.length}, ${d.flashcards.length}, ${d.quiz.length}`), `${c.id} seeds counts`);
  }
});
