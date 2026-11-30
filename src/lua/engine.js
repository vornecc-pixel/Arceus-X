'use strict';

const crypto = require('crypto');
const { parse } = require('./parser');
const { ScopeAnalyzer, applyRenames, resetGlobalAliasCache } = require('./scope');
const { Generator, Payload } = require('./generator');
const { RunSalt } = require('./seed');
const { ObfuscatorError } = require('./errors');

const DEFAULT_OPTIONS = {
  strings: 'encrypted',   // 'encrypted' | 'table' | 'keep'
  numbers: 'hex',         // 'hex' | 'plain'
  names: 'hex',           // 'hex' | 'letters' | 'readable'
  globals: false,         // alias read-only globals to locals (see README caveats)
  junk: 0,                // extra dead-code blocks (0 = off)
  wrapFunction: true,     // wrap everything in one local function
  stripComments: true,
  seed: null,             // string; makes output reproducible
  banner: false,
  indent: 'spaces',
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
  });

  // Chunks with a top-level `return` (modules, `loadstring(...)()`) keep their
  // return value, which wrapping in a function would swallow.
  gen.detectTopLevelReturn(ast.body);

  // Generate once to fill the payload table (strings are registered lazily),
  // then prepend junk code and regenerate so junk strings land in the payload.
  gen.emitBlock(ast.body, true);
  let body = gen.out.join('\n');
  if (opts.junk > 0) {
    gen.out = [];
    gen.indentLevel = 0;
    const junk = buildJunk(gen, payload, rng, opts.junk);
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
    sha256: sha,
    runSalt: '0x' + salt.salt().toString(16),
    options: opts,
  };
  return { code, stats };
}

module.exports = { obfuscate, normalizeOptions, DEFAULT_OPTIONS };
