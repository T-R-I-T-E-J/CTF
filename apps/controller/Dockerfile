# The controller, and nothing else: no solver, test, document or Nexus source may get in.
# The context is the whole repository, but Docker sees only what Dockerfile.dockerignore allows.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /repo

# A stage of its own, so that npm's cache stays behind.
FROM base AS packages
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/controller/package.json apps/controller/
RUN npm ci --omit=dev --workspace @nexus/controller --ignore-scripts --no-audit --no-fund \
  && rm package-lock.json

FROM base
LABEL app=nexus-ctf nexus.role=controller
COPY --from=packages /repo ./
COPY packages/contracts/src/ packages/contracts/src/
COPY apps/controller/src/ apps/controller/src/
# Root, because it needs the Docker socket. compose.dev.yaml takes all other rights away.
CMD ["node", "apps/controller/src/server.ts"]
