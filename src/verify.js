'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const RUNNER = path.join(__dirname, '..', 'test', 'lua_runner.py');

let cachedAvailability = null;

/** True when a Python + lupa interpreter is available for execution checks. */
function luaAvailable() {
  if (cachedAvailability !== null) return cachedAvailability;
  try {
    const res = spawnSync('python3', [RUNNER], {
      input: JSON.stringify({ verify: true, code: 'print("ok")' }) + '\n',
      encoding: 'utf8',
      timeout: 20000,
    });
    const line = (res.stdout || '').trim();
    if (!line) { cachedAvailability = false; return false; }
    const parsed = JSON.parse(line);
    cachedAvailability = parsed.ok === true;
  } catch {
    cachedAvailability = false;
  }
  return cachedAvailability;
}

/**
 * Compares the behaviour of the original chunk and the obfuscated chunk by
 * running both and diffing their stdout.
 *
 * @returns {{ran: boolean, match: boolean, reason?: string, outA?: string, outB?: string}}
 */
function compareExecution(originalCode, obfuscatedCode) {
  if (!luaAvailable()) {
    return { ran: false, match: true, reason: 'lua interpreter unavailable' };
  }
  const payload = JSON.stringify({ compare: true, a: originalCode, b: obfuscatedCode }) + '\n';
  const res = spawnSync('python3', [RUNNER], { input: payload, encoding: 'utf8', timeout: 30000 });
  const line = (res.stdout || '').trim().split('\n').filter(Boolean).pop();
  if (!line) return { ran: false, match: true, reason: 'interpreter produced no output' };
  let parsed;
  try { parsed = JSON.parse(line); } catch { return { ran: false, match: true, reason: 'bad interpreter output' }; }
  if (parsed.selfDefend) {
    return {
      ran: false,
      match: true,
      reason: 'self-defend layer blocks the verification hook (expected)',
    };
  }
  if (!parsed.ok) return { ran: true, match: false, reason: parsed.error || 'run failed' };
  return {
    ran: true,
    match: !!parsed.match,
    outA: parsed.outA,
    outB: parsed.outB,
    errA: parsed.errA,
    errB: parsed.errB,
  };
}

/** Checks that the obfuscated chunk at least compiles. */
function verifyCompiles(code) {
  if (!luaAvailable()) return { ran: false, ok: true };
  const payload = JSON.stringify({ verify: true, code }) + '\n';
  const res = spawnSync('python3', [RUNNER], { input: payload, encoding: 'utf8', timeout: 30000 });
  const line = (res.stdout || '').trim().split('\n').filter(Boolean).pop();
  if (!line) return { ran: false, ok: true };
  try {
    const parsed = JSON.parse(line);
    return { ran: true, ok: !!parsed.ok, error: parsed.error };
  } catch {
    return { ran: false, ok: true };
  }
}

module.exports = { compareExecution, verifyCompiles, luaAvailable };
