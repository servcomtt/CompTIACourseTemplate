'use strict';
// template-v12: safe storage and saved-state defaults (content/study-spa/index.html).
// Regressions: with storage blocked (Safari private mode, enterprise policy, sandboxed iframe) or a corrupt saved value,
// `JSON.parse(localStorage.getItem(...))` threw at top level and the engine never ran; a full store made saveState() throw
// mid-navigation; Reset Progress dropped topicsSeen/topicCurrent/chTab/completed so chapters threw until a reload.
// Behaviour was also checked in headless Chromium (blocked storage, corrupt value, quota, reset then navigate).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const region = (() => {
  const a = html.indexOf('/* V12-STORE-BEGIN'), b = html.indexOf('/* V12-STORE-END */');
  assert.ok(a > 0 && b > a, 'V12-STORE region present');
  return html.slice(a, b);
})();
function fnSource(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' missing');
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}
// Values built inside the vm have another realm's prototypes: compare them as JSON.
const plain = v => JSON.parse(JSON.stringify(v));
const L = (() => { const c = vm.createContext({}); vm.runInContext(region + '\nthis.L = { sbCreateStore, normalizeState, sbPruneState };', c); return c.L; })();

function fakeStorage(init, opts = {}) {
  const m = new Map(Object.entries(init || {}));
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      if (opts.quotaOver != null && String(v).length > opts.quotaOver) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; }
      m.set(k, String(v));
    },
    removeItem: k => m.delete(k),
    dump: () => Object.fromEntries(m),
  };
}

test('blocked storage: reads return defaults, writes fall back to memory, nothing throws', () => {
  const s = L.sbCreateStore(() => { throw new Error('SecurityError'); });
  assert.equal(s.available, false);
  assert.deepEqual(plain(s.get('k', { a: 1 })), { a: 1 });
  assert.equal(s.set('k', { b: 2 }), false, 'not persisted');
  assert.deepEqual(plain(s.get('k', null)), { b: 2 }, 'kept in memory for this visit');
  assert.equal(s.getRaw('missing'), null);
  assert.doesNotThrow(() => s.remove('k'));
});

test('corrupt JSON returns the default and the raw value is backed up under <key>_corrupt', () => {
  const st = fakeStorage({ p_state: '{bad json' });
  const s = L.sbCreateStore(() => st);
  assert.equal(s.available, true);
  assert.deepEqual(plain(s.get('p_state', {})), {});
  assert.equal(st.dump().p_state_corrupt, '{bad json');
});

test('quota errors are reported, not thrown', () => {
  const st = fakeStorage({}, { quotaOver: 20 });
  const s = L.sbCreateStore(() => st);
  assert.equal(s.set('small', 1), true);
  assert.equal(s.set('big', 'x'.repeat(50)), false);
  assert.equal(s.isQuota(s.lastError), true);
  assert.equal(s.isQuota(new Error('other')), false);
});

test('normalizeState fills every key the engine reads; sbPruneState drops per-answer history only', () => {
  const s = L.normalizeState({});
  for (const k of ['progress', 'notes', 'fcIndex', 'quizIndex', 'quizAnswered', 'topicsSeen', 'topicCurrent', 'chTab', 'quizScore', 'quizCorrect', 'quizAttempted', 'quizPerAnswer']) assert.deepEqual(plain(s[k]), {}, k);
  assert.equal(s.lastLearnCh, null);
  assert.deepEqual(plain(s.completed), []);
  assert.deepEqual(plain(L.normalizeState(null).progress), {}, 'null from storage');
  assert.deepEqual(plain(L.normalizeState([1]).progress), {}, 'arrays are not state');
  const kept = L.normalizeState({ progress: { ch1: 40 }, completed: ['ch1'], lastLearnCh: 'ch2' });
  assert.deepEqual(plain([kept.progress, kept.completed, kept.lastLearnCh]), [{ ch1: 40 }, ['ch1'], 'ch2']);
  const full = L.normalizeState({ quizPerAnswer: { ch1: { 0: 2 } }, quizScore: { ch1: 80 } });
  assert.equal(L.sbPruneState(full), true);
  assert.deepEqual(plain(full.quizPerAnswer), {});
  assert.deepEqual(plain(full.quizScore), { ch1: 80 });
  assert.equal(L.sbPruneState(full), false, 'nothing left to prune');
});

test('the page loads and saves state through sbStore', () => {
  const load = html.indexOf("let state = normalizeState(sbStore.get(COURSE.storagePrefix + '_state', {}));");
  assert.ok(load > 0);
  assert.match(html, /const sbStore = sbCreateStore\(\(\) => window\.localStorage\);/);
  assert.match(html, /if \(!sbStore\.available\) sbNotice\('unavailable', "Progress can't be saved in this browser\."\);/);
  const save = fnSource('saveState');
  assert.match(save, /sbStore\.set\(key, state\)/);
  assert.match(save, /sbStore\.isQuota\(sbStore\.lastError\)[\s\S]*sbPruneState\(state\)/, 'quota: prune, then retry');
  assert.doesNotMatch(save, /localStorage/);
  assert.match(fnSource('sbNotice'), /sbNoticeShown\.has\(id\)\) return/, 'each notice shows once');
  assert.match(fnSource('sbNotice'), /setAttribute\('role', 'status'\)/, 'non-blocking status, not alert()');
  // Other engine reads/writes go through the store as well.
  assert.match(fnSource('loadSettings'), /sbStore\.get\(SETTINGS_KEY/);
  assert.match(fnSource('saveSettings'), /sbStore\.set\(SETTINGS_KEY, s\)/);
  assert.match(fnSource('pqLoadHistory'), /sbStore\.get\(PQ_STATS_KEY/);
  assert.match(fnSource('pqRecordStats'), /sbStore\.set\(PQ_STATS_KEY, st\)/);
  assert.match(fnSource('toggleSidebar'), /sbStore\.setRaw\('sidebarCollapsed'/);
});

test('saveState: quota prunes per-answer history once; blocked storage shows the notice', () => {
  const notices = [];
  const run = (storage) => {
    const c = vm.createContext({ COURSE: { storagePrefix: 'p' }, notices, window: {} });
    vm.runInContext(region + '\nconst sbStore = sbCreateStore(() => storageImpl);\nfunction sbNotice(id, t) { notices.push(id); }\n' + fnSource('saveState') + '\nthis.saveState = saveState; this.setState = s => { state = s; }; this.getState = () => state;',
      Object.assign(c, { storageImpl: storage, state: null }));
    return c;
  };
  const st = fakeStorage({}, { quotaOver: 300 });
  const c = run(st);
  vm.runInContext("state = normalizeState({ quizPerAnswer: { ch1: { 0: 1, 1: 2, 2: 3, 3: 0, 4: 1, 5: 2, 6: 1, 7: 2, 8: 3, 9: 0, 10: 1, 11: 2, 12: 3, 13: 0, 14: 1 } } })", c);
  assert.equal(vm.runInContext('saveState()', c), true, 'saved after pruning');
  assert.deepEqual(notices, ['quota-pruned']);
  assert.ok(JSON.parse(st.dump().p_state).quizPerAnswer, 'saved state still has the key');
  notices.length = 0;
  const c2 = vm.createContext({ COURSE: { storagePrefix: 'p' }, notices });
  vm.runInContext(region + '\nconst sbStore = sbCreateStore(() => { throw new Error("blocked"); });\nfunction sbNotice(id) { notices.push(id); }\nlet state = normalizeState({});\n' + fnSource('saveState') + '\nthis.r = saveState();', c2);
  assert.equal(c2.r, false);
  assert.deepEqual(notices, ['unavailable']);
});

test('Reset Progress keeps every state key, so chapters still navigate before a reload', () => {
  assert.match(fnSource('resetProgress'), /state = normalizeState\(\{\}\)/);
  const el = () => null;
  const ctx = vm.createContext({
    confirm: () => true, saveState() {}, updateProgressUI() {},
    document: { querySelectorAll: () => [], getElementById: el },
    CH_TOPIC_COUNTS: { ch1: 3 }, state: { progress: { ch1: 50 } },
  });
  vm.runInContext(region + '\n' + ['resetProgress', 'showTopic', 'nextTopic', 'prevTopic', 'initTopicDots'].map(fnSource).join('\n'), ctx);
  vm.runInContext('resetProgress(); nextTopic("ch1"); nextTopic("ch1"); prevTopic("ch1");', ctx);
  assert.equal(ctx.state.topicCurrent.ch1, 1);
  assert.deepEqual(plain(ctx.state.topicsSeen.ch1), [1, 2]);
  assert.deepEqual(plain(ctx.state.progress), { ch1: 66 });
});
