'use strict';

// ARC3USX Obfuscator — front-end (no build step, no dependencies).
//
// Protection is fixed at maximum by the server. The only things this page
// sends are the source, an optional seed, and whether to run the behavioural
// self-check.

const $ = (id) => document.getElementById(id);

// Version marker: if this file is ever paired with an older index.html, fail
// with an explanation instead of a null-property crash.
const APP_VERSION = 3;

const els = {
  input: $('input'),
  output: $('output'),
  run: $('run'),
  copyOut: $('copyOut'),
  selectOut: $('selectOut'),
  copyHint: $('copyHint'),
  downloadOut: $('downloadOut'),
  clearInput: $('clearInput'),
  loadSample: $('loadSample'),
  resetOptions: $('resetOptions'),
  inCounter: $('inCounter'),
  outCounter: $('outCounter'),
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  statsPanel: $('statsPanel'),
  statGrid: $('statGrid'),
  verifyLog: $('verifyLog'),
  verifyBadge: $('verifyBadge'),
  alert: $('alert'),
  hint: $('hint'),
  ladderNote: $('ladderNote'),
  optSeed: $('optSeed'),
  optVerify: $('optVerify'),
};

const SAMPLE = `-- ARC3USX example: what an obfuscated chunk looks like
local Players = game:GetService("Players")
local LocalPlayer = Players.LocalPlayer

local function describe(player, stats)
    local total = 0
    for _, value in ipairs(stats) do
        total = total + value
    end
    return string.format("%s scored %d", player.Name, total)
end

local scores = { 12, 30, 8 }
print(describe(LocalPlayer, scores))

if LocalPlayer then
    warn("session started for " .. LocalPlayer.Name)
end
`;

let lastResult = null;
let busy = false;

// ---- helpers ---------------------------------------------------------------

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function showAlert(message, where) {
  if (!els.alert) { console.error(message, where || ''); return; }
  els.alert.hidden = false;
  els.alert.textContent = message;
  if (where) {
    const span = document.createElement('span');
    span.className = 'where';
    span.textContent = where;
    els.alert.appendChild(span);
  }
  if (typeof els.alert.scrollIntoView === 'function') {
    els.alert.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function clearAlert() {
  els.alert.hidden = true;
  els.alert.textContent = '';
}

/** The only reproducible input: an optional build seed. */
function requestOptions() {
  const seed = els.optSeed ? els.optSeed.value.trim() : '';
  return seed ? { seed } : {};
}

function syncHash() {
  const cfg = {
    seed: els.optSeed ? els.optSeed.value.trim() : '',
    verify: els.optVerify ? els.optVerify.checked : true,
  };
  history.replaceState(null, '', `#o=${encodeURIComponent(JSON.stringify(cfg))}`);
}

function readOptionsFromHash() {
  if (!location.hash.startsWith('#o=')) return;
  try {
    const cfg = JSON.parse(decodeURIComponent(location.hash.slice(3)));
    if (typeof cfg.seed === 'string' && els.optSeed) els.optSeed.value = cfg.seed;
    if (typeof cfg.verify === 'boolean' && els.optVerify) els.optVerify.checked = cfg.verify;
  } catch {
    /* ignore malformed hash */
  }
}

// ---- health ----------------------------------------------------------------

async function checkHealth() {
  try {
    const res = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = await res.json();
    els.statusDot.className = 'dot ok';
    els.statusText.textContent = data.luaVerification ? 'online · self-check on' : 'online · self-check off';
    els.status.title = data.luaVerification
      ? 'A local Lua interpreter is available, so every build is compiled and executed before delivery.'
      : 'No local Lua interpreter (install python3 + lupa) — builds are still compiled-checked by the engine.';
  } catch {
    els.statusDot.className = 'dot bad';
    els.statusText.textContent = 'server unreachable';
  }
}

// ---- obfuscate -------------------------------------------------------------

async function run() {
  if (busy) return;
  if (!els.input || !els.optSeed) {
    showAlert('This page is out of date — reload with Ctrl+Shift+R (or Cmd+Shift+R).');
    return;
  }
  const code = els.input.value;
  clearAlert();

  if (!code.trim()) {
    showAlert('Paste some Lua code first.');
    els.input.focus();
    return;
  }

  busy = true;
  els.run.classList.add('busy');
  els.run.disabled = true;
  const label = els.run.querySelector('.label');
  if (label) label.textContent = 'Working…';

  try {
    const headers = { 'Content-Type': 'application/json' };

    const res = await fetch('/api/obfuscate', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        code,
        options: requestOptions(),
        verify: els.optVerify.checked,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      const where = data.line
        ? `line ${data.line}, column ${data.column}${data.snippet ? ` — ${data.snippet}` : ''}`
        : '';
      showAlert(data.error || `Request failed (${res.status})`, where);
      return;
    }

    lastResult = data;
    els.output.textContent = data.code;
    els.outCounter.textContent = bytes(data.stats.outputBytes);
    els.copyOut.disabled = false;
    els.selectOut.disabled = false;
    els.downloadOut.disabled = false;
    renderStats(data.stats, data.verification);
    renderLadder(data.attempts, data.stats);
  } catch (err) {
    // Distinguish "the request never reached the server" from a bug on the page.
    if (err instanceof TypeError && /fetch|network/i.test(err.message)) {
      showAlert('Could not reach the server. Is it still running?');
    } else {
      showAlert(`Unexpected error: ${err.message}. Reload with Ctrl+Shift+R if this repeats.`);
    }
    console.error(err);
  } finally {
    busy = false;
    els.run.classList.remove('busy');
    els.run.disabled = false;
    const label = els.run.querySelector('.label');
    if (label) label.textContent = 'Obfuscate';
  }
}

function renderLadder(attempts, stats) {
  const note = els.ladderNote;
  if (!attempts || attempts.length === 0) { note.hidden = true; return; }
  note.hidden = false;
  if (attempts.length === 1) {
    note.textContent = stats.validated === false
      ? 'Compile check unavailable (no Lua interpreter on the server) — output was not validated.'
      : 'Compiled and validated with a real Lua interpreter before being returned.';
    return;
  }
  note.textContent = `A pass misbehaved and was reduced until the output validated: ${attempts.join(' → ')}`;
}

function renderStats(stats, verification) {
  els.statsPanel.hidden = false;
  els.statGrid.replaceChildren();

  const rows = [
    ['Input', bytes(stats.inputBytes), ''],
    ['Output', bytes(stats.outputBytes), `${stats.ratio}×`],
    ['Blocks virtualized', String(stats.virtualizedBlocks || 0), `${stats.vmInstructions || 0} VM ops`],
    ['Blocks flattened', String(stats.flattenedBlocks || 0), 'CFF'],
    ['Constants split', String(stats.constantsStored || 0), ''],
    ['Strings encrypted', String(stats.stringsInPayload), stats.stringsSkipped ? `${stats.stringsSkipped} kept` : ''],
    ['Locals renamed', String(stats.localsRenamed), ''],
    ['Time', `${stats.elapsedMs} ms`, ''],
    ['Seed', stats.seed, ''],
    ['SHA-256', `${stats.sha256.slice(0, 16)}…`, 'of output'],
  ];

  for (const [k, v, note] of rows) {
    const div = document.createElement('div');
    div.className = 'stat';
    const kEl = document.createElement('div');
    kEl.className = 'k';
    kEl.textContent = k;
    const vEl = document.createElement('div');
    vEl.className = 'v';
    vEl.textContent = v;
    if (note) {
      const small = document.createElement('small');
      small.textContent = ` ${note}`;
      vEl.appendChild(small);
    }
    div.append(kEl, vEl);
    els.statGrid.appendChild(div);
  }

  const badge = els.verifyBadge;
  badge.hidden = false;
  if (!verification) {
    badge.className = 'badge muted';
    badge.textContent = 'not verified';
    els.verifyLog.hidden = true;
    return;
  }
  if (!verification.ran) {
    badge.className = 'badge muted';
    badge.textContent = 'verification unavailable';
    els.verifyLog.hidden = true;
    return;
  }
  if (verification.match) {
    badge.className = 'badge good';
    badge.textContent = 'behaviour identical';
  } else {
    badge.className = 'badge bad';
    badge.textContent = 'behaviour differs — do not ship';
  }
  els.verifyLog.hidden = false;
  els.verifyLog.textContent = [
    'Both versions were executed in a sandboxed interpreter and their stdout diffed.',
    '',
    'original stdout:',
    verification.stdoutOriginal || '(no output)',
    '',
    'obfuscated stdout:',
    verification.stdoutObfuscated || '(no output)',
  ].join('\n');
}

// ---- output actions --------------------------------------------------------

/**
 * Copies text with three escalating strategies, because `navigator.clipboard`
 * needs a secure context and permission — it is unavailable on plain http://,
 * and blocked inside cross-origin iframes (which is exactly how the preview
 * runs). Strategy 2 works in both cases.
 */
async function writeClipboard(text) {
  // 1. Async Clipboard API — best when allowed (HTTPS or localhost).
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return 'clipboard';
    } catch {
      /* fall through — insecure context or permission denied */
    }
  }
  // 2. Hidden textarea + execCommand. Deprecated, but works over http:// and in
  //    iframes that the Clipboard API refuses.
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    if (ok) return 'execCommand';
  } catch {
    /* fall through */
  }
  return null;
}

/** Selects the whole output so the user can press Ctrl/Cmd+C themselves. */
function selectOutput() {
  const node = els.output;
  if (!node || !lastResult) return false;
  // Focus BEFORE selecting: focusing an element can reset the current
  // selection, which silently undid the selection when the order was reversed.
  if (typeof node.focus === 'function') node.focus();
  const sel = window.getSelection();
  if (!sel) return false;
  const range = document.createRange();
  range.selectNodeContents(node);
  sel.removeAllRanges();
  sel.addRange(range);
  return String(sel).length > 0;
}

function showCopyHint(message) {
  if (!els.copyHint) return;
  els.copyHint.hidden = !message;
  els.copyHint.textContent = message || '';
}

async function copyOutput() {
  if (!lastResult) {
    showCopyHint('Obfuscate something first.');
    return;
  }
  const how = await writeClipboard(lastResult.code);
  if (how) {
    els.copyOut.textContent = 'Copied';
    showCopyHint(
      how === 'clipboard'
        ? 'Copied to the clipboard.'
        : 'Copied (fallback method — this page is not on HTTPS).'
    );
    setTimeout(() => { els.copyOut.textContent = 'Copy'; }, 1600);
    return;
  }
  // Last resort: everything is already selected, so one keystroke finishes it.
  selectOutput();
  showCopyHint('Your browser blocked clipboard access here, so the output is selected — press Ctrl+C (Cmd+C on Mac) to copy.');
}

function downloadOutput() {
  if (!lastResult) return;
  const blob = new Blob([lastResult.code], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `obfuscated-${lastResult.stats.seed}.lua`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---- wiring ----------------------------------------------------------------

function updateInCounter() {
  els.inCounter.textContent = bytes(new Blob([els.input.value]).size);
}

// Guard every binding: a stale index.html must degrade, not throw.
const on = (el, ev, fn) => { if (el) el.addEventListener(ev, fn); };

on(els.input, 'input', updateInCounter);
on(els.input, 'keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart: s, selectionEnd: en, value } = els.input;
    els.input.value = `${value.slice(0, s)}  ${value.slice(en)}`;
    els.input.selectionStart = els.input.selectionEnd = s + 2;
    updateInCounter();
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    run();
  }
  // Ctrl/Cmd+Shift+C copies the result from anywhere on the page.
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
    if (!lastResult) return;
    e.preventDefault();
    copyOutput();
  }
});

on(els.run, 'click', run);
on(els.copyOut, 'click', copyOutput);
on(els.selectOut, 'click', () => {
  if (selectOutput()) showCopyHint('All output selected — press Ctrl+C (Cmd+C on Mac).');
});
on(els.downloadOut, 'click', downloadOutput);
on(els.loadSample, 'click', () => {
  els.input.value = SAMPLE;
  updateInCounter();
  clearAlert();
  els.input.focus();
});
on(els.clearInput, 'click', () => {
  els.input.value = '';
  els.output.innerHTML = '<span class="placeholder">Obfuscated output appears here.</span>';
  els.outCounter.textContent = '0 B';
  els.copyOut.disabled = true;
  if (els.selectOut) els.selectOut.disabled = true;
  els.downloadOut.disabled = true;
  els.statsPanel.hidden = true;
  els.verifyBadge.hidden = true;
  lastResult = null;
  updateInCounter();
  clearAlert();
});
on(els.resetOptions, 'click', () => {
  els.optSeed.value = '';
  els.optVerify.checked = true;
  syncHash();
});
on(els.optSeed, 'change', syncHash);
on(els.optVerify, 'change', syncHash);

// ---- boot ------------------------------------------------------------------
readOptionsFromHash();
updateInCounter();
checkHealth();
setInterval(checkHealth, 30000);
