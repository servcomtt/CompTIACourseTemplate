#!/usr/bin/env node
'use strict';
/**
 * Build the static site (GitHub Pages) into dist/ (template-v13).
 *
 *   node scripts/build-dist.js [--out dist] [--no-optimize]
 *
 * 1. Assemble: copy an explicit allowlist of study-app files (never content/private, materials, databases).
 * 2. Optimize (skipped with --no-optimize, or when esbuild/sharp are not installed):
 *    - index.html: the generated course data (@@BEGIN/@@END JS regions) moves to course-data.js, the engine's inline
 *      scripts to app-N.js and its styles to app.css. All are minified and referenced with a content hash (?v=), so a
 *      returning learner re-downloads only what changed, and the browser caches engine and content separately.
 *    - The data scripts (quiz_data*.js, explanations.js, labs.js, question_images.js, db-client.js) are minified.
 *    - PNG/JPEG/GIF lesson and question images become WebP (max 1600 px wide) when that saves at least 15 %;
 *      every reference in the site is rewritten. SVG files are left as they are.
 * Source files are never changed: the repository keeps the readable originals.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const SPA = path.join(ROOT, 'content', 'study-spa');
const args = process.argv.slice(2);
const OUT = path.resolve(ROOT, args.includes('--out') ? args[args.indexOf('--out') + 1] : 'dist');
const OPTIMIZE = !args.includes('--no-optimize');

const FILES = ['index.html', 'db-client.js', 'explanations.js', 'labs.js', 'quiz_data.js', 'quiz_data_full.js', 'question_images.js'];
const DIRS = ['assets', 'quiz_images', 'topic_images'];
const IMG_RE = /\.(png|jpe?g|gif)$/i;
const MAX_WIDTH = 1600;

const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

function dirSize(dir) { return walk(dir).reduce((n, f) => n + fs.statSync(f).size, 0); }

function assemble() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of FILES) fs.copyFileSync(path.join(SPA, f), path.join(OUT, f));
  for (const d of DIRS) if (fs.existsSync(path.join(SPA, d))) copyDir(path.join(SPA, d), path.join(OUT, d));
  // Old Study Buddy apps published the SPA at /content/study-spa/; keep those links working.
  fs.mkdirSync(path.join(OUT, 'content', 'study-spa'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'content', 'study-spa', 'index.html'), [
    '<!doctype html><meta charset="utf-8"><title>Moved</title><meta http-equiv="refresh" content="0; url=../../">',
    '<script>location.replace("../../" + location.search + location.hash)</script>',
    '<p><a href="../../">This page has moved. Open the study app.</a></p>', ''].join('\n'));
  if (fs.existsSync(path.join(ROOT, 'CNAME'))) fs.copyFileSync(path.join(ROOT, 'CNAME'), path.join(OUT, 'CNAME'));
}

function load(name) { try { return require(name); } catch { return null; } }

/** Classic-script minify: whitespace + syntax only, so top-level names (shared between scripts) are kept. */
function minifyJs(esbuild, code) {
  return esbuild.transformSync(code, { loader: 'js', minifyWhitespace: true, minifySyntax: true, legalComments: 'none', charset: 'utf8' }).code;
}

/** Split index.html: course data, engine scripts and styles become separate hashed files. */
function splitIndex(esbuild) {
  const file = path.join(OUT, 'index.html');
  let html = fs.readFileSync(file, 'utf8');
  let n = 0;
  const data = [];
  const write = (base, ext, code) => {
    const name = `${base}.${ext}`;
    fs.writeFileSync(path.join(OUT, name), code);
    return `${name}?v=${hash(code)}`;
  };
  // Engine styles: one stylesheet (the small course-theme block stays inline so the course colours apply at once).
  const styles = [];
  html = html.replace(/<style(?![^>]*\bid=)[^>]*>([\s\S]*?)<\/style>\n?/g, (m, css) => { styles.push(css); return styles.length === 1 ? '<!--@@APP_CSS@@-->' : ''; });
  if (styles.length) {
    const css = esbuild.transformSync(styles.join('\n'), { loader: 'css', minify: true, legalComments: 'none', charset: 'utf8' }).code;
    html = html.replace('<!--@@APP_CSS@@-->', `<link rel="stylesheet" href="${write('app', 'css', css)}">`);
  }
  // Inline scripts larger than 2 KB move out in place (same order, so execution order is unchanged).
  html = html.replace(/<script>([\s\S]*?)<\/script>/g, (m, code) => {
    if (code.length < 2048) return m;
    n += 1;
    // Generated course data regions go to course-data.js, loaded just before the engine block that held them.
    const regions = [];
    const engine = code.replace(/\/\*@@BEGIN (\w+)@@\*\/([\s\S]*?)\/\*@@END \1@@\*\//g, (r, name, body) => { regions.push(body); return ''; });
    let tags = '';
    if (regions.length) { data.push(...regions); tags += '<!--@@COURSE_DATA@@-->'; }
    tags += `<script src="${write(`app-${n}`, 'js', minifyJs(esbuild, engine))}"></script>`;
    return tags;
  });
  if (data.length) {
    const src = write('course-data', 'js', minifyJs(esbuild, data.join('\n;\n')));
    html = html.replace('<!--@@COURSE_DATA@@-->', `<script src="${src}"></script>`).replace(/<!--@@COURSE_DATA@@-->/g, '');
  }
  // HTML comments (notes for maintainers and the generated-region markers) are not shipped; small inline scripts
  // are kept as they are.
  html = html.split(/(<script[\s\S]*?<\/script>)/).map((part, i) => (i % 2 ? part : part.replace(/<!--[\s\S]*?-->/g, ''))).join('');
  html = html.replace(/\n\s*\n+/g, '\n');
  fs.writeFileSync(file, html);
}

function minifyData(esbuild) {
  let html = fs.readFileSync(path.join(OUT, 'index.html'), 'utf8');
  for (const f of FILES.filter((x) => x.endsWith('.js'))) {
    const p = path.join(OUT, f);
    const code = minifyJs(esbuild, fs.readFileSync(p, 'utf8'));
    fs.writeFileSync(p, code);
    html = html.replace(new RegExp(`(src="${f.replace(/\./g, '\\.')})(\\?v=[0-9a-f]+)?"`), `$1?v=${hash(code)}"`);
  }
  fs.writeFileSync(path.join(OUT, 'index.html'), html);
}

async function images(sharp) {
  const map = new Map();
  for (const d of DIRS.filter((x) => x !== 'assets')) {
    const dir = path.join(OUT, d);
    if (!fs.existsSync(dir)) continue;
    for (const f of walk(dir).filter((x) => IMG_RE.test(x))) {
      const before = fs.statSync(f).size;
      const img = sharp(f, { animated: true });
      const meta = await img.metadata();
      if ((meta.pages || 1) > 1) continue; // keep animated GIFs
      const buf = await img.resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality: 85, effort: 5 }).toBuffer();
      if (buf.length > before * 0.85) continue;
      const out = f.replace(IMG_RE, '.webp');
      if (fs.existsSync(out)) continue;
      fs.writeFileSync(out, buf);
      fs.unlinkSync(f);
      map.set(path.relative(OUT, f).split(path.sep).join('/'), path.relative(OUT, out).split(path.sep).join('/'));
    }
  }
  if (!map.size) return 0;
  // Rewrite every reference (paths are relative to the site root in lessons, question images and data).
  const keys = [...map.keys()].sort((a, b) => b.length - a.length);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(keys.map(esc).join('|'), 'g');
  for (const f of walk(OUT).filter((x) => /\.(html|js|css|json)$/.test(x))) {
    const t = fs.readFileSync(f, 'utf8');
    const u = t.replace(re, (k) => map.get(k));
    if (u !== t) fs.writeFileSync(f, u);
  }
  return map.size;
}

function refreshHashes() {
  // Image rewrites change the text of already-hashed files: re-hash every local script and stylesheet reference.
  const file = path.join(OUT, 'index.html');
  const html = fs.readFileSync(file, 'utf8').replace(/((?:src|href)=")([\w.-]+\.(?:js|css))\?v=[0-9a-f]+"/g,
    (m, a, name) => (fs.existsSync(path.join(OUT, name)) ? `${a}${name}?v=${hash(fs.readFileSync(path.join(OUT, name)))}"` : m));
  fs.writeFileSync(file, html);
}

async function main() {
  const before = FILES.reduce((s, f) => s + fs.statSync(path.join(SPA, f)).size, 0)
    + DIRS.reduce((s, d) => s + (fs.existsSync(path.join(SPA, d)) ? dirSize(path.join(SPA, d)) : 0), 0);
  assemble();
  const esbuild = OPTIMIZE ? load('esbuild') : null;
  const sharp = OPTIMIZE ? load('sharp') : null;
  if (OPTIMIZE && (!esbuild || !sharp)) console.warn('build-dist: esbuild or sharp not installed (npm ci); writing an unoptimized site.');
  if (esbuild) { splitIndex(esbuild); minifyData(esbuild); }
  const converted = sharp ? await images(sharp) : 0;
  if (esbuild) refreshHashes();
  fs.copyFileSync(path.join(OUT, 'index.html'), path.join(OUT, '404.html'));
  const after = dirSize(OUT);
  console.log(`build-dist: ${path.relative(ROOT, OUT)} ${kb(after)} (source ${kb(before)}), ${converted} images converted to WebP.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
