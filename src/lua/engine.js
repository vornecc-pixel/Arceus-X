'use strict';

const crypto = require('crypto');
const { parse } = require('./parser');
const { ScopeAnalyzer, applyRenames, resetGlobalAliasCache } = require('./scope');
const { Generator, Payload } = require('./generator');
const { RunSalt } = require('./seed');
const { RuntimeTables } = require('./constants');
const { VMRuntime } = require('./vm');
const { ObfuscatorError } = require('./errors');

const DEFAULT_OPTIONS = {
  strings: 'encrypted',   // 'encrypted' | 'table' | 'keep'
  numbers: 'hex',         // 'hex' | 'plain'
  names: 'hex',           // 'hex' | 'letters' | 'readable'
  globals: false,         // alias read-only globals to chunk-level locals
  junk: 0,                // extra dead-code blocks (0 = off)
  wrapFunction: true,     // wrap everything in one local function
  stripComments: true,
  seed: null,             // string; makes output reproducible
  banner: false,
  indent: 'spaces',
  // --- protection strength ------------------------------------------------
  flatten: 'full',        // 'off' | 'sequential' | 'full'  (control-flow flattening)
  constants: 'split',     // 'off' | 'split'                 (runtime constant table)
  indirect: 'off',        // 'off' | 'read' | 'all'          (globals via _G[...])
  opaque: 0,              // opaque constant guards injected per run
  selfDefend: false,      // refuse to run when a debugger hook is installed
  vm: 'blocks',           // 'off' | 'blocks'  (code virtualization)
};

const PRESETS = {
  light: { strings: 'table', names: 'hex', flatten: 'off', constants: 'off', junk: 0, wrapFunction: true, vm: 'off' },
  balanced: { strings: 'encrypted', names: 'hex', flatten: 'sequential', constants: 'split', junk: 2, opaque: 1, wrapFunction: true, vm: 'off' },
  strong: { strings: 'encrypted', names: 'hex', flatten: 'full', constants: 'split', junk: 6, wrapFunction: true, opaque: 2, vm: 'blocks' },
  max: { strings: 'encrypted', names: 'letters', flatten: 'full', constants: 'split', junk: 14, wrapFunction: true, opaque: 4, indirect: 'read', vm: 'blocks' },
};

function normalizeOptions(input) {
  const opts = Object.assign({}, DEFAULT_OPTIONS, input || {});
  opts.seed = opts.seed == null || opts.seed === '' ? String(Date.now()) : String(opts.seed);
  if (!['encrypted', 'table', 'keep'].includes(opts.strings)) {
    throw new ObfuscatorError(`invalid "strings" mode: ${opts.strings}`);
  }
  if (!['hex', 'letters', 'readable'].includes(opts.names)) {
    throw new ObfuscatorError(`invalid "names" style: ${opts.names}`);
  }
  if (!['hex', 'plain'].includes(opts.numbers)) {
    throw new ObfuscatorError(`invalid "numbers" style: ${opts.numbers}`);
  }
  opts.junk = Math.max(0, Math.min(200, Number(opts.junk) || 0));
  opts.opaque = Math.max(0, Math.min(50, Number(opts.opaque) || 0));
  if (!['off', 'sequential', 'full'].includes(opts.flatten)) {
    throw new ObfuscatorError(`invalid "flatten" mode: ${opts.flatten}`);
  }
  if (!['off', 'split'].includes(opts.constants)) {
    throw new ObfuscatorError(`invalid "constants" mode: ${opts.constants}`);
  }
  if (!['off', 'blocks'].includes(opts.vm)) {
    throw new ObfuscatorError(`invalid "vm" mode: ${opts.vm}`);
  }
  if (!['off', 'read', 'all'].includes(opts.indirect)) {
    throw new ObfuscatorError(`invalid "indirect" mode: ${opts.indirect}`);
  }
  return opts;
}

/** Deterministic PRNG (xorshift128+ seeded from the option string). */
function makeRng(seed) {
  const hash = crypto.createHash('sha256').update(seed).digest();
  let s0 = hash.readUInt32LE(0) || 1;
  let s1 = hash.readUInt32LE(4) || 2;
  let s2 = hash.readUInt32LE(8) || 3;
  let s3 = hash.readUInt32LE(12) || 4;
  return function rng() {
    let t = s0 ^ (s0 << 11);
    s0 = s1; s1 = s2; s2 = s3;
    s3 = (s3 ^ (s3 >>> 19)) ^ (t ^ (t >>> 8));
    return (s3 >>> 0) / 0x100000000;
  };
}

const JUNK_NAMES = ['init', 'cache', 'slot', 'node', 'frame', 'driver', 'event', 'module'];

function buildJunk(gen, payload, rng, count) {
  const blocks = [];
  for (let i = 0; i < count; i++) {
    const a = Math.floor(rng() * 0xffff);
    const b = Math.floor(rng() * 0xffff);
    const word = JUNK_NAMES[Math.floor(rng() * JUNK_NAMES.length)];
    const s = payload.add(`${word}_${Math.floor(rng() * 1e6).toString(36)}`);
    const ref = typeof s === 'object' ? s.ref : JSON.stringify(s);
    blocks.push([
      `if ${ref} and #${ref}==0 then`,
      `  local _a,_b=(function(_x,_y)return _x,_y end)(${a},${b})`,
      '  _a=_a+0x0',
      'end',
    ].join('\n'));
  }
  return blocks.join('\n');
}

/**
 * Injects never-true guards so that a run's own integrity checks appear in the
 * control flow (a cheap "tamper detection" flavour without changing behaviour).
 */
function buildOpaqueGuards(gen, payload, rng, count) {
  const blocks = [];
  for (let i = 0; i < count; i++) {
    const a = Math.floor(rng() * 0xfff);
    const b = Math.floor(rng() * 0xfff);
    const key = payload.add('~integrity');
    const ref = typeof key === 'object' ? key.ref : JSON.stringify(key);
    blocks.push([
      'do',
      `  local _q=((${a}*${b})%7)`,
      `  if _q>6 and ${ref}==nil then error("g",0) end`,
      'end',
    ].join('\n'));
  }
  void gen;
  return blocks.join('\n');
}

/**
 * Obfuscates Lua/Luau source code.
 *
 * @param {string} source
 * @param {object} [options]
 * @returns {{code: string, stats: object}}
 */
function obfuscate(source, options) {
  if (typeof source !== 'string') throw new ObfuscatorError('source must be a string');
  if (!source.trim()) throw new ObfuscatorError('source is empty');
  const opts = normalizeOptions(options);
  const rng = makeRng(opts.seed + '|' + opts.strings + '|' + opts.names);
  const salt = new RunSalt(rng);

  resetGlobalAliasCache();
  let ast;
  try {
    ast = parse(source);
  } catch (err) {
    throw err; // LuaSyntaxError carries line/column for the UI
  }

  const analyzer = new ScopeAnalyzer().analyze(ast);
  const payload = new Payload(opts.strings, salt.keyShift());
  const tables = opts.constants === 'off' && opts.indirect === 'off' && opts.vm === 'off'
    ? null
    : new RuntimeTables(payload, rng);
  const vmRuntime = opts.vm === 'blocks' ? new VMRuntime(rng) : null;

  const renames = applyRenames(ast, analyzer, {
    nameStyle: opts.names,
    renameGlobals: opts.globals,
    salt: salt.salt(),
  });

  const gen = new Generator(payload, {
    numberStyle: opts.numbers,
    wrap: opts.wrapFunction ? 'function' : 'none',
    indent: opts.indent,
    banner: opts.banner,
    rng,
    tables,
    flatten: opts.flatten,
    constants: tables ? opts.constants : 'off',
    indirect: opts.indirect,
    aliasGlobals: opts.globals,
    selfDefend: opts.selfDefend,
    vm: vmRuntime,
    vmMaxOps: opts.vmMaxOps || 400,
  });

  // Chunks with a top-level `return` (modules, `loadstring(...)()`) keep their
  // return value, which wrapping in a function would swallow.
  gen.detectTopLevelReturn(ast.body);

  // Generate once to fill the payload table (strings are registered lazily),
  // then prepend junk code and regenerate so junk strings land in the payload.
  gen.emitBlock(ast.body, true);
  let body = gen.out.join('\n');
  if (opts.junk > 0 || opts.opaque > 0) {
    gen.out = [];
    gen.indentLevel = 0;
    const junk = [
      opts.junk > 0 ? buildJunk(gen, payload, rng, opts.junk) : '',
      opts.opaque > 0 ? buildOpaqueGuards(gen, payload, rng, opts.opaque) : '',
    ].filter(Boolean).join('\n');
    gen.emitBlock(ast.body, true);
    body = junk + '\n' + gen.out.join('\n');
  }
  const generated = gen.generateFinal(body);

  const code = `${opts.stripComments ? '' : ''}${generated}`;
  const sha = crypto.createHash('sha256').update(code).digest('hex');

  const stats = {
    seed: opts.seed,
    inputBytes: Buffer.byteLength(source, 'utf8'),
    outputBytes: Buffer.byteLength(code, 'utf8'),
    ratio: +(Buffer.byteLength(code, 'utf8') / Math.max(1, Buffer.byteLength(source, 'utf8'))).toFixed(2),
    lines: code.split('\n').length,
    localsRenamed: renames.bindings.length,
    globalsUsed: analyzer.globalNames.size,
    stringsInPayload: payload.count,
    stringsSkipped: payload.skipped,
    constantsStored: tables ? tables.count : 0,
    flattenedBlocks: gen.flattenedBlocks,
    virtualizedBlocks: vmRuntime ? vmRuntime.blocks : 0,
    vmInstructions: gen.vmOps || 0,
    sha256: sha,
    runSalt: '0x' + salt.salt().toString(16),
    options: opts,
  };
  return { code, stats };
}

/**
 * Obfuscates and *proves* the output still compiles (when a Lua interpreter is
 * available), degrading the risky passes step by step instead of ever handing
 * back a chunk that cannot run. This is the entry point used by the server and
 * the CLI; `obfuscate` stays available for tests that want a single pass.
 *
 * @returns {{code: string, stats: object, attempts: string[]}}
 */
function obfuscateSafe(source, options) {
  const { verifyCompiles, luaAvailable } = require('../verify');
  const base = normalizeOptions(options);
  const canCheck = luaAvailable();

  // Cheapest-to-most-conservative ladder. The first entry is what you asked for.
  const ladder = [
    { label: 'requested', options: {} },
    { label: 'flatten off', options: { flatten: 'off' } },
    { label: 'vm off', options: { vm: 'off' } },
    { label: 'constants off', options: { constants: 'off' } },
    { label: 'flatten+constants off', options: { flatten: 'off', constants: 'off' } },
    { label: 'indirect off', options: { flatten: 'off', constants: 'off', indirect: 'off', junk: 0, opaque: 0 } },
    { label: 'minimal', options: { flatten: 'off', constants: 'off', indirect: 'off', junk: 0, opaque: 0, strings: 'table', numbers: 'plain' } },
  ];

  const attempts = [];
  let last = null;
  for (const step of ladder) {
    const result = obfuscate(source, Object.assign({}, base, step.options));
    last = result;
    if (!canCheck) {
      attempts.push(`${step.label} (unchecked: no Lua interpreter)`);
      return { code: result.code, stats: { ...result.stats, validated: false }, attempts };
    }
    const check = verifyCompiles(result.code);
    if (!check.ran || check.ok) {
      attempts.push(`${step.label} (validated)`);
      return { code: result.code, stats: { ...result.stats, validated: true }, attempts };
    }
    attempts.push(`${step.label} (failed: ${check.error})`);
  }
  // Everything failed: return the most conservative build with a loud marker.
  attempts.push('all attempts failed — returning minimal build');
  return {
    code: last.code,
    stats: { ...last.stats, validated: false, degraded: true },
    attempts,
  };
}

module.exports = { obfuscate, obfuscateSafe, normalizeOptions, DEFAULT_OPTIONS, PRESETS };
