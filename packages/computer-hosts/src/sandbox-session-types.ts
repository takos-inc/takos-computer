/**
 * Type definitions for the SandboxSession container host.
 */

import type { DurableObjectNamespace, KVNamespace } from "./cf-types.ts";
import type { SandboxSessionContainer } from "./sandbox-host.ts";
import type { SessionQuotaRpc } from "./session-quota.ts";

// Wire shapes are owned by `common` so the host worker and dashboard share one
// definition.
export type {
  CreateSandboxSessionPayload,
  SandboxSessionState,
} from "@takos-computer/common/sandbox-session";
export {
  assertSandboxSessionId,
  MAX_SANDBOX_SESSION_ID_BYTES,
} from "@takos-computer/common/sandbox-session";

export interface SandboxHostEnv {
  SANDBOX_CONTAINER: DurableObjectNamespace<SandboxSessionContainer>;
  SANDBOX_QUOTA?: DurableObjectNamespace<SessionQuotaRpc>;
  SANDBOX_HOST_AUTH_TOKEN?: string;
  PUBLISHED_MCP_AUTH_TOKEN?: string;
  MCP_AUTH_TOKEN?: string;
  APP_AUTH_REQUIRED?: string;
  /** Explicit operator opt-in for authenticated ordinary GUI users. */
  APP_ALLOW_PUBLIC_SANDBOX_CREATION?: string;
  APP_SESSION_SECRET?: string;
  OIDC_ISSUER_URL?: string;
  OIDC_AUTHORIZATION_URL?: string;
  OIDC_TOKEN_URL?: string;
  OIDC_USERINFO_URL?: string;
  OIDC_JWKS_URL?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_REDIRECT_URI?: string;
  ACCOUNTS_BASE_URL?: string;
  INSTALL_LAUNCH_INSTALLATION_ID?: string;
  INSTALL_LAUNCH_CONSUME_PATH?: string;
  BASE_URL?: string;
  MCP_URL?: string;
  APP_WORKSPACE_ID?: string;
  APP_CAPSULE_ID?: string;
  TAKOS_API_URL?: string;
  TAKOS_TOKEN?: string;
  TAKOS_TRUST_ROUTED_GUI_API?: string;
  /** Per GUI user or published-MCP principal cap (default 10). */
  MAX_SANDBOX_SESSIONS_PER_PRINCIPAL?: string;
  /** @deprecated Use MAX_SANDBOX_SESSIONS_PER_PRINCIPAL. */
  MAX_SANDBOX_SESSIONS_PER_USER?: string;
  SESSION_INDEX?: KVNamespace;
}

export interface SandboxSessionTokenInfo {
  sessionId: string;
  spaceId: string;
  userId: string;
}

/**
 * Reserved owner/id namespace for published-MCP (`/mcp`) sessions. Their DO
 * name + index id is `pmcp-<tokenHash>:<logicalId>`. GUI auth treats this as a
 * reserved namespace that a GUI principal can never own or address, so a
 * published-token holder cannot plant a co-inhabited sandbox into a GUI user's
 * session list by setting `user_id`/`space_id` to a victim's tuple.
 */
export const PUBLISHED_MCP_SCOPE_PREFIX = "pmcp-";

export function isPublishedScopedId(id: string): boolean {
  return id.startsWith(PUBLISHED_MCP_SCOPE_PREFIX);
}

/**
 * Extract the `pmcp-<hash>` token namespace prefix from a published-MCP scoped
 * session id (`pmcp-<hash>:<logicalId>`). Returns `null` for non-published or
 * malformed ids without a namespace separator.
 */
export function publishedScopeNamespace(id: string): string | null {
  if (!isPublishedScopedId(id)) return null;
  const separator = id.indexOf(":");
  if (separator <= PUBLISHED_MCP_SCOPE_PREFIX.length) return null;
  return id.slice(0, separator);
}

export interface SessionOwnerExpectation {
  userId: string;
  spaceId?: string;
}

export interface DestroySandboxSessionOptions {
  expectedOwner?: SessionOwnerExpectation;
}

export const SESSION_OWNER_CONFLICT_MESSAGE =
  "Session id already exists for a different owner";

export class SandboxHostBusyError extends Error {
  constructor() {
    super("Sandbox host is busy");
    this.name = "SandboxHostBusyError";
  }
}

export function sessionMatchesExpectedOwner(
  state: { userId: string; spaceId: string },
  expectedOwner: SessionOwnerExpectation,
): boolean {
  if (state.userId !== expectedOwner.userId) return false;
  if (
    expectedOwner.spaceId !== undefined &&
    state.spaceId !== expectedOwner.spaceId
  ) {
    return false;
  }
  return true;
}

export function isSessionOwnerConflictError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes(SESSION_OWNER_CONFLICT_MESSAGE)
  );
}
