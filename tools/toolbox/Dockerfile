# Image used by ./dev for builds, tests and the Node services.
FROM node:26-trixie-slim AS base
LABEL app=nexus-ctf
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv docker-cli git \
  && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check pytest==9.2.0
COPY --from=docker/compose-bin:v5.5.0 /docker-compose /usr/libexec/docker/cli-plugins/docker-compose
ENV PATH=/opt/venv/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false

# Only the package manifests, with their paths, so that source changes keep the npm ci layer cached.
FROM base AS collect
COPY . /src
RUN mkdir /manifests && cd /src \
  && find . \( -name package.json -o -name package-lock.json \) -exec cp --parents {} /manifests \;

FROM base AS manifests
WORKDIR /repo
COPY --from=collect /manifests/ ./

FROM manifests AS toolbox
RUN npm ci --no-audit --no-fund
COPY . .
