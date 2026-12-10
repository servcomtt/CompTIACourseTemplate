'use strict';
// Stage 2 input builder: per-domain files with stem, options and exhibit ONLY (no key, no explanation).
// Usage: node scripts/make-blind-inputs.js   -> content/private/verification/blind-input-<domain>.json
const fs = require('fs'), path = require('path'), vm = require('vm');
const spa = path.join(__dirname, '..', 'content', 'study-spa');
const ctx = vm.createContext({ window: {}, document: {}, console });
for (const f of ['quiz_data.js', 'explanations.js', 'quiz_data_full.js']) {
  const p = path.join(spa, f);
  if (fs.existsSync(p)) vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: f });
}
vm.runInContext('this.__B = QUIZ_BANK;', ctx);
const B = ctx.__B;
const DOM = ['Governance, Risk, and Compliance', 'Security Architecture', 'Security Engineering', 'Security Operations'];
const out = path.join(__dirname, '..', 'content', 'private', 'verification');
DOM.forEach((d, i) => {
  const items = B.filter((q) => q.topic === d).map((q) => {
    const x = { num: q.num, q: q.q, opts: q.opts };
    if (q.exhibit) x.exhibit = q.exhibit;
    if (q.type && q.type !== 'mcq') { x.type = q.type; if (q.tabs) x.tabs = JSON.parse(JSON.stringify(q.tabs, (k, v) => (['answer', 'answers', 'ans'].includes(k) ? undefined : v))); }
    if (q.ans && q.ans.length > 1) x.selectCount = q.ans.length; // number of answers to pick is part of the stem, not the key
    return x;
  });
  fs.writeFileSync(path.join(out, `blind-input-${i + 1}.json`), JSON.stringify(items));
  console.log(i + 1, d, items.length, 'interactive:', items.filter((x) => x.type).length);
});
