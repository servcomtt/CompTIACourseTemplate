'use strict';
// template-v13: scripts/build-dist.js (the GitHub Pages build). Skips when esbuild or sharp is not installed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const has = (m) => { try { require.resolve(m, { paths: [ROOT] }); return true; } catch { return false; } };

test('build-dist writes a minified, split, cache-busted site that keeps every reference', { skip: !(has('esbuild') && has('sharp')) && 'esbuild/sharp not installed' }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-dist-'));
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-dist.js'), '--out', out], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.equal(fs.readFileSync(path.join(out, '404.html'), 'utf8'), html, '404.html is a copy of index.html');
    // No large inline script or engine stylesheet is left in the page.
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.ok(m[1].length < 2048, 'large inline script left in index.html');
    assert.ok(!/<style>/.test(html), 'engine <style> block left in index.html');
    assert.ok(!/@@BEGIN|@@END/.test(html), 'generated-region markers shipped');
    // Every local script and stylesheet exists and carries the hash of its content.
    const crypto = require('node:crypto');
    const refs = [...html.matchAll(/(?:src|href)="([\w.-]+\.(?:js|css))\?v=([0-9a-f]+)"/g)];
    assert.ok(refs.some(([, f]) => f === 'course-data.js') && refs.some(([, f]) => f === 'app.css'), 'course-data.js or app.css missing');
    for (const [, f, v] of refs) {
      const buf = fs.readFileSync(path.join(out, f));
      assert.equal(crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10), v, `stale ?v= for ${f}`);
    }
    // The site holds only the allowlist (plus the generated files and the old-path redirect).
    for (const f of fs.readdirSync(out)) assert.ok(!/private|materials|\.pdf$|\.db$|^\.env/i.test(f), `unexpected ${f}`);
    // Every image a page or script references exists.
    const text = fs.readdirSync(out).filter((f) => /\.(js|html|css)$/.test(f)).map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
    for (const m of text.matchAll(/(?:quiz_images|topic_images)\/[\w./-]+\.(?:png|jpe?g|gif|webp|svg)/g)) {
      assert.ok(fs.existsSync(path.join(out, m[0])), `missing image ${m[0]}`);
    }
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
