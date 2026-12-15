'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const dbClient = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'db-client.js'), 'utf8');

describe('UI wiring regressions', () => {
  test('Profile / Settings opens the settings modal', () => {
    assert.doesNotMatch(html, /id="bn-profile"[^>]*showPage\('settings-page'\)/);
    assert.match(html, /id="bn-profile"[^>]*openSettings\(\)/);
  });

  test('sidebar overview links prevent the empty-hash jump', () => {
    assert.match(html, /showPage\('dashboard', this\); return false/);
    assert.match(html, /showPage\('domains', this\); return false/);
  });

  test('phone layout does not hide the topbar or force-hide the sidebar', () => {
    assert.doesNotMatch(html, /@media \(max-width: 767px\) \{[\s\S]{0,80}#topbar \{ display: none/);
    assert.doesNotMatch(html, /@media \(max-width: 767px\) \{[\s\S]{0,80}#sidebar \{ display: none !important/);
  });

  test('course chapter titles from meta.js are in the sidebar (no other-course substitution)', () => {
    const t = require('../content/src/meta.js').chapters[0].title;
    assert.ok(html.includes(t.replace(/&/g, '&amp;')) || html.includes(t), 'first chapter title in sidebar');
    // the ch1 sidebar link shows this course's own chapter 1 title, not another course's
    const navCh1 = (html.match(/id="nav-ch1"[^>]*>([\s\S]{0,200}?)<span class="ch-progress"/) || [])[1] || '';
    assert.ok(navCh1.includes(t.replace(/&/g, '&amp;')) || navCh1.includes(t), 'nav-ch1 shows the first chapter title');
  });

  test('query routing is retained (no Security+ hash router swap)', () => {
    assert.match(html, /function buildRouteUrl/);
    assert.doesNotMatch(html, /src="spa-hash\.js"/);
  });

  test('db-client.js is loaded so Sign in can render', () => {
    assert.match(html, /src="db-client\.js(\?v=[0-9a-f]+)?"/);
  });

  test('focus-visible outlines exist for interactive chrome', () => {
    assert.match(html, /:focus-visible/);
  });
});

describe('Auth modal accessibility', () => {
  test('auth dialog uses labels, close control, trap, and scroll lock', () => {
    assert.match(dbClient, /role', 'dialog'/);
    assert.match(dbClient, /aria-label="Close"/);
    assert.match(dbClient, /label for="sb-auth-email"/);
    assert.match(dbClient, /12\+ chars/);
    assert.match(dbClient, /document\.body\.style\.overflow = 'hidden'/);
    assert.match(dbClient, /focusable\[focusable\.length - 1\]/);
    assert.match(dbClient, /function _esc/);
  });
});
