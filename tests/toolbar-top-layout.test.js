'use strict';

/**
 * Guards against regressions: the primary mobile toolbar stays at the top
 * (study-spa #bottom-nav).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function firstBracedBlock(source, needle) {
  const i = source.indexOf(needle);
  assert.ok(i >= 0, `expected to find ${JSON.stringify(needle)}`);
  const open = source.indexOf('{', i);
  assert.ok(open >= 0);
  let depth = 0;
  for (let j = open; j < source.length; j += 1) {
    const c = source[j];
    if (c === '{') depth += 1;
    if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, j);
      }
    }
  }
  throw new Error('unclosed CSS block');
}

test('study-spa #bottom-nav is fixed to the top, not the viewport bottom', () => {
  const filePath = path.join(__dirname, '..', 'content', 'study-spa', 'index.html');
  const html = fs.readFileSync(filePath, 'utf8');
  const block = firstBracedBlock(html, '#bottom-nav {');
  assert.match(block, /\bposition:\s*fixed\b/);
  assert.match(block, /\btop:\s*0\b/);
  assert.ok(!/\bbottom:\s*0\b/.test(block), '#bottom-nav must not pin to bottom: 0');
});
