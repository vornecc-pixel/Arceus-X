'use strict';

/**
 * Error raised by the lexer / parser. Carries a source position so the web UI
 * can point the user at the offending line.
 */
class LuaSyntaxError extends Error {
  constructor(message, line, column, snippet) {
    super(message);
    this.name = 'LuaSyntaxError';
    this.line = line;
    this.column = column;
    this.snippet = snippet || '';
  }
}

/** Error raised by the obfuscator itself (bad options, unsupported input...). */
class ObfuscatorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ObfuscatorError';
  }
}

module.exports = { LuaSyntaxError, ObfuscatorError };
