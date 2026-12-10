'use strict';
// Practice quiz open navigation (training mode only). Behaviour was verified in headless Chrome (skip, jump, answer out of order,
// read-only revisit incl. multi-select and all interactive task kinds, exam stays linear); these static checks guard the wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const fn = name => { const i = html.indexOf('function ' + name + '('); assert.ok(i > 0, name + ' exists'); return html.slice(i, html.indexOf('\n}\n', i)); };

test('markup has a collapsible Question navigation dropdown and a Previous button', () => {
  assert.match(html, /<details id="pq-qnav"[^>]*>\s*<summary id="pq-qnav-summary">Question navigation<\/summary>\s*<div id="pq-qnav-grid"[^>]*role="group"[^>]*aria-label="Jump to question"/);
  assert.match(html, /\.pq-qnav-grid \{[^}]*position: absolute/, 'opens as a floating panel');
  assert.match(html, /d\.open && !d\.contains\(e\.target\)/, 'closes on outside click');
  assert.match(html, /e\.key === 'Escape' && d && d\.open/, 'closes on Escape');
  assert.match(fn('pqRenderQnav'), /b\.onclick = \(\) => \{ box\.open = false; pqGoTo\(i\); \}/, 'closes after choosing');
  assert.match(html, /id="pq-prev-btn"[^>]*onclick="pqPrev\(\)"/);
});

test('answers record their deck position and are looked up by it', () => {
  assert.match(fn('pqSubmit'), /idx: pqState\.current/);
  assert.match(fn('pqAnswerAt'), /a\.idx === i/);
});

test('exam mode stays linear: no jumping, no previous, no navigator', () => {
  assert.match(fn('pqGoTo'), /quizType === 'exam'/);
  assert.match(fn('pqRenderQnav'), /quizType === 'exam'[\s\S]*display = 'none'/);
  assert.match(fn('pqUpdateNavButtons'), /prev\.style\.display = train/);
  assert.match(fn('pqUpdateNavButtons'), /\(train \|\| pqState\.answered\)/);
});

test('revisiting an answered question restores it read-only and does not re-score or re-ask the AI', () => {
  const r = fn('pqRenderQuestion');
  assert.match(r, /const saved = pqState\.quizType === 'exam' \? null : pqAnswerAt\(pqState\.current\)/);
  assert.match(r, /if \(saved\) pqPaintAnswered\(q, saved, false\)/);
  assert.match(fn('pqPaintAnswered'), /if \(fresh\) pqRequestAiQuickLearn/);
  assert.equal((fn('pqSubmit').match(/pqState\.total\+\+/g) || []).length, 1);
});

test('every interactive task kind can restore a saved response', () => {
  const kinds = html.match(/const PQ_TASKS = \{[\s\S]*?\n\};/)[0];
  for (const k of ['dropdown', 'match', 'order', 'hotspot']) assert.match(kinds, new RegExp(k + ': \\{[\\s\\S]*?restore: '), k);
  assert.match(html, /render\(q, container, onChange, savedResp\)/);
});

test('finishing with unanswered questions asks first (training); results list questions in order', () => {
  assert.match(fn('pqNext'), /still unanswered/);
  assert.match(fn('pqShowResults'), /answers\.sort\(\(a, b\) => a\.idx - b\.idx\)/);
});

test('Study Buddy is available only while a training-mode practice quiz is on screen', () => {
  assert.match(html, /<aside id="sb-ask-region"[^>]*\bhidden>/, 'hidden until a training quiz starts');
  const f = fn('sbAskSync');
  assert.match(f, /page\.classList\.contains\('active'\)/, 'practice quiz page is the active page');
  assert.match(f, /quiz\.style\.display !== 'none'/, 'quiz screen is showing (not setup or results)');
  assert.match(f, /pill\.classList\.contains\('exam'\)/, 'not exam mode');
  assert.match(f, /x\.click\(\)/, 'an open dialog is closed before hiding');
  assert.match(fn('pqShowScreen'), /sbAskSync\(\)/);
  assert.match(html, /pageEl\.classList\.add\('active'\);\s*if \(typeof sbAskSync === 'function'\) sbAskSync\(\)/, 'every page change re-evaluates');
  assert.match(html, /region && region\.hidden\) return/, 'sbAskOpenStudyBuddy refuses when unavailable');
  assert.match(html, /sbBtn\.style\.display = isExam \? 'none' : ''/, 'header button hidden in exam');
});
