'use strict';

const { Lexer } = require('./lexer');
const { LuaSyntaxError } = require('./errors');

const UNARY_PRIORITY = 12;

// [left, right] binding powers. `..` and `^` are right associative.
const BINARY_PRIORITY = {
  'or': [1, 1],
  'and': [2, 2],
  '<': [3, 3], '>': [3, 3], '<=': [3, 3], '>=': [3, 3], '~=': [3, 3], '==': [3, 3],
  '|': [4, 4],
  '~': [5, 5],
  '&': [6, 6],
  '<<': [7, 7], '>>': [7, 7],
  '..': [9, 8],
  '+': [10, 10], '-': [10, 10],
  '*': [11, 11], '/': [11, 11], '//': [11, 11], '%': [11, 11],
  '^': [14, 13],
};

const UNARY_OPS = new Set(['-', 'not', '#', '~']);

const BLOCK_END = new Set(['end', 'else', 'elseif', 'until']);

class Parser {
  constructor(source) {
    this.lexer = new Lexer(source);
    this.tokens = this.lexer.tokenize();
    this.pos = 0;
    this.comments = this.lexer.comments;
    this.source = source;
  }

  // ---- token helpers -------------------------------------------------------

  get tok() { return this.tokens[this.pos]; }
  peek(n) { return this.tokens[this.pos + (n || 0)] || this.tokens[this.tokens.length - 1]; }
  next() { return this.tokens[this.pos++]; }

  error(msg, token) {
    const t = token || this.tok;
    throw new LuaSyntaxError(msg, t.line, t.column, this.lineText(t.line));
  }

  lineText(line) { return (this.source.split(/\r\n|\n|\r/)[line - 1] || '').trim(); }

  isOp(v) { return this.tok.type === 'op' && this.tok.value === v; }
  isKw(v) { return this.tok.type === 'keyword' && this.tok.value === v; }
  isName(v) { return this.tok.type === 'name' && (v === undefined || this.tok.value === v); }

  expectOp(v) {
    if (!this.isOp(v)) this.error(`expected '${v}' near '${this.tok.value}'`);
    return this.next();
  }

  expectKw(v) {
    if (!this.isKw(v)) this.error(`expected '${v}' near '${this.tok.value}'`);
    return this.next();
  }

  expectName() {
    if (!this.isName()) this.error(`expected a name near '${this.tok.value}'`);
    return this.next();
  }

  // ---- entry --------------------------------------------------------------

  parseChunk() {
    const body = this.parseBlock();
    if (this.tok.type !== 'eof') this.error(`unexpected '${this.tok.value}'`);
    return { type: 'Chunk', body, comments: this.comments, source: this.source };
  }

  parseBlock() {
    const body = [];
    while (!this.isBlockEnd()) {
      if (this.tok.type === 'eof') break;
      if (this.isKw('return')) { body.push(this.parseReturn()); break; }
      const stmt = this.parseStatement();
      if (stmt) {
        body.push(stmt);
        // A `return`/`break` ends the block in Lua 5.1 grammar; keep parsing
        // anyway so Luau-only tricks (goto after return) still work.
      }
    }
    return body;
  }

  isBlockEnd() {
    if (this.tok.type === 'eof') return true;
    return this.tok.type === 'keyword' && BLOCK_END.has(this.tok.value);
  }

  // ---- statements ---------------------------------------------------------

  parseStatement() {
    const t = this.tok;

    if (t.type === 'op' && t.value === ';') { this.next(); return null; }

    if (t.type === 'op' && t.value === '::') {
      this.next();
      const name = this.expectName().value;
      this.expectOp('::');
      return { type: 'Label', name, line: t.line };
    }

    if (t.type === 'keyword') {
      switch (t.value) {
        case 'if': return this.parseIf();
        case 'while': return this.parseWhile();
        case 'do': return this.parseDo();
        case 'for': return this.parseFor();
        case 'repeat': return this.parseRepeat();
        case 'function': return this.parseFunctionStatement();
        case 'local': return this.parseLocal();
        case 'break': this.next(); return { type: 'Break', line: t.line };
        case 'goto': this.next(); return { type: 'Goto', label: this.expectName().value, line: t.line };
        case 'return': return this.parseReturn();
        default:
          this.error(`unexpected '${t.value}'`);
      }
    }

    // Luau contextual keywords arrive as plain names.
    //   type Name = ...        /  export type Name = ...
    if (this.isName('type') && this.peek(1).type === 'name') {
      const after = this.peek(2);
      if (after.type === 'op' && ['=', '<'].includes(after.value)) {
        this.skipTypeDeclaration();
        return null;
      }
    }
    if (this.isName('export') && this.peek(1).type === 'name' && this.peek(1).value === 'type') {
      this.skipTypeDeclaration();
      return null;
    }

    if (this.isName('continue')) {
      const nxt = this.peek(1);
      const continues = nxt.type === 'keyword' || nxt.type === 'eof' || nxt.type === 'op';
      if (continues) { this.next(); return { type: 'Continue', line: t.line }; }
    }

    return this.parseExprStatement();
  }

  parseIf() {
    const line = this.next().line;
    const clauses = [];
    let cond = this.parseExpression();
    this.expectKw('then');
    let body = this.parseBlock();
    clauses.push({ cond, body });
    let elseBody = null;
    for (;;) {
      if (this.isKw('elseif')) {
        this.next();
        const c = this.parseExpression();
        this.expectKw('then');
        const b = this.parseBlock();
        clauses.push({ cond: c, body: b });
        continue;
      }
      if (this.isKw('else')) {
        this.next();
        elseBody = this.parseBlock();
      }
      break;
    }
    this.expectKw('end');
    return { type: 'If', clauses, elseBody, line };
  }

  parseWhile() {
    const line = this.next().line;
    const cond = this.parseExpression();
    this.expectKw('do');
    const body = this.parseBlock();
    this.expectKw('end');
    return { type: 'While', cond, body, line };
  }

  parseDo() {
    const line = this.next().line;
    const body = this.parseBlock();
    this.expectKw('end');
    return { type: 'Do', body, line };
  }

  parseRepeat() {
    const line = this.next().line;
    const body = this.parseBlock();
    this.expectKw('until');
    const cond = this.parseExpression();
    return { type: 'Repeat', body, cond, line };
  }

  parseFor() {
    const line = this.next().line;
    const first = this.expectName().value;
    if (this.isOp(':')) { this.next(); this.skipAnnotation(); }
    if (this.isOp('=')) {
      this.next();
      const start = this.parseExpression();
      this.expectOp(',');
      const limit = this.parseExpression();
      let step = null;
      if (this.isOp(',')) { this.next(); step = this.parseExpression(); }
      this.expectKw('do');
      const body = this.parseBlock();
      this.expectKw('end');
      return { type: 'NumericFor', name: first, start, limit, step, body, line };
    }
    const names = [first];
    for (;;) {
      if (!this.isOp(',')) break;
      this.next();
      names.push(this.expectName().value);
      if (this.isOp(':')) { this.next(); this.skipAnnotation(); }
    }
    this.expectKw('in');
    const exprs = this.parseExpressionList();
    this.expectKw('do');
    const body = this.parseBlock();
    this.expectKw('end');
    return { type: 'GenericFor', names, exprs, body, line };
  }

  parseFunctionStatement() {
    const line = this.next().line;
    const base = this.expectName().value;
    const path = [];
    let method = null;
    for (;;) {
      if (this.isOp('.')) { this.next(); path.push(this.expectName().value); continue; }
      if (this.isOp(':')) { this.next(); method = this.expectName().value; break; }
      break;
    }
    const func = this.parseFunctionBody(line, false);
    // `function obj:m()` gets an implicit first parameter `self`.
    if (method) func.isMethod = true;
    return { type: 'FunctionDecl', base, path, method, func, line };
  }

  parseLocal() {
    const line = this.next().line;
    if (this.isKw('function')) {
      this.next();
      const name = this.expectName().value;
      const func = this.parseFunctionBody(line, false);
      return { type: 'LocalFunction', name, func, line };
    }
    const names = [];
    for (;;) {
      const t = this.expectName();
      let attr = null;
      if (this.isOp(':')) {
        this.next();
        this.skipAnnotation();
      } else if (this.isOp('<')) {
        // Luau type attributes: local s <const>
        this.next();
        attr = this.expectName().value;
        this.expectOp('>');
      }
      names.push({ name: t.value, attr, line: t.line });
      if (this.isOp(',') && this.peek(1).type === 'name') { this.next(); continue; }
      break;
    }
    let exprs = [];
    if (this.isOp('=')) { this.next(); exprs = this.parseExpressionList(); }
    return { type: 'Local', names, exprs, line };
  }

  parseReturn() {
    const t = this.next();
    let exprs = [];
    const stop = this.tok.type === 'eof'
      || this.isOp(';')
      || (this.tok.type === 'keyword' && BLOCK_END.has(this.tok.value));
    if (!stop) exprs = this.parseExpressionList();
    if (this.isOp(';')) this.next();
    return { type: 'Return', exprs, line: t.line };
  }

  isAssignable(expr) {
    return expr.type === 'Name' || expr.type === 'Index';
  }

  parseExprStatement() {
    const line = this.tok.line;
    const first = this.parseSuffixedExpression();

    if (this.isOp('=') || this.isOp(',')) {
      const targets = [first];
      while (this.isOp(',')) { this.next(); targets.push(this.parseSuffixedExpression()); }
      for (const t of targets) {
        if (!this.isAssignable(t)) this.error('cannot assign to this expression');
      }
      this.expectOp('=');
      const values = this.parseExpressionList();
      return { type: 'Assign', targets, values, op: '=', line };
    }

    // Luau compound assignment (+= -= *= /= //= %= ^= ..=)
    const compound = ['+=', '-=', '*=', '/=', '//=', '%=', '^=', '..='];
    if (this.tok.type === 'op' && compound.includes(this.tok.value)) {
      const opTok = this.next();
      if (!this.isAssignable(first)) this.error('cannot assign to this expression');
      const values = this.parseExpressionList();
      return { type: 'Assign', targets: [first], values, op: opTok.value, line };
    }

    if (first.type !== 'Call' && first.type !== 'MethodCall') {
      this.error('syntax error: expression is not a statement', { line, column: 1 });
    }
    return { type: 'CallStat', call: first, line };
  }

  // ---- expressions --------------------------------------------------------

  parseExpressionList() {
    const list = [this.parseExpression()];
    while (this.isOp(',')) { this.next(); list.push(this.parseExpression()); }
    return list;
  }

  parseExpression(limit) {
    const min = limit === undefined ? 0 : limit;
    let left;
    const t = this.tok;

    const isUnary = (t.type === 'op' && UNARY_OPS.has(t.value)) || (t.type === 'keyword' && t.value === 'not');
    if (isUnary) {
      this.next();
      const operand = this.parseExpression(UNARY_PRIORITY);
      left = { type: 'Unary', op: t.value, operand, line: t.line };
    } else {
      left = this.parseSimpleExpression();
    }

    for (;;) {
      const tk = this.tok;
      let opValue = null;
      if (tk.type === 'op' && BINARY_PRIORITY[tk.value]) opValue = tk.value;
      else if (tk.type === 'keyword' && BINARY_PRIORITY[tk.value]) opValue = tk.value;
      if (!opValue) break;
      const [lp, rp] = BINARY_PRIORITY[opValue];
      if (lp <= min) break;
      this.next();
      const right = this.parseExpression(rp);
      left = { type: 'Binary', op: opValue, left, right, line: tk.line };
    }
    return left;
  }

  parseSimpleExpression() {
    const t = this.tok;
    if (t.type === 'number') { this.next(); return { type: 'Number', value: t.value, raw: t.raw, line: t.line }; }
    if (t.type === 'string') {
      this.next();
      return {
        type: 'String', value: t.value, raw: t.raw, body: t.body,
        quote: t.quote, level: t.level, line: t.line,
      };
    }
    if (t.type === 'keyword') {
      if (t.value === 'nil') { this.next(); return { type: 'Nil', line: t.line }; }
      if (t.value === 'true') { this.next(); return { type: 'True', line: t.line }; }
      if (t.value === 'false') { this.next(); return { type: 'False', line: t.line }; }
      if (t.value === 'function') {
        this.next();
        return this.parseFunctionBody(t.line, true);
      }
    }
    if (t.type === 'op') {
      if (t.value === '...') { this.next(); return { type: 'Vararg', line: t.line }; }
      if (t.value === '{') return this.parseTable();
    }
    return this.parseSuffixedExpression();
  }

  parsePrimaryExpression() {
    const t = this.tok;
    if (t.type === 'name') {
      this.next();
      return { type: 'Name', name: t.value, line: t.line, start: t.start, end: t.end };
    }
    if (t.type === 'op' && t.value === '(') {
      this.next();
      const expr = this.parseExpression();
      this.expectOp(')');
      return { type: 'Paren', expr, line: t.line };
    }
    this.error(`unexpected '${t.value}' in expression`);
  }

  parseSuffixedExpression() {
    let expr = this.parsePrimaryExpression();

    for (;;) {
      const t = this.tok;
      if (t.type === 'op' && t.value === '.') {
        this.next();
        const name = this.expectName();
        expr = { type: 'Index', obj: expr, key: { type: 'String', value: name.value, raw: null, line: name.line }, computed: false, line: t.line };
        continue;
      }
      if (t.type === 'op' && t.value === '[') {
        this.next();
        const key = this.parseExpression();
        this.expectOp(']');
        expr = { type: 'Index', obj: expr, key, computed: true, line: t.line };
        continue;
      }
      if (t.type === 'op' && t.value === ':') {
        this.next();
        const method = this.expectName().value;
        const args = this.parseCallArguments();
        expr = { type: 'MethodCall', obj: expr, method, args, line: t.line };
        continue;
      }
      if (t.type === 'op' && (t.value === '(' || t.value === '{')) {
        const args = this.parseCallArguments();
        expr = { type: 'Call', func: expr, args, line: t.line };
        continue;
      }
      if (t.type === 'string') {
        const args = this.parseCallArguments();
        expr = { type: 'Call', func: expr, args, line: t.line };
        continue;
      }
      break;
    }
    return expr;
  }

  parseCallArguments() {
    const t = this.tok;
    if (t.type === 'string') {
      // f"str" / f[[str]]
      this.next();
      return [{
        type: 'String', value: t.value, raw: t.raw, body: t.body,
        quote: t.quote, level: t.level, line: t.line,
      }];
    }
    if (t.type === 'op' && t.value === '{') return [this.parseTable()];
    this.expectOp('(');
    if (this.isOp(')')) { this.next(); return []; }
    const args = this.parseExpressionList();
    this.expectOp(')');
    return args;
  }

  parseTable() {
    const line = this.expectOp('{').line;
    const fields = [];
    while (!this.isOp('}')) {
      if (this.isOp('[')) {
        this.next();
        const key = this.parseExpression();
        this.expectOp(']');
        this.expectOp('=');
        const value = this.parseExpression();
        fields.push({ kind: 'computed', key, value });
      } else if (this.tok.type === 'name' && this.peek(1).type === 'op' && this.peek(1).value === '=') {
        const name = this.next();
        this.next(); // '='
        const value = this.parseExpression();
        fields.push({ kind: 'named', name: name.value, value, line: name.line });
      } else {
        const value = this.parseExpression();
        fields.push({ kind: 'positional', value });
      }
      if (this.isOp(',') || this.isOp(';')) this.next();
      else break;
    }
    this.expectOp('}');
    return { type: 'Table', fields, line };
  }

  parseFunctionBody(line, isExpression) {
    this.expectOp('(');
    const params = [];
    let vararg = false;
    if (!this.isOp(')')) {
      for (;;) {
        if (this.isOp('...')) { this.next(); vararg = true; break; }
        const t = this.expectName();
        let type = null;
        if (this.isOp(':')) {
          this.next();
          type = this.skipAnnotation();
        }
        params.push({ name: t.value, type, line: t.line });
        if (!this.isOp(',')) break;
        this.next();
      }
    }
    this.expectOp(')');
    // Luau return-type annotation:  function f(): number
    if (this.isOp(':')) { this.next(); this.skipAnnotation(); }
    const body = this.parseBlock();
    this.expectKw('end');
    return { type: 'Function', params, vararg, body, line, isExpression };
  }

  /**
   * Skips a Luau type annotation. Types are erased by the obfuscator, so the
   * tokens only need to be consumed correctly, including function types like
   * `(a: number) -> string`.
   */
  skipAnnotation() {
    let consumed = '';
    let depth = 0;
    for (;;) {
      const t = this.tok;
      if (t.type === 'eof') return consumed;
      if (depth === 0) {
        const startsExpr = t.type === 'number' || t.type === 'string'
          || (t.type === 'keyword' && ['function', 'nil', 'true', 'false', 'not'].includes(t.value));
        if (startsExpr) return consumed;
        if (t.type === 'op' && t.value === '(' && consumed.length > 0) return consumed;
        if (t.type === 'op' && [')', '}', ']', ';', ',', '='].includes(t.value)) return consumed;
        if (t.type === 'keyword' && consumed.length > 0) return consumed;
      }
      if (t.type === 'op' && ['(', '{', '[', '<'].includes(t.value)) depth++;
      if (t.type === 'op' && [')', '}', ']', '>'].includes(t.value)) {
        if (depth === 0) return consumed;
        depth--;
      }
      consumed += (consumed ? ' ' : '') + t.value;
      this.next();
      if (depth === 0) {
        const nxt = this.tok;
        const continues = nxt.type === 'op' && ['|', '?', '.', '->', '&', '..', '<', '>', ':'].includes(nxt.value);
        if (!continues) return consumed;
      }
    }
  }

  /**
   * Consumes `type Name<T> = ...` / `export type ...` (types are erased).
   * The alias is skipped with brace tracking plus a line heuristic, because a
   * type may span lines but a new statement always starts on a new line.
   */
  skipTypeDeclaration() {
    if (this.isName('export')) this.next();
    if (this.isName('type')) this.next();
    this.expectName();
    // Generic parameter list or the `=` that starts the alias.
    let depth = 0;
    while (this.tok.type !== 'eof') {
      const t = this.tok;
      if (t.type === 'op') {
        if (['(', '{', '[', '<'].includes(t.value)) depth++;
        else if ([')', '}', ']', '>'].includes(t.value)) depth--;
        else if (depth === 0 && t.value === '=') { this.next(); break; }
        else if (depth === 0) return; // no alias body (e.g. `type X`)
      }
      this.next();
    }
    // Skip the alias itself.
    depth = 0;
    let lastLine = this.tok.line;
    const CONTINUES = new Set(['|', '&', '->', '?', '.', ',', '=', '{', '(', '[', '<']);
    while (this.tok.type !== 'eof') {
      const t = this.tok;
      if (depth === 0 && t.line > lastLine) {
        // A new line at depth 0 ends the alias unless the previous token was
        // an operator that continues the type.
        return;
      }
      if (t.type === 'op') {
        if (['(', '{', '[', '<'].includes(t.value)) depth++;
        else if ([')', '}', ']', '>'].includes(t.value)) {
          if (depth === 0) return;
          depth--;
        }
      }
      lastLine = t.line;
      this.next();
      void CONTINUES;
    }
  }

  /**
   * Skips a Luau type annotation. Types are erased by the obfuscator, so the
   * tokens only need to be consumed correctly, including function types like
   * `(a: number) -> string`.
   */
  skipAnnotation() {
    let consumed = '';
    let depth = 0;
    for (;;) {
      const t = this.tok;
      if (t.type === 'eof') return consumed;
      if (depth === 0) {
        const startsExpr = t.type === 'number' || t.type === 'string'
          || (t.type === 'keyword' && ['function', 'nil', 'true', 'false', 'not'].includes(t.value));
        if (startsExpr) return consumed;
        if (t.type === 'op' && t.value === '(' && consumed.length > 0) return consumed;
        if (t.type === 'op' && [')', '}', ']', ';', ',', '='].includes(t.value)) return consumed;
        if (t.type === 'keyword' && consumed.length > 0) return consumed;
      }
      if (t.type === 'op' && ['(', '{', '[', '<'].includes(t.value)) depth++;
      if (t.type === 'op' && [')', '}', ']', '>'].includes(t.value)) {
        if (depth === 0) return consumed;
        depth--;
      }
      consumed += (consumed ? ' ' : '') + t.value;
      this.next();
      if (depth === 0) {
        const nxt = this.tok;
        const continues = nxt.type === 'op' && ['|', '?', '.', '->', '&', '..', '<', '>', ':'].includes(nxt.value);
        if (!continues) return consumed;
      }
    }
  }

  /**
   * Consumes `type Name<T> = ...` / `export type ...` (types are erased).
   * The alias is skipped with bracket tracking plus a line heuristic: a type
   * may span lines, but a new statement always starts on a new line.
   */
  skipTypeDeclaration() {
    if (this.isName('export')) this.next();
    if (this.isName('type')) this.next();
    this.expectName();
    // Skip the generic parameter list or reach the `=` that starts the alias.
    let depth = 0;
    while (this.tok.type !== 'eof') {
      const t = this.tok;
      if (t.type === 'op') {
        if (['(', '{', '[', '<'].includes(t.value)) depth++;
        else if ([')', '}', ']', '>'].includes(t.value)) depth--;
        else if (depth === 0 && t.value === '=') { this.next(); break; }
        else if (depth === 0) return; // alias without a body: `type X`
      }
      this.next();
    }
    // Skip the alias expression itself. A line break only ends the alias when
    // neither the previous nor the current token is a continuation (`|`, `&`,
    // `->`, ...), which keeps multi-line unions like `type X =\n | 'a'` intact.
    depth = 0;
    let lastLine = this.tok.line;
    let prev = null;
    const TRAILING = new Set(['|', '&', '->', '?', '.', ',', '=', '(', '{', '[', '<', ':']);
    const LEADING = new Set(['|', '&', '->', '?', '.', ')', '}', ']', '>']);
    while (this.tok.type !== 'eof') {
      const t = this.tok;
      if (depth === 0 && t.line > lastLine) {
        const trailing = prev && TRAILING.has(prev);
        const leading = t.type === 'op' && LEADING.has(t.value);
        if (!trailing && !leading) return; // new statement
      }
      if (t.type === 'op') {
        if (['(', '{', '[', '<'].includes(t.value)) depth++;
        else if ([')', '}', ']', '>'].includes(t.value)) {
          if (depth === 0) return;
          depth--;
        }
      }
      lastLine = t.line;
      prev = t.type === 'op' ? t.value : t.type;
      this.next();
    }
  }
}

function parse(source) {
  return new Parser(source).parseChunk();
}

module.exports = { parse, Parser };
