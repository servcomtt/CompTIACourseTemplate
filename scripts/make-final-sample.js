'use strict';
// Stage 9 sample: random ~10% of touched and ~10% of untouched questions from the FINAL bank (stem, options, key, explanation).
const fs = require('fs'), path = require('path'), vm = require('vm');
const spa = path.join(__dirname, '..', 'content', 'study-spa'), pv = path.join(__dirname, '..', 'content', 'private');
const ctx = vm.createContext({ window: {}, document: {}, console });
for (const f of ['quiz_data.js', 'explanations.js', 'quiz_data_full.js']) vm.runInContext(fs.readFileSync(path.join(spa, f), 'utf8'), ctx);
vm.runInContext('this.B=QUIZ_BANK;this.E=EXPLANATIONS;', ctx);
const touched = new Set([...Object.keys(JSON.parse(fs.readFileSync(path.join(pv, 'fixes', 'explanations.json'), 'utf8'))).map((k) => 1000 + (+k % 1000)),
  ...JSON.parse(fs.readFileSync(path.join(pv, 'fixes', 'changelog-originals.json'), 'utf8')).map((x) => +x.num)]);
let seed = 20261207; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const strip = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const mc = ctx.B.filter((q) => !q.type || q.type === 'mcq');
const T = mc.filter((q) => touched.has(q.num)), U = mc.filter((q) => !touched.has(q.num));
const pick = (a, n) => { const c = a.slice(); const o = []; while (o.length < n && c.length) o.push(c.splice(Math.floor(rnd() * c.length), 1)[0]); return o; };
const sample = [...pick(T, Math.ceil(T.length * 0.10)).map((q) => [q, true]), ...pick(U, Math.max(10, Math.ceil(U.length * 0.10))).map((q) => [q, false])]
  .map(([q, t]) => ({ num: q.num, touched: t, q: q.q, opts: q.opts, key: q.ans, exhibit: q.exhibit, correctExplanation: strip((ctx.E[q.num] || {}).correct), wrongExplanations: strip((ctx.E[q.num] || {}).wrong) }));
fs.writeFileSync(path.join(pv, 'verification', 'final-sample.json'), JSON.stringify(sample));
console.log('touched pool', T.length, 'untouched pool', U.length, 'sample', sample.length, 'touched in sample', sample.filter((s) => s.touched).length);
