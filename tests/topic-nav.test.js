'use strict';
// template-v16: topic navigation inside a chapter's Topics tab (content/study-spa/index.html, scripts/build-content.js).
// Learners found the old small "← Previous / Next Topic" buttons and 11px dots hard to spot. Each chapter now has a
// jump row (Previous, a "Go to topic" list, Next), numbered topic buttons, and a bottom bar whose buttons name the
// previous and next topic, with a "3 / 8" position. Arrow keys move between topics on the Topics tab.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'content', 'study-spa', 'index.html'), 'utf8');
const meta = require(path.join(root, 'content', 'src', 'meta.js'));
function fnSource(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' missing');
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}
const plainTitle = s => String(s).replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

test('every chapter has the jump row, a topic list with every title, and a labelled previous/next bar', () => {
  for (const c of meta.chapters) {
    const d = require(path.join(root, 'content', 'src', c.id + '.js'));
    const id = c.id, n = d.topics.length;
    assert.ok(html.includes(`id="tp-prevtop-${id}" onclick="prevTopic('${id}', 'top')"`), id + ' top previous');
    assert.ok(html.includes(`id="tp-nexttop-${id}" onclick="nextTopic('${id}', 'top')"`), id + ' top next');
    assert.ok(html.includes(`<label class="topic-jump-label" for="tp-jump-${id}">Go to topic</label>`), id + ' select label');
    d.topics.forEach((t, k) => assert.ok(html.includes(`<option value="${k}">${k + 1}. ${esc(plainTitle(t.title))}</option>`), `${id} option ${k}`));
    assert.ok(html.includes(`id="tp-prev-${id}" onclick="prevTopic('${id}', 'bottom')" disabled>`), id + ' bottom previous');
    assert.ok(html.includes(`id="tp-next-${id}" onclick="nextTopic('${id}', 'bottom')"`), id + ' bottom next');
    assert.ok(html.includes(`id="tp-pos-${id}" aria-hidden="true">1 / ${n}</span>`), id + ' position');
    if (n > 1) assert.ok(html.includes(`id="tp-next-title-${id}">2. ${esc(plainTitle(d.topics[1].title))}</span>`), id + ' next title');
    assert.ok(html.includes(`id="tp-live-${id}" aria-live="polite"`), id + ' live region');
  }
  assert.match(html, /\.topic-nav-bar \{ display: grid;/);
  assert.match(html, /\.topic-dot\.seen::after \{ content: '✓'/, 'covered topics show a check mark, not only a colour');
  assert.match(html, /\.topic-dot\.active \{[^}]*text-decoration: underline/, 'current topic is underlined, not only coloured');
});

function makeEls() {
  const els = {};
  const el = id => (els[id] = els[id] || {
    id, textContent: '', disabled: false, value: '', attrs: {}, classes: new Set(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    classList: { toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, _s: null },
  });
  return { els, get: id => { const e = el(id); e.classList._s = e.classes; return e; } };
}

test('the bar names the neighbouring topics and turns into "continue to Scenarios" on the last topic', () => {
  const { els, get } = makeEls();
  const ctx = vm.createContext({ document: { getElementById: get }, TOPICS: { ch1: [{ title: 'Alpha &amp; <em>Beta</em>' }, { title: 'Gamma' }, { title: 'Delta' }] } });
  vm.runInContext(fnSource('sbTopicTitle') + '\n' + fnSource('sbTopicNavUpdate'), ctx);
  vm.runInContext('sbTopicNavUpdate("ch1", 1, 3)', ctx);
  assert.equal(els['tp-prev-title-ch1'].textContent, '1. Alpha & Beta');
  assert.equal(els['tp-next-title-ch1'].textContent, '3. Delta');
  assert.equal(els['tp-pos-ch1'].textContent, '2 / 3');
  assert.equal(els['tp-jump-ch1'].value, '1');
  assert.equal(els['tp-prev-ch1'].disabled, false);
  assert.equal(els['tp-next-ch1'].attrs['aria-label'], 'Next topic: Delta');
  vm.runInContext('sbTopicNavUpdate("ch1", 2, 3)', ctx);
  assert.equal(els['tp-next-ch1'].disabled, false, 'Next stays usable on the last topic');
  assert.ok(els['tp-next-ch1'].classes.has('is-finish'));
  assert.equal(els['tp-next-dir-ch1'].textContent, '✓ All topics covered');
  assert.equal(els['tp-nexttop-ch1'].disabled, true);
  vm.runInContext('sbTopicNavUpdate("ch1", 0, 3)', ctx);
  assert.equal(els['tp-prev-ch1'].disabled, true);
  assert.equal(els['tp-prev-title-ch1'].textContent, 'This is the first topic');
});

test('Next on the last topic opens the Scenarios tab from the bottom bar only', () => {
  const calls = [];
  const ctx = vm.createContext({
    CH_TOPIC_COUNTS: { ch1: 2 }, state: { topicCurrent: { ch1: 1 } },
    showTopic(ch, i) { calls.push(['topic', i]); }, showChTab(ch, i) { calls.push(['tab', i]); },
    document: { getElementById: () => null },
  });
  vm.runInContext(fnSource('nextTopic') + '\n' + fnSource('prevTopic'), ctx);
  vm.runInContext('nextTopic("ch1"); nextTopic("ch1", "top"); nextTopic("ch1", "key")', ctx);
  assert.deepEqual(calls, [], 'no move past the last topic');
  vm.runInContext('nextTopic("ch1", "bottom")', ctx);
  assert.deepEqual(calls, [['tab', 1]]);
  vm.runInContext('prevTopic("ch1")', ctx);
  assert.deepEqual(calls[1], ['topic', 0]);
});

test('arrow keys move between topics only on the Topics tab and never while typing or in a dialog', () => {
  const m = html.match(/document\.addEventListener\('keydown', e => \{\n  if \(\(e\.key !== 'ArrowLeft' && e\.key !== 'ArrowRight'\)[\s\S]*?\n\}\);/);
  assert.ok(m, 'arrow-key handler present');
  const src = m[0];
  assert.match(src, /tag === 'input' \|\| tag === 'textarea' \|\| tag === 'select'/);
  assert.match(src, /searchUi\.isOpen/);
  assert.match(src, /\.ch-tab-panel\.active\[id\^="chp-"\]\[id\$="-0"\]/);
});
