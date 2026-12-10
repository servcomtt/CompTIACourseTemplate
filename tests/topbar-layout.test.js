'use strict';
// Narrow-screen layout guards (content/study-spa/index.html): top bar, flex/grid shrink rules, wrapping rows. Regression: the bar was one non-wrapping flex row, and #main (a flex item
// of the flex body) grew to its widest content, so on phones the two action buttons pushed the page ~300px sideways and the
// buttons ended up off-screen. Behaviour was verified in headless Chrome at 320-1440 px (see docs/SEARCH_PLAN.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const rule = sel => {
  const m = html.match(new RegExp('(?:^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
};

test('#main can shrink below its content width (flex item of the flex body)', () => {
  assert.match(html, /body \{[^}]*display: flex/, 'body is the flex row this guard protects against');
  assert.match(rule('#main'), /min-width:\s*0/);
});

test('top bar wraps instead of overflowing, and its title is allowed to shrink', () => {
  assert.match(rule('#topbar'), /display:\s*flex/);
  assert.match(html, /#topbar \{ flex-wrap: wrap; \}/);
  assert.match(html, /#topbar h2 \{ flex: 1 1 200px; min-width: 0; \}/);
  assert.match(html, /#topbar \.topbar-actions \{ flex-wrap: wrap; margin-left: auto; \}/);
});

test('on phones the title, menu and Search button share a row and the action buttons take their own row', () => {
  const m = html.match(/@media \(max-width: 640px\) \{\s*#topbar \{[^}]*\}[\s\S]*?\n  \}/);
  assert.ok(m, 'phone media block for the top bar');
  assert.match(m[0], /#topbar h2 \{[^}]*flex: 1 1 0[^}]*text-overflow: ellipsis[^}]*white-space: nowrap/);
  assert.match(m[0], /#topbar \.topbar-actions \{[^}]*flex: 1 1 100%/);
});

test('grid items, flashcard controls, resume card, domain rows and hero stats can shrink or wrap on narrow screens', () => {
  // Grid items default to min-width:auto, so the Acronym page's flashcard controls (and any wide table) stretched the track
  // to 470px: the page scrolled sideways even at 1024px.
  assert.match(html, /\.two-col > \*, \.three-col > \* \{ min-width: 0; \}/);
  assert.match(rule('.flashcard-controls'), /flex-wrap:\s*wrap/);
  // Dashboard resume card: the nowrap pill button used to sit off-screen at 360px.
  assert.match(html, /\.dashboard-resume-card \{[^}]*flex-wrap:\s*wrap/);
  assert.match(html, /\.resume-card-body \{ flex: 1 1 180px; min-width: 0; \}/);
  // Exam Domains rows: the fixed 220px name column overflowed at 320px.
  assert.match(rule('.domain-name'), /flex:\s*0 1 220px;\s*min-width:\s*0/);
  // Hero stat tiles ("Total", "Source") were clipped at the right edge of the hero on phones.
  assert.match(rule('.exam-meta'), /flex-wrap:\s*wrap/);
});
