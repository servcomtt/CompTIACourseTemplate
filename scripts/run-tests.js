'use strict';
// Cross-platform test runner (--test-force-exit: the importer test keeps background handles open). Node does not expand globs passed to `node --test`,
// so list test files with fs and pass them explicitly.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else if (e.name.endsWith('.test.js')) out.push(p);
  }
  return out;
}

const files = walk(path.join(root, 'tests'), [])
  .concat(path.join(root, 'question-importer', 'tests', 'importer-server.test.js'))
  .map((f) => path.relative(root, f))
  .sort();

const res = spawnSync(process.execPath, ['--test', '--test-force-exit', ...process.argv.slice(2), ...files], { cwd: root, stdio: 'inherit' });
process.exit(res.status === null ? 1 : res.status);
