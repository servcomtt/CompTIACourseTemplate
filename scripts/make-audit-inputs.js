'use strict';
// Stage 4 input builder: stem, options, key, explanation (correct + wrong) per domain, non-interactive items only.
const fs = require('fs'), path = require('path'), vm = require('vm');
const spa = path.join(__dirname, '..', 'content', 'study-spa');
const vdir = path.join(__dirname, '..', 'content', 'private', 'verification');
const ctx = vm.createContext({ window: {}, document: {}, console });
for (const f of ['quiz_data.js', 'explanations.js', 'quiz_data_full.js']) vm.runInContext(fs.readFileSync(path.join(spa, f), 'utf8'), ctx);
vm.runInContext('this.__B = QUIZ_BANK; this.__E = EXPLANATIONS;', ctx);
const strip = (h) => String(h || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const DOM = ['Governance, Risk, and Compliance', 'Security Architecture', 'Security Engineering', 'Security Operations'];
DOM.forEach((d, i) => {
  const items = ctx.__B.filter((q) => q.topic === d && (!q.type || q.type === 'mcq')).map((q) => {
    const e = ctx.__E[q.num] || {};
    const x = { num: q.num, q: q.q, opts: q.opts, key: q.ans, correctExplanation: strip(e.correct), wrongExplanations: strip(e.wrong) };
    if (q.exhibit) x.exhibit = q.exhibit;
    return x;
  });
  fs.writeFileSync(path.join(vdir, `audit-input-${i + 1}.json`), JSON.stringify(items));
  console.log(i + 1, items.length);
});
