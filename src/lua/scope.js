'use strict';

const KEYWORDS = new Set([
  'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
  'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
  'true', 'until', 'while', 'continue', 'type', 'export', 'typeof',
]);

const BUILTIN_GLOBALS = new Set([
  '_G', '_VERSION', 'assert', 'collectgarbage', 'dofile', 'error', 'getfenv',
  'getmetatable', 'ipairs', 'load', 'loadfile', 'loadstring', 'module', 'next',
  'pairs', 'pcall', 'print', 'rawequal', 'rawget', 'rawset', 'require', 'select',
  'setfenv', 'setmetatable', 'tonumber', 'tostring', 'type', 'unpack', 'xpcall',
  'coroutine', 'debug', 'io', 'math', 'os', 'package', 'string', 'table',
  'bit32', 'utf8', 'buffer', 'task', 'game', 'workspace', 'script', 'shared',
  'Enum', 'Instance', 'Vector2', 'Vector3', 'CFrame', 'Color3', 'UDim2', 'UDim',
  'Ray', 'Region3', 'NumberSequence', 'ColorSequence', 'TweenInfo', 'BrickColor',
  'Random', 'DateTime', 'tick', 'time', 'wait', 'spawn', 'delay', 'warn',
  'typeof', 'newproxy', 'getgenv', 'getrenv', 'getreg', 'identifyexecutor',
  'syn', 'request', 'http', 'printidentity', 'writefile', 'readfile', 'isfile',
  'listfiles', 'makefolder', 'delfile', 'appendfile', 'getcustomasset', 'base64',
  'loadstring', 'hookfunction', 'getrawmetatable', 'setreadonly', 'firetouchinterest',
]);

class Binding {
  constructor(name, kind, scope, node) {
    this.id = -1;
    this.name = name;
    this.kind = kind; // 'local' | 'param' | 'loop' | 'global'
    this.scope = scope;
    this.node = node;
    this.newName = null;
    this.refs = [];
  }
}

class Scope {
  constructor(parent, owner) {
    this.parent = parent;
    this.owner = owner;
    this.vars = new Map();
    this.children = [];
    if (parent) parent.children.push(this);
  }
  declare(binding) {
    // Redeclaring in the same block shadows the old one.
    this.vars.set(binding.name, binding);
    return binding;
  }
  lookup(name) {
    let scope = this;
    while (scope) {
      if (scope.vars.has(name)) return scope.vars.get(name);
      scope = scope.parent;
    }
    return null;
  }
  /** True when some *enclosing* scope binds this name (shadow capture risk). */
  lookupOuter(name) {
    let scope = this.parent;
    while (scope) {
      if (scope.vars.has(name)) return scope.vars.get(name);
      scope = scope.parent;
    }
    return null;
  }
}

/**
 * Builds the scope tree, links every Name node to its binding, and collects
 * the set of global names the program uses.
 */
class ScopeAnalyzer {
  constructor() {
    this.bindings = [];
    this.globalNames = new Set();
    this.root = null;
  }

  newBinding(name, kind, scope, node) {
    const b = new Binding(name, kind, scope, node);
    b.id = this.bindings.length;
    this.bindings.push(b);
    return b;
  }

  analyze(chunk) {
    this.root = new Scope(null, chunk);
    this.stmtList(chunk.body, this.root);
    return this;
  }

  // ---- statements ---------------------------------------------------------

  stmtList(list, scope) {
    for (const stmt of list) this.stmt(stmt, scope);
  }

  block(list, scope, owner) {
    const inner = new Scope(scope, owner);
    this.stmtList(list, inner);
    return inner;
  }

  stmt(node, scope) {
    switch (node.type) {
      case 'Local': {
        // RHS is resolved before the new locals exist (Lua semantics).
        for (const e of node.exprs) this.expr(e, scope);
        for (const n of node.names) {
          const b = this.newBinding(n.name, 'local', scope, node);
          n.binding = b;
          scope.declare(b);
        }
        break;
      }
      case 'LocalFunction': {
        const b = this.newBinding(node.name, 'local', scope, node);
        node.binding = b;
        scope.declare(b);
        this.func(node.func, scope);
        break;
      }
      case 'FunctionDecl': {
        const base = this.resolveName({ type: 'Name', name: node.base, line: node.line }, scope);
        node.baseBinding = base;
        this.func(node.func, scope);
        break;
      }
      case 'Assign': {
        for (const t of node.targets) this.expr(t, scope, { assign: true });
        for (const v of node.values) this.expr(v, scope);
        break;
      }
      case 'CallStat':
        this.expr(node.call, scope);
        break;
      case 'Do':
        this.block(node.body, scope, node);
        break;
      case 'While':
        this.expr(node.cond, scope);
        this.block(node.body, scope, node);
        break;
      case 'Repeat': {
        const inner = new Scope(scope, node);
        this.stmtList(node.body, inner);
        // `until` sees the body's locals (Lua 5.1).
        this.expr(node.cond, inner);
        break;
      }
      case 'If': {
        for (const clause of node.clauses) {
          this.expr(clause.cond, scope);
          this.block(clause.body, scope, node);
        }
        if (node.elseBody) this.block(node.elseBody, scope, node);
        break;
      }
      case 'NumericFor': {
        this.expr(node.start, scope);
        this.expr(node.limit, scope);
        if (node.step) this.expr(node.step, scope);
        const inner = new Scope(scope, node);
        const b = this.newBinding(node.name, 'loop', inner, node);
        node.binding = b;
        inner.declare(b);
        this.stmtList(node.body, inner);
        break;
      }
      case 'GenericFor': {
        for (const e of node.exprs) this.expr(e, scope);
        const inner = new Scope(scope, node);
        node.bindings = node.names.map((name) => {
          const b = this.newBinding(name, 'loop', inner, node);
          inner.declare(b);
          return b;
        });
        this.stmtList(node.body, inner);
        break;
      }
      case 'Return':
        for (const e of node.exprs) this.expr(e, scope);
        break;
      default:
        // Break / Continue / Goto / Label: nothing to resolve.
        break;
    }
  }

  func(node, scope) {
    const inner = new Scope(scope, node);
    node.scope = inner;
    if (node.isMethod) {
      // The implicit `self` of `function obj:method()` is a local, not a global.
      // It cannot be renamed (Lua inserts the parameter itself), so its new
      // name is its own name — but it must still *resolve*, otherwise passes
      // like global indirection would rewrite it to _G["self"].
      const selfBinding = this.newBinding('self', 'param', inner, node);
      selfBinding.newName = 'self';
      selfBinding.fixed = true;   // never passed through the name pool
      inner.declare(selfBinding);
    }
    node.paramBindings = node.params.map((p) => {
      const b = this.newBinding(p.name, 'param', inner, node);
      p.binding = b;
      inner.declare(b);
      return b;
    });
    this.stmtList(node.body, inner);
  }

  // ---- expressions --------------------------------------------------------

  resolveName(node, scope) {
    const binding = scope.lookup(node.name);
    if (binding) {
      binding.refs.push(node);
      node.binding = binding;
    } else {
      this.globalNames.add(node.name);
      node.binding = null;
    }
    return binding;
  }

  expr(node, scope, ctx) {
    if (!node) return;
    switch (node.type) {
      case 'Name':
        if (ctx && ctx.assign) {
          // Assignment target: resolve to a binding if one is in scope.
          const b = scope.lookup(node.name);
          if (b) { b.refs.push(node); node.binding = b; }
          else { this.globalNames.add(node.name); node.binding = null; }
        } else {
          this.resolveName(node, scope);
        }
        break;
      case 'Binary':
        this.expr(node.left, scope);
        this.expr(node.right, scope);
        break;
      case 'Unary':
        this.expr(node.operand, scope);
        break;
      case 'Paren':
        this.expr(node.expr, scope);
        break;
      case 'Index':
        this.expr(node.obj, scope);
        if (node.computed) this.expr(node.key, scope);
        break;
      case 'Call':
        this.expr(node.func, scope);
        for (const a of node.args) this.expr(a, scope);
        break;
      case 'MethodCall':
        this.expr(node.obj, scope);
        for (const a of node.args) this.expr(a, scope);
        break;
      case 'Function':
        this.func(node, scope);
        break;
      case 'Table':
        for (const f of node.fields) {
          if (f.kind === 'computed') { this.expr(f.key, scope); this.expr(f.value, scope); }
          else this.expr(f.value, scope);
        }
        break;
      default:
        break;
    }
  }
}

/**
 * Generates obfuscated identifier names that are guaranteed not to collide
 * with anything the original program mentions.
 */
class NamePool {
  /**
   * @param {Set<string>} forbidden every identifier the program mentions
   * @param {number} [salt] per-run number mixed into names so two builds of the
   *   same source (even with the same seed) do not produce identical output
   */
  constructor(forbidden, salt) {
    this.forbidden = forbidden;
    this.used = new Set();
    this.counter = 0;
    this.salt = (salt || 0) >>> 0;
  }

  next(style) {
    for (;;) {
      const n = this.counter++;
      let name;
      if (style === 'letters') {
        name = '_' + luaNumberLike(n, 4, 'abcdefghijklmnopqrstuvwxyz');
      } else if (style === 'readable') {
        name = '_' + toBase36(n);
      } else {
        // Mix the run salt in: still sequential, no longer predictable.
        const mixed = (n ^ this.salt) >>> 0;
        name = '_0x' + mixed.toString(16).padStart(6, '0').slice(-6);
      }
      if (KEYWORDS.has(name) || this.forbidden.has(name) || this.used.has(name)) continue;
      this.used.add(name);
      return name;
    }
  }
}

function toBase36(n) {
  return n.toString(36).replace(/[^a-z0-9]/g, '');
}

function luaNumberLike(n, width, alphabet) {
  let out = '';
  let v = n;
  do {
    out = alphabet[v % alphabet.length] + out;
    v = Math.floor(v / alphabet.length);
  } while (v > 0);
  return out.padStart(width, alphabet[0]);
}

/**
 * Renames every local binding (never globals) to a generated name.
 * Walks the AST after analysis and sets `node.identifier` on each Name node.
 */
function applyRenames(chunk, analyzer, options) {
  const style = options.nameStyle || 'hex';
  const forbidden = new Set([...analyzer.globalNames, ...KEYWORDS, ...BUILTIN_GLOBALS]);
  // Also forbid every original local name so a renamed local can never
  // shadow-capture a global that the original code reads.
  for (const b of analyzer.bindings) forbidden.add(b.name);
  // And every identifier text that appears anywhere in the source.
  collectIdentifiers(chunk, forbidden);

  const pool = new NamePool(forbidden, options.salt);
  const renameGlobals = !!options.renameGlobals;

  // Deterministic order: bindings are created in source order.
  for (const b of analyzer.bindings) {
    if (b.fixed) continue;            // e.g. the implicit `self`
    b.newName = pool.next(style);
  }

  // Only locals are renamed here. Globals keep their source name and are
  // optionally aliased later by the generator (which also emits the
  // corresponding `local alias = rawget(_G, ...)` declarations). Doing it in
  // both places produced identifiers that were referenced but never declared.
  walkStatements(chunk, (nameNode) => {
    if (nameNode.binding && nameNode.binding.newName) {
      nameNode.identifier = nameNode.binding.newName;
    } else {
      nameNode.identifier = nameNode.name;
    }
  });
  void renameGlobals;

  return { pool, bindings: analyzer.bindings };
}

/** Kept for API compatibility; alias caches are now always per-run. */
function resetGlobalAliasCache() {}

function collectIdentifiers(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) collectIdentifiers(n, out); return; }
  if (node.type === 'Name') { out.add(node.name); }
  if (node.type === 'Index' && !node.computed && node.key && node.key.value) out.add(node.key.value);
  if (node.type === 'Table' && node.fields) {
    for (const f of node.fields) if (f.kind === 'named') out.add(f.name);
  }
  if (node.type === 'Function') for (const p of node.params) out.add(p.name);
  if (node.type === 'Label' || node.type === 'Goto') out.add(node.name || node.label || '');
  if (node.names && Array.isArray(node.names)) {
    for (const n of node.names) out.add(typeof n === 'string' ? n : (n.name || ''));
  }
  if (node.type === 'MethodCall') out.add(node.method);
  if (node.type === 'FunctionDecl' && node.method) out.add(node.method);

  for (const key of Object.keys(node)) {
    if (key === 'binding' || key === 'bindings' || key === 'scope' || key === 'paramBindings') continue;
    const v = node[key];
    if (v && typeof v === 'object') collectIdentifiers(v, out);
  }
}

function walkStatements(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) walkStatements(n, fn); return; }
  if (node.type === 'Name' && typeof node.name === 'string') { fn(node); return; }
  for (const key of Object.keys(node)) {
    if (key === 'binding' || key === 'bindings' || key === 'scope' || key === 'paramBindings') continue;
    const v = node[key];
    if (v && typeof v === 'object') walkStatements(v, fn);
  }
}

module.exports = {
  ScopeAnalyzer, Scope, Binding, NamePool, applyRenames, resetGlobalAliasCache,
  collectIdentifiers, BUILTIN_GLOBALS, KEYWORDS,
};
