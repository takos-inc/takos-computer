import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";

export const IMAGE_REPOSITORY = "takos-inc/takos-computer";
export const IMAGE_SOURCE_URL =
  "https://github.com/takos-inc/takos-computer";

export interface ImageIdentity {
  readonly version: string;
  readonly sourceCommit: string;
}

interface Descriptor {
  readonly mediaType?: string;
  readonly digest?: string;
  readonly platform?: { readonly os?: string; readonly architecture?: string };
  readonly annotations?: Record<string, unknown>;
}

interface Manifest {
  readonly config?: Descriptor;
  readonly layers?: readonly Descriptor[];
}

interface Index {
  readonly manifests?: readonly Descriptor[];
}

export interface ImageEvidence {
  readonly indexDigest: string;
  readonly platformDigest: string;
  readonly sourceCommit: string;
  readonly version: string;
  readonly provenancePredicateType: string;
}

export function imageCandidateBuildArgs(
  outputPath: string,
  identity: ImageIdentity,
): string[] {
  return [
    "buildx",
    "build",
    "--builder",
    "default",
    "--platform",
    "linux/amd64",
    "--provenance=mode=max",
    "--build-arg",
    `TAKOS_COMPUTER_SOURCE_COMMIT=${identity.sourceCommit}`,
    "--build-arg",
    `TAKOS_COMPUTER_VERSION=${identity.version}`,
    "--output",
    `type=oci,dest=${outputPath}`,
    "--file",
    "deploy/docker/Dockerfile",
    ".",
  ];
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function assertDigest(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw new Error(`${label} must be a sha256 digest`);
  }
}

function decodeJson<T>(bytes: Uint8Array, label: string): T {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8")) as T;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function archiveEntry(archive: string, name: string): Buffer {
  try {
    return execFileSync("tar", ["-xOf", archive, name], {
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read OCI entry ${name}: ${detail}`);
  }
}

function localBlob(archive: string, digest: unknown, label: string): Buffer {
  assertDigest(digest, `${label} descriptor`);
  const bytes = archiveEntry(archive, `blobs/sha256/${digest.slice(7)}`);
  if (digestOf(bytes) !== digest) {
    throw new Error(`${label} digest mismatch`);
  }
  return bytes;
}

function statementMatches(bytes: Uint8Array, identity: ImageIdentity): string {
  const statement = decodeJson<Record<string, unknown>>(bytes, "SLSA statement");
  const predicateType = statement.predicateType;
  const predicate = statement.predicate as {
    buildDefinition?: { externalParameters?: unknown };
    invocation?: { parameters?: { args?: Record<string, unknown> } };
    metadata?: Record<string, unknown>;
  } | undefined;
  const externalParameters = predicate?.buildDefinition?.externalParameters;
  const contains = (value: unknown, expected: string, argName: string): boolean => {
    if (typeof value === "string") {
      return value === expected || value === `${argName}=${expected}`;
    }
    if (Array.isArray(value)) {
      return value.some((item) => contains(item, expected, argName));
    }
    if (typeof value === "object" && value !== null) {
      return Object.entries(value).some(([key, item]) =>
        key === argName
          ? item === expected
          : contains(item, expected, argName)
      );
    }
    return false;
  };
  const buildArgs = predicate?.invocation?.parameters?.args ?? {};
  const buildkitMetadata = predicate?.metadata?.[
    "https://mobyproject.org/buildkit@v1#metadata"
  ] as { vcs?: { revision?: unknown; source?: unknown } } | undefined;
  const sourceCommitMatches =
    buildkitMetadata?.vcs?.revision === identity.sourceCommit &&
    buildkitMetadata?.vcs?.source === `${IMAGE_SOURCE_URL}.git`;
  const buildArgsMatch =
    buildArgs["build-arg:TAKOS_COMPUTER_SOURCE_COMMIT"] === identity.sourceCommit &&
    buildArgs["build-arg:TAKOS_COMPUTER_VERSION"] === identity.version;
  const v1ParametersMatch =
    contains(
      externalParameters,
      identity.sourceCommit,
      "TAKOS_COMPUTER_SOURCE_COMMIT",
    ) &&
    contains(externalParameters, identity.version, "TAKOS_COMPUTER_VERSION");
  if (
    typeof predicateType !== "string" ||
    !/^https:\/\/slsa\.dev\/provenance\/(?:v0\.2|v1(?:\/|$))/u.test(predicateType) ||
    !(sourceCommitMatches && buildArgsMatch) && !v1ParametersMatch
  ) {
    throw new Error("provenance does not bind the candidate repository, version, and source commit");
  }
  return predicateType;
}

function expectedLabels(identity: ImageIdentity): Record<string, string> {
  return {
    "org.opencontainers.image.source": IMAGE_SOURCE_URL,
    "org.opencontainers.image.revision": identity.sourceCommit,
    "org.opencontainers.image.version": identity.version,
  };
}

function checkConfig(config: unknown, identity: ImageIdentity): void {
  const value = config as {
    architecture?: unknown;
    os?: unknown;
    config?: { Labels?: Record<string, unknown> };
  };
  if (value.os !== "linux" || value.architecture !== "amd64") {
    throw new Error("image config is not linux/amd64");
  }
  const labels = value.config?.Labels ?? {};
  for (const [name, expected] of Object.entries(expectedLabels(identity))) {
    if (labels[name] !== expected) {
      throw new Error(`image label ${name} does not match candidate identity`);
    }
  }
}

function inspectProvenance(
  descriptors: readonly Descriptor[],
  platformDigest: string,
  readManifest: (descriptor: Descriptor) => Manifest,
  readLayer: (descriptor: Descriptor) => Uint8Array,
  identity: ImageIdentity,
): string {
  const descriptor = descriptors.find((item) =>
    item.annotations?.["vnd.docker.reference.type"] === "attestation-manifest" &&
    item.annotations?.["vnd.docker.reference.digest"] === platformDigest
  );
  if (!descriptor) {
    throw new Error("image index has no provenance attestation for linux/amd64");
  }
  const manifest = readManifest(descriptor);
  const layer = manifest.layers?.find((item) =>
    item.mediaType === "application/vnd.in-toto+json" ||
    item.mediaType === "application/vnd.in-toto+json+gzip"
  );
  if (!layer) throw new Error("provenance attestation has no in-toto statement");
  let bytes = readLayer(layer);
  if (layer.mediaType === "application/vnd.in-toto+json+gzip") {
    bytes = gunzipSync(bytes);
  }
  return statementMatches(bytes, identity);
}

export function inspectOciImage(
  archive: string,
  identity: ImageIdentity,
): ImageEvidence {
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(identity.version)) {
    throw new Error("image version must be stable SemVer");
  }
  if (!/^[a-f0-9]{40,64}$/u.test(identity.sourceCommit)) {
    throw new Error("source commit must be a full Git object id");
  }
  const layoutBytes = archiveEntry(archive, "index.json");
  const layout = decodeJson<Index>(layoutBytes, "OCI layout index");
  const roots = layout.manifests ?? [];
  if (
    roots.length !== 1 ||
    roots[0]?.mediaType !== "application/vnd.oci.image.index.v1+json"
  ) {
    throw new Error("OCI archive must contain one top-level image index");
  }
  const indexDigest = roots[0].digest;
  assertDigest(indexDigest, "top-level image index");
  const index = decodeJson<Index>(
    localBlob(archive, indexDigest, "top-level image index"),
    "top-level image index",
  );
  const descriptors = index.manifests ?? [];
  const images = descriptors.filter((item) =>
    item.platform?.os === "linux" && item.platform.architecture === "amd64"
  );
  if (images.length !== 1) {
    throw new Error(`expected one linux/amd64 image, found ${images.length}`);
  }
  const image = images[0]!;
  const manifest = decodeJson<Manifest>(
    localBlob(archive, image.digest, "platform manifest"),
    "platform manifest",
  );
  const configBytes = localBlob(archive, manifest.config?.digest, "image config");
  checkConfig(decodeJson(configBytes, "image config"), identity);
  const platformDigest = image.digest;
  assertDigest(platformDigest, "platform manifest");
  const provenancePredicateType = inspectProvenance(
    descriptors,
    platformDigest,
    (descriptor) => decodeJson<Manifest>(
      localBlob(archive, descriptor.digest, "attestation manifest"),
      "attestation manifest",
    ),
    (descriptor) => localBlob(archive, descriptor.digest, "attestation layer"),
    identity,
  );
  return {
    indexDigest,
    platformDigest,
    sourceCommit: identity.sourceCommit,
    version: identity.version,
    provenancePredicateType,
  };
}

async function remoteJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  expectedDigest?: string,
): Promise<{ response: Response; value: unknown }> {
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept:
        "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
    },
  });
  if (!response.ok) throw new Error(`GHCR read returned HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (
    expectedDigest !== undefined &&
    (response.headers.get("docker-content-digest") !== expectedDigest ||
      digestOf(bytes) !== expectedDigest)
  ) {
    throw new Error("GHCR manifest content digest did not match its descriptor");
  }
  return { response, value: decodeJson(bytes, "GHCR manifest") };
}

async function remoteBlob(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  digest: string,
): Promise<Buffer> {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`GHCR blob read returned HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digestOf(bytes) !== digest) throw new Error("GHCR blob digest mismatch");
  return bytes;
}

export async function verifyGhcrReadback(
  digest: string,
  identity: ImageIdentity,
  fetchImpl: typeof fetch = fetch,
): Promise<ImageEvidence> {
  assertDigest(digest, "registry image digest");
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(identity.version)) {
    throw new Error("image version must be stable SemVer");
  }
  if (!/^[a-f0-9]{40,64}$/u.test(identity.sourceCommit)) {
    throw new Error("source commit must be a full Git object id");
  }
  const tokenUrl = new URL("https://ghcr.io/token");
  tokenUrl.searchParams.set("service", "ghcr.io");
  tokenUrl.searchParams.set("scope", `repository:${IMAGE_REPOSITORY}:pull`);
  const tokenResponse = await fetchImpl(tokenUrl);
  if (!tokenResponse.ok) {
    throw new Error(`GHCR anonymous pull token returned HTTP ${tokenResponse.status}`);
  }
  const tokenBody = await tokenResponse.json() as { token?: unknown };
  if (typeof tokenBody.token !== "string" || tokenBody.token === "") {
    throw new Error("GHCR anonymous pull response did not contain a token");
  }
  const token = tokenBody.token;
  const base = `https://ghcr.io/v2/${IMAGE_REPOSITORY}`;
  const indexRead = await remoteJson(fetchImpl, `${base}/manifests/${digest}`, token);
  if (indexRead.response.headers.get("docker-content-digest") !== digest) {
    throw new Error("GHCR returned a different digest than the requested immutable digest");
  }
  const index = indexRead.value as Index;
  const descriptors = index.manifests ?? [];
  const images = descriptors.filter((item) =>
    item.platform?.os === "linux" && item.platform.architecture === "amd64"
  );
  if (images.length !== 1) {
    throw new Error(`GHCR digest must contain one linux/amd64 image, found ${images.length}`);
  }
  const image = images[0]!;
  assertDigest(image.digest, "GHCR platform manifest");
  const manifestRead = await remoteJson(
    fetchImpl,
    `${base}/manifests/${image.digest}`,
    token,
    image.digest,
  );
  const manifest = manifestRead.value as Manifest;
  assertDigest(manifest.config?.digest, "GHCR image config");
  const configBytes = await remoteBlob(
    fetchImpl,
    `${base}/blobs/${manifest.config.digest}`,
    token,
    manifest.config.digest,
  );
  checkConfig(decodeJson(configBytes, "GHCR image config"), identity);
  const provenanceDescriptor = descriptors.find((item) =>
    item.annotations?.["vnd.docker.reference.type"] === "attestation-manifest" &&
    item.annotations?.["vnd.docker.reference.digest"] === image.digest
  );
  if (!provenanceDescriptor?.digest) {
    throw new Error("GHCR image index has no provenance attestation for linux/amd64");
  }
  const provenanceManifestRead = await remoteJson(
    fetchImpl,
    `${base}/manifests/${provenanceDescriptor.digest}`,
    token,
    provenanceDescriptor.digest,
  );
  const provenanceManifest = provenanceManifestRead.value as Manifest;
  const layer = provenanceManifest.layers?.find((item) =>
    item.mediaType === "application/vnd.in-toto+json" ||
    item.mediaType === "application/vnd.in-toto+json+gzip"
  );
  if (!layer?.digest) throw new Error("GHCR provenance has no in-toto statement");
  let statement = await remoteBlob(
    fetchImpl,
    `${base}/blobs/${layer.digest}`,
    token,
    layer.digest,
  );
  if (layer.mediaType === "application/vnd.in-toto+json+gzip") {
    statement = gunzipSync(statement);
  }
  const provenancePredicateType = statementMatches(statement, identity);
  return {
    indexDigest: digest,
    platformDigest: image.digest,
    sourceCommit: identity.sourceCommit,
    version: identity.version,
    provenancePredicateType,
  };
}
