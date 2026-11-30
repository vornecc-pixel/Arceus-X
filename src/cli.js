#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { obfuscateSafe, normalizeOptions, PRESETS } = require('./lua/engine');
const { LuaSyntaxError } = require('./lua/errors');
const { compareExecution, luaAvailable } = require('./verify');

const HELP = `
ARC3USX Lua/Luau obfuscator

Usage:
  node src/cli.js <input.lua> [options]
  cat script.lua | node src/cli.js - [options]

Options:
  -o, --out <file>        Write output to a file (default: stdout)
  -p, --preset <name>     light | balanced | strong | max   (default: strong)
      --strings <mode>    encrypted | table | keep      (default: encrypted)
      --names <style>     hex | readable | letters      (default: hex)
      --numbers <style>   hex | plain                   (default: hex)
      --junk <n>          Dead-code blocks to inject     (default: 0)
      --seed <text>       Reproducible output            (default: random)
      --indent <kind>     spaces | tab                   (default: spaces)
      --vm <mode>         off | blocks                    (default: blocks)
      --no-vm             Disable code virtualization
      --no-wrap           Do not wrap the body in a function
      --globals           Alias read-only standard globals
      --banner            Prepend a banner comment
      --verify            Execute both versions and compare stdout
      --stats             Print a JSON report to stderr
  -h, --help              Show this help
  -v, --version           Show version

Exit codes:
  0 success · 1 error · 2 behavioural verification failed
`;

function parseArgs(argv) {
  const opts = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '-h': case '--help': console.log(HELP.trim()); process.exit(0); break;
      case '-v': case '--version': console.log(require('../package.json').version); process.exit(0); break;
      case '-o': case '--out': opts.out = next(); break;
      case '--strings': opts.strings = next(); break;
      case '--names': opts.names = next(); break;
      case '--numbers': opts.numbers = next(); break;
      case '--junk': opts.junk = Number(next()); break;
      case '--seed': opts.seed = next(); break;
      case '--indent': opts.indent = next(); break;
      case '-p': case '--preset': {
        const preset = next();
        if (!PRESETS[preset]) die(`unknown preset ${preset} (light|balanced|strong|max)`);
        Object.assign(opts, PRESETS[preset]);
        break;
      }
      case '--flatten': opts.flatten = next(); break;
      case '--constants': opts.constants = next(); break;
      case '--indirect': opts.indirect = next(); break;
      case '--opaque': opts.opaque = Number(next()); break;
      case '--vm': opts.vm = next(); break;
      case '--no-vm': opts.vm = 'off'; break;
      case '--self-defend': opts.selfDefend = true; break;
      case '--no-wrap': opts.wrapFunction = false; break;
      case '--globals': opts.globals = true; break;
      case '--banner': opts.banner = true; break;
      case '--verify': opts.verify = true; break;
      case '--stats': opts.statsOnly = true; break;
      default:
        if (arg.startsWith('-') && arg !== '-') die(`unknown option ${arg}`);
        files.push(arg);
    }
  }
  return { opts, files };
}

function die(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function main() {
  const { opts, files } = parseArgs(process.argv.slice(2));
  if (files.length === 0) { console.error(HELP.trim()); process.exit(1); }

  let source;
  const input = files[0];
  try {
    source = input === '-'
      ? fs.readFileSync(0, 'utf8')
      : fs.readFileSync(path.resolve(input), 'utf8');
  } catch (err) {
    die(`cannot read ${input}: ${err.message}`);
  }

  let result;
  try {
    result = obfuscateSafe(source, normalizeOptions(opts));
  } catch (err) {
    if (err instanceof LuaSyntaxError) {
      console.error(`syntax error at line ${err.line}, column ${err.column}: ${err.message}`);
      if (err.snippet) console.error(`  ${err.snippet}`);
      process.exit(1);
    }
    die(err.message);
  }

  if (result.attempts.length > 1) {
    console.error('note: protection was reduced until the output compiled:');
    for (const attempt of result.attempts) console.error(`  - ${attempt}`);
  }

  if (opts.out) {
    fs.writeFileSync(path.resolve(opts.out), result.code, 'utf8');
    console.error(`wrote ${result.stats.outputBytes} bytes to ${opts.out}`);
  } else {
    process.stdout.write(result.code);
  }

  if (opts.statsOnly) console.error(JSON.stringify(result.stats, null, 2));

  if (opts.verify) {
    if (!luaAvailable()) {
      console.error('note: --verify needs python3 + lupa; skipping behavioural check');
    } else {
      const cmp = compareExecution(source, result.code);
      if (cmp.ran && cmp.match) {
        console.error('verify: OK — original and obfuscated output match');
      } else if (cmp.ran) {
        console.error('verify: FAILED — behaviour differs');
        console.error(`  original  : ${JSON.stringify(cmp.outA)}`);
        console.error(`  obfuscated: ${JSON.stringify(cmp.outB)}`);
        if (cmp.errA) console.error(`  original error  : ${cmp.errA}`);
        if (cmp.errB) console.error(`  obfuscated error: ${cmp.errB}`);
        process.exit(2);
      }
    }
  }
}

if (require.main === module) main();
