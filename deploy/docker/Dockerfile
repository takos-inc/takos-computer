# Self-hosted Docker image for Takos Computer (host worker + dashboard GUI +
# embedded sandbox service). Uses the same pinned Bun 1.3.14 base and developer
# toolset as apps/sandbox/Dockerfile, running non-root with persistent session
# workspaces under /data/workspaces.
#
# Note: Unlike Cloudflare Workers + Containers (which allocates a separate
# container per session), this single-container image runs session workspaces
# inside one container boundary — suitable for local/private self-hosting.
#
# Build from repository root:
#   docker build -f deploy/docker/Dockerfile -t takos-computer .

FROM docker.io/oven/bun@sha256:50317d83cd5a5ae1d8b35b3379c69f57ce1a0dbf4def91f0965653d767851834 AS builder
WORKDIR /workspace

COPY package.json bun.lock tsconfig.json ./
COPY shims/ ./shims/
COPY packages/common/ ./packages/common/
COPY packages/computer-hosts/ ./packages/computer-hosts/
COPY packages/dashboard/ ./packages/dashboard/
COPY packages/sandbox-service/ ./packages/sandbox-service/
COPY apps/sandbox/ ./apps/sandbox/

RUN bun install --frozen-lockfile && bun run build:dashboard

FROM docker.io/oven/bun@sha256:50317d83cd5a5ae1d8b35b3379c69f57ce1a0dbf4def91f0965653d767851834

ARG TAKOS_COMPUTER_SOURCE_COMMIT=local
ARG TAKOS_COMPUTER_VERSION=local
LABEL org.opencontainers.image.title="Takos Computer" \
  org.opencontainers.image.source="https://github.com/takos-inc/takos-computer" \
  org.opencontainers.image.revision="${TAKOS_COMPUTER_SOURCE_COMMIT}" \
  org.opencontainers.image.version="${TAKOS_COMPUTER_VERSION}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl jq build-essential python3 util-linux \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

COPY --from=builder /workspace /workspace

RUN groupadd -r sandbox && useradd -r -g sandbox -m sandbox && \
    chown -R sandbox:sandbox /workspace && \
    mkdir -p /data/workspaces /home/sandbox/workspace && \
    chown -R sandbox:sandbox /data /home/sandbox/workspace

USER sandbox

ENV HOST=0.0.0.0 \
    PORT=8788 \
    TAKOS_COMPUTER_LOCAL_WORKSPACE=/data/workspaces

EXPOSE 8788
VOLUME ["/data/workspaces"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 8788) + "/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["bun", "packages/computer-hosts/src/local-dev-simulator.ts"]
