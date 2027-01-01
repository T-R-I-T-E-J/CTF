# The support agent's browser. It runs what a team wrote into a ticket, so it holds nothing but what it needs: see
# docs/02-architecture.md section 11. The context is the whole repository, but Docker sees only what
# Dockerfile.dockerignore allows.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /repo

# A stage of its own, so that npm's cache stays behind.
FROM base AS packages
COPY package.json package-lock.json ./
COPY bot/package.json bot/
RUN npm ci --omit=dev --workspace @nexus/bot --ignore-scripts --no-audit --no-fund \
  && rm package-lock.json

FROM base
LABEL app=nexus-ctf nexus.role=bot
# Chromium from Debian, not from Playwright's own downloads. From the archive as it was on the day of the base image,
# as in tools/toolbox/Dockerfile. With a new base image, update the version too.
RUN sed -i -E '/^# http:.*snapshot/ { s/^# /URIs: /; n; d }' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && apt-get install -y --no-install-recommends chromium-headless-shell=156.0.8078.149-1~deb13u1 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=packages /repo ./
COPY bot/src/ bot/src/
# The only folder that the browser can write to.
ENV HOME=/tmp
USER node
CMD ["node", "bot/src/visit.ts"]
