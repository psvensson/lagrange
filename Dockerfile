# ---- builder: toolchain present only as a native-prebuild fallback ----
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./

RUN apt-get update && \
  apt-get install -y --no-install-recommends python3 make g++ && \
  rm -rf /var/lib/apt/lists/* && \
  npm ci --omit=dev --no-audit --no-fund && \
  rm -rf node_modules/node-sql-parser/umd \
         node_modules/node-sql-parser/*.map && \
  rm -rf node_modules/better-sqlite3/deps \
         node_modules/better-sqlite3/src \
         node_modules/better-sqlite3/binding.gyp && \
  mkdir -p /data && \
  chown 10001:10001 /data

# ---- runtime: distroless (no shell/apt/npm), node is the entrypoint ----
FROM gcr.io/distroless/nodejs22-debian12 AS runtime

WORKDIR /app

COPY --from=builder --chown=10001:10001 /data /data
COPY --from=builder /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src/ ./src/
COPY wit/ ./wit/
# The vendored raft-rs binding at its layout root beside src/, where the
# runtime owner resolves it (RAFT_RS_BINDING_LAYOUT in
# src/raft/raft-rs-core-constants.js).
COPY vendor/raft-rs-wasm/ ./vendor/raft-rs-wasm/

# Match the pre-created UID 10001 data volume so the default non-root CMD
# persists state under /data instead of hitting EACCES on /app/data.
ENV DATA_DIR=/data

USER 10001:10001

# Release provenance, set by release.yml (--build-arg VERSION/VCS_REF/
# BUILD_DATE). OCI labels are the only per-tag metadata surface registries
# show (Docker Hub tag view and `docker inspect`); the per-release prose lives
# on the GitHub release page and the Docker Hub
# repository description, both generated from CHANGELOG.md. Declared after
# the COPY layers so per-release build-args don't invalidate their cache.
ARG VERSION=dev
ARG VCS_REF=unknown
ARG BUILD_DATE=unknown
LABEL org.opencontainers.image.title="Lagrange" \
  org.opencontainers.image.description="Distributed SQL database and compute-near-data runtime: partitioned, Raft-replicated SQL tables with JS/WASM services running on the node that owns the data they read." \
  org.opencontainers.image.version="${VERSION}" \
  org.opencontainers.image.revision="${VCS_REF}" \
  org.opencontainers.image.created="${BUILD_DATE}" \
  org.opencontainers.image.source="https://github.com/psvensson/lagrange" \
  org.opencontainers.image.url="https://hub.docker.com/r/psvensson/lagrange" \
  org.opencontainers.image.documentation="https://github.com/psvensson/lagrange/blob/main/CHANGELOG.md" \
  org.opencontainers.image.licenses="AGPL-3.0-only"

# REST API, admin WS, transport WS (REST+2). Nothing listens on the old 9080.
EXPOSE 8080 8081 8082

# distroless ENTRYPOINT is ["/nodejs/bin/node"]; these args are appended to it.
CMD ["--max-old-space-size=1536", "src/index.js"]
