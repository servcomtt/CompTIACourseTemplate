const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');

function extract(name) {
  const start = html.indexOf('window.' + name + ' = function');
  assert.ok(start >= 0, name + ' missing');
  const end = html.indexOf('\n};', start);
  return html.slice(start, end + 3);
}

test('three proxy fetch sites merge sbOllamaAuthHeaders', () => {
  assert.strictEqual((html.match(/window\.sbOllamaAuthHeaders\((ep|epChat)\)/g) || []).length, 3);
});

test('sbOllamaAuthHeaders only authorizes proxy endpoints', () => {
  const ctx = { localStorage: { getItem: () => 'tok123' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(extract('sbOllamaAuthHeaders'), ctx);
  const f = ctx.sbOllamaAuthHeaders;
  assert.deepStrictEqual({ ...f({ proxy: true }) }, { Authorization: 'Bearer tok123' });
  assert.deepStrictEqual({ ...f({ blocked: false }) }, {});
  assert.deepStrictEqual({ ...f(null) }, {});
  ctx.localStorage.getItem = () => null;
  assert.deepStrictEqual({ ...f({ proxy: true }) }, {});
});

test('sbOllamaErrorFromBody maps 401 and 429', () => {
  const ctx = {};
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(extract('sbOllamaErrorFromBody'), ctx);
  assert.strictEqual(ctx.sbOllamaErrorFromBody(401, ''), 'Sign in to use the AI tutor.');
  assert.match(ctx.sbOllamaErrorFromBody(429, ''), /Too many AI requests/);
  assert.strictEqual(ctx.sbOllamaErrorFromBody(500, ''), 'HTTP 500');
});
