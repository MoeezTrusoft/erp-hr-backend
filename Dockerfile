# syntax=docker/dockerfile:1.7@sha256:b5f3b260a9678e1d83d2fce86eeddf79420b79147eaba2a25986f47133d73720

FROM node:24-alpine@sha256:4eefa1bfce4197942661ef9148247d779ddf1bb0ee006d3294a467609de60724 AS base
# The CLI is retained for deployment scripts. Refresh its bundled security patches
# independently, without resolving npm's unpublished development-only packages.
RUN apk upgrade --no-cache \
  && apk add --no-cache openssl ca-certificates bash \
  && npm install --global npm@12.2.0 --ignore-scripts \
  && npm --prefix /tmp/npm-security install --no-save --package-lock=false --ignore-scripts brace-expansion@5.0.11 undici@6.29.1 \
  && rm -rf /usr/local/lib/node_modules/npm/node_modules/brace-expansion /usr/local/lib/node_modules/npm/node_modules/undici \
  && cp -R /tmp/npm-security/node_modules/. /usr/local/lib/node_modules/npm/node_modules/ \
  && rm -rf /tmp/npm-security \
  && npm cache clean --force

FROM base AS deps
WORKDIR /app
COPY --from=contracts package.json /contracts/package.json
COPY --from=contracts src /contracts/src
COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma
RUN npm ci --omit=dev --ignore-scripts \
  && npx prisma generate \
  && npm cache clean --force

FROM base AS runtime
WORKDIR /app
ENV NODE_ENV=production
# The runtime never runs npm: the server is `node src/server.js` and the migrate job calls
# ./node_modules/.bin/prisma directly. Dropping the package managers removes npm's bundled
# tar 7.5.x (CVE-2026-140234..140252, fixed only in tar 8, which npm 12 cannot use).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  && addgroup -S -g 10001 nodeapp \
  && adduser -S -D -H -u 10001 -G nodeapp -h /app -s /sbin/nologin nodeapp
COPY --chown=nodeapp:nodeapp --from=deps /app/node_modules ./node_modules
COPY --chown=nodeapp:nodeapp package.json package-lock.json .npmrc ./
COPY --chown=nodeapp:nodeapp prisma ./prisma
COPY --chown=nodeapp:nodeapp src ./src
# REQ-HR-DEPLOY-HARDENING-2026-09-02 §3a. Without these the image cannot run its
# own post-deploy verification: `npm run smoke:deploy` and `npm run
# db:indexes:deploy` both live under scripts/, and every Prisma 7 CLI command
# needs prisma.config.js to resolve datasource.url. Omitting them is why the
# smoke had to be hand-copied into a running pod to work at all.
COPY --chown=nodeapp:nodeapp prisma.config.js ./
COPY --chown=nodeapp:nodeapp scripts ./scripts
COPY --chown=nodeapp:nodeapp --from=contracts package.json /contracts/package.json
COPY --chown=nodeapp:nodeapp --from=contracts src /contracts/src
USER nodeapp
EXPOSE 3001
CMD ["node", "src/server.js"]
