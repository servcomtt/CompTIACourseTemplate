'use strict';
// template-v14: patched transitive dependencies stay pinned and reach courses through sync.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const lib = require(path.join(ROOT, 'scripts', 'template-lib.js'));

const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const major = (v) => Number(String(v).replace(/^[^\d]*/, '').split('.')[0]);

test('sync merges package.json overrides into courses', () => {
  assert.ok(lib.PACKAGE_KEYS.includes('overrides'));
});

for (const dir of ['', 'question-importer']) {
  const pkgFile = path.join(dir, 'package.json');
  const lockFile = path.join(dir, 'package-lock.json');
  test(`${pkgFile || 'package.json'} pins a patched minimatch`, () => {
    const pkg = read(pkgFile);
    assert.ok(pkg.overrides && pkg.overrides.minimatch, 'overrides.minimatch missing');
    assert.ok(major(pkg.overrides.minimatch) >= 11);
  });
  test(`${lockFile} has no vulnerable minimatch or qs`, { skip: !fs.existsSync(path.join(ROOT, lockFile)) }, () => {
    const lock = read(lockFile);
    for (const [k, v] of Object.entries(lock.packages || {})) {
      if (/(^|\/)minimatch$/.test(k) && major(v.version) >= 7) {
        const [a, b, c] = v.version.split('.').map(Number);
        assert.ok(a > 11 || (a === 11 && (b > 0 || c >= 8)), `${k} ${v.version} is vulnerable`);
      }
      if (/(^|\/)qs$/.test(k)) {
        const [a, b, c] = v.version.split('.').map(Number);
        assert.ok(a > 6 || (a === 6 && (b > 16 || (b === 16 && c >= 1))), `${k} ${v.version} is vulnerable`);
      }
    }
  });
}
