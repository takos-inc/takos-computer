import { Hono } from "hono";
import { chmodSync, unlinkSync } from "node:fs";
import process from "node:process";
import { createLogger } from "@takos-computer/common/logger";
import { ShellManager } from "./shell-manager.ts";
import { FsManager } from "./fs-manager.ts";
import { protectProcessFromSameUidInspection } from "./process-privacy.ts";
import {
  hardenProcessDumpable,
  readEnvConfigFromFd,
  scrubControlPlaneSecretsFromEnv,
} from "./process-hardening.ts";

export type SandboxServiceOptions = {
  port?: number;
  unix?: string;
  shutdownGraceMs?: number;
  serviceName?: string;
  workspaceRoot?: string;
  mcpAuthToken?: string | null;
  allowUnauthenticatedMcp?: boolean;
};

type BunServer = {
  stop(closeActiveConnections?: boolean): void;
};

type BunLike = {
  serve(
    options:
      | {
          port: number;
          fetch: (request: Request) => Response | Promise<Response>;
        }
      | {
          unix: string;
          fetch: (request: Request) => Response | Promise<Response>;
        },
  ): BunServer;
};

function bunLike(): BunLike {
  const bun = (globalThis as { Bun?: BunLike }).Bun;
  if (!bun) throw new Error("Bun runtime is required to start sandbox service");
  return bun;
}

export function createSandboxServiceApp(options: SandboxServiceOptions = {}): {
  app: Hono;
  shell: ShellManager;
  fs: FsManager;
  logger: ReturnType<typeof createLogger>;
} {
  const logger = createLogger({ service: options.serviceName ?? "sandbox" });
  const shell = new ShellManager(options.workspaceRoot);
  const fs = new FsManager(options.workspaceRoot);
  const app = new Hono();
  const mcpAuthToken = options.mcpAuthToken === null
    ? undefined
    : options.mcpAuthToken ?? process.env.MCP_AUTH_TOKEN ?? undefined;
  const allowUnauthenticatedMcp = options.allowUnauthenticatedMcp ??
    process.env.MCP_ALLOW_UNAUTHENTICATED === "true";

  app.get("/healthz", (c) =>
    c.json({
      status: "ok",
      service: options.serviceName ?? "sandbox",
    }));

  // MCP endpoint — the sole public API surface.
  // All shell, filesystem, and process tools are exposed here.
  let mcpHandler: ((request: Request) => Promise<Response>) | null = null;
  app.all("/mcp", async (c) => {
    if (!mcpHandler) {
      const { createMcpRequestHandler } = await import("./mcp.ts");
      mcpHandler = createMcpRequestHandler(
        { shell, fs },
        mcpAuthToken,
        { allowUnauthenticated: allowUnauthenticatedMcp },
      );
    }
    return mcpHandler(c.req.raw);
  });

  app.onError((err, c) => {
    logger.error("Request error", { error: err });
    return c.json({ error: err.message }, 500);
  });

  return { app, shell, fs, logger };
}

export function startSandboxService(options: SandboxServiceOptions = {}): {
  app: Hono;
  server: BunServer;
  logger: ReturnType<typeof createLogger>;
} {
  // Shell commands run under the image's service UID. Keep same-UID children
  // from reading the service's MCP credential through procfs.
  protectProcessFromSameUidInspection();
  const fdConfig = readEnvConfigFromFd("SANDBOX_CONFIG_FD");
  if (fdConfig?.TAKOS_API_URL) {
    process.env.TAKOS_API_URL = fdConfig.TAKOS_API_URL;
  }
  if (fdConfig?.TAKOS_SPACE_ID) {
    process.env.TAKOS_SPACE_ID = fdConfig.TAKOS_SPACE_ID;
  }

  const effectiveMcpAuthToken = options.mcpAuthToken === null
    ? null
    : options.mcpAuthToken ??
      fdConfig?.MCP_AUTH_TOKEN ??
      process.env.MCP_AUTH_TOKEN ??
      undefined;
  const effectiveWorkspaceRoot = options.workspaceRoot ??
    fdConfig?.SANDBOX_WORKSPACE_ROOT ??
    process.env.SANDBOX_WORKSPACE_ROOT ??
    undefined;
  const unix = options.unix ??
    fdConfig?.SANDBOX_UNIX_SOCKET ??
    process.env.SANDBOX_UNIX_SOCKET ??
    undefined;

  // Drop secrets from process.env and mark non-dumpable before spawning any
  // shell_exec children so same-UID commands cannot inspect /proc/self/environ.
  scrubControlPlaneSecretsFromEnv();
  hardenProcessDumpable();
  const port = options.port ?? parseInt(process.env.PORT ?? "8080", 10);
  const shutdownGraceMs = options.shutdownGraceMs ??
    parseInt(process.env.SHUTDOWN_GRACE_MS ?? "15000", 10);
  const { app, logger } = createSandboxServiceApp({
    ...options,
    workspaceRoot: effectiveWorkspaceRoot,
    mcpAuthToken: effectiveMcpAuthToken,
  });

  const server = unix
    ? bunLike().serve({
        unix,
        fetch: (request) => app.fetch(request),
      })
    : bunLike().serve({
        port,
        fetch: (request) => app.fetch(request),
      });
  if (unix) {
    chmodSync(unix, 0o660);
    logger.info(`[sandbox] Listening on unix socket ${unix}`);
  } else {
    logger.info(`[sandbox] Listening on port ${port}`);
  }

  async function shutdown(signal: string): Promise<void> {
    logger.info(`[sandbox] Received ${signal}, shutting down`);
    server.stop(false);
    if (unix) {
      try {
        unlinkSync(unix);
      } catch {
        // Already removed.
      }
    }
    logger.info("[sandbox] Server closed");
    process.exit(0);
  }

  const forceExit = () => {
    setTimeout(() => {
      logger.warn(`[sandbox] Force exit after ${shutdownGraceMs}ms`);
      process.exit(1);
    }, shutdownGraceMs);
  };

  process.on("SIGTERM", () => {
    forceExit();
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    forceExit();
    void shutdown("SIGINT");
  });

  return { app, server, logger };
}
