# ARC3USX Lua / Luau Obfuscator

A self-hosted website + JSON API that protects Lua 5.1 and Luau source code
(Roblox scripts included). Zero npm dependencies — only Node 18+.

- **One profile: maximum.** No strength menu, no flags. Every layer is always
  on and the server refuses to weaken a build even if a client asks
- **Web UI** — paste code, obfuscate, copy or download the result
- **Code virtualization** — eligible blocks compile to a custom bytecode run by a
  bundled VM whose opcode/handler mapping is regenerated every build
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
./start.sh                  # http://localhost:3000
```

That's it. **No API key, no account, no config file** — the server is open on
whatever port you give it, and protection is always maximum.

```bash
PORT=8080 ./start.sh           # another port
HOST=127.0.0.1 ./start.sh      # only reachable from this machine
node src/server.js             # same thing, without the preflight output
```

Optional (enables the "self-verify by executing" checkbox):

```bash
pip install lupa            # gives the server a sandboxed Lua interpreter
```

Obfuscate a file from the terminal:

```bash
node src/cli.js ARC3USX.lua -o build/ARC3USX.lua --verify
```

Run the test suite (55 tests, including behavioural equivalence):

```bash
node test/run.js
```

---

Optional UI smoke test (needs jsdom and a running server):

```bash
npm i --no-save jsdom
node test/ui/smoke.js           # drives the real page against the real server
STALE=1 node test/ui/smoke.js   # simulates a cached old index.html
```

### Copying the output

Three ways, because clipboard access is not guaranteed (`navigator.clipboard`
needs a secure context and is often blocked inside an iframe):

1. **Copy** button — uses the Clipboard API, falls back to a hidden
   `textarea` + `execCommand`, which works over plain `http://`
2. **Select all** then Ctrl+C — always works, no permissions involved
3. **Ctrl/Cmd+Shift+C** anywhere on the page

If the browser blocks both clipboard paths, the output is selected for you and
the page says so — one keystroke finishes the job. **Download** always works.

## The profile (always maximum)

There is no strength selector on purpose: a weaker mode only exists to ship
weaker output, and every switch is a way to accidentally turn a real protection
off. `POST /api/obfuscate` accepts a seed and ignores everything else.

| Layer | Setting | Effect |
| --- | --- | --- |
| Code virtualization | on | eligible blocks become bytecode for a bundled VM; opcode mapping rebuilt per build |
| Control-flow flattening | full | remaining blocks become opaque dispatch loops |
| String payload | encrypted | every literal moves into a hex payload with run-dependent keys |
| Constants | split | integers rebuilt from scrambled runtime literals |
| Globals | `_G` indirection | API names encrypted, resolved indirectly |
| Opaque guards / dead code | 4 / 14 | never-true branches that break pattern matching |
| Identifiers | letters | locals, parameters, loop variables renamed |
| Anti-debug | on | aborts when a Lua debug hook is installed |
| Wrapper | on | body inside one local function, no exposed top-level locals |
| Banner | off | no "protected by" marker left behind |

Measured on the bundled 2,536-line `ARC3USX.lua`: **90 KB → ~352 KB**, 780
virtualized blocks, 10.7k VM instructions, ~4.1× size, ~200–300 ms build time.

Want a lighter build for a per-frame hot path? That is a code-architecture
decision, not a flag: keep the hot function small and outside the blocks you
obfuscate, or ship two modules.

### Opcode encoding (per build)

A permuted handler table alone is not enough: if the bytecode stores the raw
handler key, a reader can map every instruction by grouping identical first
operands — the permutation never has to be broken.

Each build therefore stores

```
stored = 1 + ((permuted_op * mul + shift) % 4099)
```

and the dispatcher inverts it in place:

```lua
while V.p~=0 do V.p=__H[((b[V.p]-1-<shift>)%4099)*<inv>%4099](V) end
```

`mul` is chosen coprime with the prime 4099 so an inverse exists; `inv` is
computed with the extended Euclidean algorithm at build time. The `+1` keeps
every stored value in `1..4099`, because a `0` written into a Lua table literal
is an empty slot and breaks the bytecode table.

Verified across builds: **0 of 150 opcode slots** equal a handler key, and the
value ranges differ per build (e.g. `252-3926`, `92-3719`).

What this does and does not buy: the inverse is necessarily in the output, so
this is not secrecy. It removes the free decode that made a bytecode dump
readable before any semantics were analysed, and it makes a deobfuscator
build-specific. Operand *values* (registers, constants, jump targets) are still
plain integers; encoding those is the next step and is not implemented.

## Hardening audit (what this tool can and cannot do for you)

Protection is not the same thing as security. A obfuscator raises the cost of
reading code; it cannot enforce rules. The distinction matters because it is
where most "protected" scripts fail.

### 1. Server-side authority — not achievable from this tool

If a script enforces rules (anti-cheat, licence checks, unlocks, currency),
**no obfuscation makes that safe**. The client controls its own runtime: it can
replace `load`, bypass your chunk entirely, or call your API directly.

| What people do | Why it fails |
| --- | --- |
| Kick/ban from client code | The kick call is one line to delete; the rule never runs |
| Hide a "secret" key in the script | It must be present to be used, so it can be read |
| Check `game.Players.LocalPlayer` fields | The client can lie about all of them |
| Trust a timestamp or nonce generated locally | Attacker chooses the value |

**Correct shape:** the client sends inputs, the server decides outcomes. If a
rule matters, it belongs in code the user cannot run. Everything this tool
produces is *advisory damage control* for the client half — it never replaces
the server half.

### 2. Clean error handling — implemented

The anti-debug layer used to `error("integrity check failed")`, which is
indistinguishable from a genuine bug: the host sees a dead script and cannot
tell why. It now:

- aborts **only** on a line hook (`mask` contains `l`), i.e. actual step
  debugging — profilers, frame grabbers and benchmarkers use call/count hooks
  and are left alone
- raises a **catchable table**: `{code="E_DEBUG_HOOK", message=...}`, so a host
  can `pcall` the chunk and show its own message

```lua
local ok, err = pcall(chunk)
if not ok and type(err) == "table" and err.code == "E_DEBUG_HOOK" then
  -- your own message, your own telemetry
end
```

Everything else in the output fails the way the original did: same syntax
errors, same runtime errors, same line semantics. The obfuscator never converts
a working script into a crashing one — a build that fails its execution check is
degraded automatically rather than returned.

### 3. Defense in depth — partially, and honestly labelled

Independent layers here: encrypted payload, split constants, per-build opcode
permutation, flattened control flow, `_G` indirection, opaque guards, dead-code
blocks, anti-debug prelude. That is depth against *static reading*. Measured
costs on the bundled 2,536-line library:

| Layer | Share of build | Runtime cost |
| --- | --- | --- |
| Code virtualization | majority | per virtualized block, ~10–40× the native statements |
| Dead-code blocks (14) | 0.48% (1.7 KB) | once at load, microseconds |
| Opaque guards (4) | <0.1% | once at load |

Two independent *signals* — a timing check and a server heartbeat — are a
different thing and must be built by you. This tool does not pretend to provide
them.

### 4. Remove dead code & junk — deliberate disagreement

The checklist says strip junk because analysts filter it out. That is true of
*naive* junk, and it is why the junk here is cheap rather than loud: 14 blocks,
**0.48% of the build**, each a string-length test on a payload entry that never
matches. It costs microseconds once at load and breaks pattern matching for
cheap automated tools.

What it does **not** do is slow down a human for long. If you would rather omit
it, that is a legitimate choice — but it is no longer an option in this build,
because the profile is locked. The honest framing: junk is nearly free and
nearly worthless against a determined analyst. Its real benefit is against
automated signature scanning.

Removing *your own* dead code before obfuscating is good advice and is not
contradicted here — that is a source-cleanliness step, not an obfuscation
setting.

### 5. Protect sensitive logic off-client — the only real answer

Strongly agree, and it is the one item on the checklist that actually solves
the problem. A proprietary algorithm shipped to a client is recoverable no
matter what you do to it. Move it behind an endpoint.

For Roblox specifically: a `RemoteFunction` the server validates is worth more
than every layer in this tool combined. Obfuscation protects *how* something is
written; it cannot protect *what* the code decides.

### 6. Minimise exposed globals & debug hooks — verified clean

Tested by snapshotting `_G` before and after a build runs:

```
LEAKED: none
```

Every helper, register table, payload and VM handler is a chunk-level local
inside a function wrapper. No `debug` calls outside the guard, no comments, no
`print` statements, no banner. The only globals referenced are the ones your
source already used, resolved through `_G[...]`.

### 7. Reputable, maintained tooling — a caveat about this repo

The advice is sound. Applied to this project it means: **this is a
self-hosted tool you own, not a commercial product with a support contract.**
It is tested (53 unit tests, behavioural equivalence checks per build, fuzzed
across presets), and every build is compiled — and usually executed — before
you get it. But:

- it is one person's implementation, not a hardened, audited product
- Lua has no true code virtualization of the native kind; the protection
  ceiling is described above and in the comparison table
- if the code protects real revenue, budget for a maintained commercial
  protector *and* still move the valuable logic server-side

| Your checklist item | Status here |
| --- | --- |
| Server-side authority | Out of scope — must be your architecture |
| Defense in depth | Partial: strong static, no timing/heartbeat signals |
| Clean error handling | Implemented: catchable `E_DEBUG_HOOK`, only line hooks abort |
| Remove junk / dead code | Deliberately kept (0.48%), cheap not loud |
| Protect logic off-client | Agree — the only complete answer |
| Minimise globals / debug hooks | Verified: nothing leaks into `_G` |
| Reputable maintained tooling | Honest caveat: self-hosted, not a commercial product |

## How this compares to native protectors (Themida-class)

The technique list that usually gets quoted was written for **x86 PE binaries**
protected by ring-0/ring-3 packers. A Lua script has no PE headers, no IAT, no
pages, no debug registers, and usually no control over the host VM. Here is what
actually applies, and what was built:

| # | Technique | Applies to Lua? | In this tool |
| --- | --- | --- | --- |
| 1 | Code virtualization | **Yes** — the strongest available | **Implemented.** Bytecode VM, per-build opcode permutation (also covers #18) |
| 2 | Control-flow flattening | Yes | Implemented (dispatch loop, opaque case codes) |
| 3 | Opaque predicates | Partly | Opaque *guards* implemented; full MBA predicates are not (see #4) |
| 4 | Mixed Boolean-Arithmetic | Partly | **Not implemented** — `&`,`\|`,`~` only exist on Luau/Lua 5.3, so MBA rewrites would break Lua 5.1 compatibility |
| 5 | Self-modifying code | **No** — Lua strings are immutable; there is no writable code page | Not possible in-sandbox |
| 6 | Code fragmentation / section moving | **No** — no sections | Not applicable |
| 7 | Junk insertion | Yes | Implemented |
| 8 | Trampolines / indirect calls | Yes | Partial: globals are resolved through `_G[...]` and optional aliases |
| 9 | Entry-point obfuscation | Partly | Body wrapped in a local function, payload/VM built first |
| 10 | String/resource encryption | Yes | Implemented (index- and run-dependent keys) |
| 11 | Import protection | Partly | Global indirection replaces direct global references |
| 12 | Context-sensitive key encoding | Yes | Per-run keys for strings and per-build constant scrambling |
| 13 | Anti-debugging | **Limited** (see below) | `debug.gethook` / `debug.getinfo` detection |
| 14 | Anti-VM / anti-emulation | **No** | Scripts have no timing or hardware access that would not also break real users |
| 15 | Integrity / anti-patching | Partly | Compiled and behaviourally validated at build time; no runtime self-hash |
| 16 | Anti-dumping | **No** | Cannot protect memory you do not own |
| 17 | Metamorphic builds | Yes | Every seed changes names, constants, payload keys, opcode map and CFF codes |

### Why there is no stack of "anti-debug like Themida"

`IsDebuggerPresent`, `NtQueryInformationProcess`, PE header checks, debug
registers, TLS callbacks, `IN`-instruction timing: none of these exist for a Lua
chunk. The sandbox may not even expose `debug` or `os`. What *is* detectable is a
Lua-level debug hook, and the optional `selfDefend` layer aborts on it. Anything
more aggressive would fail on legitimate players' machines or break Roblox's
own tooling, which hurts you more than the attacker.

**Bottom line:** virtualization + flattening + encrypted payloads + per-build
randomisation is the realistic ceiling for Lua. Anyone who can run your chunk can
still dump its constants and step the VM — that is a property of the platform,
not of this tool.

## What it actually does

| Stage | What happens |
| --- | --- |
| Lexing | Full Lua 5.1 + Luau tokenizer: long strings/comments, hex/binary/underscore numbers, escape sequences, compound assignment (`+=`), `continue`, `?` types |
| Parsing | Recursive-descent parser with correct operator precedence, producing an AST. Luau `type` / `export type` aliases and type annotations are erased |
| Scope analysis | Every local, parameter and loop variable is bound to its scope. Reads/writes are linked, so closures and shadowing stay correct |
| Renaming | Locals and parameters become `_0x9f3a12`-style names. Globals (`print`, `game`, `Instance`, …) are **never** renamed |
| Payload | String literals move into a table; in `encrypted` mode each character is shifted with an index- and run-dependent key and decoded at load time. Numeric literals become hex |
| Emission | Code is re-generated with its original semantics: parentheses are inserted where precedence requires them, `a - -b` keeps its space, `1 .. 2` cannot become a malformed number |
| Code virtualization | Eligible statement runs (`local`/assignment/call, no control flow, no closures) are compiled to a numeric bytecode program and executed by a bundled VM. Locals declared outside the block are synced in and out, so surrounding native code is unaffected |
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

| Input | Values | Notes |
| --- | --- | --- |
| `seed` | any string | Optional. Same seed reproduces a byte-identical build; omit for a fresh one |

Everything else is fixed. Callers may send other keys; they are ignored, not
honoured (`normalizeOptions` forces the maximum profile).

## JSON API

The CLI has no strength flags either: `node src/cli.js build.lua -o out.lua --verify --seed release-1`.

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
| `GET /api/options` | The fixed profile plus which fields are configurable (`["seed"]`) |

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
| — | — | There is no authentication setting: the server never asks for a key |
| `CORS_ORIGIN` | *(unset)* | `*` or a comma-separated allow-list, for calling the API from another site |

**Running it open:** there is no key to manage — anyone who can reach the port
can obfuscate. That is the intent for a personal instance. If you ever put it on
a public host, put TLS in front (Render/Fly/nginx do this), bind to
`127.0.0.1` behind a reverse proxy, and keep `RATE_LIMIT` modest: obfuscation is
CPU-bound and a large script will pin a core for a second.

---

## Project layout

```
src/
  server.js           HTTP server, static hosting, rate limit, CORS
  cli.js              command-line interface
  verify.js           compile check + behavioural comparison
  lua/
    lexer.js          Lua 5.1 + Luau tokenizer with source spans
    parser.js         recursive-descent parser → AST
    scope.js          scope tree, binding resolution, safe renaming
    vm.js             code virtualization: Lua -> bytecode + bundled VM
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
  run.js              55 tests, incl. behavioural equivalence
  lua_runner.py       sandboxed Lua execution helper (python3 + lupa)
deploy/               nginx + systemd examples
```

## Tests

`node test/run.js` (55 tests) covers the parser, scope safety, payload
integrity, every protection pass, all presets, the fail-safe ladder, reproducible
builds and the bundled 2,500-line library. When `lupa` is available each case is
also **executed** and compared with the original output.

### Known limitation: an off-by-one that mattered

While building the VM, jump targets were patched with a 0-based offset while the
bytecode lives in a 1-based Lua table. That silently turned forward edges into
`NOP`s, so `a or b` evaluated to `b` unconditionally. It is fixed, and the
compile+execute ladder is the reason it never reached a user: the build would
have been rejected before being returned.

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
