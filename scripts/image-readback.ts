#!/usr/bin/env bun

import { inspectOciImage, verifyGhcrReadback } from "./image-candidate.ts";

function parseArgs(args: string[]): {
  digest: string;
  candidate: string;
  version: string;
  sourceCommit: string;
} {
  if (
    args.length !== 8 ||
    args[0] !== "--candidate" ||
    args[2] !== "--digest" ||
    args[4] !== "--version" ||
    args[6] !== "--source-commit"
  ) {
    throw new Error(
      "usage: image-readback --candidate <oci-archive> --digest sha256:<digest> --version <semver> --source-commit <sha>",
    );
  }
  return {
    candidate: args[1]!,
    digest: args[3]!,
    version: args[5]!,
    sourceCommit: args[7]!,
  };
}

try {
  const input = parseArgs(process.argv.slice(2));
  const identity = {
    version: input.version,
    sourceCommit: input.sourceCommit,
  };
  const localCandidate = inspectOciImage(input.candidate, identity);
  if (localCandidate.indexDigest !== input.digest) {
    throw new Error("GHCR digest does not match the verified local OCI candidate");
  }
  const evidence = await verifyGhcrReadback(input.digest, identity);
  process.stdout.write(`${JSON.stringify({
    kind: "takos.image-readback@v1",
    repository: "ghcr.io/takos-inc/takos-computer",
    candidate: input.candidate,
    ...evidence,
    status: "EXACT_DIGEST_READBACK",
  }, null, 2)}\n`);
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`image readback failed: ${message}\n`);
  process.exitCode = 1;
}
