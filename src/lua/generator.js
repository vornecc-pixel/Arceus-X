'use strict';

const { ObfuscatorError } = require('./errors');

/**
 * Anti-debug prelude.
 *
 * Two deliberate refinements over a naive "any hook means tampering" check:
 *
 * 1. Only a *line* hook aborts. `debug.gethook()` returns (hook, mask, count);
 *    a stepper installs a line hook (`mask` contains "l"), while profilers,
 *    frame grabbers and benchmarkers use a call/return hook with a large count.
 *    Aborting on those killed legitimate hosts for no security benefit.
 * 2. The abort raises a *catchable table* rather than a bare string, so a host
 *    can `pcall` the chunk and show its own message. Abrupt string errors are
 *    indistinguishable from a genuinely broken script.
 *
 * This is advisory: it raises the cost of interactive step-debugging and
 * nothing more. It is not authoritative and must not be used to enforce rules.
 */
const SELF_DEFEND = `do
local d=rawget(_G,"debug")
if d and d.gethook then
  local ok,h,m=pcall(d.gethook)
  if ok and h~=nil and type(m)=="string" and string.find(m,"l",1,true) then
    error({code="E_DEBUG_HOOK",message="execution is being step-traced"},0)
  end
end
end
`;

const BINARY_PREC = {
  'or': 1, 'and': 2,
  '<': 3, '>': 3, '<=': 3, '>=': 3, '~=': 3, '==': 3,
  '|': 4, '~': 5, '&': 6, '<<': 7, '>>': 7,
  '..': 9, '+': 10, '-': 10, '*': 11, '/': 11, '//': 11, '%': 11, '^': 14,
};
const RIGHT_ASSOC = new Set(['..', '^']);
const UNARY_PREC = 12;
const ATOM_PREC = 100;

/**
 * Collects every string constant into a payload table. Strings are either kept
 * inline ('keep'), moved into a table of raw literals ('table'), or moved into
 * a hex-encoded, index-keyed payload decoded at load time ('encrypted').
 */
class Payload {
  constructor(mode, shift) {
    this.mode = mode;
    this.shift = (shift || 0) % 97;
    this.entries = new Map(); // value -> { index, raw, ascii }
    this.order = [];
    this.skipped = 0;
    this.runtimeNeeded = false;
  }

  /** Registers a string; returns { ref, index }. */
  add(value, rawLiteral) {
    if (this.mode === 'keep') return { ref: rawLiteral, index: -1, encoded: false };
    const key = value;
    if (this.entries.has(key)) {
      const e = this.entries.get(key);
      return this.ref(e, rawLiteral);
    }
    const ascii = /^[\x00-\x7F]*$/.test(value);
    const entry = {
      index: this.order.length + 1, // Lua arrays are 1-based
      value,
      raw: rawLiteral,
      ascii,
    };
    this.entries.set(key, entry);
    this.order.push(entry);
    return this.ref(entry, rawLiteral);
  }

  ref(entry, rawLiteral) {
    if (this.mode === 'encrypted' && !entry.ascii) {
      // Non-ASCII bytes cannot be re-encoded safely without knowing the source
      // file encoding, so keep the original literal instead of corrupting it.
      this.skipped++;
      return { ref: rawLiteral, index: -1, encoded: false };
    }
    if (this.mode === 'encrypted') this.runtimeNeeded = true;
    return {
      ref: this.mode === 'encrypted'
        ? `__d(__P[${entry.index}],${entry.index + this.shift})`
        : `__S[${entry.index}]`,
      index: entry.index,
      encoded: this.mode === 'encrypted',
    };
  }

  /** Emits the payload table declaration. */
  build() {
    if (this.mode === 'keep' || this.order.length === 0) return '';
    const parts = [];
    for (const e of this.order) {
      if (this.mode === 'encrypted') {
        parts.push(encrypt(e.value, e.index, this.shift));
      } else {
        parts.push(e.raw || JSON.stringify(e.value));
      }
    }
    const name = this.mode === 'encrypted' ? '__P' : '__S';
    // Chunk the declaration so long payloads stay on readable lines.
    // Each emitted line keeps its own trailing comma so the table stays valid
    // when it is split across several lines.
    const lines = [];
    let line = '';
    parts.forEach((p, i) => {
      const piece = p + (i < parts.length - 1 ? ',' : '');
      if (line && line.length + piece.length > 160) { lines.push(line); line = ''; }
      line += piece;
    });
    if (line) lines.push(line);
    return `local ${name}={\n${lines.join('\n')}}\n`;
  }

  get count() { return this.order.length; }
}

/**
 * Encode a string into a hex payload. The per-character key depends on the
 * character index, the entry index and a per-run shift, so the same string
 * encodes differently between builds.
 */
function encrypt(value, index, shift) {
  const offset = index + (shift || 0);
  let out = '';
  for (let n = 1; n <= value.length; n++) {
    const code = value.charCodeAt(n - 1) & 0xff;
    const key = ((n * 7 + offset * 13) % 251) + 1;
    out += ((code + key) % 256).toString(16).padStart(2, '0');
  }
  return out === '' ? '""' : `"${out}"`;
}

/** The decoder emitted once, ahead of the payload. */
function encryptRuntime() {
  return [
    'local __b,__c,__q,__t,__g=string.byte,string.char,table.concat,tonumber,string.gsub',
    'local function __d(h,i)local n=0 return(__g(h,"%x%x",function(p)n=n+1 local k=((n*7+i*13)%251)+1 return __c((__t(p,16)-k)%256)end))end',
    '',
  ].join('\n');
}

class Generator {
  constructor(payload, options) {
    this.payload = payload;
    this.options = options || {};
    this.rng = options.rng || Math.random;
    this.tables = options.tables || null;          // ObfTables (runtime constants)
    this.flatten = options.flatten || 'off';
    this.flattenMin = options.flattenMin || 2;
    this.constants = options.constants || 'off';   // 'off' | 'split'
    this.vm = options.vm || null;                  // VMRuntime (code virtualization)
    this.vmMaxOps = options.vmMaxOps || 400;
    this.virtualized = 0;
    this.indirect = options.indirect || 'off';     // 'off' | 'read' | 'all'
    this.aliasAll = options.aliasGlobals || false;
    this.inAssignedName = false;
    this.freshCounter = 0;
    this.flattenedBlocks = 0;
    this.flattenDepth = 0;   // >0 while emitting a flattened block's subtree
    this.virtualizeDepth = 0; // >0 while emitting virtualized bytecode
    this.vmOps = 0;
    this.aliasMap = new Map();          // global name -> local alias
    this.aliasDecls = [];               // lines emitted at chunk level
    this.numberStyle = this.options.numberStyle || 'hex';
    this.indentText = this.options.indent === 'tab' ? '\t' : '  ';
    this.indentLevel = 0;
    this.out = [];
    this.hasTopLevelReturn = false;
  }

  emit(line) {
    this.out.push(this.indentText.repeat(this.indentLevel) + line);
  }

  /** Integer in [lo, hi]. */
  randInt(lo, hi) {
    return lo + Math.floor(this.rng() * (hi - lo + 1));
  }

  /**
   * Globals that may be captured into a chunk-level local alias. Anything
   * mutated through such an alias (e.g. a `_G.foo` assignment) is excluded,
   * and `--globals` is required, so this is opt-in.
   */
  globalAlias(name) {
    if (!this.aliasAll || this.inAssignedName) return null;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
    if (this.aliasMap.has(name)) return this.aliasMap.get(name);
    if (name === '_G' || name === '_ENV' || name === 'require' || name === 'loadstring') return null;
    const alias = this.fresh('g');
    this.aliasMap.set(name, alias);
    // `local __g1 = rawget(_G,"print")` keeps a single global lookup and works
    // for functions, tables and plain values.
    const key = this.tables ? this.tables.str(name) : JSON.stringify(name);
    this.aliasDecls.push(`local ${alias}=rawget(_G,${key})`);
    return alias;
  }

  /** A fresh identifier that cannot collide with anything the user wrote. */
  fresh(hint) {
    const name = `__${hint || 't'}${(this.freshCounter++).toString(36)}`;
    return name;
  }

  /**
   * Builds a Number AST node. `plain` skips the runtime-constant table, which
   * is used for compiler-injected values (dispatch codes) that gain nothing
   * from obfuscation and would only balloon the table.
   */
  numberNode(value, plain) {
    return { type: 'Number', value, raw: String(value), line: 0, plain: !!plain };
  }

  /**
   * Obfuscates an integer constant: splits it across two runtime entries, or
   * wraps it in an opaque `v = ((v + b) - b)` expression.
   */
  constantCode(value) {
    if (this.constants === 'off' || !this.tables) return null;
    const v = value < 0 ? -value : value;
    if (!Number.isInteger(v) || v > 0x7fffffff) return null;
    const sign = value < 0 ? '-' : '';
    const form = this.randInt(0, 2);
    if (form === 0) {
      const lo = this.randInt(0, 0xffff);
      const hi = v - lo;
      const a = this.tables.scalar(lo);
      const b = v - lo === 0 ? null : this.tables.scalar(hi);
      return b ? `(${sign}${a}+${b})` : `${sign}${a}`;
    }
    if (form === 1) {
      // Additive split of the operand itself: x*v == x*lo + x*hi.
      const lo = this.randInt(0, Math.max(0, v - 1));
      const hi = v - lo;
      return `(${sign}${this.tables.scalar(lo)}+${this.tables.scalar(hi)})`;
    }
    const b = this.randInt(1, 0xffff);
    const stored = this.tables.scalar(v + b);
    return `((${stored})-${this.tables.scalar(b)})`;
  }

  // ---- entry --------------------------------------------------------------

  /**
   * Composes the final program: decoder runtime + payload table + body.
   * Must be called *after* every string has been registered with the payload.
   */
  generateFinal(body) {
    const payloadCode = this.payload.build();
    const header = this.options.banner ? '-- protected by arc3us-x\n' : '';
    void header;
    const runtime = this.payload.mode === 'encrypted' && this.payload.runtimeNeeded
      ? encryptRuntime()
      : '';
    const decl = payloadCode ? payloadCode + '\n' : '';
    const tablesCode = this.tables ? this.tables.build() : '';
    const aliases = this.aliasDecls.length ? this.aliasDecls.join('\n') + '\n' : '';
    const defend = this.options.selfDefend ? SELF_DEFEND : '';
    const vmCode = this.vm ? this.vm.code() : '';
    const head = `${defend}${runtime}${decl}${tablesCode}${aliases}${vmCode ? vmCode + '\n' : ''}`;
    const wrapped = this.options.wrap === 'function' && !this.hasTopLevelReturn;
    let program;
    if (wrapped) {
      // The decoder/payload stay at chunk level so the wrapped body can see them.
      program = `${header}${head}local function __z()\n${indent(body, this.indentText)}\nend\n__z()\n`;
    } else {
      program = `${header}${head}${body}\n`;
    }
    return program.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  /** Convenience wrapper used by tests: generates a whole chunk. */
  generate(chunk) {
    this.emitBlock(chunk.body, true);
    return this.generateFinal(this.out.join('\n'));
  }

  /**
   * A top-level `return` is meaningful to the loader (`loadstring(...)()`
   * returns it), so such chunks must never be wrapped in a function.
   */
  detectTopLevelReturn(body) {
    this.hasTopLevelReturn = body.some((s) => s && s.type === 'Return');
  }

  emitBlock(list, topLevel) {
    // Code virtualization runs first: it replaces whole statement runs with a
    // bytecode program, which is a much stronger transformation than flattening.
    if (this.virtualizeDepth === 0) {
      const virtualized = this.maybeVirtualize(list);
      if (virtualized) {
        this.virtualizeDepth += 1;
        for (const line of virtualized.split('\n')) this.emit(line);
        this.virtualizeDepth -= 1;
        return;
      }
    }

    // Only flatten at the outermost level of a block: the replacement node
    // itself contains a `while`/`if` whose nested lists must not be flattened
    // again, or the pass would recurse into its own output.
    const flattened = this.flattenDepth === 0 ? this.maybeFlatten(list) : null;
    const items = flattened ? [flattened] : list;
    if (flattened) this.flattenDepth++;
    for (const stmt of items) {
      if (!stmt) continue;
      this.stmt(stmt);
    }
    if (flattened) this.flattenDepth--;
  }

  /**
   * Translates an eligible statement run into a bytecode program for the VM.
   * Returns the emitted Lua, or null when the block is not eligible.
   */
  maybeVirtualize(list) {
    if (!this.vm || !list || list.length === 0) return null;
    const { virtualizeBlock } = require('./vm');
    const payload = this.payload;
    const tables = this.tables;
    const numberStyle = this.numberStyle;
    const result = virtualizeBlock(list, {
      runtime: this.vm,
      strRef: (value) => {
        const r = payload.add(value, JSON.stringify(value));
        return r.ref;
      },
      num: (value) => (tables && this.constants !== 'off' ? tables.scalar(value) : String(value)),
      fresh: (hint) => this.fresh(hint),
    }, { maxOps: this.vmMaxOps });
    if (!result) return null;
    void numberStyle;
    this.virtualized += 1;
    this.vmOps = (this.vmOps || 0) + result.ops;
    return result.code;
  }

  /**
   * Applies control-flow flattening to a block when it is profitable and safe.
   * Returns the replacement statement, or null to emit the block normally.
   */
  maybeFlatten(list) {
    if (this.flatten === 'off') return null;
    if (!list || list.length < 2) return null;
    const { flattenBlock } = require('./cff');
    const result = flattenBlock(list, this, {
      mode: this.flatten,
      minStatements: this.flattenMin,
    });
    if (result) this.flattenedBlocks++;
    return result;
  }

  // ---- statements ---------------------------------------------------------

  stmt(node) {
    switch (node.type) {
      case 'Local': {
        const preset = node.presetBindings || [];
        const names = node.names.map((n, i) => preset[i]
          || (n.binding && n.binding.newName ? n.binding.newName : n.name));
        // `local a,b = f(...)`: skipping the expression would lose trailing
        // return values, so never "optimise" this away.
        if (node.exprs.length) {
          this.emit(`local ${names.join(',')}=${this.exprList(node.exprs)}`);
        } else if (names.length > 8) {
          // Hoisted declaration lists can be very long; wrap them for sanity.
          for (let i = 0; i < names.length; i += 8) {
            this.emit(`local ${names.slice(i, i + 8).join(',')}`);
          }
        } else {
          this.emit(`local ${names.join(',')}`);
        }
        break;
      }
      case 'LocalFunction': {
        const name = node.binding && node.binding.newName ? node.binding.newName : node.name;
        this.emit(`local function ${name}(${this.params(node.func)})`);
        this.indentLevel++;
        const savedDepth = this.flattenDepth;
        const savedVDepth = this.virtualizeDepth;
        this.flattenDepth = 0;
        this.virtualizeDepth = 0;
        this.emitBlock(node.func.body, false);
        this.flattenDepth = savedDepth;
        this.virtualizeDepth = savedVDepth;
        this.indentLevel--;
        this.emit('end');
        break;
      }
      case 'FunctionDecl': {
        const base = node.baseBinding && node.baseBinding.newName ? node.baseBinding.newName : node.base;
        let target = base;
        for (const p of node.path) target += `.${p}`;
        if (node.method) target += `:${node.method}`;
        this.emit(`function ${target}(${this.params(node.func)})`);
        this.indentLevel++;
        const savedDepth = this.flattenDepth;
        const savedVDepth = this.virtualizeDepth;
        this.flattenDepth = 0;
        this.virtualizeDepth = 0;
        this.emitBlock(node.func.body, false);
        this.flattenDepth = savedDepth;
        this.virtualizeDepth = savedVDepth;
        this.indentLevel--;
        this.emit('end');
        break;
      }
      case 'Assign': {
        this.inAssignedName = true;
        const targets = node.targets.map((t) => this.expr(t, 0)).join(',');
        this.inAssignedName = false;
        if (node.op === '=') {
          this.emit(`${targets}=${this.exprList(node.values)}`);
        } else {
          this.emit(`${targets}${node.op}${this.exprList(node.values)}`);
        }
        break;
      }
      case 'CallStat':
        this.emit(this.expr(node.call, 0));
        break;
      case 'Do':
        this.emit('do');
        this.indentLevel++;
        this.emitBlock(node.body, false);
        this.indentLevel--;
        this.emit('end');
        break;
      case 'While':
        this.emit(`while ${this.expr(node.cond, 0)} do`);
        this.indentLevel++;
        this.emitBlock(node.body, false);
        this.indentLevel--;
        this.emit('end');
        break;
      case 'Repeat':
        this.emit('repeat');
        this.indentLevel++;
        this.emitBlock(node.body, false);
        this.indentLevel--;
        this.emit(`until ${this.expr(node.cond, 0)}`);
        break;
      case 'If': {
        node.clauses.forEach((clause, i) => {
          const kw = i === 0 ? 'if' : 'elseif';
          this.emit(`${kw} ${this.expr(clause.cond, 0)} then`);
          this.indentLevel++;
          this.emitBlock(clause.body, false);
          this.indentLevel--;
        });
        if (node.elseBody) {
          this.emit('else');
          this.indentLevel++;
          this.emitBlock(node.elseBody, false);
          this.indentLevel--;
        }
        this.emit('end');
        break;
      }
      case 'NumericFor': {
        const name = node.binding ? node.binding.newName : node.name;
        let head = `for ${name}=${this.expr(node.start, 0)},${this.expr(node.limit, 0)}`;
        if (node.step) head += `,${this.expr(node.step, 0)}`;
        this.emit(`${head} do`);
        this.indentLevel++;
        this.emitBlock(node.body, false);
        this.indentLevel--;
        this.emit('end');
        break;
      }
      case 'GenericFor': {
        const names = node.names.map((n, i) => (node.bindings && node.bindings[i] ? node.bindings[i].newName : n));
        this.emit(`for ${names.join(',')} in ${this.exprList(node.exprs)} do`);
        this.indentLevel++;
        this.emitBlock(node.body, false);
        this.indentLevel--;
        this.emit('end');
        break;
      }
      case 'Return': {
        if (node.exprs.length === 0) this.emit('return');
        else this.emit(`return ${this.exprList(node.exprs)}`);
        break;
      }
      case 'Break': this.emit('break'); break;
      case 'Continue': this.emit('continue'); break;
      case 'Goto': this.emit(`goto ${node.label}`); break;
      case 'Label': this.emit(`::${node.name}::`); break;
      default:
        throw new ObfuscatorError(`cannot generate statement '${node.type}'`);
    }
  }

  params(func) {
    const names = func.params.map((p, i) => (func.paramBindings && func.paramBindings[i] ? func.paramBindings[i].newName : p.name));
    if (func.vararg) names.push('...');
    return names.join(',');
  }

  exprList(list) {
    return list.map((e) => this.expr(e, 0)).join(',');
  }

  // ---- expressions --------------------------------------------------------

  expr(node, minPrec) {
    const prec = this.precedence(node);
    let code = this.exprRaw(node);
    if (prec < minPrec) code = `(${code})`;
    return code;
  }

  precedence(node) {
    switch (node.type) {
      case 'Binary': return BINARY_PREC[node.op] || 0;
      case 'Unary': return UNARY_PREC;
      case 'Number': return ATOM_PREC;
      case 'String': return ATOM_PREC;
      case 'Nil': case 'True': case 'False': return ATOM_PREC;
      case 'Name': return ATOM_PREC;
      case 'Vararg': return ATOM_PREC;
      case 'Index': case 'Call': case 'MethodCall': case 'Table': return ATOM_PREC;
      default: return ATOM_PREC;
    }
  }

  exprRaw(node) {
    switch (node.type) {
      case 'Name': {
        // An identifier that differs from the source name was already resolved
        // to a (renamed) local by scope analysis: emit it verbatim and never
        // treat it as a global.
        if (node.identifier && node.identifier !== node.name) return node.identifier;
        const name = node.name;
        // Compiler-injected names (dispatch variables) always start with `__`.
        if (name.startsWith('__')) return name;
        if (node.binding && node.binding.newName) return node.identifier || name;
        if (!node.binding) {
          const alias = this.globalAlias(name);
          if (alias) return alias;
          if (this.indirect !== 'off' && !this.inAssignedName && this.tables) {
            return `_G[${this.tables.str(name)}]`;
          }
        }
        return name;
      }
      case 'Number': {
        const v = node.value;
        // Never rewrite the implicit `0`/`1` of for-loop bounds separately;
        // they are handled by the same path, which is fine.
        const constCode = (this.inAssignedName || node.plain) ? null : this.constantCode(v);
        if (constCode) return constCode;
        if (this.numberStyle === 'hex' && Number.isInteger(v) && Math.abs(v) <= 0xFFFFFFFF && v >= 0) {
          return '0x' + v.toString(16);
        }
        if (Number.isFinite(v)) return formatNumber(v);
        return node.raw;
      }
      case 'String': {
        if (!node.raw) {
          // Synthetic key from `obj.field` — must stay a literal field access.
          return JSON.stringify(node.value);
        }
        if (!this.payload) return node.raw;
        const r = this.payload.add(node.value, node.raw);
        return r.ref;
      }
      case 'Nil': return 'nil';
      case 'True': return 'true';
      case 'False': return 'false';
      case 'Vararg': return '...';
      case 'Paren': return `(${this.expr(node.expr, 0)})`;
      case 'Unary': {
        const operand = this.expr(node.operand, UNARY_PREC);
        const op = node.op === 'not' ? 'not ' : node.op;
        // `- -x` must not collapse into `--x` (a comment).
        const needsSpace = node.op === '-' && operand.startsWith('-');
        return needsSpace ? `- ${operand}` : `${op}${operand}`;
      }
      case 'Binary': {
        const prec = BINARY_PREC[node.op];
        const rightAssoc = RIGHT_ASSOC.has(node.op);
        const leftMin = rightAssoc ? prec + 1 : prec;
        const rightMin = rightAssoc ? prec : prec + 1;
        const left = this.expr(node.left, leftMin);
        const right = this.expr(node.right, rightMin);
        if (node.op === 'and' || node.op === 'or') return `${left} ${node.op} ${right}`;
        // Spacing rules that keep the emitted text lexically identical to the AST:
        //   `a - -b`  would otherwise become `a--b` (a comment!)
        //   `1 .. 2`  would otherwise become `1..2`  (a malformed number)
        const spaceBefore = node.op === '-' && right.startsWith('-');
        const spaceAfter = node.op === '..' && /[0-9.]$/.test(left);
        if (spaceAfter) return `${left} ..${spaceBefore ? ' ' : ''}${right}`;
        if (spaceBefore) return `${left}- ${right}`;
        return `${left}${node.op}${right}`;
      }
      case 'Index': {
        if (!node.computed) {
          return `${this.expr(node.obj, ATOM_PREC)}.${node.key.value}`;
        }
        return `${this.expr(node.obj, ATOM_PREC)}[${this.expr(node.key, 0)}]`;
      }
      case 'Call':
        return `${this.expr(node.func, ATOM_PREC)}(${this.exprList(node.args)})`;
      case 'MethodCall':
        return `${this.expr(node.obj, ATOM_PREC)}:${node.method}(${this.exprList(node.args)})`;
      case 'Function': {
        const head = `function(${this.params(node)})`;
        const savedIndent = this.indentLevel;
        const savedOut = this.out;
        const savedDepth = this.flattenDepth;
        const savedVDepth = this.virtualizeDepth;
        this.flattenDepth = 0;
        this.virtualizeDepth = 0;
        this.out = [];
        this.indentLevel = savedIndent + 1;
        this.emitBlock(node.body, false);
        const body = this.out.join('\n');
        this.out = savedOut;
        this.indentLevel = savedIndent;
        this.flattenDepth = savedDepth;
        const pad = this.indentText.repeat(savedIndent);
        if (!body) return `${head} end`;
        return `${head}\n${body}\n${pad}end`;
      }
      case 'Table': {
        if (node.fields.length === 0) return '{}';
        const single = node.fields.length === 1 && node.fields[0].kind === 'positional';
        const items = node.fields.map((f) => {
          if (f.kind === 'computed') return `[${this.expr(f.key, 0)}]=${this.expr(f.value, 0)}`;
          if (f.kind === 'named') return `${f.name}=${this.expr(f.value, 0)}`;
          return this.expr(f.value, 0);
        });
        if (single) return `{${items[0]}}`;
        const savedIndent = this.indentLevel;
        this.indentLevel = savedIndent + 1;
        const pad = this.indentText.repeat(this.indentLevel);
        const closePad = this.indentText.repeat(savedIndent);
        this.indentLevel = savedIndent;
        return `{\n${items.map((i) => pad + i).join(',\n')}\n${closePad}}`;
      }
      default:
        throw new ObfuscatorError(`cannot generate expression '${node.type}'`);
    }
  }
}

function formatNumber(v) {
  if (Number.isInteger(v)) return String(v);
  let s = String(v);
  if (/e/i.test(s)) s = v.toFixed(14).replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

function indent(text, pad) {
  return text.split('\n').map((l) => (l ? pad + l : l)).join('\n');
}

module.exports = { Generator, Payload, encrypt, encryptRuntime, BINARY_PREC };
