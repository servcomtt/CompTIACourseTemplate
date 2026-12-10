'use strict';
// Stage 1 baseline checks for the question bank (see CLAUDE.md, "Answer and explanation verification plan").
// Usage: node scripts/verify-bank.js   -> writes content/private/verification/baseline.json, prints a summary.
const fs = require('fs'), path = require('path'), vm = require('vm');
const root = path.join(__dirname, '..');
const spa = path.join(root, 'content', 'study-spa');
const L = 'ABCDEFGHIJ';
const NUMW = { two: 2, three: 3, four: 4, five: 5, '2': 2, '3': 3, '4': 4, '5': 5 };
const POS_LIMIT = 0.4;

// Load order matters: explanations.js declares EXPLANATIONS, the full-bank file appends to both.
const ctx = vm.createContext({ window: {}, document: {}, console });
for (const f of ['quiz_data.js', 'explanations.js', 'quiz_data_full.js']) {
  const p = path.join(spa, f);
  if (fs.existsSync(p)) vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: f });
}
vm.runInContext('this.__B = QUIZ_BANK; this.__E = EXPLANATIONS;', ctx);
const BANK = ctx.__B, EXPL = ctx.__E;

const strip = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const norm = s => strip(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const words = s => new Set(norm(s).split(' ').filter(w => w.length > 2));
const jacc = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; const u = a.size + b.size - i; return u ? i / u : 0; };
const sentences = t => strip(t).split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
const keyLetters = a => (Array.isArray(a) ? a.join('') : String(a == null ? '' : a)).replace(/[^A-J]/g, '').split('');
const stemCount = q => { const m = /\b(?:select|choose|pick)\s+(two|three|four|five|[2-5])\b/i.exec(q); return m ? NUMW[m[1].toLowerCase()] : null; };

// Parse explanations: letters covered and per-option text.
function parseExpl(e) {
  const out = { correctLetters: [], wrong: {} };
  if (!e) return out;
  const c = String(e.correct || '');
  for (const m of c.matchAll(/<strong>([A-J])\)<\/strong>/g)) out.correctLetters.push(m[1]);
  for (const part of String(e.wrong || '').split(/<br\s*\/?>/i)) {
    const m = /^\s*<strong>([A-J])\)<\/strong>\s*([\s\S]*)$/.exec(part);
    if (m) { const body = strip(m[2].replace(/^<em>[\s\S]*?<\/em>/, '')).replace(/^[—\-–:]\s*/, ''); out.wrong[m[1]] = body; }
  }
  return out;
}

// Generic text = repeated explanation text. Count full texts and sentences across all wrong-option explanations.
const parsed = {};
const textFreq = new Map(), sentFreq = new Map();
for (const q of BANK) {
  const p = parsed[q.num] = parseExpl(EXPL[q.num]);
  for (const t of Object.values(p.wrong)) {
    const k = norm(t); if (k) textFreq.set(k, (textFreq.get(k) || 0) + 1);
    for (const s of new Set(sentences(t).map(norm))) sentFreq.set(s, (sentFreq.get(s) || 0) + 1);
  }
}
const GENERIC_MIN = 5;
const genericPhrases = [...textFreq].filter(([, n]) => n >= GENERIC_MIN).sort((a, b) => b[1] - a[1]);
const genericSet = new Set(genericPhrases.map(x => x[0]));
const genericSentSet = new Set([...sentFreq].filter(([s, n]) => n >= GENERIC_MIN && s.length > 10).map(x => x[0]));
const GENERIC_RE = /not the best answer|not the best choice|is incorrect|does not (?:fit|apply|address) (?:this|the) scenario|incorrect for this scenario/i;
const isGeneric = t => { const k = norm(t); if (!k) return true; if (genericSet.has(k) || GENERIC_RE.test(t)) return true; const ss = sentences(t).map(norm); return ss.length > 0 && ss.every(s => genericSentSet.has(s)); };


const rows = [];
for (const q of BANK) {
  const type = q.type || 'mcq';
  const interactive = type !== 'mcq';
  const optLetters = (q.opts || []).map(o => o[0]);
  const keys = keyLetters(q.ans);
  const p = parsed[q.num];
  const r = { num: q.num, domain: q.topic, type, interactive, optionCount: optLetters.length, key: keys.join(''), keyCount: keys.length, hasExhibit: !!q.exhibit, issues: [] };
  r.keyLettersValid = keys.length > 0 && keys.every(k => optLetters.includes(k));
  if (!r.keyLettersValid) r.issues.push('key-letter-missing');
  const sc = stemCount(q.q);
  r.stemSelectN = sc; r.multi = keys.length > 1;
  r.multiMatch = r.multi ? (sc === keys.length) : (sc ? sc === 1 : null);
  if (r.multi && sc !== keys.length) r.issues.push('multi-count-mismatch(stem=' + sc + ',key=' + keys.length + ')');
  if (!r.multi && sc) r.issues.push('stem-says-select-' + sc + '-but-single-key');
  if (!interactive) {
    const explained = [], missing = [], generic = [];
    for (const l of optLetters) {
      if (keys.includes(l)) { (p.correctLetters.includes(l) ? explained : missing).push(l); continue; }
      const t = p.wrong[l];
      if (t === undefined) missing.push(l); else { explained.push(l); if (isGeneric(t)) generic.push(l); }
    }
    r.optionsWithoutExplanation = missing; r.genericOptions = generic;
    r.genericOnly = (generic.length + missing.length) > 0 && (generic.length + missing.length) >= optLetters.length - keys.length;
    if (missing.length) r.issues.push('unexplained:' + missing.join(''));
    if (generic.length) r.issues.push('generic:' + generic.join(''));
  }
  rows.push(r);
}

// Duplicates
const nstems = rows.map((r, i) => norm(BANK[i].q));
const wsets = BANK.map(q => words(q.q));
const dups = [];
const byNorm = new Map();
nstems.forEach((s, i) => { if (!byNorm.has(s)) byNorm.set(s, []); byNorm.get(s).push(i); });
for (const ix of byNorm.values()) if (ix.length > 1) for (let a = 0; a < ix.length; a++) for (let b = a + 1; b < ix.length; b++) dups.push({ a: BANK[ix[a]].num, b: BANK[ix[b]].num, kind: 'exact', jaccard: 1 });
const seen = new Set(dups.map(d => d.a + '|' + d.b));
for (let i = 0; i < BANK.length; i++) for (let j = i + 1; j < BANK.length; j++) {
  if (wsets[i].size < 6 || wsets[j].size < 6) continue;
  const j2 = jacc(wsets[i], wsets[j]);
  if (j2 > 0.85 && !seen.has(BANK[i].num + '|' + BANK[j].num)) dups.push({ a: BANK[i].num, b: BANK[j].num, kind: 'near', jaccard: +j2.toFixed(3) });
}
for (const d of dups) for (const n of [d.a, d.b]) { const r = rows.find(x => x.num === n); r.issues.push('dup-stem:' + (n === d.a ? d.b : d.a)); }

// Position distribution (single-answer, plain-choice items only)
function posStats(items) { // items: [{domain, letter}]
  const by = {};
  for (const it of items) { const d = by[it.domain] = by[it.domain] || { n: 0, pos: {} }; d.n++; d.pos[it.letter] = (d.pos[it.letter] || 0) + 1; }
  const out = {};
  for (const [d, v] of Object.entries(by)) {
    const flags = Object.entries(v.pos).filter(([, c]) => c / v.n > POS_LIMIT).map(([l, c]) => l + ' ' + Math.round(100 * c / v.n) + '%');
    out[d] = { single: v.n, pos: v.pos, pct: Object.fromEntries(Object.entries(v.pos).map(([l, c]) => [l, Math.round(100 * c / v.n)])), flags };
  }
  return out;
}
const single = rows.filter(r => !r.interactive && !r.multi && r.keyLettersValid).map(r => ({ domain: r.domain, letter: r.key }));
const bankPos = posStats(single);
bankPos.ALL = posStats(single.map(x => ({ domain: 'ALL', letter: x.letter }))).ALL;

// Domain summary
const domains = {};
for (const r of rows) {
  const d = domains[r.domain] = domains[r.domain] || { total: 0, interactive: 0, multi: 0, genericOnly: 0, withGenericOption: 0, withUnexplained: 0, multiMismatch: 0, keyInvalid: 0, exhibit: 0 };
  d.total++; if (r.interactive) d.interactive++; if (r.multi) d.multi++; if (r.genericOnly) d.genericOnly++;
  if (r.genericOptions && r.genericOptions.length) d.withGenericOption++;
  if (r.optionsWithoutExplanation && r.optionsWithoutExplanation.length) d.withUnexplained++;
  if (r.issues.some(i => i.startsWith('multi-count') || i.startsWith('stem-says'))) d.multiMismatch++;
  if (!r.keyLettersValid) d.keyInvalid++; if (r.hasExhibit) d.exhibit++;
}

// Chapters
const chapters = {};
const chItems = [];
for (let n = 1; n <= 8; n++) {
  const p = path.join(root, 'content', 'src', 'ch' + n + '.js');
  if (!fs.existsSync(p)) continue;
  const m = require(p);
  const per = { practice: [], quiz: [] };
  const wtexts = new Map();
  (m.practice || []).forEach((q, i) => Object.values(q.w || {}).forEach(t => { const k = norm(t); wtexts.set(k, (wtexts.get(k) || 0) + 1); }));
  for (const kind of ['practice', 'quiz']) {
    (m[kind] || []).forEach((q, i) => {
      const opts = q.o || q.opts || [];
      const letter = typeof q.a === 'number' ? L[q.a] : (typeof q.ans === 'number' ? L[q.ans] : String(q.a || q.ans));
      const keys = keyLetters(letter);
      const rec = { chapter: n, kind, index: i, optionCount: opts.length, key: keys.join(''), keyValid: keys.length > 0 && keys.every(k => L.indexOf(k) < opts.length), issues: [] };
      const sc = stemCount(q.q); if ((keys.length > 1 && sc !== keys.length) || (keys.length === 1 && sc)) rec.issues.push('multi-count-mismatch');
      if (!rec.keyValid) rec.issues.push('key-invalid');
      if (kind === 'practice') {
        const w = q.w || {};
        const missing = L.slice(0, opts.length).split('').filter(l => !keys.includes(l) && !w[l]);
        rec.optionsWithoutExplanation = missing; if (missing.length) rec.issues.push('unexplained:' + missing.join(''));
        rec.genericOptions = Object.keys(w).filter(l => GENERIC_RE.test(w[l]) || wtexts.get(norm(w[l])) >= 3);
        if (rec.genericOptions.length) rec.issues.push('generic:' + rec.genericOptions.join(''));
      } else { rec.hasExp = !!q.exp; }
      per[kind].push(rec); chItems.push(rec);
    });
  }
  chapters['ch' + n] = { practice: per.practice.length, quiz: per.quiz.length };
}
const chPos = {};
for (const kind of ['practice', 'quiz']) {
  const items = chItems.filter(r => r.kind === kind && r.key.length === 1 && r.keyValid).map(r => ({ domain: 'ch' + r.chapter, letter: r.key }));
  chPos[kind] = posStats(items);
  chPos[kind].ALL = posStats(items.map(x => ({ domain: 'ALL', letter: x.letter }))).ALL;
}

const out = {
  generatedAt: new Date().toISOString(),
  totals: { questions: rows.length, byType: rows.reduce((a, r) => (a[r.type] = (a[r.type] || 0) + 1, a), {}), withIssues: rows.filter(r => r.issues.length).length },
  genericPhrases: genericPhrases.slice(0, 40).map(([t, n]) => ({ text: t, count: n })),
  domains, bankPositions: bankPos, duplicates: dups, chapters, chapterPositions: chPos,
  chapterIssues: chItems.filter(r => r.issues.length),
  questions: rows,
};
const dir = path.join(root, 'content', 'private', 'verification');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(out, null, 1));

// Summary
const pad = (s, n) => String(s).padEnd(n);
console.log('Bank: ' + rows.length + ' questions ' + JSON.stringify(out.totals.byType) + '; with any issue: ' + out.totals.withIssues);
console.log(pad('Domain', 36) + pad('total', 6) + pad('multi', 6) + pad('inter', 6) + pad('genOnly', 8) + pad('genAny', 7) + pad('unexpl', 7) + pad('multiBad', 9) + 'badKey');
for (const [d, v] of Object.entries(domains)) console.log(pad(d, 36) + pad(v.total, 6) + pad(v.multi, 6) + pad(v.interactive, 6) + pad(v.genericOnly, 8) + pad(v.withGenericOption, 7) + pad(v.withUnexplained, 7) + pad(v.multiMismatch, 9) + v.keyInvalid);
console.log('Single-answer key position % (flag > 40%):');
for (const [d, v] of Object.entries(bankPos)) console.log('  ' + pad(d, 36) + 'n=' + pad(v.single, 5) + Object.entries(v.pct).sort().map(([l, p]) => l + ':' + p).join(' ') + (v.flags.length ? '  FLAG ' + v.flags.join(',') : ''));
console.log('Duplicates: exact ' + dups.filter(d => d.kind === 'exact').length + ', near(>0.85) ' + dups.filter(d => d.kind === 'near').length);
console.log('Top generic texts: ' + genericPhrases.slice(0, 3).map(([t, n]) => n + 'x "' + t.slice(0, 60) + '"').join(' | '));
console.log('Chapters: ' + JSON.stringify(chapters));
for (const kind of ['practice', 'quiz']) { console.log('  ' + kind + ' positions:'); for (const [d, v] of Object.entries(chPos[kind])) console.log('    ' + pad(d, 8) + 'n=' + pad(v.single, 4) + Object.entries(v.pct).sort().map(([l, p]) => l + ':' + p).join(' ') + (v.flags.length ? '  FLAG ' + v.flags.join(',') : '')); }
console.log('Chapter items with issues: ' + out.chapterIssues.length + ' (' + out.chapterIssues.filter(r => r.issues.some(i => i.startsWith('unexplained'))).length + ' unexplained, ' + out.chapterIssues.filter(r => r.issues.some(i => i.startsWith('generic'))).length + ' generic, ' + out.chapterIssues.filter(r => r.issues.some(i => i.startsWith('key') || i.startsWith('multi'))).length + ' key/multi)');
console.log('Wrote content/private/verification/baseline.json');
