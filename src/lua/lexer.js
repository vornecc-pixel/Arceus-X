'use strict';

const { LuaSyntaxError } = require('./errors');

const KEYWORDS = new Set([
  'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
  'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
  'true', 'until', 'while',
]);

// Longest first so greedy matching works.
const OPERATORS = [
  '...', '..=', '//=', '>>=', '<<=',
  '..', '==', '~=', '<=', '>=', '::', '->', '//', '<<', '>>', '|>',
  '+=', '-=', '*=', '/=', '%=', '^=', '&', '|',
  '+', '-', '*', '/', '%', '^', '#', '<', '>', '=', '(', ')', '{', '}',
  '[', ']', ';', ':', ',', '.', '?',
];

class Token {
  constructor(type, value, line, column, extra) {
    this.type = type;
    this.value = value;
    this.line = line;
    this.column = column;
    if (extra) Object.assign(this, extra);
  }
  get isName() { return this.type === 'name'; }
  get isKw() { return this.type === 'keyword'; }
  get isOp() { return this.type === 'op'; }
  isOpVal(v) { return this.type === 'op' && this.value === v; }
  isKwVal(v) { return this.type === 'keyword' && this.value === v; }
}

/**
 * Tokenizes Lua 5.1 / Luau source.
 *
 * Every token records its exact source span (`start`, `end`) so the string
 * obfuscator can copy literal text verbatim instead of re-emitting it.
 */
class Lexer {
  constructor(source) {
    this.src = source;
    this.pos = 0;
    this.line = 1;
    this.col = 1;
    this.length = source.length;
    this.comments = [];
    this.longBracketDepths = new Set();
  }

  error(msg) {
    throw new LuaSyntaxError(msg, this.line, this.col, this.lineText(this.line));
  }

  lineText(line) {
    const all = this.src.split(/\r\n|\n|\r/);
    return all[line - 1] || '';
  }

  peek(n) { return this.src[this.pos + (n || 0)]; }

  advance(n) {
    const count = n || 1;
    for (let i = 0; i < count; i++) {
      const ch = this.src[this.pos++];
      if (ch === '\n') { this.line++; this.col = 1; } else if (ch !== '\r') { this.col++; }
    }
  }

  tokenize() {
    const tokens = [];
    // Skip a shebang / BOM at the very beginning.
    if (this.src.charCodeAt(0) === 0xfeff) this.advance(1);
    if (this.src.startsWith('#!')) {
      while (this.pos < this.length && this.src[this.pos] !== '\n') this.advance(1);
    }

    for (;;) {
      this.skipWhitespaceAndComments();
      if (this.pos >= this.length) {
        tokens.push(new Token('eof', '<eof>', this.line, this.col, { start: this.pos, end: this.pos }));
        return tokens;
      }
      tokens.push(this.readToken());
    }
  }

  skipWhitespaceAndComments() {
    for (;;) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
        this.advance(1);
        continue;
      }
      if (ch === '-' && this.peek(1) === '-') {
        const startLine = this.line;
        this.advance(2);
        // Long comment --[[ ... ]] / --[==[ ... ]==]
        const depth = this.longBracketLevel(this.pos);
        if (depth !== -1) {
          const text = this.readLongBracket(depth);
          this.comments.push({ text, line: startLine, long: true });
        } else {
          const start = this.pos;
          while (this.pos < this.length && this.src[this.pos] !== '\n') this.advance(1);
          this.comments.push({ text: this.src.slice(start, this.pos), line: startLine, long: false });
        }
        continue;
      }
      break;
    }
  }

  /** Returns the number of '=' in a `[==[` opener at index, or -1. */
  longBracketLevel(index) {
    if (this.src[index] !== '[') return -1;
    let i = index + 1;
    let level = 0;
    while (this.src[i] === '=') { level++; i++; }
    return this.src[i] === '[' ? level : -1;
  }

  readLongBracket(level) {
    this.advance(1 + level + 1); // consume [==[
    const close = ']' + '='.repeat(level) + ']';
    // A newline immediately after the opener is skipped per the Lua spec.
    if (this.src[this.pos] === '\r' && this.src[this.pos + 1] === '\n') this.advance(2);
    else if (this.src[this.pos] === '\n' || this.src[this.pos] === '\r') this.advance(1);
    const start = this.pos;
    const idx = this.src.indexOf(close, this.pos);
    if (idx === -1) this.error('unfinished long string/comment');
    const text = this.src.slice(start, idx);
    this.advance(idx - this.pos + close.length);
    return { text, level };
  }

  readToken() {
    const start = this.pos;
    const line = this.line;
    const col = this.col;
    const ch = this.peek();

    // Identifiers / keywords
    if (/[A-Za-z_]/.test(ch)) {
      while (this.pos < this.length && /[A-Za-z0-9_]/.test(this.peek())) this.advance(1);
      const value = this.src.slice(start, this.pos);
      return new Token(KEYWORDS.has(value) ? 'keyword' : 'name', value, line, col, { start, end: this.pos });
    }

    // Numbers (hex, binary, decimal, exponents, Luau underscores)
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(this.peek(1)))) {
      return this.readNumber(start, line, col);
    }

    // Quoted strings
    if (ch === '"' || ch === "'") return this.readQuotedString(start, line, col);

    // Long strings
    if (ch === '[') {
      const level = this.longBracketLevel(this.pos);
      if (level !== -1) {
        const { text } = this.readLongBracket(level);
        return new Token('string', text, line, col, {
          start, end: this.pos, quote: 'long', level, raw: this.src.slice(start, this.pos),
        });
      }
    }

    for (const op of OPERATORS) {
      if (this.src.startsWith(op, this.pos)) {
        this.advance(op.length);
        return new Token('op', op, line, col, { start, end: this.pos });
      }
    }

    this.error(`unexpected character '${ch}'`);
  }

  readNumber(start, line, col) {
    const src = this.src;
    let i = this.pos;
    const isHex = src[i] === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X');
    const isBin = src[i] === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B');
    if (isHex || isBin) {
      i += 2;
      while (i < this.length && /[0-9a-fA-F_.]/.test(src[i])) {
        if (src[i] === '.' && isBin) break;
        i++;
        if (i < this.length && /[pP]/.test(src[i]) && isHex) { i++; if (/[+-]/.test(src[i])) i++; }
      }
    } else {
      while (i < this.length && /[0-9_]/.test(src[i])) i++;
      if (src[i] === '.') { i++; while (i < this.length && /[0-9_]/.test(src[i])) i++; }
      if (/[eE]/.test(src[i])) {
        i++;
        if (/[+-]/.test(src[i])) i++;
        while (i < this.length && /[0-9_]/.test(src[i])) i++;
      }
    }
    const raw = src.slice(start, i);
    this.advance(i - this.pos);
    const clean = raw.replace(/_/g, '');
    let value;
    if (isHex) value = parseInt(clean.slice(2).split('.')[0] || '0', 16);
    else if (isBin) value = parseInt(clean.slice(2), 2);
    else value = parseFloat(clean);
    if (Number.isNaN(value)) value = 0;
    return new Token('number', value, line, col, { start, end: this.pos, raw });
  }

  readQuotedString(start, line, col) {
    const quote = this.peek();
    this.advance(1);
    let i = this.pos;
    const src = this.src;
    while (i < this.length) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === quote) break;
      if (c === '\n') this.error('unfinished string');
      i++;
    }
    if (src[i] !== quote) this.error('unfinished string');
    const body = src.slice(this.pos, i);
    this.advance(i - this.pos + 1);
    return new Token('string', decodeEscapes(body), line, col, {
      start, end: this.pos, quote, raw: src.slice(start, this.pos), body,
    });
  }
}

/** Decodes Lua 5.1 / Luau escape sequences in a quoted-string body. */
function decodeEscapes(body) {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { out += c; continue; }
    const n = body[++i];
    switch (n) {
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      case '\n': out += '\n'; break;
      case '\r': out += '\n'; if (body[i + 1] === '\n') i++; break;
      case 'x': {
        const hex = body.slice(i + 1, i + 3);
        out += String.fromCharCode(parseInt(hex, 16) || 0);
        i += 2;
        break;
      }
      case 'z': {
        while (i + 1 < body.length && /\s/.test(body[i + 1])) i++;
        break;
      }
      case 'u': {
        if (body[i + 1] === '{') {
          const close = body.indexOf('}', i);
          const code = parseInt(body.slice(i + 2, close), 16) || 0;
          out += String.fromCodePoint(code);
          i = close;
        }
        break;
      }
      default:
        if (/[0-9]/.test(n)) {
          let digits = n;
          while (digits.length < 3 && /[0-9]/.test(body[i + 1])) digits += body[++i];
          out += String.fromCharCode(parseInt(digits, 10));
        } else if (n !== undefined) {
          out += n;
        }
    }
  }
  return out;
}

module.exports = { Lexer, Token, KEYWORDS, decodeEscapes };
