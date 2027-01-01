# Image used by ./dev for builds and tests, and for the development page. It holds the whole repository, solutions
# included, so never publish it. The gateway and the controller have images of their own.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
LABEL app=nexus-ctf
# Debian's servers keep only the newest version of a package. So the packages come from the archive, as they were on the
# day of the base image, which names that archive in a comment. With a new base image, update the versions too.
RUN sed -i -E '/^# http:.*snapshot/ { s/^# /URIs: /; n; d }' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && apt-get install -y --no-install-recommends \
    python3=3.13.5-1 python3-venv=3.13.5-1 docker-cli=26.1.5+dfsg1-9+deb13u1+b1 git=1:2.47.3-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check pytest==9.2.0
# The Nexus packages, so that the website can be tested in-process.
COPY targets/nexus/requirements.txt /tmp/nexus-requirements.txt
RUN /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check -r /tmp/nexus-requirements.txt \
  && rm /tmp/nexus-requirements.txt
COPY --from=docker/compose-bin:v5.5.0@sha256:962d5ea7017e5ef425bfa47e492efa2c27d0492e8af58c497011e73b2ce98ee0 \
  /docker-compose /usr/libexec/docker/cli-plugins/docker-compose
# Without it, Docker ignores the ignore file next to a Dockerfile.
COPY --from=docker/buildx-bin:0.39.1@sha256:65035f720fc63f266620394a62edcde2318b3611ceb50b77af984578d011a0d6 \
  /buildx /usr/libexec/docker/cli-plugins/docker-buildx
ENV PATH=/opt/venv/bin:$PATH NPM_CONFIG_UPDATE_NOTIFIER=false
# Without provenance, which holds the time, the same files always give the same image.
ENV BUILDX_NO_DEFAULT_ATTESTATIONS=1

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
