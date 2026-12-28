import { expect, test } from "bun:test";

test("Docker broker safety checks run only against synthetic fixtures", async () => {
  const python = Bun.which("python3");
  expect(python).toBeTruthy();
  const child = Bun.spawn(
    [python!, "-I", "-B", "-S", new URL("./container-entrypoint-safety-fixture.py", import.meta.url).pathname],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, TMPDIR: "/root/dev/tmp" } },
  );
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toContain("Ran 14 tests");
  expect(exitCode).toBe(0);
});
