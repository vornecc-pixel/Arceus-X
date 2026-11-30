#!/usr/bin/env node
// UI smoke test: drives the real page against a real server in a real DOM.
//
//   node test/ui/smoke.js            # happy path
//   STALE=1 node test/ui/smoke.js    # simulate a cached old index.html
//
// Requires jsdom (`npm i --no-save jsdom`) and a running server on :3000.
// The stale mode reproduces the "Cannot read properties of null" bug that
// appeared once after a deploy, so it cannot regress silently.
let JSDOM;
let VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch {
  console.log('ui smoke: skipped (jsdom not installed — npm i --no-save jsdom)');
  process.exit(0);
}

const BASE = 'http://localhost:3000';
const errors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => errors.push(`jsdomError: ${e.message}`));
vc.on('error', (m) => errors.push(`console.error: ${m}`));

(async () => {
  const STALE = process.env.STALE === '1';
  let html = await (await fetch(`${BASE}/`)).text();
  if (STALE) {
    // Strip the seed field, as an old cached page would.
    html = html.replace(/<label class="field">[\s\S]*?id="optSeed"[\s\S]*?<\/label>/, '');
  }
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const { window } = dom;

  // jsdom ships no fetch; give it one that resolves relative URLs against the
  // real server so the page's request path is exercised for real.
  window.fetch = (input, init) => {
    const url = String(input).startsWith('http') ? String(input) : BASE + String(input);
    return fetch(url, init);
  };

  // Wait for the stamped app.js to load and boot.
  await new Promise((r) => {
    if (html.includes('app.js')) {
      const check = setInterval(() => {
        if (window.document.getElementById('optSeed') && window.__ready !== false) {
          // app.js has run once the run button has a click handler; approximate
          // by waiting for the health text to change or a timeout.
        }
      }, 50);
      setTimeout(() => { clearInterval(check); r(); }, 2500);
    } else r();
  });

  const doc = window.document;
  const results = [];
  const ok = (name, cond, extra = '') => results.push({ name, pass: !!cond, extra });

  if (STALE) {
    // With a stale page the app must explain itself, not throw.
    const input = doc.getElementById('input');
    input.value = 'print(1)';
    doc.getElementById('run').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    const msg = doc.getElementById('alert').textContent || '';
    ok('stale page guides a reload', /out of date/i.test(msg), msg);
    ok('stale page does not crash', errors.length === 0, errors.join(' | '));
    for (const r of results) console.log(`${r.pass ? '  ✓' : '  ✗'} ${r.name}${r.extra ? `  — ${r.extra}` : ''}`);
    console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
    process.exit(results.every((r) => r.pass) ? 0 : 1);
  }
  ok('optSeed exists', doc.getElementById('optSeed'), 'stale cache would be null here');
  ok('no API-key field', !doc.getElementById('apiKey'));
  ok('run button exists', doc.getElementById('run'));

  // Fill the editor and click Obfuscate.
  const input = doc.getElementById('input');
  input.value = 'local t = {4, 8}\nprint(t[1] + t[2])';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  doc.getElementById('run').dispatchEvent(new window.Event('click', { bubbles: true }));

  // Poll until output is filled or an alert appears.
  const deadline = Date.now() + 20000;
  let out = '';
  let alertText = '';
  while (Date.now() < deadline) {
    out = doc.getElementById('output').textContent || '';
    alertText = doc.getElementById('alert').textContent || '';
    if (out.includes('__vm') || alertText) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  ok('no alert shown', !alertText, alertText ? `alert: ${alertText}` : '');
  ok('output produced', out.length > 100, `${out.length} bytes`);
  ok('virtualized in output', out.includes('__vm'), 'no VM dispatch in result');
  ok('stats rendered', doc.getElementById('statGrid').children.length > 0);
  ok('seed stat present', /Seed/i.test(doc.getElementById('statGrid').textContent || ''));
  // --- Case A: clipboard API works
  let written = null;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (t) => { written = t; } },
  });
  doc.getElementById('copyOut').dispatchEvent(new window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  ok('A: clipboard API path copies', written && written.includes('__vm'), `${written ? written.length : 0} chars`);
  ok('A: button confirms', /Copied/i.test(doc.getElementById('copyOut').textContent));
  ok('A: hint shown', /Copied to the clipboard/i.test(doc.getElementById('copyHint').textContent));

  // --- Case B: clipboard API throws (insecure context / iframe) -> fallback
  let execUsed = false;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('NotAllowedError: clipboard blocked'); } },
  });
  doc.execCommand = (cmd) => { if (cmd === 'copy') { execUsed = true; return true; } return false; };
  doc.getElementById('copyOut').dispatchEvent(new window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  ok('B: falls back to execCommand', execUsed, execUsed ? 'execCommand("copy") used' : 'fallback not reached');
  ok('B: reports fallback', /fallback method/i.test(doc.getElementById('copyHint').textContent));

  // --- Case C: everything blocked -> output selected + instructions
  doc.execCommand = () => false;
  doc.getElementById('copyOut').dispatchEvent(new window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const sel = window.getSelection ? String(window.getSelection()) : '';
  ok('C: output is selected', sel.length > 50, `${sel.length} chars selected`);
  ok('C: tells user to press Ctrl+C', /press Ctrl\+C/i.test(doc.getElementById('copyHint').textContent));

  // --- Case D: Select all button
  doc.getElementById('selectOut').dispatchEvent(new window.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 200));
  ok('D: Select all selects everything', String(window.getSelection()).length > 50);

  ok('no console/jsdom errors', errors.length === 0, errors.join(' | '));

  for (const r of results) {
    console.log(`${r.pass ? '  ✓' : '  ✗'} ${r.name}${r.extra ? `  — ${r.extra}` : ''}`);
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  dom.window.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('fatal', e); process.exit(1); });
