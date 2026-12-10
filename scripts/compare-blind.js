'use strict';
// Stage 3: diff blind-output-N.json against bank keys. Usage: node scripts/compare-blind.js 1
const fs = require('fs'), path = require('path'), vm = require('vm');
const n = process.argv[2] || '1';
const spa = path.join(__dirname, '..', 'content', 'study-spa');
const vdir = path.join(__dirname, '..', 'content', 'private', 'verification');
const ctx = vm.createContext({ window: {}, document: {}, console });
for (const f of ['quiz_data.js', 'explanations.js', 'quiz_data_full.js']) vm.runInContext(fs.readFileSync(path.join(spa, f), 'utf8'), ctx);
vm.runInContext('this.__B = QUIZ_BANK;', ctx);
const bank = new Map(ctx.__B.map((q) => [q.num, q]));
const out = JSON.parse(fs.readFileSync(path.join(vdir, `blind-output-${n}.json`), 'utf8'));
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z]/g, '').split('').sort().join('');
const B = { agreeHigh: [], agreeLow: [], disagree: [], ambiguous: [], incomplete: [], interactive: [] };
for (const o of out) {
  const q = bank.get(o.num); if (!q) continue;
  const row = { num: o.num, key: q.ans, blind: o.answer, conf: o.confidence, flag: o.flag, reason: o.reason, flagNote: o.flagNote };
  if (q.type && q.type !== 'mcq') { B.interactive.push(row); continue; }
  if (o.flag === 'needs-exhibit' || o.flag === 'incomplete') { B.incomplete.push(row); continue; }
  const same = norm(o.answer) === norm(q.ans);
  if (!same) B.disagree.push(row);
  else if (o.flag || o.confidence < 4) B.agreeLow.push(row);
  else B.agreeHigh.push(row);
  if (o.flag === 'ambiguous' || o.flag === 'multiple-defensible' || o.flag === 'outdated') (same ? B.ambiguous : B.ambiguous).push(row);
}
fs.writeFileSync(path.join(vdir, `compare-${n}.json`), JSON.stringify(B, null, 1));
for (const k in B) console.log(k.padEnd(12), B[k].length);
console.log('\nDISAGREE:'); B.disagree.forEach((r) => console.log(r.num, 'key', r.key, 'blind', r.blind, 'conf', r.conf, r.flag || '', '|', r.reason));
