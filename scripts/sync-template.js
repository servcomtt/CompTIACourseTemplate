#!/usr/bin/env node
'use strict';
/**
 * sync-template.js — copy the shared engine from CourseTemplate into a course, or refresh the template manifest.
 *
 *   node scripts/sync-template.js --write-manifest           (in CourseTemplate) record engine hashes for this version
 *   node scripts/sync-template.js <course-dir>               dry run: list what would change in the course
 *   node scripts/sync-template.js <course-dir> --apply       copy engine files, merge package.json, rebuild content
 *   add --force to apply over uncommitted engine changes in the course's git working tree
 *
 * Never written in a course: course.config.js (except its templateVersion line), content/src/, content/private/,
 * content/study-spa/quiz_data_full.js, quiz_images/, content/question-bank/, materials/, tests/course/,
 * scripts/import-private-qa.py, README.md, CLAUDE.md, other docs, db/*.db. Engine files the course has but the
 * template does not are reported and left alone.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./template-lib');

const TEMPLATE = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const die = (m) => { console.error('sync-template: ' + m); process.exit(1); };

function templateVersion() {
  const m = /templateVersion:\s*'([^']+)'/.exec(fs.readFileSync(path.join(TEMPLATE, 'course.config.js'), 'utf8'));
  if (!m) die('course.config.js in the template has no templateVersion');
  return m[1];
}

function writeManifest() {
  const files = lib.engineFiles(TEMPLATE);
  const manifest = { version: templateVersion(), generated: new Date().toISOString().slice(0, 10), files: {} };
  for (const f of files) manifest.files[f] = lib.hashFile(TEMPLATE, f);
  fs.writeFileSync(path.join(TEMPLATE, 'template.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`template.manifest.json: ${files.length} engine files, version ${manifest.version}`);
}

function lineDelta(a, b) {
  const A = a.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  const B = b.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  const sa = new Set(A), sb = new Set(B);
  return { removed: A.filter((l) => !sb.has(l)).length, added: B.filter((l) => !sa.has(l)).length };
}

function gitDirty(course, files) {
  if (!fs.existsSync(path.join(course, '.git'))) return [];
  const r = spawnSync('git', ['status', '--porcelain', '--', ...files], { cwd: course, encoding: 'utf8' });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').filter(Boolean);
}

function sync(courseArg) {
  const course = path.resolve(courseArg);
  if (course === TEMPLATE) die('point it at a course folder, not at the template');
  if (!fs.existsSync(path.join(course, 'course.config.js'))) die(`${course} has no course.config.js; write it first (copy the template's and edit it)`);
  if (!fs.existsSync(path.join(course, 'content', 'src', 'meta.js'))) die(`${course} has no content/src/meta.js; convert its content first`);
  const manifest = lib.readManifest(TEMPLATE);
  if (!manifest) die('template.manifest.json missing; run --write-manifest in the template first');
  const apply = flag('--apply');

  const tFiles = lib.engineFiles(TEMPLATE);
  const cFiles = new Set(lib.engineFiles(course));
  const plan = { add: [], change: [], same: [], extra: [] };
  for (const f of tFiles) {
    const src = fs.readFileSync(path.join(TEMPLATE, f));
    if (!cFiles.has(f)) { plan.add.push(f); continue; }
    const dst = fs.readFileSync(path.join(course, f));
    if (lib.normalize(f, src).equals(lib.normalize(f, dst))) plan.same.push(f);
    else plan.change.push([f, lineDelta(dst, src)]);
  }
  for (const f of cFiles) if (!tFiles.includes(f)) plan.extra.push(f);

  const tPkg = JSON.parse(fs.readFileSync(path.join(TEMPLATE, 'package.json'), 'utf8'));
  const cPkgPath = path.join(course, 'package.json');
  const cPkg = fs.existsSync(cPkgPath) ? JSON.parse(fs.readFileSync(cPkgPath, 'utf8')) : { name: path.basename(course).toLowerCase(), version: '1.0.0', private: true };
  const pkgChanged = lib.PACKAGE_KEYS.some((k) => JSON.stringify(cPkg[k]) !== JSON.stringify(tPkg[k]));

  console.log(`Template ${manifest.version} -> ${course}`);
  console.log(`  unchanged: ${plan.same.length}`);
  console.log(`  add (${plan.add.length}):`); plan.add.forEach((f) => console.log('    + ' + f));
  console.log(`  update (${plan.change.length}):`); plan.change.forEach(([f, d]) => console.log(`    ~ ${f}  (-${d.removed} +${d.added} lines)`));
  console.log(`  course-only engine-area files, left alone (${plan.extra.length}):`); plan.extra.forEach((f) => console.log('    ? ' + f));
  const retire = lib.RETIRED.filter((f) => fs.existsSync(path.join(course, f)));
  console.log(`  retired, removed from the course (${retire.length}):`); retire.forEach((f) => console.log('    - ' + f));
  console.log(`  package.json: ${pkgChanged ? 'merge scripts/engines/dependencies from template' : 'unchanged'}`);
  if (!apply) { console.log('\nDry run. Re-run with --apply to write these changes.'); return; }

  const dirty = gitDirty(course, plan.change.map(([f]) => f));
  if (dirty.length && !flag('--force')) die('uncommitted changes in engine files (commit or stash them, or use --force):\n' + dirty.join('\n'));

  for (const f of [...plan.add, ...plan.change.map(([f]) => f)]) {
    const dst = path.join(course, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATE, f), dst);
  }
  for (const f of retire) fs.unlinkSync(path.join(course, f));
  if (pkgChanged) {
    for (const k of lib.PACKAGE_KEYS) if (tPkg[k] !== undefined) cPkg[k] = tPkg[k]; else delete cPkg[k];
    fs.writeFileSync(cPkgPath, JSON.stringify(cPkg, null, 2) + '\n');
  }
  fs.copyFileSync(path.join(TEMPLATE, 'template.manifest.json'), path.join(course, 'template.manifest.json'));
  const cfgPath = path.join(course, 'course.config.js');
  const cfg = fs.readFileSync(cfgPath, 'utf8');
  fs.writeFileSync(cfgPath, cfg.replace(/templateVersion:\s*'[^']*'/, `templateVersion: '${manifest.version}'`));

  console.log('\nRebuilding course content into the new engine files…');
  const r = spawnSync(process.execPath, [path.join('scripts', 'build-content.js')], { cwd: course, stdio: 'inherit' });
  if (r.status !== 0) die('build-content.js failed in the course; fix it before committing');
  console.log('Done. Next: npm run check:question-sync && npm test in the course, review the diff, commit.');
}

if (flag('--write-manifest')) writeManifest();
else if (args[0] && !args[0].startsWith('--')) sync(args[0]);
else die('usage: sync-template.js <course-dir> [--apply] [--force] | --write-manifest');
