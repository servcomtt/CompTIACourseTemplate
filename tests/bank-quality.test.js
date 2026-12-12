'use strict';
// Stage 8 gates for the question bank. The original bank (quiz_data.js) and the full bank
// (quiz_data_full.js, tracked and public by decision) are always checked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const spa = path.join(__dirname, '..', 'content', 'study-spa');
const priv = path.join(__dirname, '..', 'content', 'private');

function load(files) {
  const ctx = vm.createContext({ window: {}, document: {}, console });
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(spa, f), 'utf8'), ctx, { filename: f });
  vm.runInContext('this.__B = QUIZ_BANK; this.__E = EXPLANATIONS;', ctx);
  return { bank: ctx.__B, expl: ctx.__E };
}
const pub = load(['quiz_data.js', 'explanations.js']);
const all = load(['quiz_data.js', 'explanations.js', 'quiz_data_full.js']);

const BANNED = [/not the best answer for this scenario/i, /does not meet the requirement\.?$/i, /&amp;#|&amp;amp;/, /\((?:fix|change|replace) option/i];
const NUM_WORDS = { two: 2, three: 3, four: 4, five: 5 };
const plain = (h) => String(h || '').replace(/<[^>]+>/g, ' ');
const mcq = (b) => b.filter((q) => !q.type || q.type === 'mcq');
const originalNums = new Set(pub.bank.map((q) => q.num));

for (const [name, set] of [['public', pub], ['full (original + provided set)', all]]) {
  test(`${name} bank: keys are valid and unique per number`, () => {
    const nums = new Set();
    for (const q of set.bank) {
      assert.ok(!nums.has(q.num), `duplicate num ${q.num}`);
      nums.add(q.num);
      if (q.type && q.type !== 'mcq') continue;
      const letters = q.opts.map((o) => (Array.isArray(o) ? o[0] : String(o).trim()[0]));
      for (const k of q.ans) assert.ok(letters.includes(k) || /^[A-H]$/.test(k), `q${q.num}: key ${k} not an option`);
      assert.ok(q.ans.length >= 1 && q.ans.length < q.opts.length, `q${q.num}: key count`);
    }
  });

  test(`${name} bank: multi-select stems state the number of answers they require`, () => {
    const bad = [];
    for (const q of mcq(set.bank)) {
      if (q.ans.length < 2) continue;
      const m = q.q.match(/\b(?:select|choose|pick|which)\s+(?:the\s+)?(?:best\s+)?(two|three|four|five|2|3|4|5)\b/i);
      if (!m) { bad.push(`${q.num}: no count in stem`); continue; }
      const n = NUM_WORDS[m[1].toLowerCase()] || Number(m[1]);
      if (n !== q.ans.length) bad.push(`${q.num}: stem says ${n}, key has ${q.ans.length}`);
    }
    assert.deepEqual(bad, []);
  });

  // Original questions (quiz_data.js) must always be fully explained. The provided set (quiz_data_full.js) often
  // arrives without per-option notes: its gaps are reported as a warning unless course.config.js sets
  // bankQuality.strictProvidedExplanations: true (do that once a course's provided set is fully explained).
  const provided = name !== 'public';
  const strict = !provided || !!((require('../course.config.js').bankQuality || {}).strictProvidedExplanations);
  test(`${name} bank: every non-key option has its own explanation, none generic${strict ? '' : ' (warning only for the provided set)'}`, (t) => {
    const bad = [];
    for (const q of mcq(set.bank)) {
      if (provided && originalNums.has(q.num)) continue;   // originals are checked strictly in the public run
      const e = set.expl[q.num];
      if (!e) { bad.push(`${q.num}: no explanation`); continue; }
      const text = plain(e.correct) + ' ' + plain(e.wrong);
      for (const re of BANNED) if (re.test(text)) bad.push(`${q.num}: banned text ${re}`);
      const wrongLetters = q.opts.map((o) => (Array.isArray(o) ? o[0] : String(o).trim()[0])).filter((l) => !q.ans.includes(l));
      for (const l of wrongLetters) if (!new RegExp(l + '\\)').test(plain(e.wrong))) bad.push(`${q.num}: option ${l} unexplained`);
    }
    if (strict) { assert.deepEqual(bad, []); return; }
    if (bad.length) {
      const qs = new Set(bad.map((b) => b.split(':')[0])).size;
      const msg = `WARNING provided set: ${qs} questions lack explanations (${bad.length} gaps), e.g. ${bad.slice(0, 3).join('; ')}`;
      t.diagnostic(msg);
      console.warn('[bank-quality] ' + msg);
    }
  });

  test(`${name} bank: no answer position above 40% of single-answer items in any domain`, () => {
    const by = {};
    for (const q of mcq(set.bank)) {
      if (q.ans.length !== 1) continue;
      (by[q.topic] = by[q.topic] || {})[q.ans] = ((by[q.topic] || {})[q.ans] || 0) + 1;
    }
    for (const [d, c] of Object.entries(by)) {
      const n = Object.values(c).reduce((a, b) => a + b, 0);
      for (const [l, v] of Object.entries(c)) assert.ok(v / n <= 0.4, `${d}: ${l} is ${Math.round((100 * v) / n)}% of ${n}`);
    }
  });
}

test('held/retired questions are excluded from the full bank (when hold.json is available locally)', () => {
  const f = path.join(priv, 'hold.json');
  if (!fs.existsSync(f)) return;
  const hold = JSON.parse(fs.readFileSync(f, 'utf8'));
  const present = new Set(all.bank.map((q) => q.num));
  const leaked = Object.keys(hold).filter((k) => !k.startsWith('_') && present.has(1000 + (Number(k) % 1000)));
  assert.deepEqual(leaked, []);
});

test('no two questions in the shipped banks share an identical stem and options', () => {
  const seen = new Map(); const dups = [];
  for (const q of mcq(all.bank)) {
    const k = (q.q + '|' + JSON.stringify(q.opts)).toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(k)) dups.push(`${seen.get(k)}=${q.num}`); else seen.set(k, q.num);
  }
  assert.deepEqual(dups, []);
});

test('quiz_data_full.js contains nothing that points into private material', () => {
  const src = fs.readFileSync(path.join(spa, 'quiz_data_full.js'), 'utf8');
  for (const bad of ['content/private', 'qa.txt', 'adaptNote', 'unverified:', 'exhibits/pages']) {
    assert.ok(!src.includes(bad), `quiz_data_full.js contains "${bad}"`);
  }
  const f = path.join(priv, 'hold.json');
  if (fs.existsSync(f)) {
    const held = Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))).filter((k) => !k.startsWith('_')).map((k) => 1000 + (Number(k) % 1000));
    const present = new Set(all.bank.map((q) => q.num));
    assert.deepEqual(held.filter((n) => present.has(n)), []);
  }
});

// Per-course allowlists for intentional exceptions (course.config.js bankQuality). Course-specific regression
// tests for individual questions belong in tests/course/, which the template sync never touches.
const ALLOW = (require('../course.config.js').bankQuality) || {};

// ---- v2 deterministic scans (entities, OCR slips, duplicated text, multi-select stems, options) ----
const fullMcq = Array.from(mcq(all.bank));
const optStr = (o) => (Array.isArray(o) ? o[1] : String(o));
const expOf = (q) => all.expl[q.num] || { correct: '', wrong: '' };

test('no stray or double-encoded HTML entities (raw fields have none; explanations only use the importer escapes)', () => {
  const bad = [];
  for (const q of all.bank) {
    if (q.num < 1000) continue;
    const raw = [q.q, q.exhibit || '', ...(q.opts || []).map(optStr)].join('\n');
    if (/&(?:quot|amp|lt|gt|#\w+);/.test(raw)) bad.push(`${q.num}: entity in stem/option/exhibit`);
    const e = expOf(q); const txt = e.correct + ' ' + e.wrong;
    // allowed in explanations (rendered with innerHTML): &quot; &amp; &lt; &gt; &#x27; only; never double-encoded
    if (/&amp;(?:#?\w+);/.test(txt) || /&(?!quot;|amp;|lt;|gt;|#x27;)#?\w+;/.test(txt)) bad.push(`${q.num}: bad entity in explanation`);
  }
  assert.deepEqual(bad, []);
});

// Items whose explanation intentionally carries the standard "Best answer:" note (content/private/fixes/best-answer.json).
const BEST_ANSWER_OK = new Set(ALLOW.bestAnswer || []);
test('"Best answer:" appears only in the allowlisted arguable items', () => {
  const bad = Array.from(fullMcq.filter((q) => q.num >= 1000 && /Best answer:/.test(expOf(q).correct) && !BEST_ANSWER_OK.has(q.num)).map((q) => q.num));
  assert.deepEqual(bad, []);
});

// Legitimately repeated sentences: #1211 gives two distractors the same reason ([0-4] includes 10.4).
const DUP_SENTENCE_OK = new Set(ALLOW.duplicateSentence || []);
test('explanations do not repeat a sentence or open with a redundant "X) and Y) are correct."', () => {
  const bad = [];
  for (const q of fullMcq) {
    if (q.num < 1000 || DUP_SENTENCE_OK.has(q.num)) continue;
    const e = expOf(q);
    for (const [name, raw] of [['correct', e.correct.includes('<br>') ? e.correct.split('<br>').slice(1).join('<br>') : e.correct], ['wrong', e.wrong]]) {
      const text = plain(raw.replace(/<strong>.*?<\/strong>|<em>.*?<\/em>/g, ''));
      if (name === 'correct' && /^\s*[A-H]\) and [A-H]\) are correct/.test(text)) bad.push(`${q.num}: redundant lead`);
      const seen = new Set();
      for (const s of text.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 10)) {
        if (seen.has(s)) bad.push(`${q.num}: repeated sentence "${s.slice(0, 50)}"`); seen.add(s);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test('multi-select stems contain a question or instruction before the Select/Choose marker (cf. #1625)', () => {
  const bad = [];
  for (const q of fullMcq) {
    if (q.ans.length < 2 || q.num < 1000) continue;
    const m = /\(?\b(?:select|choose|pick)\s+(?:the\s+)?(?:best\s+)?(?:two|three|four|five|\d)\b/i.exec(q.q);
    const pre = (m ? q.q.slice(0, m.index) : q.q).trimEnd();
    if (!/[?:]/.test(pre) && !/\b(?:which|what|identify|determine|describe|list)\b/i.test(pre)) bad.push(`${q.num}: no question before the select marker`);
    else if (m && !/[?:]\s*\(?$/.test(pre) && !/\?\s/.test(pre.slice(-250) + ' ')) bad.push(`${q.num}: stem does not end its question before the select marker`);
  }
  assert.deepEqual(bad, []);
});

// Options that differ only by case or punctuation are intentional: #1075 (True vs true in invalid-JSON distractors), #1211 (regex variants).
const DUP_OPTION_OK = new Set(ALLOW.duplicateOption || []);
test('options are never empty or duplicated within a question', () => {
  const bad = [];
  for (const q of fullMcq) {
    if (q.num < 1000) continue;
    const seen = new Set();
    for (const o of q.opts) {
      const t = optStr(o).trim();
      if (!t) { bad.push(`${q.num}: empty option ${o[0]}`); continue; }
      const k = DUP_OPTION_OK.has(q.num) ? t : t.toLowerCase().replace(/\W+/g, ' ').trim();
      if (seen.has(k)) bad.push(`${q.num}: duplicate option ${o[0]}`); seen.add(k);
    }
  }
  assert.deepEqual(bad, []);
});

// OCR slips that were fixed and must not return. Hyphen-space splits ("non- authorized") are checked bank-wide;
// #1449's explanation has a legitimate suspended hyphen ("Error- and message-handling").
const HYPHEN_OK = new Set(ALLOW.hyphenSpace || []);
test('OCR patterns stay fixed (hyphen-space splits, llS, laC, "lo", property configured, 100 large, LMI)', () => {
  const bad = [];
  for (const q of all.bank) {
    if (q.num < 1000) continue;
    const e = expOf(q);
    const fields = { stem: q.q, ...Object.fromEntries((q.opts || []).map((o) => ['opt' + o[0], optStr(o)])), exp: plain(e.correct) + ' ' + plain(e.wrong) };
    for (const [f, t] of Object.entries(fields)) {
      if (!(HYPHEN_OK.has(q.num) && f === 'exp') && /\w- (?!(?:and|or|to)\b)\w/.test(t)) bad.push(`${q.num} ${f}: hyphen-space`);
      if (/\bllS\b|\blaC\b|\bSRequest\b|\bLMI\b|\bwtiilc\b| lo (?:the|a|prevent|be|use)\b|property configured|\b100 large\b|\ba HSM\b/.test(t)) bad.push(`${q.num} ${f}: OCR token`);
    }
  }
  assert.deepEqual(bad, []);
});
