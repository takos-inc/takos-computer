import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const sandboxDockerfile = await readFile(
  new URL("../apps/sandbox/Dockerfile", import.meta.url),
  "utf8",
);
const dockerDockerfile = await readFile(
  new URL("../deploy/docker/Dockerfile", import.meta.url),
  "utf8",
);
const entrypointPath = fileURLToPath(
  new URL("../packages/computer-hosts/src/container-entrypoint.py", import.meta.url),
);

test("sandbox stages use one immutable Bun image", () => {
  const fromImages = Array.from(
    sandboxDockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+\S+)?$/gim),
    (match) => match[1],
  );

  expect(fromImages).toHaveLength(2);
  expect(new Set(fromImages).size).toBe(1);
  expect(fromImages[0]).toMatch(
    /^docker\.io\/oven\/bun@sha256:[a-f0-9]{64}$/u,
  );
  // /workspace must stay owned by root:root (read-only to sandbox UID).
  expect(sandboxDockerfile).toContain("chown -R root:root /workspace");
  expect(sandboxDockerfile).not.toContain("chown -R sandbox:sandbox /workspace");
});

test("deploy/docker/Dockerfile isolates host control plane from sandbox execution UIDs", async () => {
  const fromImages = Array.from(
    dockerDockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+\S+)?$/gim),
    (match) => match[1],
  );

  expect(fromImages).toHaveLength(2);
  expect(new Set(fromImages).size).toBe(1);
  expect(fromImages[0]).toMatch(
    /^docker\.io\/oven\/bun@sha256:[a-f0-9]{64}$/u,
  );
  expect(dockerDockerfile).toContain("useradd -r -g takos-host");
  expect(dockerDockerfile).toContain("chown -R root:root /workspace");
  expect(dockerDockerfile).not.toContain("chown -R sandbox:sandbox /workspace");
  expect(dockerDockerfile).toContain("chmod 0711 /data/workspaces");
  expect(dockerDockerfile).toContain("container-entrypoint.py");
  expect(dockerDockerfile).not.toContain(
    'CMD ["bun", "packages/computer-hosts/src/local-dev-simulator.ts"]',
  );

  // Verify container-entrypoint.py compiles cleanly without writing __pycache__.
  const python = Bun.which("python3");
  expect(python).toBeTruthy();
  const compile = Bun.spawn(
    [
      python!,
      "-I",
      "-B",
      "-S",
      "-c",
      'import sys; compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")',
      entrypointPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await compile.exited).toBe(0);
});
