# ARC3US-X Lua obfuscator — production image
FROM node:22-alpine

# `bun`/glibc are not needed; the service has zero npm dependencies.
WORKDIR /app

# python3 + lupa enable the optional "self-verify by executing" feature.
# Drop this layer to keep the image minimal (the site still works, the
# behavioural check is simply reported as unavailable).
RUN apk add --no-cache python3 py3-pip \
 && python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir lupa==2.8
ENV PATH="/opt/venv/bin:$PATH" \
    NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

COPY package.json ./
COPY src ./src
COPY public ./public
COPY test/lua_runner.py ./test/lua_runner.py

# Run as an unprivileged user.
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "src/server.js"]
