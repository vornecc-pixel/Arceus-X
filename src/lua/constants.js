'use strict';

/**
 * Runtime constant table.
 *
 * Instead of writing a literal where it is used, constants are stored once in a
 * table that is built at load time from *scrambled* literals:
 *
 *     local __n={}
 *     __n[17]=0x1f3c-0x1e0a          -- 0x1f3c - 0x1e0a == the real value
 *
 * So the value the program actually uses never appears in the file, and integer
 * constants are no longer greppable. Splitting also lets `x*4096` become
 * `x*__n[3]+x*__n[9]`, breaking simple pattern matching.
 */
class RuntimeTables {
  /**
   * @param {Payload} payload  string payload (reused for `_G["name"]` lookups)
   * @param {function} rng     seeded PRNG
   */
  constructor(payload, rng) {
    this.payload = payload;
    this.rng = rng;
    this.entries = [];               // { index, stored, salt }
    this.byValue = new Map();
    this.nextIndex = 3;
  }

  randInt(lo, hi) {
    return lo + Math.floor(this.rng() * (hi - lo + 1));
  }

  /** Registers a number, returning the reference expression `__n[i]`. */
  scalar(value) {
    const key = String(value);
    if (this.byValue.has(key)) return this.byValue.get(key).ref;
    // `stored - salt` must equal `value`, and both operands are emitted as
    // unsigned hex literals, so the salt has to dominate negative values.
    const salt = value < 0
      ? (-value) + this.randInt(1, 0xffff)
      : this.randInt(1, 0xffffff);
    const index = this.nextIndex++;
    this.nextIndex += this.randInt(0, 3);
    const entry = {
      index,
      stored: value + salt,   // emitted as a hex literal
      salt,
      ref: `__n[${index}]`,
    };
    this.byValue.set(key, entry);
    this.entries.push(entry);
    return entry.ref;
  }

  /** Registers a string and returns a payload reference to it. */
  str(value) {
    const r = this.payload.add(value, JSON.stringify(value));
    return r.ref;
  }

  get count() { return this.entries.length; }

  /**
   * Emits the table initialiser. Each entry is written as `stored - salt`, so
   * even the initialiser does not contain the value that will be used.
   */
  build() {
    if (this.entries.length === 0) return '';
    const lines = ['local __n={}'];
    for (const e of this.entries) {
      const stored = '0x' + e.stored.toString(16);
      const salt = '0x' + e.salt.toString(16);
      lines.push(`__n[${e.index}]=${stored}-${salt}`);
    }
    return lines.join('\n') + '\n';
  }
}

module.exports = { RuntimeTables };
