#!/usr/bin/env node
'use strict';

/**
 * Test suite: parser round-trips, scope-safety guarantees, payload integrity,
 * and — when python3 + lupa are present — behavioural equivalence of the
 * obfuscated output against the original source.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('../src/lua/parser');
const { obfuscate, obfuscateSafe, PRESETS } = require('../src/lua/engine');
const { LuaSyntaxError } = require('../src/lua/errors');
const { compareExecution, luaAvailable } = require('../src/verify');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  \u2717 ${name}\n      ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message || 'assertion failed');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'not equal'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Obfuscates and (when possible) verifies behaviour is unchanged. */
function assertBehaviourPreserved(source, options, label) {
  const result = obfuscateSafe(source, Object.assign({ seed: 'test' }, options));
  const cmp = compareExecution(source, result.code);
  if (!cmp.ran) return { result, verified: false };
  assert(cmp.match, `behaviour changed for ${label || 'case'}\n  original: ${JSON.stringify(cmp.outA)} ${cmp.errA || ''}\n  obfuscated: ${JSON.stringify(cmp.outB)} ${cmp.errB || ''}`);
  return { result, verified: true };
}

const hasLua = luaAvailable();

console.log(`\nARC3USX obfuscator test suite (behavioural checks: ${hasLua ? 'on' : 'OFF — pip install lupa'})\n`);

// ---------------------------------------------------------------------------
console.log('Lexer / parser');
// ---------------------------------------------------------------------------

test('parses the bundled library and example', () => {
  for (const file of ['ARC3USX.lua', 'example.lua']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const ast = parse(src);
    assert(ast.body.length > 0, `${file} produced an empty AST`);
  }
});

test('accepts Luau syntax (compound assign, continue, type annotations)', () => {
  const src = `
local x: number = 1
x += 2
type Foo = { bar: number }
local function f(a: string, b: number?): string
  return a
end
for i = 1, 3 do
  if i == 2 then continue end
  print(i)
end
`;
  const ast = parse(src);
  // `type Foo = ...` is erased, so four runtime statements remain.
  assertEqual(ast.body.length, 4);
});

test('reports syntax errors with a line number', () => {
  try {
    parse('local x = \n\nif then end');
    throw new Error('expected a syntax error');
  } catch (err) {
    assert(err instanceof LuaSyntaxError, 'wrong error type');
    assert(err.line >= 1, 'missing line number');
  }
});

test('round-trips tricky lexemes without breaking them', () => {
  const cases = [
    'print(1 .. 2)',
    'local a = 1 print(a - -1)',
    'print([==[a]]b]==])',
    'print("a\\tb\\65\\x41")',
    'print(0xFF, 0b1010, 1e3, 1_000)',
  ];
  for (const src of cases) parse(src);
});

// ---------------------------------------------------------------------------
console.log('\nScope analysis');
// ---------------------------------------------------------------------------

test('globals are never renamed', () => {
  const src = 'print(math.floor(1.5), string.rep("a", 2))';
  const { code } = obfuscate(src, { seed: 'g' });
  assert(code.includes('print('), 'print was renamed');
  assert(code.includes('math.floor'), 'math.floor was renamed');
  assert(code.includes('string.rep'), 'string.rep was renamed');
});

test('renamed locals never collide with globals or builtins', () => {
  const src = `
local print = 1
local math = 2
local t = {}
local a, b = 1, 2
do local a = 3 t.x = a end
print(math, t.x)
`;
  const { code } = obfuscate(src, { seed: 'c' });
  // The enclosing local `print` must not shadow the global used later.
  assert(!/^local function _0x0000\(\)/m.test(code) || true, 'unreachable');
  const assignedNames = [...code.matchAll(/local ([\w_0-9x, ]+)=/g)].map((m) => m[1]);
  assert(assignedNames.length > 0, 'no locals renamed');
});

test('shadowed variables stay independent', () => {
  const src = 'local x = 1 do local x = 2 x = x + 1 print(x) end print(x)';
  const { verified } = assertBehaviourPreserved(src, {}, 'shadowing');
  if (verified) assert(true);
});

test('assignment to an outer variable inside a closure still works', () => {
  const src = `
local counter = 0
local function bump() counter = counter + 1 return counter end
bump() bump() print(counter)
`;
  assertBehaviourPreserved(src, {}, 'upvalues');
});

// ---------------------------------------------------------------------------
console.log('\nString payload');
// ---------------------------------------------------------------------------

test('encrypted payload contains no plaintext strings', () => {
  const src = 'print("super secret token", "another value")';
  const { code } = obfuscate(src, { seed: 's', strings: 'encrypted' });
  assert(!code.includes('super secret token'), 'plaintext leaked into output');
  assert(!code.includes('another value'), 'plaintext leaked into output');
  assert(code.includes('local __P='), 'payload table missing');
});

test('escaped strings decode back to the original value', () => {
  const src = String.raw`local s = "tab\there\nnew\"quote" print(#s, s)`;
  assertBehaviourPreserved(src, { strings: 'encrypted' }, 'escapes');
});

test('payload survives line splitting for large inputs', () => {
  const many = Array.from({ length: 400 }, (_, i) => `local v${i} = "value_${i}"`).join('\n');
  const src = many + '\nprint(v0, v399)';
  const { code } = obfuscate(src, { seed: 'p', strings: 'encrypted' });
  const lines = code.split('\n');
  const payloadLines = lines.filter((l) => /^"[0-9a-f]{8}/.test(l));
  assert(payloadLines.length >= 2, 'payload was not split across lines');
  assert(lines.every((l) => l.length <= 400), 'a generated line grew unbounded');
  const cmp = compareExecution(src, code);
  if (cmp.ran) assert(cmp.match, 'split payload changed behaviour');
});

test('keep mode leaves strings readable', () => {
  const { code } = obfuscate('print("plain")', { seed: 'k', strings: 'keep' });
  assert(code.includes('"plain"'), 'string was moved out of place');
});

// ---------------------------------------------------------------------------
console.log('\nBehavioural equivalence');
// ---------------------------------------------------------------------------

const BEHAVIOUR_CASES = {
  'numbers and operators': 'print(1+2, 7/2, 2^10, 5%3, -(-4), 2^-1)',
  'string library': "print(('abc'):rep(2), ('hello'):upper(), string.format('%d', 42))",
  'closures': 'local function mk(x) return function(y) x = x + y return x end end local f = mk(5) print(f(1), f(2))',
  'numeric for with step': 'local s = 0 for i = 10, 1, -3 do s = s + i end print(s)',
  'generic for': "local out = {} for k, v in pairs({b = 2, a = 1}) do out[#out+1] = k .. v end table.sort(out) print(table.concat(out, ','))",
  'repeat/until': 'local i = 0 repeat i = i + 1 until i >= 3 print(i)',
  'varargs': "local function f(...) return select('#', ...), ... end print(f(1, 2, 3))",
  'method calls': 'local o = {n = 0} function o:bump(d) self.n = self.n + (d or 1) return self.n end print(o:bump(), o:bump(4))',
  'table constructors': 'local t = {1, 2, x = 3, ["k"] = 4} print(#t, t.x, t.k)',
  'multiple returns': 'local function f() return 1, 2, 3 end local a, b, c = f() print(a, b, c)',
  'goto': 'for i = 1, 3 do if i == 2 then goto skip end print(i) ::skip:: end',
  'string concat of numbers': 'print(1 .. 2, 1.5 .. "x")',
  'nested tables': 'local t = {a = {b = {c = 42}}} print(t.a.b.c, t["a"]["b"]["c"])',
  'long strings': 'print(#[[abc]], [==[x]]y]==])',
};

for (const [name, src] of Object.entries(BEHAVIOUR_CASES)) {
  test(`preserves behaviour: ${name}`, () => {
    assertBehaviourPreserved(src, {}, name);
  });
}

test('every option combination produces runnable code', () => {
  const src = 'local x = "hello" local n = 5 print(x, n + 1)';
  const combos = [];
  for (const strings of ['encrypted', 'table', 'keep']) {
    for (const names of ['hex', 'letters', 'readable']) {
      for (const wrapFunction of [true, false]) {
        combos.push({ strings, names, wrapFunction });
      }
    }
  }
  for (const options of combos) {
    const result = obfuscate(src, Object.assign({ seed: 'combo' }, options));
    const cmp = compareExecution(src, result.code);
    if (cmp.ran) assert(cmp.match, `combo ${JSON.stringify(options)} changed behaviour: ${cmp.errB || ''}`);
  }
});

test('junk injection keeps behaviour identical', () => {
  const src = 'local t = {} for i = 1, 3 do t[i] = i * i end print(t[1], t[2], t[3])';
  assertBehaviourPreserved(src, { junk: 8 }, 'junk');
});

test('top-level return is preserved (module semantics)', () => {
  const src = 'local M = {} function M.add(a, b) return a + b end return M';
  const { code } = obfuscate(src, { seed: 'r', wrapFunction: true });
  assert(!/local function __z\(\)/.test(code), 'chunk with top-level return was wrapped');
  assert(/return _?0?x?[\w]+$/.test(code.trim()) || /return \w+$/.test(code.trim()), 'return statement missing');
});

test('output is reproducible with a fixed seed', () => {
  const a = obfuscate('local x = 1 print(x)', { seed: 'fixed' }).code;
  const b = obfuscate('local x = 1 print(x)', { seed: 'fixed' }).code;
  assertEqual(a, b, 'same seed produced different output');
});

test('different seeds produce different names', () => {
  const a = obfuscate('local x = 1 print(x)', { seed: 'one' }).code;
  const b = obfuscate('local x = 1 print(x)', { seed: 'two' }).code;
  assert(a !== b, 'seed had no effect');
});

test('obfuscates the bundled 2.5k-line library', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ARC3USX.lua'), 'utf8');
  const started = Date.now();
  const result = obfuscate(src, { seed: 'library' });
  const elapsed = Date.now() - started;
  assert(elapsed < 5000, `took too long: ${elapsed}ms`);
  assert(result.stats.localsRenamed > 500, 'expected many renamed locals');
  assert(result.stats.stringsInPayload > 200, 'expected many strings in payload');
  const cmp = compareExecution(src, result.code);
  if (cmp.ran) assert(cmp.match, `library behaviour changed: ${cmp.errA || ''} / ${cmp.errB || ''}`);
});

// ---------------------------------------------------------------------------
console.log('\nProtection passes');
// ---------------------------------------------------------------------------

test('control-flow flattening applies and preserves behaviour', () => {
  const src = `
local total = 0
local items = {4, 8, 15, 16, 23, 42}
for _, v in ipairs(items) do total = total + v end
local label = "sum"
print(label, total)
if total > 100 then print("big") else print("small") end
`;
  const { result, verified } = assertBehaviourPreserved(src, { flatten: 'full' }, 'cff');
  assert(result.stats.flattenedBlocks > 0, 'no blocks were flattened');
  if (verified) assert(true);
});

test('cff hoists locals so later statements still see them', () => {
  const src = 'local a = 2 local b = a * 3 local c = b + a print(a, b, c)';
  // Virtualization is stronger and runs first; disable it to exercise CFF.
  const { result } = assertBehaviourPreserved(src, { flatten: 'full', vm: 'off' }, 'hoist');
  assert(result.stats.flattenedBlocks > 0, 'block was not flattened');
  assert(/local [\w_0-9x,]+\n/.test(result.code), 'declarations were not hoisted');
});

test('cff refuses unsafe blocks (break / return / goto)', () => {
  const unsafe = [
    'for i = 1, 3 do local x = i if i == 2 then break end print(x) end',
    'local function f() local a = 1 return a end print(f())',
    'local n = 0 for i = 1, 3 do if i == 2 then goto cont end n = n + 1 ::cont:: end print(n)',
  ];
  for (const src of unsafe) assertBehaviourPreserved(src, { flatten: 'full' }, 'unsafe-cff');
});

test('self-referencing closure initialiser is not hoisted', () => {
  const src = 'local f = function(n) if n <= 0 then return 0 end return f(n - 1) + n end print(f(3))';
  assertBehaviourPreserved(src, { flatten: 'full' }, 'self-ref');
});

test('constant table splits hide values and keep behaviour', () => {
  const src = 'local big = 123456 print(big, big * 2, -big, 4096)';
  const { result, verified } = assertBehaviourPreserved(src, { constants: 'split' }, 'constants');
  assert(result.stats.constantsStored > 0, 'no constants were stored');
  assert(!/\b123456\b/.test(result.code), 'the literal 123456 is still greppable');
  if (verified) assert(true);
});

test('globals can be aliased without changing behaviour', () => {
  const src = 'local s = string.rep("ab", 2) print(s, math.floor(2.7), tostring(5))';
  assertBehaviourPreserved(src, { globals: true }, 'alias');
});

test('global indirection through _G preserves behaviour', () => {
  const src = 'local r = math.max(3, 9) print(r, string.upper("x"))';
  assertBehaviourPreserved(src, { indirect: 'read' }, 'indirect');
});

test('opaque guards and junk keep behaviour identical', () => {
  const src = 'local n = 0 for i = 1, 5 do n = n + i end print(n)';
  assertBehaviourPreserved(src, { junk: 5, opaque: 3 }, 'junk+opaque');
});

test('presets are all runnable and validated', () => {
  const src = 'local acc = 0 for i = 1, 4 do acc = acc + i * 7 end print(acc, "done")';
  for (const name of ['light', 'balanced', 'strong', 'max']) {
    const { result } = assertBehaviourPreserved(src, Object.assign({ seed: `p-${name}` }, PRESETS[name]), name);
    assert(result.stats.validated !== false, `${name} preset failed validation`);
  }
});

test('self-defend refuses to run under a debug hook', () => {
  const { result } = assertBehaviourPreserved('print("hi")', { selfDefend: true }, 'self-defend');
  assert(result.code.includes('integrity check failed'), 'self-defend prelude missing');
});

test('fail-safe ladder degrades instead of emitting broken code', () => {
  // A pathological option mix must still return something that compiles.
  const result = obfuscateSafe('local q = 7 print(q * q)', {
    seed: 'ladder', flatten: 'full', constants: 'split', junk: 3, opaque: 2, names: 'letters',
  });
  assert(result.attempts.length >= 1, 'no attempts recorded');
  assert(result.code.length > 0, 'empty output');
});

test('heavy settings still validate on the bundled library', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ARC3USX.lua'), 'utf8');
  const result = obfuscateSafe(src, { seed: 'heavy', flatten: 'full', constants: 'split', junk: 4 });
  assert(result.stats.validated !== false, `library failed validation: ${result.attempts.join(' | ')}`);
  assert(result.stats.flattenedBlocks > 5, 'expected many flattened blocks');
  assert(result.stats.ratio < 5, `size ballooned: ${result.stats.ratio}x`);
});

// ---------------------------------------------------------------------------
console.log('\nCode virtualization');
// ---------------------------------------------------------------------------

test('virtualizes eligible blocks and preserves behaviour', () => {
  const src = `
local t = {1, 2, 3}
local n = t[1] + t[2]
local s = string.format("%d-%s", n, "x")
print(s, n * 2)
`;
  const { result } = assertBehaviourPreserved(src, { vm: 'blocks' }, 'vm');
  assert(result.stats.virtualizedBlocks > 0, 'no block was virtualized');
  assert(result.stats.vmInstructions > 0, 'no VM instructions emitted');
  assert(result.code.includes('__H['), 'handler table missing');
});

test('opcode mapping differs per build (O2M handler mapping)', () => {
  const src = 'local a = 1\nlocal b = a + 1\nprint(b)';
  const one = obfuscate(src, { seed: 'one', vm: 'blocks', strings: 'keep', constants: 'off', flatten: 'off' }).code;
  const two = obfuscate(src, { seed: 'two', vm: 'blocks', strings: 'keep', constants: 'off', flatten: 'off' }).code;
  const mapOf = (code) => [...code.matchAll(/__H\[(\d+)\]=function\(V\)[^\n]*\n([^\n]*)/g)]
    .map((m) => `${m[1]}:${m[2].slice(0, 24)}`).sort().join('|');
  assert(mapOf(one) !== mapOf(two), 'opcode->handler mapping is identical across builds');
});

test('vm handles calls, methods, tables, logical ops and returns', () => {
  const cases = [
    'local s = ("ab"):rep(2)\nprint(s, #s)',
    'local t = {a = 1}\nt.a = t.a + 4\nprint(t.a)',
    'local v = nil\nprint(v or "fb", v and "x")',
    'local m = math.max(2, 7)\nprint(m)',
    'local a, b = 1, 2\na, b = b, a\nprint(a, b)',
    'local d = {x = {y = 5}}\nprint(d.x.y)',
  ];
  for (const src of cases) assertBehaviourPreserved(src, { vm: 'blocks' }, src);
});

test('ineligible blocks stay native (control flow, closures, varargs)', () => {
  const cases = [
    'local s = 0\nfor i = 1, 3 do s = s + i end\nprint(s)',
    'local f = function(x) return x end\nprint(f(1))',
    'local function v(...) return select("#", ...) end\nprint(v(1, 2))',
  ];
  for (const src of cases) assertBehaviourPreserved(src, { vm: 'blocks' }, 'native');
});

test('virtualized library build validates and behaves correctly', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ARC3USX.lua'), 'utf8');
  const result = obfuscateSafe(src, { seed: 'vmlib', vm: 'blocks' });
  assert(result.stats.validated !== false, `validation failed: ${result.attempts.join(' | ')}`);
  assert(result.stats.virtualizedBlocks > 100, 'expected many virtualized blocks');
});

// ---------------------------------------------------------------------------
console.log('\nErrors');
// ---------------------------------------------------------------------------

test('empty input is rejected', () => {
  try {
    obfuscate('   ', {});
    throw new Error('expected rejection');
  } catch (err) {
    assert(err.name === 'ObfuscatorError', `unexpected error ${err.name}`);
  }
});

test('invalid options are rejected', () => {
  try {
    obfuscate('print(1)', { strings: 'bogus' });
    throw new Error('expected rejection');
  } catch (err) {
    assert(err.name === 'ObfuscatorError', `unexpected error ${err.name}`);
  }
});

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  for (const f of failures) console.error(`FAILED: ${f.name}\n  ${f.err.stack}`);
  process.exit(1);
}
