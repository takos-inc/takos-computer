import { expect, test } from "bun:test";

import {
  hasPublishedMcpInterfaceOAuth,
  resolvePublishedMcpAudience,
} from "../sandbox-host-auth.ts";
import {
  assertValidBindTokens,
  createLocalDevSandboxHost,
  formatStartupBanner,
  isLoopbackHost,
  LOCAL_DEV_HOST,
  LOCAL_DEV_DEFAULTS,
  resolveSimulatorRuntimeConfig,
  sessionWorkspaceSegment,
  startLocalDevSandboxHost,
} from "../local-dev-simulator.ts";
import { makeTempDir, remove } from "./fs-helpers.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const HOST_AUTH_TOKEN = "test-host-token";
const PUBLISHED_MCP_AUTH_TOKEN = "test-published-mcp-token";
const MCP_AUTH_TOKEN = "test-mcp-token";

test("local dev simulator is loopback-only and maps ids injectively", () => {
  expect(LOCAL_DEV_HOST).toEqual("127.0.0.1");
  expect(isLoopbackHost("127.0.0.1")).toBe(true);
  expect(isLoopbackHost("::1")).toBe(true);
  expect(isLoopbackHost("localhost")).toBe(true);
  expect(isLoopbackHost("0.0.0.0")).toBe(false);
  expect(sessionWorkspaceSegment("a/b")).not.toEqual(
    sessionWorkspaceSegment("a?b"),
  );
  expect(sessionWorkspaceSegment("日本語")).toEqual(
    sessionWorkspaceSegment("日本語"),
  );
  expect(() => sessionWorkspaceSegment("x".repeat(181))).toThrow(
    "workspace session name must be 1..180 UTF-8 bytes",
  );
});

test("non-loopback bind fails closed on missing, default, short, duplicate, or taksrv_-prefixed tokens", () => {
  const hostToken = "h".repeat(32);
  const publishedToken = "p".repeat(32);
  const mcpToken = "m".repeat(32);

  // Missing tokens
  expect(() =>
    resolveSimulatorRuntimeConfig({ HOST: "0.0.0.0" })
  ).toThrow(/SANDBOX_HOST_AUTH_TOKEN/);

  expect(() =>
    startLocalDevSandboxHost({ hostname: "0.0.0.0", port: 0 })
  ).toThrow(/SANDBOX_HOST_AUTH_TOKEN/);

  // Default dev token rejected
  expect(() =>
    resolveSimulatorRuntimeConfig({
      HOST: "0.0.0.0",
      SANDBOX_HOST_AUTH_TOKEN: LOCAL_DEV_DEFAULTS.hostAuthToken,
      PUBLISHED_MCP_AUTH_TOKEN: publishedToken,
      MCP_AUTH_TOKEN: mcpToken,
    })
  ).toThrow(/default local dev value/);

  // Short token (< 32 chars) rejected
  expect(() =>
    resolveSimulatorRuntimeConfig({
      HOST: "0.0.0.0",
      SANDBOX_HOST_AUTH_TOKEN: "short-token",
      PUBLISHED_MCP_AUTH_TOKEN: publishedToken,
      MCP_AUTH_TOKEN: mcpToken,
    })
  ).toThrow(/at least 32 characters/);

  // Duplicate tokens rejected
  expect(() =>
    resolveSimulatorRuntimeConfig({
      HOST: "0.0.0.0",
      SANDBOX_HOST_AUTH_TOKEN: hostToken,
      PUBLISHED_MCP_AUTH_TOKEN: hostToken,
      MCP_AUTH_TOKEN: mcpToken,
    })
  ).toThrow(/distinct/);

  // Reserved taksrv_ prefix rejected for PUBLISHED_MCP_AUTH_TOKEN
  expect(() =>
    resolveSimulatorRuntimeConfig({
      HOST: "0.0.0.0",
      SANDBOX_HOST_AUTH_TOKEN: hostToken,
      PUBLISHED_MCP_AUTH_TOKEN: `taksrv_${"p".repeat(28)}`,
      MCP_AUTH_TOKEN: mcpToken,
    })
  ).toThrow(/taksrv_/);

  // Valid distinct >= 32-char tokens succeed
  const valid = resolveSimulatorRuntimeConfig({
    HOST: "0.0.0.0",
    SANDBOX_HOST_AUTH_TOKEN: hostToken,
    PUBLISHED_MCP_AUTH_TOKEN: publishedToken,
    MCP_AUTH_TOKEN: mcpToken,
    BASE_URL: "https://computer.example.com",
    MCP_URL: "https://computer.example.com/mcp",
    OIDC_ISSUER_URL: "https://accounts.example.com",
    OIDC_CLIENT_ID: "client-comp-01",
    OIDC_REDIRECT_URI: "https://computer.example.com/gui/api/auth/callback",
    APP_SESSION_SECRET: "s".repeat(32),
    APP_CAPSULE_ID: "cap-comp-01",
    APP_AUTH_REQUIRED: "1",
    MAX_SANDBOX_SESSIONS_PER_PRINCIPAL: "5",
  });
  expect(valid.hostname).toBe("0.0.0.0");
  expect(valid.hasExplicitTokens).toBe(true);
  expect(valid.baseUrl).toBe("https://computer.example.com");
  expect(valid.mcpUrl).toBe("https://computer.example.com/mcp");
  expect(valid.oidcIssuerUrl).toBe("https://accounts.example.com");
  expect(valid.oidcClientId).toBe("client-comp-01");
  expect(valid.appCapsuleId).toBe("cap-comp-01");
  expect(valid.appAuthRequired).toBe("1");
  expect(valid.maxSandboxSessionsPerPrincipal).toBe("5");
  const wired = createLocalDevSandboxHost({
    hostAuthToken: valid.hostAuthToken,
    publishedMcpAuthToken: valid.publishedMcpAuthToken,
    mcpAuthToken: valid.mcpAuthToken,
    baseUrl: valid.baseUrl,
    mcpUrl: valid.mcpUrl,
    oidcIssuerUrl: valid.oidcIssuerUrl,
    oidcClientId: valid.oidcClientId,
    oidcRedirectUri: valid.oidcRedirectUri,
    appSessionSecret: valid.appSessionSecret,
    appCapsuleId: valid.appCapsuleId,
    appAuthRequired: valid.appAuthRequired,
    maxSandboxSessionsPerPrincipal: valid.maxSandboxSessionsPerPrincipal,
  });
  expect(wired.env.BASE_URL).toBe("https://computer.example.com");
  expect(wired.env.OIDC_ISSUER_URL).toBe("https://accounts.example.com");
  expect(wired.env.APP_CAPSULE_ID).toBe("cap-comp-01");
  expect(wired.env.MAX_SANDBOX_SESSIONS_PER_PRINCIPAL).toBe("5");
  expect(
    resolvePublishedMcpAudience(
      {
        ...wired.env,
        MCP_URL: undefined,
        BASE_URL: undefined,
      },
      "https://takos-computer.takoserver.app/mcp",
    ),
  ).toBe("https://takos-computer.takoserver.app/mcp");
  expect(
    resolvePublishedMcpAudience(
      {
        ...wired.env,
        MCP_URL: undefined,
        BASE_URL: undefined,
      },
      "http://insecure.example/mcp",
    ),
  ).toBeUndefined();
  expect(
    hasPublishedMcpInterfaceOAuth(
      {
        ...wired.env,
        MCP_URL: undefined,
        BASE_URL: undefined,
      },
      "https://takos-computer.takoserver.app/mcp",
    ),
  ).toBe(true);
  expect(() =>
    assertValidBindTokens({
      hostname: "0.0.0.0",
      hostAuthToken: hostToken,
      publishedMcpAuthToken: publishedToken,
      mcpAuthToken: mcpToken,
    })
  ).not.toThrow();
});

test("startup banner never prints explicit or non-loopback bearer tokens in cleartext", () => {
  const hostToken = "explicit-host-secret-token-0123456789";
  const publishedToken = "explicit-published-secret-token-0123456789";
  const mcpToken = "explicit-internal-mcp-secret-token-0123456789";

  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    const config = resolveSimulatorRuntimeConfig({
      HOST: host,
      SANDBOX_HOST_AUTH_TOKEN: hostToken,
      PUBLISHED_MCP_AUTH_TOKEN: publishedToken,
      MCP_AUTH_TOKEN: mcpToken,
    });
    const output = formatStartupBanner(config).join("\n");
    expect(output).not.toContain(hostToken);
    expect(output).not.toContain(publishedToken);
    expect(output).not.toContain(mcpToken);
    expect(output).not.toContain("authToken=");
  }

  // Loopback defaults also avoid printing raw token values in URLs or logs
  const loopbackDefault = resolveSimulatorRuntimeConfig({});
  const defaultOutput = formatStartupBanner(loopbackDefault).join("\n");
  expect(defaultOutput).not.toContain(LOCAL_DEV_DEFAULTS.hostAuthToken);
  expect(defaultOutput).not.toContain(LOCAL_DEV_DEFAULTS.publishedMcpAuthToken);
  expect(defaultOutput).not.toContain("authToken=");
});

test("local dev simulator preserves a stopped session for its original owner's recovery", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-owner-recovery-" });
  try {
    const host = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    const sessionId = "retained-owner";
    const create = (userId: string) => host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
      body: JSON.stringify({ sessionId, spaceId: "space-1", userId }),
    }));
    const first = await create("user-a");
    expect(first.status).toBe(201);
    const originalToken = (await first.json() as { proxyToken: string }).proxyToken;
    expect((await host.fetch(new Request("http://local/session/" + sessionId, {
      method: "DELETE", headers: { Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
    }))).status).toBe(200);
    const session = host.sandboxContainer.get(host.sandboxContainer.idFromName(sessionId));
    const stopped = await session.getSessionState();
    expect(stopped?.status).toBe("stopped");

    expect((await create("user-b")).status).toBe(409);
    expect(await session.getSessionState()).toEqual(stopped);
    const restored = await create("user-a");
    expect(restored.status).toBe(201);
    const restoredToken = (await restored.json() as { proxyToken: string }).proxyToken;
    expect(restoredToken).not.toEqual(originalToken);
    expect(await session.verifyProxyToken(originalToken)).toBeNull();
    expect(await session.getSessionState()).toMatchObject({ userId: "user-a", spaceId: "space-1", status: "active" });
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local host restart retains workspace ownership and files", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-restart-owner-" });
  try {
    const sessionId = "known-session";
    const create = (host: ReturnType<typeof createLocalDevSandboxHost>, userId: string) =>
      host.fetch(new Request("http://local/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
        body: JSON.stringify({ sessionId, spaceId: "space-1", userId }),
      }));
    const firstHost = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    expect((await create(firstHost, "owner-a")).status).toBe(201);
    const file = join(workspaceRoot, sessionWorkspaceSegment(sessionId), "retained.txt");
    await writeFile(file, "private owner-a data");

    // Reconstruct the volatile host namespace as happens after Docker restart.
    const restarted = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    const stub = restarted.sandboxContainer.get(restarted.sandboxContainer.idFromName(sessionId));
    expect(await stub.getSessionState()).toMatchObject({
      userId: "owner-a", spaceId: "space-1", status: "stopped",
    });
    expect((await create(restarted, "owner-b")).status).toBe(409);
    expect(await readFile(file, "utf8")).toBe("private owner-a data");
    expect((await create(restarted, "owner-a")).status).toBe(201);
    expect(await readFile(file, "utf8")).toBe("private owner-a data");
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local host retains orphaned workspaces without assigning a new owner", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-orphan-owner-" });
  try {
    const sessionId = "pre-metadata-session";
    const workspace = join(workspaceRoot, sessionWorkspaceSegment(sessionId));
    await mkdir(workspace);
    await writeFile(join(workspace, "retained.txt"), "unattributed data");
    const host = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    const response = await host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
      body: JSON.stringify({ sessionId, spaceId: "space-1", userId: "new-owner" }),
    }));
    expect(response.status).not.toBe(201);
    expect(await readFile(join(workspace, "retained.txt"), "utf8")).toBe("unattributed data");
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local dev simulator exposes a ready sandbox host env", async () => {
  const workspaceRoot = await makeTempDir({
    prefix: "takos-computer-local-",
  });
  try {
    const host = createLocalDevSandboxHost({
      workspaceRoot,
      hostAuthToken: HOST_AUTH_TOKEN,
      publishedMcpAuthToken: PUBLISHED_MCP_AUTH_TOKEN,
      mcpAuthToken: MCP_AUTH_TOKEN,
    });

    const response = await host.fetch(new Request("http://local/readyz"));

    expect(response.status).toEqual(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "takos-sandbox-host",
      missingBindings: [],
    });
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local dev simulator live reconnect preserves the original connection and state", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-live-reconnect-" });
  try {
    const host = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    const create = () => host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
      body: JSON.stringify({ sessionId: "session-1", spaceId: "space-1", userId: "user-1" }),
    }));
    const initial = await create();
    expect(initial.status).toBe(201);
    const { proxyToken } = await initial.json() as { proxyToken: string };
    await callSessionMcp(host.fetch, proxyToken, "file_write", {
      path: "retained.txt", content: "retained content",
    });
    const session = host.sandboxContainer.get(host.sandboxContainer.idFromName("session-1"));
    const before = await session.getSessionState();

    const reconnected = await create();
    expect(reconnected.status).toBe(201);
    expect(await reconnected.json()).toMatchObject({ proxyToken, reused: true });
    expect(await session.getSessionState()).toEqual(before);
    expect(await session.verifyProxyToken(proxyToken)).toMatchObject({ userId: "user-1", spaceId: "space-1" });
    const read = await callSessionMcp(host.fetch, proxyToken, "file_read", { path: "retained.txt" });
    expect(read.content).toBe("retained content");
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local dev simulator live reconnect keeps the running command under its original manager", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-live-manager-" });
  let running: Promise<Record<string, unknown>> | undefined;
  try {
    const host = createLocalDevSandboxHost({ workspaceRoot, hostAuthToken: HOST_AUTH_TOKEN });
    const create = () => host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
      body: JSON.stringify({ sessionId: "session-1", spaceId: "space-1", userId: "user-1" }),
    }));
    const initial = await create();
    expect(initial.status).toBe(201);
    const { proxyToken } = await initial.json() as { proxyToken: string };
    running = callSessionMcp(host.fetch, proxyToken, "shell_exec", {
      command: 'printf "%s" "$$" > managed.pid; sleep 2', timeout_ms: 4_000,
    });
    const pidPath = `${workspaceRoot}/${sessionWorkspaceSegment("session-1")}/managed.pid`;
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await Bun.file(pidPath).exists()) { ready = true; break; }
      await Bun.sleep(5);
    }
    expect(ready).toBe(true);
    const pid = Number(await Bun.file(pidPath).text());
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);

    const reconnected = await create();
    expect(reconnected.status).toBe(201);
    const current = await reconnected.json() as { proxyToken: string };
    const killed = await callSessionMcp(host.fetch, current.proxyToken, "process_kill", { pid });
    expect(killed).toMatchObject({ killed: true, pid, signal: "SIGTERM" });
    expect(await running).toMatchObject({ exit_code: 143, timed_out: false });
  } finally {
    // The fixture owns this finite command; let it finish even on the RED path.
    await running?.catch(() => {});
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local dev simulator creates sessions and proxies MCP to sandbox service", async () => {
  const workspaceRoot = await makeTempDir({
    prefix: "takos-computer-local-",
  });
  try {
    const host = createLocalDevSandboxHost({
      workspaceRoot,
      hostAuthToken: HOST_AUTH_TOKEN,
      publishedMcpAuthToken: PUBLISHED_MCP_AUTH_TOKEN,
      mcpAuthToken: MCP_AUTH_TOKEN,
    });

    const createResponse = await host.fetch(
      new Request("http://local/gui/api/sandbox-create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${HOST_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          sessionId: "session-1",
          spaceId: "space-1",
          userId: "user-1",
        }),
      }),
    );
    expect(createResponse.status).toEqual(201);
    const createBody = await createResponse.json() as { proxyToken: string };

    const writeResult = await callSessionMcp(
      host.fetch,
      createBody.proxyToken,
      "file_write",
      { path: "hello.txt", content: "hello local", create_dirs: true },
    );
    expect(writeResult.bytes_written).toEqual("hello local".length);

    const readResult = await callSessionMcp(
      host.fetch,
      createBody.proxyToken,
      "file_read",
      { path: "hello.txt" },
    );
    expect(readResult.content).toEqual("hello local");

    // The index keys by owner so a GUI caller lists only its own sessions:
    // `session:<encodeURIComponent(userId)>:<sessionId>`.
    const indexedState = await host.sessionIndex.get(
      "session:user-1:session-1",
      { type: "json" },
    ) as {
      sessionId: string;
      spaceId: string;
      userId: string;
      status: string;
      createdAt: string;
    };
    expect(indexedState).toEqual({
      sessionId: "session-1",
      spaceId: "space-1",
      userId: "user-1",
      status: "active",
      createdAt: indexedState.createdAt,
    });
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local dev simulator published MCP auto-creates a local session", async () => {
  const workspaceRoot = await makeTempDir({
    prefix: "takos-computer-local-",
  });
  try {
    const host = createLocalDevSandboxHost({ workspaceRoot });

    const response = await host.fetch(
      new Request("http://local/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${LOCAL_DEV_DEFAULTS.publishedMcpAuthToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "computer_file_write",
            arguments: {
              session_id: "published-session",
              space_id: "space-1",
              user_id: "user-1",
              path: "published.txt",
              content: "published local",
            },
          },
        }),
      }),
    );

    expect(response.status).toEqual(200);
    const body = await response.json() as {
      result: { content: Array<{ text: string }> };
    };
    const result = JSON.parse(body.result.content[0].text) as {
      bytes_written: number;
    };
    expect(result.bytes_written).toEqual("published local".length);

    // The published session is indexed under an owner + token-scoped key
    // (`session:<owner>:pmcp-<hash>:published-session`), never the raw logical
    // id, so sessions with the same logical id under different tokens cannot
    // collide.
    const indexed = await host.sessionIndex.list({ prefix: "session:" });
    const scopedKey = indexed.keys
      .map((k) => k.name)
      .find((name) =>
        name.includes(":pmcp-") && name.endsWith(":published-session")
      );
    if (!scopedKey) {
      throw new Error(
        `Expected a token-scoped published session index entry, got: ${
          indexed.keys.map((k) => k.name).join(", ")
        }`,
      );
    }
    // The raw logical id must NOT be a standalone index key — the admin GUI
    // would otherwise try (and fail) to address the DO by it.
    if (
      indexed.keys.some((k) =>
        k.name === "session:published-session" ||
        k.name === "session:user-1:published-session"
      )
    ) {
      throw new Error(
        "Published session must not be indexed under the raw logical id",
      );
    }
    const state = await host.sessionIndex.get(scopedKey, {
      type: "json",
    }) as { status: string; sessionId: string };
    expect(state.status).toEqual("active");
    // The stored addressing id (the scoped DO name) is the index key suffix so
    // the admin GUI list -> get/destroy round-trips hit the same DO/KV entry.
    expect(state.sessionId.startsWith("pmcp-")).toBeTruthy();
    expect(scopedKey.endsWith(`:${state.sessionId}`)).toBeTruthy();
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

async function callSessionMcp(
  fetch: (request: Request) => Promise<Response>,
  proxyToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(
    new Request("http://local/gui/api/sandbox-session/session-1/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Proxy-Token": proxyToken,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  expect(response.status).toEqual(200);
  const body = await response.json() as {
    result: { content: Array<{ text: string }> };
  };
  expect(body.result.content[0].text).toBeDefined();
  return JSON.parse(body.result.content[0].text) as Record<string, unknown>;
}

test("LocalSandboxSession blocks concurrent cross-tenant takeover and enforces expectedOwner on destroy", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-local-toctou-" });
  try {
    const host = createLocalDevSandboxHost({
      workspaceRoot,
      hostAuthToken: HOST_AUTH_TOKEN,
    });
    const sessionId = "raced-local-session";
    const createFor = (userId: string, spaceId: string) =>
      host.fetch(
        new Request("http://local/create", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${HOST_AUTH_TOKEN}`,
          },
          body: JSON.stringify({ sessionId, userId, spaceId }),
        }),
      );

    // Concurrent createSession calls race across async mkdir(); exactly one
    // wins and the other gets 409 without overwriting proxyToken or state.
    const [resA, resB] = await Promise.all([
      createFor("user-a", "space-a"),
      createFor("user-b", "space-b"),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([201, 409]);

    const winner = resA.status === 201 ? "user-a" : "user-b";
    const winnerSpace = resA.status === 201 ? "space-a" : "space-b";
    const loser = resA.status === 201 ? "user-b" : "user-a";
    const loserSpace = resA.status === 201 ? "space-b" : "space-a";
    const winnerBody = await (resA.status === 201 ? resA : resB).json() as {
      proxyToken: string;
    };

    const stub = host.sandboxContainer.get(
      host.sandboxContainer.idFromName(sessionId),
    );
    expect(await stub.getSessionState()).toMatchObject({
      userId: winner,
      spaceId: winnerSpace,
      status: "active",
    });
    expect(await stub.verifyProxyToken(winnerBody.proxyToken)).toMatchObject({
      userId: winner,
      spaceId: winnerSpace,
    });

    // Direct stub createSession and destroySession reject foreign owner.
    await expect(
      stub.createSession({ sessionId, userId: loser, spaceId: loserSpace }),
    ).rejects.toThrow("different owner");
    await expect(
      stub.destroySession({
        expectedOwner: { userId: loser, spaceId: loserSpace },
      }),
    ).rejects.toThrow("different owner");
    expect((await stub.getSessionState())?.status).toBe("active");

    // Matching owner can destroy cleanly.
    await stub.destroySession({
      expectedOwner: { userId: winner, spaceId: winnerSpace },
    });
    expect((await stub.getSessionState())?.status).toBe("stopped");
  } finally {
    await remove(workspaceRoot, { recursive: true });
  }
});

test("LocalSandboxSession delegates to privilege-separated sandbox broker with per-session token", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-broker-test-" });
  const brokerSocket = `${workspaceRoot}/broker.sock`;
  const sessionSocket = `${workspaceRoot}/session.sock`;
  const brokerCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const forwardedAuthHeaders: Array<string | null> = [];
  let sessionServer: ReturnType<typeof Bun.serve> | undefined;
  let brokerServer: ReturnType<typeof Bun.serve> | undefined;
  try {
    sessionServer = Bun.serve({
      unix: sessionSocket,
      fetch(request) {
        forwardedAuthHeaders.push(request.headers.get("Authorization"));
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ isolated: true }) }] },
        });
      },
    });
    brokerServer = Bun.serve({
      unix: brokerSocket,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body = await request.json() as Record<string, unknown>;
        brokerCalls.push({ path, body });
        if (path === "/ensure-session") {
          return Response.json({ ok: true, socketPath: sessionSocket });
        }
        if (path === "/destroy-session") {
          return Response.json({ ok: true });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const host = createLocalDevSandboxHost({
      workspaceRoot,
      sandboxBrokerSocket: brokerSocket,
      hostAuthToken: HOST_AUTH_TOKEN,
      publishedMcpAuthToken: PUBLISHED_MCP_AUTH_TOKEN,
      mcpAuthToken: MCP_AUTH_TOKEN,
    });

    const createRes = await host.fetch(
      new Request("http://local/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${HOST_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          sessionId: "brokered-1",
          spaceId: "space-1",
          userId: "user-1",
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { proxyToken } = await createRes.json() as { proxyToken: string };
    expect(brokerCalls).toHaveLength(1);
    expect(brokerCalls[0]!.path).toBe("/ensure-session");
    expect(brokerCalls[0]!.body.principalId).toBe(JSON.stringify(["space-1", "user-1"]));
    const runId = brokerCalls[0]!.body.runId;
    expect(typeof runId).toBe("string");
    const sessionMcpToken = String(brokerCalls[0]!.body.mcpAuthToken ?? "");
    expect(sessionMcpToken.length).toBeGreaterThanOrEqual(32);
    // Per-session sandbox token must never reuse any control-plane token.
    expect(sessionMcpToken).not.toBe(MCP_AUTH_TOKEN);
    expect(sessionMcpToken).not.toBe(HOST_AUTH_TOKEN);
    expect(sessionMcpToken).not.toBe(PUBLISHED_MCP_AUTH_TOKEN);

    const mcpRes = await host.fetch(
      new Request("http://local/session/brokered-1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${proxyToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      }),
    );
    expect(mcpRes.status).toBe(200);
    expect(forwardedAuthHeaders).toEqual([`Bearer ${sessionMcpToken}`]);

    const destroyRes = await host.fetch(
      new Request("http://local/session/brokered-1", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${HOST_AUTH_TOKEN}` },
      }),
    );
    expect(destroyRes.status).toBe(200);
    expect(brokerCalls.map((c) => c.path)).toEqual([
      "/ensure-session",
      "/destroy-session",
    ]);
    expect(brokerCalls[1]!.body).toMatchObject({
      principalId: JSON.stringify(["space-1", "user-1"]),
      runId,
    });
  } finally {
    brokerServer?.stop(true);
    sessionServer?.stop(true);
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local broker recovery cannot retain a session stopped during ensure", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-broker-stop-race-" });
  const brokerSocket = join(workspaceRoot, "broker.sock");
  const sessionSocket = join(workspaceRoot, "session.sock");
  let releaseEnsure!: () => void;
  let signalEnsure!: () => void;
  const ensureGate = new Promise<void>((resolve) => { releaseEnsure = resolve; });
  const ensureEntered = new Promise<void>((resolve) => { signalEnsure = resolve; });
  let ensureCount = 0;
  let destroyCount = 0;
  let sessionServer: ReturnType<typeof Bun.serve> | undefined;
  let brokerServer: ReturnType<typeof Bun.serve> | undefined;
  try {
    sessionServer = Bun.serve({
      unix: sessionSocket,
      fetch: () => Response.json({ ok: true }),
    });
    brokerServer = Bun.serve({
      unix: brokerSocket,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/ensure-session") {
          ensureCount++;
          if (ensureCount === 2) {
            signalEnsure();
            await ensureGate;
          }
          return Response.json({ ok: true, socketPath: sessionSocket });
        }
        if (path === "/destroy-session") {
          destroyCount++;
          return Response.json({ ok: true });
        }
        return Response.json({ error: "unknown" }, { status: 404 });
      },
    });
    const host = createLocalDevSandboxHost({ workspaceRoot, sandboxBrokerSocket: brokerSocket });
    const stub = host.sandboxContainer.get(host.sandboxContainer.idFromName("race-session"));
    await stub.createSession({ sessionId: "race-session", spaceId: "space-1", userId: "owner-a" });
    sessionServer.stop(true);
    sessionServer = undefined;
    const forward = stub.forwardToContainer("/mcp", { method: "POST" });
    await ensureEntered;
    await stub.destroySession({ expectedOwner: { userId: "owner-a", spaceId: "space-1" } });
    releaseEnsure();
    expect((await forward).status).toBe(410);
    expect((await stub.getSessionState())?.status).toBe("stopped");
    expect(destroyCount).toBeGreaterThanOrEqual(2);
  } finally {
    releaseEnsure?.();
    brokerServer?.stop(true);
    sessionServer?.stop(true);
    await remove(workspaceRoot, { recursive: true });
  }
});

test("local host maps only typed broker busy errors to a generic conflict", async () => {
  const workspaceRoot = await makeTempDir({ prefix: "computer-broker-busy-" });
  const brokerSocket = join(workspaceRoot, "broker.sock");
  let brokerServer: ReturnType<typeof Bun.serve> | undefined;
  try {
    brokerServer = Bun.serve({
      unix: brokerSocket,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/destroy-session") return Response.json({ ok: true });
        const body = await request.json() as { segment: string };
        if (body.segment === sessionWorkspaceSegment("fault-session")) {
          return Response.json({ code: "INTERNAL", error: "broker failure" }, { status: 500 });
        }
        return Response.json({ code: "HOST_BUSY", error: "foreign principal details" }, { status: 409 });
      },
    });
    const host = createLocalDevSandboxHost({ workspaceRoot, sandboxBrokerSocket: brokerSocket, hostAuthToken: HOST_AUTH_TOKEN });
    const response = await host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { Authorization: `Bearer ${HOST_AUTH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "busy-session", userId: "owner-b", spaceId: "space-b" }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Sandbox host is busy" });
    const fault = await host.fetch(new Request("http://local/create", {
      method: "POST",
      headers: { Authorization: `Bearer ${HOST_AUTH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "fault-session", userId: "owner-b", spaceId: "space-b" }),
    }));
    expect(fault.status).toBe(500);
  } finally {
    brokerServer?.stop(true);
    await remove(workspaceRoot, { recursive: true });
  }
});
