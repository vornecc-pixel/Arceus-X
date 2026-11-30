# ARC3USX Lua / Luau Obfuscator

A self-hosted website + JSON API that protects Lua 5.1 and Luau source code
(Roblox scripts included). Zero npm dependencies — only Node 18+.

- **Web UI** — paste code, pick a protection level, copy or download the result
- **Control-flow flattening** — statement blocks become opaque dispatch loops
- **Encrypted string payload + split constants** — no readable strings, no
  greppable magic numbers
- **Fail-safe by construction** — every build is compiled with a real Lua
  interpreter before it is returned, and the pass set degrades automatically
  rather than ever emitting broken code
- **Behavioural self-check** — runs your original and the obfuscated chunk in a
  sandboxed interpreter and diffs stdout
- **Deterministic builds** — one seed reproduces byte-identical output
- **API + CLI** — automate it from CI or your own app

---

## Quick start

```bash
node src/server.js          # http://localhost:3000
```

Optional (enables the "self-verify by executing" checkbox):

```bash
pip install lupa            # gives the server a sandboxed Lua interpreter
```

Obfuscate a file from the terminal:

```bash
node src/cli.js ARC3USX.lua -o build/ARC3USX.lua --verify
```

Run the test suite (34 tests, including behavioural equivalence):

```bash
node test/run.js
```

---

## Protection levels

| Preset | What is on | Typical size | Notes |
| --- | --- | --- | --- |
| `light` | plain payload, hex numbers, renaming | ~1.1× | readable, fast to debug |
| `balanced` | encrypted strings, split constants, CFF in some blocks | ~2.9× | good default for shipping |
| `strong` *(default)* | full CFF, split constants, junk + opaque guards | ~2.9× | recommended |
| `max` | strong + `_G` indirection + letter names | ~2.9× | slowest at runtime |

Applied to the bundled 2,536-line `ARC3USX.lua`: ~90 KB of source becomes
~245 KB (≈2.9×), ~88 blocks are flattened and ~3,600 constants are moved into
the runtime table, in ~200 ms.

## What it actually does

| Stage | What happens |
| --- | --- |
| Lexing | Full Lua 5.1 + Luau tokenizer: long strings/comments, hex/binary/underscore numbers, escape sequences, compound assignment (`+=`), `continue`, `?` types |
| Parsing | Recursive-descent parser with correct operator precedence, producing an AST. Luau `type` / `export type` aliases and type annotations are erased |
| Scope analysis | Every local, parameter and loop variable is bound to its scope. Reads/writes are linked, so closures and shadowing stay correct |
| Renaming | Locals and parameters become `_0x9f3a12`-style names. Globals (`print`, `game`, `Instance`, …) are **never** renamed |
| Payload | String literals move into a table; in `encrypted` mode each character is shifted with an index- and run-dependent key and decoded at load time. Numeric literals become hex |
| Emission | Code is re-generated with its original semantics: parentheses are inserted where precedence requires them, `a - -b` keeps its space, `1 .. 2` cannot become a malformed number |
| Control-flow flattening | A statement block becomes `while true do if pc==0x… then … elseif … else break end end` with opaque, non-sequential case numbers. Declarations are hoisted so later branches still see them |
| Constant splitting | Integers move into a runtime table built from scrambled literals (`__n[17]=0x1f3c-0x1e0a`), so `4096` never appears verbatim |
| Global indirection | Optional `_G["print"]` lookups through the encrypted payload; optional chunk-level aliases (`local __g1=rawget(_G, …)`) |
| Anti-debug | Optional prelude that aborts when a `debug` hook is installed |
| Fail-safe ladder | The output is compiled with a real interpreter; if a pass ever produced something uncompilable, the build is retried with progressively safer settings and the response reports which level survived |
| Verification | With `lupa` installed, both versions are executed in a sandbox and their stdout is compared |

### Why flattening is conservative

A block is **not** flattened when it contains a `break`/`continue` (Lua 5.1
`break` is not goto-based — moving it into a dispatch loop would re-bind it),
a `return`, a `goto`/label, or a self-referencing declaration like
`local f = function() return f() end`. Those are exactly the cases where a naive
flattener silently changes behaviour; the pass refuses instead, and the engine
profiles what it skipped.

### Performance

Flattened code runs through a dispatch loop, so it is slower than the original —
typically a small constant factor per flattened block. Keep `light` or
`balanced` for hot paths (render loops, per-frame code) and `strong`/`max` for
setup code, loaders and licence checks.

### What it deliberately does **not** do

- **No custom bytecode VM.** A VM would mostly add crash risk and a long
  interpreter loop to every script. LuaJIT/Source engines already keep the
  bytecode; the win is in removing readable structure, not in re-implementing a
  compiler badly.
- **We do not hide logic, only shape and constants.** Branch conditions and
  algorithm structure are still recoverable with enough patience.
- **No attempts to detect or break Roblox anti-cheat / exploit detection.** Use
  it on code you own or are licensed to protect.
- **Input is not sent anywhere.** No third-party service, no analytics.

### Honest limits

Obfuscation raises the cost of copying and reading code; it is **not
encryption**. Anyone running a Lua chunk can dump its constant table and step
through it. Names and string literals are hidden; *logic* is not. If a value
must stay secret (API keys, licence checks), keep it on a server you control —
never in the client chunk.

---

## Options

| Option | Values | Default | Notes |
| --- | --- | --- | --- |
| `strings` | `encrypted`, `table`, `keep` | `encrypted` | Encrypted = hex payload + runtime decoder |
| `names` | `hex`, `readable`, `letters` | `hex` | Identifier naming scheme |
| `numbers` | `hex`, `plain` | `hex` | Integers emitted as `0x…` |
| `junk` | `0`–`200` | `0` | Never-true guarded blocks |
| `wrapFunction` | boolean | `true` | Wrap the body in a local function. Automatically skipped when the chunk has a top-level `return` |
| `globals` | boolean | `false` | Also alias reads of standard globals. Only safe when the chunk never uses `getfenv`/`setfenv` on itself |
| `banner` | boolean | `false` | Prepend a comment |
| `indent` | `spaces`, `tab` | `spaces` | Output indentation |
| `seed` | string | random | Same seed ⇒ identical output |
| `flatten` | `off`, `sequential`, `full` | `full` | Control-flow flattening |
| `constants` | `off`, `split` | `split` | Runtime constant table |
| `indirect` | `off`, `read` | `off` | Read globals through `_G[...]` |
| `opaque` | `0`–`50` | `0` | Opaque integrity-style guards |
| `selfDefend` | boolean | `false` | Abort when a debug hook is attached |

Non-ASCII string literals are kept as-is in `encrypted` mode rather than risking
a re-encoding bug; the report shows how many were kept.

---

## JSON API

Presets on the CLI: `node src/cli.js build.lua -p max -o out.lua --verify`.

```bash
curl -X POST http://localhost:3000/api/obfuscate \
  -H 'Content-Type: application/json' \
  -d '{
    "code": "local who = \"world\" print(\"hello \" .. who)",
    "options": { "strings": "encrypted", "names": "hex", "seed": "release-1" },
    "verify": true
  }'
```

Response:

```json
{
  "code": "local __b,__c,...\nlocal function __d(...)...",
  "stats": {
    "inputBytes": 42, "outputBytes": 361, "ratio": 8.6,
    "localsRenamed": 1, "stringsInPayload": 2, "globalsUsed": 1,
    "sha256": "9a3a41…", "seed": "release-1", "elapsedMs": 1.2
  },
  "attempts": ["requested (validated)"],
  "verification": { "ran": true, "match": true, "stdoutOriginal": "hello world", "stdoutObfuscated": "hello world" }
}
```

`stats.validated` says whether the returned code was compiled successfully;
`attempts` lists the fail-safe ladder steps (`requested` first, then any
degradations). `verification.match` is the behavioural result.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/obfuscate` | Obfuscate source. Errors: `422` syntax (with `line`/`column`/`snippet`), `400`, `401` (key), `413` (too large), `429` (rate limit) |
| `GET /api/health` | Liveness, whether self-check is available, active limits, `authRequired` |
| `GET /api/options` | Default options |

### Automating a release

```bash
#!/usr/bin/env bash
# build.sh — CI step: fail the build if behaviour changed
set -euo pipefail
curl -s -X POST "$OBFUSCATOR_URL/api/obfuscate" \
  -H "X-Api-Key: $OBFUSCATOR_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg c "$(cat src/ARC3USX.lua)" \
        '{code:$c, verify:true, options:{strings:"encrypted", seed:"release-1"}}')" \
  | jq -e '.verification.match == true' > /dev/null
echo "obfuscated build verified"
```

A GitHub Actions job that does the same ships in
[`.github/workflows/obfuscate.yml`](.github/workflows/obfuscate.yml).

---

## Hosting

| Target | Command / file |
| --- | --- |
| Local | `node src/server.js` |
| Docker | `docker build -t obfuscator . && docker run -p 3000:3000 obfuscator` |
| Render | `render.yaml` (Blueprint → this repo) |
| Railway | `railway.json` (`railway up`) |
| Fly.io | `fly.toml` (`fly launch && fly deploy`) |
| VPS + nginx + systemd | `deploy/nginx.conf`, `deploy/arceus-obfuscator.service` |

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Bind address |
| `RATE_LIMIT` | `30` | Requests per `RATE_WINDOW_MS` per IP |
| `RATE_WINDOW_MS` | `60000` | Rate-limit window |
| `MAX_SOURCE_KB` | `1024` | Largest input accepted |
| `MAX_BODY_MB` | `8` | Largest request body |
| `API_KEY` | *(unset)* | When set, API calls need `X-Api-Key` / `Authorization: Bearer`. The UI shows a key field automatically |
| `CORS_ORIGIN` | *(unset)* | `*` or a comma-separated allow-list, for calling the API from another site |

**Public-instance checklist:** put TLS in front (Render/Fly/nginx do this),
set `API_KEY` if the instance should not be open to the world, set
`CORS_ORIGIN` only if you embed the API elsewhere, and keep `RATE_LIMIT`
modest — the obfuscator is CPU-bound.

---

## Project layout

```
src/
  server.js           HTTP server, static hosting, rate limit, API key, CORS
  cli.js              command-line interface (with --preset)
  verify.js           compile check + behavioural comparison
  lua/
    lexer.js          Lua 5.1 + Luau tokenizer with source spans
    parser.js         recursive-descent parser → AST
    scope.js          scope tree, binding resolution, safe renaming
    cff.js            control-flow flattening with declaration hoisting
    constants.js      runtime constant table (scrambled literals)
    generator.js      AST → code, payloads, globals, guards
    engine.js         orchestration, presets, fail-safe ladder, stats
    seed.js           per-run entropy
  public/
    index.html        UI
    styles.css
    app.js            UI logic (no framework, no build step)
test/
  run.js              34 tests, incl. behavioural equivalence
  lua_runner.py       sandboxed Lua execution helper (python3 + lupa)
deploy/               nginx + systemd examples
```

## Tests

`node test/run.js` (46 tests) covers the parser, scope safety, payload
integrity, every protection pass, all presets, the fail-safe ladder, reproducible
builds and the bundled 2,500-line library. When `lupa` is available each case is
also **executed** and compared with the original output.

The verification interpreter is hardened: `os`, `io`, `dofile`, `loadfile`,
`require`, `package` and `debug` are removed, output is capped, and a VM-level
instruction budget aborts runaway scripts (infinite loops, etc.) in ~0.2 s.

## Using the obfuscated file

The chunk keeps its top-level `return`, so a ModuleScript keeps working:

```lua
local Library = require(script.Parent.ObfuscatedLibrary)
local Window = Library:CreateWindow({ Name = "ARC3USX.EXE" })
```

Keep the clean source out of the same public repository — obfuscation only helps
if the original is not published next to the build.

## License

MIT. Obfuscate only code you own or are licensed to protect.
