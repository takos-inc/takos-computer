import {
  createSandboxServiceApp,
  protectProcessFromSameUidInspection,
} from "@takos-computer/sandbox-service";
import worker, { type SandboxSessionContainer } from "./sandbox-host.ts";
import { constantTimeEqual } from "@takos-computer/common/crypto";
import type {
  DurableObjectId,
  DurableObjectStub,
  KVNamespace,
} from "./cf-types.ts";
import { generateProxyToken } from "./proxy-token.ts";
import { mkdir } from "node:fs/promises";
import process from "node:process";
import type {
  CreateSandboxSessionPayload,
  SandboxHostEnv,
  SandboxSessionState,
  SandboxSessionTokenInfo,
} from "./sandbox-session-types.ts";
import type { SessionQuotaRpc } from "./session-quota.ts";

/**
 * Platform-shim bridges for the local Bun simulator.
 *
 * The simulator implements the runtime surface of Cloudflare Workers Durable
 * Object stubs and namespaces using plain local classes. The classes implement
 * the RPC methods of `SandboxSessionContainer` directly (no DO transport) and
 * therefore do not satisfy the Cloudflare-shaped `fetch(input, init?)` /
 * `DurableObjectStubOf<T>` contracts at the type level even though they are
 * structurally interchangeable at runtime.
 *
 * These two helpers are the single named boundary between the local simulator
 * and the Worker environment types. Production code never reaches them.
 */
function bridgeLocalSessionStub(
  session: LocalSandboxSession,
): DurableObjectStub & SandboxSessionContainer {
  return session as unknown as DurableObjectStub & SandboxSessionContainer;
}

function bridgeLocalSandboxNamespace(
  namespace: LocalSandboxSessionNamespace,
): SandboxHostEnv["SANDBOX_CONTAINER"] {
  return namespace as unknown as SandboxHostEnv["SANDBOX_CONTAINER"];
}

function bridgeLocalQuotaNamespace(
  namespace: LocalSessionQuotaNamespace,
): NonNullable<SandboxHostEnv["SANDBOX_QUOTA"]> {
  return namespace as unknown as NonNullable<SandboxHostEnv["SANDBOX_QUOTA"]>;
}

const DEFAULT_LOCAL_PORT = 8788;
export const LOCAL_DEV_HOST = "127.0.0.1";
const DEFAULT_LOCAL_WORKSPACE_ROOT = ".takos-computer-local/workspaces";

export const LOCAL_DEV_DEFAULTS = {
  hostAuthToken: "local-host-token",
  publishedMcpAuthToken: "local-published-mcp-token",
  mcpAuthToken: "local-mcp-token",
} as const;

type WorkerFetch = (
  request: Request,
  env: SandboxHostEnv,
) => Promise<Response>;

export interface LocalDevSimulatorOptions {
  workspaceRoot?: string;
  hostAuthToken?: string;
  publishedMcpAuthToken?: string;
  mcpAuthToken?: string;
  baseUrl?: string;
  mcpUrl?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcRedirectUri?: string;
  appSessionSecret?: string;
  appCapsuleId?: string;
  appWorkspaceId?: string;
  appAuthRequired?: string;
  appAllowPublicSandboxCreation?: string;
  maxSandboxSessionsPerPrincipal?: string;
  takosApiUrl?: string;
  takosToken?: string;
  trustRoutedGuiApi?: boolean;
  sessionIndex?: KVNamespace;
}

export interface LocalDevSandboxHost {
  env: SandboxHostEnv;
  fetch: (request: Request) => Promise<Response>;
  sessionIndex: KVNamespace;
  sandboxContainer: LocalSandboxSessionNamespace;
  sessionQuota: LocalSessionQuotaNamespace;
}

export class MemoryKvNamespace implements KVNamespace {
  private values = new Map<string, string>();

  get(key: string, options?: { type?: "text" }): Promise<string | null>;
  get(key: string, options: { type: "json" }): Promise<unknown>;
  get(
    key: string,
    options?: { type?: "text" | "json" },
  ): Promise<string | null | unknown> {
    const value = this.values.get(key) ?? null;
    if (options?.type === "json") {
      return Promise.resolve(value === null ? null : JSON.parse(value));
    }
    return Promise.resolve(value);
  }

  put(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.values.delete(key);
    return Promise.resolve();
  }

  list(options?: { prefix?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }> {
    const keys = [...this.values.keys()]
      .filter((name) => !options?.prefix || name.startsWith(options.prefix))
      .slice(0, options?.limit)
      .map((name) => ({ name }));
    return Promise.resolve({ keys, list_complete: true });
  }
}

class LocalDurableObjectId implements DurableObjectId {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  toString(): string {
    return this.name;
  }

  equals(other: DurableObjectId): boolean {
    return other.toString() === this.name;
  }
}

class LocalSandboxSession {
  readonly id: DurableObjectId;
  readonly name: string;
  private state: SandboxSessionState | null = null;
  private proxyToken: string | null = null;
  private sandboxApp: ReturnType<typeof createSandboxServiceApp>["app"] | null =
    null;

  constructor(
    id: DurableObjectId,
    private readonly env: SandboxHostEnv,
    private readonly workspaceRoot: string,
  ) {
    this.id = id;
    this.name = id.toString();
  }

  fetch(): Promise<Response> {
    return Promise.resolve(
      Response.json(
        { error: "Local sandbox sessions expose RPC methods only" },
        { status: 501 },
      ),
    );
  }

  async createSession(
    payload: CreateSandboxSessionPayload,
  ): Promise<{ ok: true; proxyToken: string; reused?: boolean }> {
    // Keep the same live connection and ShellManager, as the real DO does.
    // Rebuilding the app would forget running commands and revoke its token.
    if (
      this.state && this.state.status !== "stopped" &&
      this.state.userId === payload.userId &&
      this.state.spaceId === payload.spaceId &&
      this.proxyToken && this.sandboxApp
    ) {
      return { ok: true, proxyToken: this.proxyToken, reused: true };
    }
    const sessionWorkspace = `${this.workspaceRoot}/${
      sessionWorkspaceSegment(this.id.name ?? this.id.toString())
    }`;
    await mkdir(sessionWorkspace, { recursive: true });

    this.sandboxApp = createSandboxServiceApp({
      serviceName: "local-sandbox",
      workspaceRoot: sessionWorkspace,
      mcpAuthToken: this.env.MCP_AUTH_TOKEN,
    }).app;

    this.proxyToken = generateProxyToken();
    this.state = {
      ...payload,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    return { ok: true, proxyToken: this.proxyToken };
  }

  verifyProxyToken(
    token: string,
  ): Promise<SandboxSessionTokenInfo | null> {
    if (!this.proxyToken || !this.state) return Promise.resolve(null);
    if (!constantTimeEqual(token, this.proxyToken)) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      sessionId: this.state.sessionId,
      spaceId: this.state.spaceId,
      userId: this.state.userId,
    });
  }

  getSessionState(): Promise<SandboxSessionState | null> {
    return Promise.resolve(this.state);
  }

  destroySession(): Promise<void> {
    if (this.state) this.state = { ...this.state, status: "stopped" };
    this.sandboxApp = null;
    return Promise.resolve();
  }

  forwardToContainer(path: string, init?: RequestInit): Promise<Response> {
    if (
      !this.state || this.state.status === "stopped" || !this.sandboxApp
    ) {
      return Promise.resolve(
        Response.json({ error: "Session not found" }, { status: 404 }),
      );
    }
    const request = new Request(`http://local-sandbox${path}`, init);
    return Promise.resolve(this.sandboxApp.fetch(request));
  }
}

export class LocalSandboxSessionNamespace {
  private sessions = new Map<string, LocalSandboxSession>();

  constructor(
    private readonly env: SandboxHostEnv,
    private readonly workspaceRoot: string,
  ) {}

  idFromName(name: string): DurableObjectId {
    return new LocalDurableObjectId(name);
  }

  idFromString(id: string): DurableObjectId {
    return new LocalDurableObjectId(id);
  }

  newUniqueId(): DurableObjectId {
    return new LocalDurableObjectId(crypto.randomUUID());
  }

  get(
    id: DurableObjectId,
  ): DurableObjectStub & SandboxSessionContainer {
    const name = id.name ?? id.toString();
    let session = this.sessions.get(name);
    if (!session) {
      session = new LocalSandboxSession(id, this.env, this.workspaceRoot);
      this.sessions.set(name, session);
    }
    return bridgeLocalSessionStub(session);
  }
}

class LocalSessionQuota {
  private readonly sessions = new Set<string>();

  reserve(
    sessionId: string,
    limit: number,
  ): Promise<{ ok: boolean; created: boolean; count: number; limit: number }> {
    if (this.sessions.has(sessionId)) {
      return Promise.resolve({
        ok: true,
        created: false,
        count: this.sessions.size,
        limit,
      });
    }
    if (this.sessions.size >= limit) {
      return Promise.resolve({
        ok: false,
        created: false,
        count: this.sessions.size,
        limit,
      });
    }
    this.sessions.add(sessionId);
    return Promise.resolve({
      ok: true,
      created: true,
      count: this.sessions.size,
      limit,
    });
  }

  release(sessionId: string): Promise<{ released: boolean }> {
    return Promise.resolve({ released: this.sessions.delete(sessionId) });
  }
}

export class LocalSessionQuotaNamespace {
  private readonly coordinators = new Map<string, LocalSessionQuota>();

  idFromName(name: string): DurableObjectId {
    return new LocalDurableObjectId(name);
  }

  idFromString(id: string): DurableObjectId {
    return new LocalDurableObjectId(id);
  }

  newUniqueId(): DurableObjectId {
    return new LocalDurableObjectId(crypto.randomUUID());
  }

  get(id: DurableObjectId): DurableObjectStub & SessionQuotaRpc {
    const name = id.name ?? id.toString();
    let coordinator = this.coordinators.get(name);
    if (!coordinator) {
      coordinator = new LocalSessionQuota();
      this.coordinators.set(name, coordinator);
    }
    return coordinator as unknown as DurableObjectStub & SessionQuotaRpc;
  }
}

export function createLocalDevSandboxHost(
  options: LocalDevSimulatorOptions = {},
): LocalDevSandboxHost {
  const sessionIndex = options.sessionIndex ?? new MemoryKvNamespace();
  const env = {
    SANDBOX_HOST_AUTH_TOKEN: options.hostAuthToken ??
      LOCAL_DEV_DEFAULTS.hostAuthToken,
    PUBLISHED_MCP_AUTH_TOKEN: options.publishedMcpAuthToken ??
      LOCAL_DEV_DEFAULTS.publishedMcpAuthToken,
    MCP_AUTH_TOKEN: options.mcpAuthToken ?? LOCAL_DEV_DEFAULTS.mcpAuthToken,
    BASE_URL: options.baseUrl,
    MCP_URL: options.mcpUrl,
    OIDC_ISSUER_URL: options.oidcIssuerUrl,
    OIDC_CLIENT_ID: options.oidcClientId,
    OIDC_CLIENT_SECRET: options.oidcClientSecret,
    OIDC_REDIRECT_URI: options.oidcRedirectUri,
    APP_SESSION_SECRET: options.appSessionSecret,
    APP_CAPSULE_ID: options.appCapsuleId,
    APP_WORKSPACE_ID: options.appWorkspaceId,
    APP_AUTH_REQUIRED: options.appAuthRequired,
    APP_ALLOW_PUBLIC_SANDBOX_CREATION: options.appAllowPublicSandboxCreation,
    MAX_SANDBOX_SESSIONS_PER_PRINCIPAL: options.maxSandboxSessionsPerPrincipal,
    TAKOS_API_URL: options.takosApiUrl,
    TAKOS_TOKEN: options.takosToken,
    TAKOS_TRUST_ROUTED_GUI_API: options.trustRoutedGuiApi ? "1" : undefined,
    SESSION_INDEX: sessionIndex,
  } as SandboxHostEnv;
  const sandboxContainer = new LocalSandboxSessionNamespace(
    env,
    options.workspaceRoot ?? DEFAULT_LOCAL_WORKSPACE_ROOT,
  );
  env.SANDBOX_CONTAINER = bridgeLocalSandboxNamespace(sandboxContainer);
  const sessionQuota = new LocalSessionQuotaNamespace();
  env.SANDBOX_QUOTA = bridgeLocalQuotaNamespace(sessionQuota);

  return {
    env,
    sessionIndex,
    sandboxContainer,
    sessionQuota,
    fetch: (request) => (worker.fetch as WorkerFetch)(request, env),
  };
}

const MIN_NON_LOOPBACK_TOKEN_LENGTH = 32;
const LOCAL_DEV_DEFAULT_TOKEN_SET: ReadonlySet<string> = new Set(
  Object.values(LOCAL_DEV_DEFAULTS),
);

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "localhost"
  );
}

export function assertValidBindTokens(options: {
  hostname: string;
  hostAuthToken?: string;
  publishedMcpAuthToken?: string;
  mcpAuthToken?: string;
}): void {
  if (isLoopbackHost(options.hostname)) return;

  const entries: ReadonlyArray<readonly [string, string]> = [
    ["SANDBOX_HOST_AUTH_TOKEN", options.hostAuthToken?.trim() ?? ""],
    ["PUBLISHED_MCP_AUTH_TOKEN", options.publishedMcpAuthToken?.trim() ?? ""],
    ["MCP_AUTH_TOKEN", options.mcpAuthToken?.trim() ?? ""],
  ];

  for (const [name, value] of entries) {
    if (!value) {
      throw new Error(
        `Non-loopback bind requires explicit ${name} (>= ${MIN_NON_LOOPBACK_TOKEN_LENGTH} chars).`,
      );
    }
    if (LOCAL_DEV_DEFAULT_TOKEN_SET.has(value)) {
      throw new Error(
        `Non-loopback bind refuses default local dev value for ${name}.`,
      );
    }
    if (value.length < MIN_NON_LOOPBACK_TOKEN_LENGTH) {
      throw new Error(
        `Non-loopback bind requires ${name} to be at least ${MIN_NON_LOOPBACK_TOKEN_LENGTH} characters.`,
      );
    }
  }

  const publishedToken = entries[1]![1];
  if (publishedToken.startsWith("taksrv_")) {
    throw new Error(
      "Non-loopback bind refuses PUBLISHED_MCP_AUTH_TOKEN starting with reserved taksrv_ prefix.",
    );
  }

  const uniqueValues = new Set(entries.map(([, value]) => value));
  if (uniqueValues.size !== entries.length) {
    throw new Error(
      "Non-loopback bind requires SANDBOX_HOST_AUTH_TOKEN, PUBLISHED_MCP_AUTH_TOKEN, and MCP_AUTH_TOKEN to be distinct.",
    );
  }
}

export interface SimulatorRuntimeConfig {
  hostname: string;
  port: number;
  workspaceRoot: string;
  hostAuthToken: string;
  publishedMcpAuthToken: string;
  mcpAuthToken: string;
  hasExplicitTokens: boolean;
  baseUrl?: string;
  mcpUrl?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcRedirectUri?: string;
  appSessionSecret?: string;
  appCapsuleId?: string;
  appWorkspaceId?: string;
  appAuthRequired?: string;
  appAllowPublicSandboxCreation?: string;
  maxSandboxSessionsPerPrincipal?: string;
  takosApiUrl?: string;
  takosToken?: string;
  trustRoutedGuiApi: boolean;
}

function optionalEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveSimulatorRuntimeConfig(
  env: Record<string, string | undefined>,
): SimulatorRuntimeConfig {
  const hostname = env.HOST?.trim() || LOCAL_DEV_HOST;
  const port = Number.parseInt(env.PORT ?? `${DEFAULT_LOCAL_PORT}`, 10);
  const workspaceRoot =
    env.TAKOS_COMPUTER_LOCAL_WORKSPACE?.trim() || DEFAULT_LOCAL_WORKSPACE_ROOT;

  const rawHostToken = env.SANDBOX_HOST_AUTH_TOKEN?.trim();
  const rawPublishedToken = env.PUBLISHED_MCP_AUTH_TOKEN?.trim();
  const rawMcpToken = env.MCP_AUTH_TOKEN?.trim();
  const hasExplicitTokens = Boolean(
    rawHostToken || rawPublishedToken || rawMcpToken,
  );

  if (!isLoopbackHost(hostname)) {
    assertValidBindTokens({
      hostname,
      hostAuthToken: rawHostToken,
      publishedMcpAuthToken: rawPublishedToken,
      mcpAuthToken: rawMcpToken,
    });
  }

  const hostAuthToken = rawHostToken || LOCAL_DEV_DEFAULTS.hostAuthToken;
  const publishedMcpAuthToken =
    rawPublishedToken || LOCAL_DEV_DEFAULTS.publishedMcpAuthToken;
  const mcpAuthToken = rawMcpToken || LOCAL_DEV_DEFAULTS.mcpAuthToken;

  return {
    hostname,
    port,
    workspaceRoot,
    hostAuthToken,
    publishedMcpAuthToken,
    mcpAuthToken,
    hasExplicitTokens,
    baseUrl: optionalEnv(env.BASE_URL),
    mcpUrl: optionalEnv(env.MCP_URL),
    oidcIssuerUrl: optionalEnv(env.OIDC_ISSUER_URL),
    oidcClientId: optionalEnv(env.OIDC_CLIENT_ID),
    oidcClientSecret: optionalEnv(env.OIDC_CLIENT_SECRET),
    oidcRedirectUri: optionalEnv(env.OIDC_REDIRECT_URI),
    appSessionSecret: optionalEnv(env.APP_SESSION_SECRET),
    appCapsuleId: optionalEnv(env.APP_CAPSULE_ID),
    appWorkspaceId: optionalEnv(env.APP_WORKSPACE_ID),
    appAuthRequired: optionalEnv(env.APP_AUTH_REQUIRED),
    appAllowPublicSandboxCreation: optionalEnv(
      env.APP_ALLOW_PUBLIC_SANDBOX_CREATION,
    ),
    maxSandboxSessionsPerPrincipal: optionalEnv(
      env.MAX_SANDBOX_SESSIONS_PER_PRINCIPAL ?? env.MAX_SANDBOX_SESSIONS_PER_USER,
    ),
    takosApiUrl: optionalEnv(env.TAKOS_API_URL),
    takosToken: optionalEnv(env.TAKOS_TOKEN),
    trustRoutedGuiApi: env.TAKOS_TRUST_ROUTED_GUI_API === "1",
  };
}

export function formatStartupBanner(config: SimulatorRuntimeConfig): string[] {
  const displayHost = config.hostname === "0.0.0.0" ? "127.0.0.1" : config.hostname;
  const lines = [
    `takos-computer local simulator listening on ${config.hostname}:${config.port}`,
  ];
  if (isLoopbackHost(config.hostname) && !config.hasExplicitTokens) {
    lines.push(
      `dashboard: http://${displayHost}:${config.port}/gui (loopback default dev token active)`,
    );
    lines.push(
      `published MCP: http://${displayHost}:${config.port}/mcp (loopback default dev token active)`,
    );
  } else {
    lines.push(
      `dashboard: http://${displayHost}:${config.port}/gui (authenticate with configured SANDBOX_HOST_AUTH_TOKEN)`,
    );
    lines.push(
      `published MCP: http://${displayHost}:${config.port}/mcp (authenticate with configured PUBLISHED_MCP_AUTH_TOKEN)`,
    );
  }
  lines.push(`workspace root: ${config.workspaceRoot}`);
  return lines;
}

export function startLocalDevSandboxHost(
  options: LocalDevSimulatorOptions & { hostname?: string; port?: number } = {},
): LocalDevSandboxHost & { server: BunServer } {
  protectProcessFromSameUidInspection();
  const hostname = options.hostname?.trim() || LOCAL_DEV_HOST;
  assertValidBindTokens({
    hostname,
    hostAuthToken: options.hostAuthToken,
    publishedMcpAuthToken: options.publishedMcpAuthToken,
    mcpAuthToken: options.mcpAuthToken,
  });
  const host = createLocalDevSandboxHost(options);
  const port = options.port ?? DEFAULT_LOCAL_PORT;
  const server = bunLike().serve({
    hostname,
    port,
    fetch: (request) => host.fetch(request),
  });
  return { ...host, server };
}

/**
 * Encode the full DO name rather than replacing characters. Replacement made
 * distinct ids such as `a/b` and `a?b` share one local workspace. Session ids
 * are bounded so the injective base64url component remains a valid filename.
 */
export function sessionWorkspaceSegment(value: string): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length === 0 || bytes.length > 180) {
    throw new Error("workspace session name must be 1..180 UTF-8 bytes");
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `s-${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

if (import.meta.main) {
  const config = resolveSimulatorRuntimeConfig(process.env);
  const started = startLocalDevSandboxHost({
    hostname: config.hostname,
    port: config.port,
    workspaceRoot: config.workspaceRoot,
    hostAuthToken: config.hostAuthToken,
    publishedMcpAuthToken: config.publishedMcpAuthToken,
    mcpAuthToken: config.mcpAuthToken,
    baseUrl: config.baseUrl,
    mcpUrl: config.mcpUrl,
    oidcIssuerUrl: config.oidcIssuerUrl,
    oidcClientId: config.oidcClientId,
    oidcClientSecret: config.oidcClientSecret,
    oidcRedirectUri: config.oidcRedirectUri,
    appSessionSecret: config.appSessionSecret,
    appCapsuleId: config.appCapsuleId,
    appWorkspaceId: config.appWorkspaceId,
    appAuthRequired: config.appAuthRequired,
    appAllowPublicSandboxCreation: config.appAllowPublicSandboxCreation,
    maxSandboxSessionsPerPrincipal: config.maxSandboxSessionsPerPrincipal,
    takosApiUrl: config.takosApiUrl,
    takosToken: config.takosToken,
    trustRoutedGuiApi: config.trustRoutedGuiApi,
  });

  const shutdown = () => {
    started.server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  for (const line of formatStartupBanner(config)) {
    console.log(line);
  }
}

type BunServer = {
  stop(closeActiveConnections?: boolean): void;
};

type BunLike = {
  serve(options: {
    hostname: string;
    port: number;
    fetch: (request: Request) => Response | Promise<Response>;
  }): BunServer;
};

function bunLike(): BunLike {
  const bun = (globalThis as { Bun?: BunLike }).Bun;
  if (!bun) {
    throw new Error("Bun runtime is required to start local dev simulator");
  }
  return bun;
}
