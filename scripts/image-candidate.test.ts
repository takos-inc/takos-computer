import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import {
  IMAGE_REPOSITORY,
  IMAGE_SOURCE_URL,
  imageCandidateBuildArgs,
  verifyGhcrReadback,
} from "./image-candidate.ts";

const sourceCommit = "a".repeat(40);
const version = "2.2.2";

function bytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value));
}

function digest(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function fixtureFetch(options: { wrongDigest?: boolean; wrongRevision?: boolean } = {}) {
  const config = bytes({
    architecture: "amd64",
    os: "linux",
    config: {
      Labels: {
        "org.opencontainers.image.source": IMAGE_SOURCE_URL,
        "org.opencontainers.image.revision": options.wrongRevision
          ? "b".repeat(40)
          : sourceCommit,
        "org.opencontainers.image.version": version,
      },
    },
  });
  const configDigest = digest(config);
  const platformManifest = bytes({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { digest: configDigest },
    layers: [],
  });
  const platformDigest = digest(platformManifest);
  const statement = bytes({
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v0.2",
    predicate: {
      invocation: {
        parameters: {
          args: {
            "build-arg:TAKOS_COMPUTER_SOURCE_COMMIT": sourceCommit,
            "build-arg:TAKOS_COMPUTER_VERSION": version,
          },
        },
      },
      metadata: {
        "https://mobyproject.org/buildkit@v1#metadata": {
          vcs: {
            revision: sourceCommit,
            source: `${IMAGE_SOURCE_URL}.git`,
          },
        },
      },
    },
  });
  const statementDigest = digest(statement);
  const attestationManifest = bytes({
    schemaVersion: 2,
    layers: [{
      mediaType: "application/vnd.in-toto+json",
      digest: statementDigest,
    }],
  });
  const attestationDigest = digest(attestationManifest);
  const index = bytes({
    schemaVersion: 2,
    manifests: [
      {
        digest: platformDigest,
        platform: { os: "linux", architecture: "amd64" },
      },
      {
        digest: attestationDigest,
        annotations: {
          "vnd.docker.reference.type": "attestation-manifest",
          "vnd.docker.reference.digest": platformDigest,
        },
      },
    ],
  });
  const indexDigest = digest(index);
  const requests: string[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("https://ghcr.io/token?")) {
      return new Response(JSON.stringify({ token: "fixture-token" }), {
        headers: { "content-type": "application/json" },
      });
    }
    const manifestMatch = url.match(/\/manifests\/(sha256:[a-f0-9]{64})$/u);
    if (manifestMatch?.[1] === indexDigest) {
      return new Response(index, {
        headers: {
          "content-type": "application/vnd.oci.image.index.v1+json",
          "docker-content-digest": options.wrongDigest
            ? `sha256:${"c".repeat(64)}`
            : indexDigest,
        },
      });
    }
    if (manifestMatch?.[1] === platformDigest) {
      return new Response(platformManifest, {
        headers: { "docker-content-digest": platformDigest },
      });
    }
    if (manifestMatch?.[1] === attestationDigest) {
      return new Response(attestationManifest, {
        headers: { "docker-content-digest": attestationDigest },
      });
    }
    if (url.endsWith(`/blobs/${configDigest}`)) return new Response(config);
    if (url.endsWith(`/blobs/${statementDigest}`)) return new Response(statement);
    throw new Error(`unexpected fixture URL ${url}; method=${init?.method ?? "GET"}`);
  };
  return { fetchMock, requests, indexDigest };
}

test("candidate build args pin platform, source commit, version, and local OCI output", () => {
  const args = imageCandidateBuildArgs(
    "/root/dev/tmp/candidate.oci.tar",
    { sourceCommit, version },
  );
  expect(args).toContain("linux/amd64");
  expect(args).toContain("--provenance=mode=max");
  expect(args).toContain(`TAKOS_COMPUTER_SOURCE_COMMIT=${sourceCommit}`);
  expect(args).toContain(`TAKOS_COMPUTER_VERSION=${version}`);
  expect(args).toContain("type=oci,dest=/root/dev/tmp/candidate.oci.tar");
  expect(args).not.toContain("--push");
});

test("GHCR readback checks the exact digest, linux/amd64 labels, and SLSA provenance", async () => {
  const fixture = fixtureFetch();
  const evidence = await verifyGhcrReadback(
    fixture.indexDigest,
    { sourceCommit, version },
    fixture.fetchMock,
  );
  expect(evidence.indexDigest).toBe(fixture.indexDigest);
  expect(evidence.sourceCommit).toBe(sourceCommit);
  expect(evidence.version).toBe(version);
  expect(evidence.provenancePredicateType).toBe("https://slsa.dev/provenance/v0.2");
  expect(fixture.requests.every((url) => url.startsWith("https://ghcr.io/"))).toBe(true);
  expect(fixture.requests.some((url) => url.includes(IMAGE_REPOSITORY))).toBe(true);
});

test("GHCR readback fails closed for digest or source label mismatch", async () => {
  const badDigest = fixtureFetch({ wrongDigest: true });
  await expect(
    verifyGhcrReadback(badDigest.indexDigest, { sourceCommit, version }, badDigest.fetchMock),
  ).rejects.toThrow("different digest");

  const badRevision = fixtureFetch({ wrongRevision: true });
  await expect(
    verifyGhcrReadback(badRevision.indexDigest, { sourceCommit, version }, badRevision.fetchMock),
  ).rejects.toThrow("image label org.opencontainers.image.revision");
});
