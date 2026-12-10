'use strict';
// Page landmarks (content/study-spa/index.html). axe-core found the sidebar <nav> unlabelled and nested inside another <nav>,
// and 38 elements (topbar, content, assistant button) outside any landmark. Guards the fix.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const body = html.slice(html.indexOf('<body>'));

test('sidebar is a labelled aside holding one labelled nav; no nav inside a nav', () => {
  assert.match(body, /<aside id="sidebar" aria-label="[^"]+">/);
  assert.match(body, /<nav aria-label="Chapters and study tools">/);
  assert.equal((body.match(/<nav\b/g) || []).length, 2, 'sidebar nav + bottom nav only');
  assert.match(body, /<nav id="bottom-nav" aria-label="Main navigation">/);
  assert.notEqual(body.match(/<nav aria-label="([^"]+)"/)[1], 'Main navigation', 'nav labels are unique');
});

test('topbar is a header, content is the single main, assistant is a labelled aside', () => {
  assert.match(body, /<header id="topbar">[\s\S]*?<\/header>/);
  assert.equal((body.match(/<main\b/g) || []).length, 1);
  assert.match(body, /<main id="content">[\s\S]*<\/main><!-- \/content -->/);
  assert.match(body, /<aside id="sb-ask-region" aria-label="[^"]+"[^>]*>\s*<button[^>]*id="sb-ask-fab"/);
  assert.equal((body.match(/<aside\b/g) || []).length, (body.match(/<\/aside>/g) || []).length, 'aside tags balanced');
});
