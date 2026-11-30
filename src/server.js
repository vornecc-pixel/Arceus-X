'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { obfuscateSafe } = require('./lua/engine');
const { LuaSyntaxError, ObfuscatorError } = require('./lua/errors');
const { compareExecution, luaAvailable } = require('./verify');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_SOURCE_BYTES = Number(process.env.MAX_SOURCE_KB || 1024) * 1024;
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_MB || 8) * 1024 * 1024;
const RATE_LIMIT = Number(process.env.RATE_LIMIT || 30); // requests per window
const RATE_WINDOW_MS = Number(process.env.RATE_WINDOW_MS || 60000);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// No authentication: this instance is yours to run. Start it on 127.0.0.1 if you
// don't want other machines on your network to reach it.
// Optional CORS allow-list for automating the API from another origin,
// e.g. CORS_ORIGIN="https://my-site.com" or "*".
const CORS_ORIGIN = process.env.CORS_ORIGIN || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.lua': 'text/plain; charset=utf-8',
};

// ---- tiny in-memory rate limiter -------------------------------------------
const buckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const hits = (buckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  buckets.set(ip, hits);
  if (buckets.size > 5000) {
    for (const [key, times] of buckets) {
      if (!times.some((t) => now - t < RATE_WINDOW_MS)) buckets.delete(key);
    }
  }
  return hits.length > RATE_LIMIT;
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ---- helpers ---------------------------------------------------------------
function corsHeaders(req) {
  if (!CORS_ORIGIN) return {};
  const origin = req.headers.origin || '';
  const allow = CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN.split(',').map((s) => s.trim());
  const allowed = allow === '*' || (Array.isArray(allow) && allow.includes(origin));
  if (!allowed) return {};
  return {
    'Access-Control-Allow-Origin': allow === '*' ? '*' : origin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function sendJson(res, status, payload, req) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...(req ? corsHeaders(req) : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/** Constant-time-ish comparison so a shared key cannot be timing-probed. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
};

/**
 * Fingerprint of the front-end assets. It is appended to the script/style URLs
 * inside index.html, so a browser can never pair a cached index.html with a
 * mismatched app.js (which is exactly how a "Cannot read properties of null"
 * error reaches the user after a deploy).
 */
const ASSET_FILES = ['app.js', 'styles.css'];
let assetStamp = { key: '', value: '' };

function publicAssetStamp() {
  // Hash the contents (not mtime) so a redeploy without changes does not bust
  // caches, and any real change always does.
  const hash = crypto.createHash('sha256');
  for (const name of ASSET_FILES) {
    try {
      hash.update(name).update(fs.readFileSync(path.join(PUBLIC_DIR, name)));
    } catch {
      hash.update(`${name}:missing`);
    }
  }
  return hash.digest('hex').slice(0, 12);
}

/** Rewrites asset URLs in index.html to carry the current version stamp. */
function stampHtml(html) {
  const v = publicAssetStamp();
  return html
    .replace(/href="(\/?)styles\.css"/g, `href="$1styles.css?v=${v}"`)
    .replace(/src="(\/?)app\.js"/g, `src="$1app.js?v=${v}"`);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, rel);
  // Path traversal guard.
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' }, req);
    return;
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      // Single-page app fallback.
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
        if (err2) { sendJson(res, 404, { error: 'Not found' }, req); return; }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': MIME['.html'],
          'Cache-Control': 'no-store',
        });
        res.end(stampHtml(html.toString('utf8')));
      });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    // The HTML is never cached, so it always carries the current asset stamp.
    // Assets are immutable per stamp: a new deploy changes the URL, so a stale
    // pair of files is impossible.
    const cache = ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cache,
    });
    res.end(ext === '.html' ? stampHtml(data.toString('utf8')) : data);
  });
}

// ---- API -------------------------------------------------------------------
async function handleObfuscate(req, res) {
  if (rateLimited(clientIp(req))) {
    sendJson(res, 429, { error: `Rate limit reached (${RATE_LIMIT}/min). Try again shortly.` }, req);
    return;
  }

  let payload;
  try {
    const raw = await readBody(req);
    payload = JSON.parse(raw || '{}');
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.status ? err.message : 'Invalid JSON body' }, req);
    return;
  }

  const source = typeof payload.code === 'string' ? payload.code : '';
  if (!source.trim()) { sendJson(res, 400, { error: 'No Lua code supplied.' }, req); return; }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    sendJson(res, 413, { error: `Source too large (limit ${MAX_SOURCE_BYTES / 1024} KB).` }, req);
    return;
  }

  const started = process.hrtime.bigint();
  let result;
  try {
    // Only the seed is user-controlled; every protection level is fixed at
    // maximum by the engine, so a client cannot request a weaker build.
    result = obfuscateSafe(source, { seed: (payload.options || {}).seed });
  } catch (err) {
    if (err instanceof LuaSyntaxError) {
      sendJson(res, 422, {
        error: err.message,
        kind: 'syntax',
        line: err.line,
        column: err.column,
        snippet: err.snippet,
      }, req);
      return;
    }
    if (err instanceof ObfuscatorError) { sendJson(res, 400, { error: err.message }, req); return; }
    console.error('[obfuscate] unexpected error:', err);
    sendJson(res, 500, { error: 'Internal error while obfuscating.' }, req);
    return;
  }

  // Optional self-check: run original + obfuscated in the local sandbox and
  // compare stdout. Disabled unless the client asks for it.
  let verification = null;
  if (payload.verify && luaAvailable()) {
    const cmp = compareExecution(source, result.code);
    verification = {
      ran: cmp.ran,
      match: cmp.match,
      reason: cmp.reason || null,
      stdoutOriginal: cmp.outA,
      stdoutObfuscated: cmp.outB,
    };
  }

  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  sendJson(res, 200, {
    code: result.code,
    stats: { ...result.stats, elapsedMs: +ms.toFixed(1) },
    // Which protection level survived validation (the server degrades instead
    // of ever returning a chunk that does not compile).
    attempts: result.attempts,
    verification,
  }, req);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/obfuscate') {
    await handleObfuscate(req, res);
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/healthz')) {
    sendJson(res, 200, {
      ok: true,
      luaVerification: luaAvailable(),
      open: true,
      limits: {
        maxSourceKb: MAX_SOURCE_BYTES / 1024,
        maxBodyMb: MAX_BODY_BYTES / 1024 / 1024,
        requestsPerMinute: RATE_LIMIT,
      },
    }, req);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/options') {
    // There are no options to choose: this reports the fixed profile.
    const { MAX_OPTIONS } = require('./lua/engine');
    sendJson(res, 200, {
      profile: 'max',
      fixed: MAX_OPTIONS,
      configurable: ['seed'],
      luaVerification: luaAvailable(),
    }, req);
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, url.pathname);
    return;
  }
  sendJson(res, 405, { error: 'Method not allowed' }, req);
});

server.requestTimeout = 120000;
server.headersTimeout = 65000;

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`ARC3US-X obfuscator listening on http://${HOST}:${PORT}`);
    console.log(`Lua execution self-check: ${luaAvailable() ? 'enabled (python3 + lupa)' : 'disabled (install lupa to enable)'}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { server };
