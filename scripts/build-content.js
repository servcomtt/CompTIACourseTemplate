#!/usr/bin/env node
'use strict';
/**
 * build-content.js — Study Buddy content generator (course template engine).
 *
 * Reads course.config.js and the authored content in content/src/ and (re)generates:
 *   content/study-spa/index.html   (regions between @@BEGIN/@@END markers, plus data-course text spans)
 *   index.html (root redirect page title)
 *   content/study-spa/quiz_data.js, explanations.js, labs.js (LABS data), question_images.js
 *   content/question-bank/questions.json
 *   db/seeds.sql (course/modules/labs block between -- @@BEGIN content / -- @@END content)
 *
 * Re-runnable and idempotent:  node scripts/build-content.js
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'content', 'src');
const spa = path.join(root, 'content', 'study-spa');

const meta = require(path.join(src, 'meta.js'));
const course = require(path.join(root, 'course.config.js'));
const chapters = meta.chapters.map((c) => {
  const f = path.join(src, c.id + '.js');
  const data = fs.existsSync(f) ? require(f) : {};
  return Object.assign({ topics: [], scenarios: [], labs: [], flashcards: [], quiz: [], practice: [] }, c, data);
});
// ---------- answer-position rebalance ----------
// Authored sets sometimes put the correct answer in the same slot almost every time, which lets a learner pass by always
// picking that letter. If one slot holds more than 40% of a set's single-answer items, move each correct option to a
// deterministic, spread-out slot (others keep their relative order) and re-key `ans` / `a` and the per-option `w` notes.
// Multi-select items are left alone. Explanations must not refer to option letters.
function rebalanceSet(items, getPos, setPos) {
  const single = items.filter((it) => getPos(it) != null);
  if (single.length < 4) return;
  const cnt = {};
  single.forEach((it) => { const k = getPos(it); cnt[k] = (cnt[k] || 0) + 1; });
  if (Math.max(...Object.values(cnt)) / single.length <= 0.4) return;
  const order = [2, 0, 3, 1];
  single.forEach((it, i) => setPos(it, order[i % 4]));
}
chapters.forEach((c) => {
  rebalanceSet(
    c.quiz || [],
    (q) => (Number.isInteger(q.ans) ? q.ans : null),
    (q, target) => {
      const t = Math.min(target, q.opts.length - 1);
      const correct = q.opts[q.ans];
      const rest = q.opts.filter((_, k) => k !== q.ans);
      rest.splice(t, 0, correct);
      q.opts = rest; q.ans = t;
    },
  );
  rebalanceSet(
    c.practice || [],
    (p) => (p.a && p.a.length === 1 ? 'ABCDEF'.indexOf(p.a) : null),
    (p, target) => {
      const L = 'ABCDEF';
      const t = Math.min(target, p.o.length - 1);
      const from = L.indexOf(p.a);
      const idx = p.o.map((_, k) => k).filter((k) => k !== from);
      idx.splice(t, 0, from); // idx[newPos] = old position
      const remap = {};
      idx.forEach((oldK, newK) => { remap[L[oldK]] = L[newK]; });
      p.o = idx.map((k) => p.o[k]);
      if (p.w) { const nw = {}; Object.keys(p.w).forEach((k) => { nw[remap[k]] = p.w[k]; }); p.w = nw; }
      p.a = L[t];
    },
  );
});

const termGroups = (fs.existsSync(path.join(src, 'terms.js')) ? require(path.join(src, 'terms.js')) : []).map((g) => Object.assign({}, g, { terms: g.terms.map((t) => Object.assign({ subtypes: [] }, t)) }));
const acronyms = fs.existsSync(path.join(src, 'acronyms.js')) ? require(path.join(src, 'acronyms.js')) : [];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Topic titles are HTML in the content (rendered as such in the topic slide); nav labels and <option>s need plain text.
const plainTitle = (s) => String(s).replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
const jsq = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const json = (v) => JSON.stringify(v, null, 2);

// ---------- marker splice ----------
function splice(text, name, body, html) {
  const b = html ? `<!--@@BEGIN ${name}@@-->` : `/*@@BEGIN ${name}@@*/`;
  const e = html ? `<!--@@END ${name}@@-->` : `/*@@END ${name}@@*/`;
  const i = text.indexOf(b);
  const j = text.indexOf(e);
  if (i < 0 || j < 0) throw new Error('marker not found: ' + name);
  return text.slice(0, i + b.length) + '\n' + body + '\n' + text.slice(j);
}

// ---------- HTML: nav ----------
function navHtml() {
  return chapters.map((c, i) => `    <div class="nav-ch-group" id="nav-group-${c.id}">
      <a href="#" id="nav-${c.id}" onclick="showPage('${c.id}', this); return false;">
        <span class="ch-num">${i + 1}</span> ${esc(c.title)}
        <span class="ch-progress" id="prog-${c.id}">0%</span>
        <span class="nav-ch-arrow">›</span>
      </a>
      <div class="nav-ch-sub" id="nav-sub-${c.id}">
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',0); return false;">📋 Topics</a>
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',1); return false;">🏋️ Scenarios</a>
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',2); return false;">🧪 Labs</a>
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',3); return false;">🃏 Flashcards</a>
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',4); return false;">❓ Quiz</a>
        <a href="#" class="nav-sub-item" onclick="navChTab('${c.id}',5); return false;">📊 Summary</a>
      </div>
    </div>
`).join('\n');
}

// ---------- HTML: dashboard cards ----------
function dashHtml() {
  const cards = chapters.map((c, i) => `        <div class="chapter-card" onclick="showPage('${c.id}', null)">
          <div class="ch-header"><span class="ch-badge">Ch ${i + 1}</span><span class="ch-title">${esc(c.title)}</span></div>
          <div class="ch-desc">${esc(c.desc)}</div>
          <div class="ch-topics">
            ${c.tags.map((t, k) => `<span class="tag${k === 0 ? ' primary' : ''}">${esc(t)}</span>`).join('')}
          </div>
          <div class="ch-footer"><div class="progress-bar-wrap"><div class="progress-bar" id="bar-${c.id}" style="width:0%"></div></div><span class="progress-label" id="lbl-${c.id}">0%</span></div>
          <div class="ch-actions" onclick="event.stopPropagation()">
            <button id="dash-btn-${c.id}" class="btn btn-primary" onclick="dashChAction('${c.id}')">Continue</button>
            <button class="btn btn-notes" onclick="openChNotes('${c.id}','Ch ${i + 1} — ${jsq(esc(c.title))}')">📝 Notes</button>
          </div>
        </div>`).join('\n');
  return `      <div class="section-title">All Chapters</div>
      <div class="chapters-grid">
${cards}
      </div>
    </div>
`;
}

// Text colour for a domain: the AA-safe `text` shade when the domain has one, routed through a CSS variable so the dark theme
// (which defines --dtext-N as the original bright hue) keeps its current look. Fills (bars, borders) keep `color`.
const textRef = (d) => (d.text ? `var(--dtext-${String(d.id).replace(/\D.*$/, '').slice(-1)},${d.text})` : d.color);

// ---------- course text (from course.config.js + meta.js) ----------
const NUM_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const numWord = (n) => NUM_WORDS[n] || String(n);
const objectiveCount = () => meta.domains.reduce((n, d) => n + d.objectives.length, 0);
function domainsIntro() {
  const heaviest = meta.domains.slice().sort((a, b) => b.pct - a.pct)[0];
  return `The ${esc(course.examCode)} exam covers ${numWord(meta.domains.length)} domains and ${objectiveCount()} objectives. Use the weightings to prioritise your study time — ${esc(heaviest.name)} is the heaviest.`;
}
// Domain -> chapters whose lessons cover it; course.config.js can override the mapping derived from each chapter's domain.
function domainChapters() {
  if (course.domainChapters) return course.domainChapters;
  return Object.fromEntries(meta.domains.map((d) => [d.name, chapters.filter((c) => c.domain === d.id).map((c) => c.id)]));
}
// Values filled into <span data-course="key">…</span> in index.html at build time.
function courseText() {
  return {
    name: course.name,
    shortName: course.shortName,
    examCode: course.examCode,
    examMaxQuestions: course.exam.maxQuestions,
    examMinutes: course.exam.minutes,
    acronymCount: acronyms.length,
    chapterCount: chapters.length,
    weightsSummary: meta.domains.map((d) => `${d.name} ${d.pct}%`).join(', '),
  };
}
// Public, non-secret course settings for the browser (window.COURSE). Never put keys or private paths here.
function coursePublic() {
  return {
    slug: course.slug,
    name: course.name,
    shortName: course.shortName,
    examCode: course.examCode,
    storagePrefix: course.storagePrefix || course.slug,
    exam: course.exam,
    ai: { topicArea: (course.ai && course.ai.topicArea) || 'concepts' },
    templateVersion: course.templateVersion,
    chapters: chapters.map((c) => c.id),
  };
}
// Dark and high-contrast themes show domain text in the domain's own (bright) colour; light themes use the AA `text` shade.
function domainThemeCss() {
  const vars = meta.domains.filter((d) => d.text).map((d) => `--dtext-${String(d.id).replace(/\D.*$/, '').slice(-1)}: ${d.color};`).join(' ');
  return vars ? `<style id="course-theme">body.theme-dark, body.theme-contrast { ${vars} }</style>` : '';
}
// Content-Security-Policy for hosts that cannot set headers (GitHub Pages). Code labs (course.config.js codeLabs.skulpt)
// load the in-browser Python runtime from jsDelivr, so that origin is added to script-src only for those courses.
const SKULPT = ['https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt.min.js', 'https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt-stdlib.js'];
function cspHtml() {
  const skulpt = !!(course.codeLabs && course.codeLabs.skulpt);
  const script = "script-src 'self' 'unsafe-inline'" + (skulpt ? ' https://cdn.jsdelivr.net' : '');
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; ${script}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'">`
    + (skulpt ? '\n' + SKULPT.map((u) => `<script src="${u}" defer></script>`).join('\n') : '');
}
function courseHeadHtml() {
  return `<title>${esc(course.name)} Study Buddy</title>
${cspHtml()}
<script>var COURSE = window.COURSE = ${JSON.stringify(coursePublic())};</script>
${domainThemeCss()}`.trimEnd();
}
function brandHtml() {
  return `    <div class="book-badge">${esc(course.examCode)}</div>
    <h1>${esc(course.shortName)} Study Buddy</h1>
    <p>${esc(course.name)} ${esc(course.examCode)} Exam Prep</p>`;
}
function examConstantsJs() {
  const weights = Object.fromEntries(meta.domains.map((d) => [d.name, d.pct]));
  return `// ${course.examCode} exam constants (generated from course.config.js and content/src/meta.js)
const PQ_EXAM_SECONDS = ${course.exam.minutes * 60};
const PQ_EXAM_MAX_Q = ${course.exam.maxQuestions};
const PQ_DOMAIN_WEIGHTS = ${JSON.stringify(weights)};
// A practice-readiness line for the pass/fail verdict (CompTIA does not publish a cut score for every exam).
const PQ_PRACTICE_PASS_PCT = ${course.exam.passPct};
// Domain -> chapters whose lessons cover it (used to link missed questions back to lessons)
const PQ_DOMAIN_CHAPTERS = ${JSON.stringify(domainChapters())};
const PQ_STATS_KEY = '${jsq(coursePublic().storagePrefix)}_pq_stats';`;
}

// ---------- HTML: domains page ----------
function domainsHtml() {
  const rows = meta.domains.map((d) => `        <div class="domain-row">
          <div class="domain-name">${d.id} ${esc(d.name)}</div>
          <div class="domain-bar-wrap"><div class="domain-bar" style="width:${d.pct}%;background:${d.color}"></div></div>
          <div class="domain-pct" style="color:${textRef(d)}">${d.pct}%</div>
        </div>`).join('\n');
  const acc = meta.domains.map((d) => `      <div class="accordion">
        <div class="accordion-header" onclick="toggleAccordion(this)">
          <div class="acc-left">
            <span class="acc-badge" style="background:${d.bg};color:${textRef(d)}">${d.id}</span>
            <span>${esc(d.name)}</span>
            <span class="acc-pct">— ${d.pct}% of exam</span>
          </div>
          <span class="acc-arrow">▶</span>
        </div>
        <div class="accordion-body">
          <div class="accordion-body-inner">
${d.objectives.map((o) => `            <div class="obj-block">
              <div class="obj-num">Objective ${o.num}</div>
              <div class="obj-title">${esc(o.title)}</div>
              <div class="obj-cols">
                <ul>
${o.bullets.map((b) => `                  <li>${esc(b)}</li>`).join('\n')}
                </ul>
              </div>
            </div>`).join('\n')}
          </div>
        </div>
      </div>`).join('\n');
  return `    <div id="page-domains" class="page">
      <div class="dashboard-hero">
        <h2>Exam Domains &amp; Weightings</h2>
        <p>${domainsIntro()}</p>
      </div>
      <div class="card" style="margin-bottom:20px">
        <h3><span class="icon">🎯</span> Domain Weightings</h3>
${rows}
      </div>
      <div class="section-title">Exam Objectives — Click Any Domain to Expand</div>
${acc}
      <div class="card">
        <h3><span class="icon">📋</span> Exam Details</h3>
        <ul class="topic-list">
${meta.examDetails.map((x) => `          <li>${esc(x)}</li>`).join('\n')}
        </ul>
      </div>
      <div class="card">
        <h3><span class="icon">💡</span> Exam Tips</h3>
        <ul class="topic-list">
${meta.examTips.map((x) => `          <li>${esc(x)}</li>`).join('\n')}
        </ul>
      </div>
    </div>
`;
}

// ---------- HTML: chapter pages ----------
// An overview chapter with no objectives of its own lists every domain instead.
function objectivesListHtml(c) {
  if (c.objectives.length) return c.objectives.map((o) => `          <li><strong>Objective ${o.num}</strong> — ${esc(o.title)}</li>`).join('\n');
  return meta.domains.map((d) => `          <li><strong>Domain ${d.id}</strong> — ${esc(d.name)} (${d.pct}%)</li>`).join('\n')
    + `\n          <li class="sub">This chapter introduces all ${meta.domains.length} domains at a high level</li>`;
}
const BADGE = {
  'click-match': ['badge-drag', 'Click &amp; Match'],
  'click-order': ['badge-drag', 'Click &amp; Order'],
  'fill-blank': ['badge-fill', 'Fill in Blank'],
  'code-lab': ['badge-code', 'Code Lab'],
};
function chapterHtml(c, i) {
  const n = i + 1;
  const last = i === chapters.length - 1;
  const labs = c.labs.map((a) => `        <div class="lab-card" id="lab-card-${a.id}">
          <div class="lab-card-header"><h3>${esc(a.title)}</h3><span class="lab-type-badge ${BADGE[a.type][0]}">${BADGE[a.type][1]}</span></div>
          <p class="lab-instructions">${esc(a.instructions)}</p>
          <div id="lab-body-${a.id}"></div>
        </div>`).join('\n');
  const scen = c.scenarios.map(([q, a]) => `          <div class="scenario-item"><div class="scenario-q" onclick="toggleScenario(this)"><span class="scenario-toggle-icon">▶</span><span class="sq-text">📌 ${esc(q)}</span></div><div class="scenario-a"><span class="sa-label">✅ Answer</span>${esc(a)}</div></div>`).join('\n');
  const fc0 = c.flashcards[0] || { term: '', def: '' };
  const nextBtn = last
    ? `<button class="btn btn-success" onclick="markComplete('${c.id}');showPage('dashboard',null)" style="background:var(--accent-text);color:#fff;padding:10px 24px;border-radius:8px;font-size:14px;font-weight:700;border:none;cursor:pointer">Mark Complete &amp; Finish! 🎉</button>`
    : `<button class="btn btn-primary" onclick="markComplete('${c.id}');showPage('${chapters[i + 1].id}',null)">Mark Complete &amp; Next Chapter ▶</button>`;
  return `    <!-- ===== CHAPTER ${n} ===== -->
    <div id="page-${c.id}" class="page">
      <div class="chapter-hero">
        <div class="ch-num-big">Chapter ${n}</div>
        <h2>${esc(c.title)}</h2>
        <p>${esc(c.hero)}</p>
      </div>
      <div class="card">
        <h3><span class="icon">🎯</span> Exam Objectives Covered</h3>
        <ul class="topic-list">
${objectivesListHtml(c)}
        </ul>
      </div>
      <div class="card">
        <div class="topic-viewer-header" id="tvh-${c.id}">
          <h3><span class="icon">📖</span> Key Topics</h3>
          <span class="topic-counter" id="tc-${c.id}">Topic 1 of ${c.topics.length}</span>
        </div>
        <div class="topic-jump-row" role="group" aria-label="Topic navigation">
          <button type="button" class="btn btn-outline topic-step" id="tp-prevtop-${c.id}" onclick="prevTopic('${c.id}', 'top')" aria-label="Previous topic" disabled>◀ Previous</button>
          <label class="topic-jump-label" for="tp-jump-${c.id}">Go to topic</label>
          <select class="topic-jump" id="tp-jump-${c.id}" onchange="jumpTopic('${c.id}', this.value)">
${c.topics.map((t, k) => `            <option value="${k}">${k + 1}. ${esc(plainTitle(t.title))}</option>`).join('\n')}
          </select>
          <button type="button" class="btn btn-primary topic-step" id="tp-nexttop-${c.id}" onclick="nextTopic('${c.id}', 'top')" aria-label="Next topic"${c.topics.length > 1 ? '' : ' disabled'}>Next ▶</button>
        </div>
        <div class="topic-dots" id="tdots-${c.id}" role="group" aria-label="Topics in this chapter"></div>
        <div class="gs-sr-only" id="tp-live-${c.id}" aria-live="polite"></div>
        <div class="topic-viewer" id="topic-viewer-${c.id}"><div style="text-align:center;padding:30px;color:var(--text-muted)">Loading topics…</div></div>
        <div class="topic-progress-row" style="display:flex;align-items:center;gap:10px;margin:12px 0 6px">
          <span style="font-size:12px;color:var(--text-muted)" id="tp-label-${c.id}">0 of ${c.topics.length} topics covered</span>
          <div style="flex:1;height:6px;background:var(--border);border-radius:3px;overflow:hidden">
            <div id="tp-bar-${c.id}" style="height:100%;background:var(--accent);border-radius:3px;width:0%;transition:width 0.4s"></div>
          </div>
        </div>
        <div class="topic-nav-bar" role="group" aria-label="Previous and next topic">
          <button type="button" class="topic-nav-card prev" id="tp-prev-${c.id}" onclick="prevTopic('${c.id}', 'bottom')" disabled>
            <span class="tnc-dir">◀ Previous topic</span>
            <span class="tnc-title" id="tp-prev-title-${c.id}">This is the first topic</span>
          </button>
          <span class="topic-nav-pos" id="tp-pos-${c.id}" aria-hidden="true">1 / ${c.topics.length}</span>
          <button type="button" class="topic-nav-card next${c.topics.length > 1 ? '' : ' is-finish'}" id="tp-next-${c.id}" onclick="nextTopic('${c.id}', 'bottom')">
            <span class="tnc-dir" id="tp-next-dir-${c.id}">${c.topics.length > 1 ? 'Next topic ▶' : '✓ All topics covered'}</span>
            <span class="tnc-title" id="tp-next-title-${c.id}">${c.topics.length > 1 ? `2. ${esc(plainTitle(c.topics[1].title))}` : 'Continue to Scenarios ▶'}</span>
          </button>
        </div>
        <p class="topic-nav-hint">Tip: press the ← and → arrow keys to move between topics.</p>
      </div>
      <div class="card">
        <h3><span class="icon">🏋️</span> Training Scenarios</h3>
        <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px">Click any scenario to reveal the answer.</p>
        <div class="scenarios-list">
${scen}
        </div>
      </div>
      <!-- PRACTICE LABS -->
      <div id="lab-section-${c.id}" class="lab-section">
        <h3 style="font-size:16px;font-weight:800;margin-bottom:14px">🧪 Practice Labs</h3>
${labs}
      </div>
      <div class="card flashcard-section">
        <h3><span class="icon">🃏</span> Flashcards — Click to Flip</h3>
        <div class="flashcard-controls">
          <button class="btn btn-outline" onclick="prevCard('${c.id}')">◀ Prev</button>
          <span class="flashcard-counter" id="fc-${c.id}-counter">1 / ${c.flashcards.length}</span>
          <button class="btn btn-outline" onclick="nextCard('${c.id}')">Next ▶</button>
        </div>
        <div class="flashcard-wrap" onclick="flipCard('${c.id}')">
          <div class="flashcard" id="fc-${c.id}">
            <div class="flashcard-front"><div class="hint">Term</div><div class="term" id="fc-${c.id}-term">${esc(fc0.term)}</div></div>
            <div class="flashcard-back"><div class="hint">Definition</div><div class="definition" id="fc-${c.id}-def">${esc(fc0.def)}</div></div>
          </div>
        </div>
      </div>
      <div class="card" style="margin-bottom:20px">
        <h3><span class="icon">❓</span> Knowledge Check</h3>
        <p class="quiz-inchapter-hint">After each run you can <strong>review highlighted topics</strong> (below your score) and use <strong>Retake quiz</strong> for another pass.</p>
        <div id="quiz-${c.id}"></div>
        <div id="quiz-remediation-${c.id}"></div>
      </div>
      <div class="card">
        <h3><span class="icon">📝</span> My Study Notes</h3>
        <textarea class="notes-area" id="notes-${c.id}" placeholder="Type your notes for Chapter ${n} here..."></textarea>
        <div class="notes-save"><button class="btn btn-primary" onclick="saveNotes('${c.id}')">Save Notes</button> <span id="notes-${c.id}-status" style="font-size:13px;color:var(--accent);margin-left:8px"></span></div>
      </div>
      <div style="margin-top:20px;text-align:right">
        ${nextBtn}
      </div>
    </div>
`;
}

// ---------- JS data blocks ----------
function titlesJs() {
  const ch = chapters.map((c, i) => `  ${c.id}: ${JSON.stringify(`Ch ${i + 1}: ${c.title}`)}`).join(',\n');
  return `const chapterTitles = {
  dashboard: 'Dashboard', domains: 'Exam Domains', acronyms: 'Acronym Flashcards', terminology: 'Terminology', practiceQuiz: 'Practice Quiz',
${ch},
  'admin-qbank-dashboard': 'Question Bank', 'admin-qbank-import': 'Import Questions',
  'admin-qbank-review': 'Review Studio', 'admin-qbank-drafts': 'Draft Queue',
  'admin-qbank-browse': 'Browse Question Bank'
};`;
}
const byChapter = (fn) => `{\n${chapters.map((c) => `  ${c.id}: ${fn(c)}`).join(',\n')}\n}`;

function acronymQuizJs() {
  const list = acronyms.slice(0, Math.min(10, acronyms.length));
  const items = list.map((x, i) => {
    const pool = acronyms.filter((y) => y.a !== x.a);
    const d = [0, 1, 2].map((k) => pool[(i * 7 + k * 13 + 3) % pool.length].d);
    const pos = i % 4;
    const opts = d.slice();
    opts.splice(pos, 0, x.d);
    return { q: `What does ${x.a} stand for?`, opts, ans: pos };
  });
  return `const acronymQuiz = ${json(items)};`;
}

// ---------- practice bank ----------
function buildPractice() {
  const topicOf = (c) => meta.domains.find((d) => d.id === c.domain).name;
  let num = 0;
  const bank = [];
  const expl = {};
  chapters.forEach((c) => {
    (c.practice || []).forEach((p) => {
      num++;
      const letters = 'ABCDEF'.slice(0, p.o.length).split('');
      const topic = topicOf(c);
      bank.push({ num, q: p.q, opts: letters.map((L, k) => [L, p.o[k]]), ans: p.a, topic });
      const correct = p.a.split('');
      expl[String(num)] = {
        correct: correct.map((L) => `<strong>${L})</strong> <strong>${esc(p.o[letters.indexOf(L)])}</strong> is correct.`).join(' ') + ` <br>${p.e}`,
        wrong: letters.filter((L) => !correct.includes(L)).map((L) => `<strong>${L})</strong> <em>${esc(p.o[letters.indexOf(L)])}</em> — ${(p.w && p.w[L]) || 'This does not meet the requirements of the scenario.'}`).join('<br>'),
        domain: topic,
      };
    });
  });
  return { bank, expl };
}

// ---------- seeds ----------
function seedsSql() {
  const cid = course.seed.courseId;
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const mods = chapters.map((c, i) => `  ('m-ch${i + 1}-0000-0000-00000000000${i + 1}', '${cid}', '${c.id}', ${q(c.title)}, ${i + 1}, ${c.topics.length}, ${c.flashcards.length}, ${c.quiz.length}, 1)`).join(',\n');
  const labs = [];
  chapters.forEach((c, i) => c.labs.forEach((a, k) => {
    labs.push(`  ('l-ch${i + 1}-0${k + 1}', 'm-ch${i + 1}-0000-0000-00000000000${i + 1}', ${q(a.id)}, ${q(a.title.replace(/^\S+\s/, ''))}, ${q(a.type)}, ${q(a.instructions)}, 100, 70, ${k + 1}, 1)`);
  }));
  return `INSERT INTO courses (id, slug, exam_code, title, description, vendor, version, chapter_count, passing_score, is_active)
VALUES (
  '${cid}',
  ${q(course.slug)},
  ${q(course.examCode)},
  ${q(course.name)},
  ${q(course.description)},
  ${q(course.vendor || 'CompTIA')},
  ${q(course.seed.version)},
  ${chapters.length},
  ${Number(course.seed.passingScore).toFixed(2)},
  1
);

INSERT INTO modules (id, course_id, slug, title, sort_order, topic_count, flashcard_count, quiz_question_count, is_active)
VALUES
${mods};

INSERT INTO labs (id, module_id, activity_id, title, lab_type, instructions, max_score, passing_score, sort_order, is_active)
VALUES
${labs.join(',\n')};

INSERT INTO course_enrollments (id, user_id, course_id, enrolled_by, is_active)
VALUES
  ('e-admin-sx-0000000000001', 'u-admin-0000-0000-000000000001', '${cid}', 'u-admin-0000-0000-000000000001', 1),
  ('e-demo-sx-00000000000001', 'u-demo-0000-0000-000000000002',  '${cid}', 'u-admin-0000-0000-000000000001', 1);

INSERT INTO user_lab_entitlements (id, user_id, lab_id, granted_by)
SELECT 'ent-demo-' || l.id, 'u-demo-0000-0000-000000000002', l.id, 'u-admin-0000-0000-000000000001'
FROM labs l
WHERE l.module_id IN (${chapters.map((c, i) => `'m-ch${i + 1}-0000-0000-00000000000${i + 1}'`).join(', ')});`;
}

// ---------- main ----------
function main() {
  // index.html
  const idxPath = path.join(spa, 'index.html');
  let h = fs.readFileSync(idxPath, 'utf8');
  h = splice(h, 'course', courseHeadHtml(), true);
  h = splice(h, 'brand', brandHtml(), true);
  h = splice(h, 'examConstants', examConstantsJs(), false);
  const ct = courseText();
  h = h.replace(/(<span data-course="(\w+)">)[^<]*(<\/span>)/g, (m, a, k, b) => {
    if (!(k in ct)) throw new Error('unknown data-course key: ' + k);
    return a + esc(ct[k]) + b;
  });
  h = splice(h, 'nav', navHtml(), true);
  h = splice(h, 'dashcards', dashHtml(), true);
  h = splice(h, 'domains', domainsHtml(), true);
  h = splice(h, 'chapters', chapters.map(chapterHtml).join('\n'), true);
  h = splice(h, 'acronymsList', `const acronymsList = ${json(acronyms.map((x) => ({ a: x.a, d: x.d, m: x.m })))};`, false);
  h = splice(h, 'acronymQuiz', acronymQuizJs(), false);
  h = splice(h, 'chapterTitles', titlesJs(), false);
  h = splice(h, 'flashcards', `const flashcards = ${byChapter((c) => json(c.flashcards))};`, false);
  h = splice(h, 'quizzes', `const quizzes = ${byChapter((c) => json(c.quiz))};`, false);
  h = splice(h, 'termGroups', `const termGroups = ${json(termGroups)};`, false);
  h = splice(h, 'TOPICS', `const TOPICS = ${byChapter((c) => json(c.topics))};`, false);
  h = splice(h, 'CH_TOPIC_COUNTS', `const CH_TOPIC_COUNTS = { ${chapters.map((c) => `${c.id}:${c.topics.length}`).join(', ')} };`, false);
  h = splice(h, 'PQ_TOPICS', `const PQ_TOPICS = ${JSON.stringify(meta.domains.map((d) => d.name))};`, false);
  h = splice(h, 'PQ_TOPIC_COLORS', `const PQ_TOPIC_COLORS = ${JSON.stringify(Object.fromEntries(meta.domains.map((d) => [d.name, d.color])))};\nconst PQ_TOPIC_TEXT_COLORS = ${JSON.stringify(Object.fromEntries(meta.domains.map((d) => [d.name, textRef(d)])))};`, false);
  const cards = chapters.reduce((n, c) => n + c.flashcards.length, 0);
  h = h.replace(/(id="stat-cards">)[^<]*/, `$1${cards}`);
  fs.writeFileSync(idxPath, h);

  // practice bank
  const { bank, expl } = buildPractice();
  fs.writeFileSync(path.join(spa, 'quiz_data.js'), `const QUIZ_BANK = ${JSON.stringify(bank)};\n`);
  fs.writeFileSync(path.join(spa, 'explanations.js'), `// Generated by scripts/build-content.js — ${course.name} ${course.examCode} practice explanations\nconst EXPLANATIONS = ${json(expl)};\nif (typeof module !== 'undefined') module.exports = { EXPLANATIONS };\n`);
  fs.writeFileSync(path.join(spa, 'question_images.js'), `const QUESTION_IMAGES = {};\nif (typeof module !== 'undefined') module.exports = { QUESTION_IMAGES };\n`);
  fs.mkdirSync(path.join(root, 'content', 'question-bank'), { recursive: true });
  fs.writeFileSync(path.join(root, 'content', 'question-bank', 'questions.json'), JSON.stringify(bank, null, 2) + '\n');

  // labs.js
  const lp = path.join(spa, 'labs.js');
  let lj = fs.readFileSync(lp, 'utf8');
  const k = lj.indexOf('var LABS = {');
  if (k < 0) throw new Error('LABS marker missing');
  const labsObj = Object.fromEntries(chapters.map((c) => [c.id, { notebook: null, activities: c.labs }]));
  lj = lj.slice(0, k) + `var LABS = ${json(labsObj)};\n`;
  fs.writeFileSync(lp, lj);

  // cache busting: every local data/client script gets ?v=<first 10 hex of its sha256> (GitHub Pages caches 10 min)
  {
    const crypto = require('crypto');
    const hp = path.join(spa, 'index.html');
    let h = fs.readFileSync(hp, 'utf8');
    const tag = (f) => {
      const fp = path.join(spa, f);
      const v = fs.existsSync(fp) ? crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').slice(0, 10) : '0';
      return `<script src="${f}?v=${v}"></script>`;
    };
    h = splice(h, 'dataScripts', ['quiz_data.js', 'question_images.js', 'explanations.js', 'quiz_data_full.js', 'labs.js'].map(tag).join('\n'), true);
    h = splice(h, 'clientScript', tag('db-client.js'), true);
    fs.writeFileSync(hp, h);
  }

  // root redirect page
  const rp = path.join(root, 'index.html');
  if (fs.existsSync(rp)) {
    let r = fs.readFileSync(rp, 'utf8');
    r = r.replace(/<title>[^<]*<\/title>/, `<title>${esc(course.shortName)} Study Buddy</title>`)
      .replace(/(<h1>Opening )[^<]*(<\/h1>)/, `$1${esc(course.shortName)} Study Buddy$2`);
    fs.writeFileSync(rp, r);
  }

  // seeds
  const sp = path.join(root, 'db', 'seeds.sql');
  let s = fs.readFileSync(sp, 'utf8');
  const B = '-- @@BEGIN content@@', E = '-- @@END content@@';
  if (!s.includes(B)) throw new Error('seeds markers missing');
  s = s.slice(0, s.indexOf(B) + B.length) + '\n' + seedsSql() + '\n' + s.slice(s.indexOf(E));
  fs.writeFileSync(sp, s);

  console.log(`Built: ${chapters.length} chapters, ${chapters.reduce((n, c) => n + c.topics.length, 0)} topics, ${cards} flashcards, ${chapters.reduce((n, c) => n + c.quiz.length, 0)} chapter quiz Qs, ${bank.length} practice Qs, ${chapters.reduce((n, c) => n + c.labs.length, 0)} labs.`);
}
main();
