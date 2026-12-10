'use strict';
const meta = require('../content/src/meta.js');
// Colour-contrast guard (content/study-spa/index.html). axe-core 4.10 found 220 failing elements (sidebar muted text 3.2-3.9:1,
// brand blue on its own tint 3.95-4.1:1, orange/cyan/amber domain text 2.2-3.1:1, red badge 3.3:1). They were fixed with theme-aware
// text variables; this test scans every CSS rule that sets both a colour and a solid/translucent background and fails below 4.5:1.
// Only the default theme is checked here (the :root variables); dark and high-contrast themes redefine the variables.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'content', 'study-spa', 'index.html'), 'utf8');
const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>', html.indexOf('<style>'))).replace(/\/\*[\s\S]*?\*\//g, '');

const vars = {};
const rootBlock = css.match(/:root\s*\{([^}]*)\}/)[1];
for (const m of rootBlock.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})/g)) vars[m[1]] = m[2];

function parse(v) {
  v = String(v).trim().toLowerCase();
  let m = v.match(/^var\(--([a-z0-9-]+)\)$/);
  if (m) return vars[m[1]] ? parse(vars[m[1]]) : null;
  m = v.match(/^#([0-9a-f]{6})$/);
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)).concat(1);
  m = v.match(/^#([0-9a-f]{3})$/);
  if (m) return [...m[1]].map(c => parseInt(c + c, 16)).concat(1);
  m = v.match(/^rgba?\(([^)]*)\)$/);
  if (m) { const p = m[1].split(',').map(x => parseFloat(x)); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; }
  return null;
}
const over = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
const lum = c => { const v = c.slice(0, 3).map(x => x / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Rules that cannot be judged from CSS alone or are exempt: translucent fills over gradients/images (checked in the browser),
// and disabled/locked controls (WCAG exempts inactive components). The chapter 6 Python code-lab (.ide-*) is rendered, so it is checked.
const SKIP = [
  /^\.ide-lab-counter$/, /\.ch-step\.locked/, /^#settings-cog-btn:hover$/, /^\.nav-sub-item(:hover|\.active)$/, /\.notes-page-hero \.back-btn$/,
  /^\.resume-card-btn$/, /\.pq-timer-wrap\b.*\.danger$/,
];
const rows = [];
for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const sel = m[1].trim().replace(/\s+/g, ' ');
  if (sel.startsWith('@') || sel.includes('body.theme-') || SKIP.some(re => re.test(sel))) continue;
  const col = m[2].match(/(?<![-a-z])color:\s*([^;]+)/), bg = m[2].match(/background(?:-color)?:\s*([^;]+)/);
  if (!col || !bg) continue;
  const f = parse(col[1]), b = parse(bg[1].trim().split(/\s+(?=[a-z#])/)[0]);
  if (!f || !b || /gradient/.test(bg[1])) continue;
  const base = /sidebar/.test(sel) ? parse('#1e2a3a') : [255, 255, 255, 1];
  const bb = over(b, base);
  rows.push({ sel, r: ratio(over(f, bb), bb) });
}

test('stylesheet colour pairs (default theme) meet WCAG AA 4.5:1', () => {
  assert.ok(rows.length > 40, 'scan found the colour/background rules (' + rows.length + ')');
  const bad = rows.filter(x => x.r < 4.5).map(x => `${x.sel}: ${x.r.toFixed(2)}:1`);
  assert.deepEqual(bad, [], 'low-contrast pairs:\n  ' + bad.join('\n  '));
});

test('theme-aware text variables exist and dark/high-contrast themes restore the plain brand colours', () => {
  for (const v of ['primary-text', 'accent-text', 'danger-text', 'warning-text']) assert.ok(vars[v], '--' + v);
  // Each text colour sits on a tint of its brand hue (not of itself): at most 12% for blue, green and red, 15% for amber (see the CSS).
  for (const [text, brand, alpha] of [['primary-text', 'primary', 0.12], ['accent-text', 'accent', 0.12], ['danger-text', 'danger', 0.12], ['warning-text', 'warning', 0.15]]) {
    const white = [255, 255, 255, 1], tint = over([...parse(vars[brand]).slice(0, 3), alpha], white);
    assert.ok(ratio(parse(vars[text]), white) >= 4.5, '--' + text + ' on white');
    assert.ok(ratio(parse(vars[text]), tint) >= 4.5, '--' + text + ' on a ' + alpha * 100 + '% tint of --' + brand);
  }
  // Domain text colours for dark/contrast themes are generated per course (build-content.js domainThemeCss).
  for (const d of meta.domains.filter((x) => x.text)) assert.ok(html.includes(`--dtext-${String(d.id).replace(/\D.*$/, '').slice(-1)}: ${d.color};`), `dark-theme colour for ${d.name}`);
  for (const theme of ['theme-dark', 'theme-contrast']) {
    const b = css.match(new RegExp('body\\.' + theme + '\\s*\\{([^}]*)\\}'))[1];
    assert.match(b, /--primary-text: var\(--primary\)/, theme);
    assert.match(b, /--danger-text: var\(--danger\)/, theme);
  }
});

test('sidebar muted text, resume pill and domain text shades are AA', () => {
  const sb = parse('#1e2a3a'), active = over([26, 115, 232, 0.15], sb);
  const muted = over([176, 196, 216, 0.8], sb);
  assert.ok(ratio(muted, sb) >= 4.5 && ratio(over([176, 196, 216, 0.8], active), active) >= 4.5, 'sidebar muted text on navy and on the active row');
  assert.match(css, /nav-section \{[^}]*color: rgba\(176,196,216,0\.8\)/);
  assert.match(css, /ch-progress \{[^}]*color: rgba\(176,196,216,0\.8\)/);
  // White "Start learning" pill: the dark translucent fill keeps 4.5:1 even on the lighter end of the gradient.
  const light = parse('#1a73e8'), pill = over([0, 0, 0, 0.22], light);
  assert.ok(ratio([255, 255, 255, 1], pill) >= 4.5);
  assert.match(css, /\.resume-card-btn \{[^}]*background: rgba\(0,0,0,0\.22\)/);
  for (const [text, fill] of meta.domains.filter((d) => d.text).map((d) => [d.text, d.color])) {
    const w = [255, 255, 255, 1], tint = over([...parse(fill).slice(0, 3), 0.14], w);
    assert.ok(ratio(parse(text), w) >= 4.5 && ratio(parse(text), tint) >= 4.5, `${text} on white and on its tint`);
    assert.ok(html.includes(`var(--dtext-`) && html.includes(text), text + ' is used for domain text');
  }
});

test('text on tinted parents (not caught by the rule scan) uses the AA text variables', () => {
  // The rule scan only sees a rule that sets both colour and background. These set the colour on a child of a tinted box.
  assert.match(css, /\.topic-keybox strong \{[^}]*color: var\(--primary-text\)/, 'Key Point label on the light-blue key box (was 4.17:1)');
  assert.match(css, /\.ide-instr-label \{[^}]*color: var\(--primary-text\)/);
  assert.match(css, /\.ide-console-meta \{ color: #8b949e/);
  assert.match(css, /\.ide-console-output\.idle\s*\{ color: #8b949e/);
  // Inline fills with white text: the green "Mark complete" button must use the darker green.
  assert.ok(!/style="background:var\(--accent\);color:#fff/.test(html), 'no white-on-bright-green inline buttons');
});
