'use strict';

/**
 * Per-run entropy.
 *
 * Identifier names must be stable *within* a run (references and declarations
 * have to agree). The salt is drawn from the seed-derived PRNG once per run and
 * mixed into every generated name and into the string encoder, so:
 *   - the same seed reproduces byte-identical output (reproducible builds)
 *   - different seeds produce completely different names and payload keys
 */
class RunSalt {
  constructor(rng) {
    this.rng = rng;
    this.value = 0;
  }

  /** Draws the salt lazily, on the first generated name. */
  next() {
    this.value = (this.value * 1103515245 + 12345) & 0x7fffffff;
    return this.value;
  }

  salt() {
    if (this.value === 0) {
      this.value = Math.floor(this.rng() * 0xffffff) + 1;
    }
    return this.value;
  }

  /** A small rotation derived from the salt, used by the string encoder. */
  keyShift() {
    return this.salt() % 97;
  }
}

module.exports = { RunSalt };
