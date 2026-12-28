import {
  createSandboxServiceApp,
  protectProcessFromSameUidInspection,
  hardenProcessDumpable,
  readEnvConfigFromFd,
  scrubControlPlaneSecretsFromEnv,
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
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
  type CreateSandboxSessionPayload,
  type DestroySandboxSessionOptions,
  type SandboxHostEnv,
  type SandboxSessionState,
  type SandboxSessionTokenInfo,
  SandboxHostBusyError,
  SESSION_OWNER_CONFLICT_MESSAGE,
  sessionMatchesExpectedOwner,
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
const OWNER_METADATA_DIR = ".takos-host-meta";
type LocalOwnerRecord = SandboxSessionState & { runId: string };

/** This directory is provisioned for takos-host (0700) by the Docker entrypoint. */
class LocalSessionOwnerStore {
  private readonly directory: string;

  constructor(private readonly workspaceRoot: string) {
    this.directory = join(workspaceRoot, OWNER_METADATA_DIR);
  }

  private ensureDirectory(): void {
    mkdirSync(this.workspaceRoot, { recursive: true });
    if (!existsSync(this.directory)) {
      mkdirSync(this.directory, { mode: 0o700 });
    }
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0) {
      throw new Error("Unsafe sandbox owner metadata directory");
    }
  }

  private path(segment: string): string {
    return join(this.directory, `${segment}.json`);
  }

  private workspaceExists(segment: string): boolean {
    try {
      lstatSync(join(this.workspaceRoot, segment));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private read(segment: string, name: string): LocalOwnerRecord | null {
    this.ensureDirectory();
    let fd: number;
    try {
      fd = openSync(this.path(segment), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0) {
        throw new Error("Unsafe sandbox owner metadata record");
      }
      const value = JSON.parse(readFileSync(fd, "utf8")) as Partial<SandboxSessionState> & {
        version?: number;
        name?: string;
        runId?: string;
      };
      if (value.version !== 1 || value.name !== name ||
        sessionWorkspaceSegment(value.name) !== segment ||
        typeof value.sessionId !== "string" || !value.sessionId ||
        typeof value.userId !== "string" || !value.userId ||
        typeof value.spaceId !== "string" ||
        typeof value.createdAt !== "string" ||
        typeof value.runId !== "string" || !value.runId ||
        !["starting", "active", "stopped"].includes(value.status ?? "")) {
        throw new Error("Invalid sandbox owner metadata record");
      }
      return value as LocalOwnerRecord;
    } finally {
      closeSync(fd);
    }
  }

  load(segment: string, name: string): LocalOwnerRecord | null {
    const state = this.read(segment, name);
    if (!state && this.workspaceExists(segment)) {
      // Old or damaged workspaces are retained for operator recovery, never
      // silently handed to a new principal or chowned by the broker.
      throw new Error("Existing sandbox workspace has no owner metadata");
    }
    if (!state || state.status === "stopped") return state;
    // A newly started local host has no live session/token from the old host.
    const stopped = { ...state, status: "stopped" as const };
    this.save(segment, name, stopped);
    return stopped;
  }

  claim(segment: string, name: string, state: LocalOwnerRecord): void {
    this.ensureDirectory();
    if (this.read(segment, name)) throw new Error("Sandbox owner already recorded");
    if (this.workspaceExists(segment)) {
      throw new Error("Existing sandbox workspace has no owner metadata");
    }
    const fd = openSync(
      this.path(segment),
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, name, ...state }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.syncDirectory();
  }

  save(segment: string, name: string, state: LocalOwnerRecord): void {
    const current = this.read(segment, name);
    if (!current || current.sessionId !== state.sessionId ||
      current.userId !== state.userId || current.spaceId !== state.spaceId) {
      throw new Error(SESSION_OWNER_CONFLICT_MESSAGE);
    }
    const temporary = join(this.directory, `${segment}.${crypto.randomUUID()}.tmp`);
    const fd = openSync(
      temporary,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, name, ...state }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temporary, this.path(segment));
      this.syncDirectory();
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* preserve the original error */ }
      throw error;
    }
  }

  private syncDirectory(): void {
    const fd = openSync(this.directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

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
  sandboxBrokerSocket?: string;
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

type UnixRequestInit = RequestInit & { unix?: string };

async function callSandboxBroker<T>(
  brokerSocket: string,
  path: "/ensure-session" | "/destroy-session",
  payload: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    unix: brokerSocket,
  } as UnixRequestInit);
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    if (response.status === 409 && body.code === "HOST_BUSY") {
      throw new SandboxHostBusyError();
    }
    throw new Error(
      typeof body.error === "string"
        ? body.error
        : `Sandbox broker error (${response.status})`,
    );
  }
  return body as T;
}

class LocalSandboxSession {
  readonly id: DurableObjectId;
  readonly name: string;
  private state: SandboxSessionState | null = null;
  private proxyToken: string | null = null;
  private sandboxApp: ReturnType<typeof createSandboxServiceApp>["app"] | null =
    null;
  private remoteSandbox: { socketPath: string; mcpAuthToken: string } | null =
    null;
  private pendingCreate:
    | Promise<{ ok: true; proxyToken: string; reused?: boolean }>
    | null = null;
  private runId: string | null = null;

  constructor(
    id: DurableObjectId,
    private readonly env: SandboxHostEnv,
    private readonly workspaceRoot: string,
    private readonly ownerStore: LocalSessionOwnerStore,
    private readonly sandboxBrokerSocket?: string,
  ) {
    this.id = id;
    this.name = id.toString();
    const recorded = ownerStore.load(this.workspaceSegment(), this.name);
    this.state = recorded && {
      sessionId: recorded.sessionId,
      spaceId: recorded.spaceId,
      userId: recorded.userId,
      status: recorded.status,
      createdAt: recorded.createdAt,
    };
    this.runId = recorded?.runId ?? null;
  }

  fetch(): Promise<Response> {
    return Promise.resolve(
      Response.json(
        { error: "Local sandbox sessions expose RPC methods only" },
        { status: 501 },
      ),
    );
  }

  private workspaceSegment(): string {
    return sessionWorkspaceSegment(this.id.name ?? this.id.toString());
  }

  private sessionStopped(): boolean {
    return this.state?.status === "stopped";
  }

  private async ensureRemoteSandbox(
    expected: SandboxSessionState,
    runId: string,
    existingToken?: string,
  ): Promise<{ socketPath: string; mcpAuthToken: string }> {
    if (this.state !== expected || this.runId !== runId || this.sessionStopped()) {
      throw new Error("Session was modified during startup");
    }
    const brokerSocket = this.sandboxBrokerSocket!;
    const mcpAuthToken = existingToken ?? generateProxyToken();
    const res = await callSandboxBroker<{ ok: true; socketPath: string }>(
      brokerSocket,
      "/ensure-session",
      {
        segment: this.workspaceSegment(),
        principalId: JSON.stringify([expected.spaceId, expected.userId]),
        runId,
        mcpAuthToken,
        takosApiUrl: this.env.TAKOS_API_URL,
        takosSpaceId: expected.spaceId,
      },
    );
    return { socketPath: res.socketPath, mcpAuthToken };
  }

  private async destroyRemoteSandbox(
    state: SandboxSessionState,
    runId: string,
  ): Promise<void> {
    await callSandboxBroker(this.sandboxBrokerSocket!, "/destroy-session", {
      segment: this.workspaceSegment(),
      principalId: JSON.stringify([state.spaceId, state.userId]),
      runId,
    });
  }

  async createSession(
    payload: CreateSandboxSessionPayload,
    options: { force?: boolean } = {},
  ): Promise<{ ok: true; proxyToken: string; reused?: boolean }> {
    const existing = this.state;
    if (existing) {
      const ownerChanged = existing.userId !== payload.userId ||
        existing.spaceId !== payload.spaceId;
      if (ownerChanged) {
        // Mirror SandboxSessionContainer: refuse re-homing live, starting, or
        // stopped tombstones onto a different owner.
        throw new Error(SESSION_OWNER_CONFLICT_MESSAGE);
      }
      if (existing.status !== "stopped" && !options.force) {
        if (this.pendingCreate) {
          const started = await this.pendingCreate;
          return { ok: true, proxyToken: started.proxyToken, reused: true };
        }
        // Keep the same live connection and ShellManager, as the real DO does.
        // Rebuilding the app would forget running commands and revoke its token.
        if (this.proxyToken && (this.sandboxApp || this.remoteSandbox)) {
          return { ok: true, proxyToken: this.proxyToken, reused: true };
        }
      }
    }

    // Claim ownership synchronously before any await (mkdir / broker RPC) so
    // concurrent createSession calls for the same sessionId cannot race past
    // the ownerChanged guard above.
    const proxyToken = generateProxyToken();
    const startingState: SandboxSessionState = {
      ...payload,
      status: "starting",
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    const runId = crypto.randomUUID();
    const startingRecord = { ...startingState, runId };
    if (existing) this.ownerStore.save(this.workspaceSegment(), this.name, startingRecord);
    else this.ownerStore.claim(this.workspaceSegment(), this.name, startingRecord);
    this.state = startingState;
    this.runId = runId;
    this.proxyToken = proxyToken;
    this.sandboxApp = null;
    this.remoteSandbox = null;

    const startPromise = (async (): Promise<
      { ok: true; proxyToken: string; reused?: boolean }
    > => {
      try {
        if (this.sandboxBrokerSocket) {
          const remote = await this.ensureRemoteSandbox(startingState, runId);
          if (this.state !== startingState) {
            if (this.sessionStopped()) {
              await this.destroyRemoteSandbox(startingState, runId).catch(() => {});
            }
            throw new Error("Session was destroyed during startup");
          }
          this.remoteSandbox = remote;
        } else {
          const sessionWorkspace = `${this.workspaceRoot}/${
            this.workspaceSegment()
          }`;
          await mkdir(sessionWorkspace, { recursive: true });
          if (this.state !== startingState) {
            throw new Error("Session was destroyed during startup");
          }
          this.sandboxApp = createSandboxServiceApp({
            serviceName: "local-sandbox",
            workspaceRoot: sessionWorkspace,
            mcpAuthToken: this.env.MCP_AUTH_TOKEN,
          }).app;
        }

        const activeState: SandboxSessionState = {
          ...startingState,
          status: "active",
        };
        this.ownerStore.save(this.workspaceSegment(), this.name, { ...activeState, runId });
        this.state = activeState;
        return { ok: true, proxyToken };
      } catch (error) {
        if (this.state === startingState) {
          const stoppedState: SandboxSessionState = {
            ...startingState,
            status: "stopped",
          };
          this.ownerStore.save(this.workspaceSegment(), this.name, { ...stoppedState, runId });
          this.state = stoppedState;
          this.proxyToken = null;
          this.sandboxApp = null;
          this.remoteSandbox = null;
          if (this.sandboxBrokerSocket) {
            await this.destroyRemoteSandbox(startingState, runId).catch(() => {});
          }
        }
        throw error;
      }
    })();

    this.pendingCreate = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.pendingCreate === startPromise) {
        this.pendingCreate = null;
      }
    }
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

  async destroySession(options?: DestroySandboxSessionOptions): Promise<void> {
    if (
      this.state &&
      options?.expectedOwner &&
      !sessionMatchesExpectedOwner(this.state, options.expectedOwner)
    ) {
      throw new Error(SESSION_OWNER_CONFLICT_MESSAGE);
    }
    if (this.state) {
      const previousState = this.state;
      const previousRunId = this.runId!;
      const stoppedState: SandboxSessionState = { ...this.state, status: "stopped" };
      this.ownerStore.save(this.workspaceSegment(), this.name, {
        ...stoppedState,
        runId: this.runId!,
      });
      this.state = stoppedState;
      if (this.sandboxBrokerSocket) {
        await this.destroyRemoteSandbox(previousState, previousRunId);
      }
    }
    this.sandboxApp = null;
    this.remoteSandbox = null;
  }

  async forwardToContainer(
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    if (!this.state || this.state.status === "stopped") {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    if (this.sandboxBrokerSocket) {
      const state = this.state;
      const runId = this.runId!;
      const dispatch = async (remote: {
        socketPath: string;
        mcpAuthToken: string;
      }) => {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${remote.mcpAuthToken}`);
        return await fetch(`http://localhost${path}`, {
          ...init,
          headers,
          unix: remote.socketPath,
        } as UnixRequestInit);
      };
      if (!this.remoteSandbox) {
        const remote = await this.ensureRemoteSandbox(state, runId);
        if (this.state !== state) {
          if (this.sessionStopped()) {
            await this.destroyRemoteSandbox(state, runId).catch(() => {});
          }
          return Response.json({ error: "Session is stopped" }, { status: 410 });
        }
        this.remoteSandbox = remote;
      }
      try {
        const response = await dispatch(this.remoteSandbox);
        if (this.state !== state) {
          return Response.json({ error: "Session is stopped" }, { status: 410 });
        }
        return response;
      } catch {
        if (this.state !== state) {
          return Response.json({ error: "Session is stopped" }, { status: 410 });
        }
        // Recover cleanly if a session's isolated sandbox process exited.
        const restarted = await this.ensureRemoteSandbox(
          state,
          runId,
          this.remoteSandbox.mcpAuthToken,
        );
        if (this.state !== state) {
          if (this.sessionStopped()) {
            await this.destroyRemoteSandbox(state, runId).catch(() => {});
          }
          return Response.json({ error: "Session is stopped" }, { status: 410 });
        }
        this.remoteSandbox = restarted;
        const response = await dispatch(restarted);
        return this.state === state
          ? response
          : Response.json({ error: "Session is stopped" }, { status: 410 });
      }
    }
    if (!this.sandboxApp) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    const request = new Request(`http://local-sandbox${path}`, init);
    return await this.sandboxApp.fetch(request);
  }
}

export class LocalSandboxSessionNamespace {
  private sessions = new Map<string, LocalSandboxSession>();
  private readonly ownerStore: LocalSessionOwnerStore;

  constructor(
    private readonly env: SandboxHostEnv,
    private readonly workspaceRoot: string,
    private readonly sandboxBrokerSocket?: string,
  ) {
    this.ownerStore = new LocalSessionOwnerStore(workspaceRoot);
  }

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
      session = new LocalSandboxSession(
        id,
        this.env,
        this.workspaceRoot,
        this.ownerStore,
        this.sandboxBrokerSocket,
      );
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
    options.sandboxBrokerSocket,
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
  sandboxBrokerSocket?: string;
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
    sandboxBrokerSocket: optionalEnv(env.TAKOS_COMPUTER_SANDBOX_BROKER_SOCKET),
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
  const fdConfig = readEnvConfigFromFd("TAKOS_COMPUTER_CONFIG_FD");
  const config = resolveSimulatorRuntimeConfig(fdConfig ?? process.env);
  // Keep control-plane secrets out of process.env and disable dumpability once
  // runtime config is loaded into closure memory.
  scrubControlPlaneSecretsFromEnv();
  hardenProcessDumpable();

  const started = startLocalDevSandboxHost({
    hostname: config.hostname,
    port: config.port,
    workspaceRoot: config.workspaceRoot,
    sandboxBrokerSocket: config.sandboxBrokerSocket,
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
