'use strict';
// Engine files must match the CourseTemplate version this course was synced from (template.manifest.json).
// If this fails, an engine file was edited inside a course: make the change in CourseTemplate, run
// `node scripts/sync-template.js --write-manifest` there, then sync it into every course.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const lib = require('../scripts/template-lib');

const root = path.join(__dirname, '..');
const manifest = lib.readManifest(root);
const course = require('../course.config.js');

test('template.manifest.json exists and matches course.config.js templateVersion', () => {
  assert.ok(manifest, 'template.manifest.json missing (sync from CourseTemplate)');
  assert.equal(course.templateVersion, manifest.version);
});

test('engine files match the template version (no local edits to shared code)', () => {
  const drift = [];
  for (const [f, h] of Object.entries(manifest.files)) {
    let cur;
    try { cur = lib.hashFile(root, f); } catch { drift.push(`${f}: missing`); continue; }
    if (cur !== h) drift.push(`${f}: changed`);
  }
  assert.deepEqual(drift, [], 'engine drift; change these in CourseTemplate and re-sync');
});
