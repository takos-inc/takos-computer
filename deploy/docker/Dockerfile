# Self-hosted Docker image for Takos Computer (host worker + dashboard GUI +
# privilege-separated per-session sandbox services). Uses the same pinned
# Bun 1.3.14 base and developer toolset as apps/sandbox/Dockerfile, with
# persistent session workspaces under /data/workspaces.
#
# Privilege separation:
# - PID 1 (container-entrypoint.py) scrubs secrets from /proc/1/environ, sets
#   PR_SET_DUMPABLE=0, runs the HTTP control plane as non-root `takos-host`
#   (receiving secrets only over a closed-after-read pipe FD), and spawns each
#   sandbox session's sandbox-service under its own isolated non-root UID
#   (20000..59999) with a mode-0700 workspace and read-only /workspace code.
# - Unlike Cloudflare Workers + Containers (which allocates a separate microVM
#   per session), all sessions still share one container kernel.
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

RUN groupadd -r takos-host && useradd -r -g takos-host -d /nonexistent -s /usr/sbin/nologin takos-host && \
    groupadd -r sandbox && useradd -r -g sandbox -m sandbox && \
    chown -R root:root /workspace && chmod -R a+rX,go-w /workspace && \
    mkdir -p /data/workspaces /home/sandbox/workspace /run/takos-computer /tmp/takos-sessions && \
    chown root:root /data /data/workspaces /run/takos-computer /tmp/takos-sessions && \
    chmod 0711 /data/workspaces /run/takos-computer /tmp/takos-sessions && \
    chown -R sandbox:sandbox /home/sandbox/workspace

ENV HOST=0.0.0.0 \
    PORT=8788 \
    TAKOS_COMPUTER_LOCAL_WORKSPACE=/data/workspaces

EXPOSE 8788
VOLUME ["/data/workspaces"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 8788) + "/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["python3", "-I", "-S", "-u", "/workspace/packages/computer-hosts/src/container-entrypoint.py"]
