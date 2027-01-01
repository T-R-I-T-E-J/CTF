# The gateway, and nothing else: no solver, test, document, Nexus source or controller code may get in.
# The context is the whole repository, but Docker sees only what Dockerfile.dockerignore allows.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /repo

# A stage of its own, so that npm's cache stays behind.
FROM base AS packages
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/gateway/package.json apps/gateway/
RUN npm ci --omit=dev --workspace @nexus/gateway --ignore-scripts --no-audit --no-fund \
  && rm package-lock.json

FROM base
LABEL app=nexus-ctf nexus.role=gateway
COPY --from=packages /repo ./
COPY packages/contracts/src/ packages/contracts/src/
COPY apps/gateway/src/ apps/gateway/src/
# For the health check in compose.dev.yaml.
COPY tools/healthy.ts tools/
USER node
CMD ["node", "apps/gateway/src/server.ts"]
