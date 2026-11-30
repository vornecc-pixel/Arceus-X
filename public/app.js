'use strict';

// ARC3USX Obfuscator — front-end (no build step, no dependencies).

const $ = (id) => document.getElementById(id);

const els = {
  input: $('input'),
  output: $('output'),
  run: $('run'),
  copyOut: $('copyOut'),
  downloadOut: $('downloadOut'),
  clearInput: $('clearInput'),
  loadSample: $('loadSample'),
  resetOptions: $('resetOptions'),
  inCounter: $('inCounter'),
  outCounter: $('outCounter'),
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  apiKey: $('apiKey'),
  apiKeyRow: $('apiKeyRow'),
  statsPanel: $('statsPanel'),
  statGrid: $('statGrid'),
  verifyLog: $('verifyLog'),
  verifyBadge: $('verifyBadge'),
  alert: $('alert'),
  junkVal: $('junkVal'),
  optJunk: $('optJunk'),
  opaqueVal: $('opaqueVal'),
  optOpaque: $('optOpaque'),
  hint: $('hint'),
  ladderNote: $('ladderNote'),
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

function setText(el, text) {
  el.textContent = text;
}

function showAlert(message, where) {
  els.alert.hidden = false;
  els.alert.textContent = message;
  if (where) {
    const span = document.createElement('span');
    span.className = 'where';
    span.textContent = where;
    els.alert.appendChild(span);
  }
  els.alert.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function clearAlert() {
  els.alert.hidden = true;
  els.alert.textContent = '';
}

function optionState() {
  return {
    strings: $('optStrings').value,
    names: $('optNames').value,
    numbers: $('optNumbers').value,
    junk: Number($('optJunk').value),
    seed: $('optSeed').value.trim(),
    indent: $('optIndent').value,
    wrapFunction: $('optWrap').checked,
    globals: $('optGlobals').checked,
    banner: $('optBanner').checked,
    flatten: $('optFlatten').value,
    constants: $('optConstants').value,
    indirect: $('optIndirect').value,
    opaque: Number($('optOpaque').value),
    selfDefend: $('optSelfDefend').checked,
    vm: $('optVm').value,
  };
}

// Protection presets mirror src/lua/engine.js PRESETS.
const PRESETS = {
  light: { strings: 'table', names: 'hex', numbers: 'hex', flatten: 'off', constants: 'off', junk: 0, opaque: 0, wrapFunction: true, globals: false, indirect: 'off', selfDefend: false, vm: 'off' },
  balanced: { strings: 'encrypted', names: 'hex', numbers: 'hex', flatten: 'sequential', constants: 'split', junk: 2, opaque: 1, wrapFunction: true, globals: false, indirect: 'off', selfDefend: false, vm: 'off' },
  strong: { strings: 'encrypted', names: 'hex', numbers: 'hex', flatten: 'full', constants: 'split', junk: 6, opaque: 2, wrapFunction: true, globals: false, indirect: 'off', selfDefend: false, vm: 'blocks' },
  max: { strings: 'encrypted', names: 'letters', numbers: 'hex', flatten: 'full', constants: 'split', junk: 14, opaque: 4, wrapFunction: true, globals: false, indirect: 'read', selfDefend: false, vm: 'blocks' },
  virtual: { strings: 'encrypted', names: 'hex', numbers: 'hex', flatten: 'off', constants: 'split', junk: 0, opaque: 0, wrapFunction: true, globals: false, indirect: 'off', selfDefend: false, vm: 'blocks' },
};

function applyPreset(name) {
  const preset = PRESETS[name];
  if (!preset) return;
  $('optStrings').value = preset.strings;
  $('optNames').value = preset.names;
  $('optNumbers').value = preset.numbers;
  $('optFlatten').value = preset.flatten;
  $('optConstants').value = preset.constants;
  $('optIndirect').value = preset.indirect;
  $('optVm').value = preset.vm;
  $('optWrap').checked = preset.wrapFunction;
  $('optGlobals').checked = preset.globals;
  $('optSelfDefend').checked = preset.selfDefend;
  $('optJunk').value = preset.junk;
  $('optOpaque').value = preset.opaque;
  els.junkVal.textContent = preset.junk;
  els.opaqueVal.textContent = preset.opaque;
  markPreset(name);
  syncHash();
}

function markPreset(name) {
  for (const btn of document.querySelectorAll('.preset')) {
    btn.classList.toggle('active', btn.dataset.preset === name);
  }
}

function readOptionsFromHash() {
  // Options are mirrored into the URL hash so a setup can be shared.
  if (!location.hash.startsWith('#o=')) return;
  try {
    const cfg = JSON.parse(decodeURIComponent(location.hash.slice(3)));
    if (cfg.strings) $('optStrings').value = cfg.strings;
    if (cfg.names) $('optNames').value = cfg.names;
    if (cfg.numbers) $('optNumbers').value = cfg.numbers;
    if (typeof cfg.junk === 'number') $('optJunk').value = cfg.junk;
    if (typeof cfg.seed === 'string') $('optSeed').value = cfg.seed;
    if (cfg.indent) $('optIndent').value = cfg.indent;
    if (typeof cfg.wrapFunction === 'boolean') $('optWrap').checked = cfg.wrapFunction;
    if (typeof cfg.globals === 'boolean') $('optGlobals').checked = cfg.globals;
    if (typeof cfg.banner === 'boolean') $('optBanner').checked = cfg.banner;
    if (typeof cfg.verify === 'boolean') $('optVerify').checked = cfg.verify;
    if (cfg.flatten) $('optFlatten').value = cfg.flatten;
    if (cfg.constants) $('optConstants').value = cfg.constants;
    if (cfg.indirect) $('optIndirect').value = cfg.indirect;
    if (cfg.vm) $('optVm').value = cfg.vm;
    if (typeof cfg.opaque === 'number') { $('optOpaque').value = cfg.opaque; }
    if (typeof cfg.selfDefend === 'boolean') $('optSelfDefend').checked = cfg.selfDefend;
  } catch {
    /* ignore malformed hash */
  }
}

function syncHash() {
  const cfg = { ...optionState(), verify: $('optVerify').checked };
  history.replaceState(null, '', `#o=${encodeURIComponent(JSON.stringify(cfg))}`);
}

// ---- health ----------------------------------------------------------------

async function checkHealth() {
  try {
    const res = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = await res.json();
    els.statusDot.className = 'dot ok';
    els.statusText.textContent = data.luaVerification ? 'online · self-check on' : 'online · self-check off';
    // Only show the key field when the server actually requires a key.
    if (els.apiKeyRow) els.apiKeyRow.hidden = !data.authRequired;
    els.status.title = data.luaVerification
      ? 'A local Lua interpreter is available, so output can be behaviourally verified.'
      : 'No local Lua interpreter (install python3 + lupa to enable behavioural self-checks).';
  } catch {
    els.statusDot.className = 'dot bad';
    els.statusText.textContent = 'server unreachable';
  }
}

// ---- obfuscate -------------------------------------------------------------

async function run() {
  if (busy) return;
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
  setText(els.run.querySelector('.label'), 'Working…');

  try {
    const headers = { 'Content-Type': 'application/json' };
    const key = els.apiKey ? els.apiKey.value.trim() : '';
    if (key) headers['X-Api-Key'] = key;

    const res = await fetch('/api/obfuscate', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        code,
        options: optionState(),
        verify: $('optVerify').checked,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      if (res.status === 401 && els.apiKeyRow) els.apiKeyRow.hidden = false;
      const where = data.line ? `line ${data.line}, column ${data.column}${data.snippet ? ` — ${data.snippet}` : ''}` : '';
      showAlert(data.error || `Request failed (${res.status})`, where);
      return;
    }

    lastResult = data;
    els.output.textContent = data.code;
    els.outCounter.textContent = bytes(data.stats.outputBytes);
    els.copyOut.disabled = false;
    els.downloadOut.disabled = false;
    renderStats(data.stats, data.verification);
    renderLadder(data.attempts, data.stats);
  } catch (err) {
    showAlert(`Network error: ${err.message}`);
  } finally {
    busy = false;
    els.run.classList.remove('busy');
    els.run.disabled = false;
    setText(els.run.querySelector('.label'), 'Obfuscate');
  }
}

function renderLadder(attempts, stats) {
  const note = els.ladderNote;
  if (!attempts || attempts.length === 0) { note.hidden = true; return; }
  if (attempts.length === 1) {
    note.hidden = false;
    note.textContent = stats.validated === false
      ? 'Compile check unavailable (no Lua interpreter on the server) — output was not validated.'
      : 'Compiled and validated with a real Lua interpreter before being returned.';
    return;
  }
  note.hidden = false;
  note.textContent = `Protection was reduced until the output compiled: ${attempts.join(' → ')}`;
}

function renderStats(stats, verification) {
  els.statsPanel.hidden = false;
  els.statGrid.replaceChildren();

  const rows = [
    ['Input', bytes(stats.inputBytes), ''],
    ['Output', bytes(stats.outputBytes), `${stats.ratio}×`],
    ['Local variables renamed', String(stats.localsRenamed), ''],
    ['Blocks virtualized', String(stats.virtualizedBlocks || 0), `${stats.vmInstructions || 0} VM ops`],
    ['Blocks flattened', String(stats.flattenedBlocks || 0), 'CFF'],
    ['Constants split', String(stats.constantsStored || 0), ''],
    ['Strings in payload', String(stats.stringsInPayload), stats.stringsSkipped ? `${stats.stringsSkipped} kept` : ''],
    ['Globals left intact', String(stats.globalsUsed), ''],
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

  // Verification badge + log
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
    'Verified by executing both versions in a sandboxed interpreter and diffing stdout.',
    '',
    'original stdout:',
    verification.stdoutOriginal || '(no output)',
    '',
    'obfuscated stdout:',
    verification.stdoutObfuscated || '(no output)',
  ].join('\n');
}

// ---- output actions --------------------------------------------------------

async function copyOutput() {
  if (!lastResult) return;
  try {
    await navigator.clipboard.writeText(lastResult.code);
    els.copyOut.textContent = 'Copied';
    setTimeout(() => { els.copyOut.textContent = 'Copy'; }, 1400);
  } catch {
    showAlert('Clipboard blocked by the browser. Select the output and copy manually.');
  }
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

els.input.addEventListener('input', updateInCounter);
els.input.addEventListener('keydown', (e) => {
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
});

els.run.addEventListener('click', run);
els.copyOut.addEventListener('click', copyOutput);
els.downloadOut.addEventListener('click', downloadOutput);
els.loadSample.addEventListener('click', () => {
  els.input.value = SAMPLE;
  updateInCounter();
  clearAlert();
  els.input.focus();
});
els.clearInput.addEventListener('click', () => {
  els.input.value = '';
  els.output.innerHTML = '<span class="placeholder">Obfuscated output appears here.</span>';
  els.outCounter.textContent = '0 B';
  els.copyOut.disabled = true;
  els.downloadOut.disabled = true;
  els.statsPanel.hidden = true;
  els.verifyBadge.hidden = true;
  lastResult = null;
  updateInCounter();
  clearAlert();
});
els.resetOptions.addEventListener('click', () => {
  $('optStrings').value = 'encrypted';
  $('optNames').value = 'hex';
  $('optNumbers').value = 'hex';
  $('optJunk').value = 0;
  $('optSeed').value = '';
  $('optIndent').value = 'spaces';
  $('optWrap').checked = true;
  $('optGlobals').checked = false;
  $('optVerify').checked = true;
  $('optBanner').checked = false;
  els.junkVal.textContent = '6';
  els.optJunk.value = 6;
  els.opaqueVal.textContent = '2';
  els.optOpaque.value = 2;
  applyPreset('strong');
  syncHash();
});
els.optJunk.addEventListener('input', () => {
  els.junkVal.textContent = els.optJunk.value;
});
for (const el of document.querySelectorAll('select, input[type="checkbox"], input[type="text"]')) {
  el.addEventListener('change', syncHash);
}
for (const btn of document.querySelectorAll('.preset')) {
  btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
}

// ---- boot ------------------------------------------------------------------
readOptionsFromHash();
els.junkVal.textContent = els.optJunk.value;
els.opaqueVal.textContent = els.optOpaque.value;
for (const el of [els.optJunk, els.optOpaque]) {
  el.addEventListener('input', () => {
    markPreset(null);
    els.junkVal.textContent = els.optJunk.value;
    els.opaqueVal.textContent = els.optOpaque.value;
  });
}
updateInCounter();
checkHealth();
setInterval(checkHealth, 30000);
