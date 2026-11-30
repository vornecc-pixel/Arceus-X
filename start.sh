#!/usr/bin/env bash
# Start the obfuscator with nothing to configure.
#
#   ./start.sh              # http://localhost:3000
#   PORT=8080 ./start.sh    # different port
#   HOST=127.0.0.1 ./start.sh   # only reachable from this machine
#
# No API key, no accounts, no config file. Everything protection-related is
# fixed at maximum inside the engine.

set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null 2>&1 || {
  echo "Node.js 18+ is required. Install it from https://nodejs.org and re-run." >&2
  exit 1
}

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 18 ]; then
  echo "Node.js 18+ is required (found $(node -v))." >&2
  exit 1
fi

# Optional: a sandboxed Lua interpreter lets every build be executed and diffed
# against the original before it is handed over.
if python3 -c 'import lupa' >/dev/null 2>&1; then
  echo "Lua self-check: enabled (python3 + lupa)"
else
  echo "Lua self-check: compile-only (install it with: pip install lupa)"
fi

PORT="${PORT:-3000}"
HOST="${HOST:-0.0.0.0}"
echo "Obfuscator listening on http://localhost:${PORT}"
exec node src/server.js
