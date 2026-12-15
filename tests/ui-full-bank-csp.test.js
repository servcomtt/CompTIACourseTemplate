'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');

test('index.html loads quiz_data_full.js and not the private bank', () => {
  assert.ok(/<script src="quiz_data_full\.js(\?v=[0-9a-f]+)?"><\/script>/.test(html));
  assert.ok(!/quiz_data_private/.test(html));
});

test('index.html has a meta Content-Security-Policy', () => {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(m, 'CSP meta missing');
  for (const d of ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "connect-src 'self'", "object-src 'none'", "base-uri 'self'"]) {
    assert.ok(m[1].includes(d), d);
  }
  assert.ok(!/frame-ancestors/.test(m[1]));
});
