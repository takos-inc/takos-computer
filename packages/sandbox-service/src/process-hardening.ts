import { closeSync, readFileSync } from "node:fs";
import process from "node:process";
import { dlopen, FFIType } from "bun:ffi";

export const CONTROL_PLANE_SECRET_ENV_KEYS = [
  "SANDBOX_HOST_AUTH_TOKEN",
  "PUBLISHED_MCP_AUTH_TOKEN",
  "MCP_AUTH_TOKEN",
  "APP_SESSION_SECRET",
  "OIDC_CLIENT_SECRET",
  "TAKOS_TOKEN",
] as const;

const PR_SET_DUMPABLE = 4;

/**
 * Mark this process non-dumpable on Linux (`prctl(PR_SET_DUMPABLE, 0)`) so
 * same-UID child processes without `CAP_SYS_PTRACE` cannot inspect
 * `/proc/<pid>/environ`, `/proc/<pid>/mem`, or `/proc/<pid>/fd`.
 */
export function hardenProcessDumpable(): boolean {
  if (process.platform !== "linux") return false;
  for (const libName of ["libc.so.6", "libc.musl-x86_64.so.1"]) {
    try {
      const libc = dlopen(libName, {
        prctl: {
          args: [
            FFIType.i32,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
          ],
          returns: FFIType.i32,
        },
      });
      try {
        return libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
      } finally {
        libc.close();
      }
    } catch {
      // Try next libc candidate.
    }
  }
  return false;
}

/**
 * Read a JSON object of runtime configuration passed over an inherited private
 * file descriptor (pipe or unlinked memfd), then immediately close the FD and
 * remove the descriptor env marker so secrets never sit in `/proc/self/environ`
 * or remain open in `/proc/self/fd`.
 */
export function readEnvConfigFromFd(
  envVarName: string,
): Record<string, string | undefined> | null {
  const rawFd = process.env[envVarName]?.trim();
  if (!rawFd) return null;
  delete process.env[envVarName];
  if (!/^[0-9]+$/.test(rawFd)) {
    throw new Error(`Invalid file descriptor in ${envVarName}`);
  }
  const fd = Number.parseInt(rawFd, 10);
  if (!Number.isSafeInteger(fd) || fd < 3) {
    throw new Error(`Invalid file descriptor in ${envVarName}`);
  }
  let text: string;
  try {
    text = readFileSync(fd, "utf8");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed or invalid.
    }
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON configuration from ${envVarName}`);
  }
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * Remove control-plane and external secrets from `process.env` once loaded into
 * memory so they cannot leak via accidental env inheritance or diagnostics.
 */
export function scrubControlPlaneSecretsFromEnv(
  targetEnv: Record<string, string | undefined> = process.env,
): void {
  for (const key of CONTROL_PLANE_SECRET_ENV_KEYS) {
    delete targetEnv[key];
  }
}
