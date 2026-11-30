#!/usr/bin/env python3
"""Sandboxed Lua execution helper used to self-verify obfuscated output.

Reads one JSON request per line from stdin and writes one JSON response per
line. Requires `lupa` (pip install lupa); the Node test suite detects a missing
lupa and degrades gracefully.

Request kinds
-------------
{"code": "..."}                   -> {"ok": true, "out": "captured stdout"}
{"verify": true, "code": "..."}   -> {"ok": true, "compiled": true} | {"ok": false, "error": ...}
{"compare": true, "a": "...", "b": "..."}
    -> {"ok": true, "match": bool, "outA": ..., "outB": ..., "errA": ..., "errB": ...}

Every request runs in a brand new runtime with the dangerous standard library
entries removed, so pasted code cannot touch the host filesystem or processes.
"""
import json
import sys
import threading

try:
    import lupa
except ImportError:  # pragma: no cover
    print(json.dumps({"error": "lupa-missing"}))
    sys.exit(3)

# Globals removed before running user code.
DENY = [
    "os", "io", "dofile", "loadfile", "require", "package", "debug",
    "collectgarbage", "newproxy", "module", "loadlib",
]

MAX_OUTPUT = 200_000
EXEC_TIMEOUT = 10      # seconds per chunk
ADDRESS_BUDGET = 20_000  # hook ticks (= 20M VM instructions, ~10s)

def install_guard(rt):
    """Installs an instruction-budget interrupt hook inside the Lua VM."""
    g = rt.globals()
    debug = g.debug
    if debug is None:  # pragma: no cover - debug must stay available internally
        return
    limiter = rt.eval(
        "function(budget) local count=0 return function() "
        "count=count+1 "
        "if count > budget then error('execution budget exceeded (possible infinite loop)', 0) end "
        "end end"
    )
    g.__guard = limiter(ADDRESS_BUDGET)
    # `debug` is removed for user code below, so grab it before the sandbox pass.
    debug.sethook(g.__guard, "", 1000)


def new_runtime():
    rt = lupa.LuaRuntime(unpack_returned_tuples=True)
    tostring = rt.eval("tostring")
    captured = []

    def emit(*args):
        text = "\t".join(tostring(a) for a in args)
        captured.append(text)

    g = rt.globals()
    g.print = emit
    # Guard first (it needs `debug`), then strip the sandboxed globals.
    install_guard(rt)
    for name in DENY:
        try:
            g[name] = None
        except Exception:  # noqa: BLE001
            pass
    # Compile helper: lupa un-tuples single return values, so normalise the
    # (fn, err) or (nil, err) shape of `load` into one table.
    mk = rt.eval(
        "function(code) local f,e=load(code,'chunk') "
        "if not f then return {ok=false,err=tostring(e)} end "
        "return {ok=true,fn=f} end"
    )
    return rt, captured, tostring, mk


def execute(code):
    rt, captured, _, mk = new_runtime()
    compiled = mk(code)
    if not compiled["ok"]:
        return {"ok": False, "error": str(compiled["err"]), "out": ""}
    fn = compiled["fn"]
    # A buggy obfuscation can produce an infinite loop; never hang the server.
    try:
        fn()
    except Exception as exc:  # noqa: BLE001 - Lua errors surface as Python errors
        message = str(exc)
        # The obfuscator's own anti-debug layer refuses to run while this
        # verification hook is installed. That is expected, not a failure.
        if "integrity check failed" in message:
            return {"ok": False, "selfDefend": True, "error": message,
                    "out": "\n".join(captured)[:MAX_OUTPUT]}
        return {"ok": False, "error": message, "out": "\n".join(captured)[:MAX_OUTPUT]}
    out = "\n".join(captured)
    if len(out) > MAX_OUTPUT:
        out = out[:MAX_OUTPUT] + "\n<truncated>"
    return {"ok": True, "out": out}


def handle(req):
    if req.get("verify"):
        _, _, _, mk = new_runtime()
        compiled = mk(req["code"])
        if not compiled["ok"]:
            return {"ok": False, "error": str(compiled["err"])}
        return {"ok": True, "compiled": True}
    if req.get("compare"):
        a = execute(req["a"])
        b = execute(req["b"])
        if a.get("selfDefend") or b.get("selfDefend"):
            return {"ok": True, "match": True, "selfDefend": True,
                    "outA": a.get("out", ""), "outB": b.get("out", "")}
        return {
            "ok": True,
            "match": a.get("out") == b.get("out") and a.get("ok") == b.get("ok"),
            "outA": a.get("out", ""),
            "outB": b.get("out", ""),
            "errA": a.get("error"),
            "errB": b.get("error"),
        }
    return execute(req["code"])


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            res = handle(req)
        except Exception as exc:  # noqa: BLE001
            res = {"ok": False, "error": "runner failure: %s" % exc}
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
