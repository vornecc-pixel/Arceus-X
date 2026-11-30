'use strict';

/**
 * Code virtualization: Lua -> custom bytecode executed by a bundled VM.
 *
 * A block of straight-line statements is compiled to a numeric bytecode program.
 * At runtime a dispatch loop reads *permuted* opcodes (the opcode -> handler
 * mapping is generated per build) and runs them against a register file. Locals
 * declared outside the block are synced in before the program runs and synced
 * out afterwards, so the surrounding native code keeps working unchanged.
 *
 * What this buys: the logic inside virtualized blocks no longer appears as Lua
 * statements or expressions. A decompiler sees one opaque loop and a table of
 * numbers; there is no source-level construct left to pattern-match.
 *
 * What it costs: virtualized blocks run slower, and stack traces point inside
 * the VM. Which is why only eligible blocks are virtualized and engines/JITs
 * still see ordinary Lua.
 *
 * Eligibility (a block is refused otherwise):
 *   - only Local / Assign / CallStat, plus an optional single-value trailing Return
 *   - no control flow (if/while/for/repeat/goto/break), no closures, no varargs
 *   - no call whose last argument is itself a call (multi-result expansion)
 *   - no multiple assignment / declaration that relies on multiple returns
 *   - no Local with more expressions than names (discarded side effects)
 */

const { ObfuscatorError } = require('./errors');

/**
 * Opcodes are stored as 1 + (op * mul + shift) % OPCODE_MOD, per build.
 *
 * The +1 is not cosmetic: % can yield 0, and a 0 written into a Lua table
 * literal produces an *empty slot* (`{,1,2}` is a syntax error, and `{0}` is a
 * sparse table), so the bytecode table would break. Keeping the encoded value
 * in 1..MOD also keeps it a dense array.
 */
const OPCODE_MOD = 4099;

// Canonical opcode ids. Only used at compile time; the emitted program uses a
// per-build permutation of these numbers.
const OP = {
  NOP: 0, CONST: 1, LOADG: 2, STOREG: 3, MOVE: 4,
  GETF: 5, GETI: 6, SETF: 7, SETI: 8,
  ADD: 9, SUB: 10, MUL: 11, DIV: 12, MOD: 13, POW: 14, CONCAT: 15,
  UNM: 16, NOT: 17, LEN: 18,
  EQ: 19, NE: 20, LT: 21, LE: 22,
  JMP: 23, JMPIF: 24, JMPIFN: 25, JMPA: 37,
  CALL: 26, RET: 27,
  NEWT: 28, APPEND: 29,
  // Luau / Lua 5.3 only.
  BAND: 30, BOR: 31, BXOR: 32, SHL: 33, SHR: 34, IDIV: 35, BNOT: 36,
};

const LUAU_ONLY = new Set(['BAND', 'BOR', 'BXOR', 'SHL', 'SHR', 'IDIV', 'BNOT']);

const BINARY_OPMAP = {
  '+': 'ADD', '-': 'SUB', '*': 'MUL', '/': 'DIV', '%': 'MOD', '^': 'POW',
  '..': 'CONCAT',
  '==': 'EQ', '~=': 'NE', '<': 'LT', '<=': 'LE',
  '&': 'BAND', '|': 'BOR', '~': 'BXOR', '<<': 'SHL', '>>': 'SHR', '//': 'IDIV',
};

const UNARY_OPMAP = { '-': 'UNM', not: 'NOT', '#': 'LEN', '~': 'BNOT' };

/** Expressions that may expand to multiple values in the last position. */
const MULTI_RETURN = new Set(['Call', 'MethodCall', 'Vararg']);

/** Keys of the analysed AST that hold scope bookkeeping (cycle hazards). */
const SKIP_KEYS = new Set([
  'binding', 'bindings', 'scope', 'paramBindings', 'presetBindings',
  'baseBinding', 'newName', 'refs', 'parent', 'children', 'vars', 'node',
]);

function eachNode(root, fn) {
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) stack.push(item); continue; }
    fn(node);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = node[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

// ---------------------------------------------------------------------------
// Bytecode program builder
// ---------------------------------------------------------------------------

class Program {
  constructor() {
    this.code = [];                 // flat quads: op, a, b, c
    this.constants = [];
    this.constIndex = new Map();
    this.regs = 0;
    this.usedOps = new Set();
    this.opCount = 0;
    this.opMul = 1;                 // set per build by VMRuntime
    this.opShift = 0;
    this.opPerm = null;
  }

  reg() { this.regs += 1; return this.regs; }

  constant(value, key) {
    const k = key === undefined ? `${typeof value}:${String(value)}` : key;
    if (this.constIndex.has(k)) return this.constIndex.get(k);
    this.constants.push(value);
    const index = this.constants.length; // 1-based to stay Lua-idiomatic
    this.constIndex.set(k, index);
    return index;
  }

  /**
   * Encodes an opcode for the target build.
   *
   * The raw permutation (`__H[opcode]`) is what a reader sees first, and it
   * makes the mapping readable straight off the bytecode table: find two
   * instructions with the same first number and you have a candidate opcode.
   * Each build therefore applies an affine transform over a prime modulus,
   * plus a per-build multiplier:
   *
   *     stored = (opcode * mul + shift) % MOD
   *
   * The dispatcher decodes with the matching inverse, emitted once per build.
   * This is not secret (the inverse is in the output, as it must be) — it
   * removes the free `b[V.p]` -> handler key lookup that would otherwise let a
   * dump be decoded before any semantics are analysed.
   */
  /**
   * @param {number} mul    multiplier, coprime with OPCODE_MOD
   * @param {number} shift  additive offset
   * @param {object} perm   canonical opcode -> permuted opcode for this build
   *
   * The permutation is applied first, then the affine encoding: handlers are
   * keyed by the permuted value, so encoding the canonical value would decode
   * to a key that does not exist in __H.
   */
  setOpcodeCodec(mul, shift, perm) {
    this.opMul = mul;
    this.opShift = shift;
    this.opPerm = perm || null;
  }

  encodeOpcode(op) {
    const permuted = this.opPerm ? this.opPerm[OP[op]] : OP[op];
    return 1 + (((permuted * this.opMul) + this.opShift) % OPCODE_MOD);
  }

  emit(op, a, b, c) {
    this.opCount += 1;
    this.usedOps.add(op);
    this.code.push(this.encodeOpcode(op), a | 0, b | 0, c | 0);
    return this.code.length - 4; // index of the op slot
  }

  /**
   * Overwrites the target operand of a jump with the current position.
   * Bytecode lives in a Lua table, so positions are 1-based while
   * `code.length` is a count — hence the +1.
   */
  patch(at, operand) {
    this.code[at + operand] = this.code.length + 1;
  }
}

// ---------------------------------------------------------------------------
// Compiler
// ---------------------------------------------------------------------------

class Compiler {
  constructor() {
    this.p = new Program();
    this.free = [];
    this.outer = new Map();      // binding -> register (declared outside block)
    this.inner = new Map();      // binding -> register (declared inside block)
    this.syncIn = [];
    this.syncOut = [];
    this.returns = false;
  }

  /**
   * Registers are allocated monotonically and never recycled.
   *
   * Recycling looked tempting but is unsafe: a destination register handed out
   * mid-statement can then be reused by the evaluation of a later operand of
   * that same statement, silently clobbering a live value. Programs are capped
   * by `maxOps`, so the register file stays small anyway.
   */
  alloc() {
    return this.p.reg();
  }

  release() { /* registers are never recycled (see alloc) */ }

  /** Register holding an existing binding (allocating a sync slot if needed). */
  bindingReg(binding) {
    if (this.inner.has(binding)) return this.inner.get(binding);
    if (this.outer.has(binding)) return this.outer.get(binding);
    const reg = this.p.reg();
    this.outer.set(binding, reg);
    this.syncIn.push({ binding, reg });
    return reg;
  }

  markWritten(binding) {
    if (this.inner.has(binding)) return;
    if (!this.syncOut.some((s) => s.binding === binding)) {
      this.syncOut.push({ binding, reg: this.bindingReg(binding) });
    }
  }

  // ---- expressions -------------------------------------------------------

  expr(node) {
    switch (node.type) {
      case 'Nil': return this.konst(null);
      case 'True': return this.konst(true);
      case 'False': return this.konst(false);
      case 'Number': return this.konst(node.value, `n:${node.value}`);
      case 'String': return this.konst(node.value, `s:${node.value}`);
      case 'Paren': return this.expr(node.expr);

      case 'Name': {
        if (node.binding) {
          const src = this.bindingReg(node.binding);
          if (!this.inner.has(node.binding)) return src; // already in a register
          const d = this.alloc();
          this.p.emit('MOVE', src, d, 0);
          return d;
        }
        const key = this.p.constant(node.name, `g:${node.name}`);
        const d = this.alloc();
        this.p.emit('LOADG', key, d, 0);
        return d;
      }

      case 'Index': {
        const obj = this.expr(node.obj);
        if (node.computed) {
          const key = this.expr(node.key);
          const d = this.alloc();
          this.p.emit('GETI', obj, key, d);
          this.release(key);
          this.release(obj);
          return d;
        }
        const key = this.p.constant(node.key.value, `s:${node.key.value}`);
        const d = this.alloc();
        this.p.emit('GETF', obj, d, key);
        this.release(obj);
        return d;
      }

      case 'Unary': {
        const canonical = UNARY_OPMAP[node.op];
        if (!canonical) throw new ObfuscatorError(`vm: unsupported unary ${node.op}`);
        const v = this.expr(node.operand);
        const d = this.alloc();
        this.p.emit(canonical, v, d, 0);
        this.release(v);
        return d;
      }

      case 'Binary':
        return this.binary(node);

      case 'Call':
        return this.makeCall(node.func, node.args, false);

      case 'MethodCall':
        return this.makeCall({ type: 'Index', obj: node.obj, computed: false, key: { type: 'String', value: node.method } },
          [{ __receiver: node.obj }].concat(node.args), true);

      case 'Table':
        return this.table(node);

      default:
        throw new ObfuscatorError(`vm: unsupported expression ${node.type}`);
    }
  }

  /** Emits a CONST for a value, using a cache key to reuse slots. */
  konst(value, key) {
    const index = this.p.constant(value, key);
    const d = this.alloc();
    this.p.emit('CONST', index, d, 0);
    return d;
  }

  binary(node) {
    if (node.op === 'and' || node.op === 'or') return this.logical(node.op, node.left, node.right);

    // Lua defines `a > b` as `b < a` and `a >= b` as `b <= a`.
    let { left, right, op } = node;
    if (op === '>') { op = '<'; left = node.right; right = node.left; }
    if (op === '>=') { op = '<='; left = node.right; right = node.left; }

    const canonical = BINARY_OPMAP[op];
    if (!canonical) throw new ObfuscatorError(`vm: unsupported binary ${node.op}`);

    const a = this.expr(left);
    const b = this.expr(right);
    const d = this.alloc();
    this.p.emit(canonical, a, b, d);
    this.release(a);
    this.release(b);
    return d;
  }

  /**
   * `a and b` / `a or b` yield the *operand*, not a boolean:
   *
   *     dst = <left>
   *     JMPIF/JMPIFN dst -> END
   *     dst = <right>
   *   END:
   *
   * A relative jump cannot be used for the forward edge (its distance is not
   * known yet), so the forward edge is an absolute JUMPA whose target is
   * patched once the right-hand side has been emitted.
   */
  logical(op, leftNode, rightNode) {
    const d = this.expr(leftNode);
    // Operand b holds the absolute target, patched after the right-hand side.
    const jump = this.p.emit(op === 'and' ? 'JMPIFN' : 'JMPIF', d, 0, 0);
    const r = this.expr(rightNode);
    this.p.emit('MOVE', r, d, 0);
    this.release(r);
    this.p.patch(jump, 2);
    return d;
  }

  table(node) {
    const t = this.alloc();
    this.p.emit('NEWT', t, 0, 0);
    for (const field of node.fields) {
      if (field.kind === 'positional') {
        const v = this.expr(field.value);
        this.p.emit('APPEND', t, v, 0);
        this.release(v);
      } else if (field.kind === 'named') {
        const key = this.p.constant(field.name, `s:${field.name}`);
        const v = this.expr(field.value);
        this.p.emit('SETF', t, key, v);
        this.release(v);
      } else {
        const key = this.expr(field.key);
        const v = this.expr(field.value);
        this.p.emit('SETI', t, key, v);
        this.release(key);
        this.release(v);
      }
    }
    return t;
  }

  /**
   * Calls always run through a contiguous register window:
   *   base   = function
   *   base+1 = first argument
   * so the handler needs one operand and an argument count.
   */
  makeCall(fnNode, args, isMethod) {
    const realArgs = isMethod ? args.slice(1) : args;

    // Reserve the argument window BEFORE evaluating anything, and keep the
    // free list disabled while doing so: a recycled temp could otherwise land
    // inside the window and corrupt it.
    const base = this.p.regs + 1;
    const slots = realArgs.length + (isMethod ? 1 : 0);
    this.p.regs = Math.max(this.p.regs, base + slots);

    let selfReg = null;
    if (isMethod) {
      selfReg = this.expr(args[0].__receiver);
      this.p.emit('GETF', selfReg, base, this.p.constant(fnNode.key.value, `s:${fnNode.key.value}`));
      if (selfReg !== base + 1) this.p.emit('MOVE', selfReg, base + 1, 0);
    } else {
      const fnReg = this.expr(fnNode);
      this.p.emit('MOVE', fnReg, base, 0);
    }

    for (let i = 0; i < realArgs.length; i++) {
      const v = this.expr(realArgs[i]);
      const slot = base + (isMethod ? 2 : 1) + i;
      if (v !== slot) this.p.emit('MOVE', v, slot, 0);
    }

    const dest = this.alloc();
    this.p.emit('CALL', base, slots, dest);
    return dest;
  }

  // ---- statements --------------------------------------------------------

  statement(stmt) {
    switch (stmt.type) {
      case 'Local': {
        // Evaluate every initialiser before binding the new names (Lua scope).
        const values = stmt.exprs.map((e) => this.expr(e));
        stmt.names.forEach((name, i) => {
          const reg = this.p.reg();
          this.inner.set(name.binding, reg);
          if (values[i] !== undefined) {
            if (values[i] !== reg) this.p.emit('MOVE', values[i], reg, 0);
            this.release(values[i]);
          }
        });
        return;
      }
      case 'Assign': {
        // Evaluate all right-hand sides first: `a, b = b, a` must swap.
        const values = stmt.values.map((e) => this.expr(e));
        stmt.targets.forEach((target, i) => {
          this.assignTarget(target, values[i]);
          this.release(values[i]);
        });
        return;
      }
      case 'CallStat': {
        const node = stmt.call;
        const reg = node.type === 'MethodCall'
          ? this.expr(node) // handled by the MethodCall case in expr()
          : this.expr(node);
        this.release(reg);
        return;
      }
      case 'Return': {
        const v = this.expr(stmt.exprs[0]);
        this.p.emit('RET', v, 0, 0);
        this.returns = true;
        return;
      }
      default:
        throw new ObfuscatorError(`vm: unsupported statement ${stmt.type}`);
    }
  }

  assignTarget(target, valueReg) {
    if (target.type === 'Name') {
      if (target.binding) {
        const reg = this.bindingReg(target.binding);
        if (reg !== valueReg) this.p.emit('MOVE', valueReg, reg, 0);
        this.markWritten(target.binding);
      } else {
        this.p.emit('STOREG', valueReg, this.p.constant(target.name, `g:${target.name}`), 0);
      }
      return;
    }
    if (target.type === 'Index') {
      const obj = this.expr(target.obj);
      if (target.computed) {
        const key = this.expr(target.key);
        this.p.emit('SETI', obj, key, valueReg);
        this.release(key);
      } else {
        this.p.emit('SETF', obj, this.p.constant(target.key.value, `s:${target.key.value}`), valueReg);
      }
      this.release(obj);
      return;
    }
    throw new ObfuscatorError(`vm: unsupported assignment ${target.type}`);
  }
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

const SIMPLE_STATEMENTS = new Set(['Local', 'Assign', 'CallStat']);

/** Rejects expressions containing closures/varargs or multi-result arguments. */
function expressionOk(node) {
  let ok = true;
  eachNode(node, (n) => {
    if (n.type === 'Function' || n.type === 'Vararg') ok = false;
    const args = n.args;
    if (Array.isArray(args) && args.length) {
      const last = args[args.length - 1];
      if (last && MULTI_RETURN.has(last.type)) ok = false;
    }
  });
  return ok;
}

/** Decides whether a statement list may be virtualized. */
function isEligible(statements) {
  const list = statements.filter(Boolean);
  if (list.length === 0) return null;

  for (let i = 0; i < list.length; i++) {
    const stmt = list[i];
    if (stmt.type === 'Return') {
      if (i !== list.length - 1) return null;
      if (stmt.exprs.length !== 1) return null; // single value only
      if (!expressionOk(stmt.exprs[0])) return null;
      continue;
    }
    if (!SIMPLE_STATEMENTS.has(stmt.type)) return null;

    if (stmt.type === 'Local') {
      if (stmt.exprs.length > stmt.names.length) return null;
      if (stmt.exprs.length < stmt.names.length) {
        const last = stmt.exprs[stmt.exprs.length - 1];
        if (last && MULTI_RETURN.has(last.type)) return null;
      }
      for (const e of stmt.exprs) if (!expressionOk(e)) return null;
    }
    if (stmt.type === 'Assign') {
      if (stmt.op !== '=') return null;
      if (stmt.values.length !== stmt.targets.length) return null;
      for (const e of stmt.values) if (!expressionOk(e)) return null;
      for (const t of stmt.targets) if (!expressionOk(t)) return null;
    }
    if (stmt.type === 'CallStat' && !expressionOk(stmt.call)) return null;
  }

  // Closures or varargs anywhere in the subtree: leave it native.
  let dirty = false;
  for (const stmt of list) {
    eachNode(stmt, (n) => {
      if (n.type === 'Function' || n.type === 'Vararg') dirty = true;
    });
  }
  if (dirty) return null;

  return list;
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/** Per-build opcode permutation (one-to-many handler mapping). */
function opcodeMap(rng) {
  const names = Object.keys(OP);
  const values = names.map((n) => OP[n]);
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  const map = {};
  names.forEach((n, i) => { map[n] = values[i]; });
  return map;
}

/**
 * Emits the handler table. Every handler is written against the permuted opcode
 * numbers, so the opcode -> behaviour mapping differs on every build.
 */
function handlers(map, rng, flags) {
  const parts = [];
  const def = (op, body) => {
    parts.push(`__H[${map[op]}]=function(V) local r=V.r local k=V.k local b=V.b local p=V.p\n${body}\nend`);
  };

  def('NOP', 'return p+4');
  def('CONST', 'r[b[p+2]]=k[b[p+1]] return p+4');
  def('LOADG', 'r[b[p+2]]=_G[k[b[p+1]]] return p+4');
  def('STOREG', '_G[k[b[p+2]]]=r[b[p+1]] return p+4');
  def('MOVE', 'r[b[p+2]]=r[b[p+1]] return p+4');
  def('GETF', 'r[b[p+2]]=r[b[p+1]][k[b[p+3]]] return p+4');
  def('GETI', 'r[b[p+3]]=r[b[p+1]][r[b[p+2]]] return p+4');
  def('SETF', 'r[b[p+1]][k[b[p+2]]]=r[b[p+3]] return p+4');
  def('SETI', 'r[b[p+1]][r[b[p+2]]]=r[b[p+3]] return p+4');
  def('ADD', 'r[b[p+3]]=r[b[p+1]]+r[b[p+2]] return p+4');
  def('SUB', 'r[b[p+3]]=r[b[p+1]]-r[b[p+2]] return p+4');
  def('MUL', 'r[b[p+3]]=r[b[p+1]]*r[b[p+2]] return p+4');
  def('DIV', 'r[b[p+3]]=r[b[p+1]]/r[b[p+2]] return p+4');
  def('MOD', 'r[b[p+3]]=r[b[p+1]]%r[b[p+2]] return p+4');
  def('POW', 'r[b[p+3]]=r[b[p+1]]^r[b[p+2]] return p+4');
  def('CONCAT', 'r[b[p+3]]=r[b[p+1]]..r[b[p+2]] return p+4');
  def('UNM', 'r[b[p+2]]=-r[b[p+1]] return p+4');
  def('NOT', 'r[b[p+2]]=not r[b[p+1]] return p+4');
  def('LEN', 'r[b[p+2]]=#r[b[p+1]] return p+4');
  def('EQ', 'r[b[p+3]]=(r[b[p+1]]==r[b[p+2]]) return p+4');
  def('NE', 'r[b[p+3]]=(r[b[p+1]]~=r[b[p+2]]) return p+4');
  def('LT', 'r[b[p+3]]=(r[b[p+1]]<r[b[p+2]]) return p+4');
  def('LE', 'r[b[p+3]]=(r[b[p+1]]<=r[b[p+2]]) return p+4');
  def('JMP', 'return p+b[p+1]');            // relative: only backwards edges
  def('JMPA', 'return b[p+1]');              // absolute: patched forward edge
  def('JMPIF', 'if r[b[p+1]] then return b[p+2] end return p+4');
  def('JMPIFN', 'if not r[b[p+1]] then return b[p+2] end return p+4');
  def('CALL', [
    'local f=b[p+1] local n=b[p+2] local d=b[p+3]',
    'if n==0 then r[d]=r[f]()',
    'elseif n==1 then r[d]=r[f](r[f+1])',
    'elseif n==2 then r[d]=r[f](r[f+1],r[f+2])',
    'elseif n==3 then r[d]=r[f](r[f+1],r[f+2],r[f+3])',
    'elseif n==4 then r[d]=r[f](r[f+1],r[f+2],r[f+3],r[f+4])',
    'else r[d]=r[f](__U(r,f+1,f+n)) end',
    'return p+4',
  ].join(' '));
  def('RET', 'V.v=r[b[p+1]] return 0');
  def('NEWT', 'r[b[p+1]]={} return p+4');
  def('APPEND', 'local t=r[b[p+1]] t[#t+1]=r[b[p+2]] return p+4');

  if (flags.bitwise) {
    def('BAND', 'r[b[p+3]]=r[b[p+1]]&r[b[p+2]] return p+4');
    def('BOR', 'r[b[p+3]]=r[b[p+1]]|r[b[p+2]] return p+4');
    def('BXOR', 'r[b[p+3]]=r[b[p+1]]~r[b[p+2]] return p+4');
    def('SHL', 'r[b[p+3]]=r[b[p+1]]<<r[b[p+2]] return p+4');
    def('SHR', 'r[b[p+3]]=r[b[p+1]]>>r[b[p+2]] return p+4');
    def('IDIV', 'r[b[p+3]]=r[b[p+1]]//r[b[p+2]] return p+4');
    def('BNOT', 'r[b[p+2]]=~r[b[p+1]] return p+4');
  }

  // Definition order carries no meaning.
  for (let i = parts.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [parts[i], parts[j]] = [parts[j], parts[i]];
  }
  return parts.join('\n');
}

/** gcd, used to pick a multiplier that has a modular inverse. */
function gcd(a, b) {
  while (b) { [a, b] = [b, a % b]; }
  return a;
}

/** x*y mod m without exceeding 2^53 (both factors < 4099, so this is safe). */
function mulmod(a, b, m) {
  return (a * b) % m;
}

/** Modular inverse via the extended Euclidean algorithm. */
function modInverse(a, m) {
  let [oldR, r] = [a % m, m];
  let [oldS, s] = [1, 0];
  while (r !== 0) {
    const q = Math.floor(oldR / r);
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % m) + m) % m;
}

class VMRuntime {
  constructor(rng) {
    this.rng = rng;
    this.map = opcodeMap(rng);
    this.canon = {};
    for (const name of Object.keys(OP)) this.canon[OP[name]] = this.map[name];

    // Per-build opcode codec: stored = (op * mul + shift) % MOD.
    // `mul` must be coprime with MOD or the transform is not invertible.
    let mul = 0;
    for (let i = 0; i < 64; i++) {
      const candidate = 2 + Math.floor(rng() * (OPCODE_MOD - 2));
      if (gcd(candidate, OPCODE_MOD) === 1) { mul = candidate; break; }
    }
    if (!mul) mul = 2; // MOD is prime, so any value below it is coprime
    this.opMul = mul;
    this.opShift = Math.floor(rng() * OPCODE_MOD);
    this.inv = modInverse(this.opMul, OPCODE_MOD);

    this.bitwise = false;
    this.cached = null;
    this.used = false;
    this.blocks = 0;
  }

  /** Handed to each Program so emit() stores the encoded opcode. */
  codec() {
    return { mul: this.opMul, shift: this.opShift, perm: this.canon };
  }

  markBitwise() { this.bitwise = true; }

  /** Runtime source; emitted once, only when at least one block was virtualized. */
  code() {
    if (!this.used) return '';
    if (!this.cached) {
      this.cached = [
        'local __U=table.unpack or unpack',
        'local __H={}',
        'local function __vm(r,k,b)',
        'local V={r=r,k=k,b=b,p=1}',
        // Decode: stored = 1 + ((op*mul+shift) % MOD), so
        //   op = ((stored-1-shift) % MOD) * inv % MOD
        `while V.p~=0 do V.p=__H[((b[V.p]-1-${this.opShift})%${OPCODE_MOD})*${this.inv}%${OPCODE_MOD}](V) end`,
        'return V.v',
        'end',
        handlers(this.map, this.rng, { bitwise: this.bitwise }),
      ].join('\n');
    }
    return this.cached;
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Compiles a statement list into Lua that runs it on the VM.
 *
 * @param {object[]} statements  eligible statement list
 * @param {object} deps { runtime, strRef(value)->lua, num(value)->lua, fresh(hint) }
 * @param {object} limits { maxOps, minOps }
 * @returns {{code: string, ops: number, regs: number, constants: number}|null}
 */
function virtualizeBlock(statements, deps, limits) {
  const list = isEligible(statements);
  if (!list) return null;

  const limitsIn = limits || {};
  const minOps = limitsIn.minOps || 2;
  const maxOps = limitsIn.maxOps || 400;

  const compiler = new Compiler();
  // Bind the build's opcode codec before anything is emitted, so every quad
  // (including jump patch slots) uses this build's encoding.
  if (deps.runtime && deps.runtime.codec) {
    const c = deps.runtime.codec();
    compiler.p.setOpcodeCodec(c.mul, c.shift, c.perm);
  }
  try {
    for (const stmt of list) compiler.statement(stmt);
  } catch (err) {
    if (err instanceof ObfuscatorError) return null; // unsupported construct
    throw err;
  }

  const program = compiler.p;
  // Every program needs an explicit exit: without a trailing RET the dispatch
  // loop would read past the end of the bytecode.
  if (!compiler.returns) program.emit('RET', 0, 0, 0);

  if (program.opCount < minOps || program.opCount > maxOps) return null;

  for (const op of program.usedOps) {
    if (LUAU_ONLY.has(op)) deps.runtime.markBitwise();
  }

  // The program already stores opcodes in this build's *final* encoding, so the
  // quads are copied verbatim. (Mapping through `canon` here would look up
  // encoded numbers in a canonical->permuted table and yield nil.)
  const bytecode = program.code.slice();

  const constants = program.constants.map((value) => {
    if (typeof value === 'string') return deps.strRef(value);
    if (value === null) return 'nil';
    if (value === true) return 'true';
    if (value === false) return 'false';
    return deps.num(value);
  });

  const regName = deps.fresh('r');
  const constName = deps.fresh('k');
  const codeName = deps.fresh('b');

  const lines = ['do', `local ${regName}={}`];
  for (const s of compiler.syncIn) {
    lines.push(`${regName}[${s.reg}]=${bindingName(s.binding)}`);
  }
  lines.push(`local ${constName}={${constants.join(',')}}`);
  lines.push(`local ${codeName}={${bytecode.join(',')}}`);
  const call = `__vm(${regName},${constName},${codeName})`;
  if (compiler.returns) {
    // Order matters: run the program, copy captured locals back out, THEN
    // return. Syncing before the call would copy stale values, and a `return`
    // before the sync would make the sync unreachable.
    const resultName = deps.fresh('v');
    lines.push(`local ${resultName}=${call}`);
    for (const s of compiler.syncOut) {
      lines.push(`${bindingName(s.binding)}=${regName}[${s.reg}]`);
    }
    lines.push(`return ${resultName}`);
  } else {
    lines.push(call);
    for (const s of compiler.syncOut) {
      lines.push(`${bindingName(s.binding)}=${regName}[${s.reg}]`);
    }
  }
  lines.push('end');

  deps.runtime.used = true;
  deps.runtime.blocks += 1;

  return {
    code: lines.join('\n'),
    ops: program.opCount,
    regs: program.regs,
    constants: program.constants.length,
    returns: compiler.returns,
  };
}

function bindingName(binding) {
  return binding && binding.newName ? binding.newName : '?';
}

module.exports = {
  OP, LUAU_ONLY, VMRuntime, virtualizeBlock, isEligible, opcodeMap, handlers,
};
