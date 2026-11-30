'use strict';

/**
 * Control-flow flattening ("CFF") with declaration hoisting.
 *
 * A straight-line statement list is turned into a dispatch loop:
 *
 *     local x                       -- hoisted declarations
 *     local pc = <code0>
 *     while true do
 *       if pc == <code0> then <stmt 1>; pc = <code1>
 *       elseif pc == <code1> then <stmt 2>; pc = <code2>
 *       else break end
 *     end
 *
 * Each dispatch branch is its own block, so a `local` declared in one branch is
 * invisible in the next. The pass therefore *hoists* every declaration in the
 * list to the top of the flattened block and turns the declaration into a plain
 * assignment (`local a = 1` -> `local a; a = 1`). Hoisting is sound here because
 * the AST has already been through scope analysis: every binding was renamed to
 * a unique identifier that no earlier statement can mention.
 *
 * The rewrite is refused (returns null) when it cannot be proven safe:
 *
 *   - `return` in the list (must stay last in a block)
 *   - `break` / `continue` in the list (Lua 5.1 `break` is not goto-based, so
 *     moving it into a nested `while` would re-bind it to the dispatch loop)
 *   - `goto` / labels crossing dispatch boundaries
 *   - `local f = function() ... end` where the initialiser mentions `f` itself
 *     (hoisting would make the name visible where it previously was not)
 *
 * `engine.js` additionally measures the behavioural result and drops the pass
 * if anything changed, so this is defence in depth.
 */

// Keys holding scope-analysis bookkeeping (binding -> node back-references).
// Descending into them would walk the AST graph in circles.
const SKIP_KEYS = new Set([
  'binding', 'bindings', 'scope', 'paramBindings', 'presetBindings',
  'baseBinding', 'newName', 'refs', 'parent', 'children', 'vars', 'node',
]);

/** Depth-first search helper (iterative: the analysed AST has cycles). */
function some(node, predicate) {
  const stack = [node];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (predicate(current)) return true;
    for (const key of Object.keys(current)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = current[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return false;
}

/** True when the subtree contains a `break` or a `continue`. */
const hasBreakOrContinue = (node) => some(node, (n) => n.type === 'Break' || n.type === 'Continue');

/** True when a closure or a jump straddles the list. */
const hasJump = (node) => some(node, (n) => n.type === 'Goto' || n.type === 'Label');

/**
 * @param {object[]} body  statement list (already renamed by scope analysis)
 * @param {object} gen     generator (provides fresh(), randInt(), numberNode())
 * @param {object} opts    { mode: 'full'|'sequential'|'off', minStatements }
 * @returns {object|null}  replacement statement, or null when not flattened
 */
function flattenBlock(body, gen, opts) {
  const mode = (opts && opts.mode) || 'full';
  if (mode === 'off') return null;

  const statements = body.filter(Boolean);
  const min = (opts && opts.minStatements) || 2;
  if (statements.length < min) return null;

  if (statements.some((s) => s.type === 'Return')) return null;
  // A `break`/`continue` nested *anywhere* inside a statement (for example
  // `if c then break end`) would re-bind to the dispatch loop and silently stop
  // the wrong loop. Lua 5.1 `break` is not goto-based, so there is no way to
  // forward it — refuse the whole list.
  if (statements.some(hasBreakOrContinue)) return null;
  if (statements.some(hasJump)) return null;

  // ---- hoist declarations -------------------------------------------------
  const hoisted = [];   // [{ name, binding }]
  const hoistedBindings = new Set();

  for (const stmt of statements) {
    if (stmt.type === 'Local') {
      for (const n of stmt.names) {
        hoisted.push({ name: n.binding ? n.binding.newName : n.name, binding: n.binding });
        if (n.binding) hoistedBindings.add(n.binding);
      }
    } else if (stmt.type === 'LocalFunction') {
      hoisted.push({ name: stmt.binding ? stmt.binding.newName : stmt.name, binding: stmt.binding });
      if (stmt.binding) hoistedBindings.add(stmt.binding);
    }
  }

  if (hoisted.length === 0) return null; // nothing to gain that is safe

  // An initialiser may reference locals declared *earlier* in the list, but
  // referencing its own binding (or a later one) would newly resolve after
  // hoisting. `local f = function() return f() end` is the classic case.
  const declaredSoFar = new Set();
  for (const stmt of statements) {
    if (stmt.type === 'Local') {
      const own = new Set(stmt.names.map((n) => n.binding).filter(Boolean));
      const risky = some(stmt.exprs, (n) => (
        n.type === 'Name' && n.binding
        && hoistedBindings.has(n.binding)
        && !declaredSoFar.has(n.binding)
        && !own.has(n.binding)
      ));
      if (risky) return null;
      for (const b of own) declaredSoFar.add(b);
    } else if (stmt.type === 'LocalFunction' && stmt.binding) {
      declaredSoFar.add(stmt.binding); // visible inside its own body already
    }
  }

  const rewritten = [];
  for (const stmt of statements) {
    if (stmt.type === 'Local') {
      // `local a, b = f()` -> split into `local a, b` (hoisted) + `a, b = f()`.
      if (stmt.exprs.length === 0) continue;
      const targets = stmt.names.map((n) => nameRef(n.binding, n.name, stmt.line));
      rewritten.push({ type: 'Assign', targets, values: stmt.exprs, op: '=', line: stmt.line });
      continue;
    }
    if (stmt.type === 'LocalFunction') {
      // `local function f() end` -> `local f` (hoisted) + `f = function() end`.
      rewritten.push({
        type: 'Assign',
        targets: [nameRef(stmt.binding, stmt.name, stmt.line)],
        values: [stmt.func],
        op: '=',
        line: stmt.line,
      });
      continue;
    }
    rewritten.push(stmt);
  }

  // ---- emit the dispatch loop --------------------------------------------
  const pcName = gen.fresh('pc');
  const pcNode = () => pcRef(pcName);

  // Unique, non-sequential dispatch codes: an odd multiplier is a bijection
  // mod 2^16, so no retry loop is needed (safe even with a degenerate RNG).
  const mult = gen.randInt(0, 0x7fff) * 2 + 1;
  const base = gen.randInt(0, 0xffff);
  const codes = rewritten.map((_, i) => (mult * i + base) & 0xffff);

  // A code that matches no branch, so the `else` clause breaks the loop after
  // the final statement. Without it the last branch would repeat forever.
  const codeSet = new Set(codes);
  let exitCode = (base + 0x7fff) & 0xffff;
  while (codeSet.has(exitCode)) exitCode = (exitCode + 1) & 0xffff;

  const clauses = rewritten.map((stmt, i) => {
    const inner = [stmt];
    inner.push({
      type: 'Assign',
      targets: [pcNode()],
      values: [gen.numberNode(i < rewritten.length - 1 ? codes[i + 1] : exitCode, true)],
      op: '=',
      line: stmt.line || 1,
    });
    return {
      cond: {
        type: 'Binary',
        op: '==',
        left: pcNode(),
        right: gen.numberNode(codes[i], true),
      },
      body: inner,
    };
  });

  const outer = [];
  if (hoisted.length) {
    outer.push({
      type: 'Local',
      names: hoisted.map((h) => ({ name: '$h', line: 1 })),
      exprs: [],
      line: 1,
      presetBindings: hoisted.map((h) => h.name),
    });
  }
  outer.push({
    type: 'Local',
    names: [{ name: '$pc', line: 1 }],
    exprs: [gen.numberNode(codes[0], true)],
    line: 1,
    presetBindings: [pcName],
  });
  outer.push({
    type: 'While',
    cond: { type: 'True' },
    body: [{ type: 'If', clauses, elseBody: [{ type: 'Break' }] }],
  });

  return { type: 'Do', body: outer, _flattened: true, _count: rewritten.length };
}

/** A Name AST node bound to an existing (already renamed) local. */
function nameRef(binding, fallback, line) {
  return {
    type: 'Name',
    name: binding ? binding.name : fallback,
    identifier: binding && binding.newName ? binding.newName : fallback,
    binding: binding || null,
    line: line || 1,
  };
}

/** A Name AST node that looks like a renamed local to the generator. */
function pcRef(pcName) {
  return {
    type: 'Name',
    name: '$pc',
    identifier: pcName,
    binding: { name: '$pc', newName: pcName },
  };
}

module.exports = { flattenBlock };
