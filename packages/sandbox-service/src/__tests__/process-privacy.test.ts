import { expect, test } from "bun:test";

test("service process can disable same-UID procfs inspection", async () => {
  if (process.platform !== "linux") return;

  const moduleUrl = new URL("../process-privacy.ts", import.meta.url).href;
  const source = `
    import { protectProcessFromSameUidInspection } from ${JSON.stringify(moduleUrl)};
    console.log(protectProcessFromSameUidInspection() ? "protected" : "unsupported");
  `;
  const child = Bun.spawn([process.execPath, "-e", source], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(stdout.trim()).toBe("protected");
});
