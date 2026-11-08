import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FflateZipService,
  GithubArtifactStorage,
  GithubCampaignCheckpointStore,
} from "../src/index.js";
import type { CampaignCheckpointPointer, CampaignCheckpointSnapshot, PublishIndex } from "../src/index.js";
import { parsePointer } from "../src/usecases/campaign-checkpoints/campaign-checkpoint-core.js";

const config = {
  owner: "acme",
  repository: "prime-storage",
  branch: "main",
  token: "test-token",
};

const campaignId = "prime-search-job-gh";
const jobId = "job-gh";
// Entrada publicada real de distributed-data@32bd723.
const packageIndex = JSON.parse(
  readFileSync(join(__dirname, "fixtures/github/primes-publish-index.sample.json"), "utf-8")
) as PublishIndex;
const actualPointer = JSON.parse(
  readFileSync(join(__dirname, "fixtures/github/campaign-latest.sample.json"), "utf-8")
) as CampaignCheckpointPointer;

const archive = new FflateZipService().compressJson({ kind: "recovery-results", jobId, results: [] });
const archivePath = `campaigns/${campaignId}/recovery/recovered-checkpoint.zip`;

function buildSnapshot(overrides: Partial<CampaignCheckpointSnapshot> = {}): CampaignCheckpointSnapshot {
  return {
    schemaVersion: "1.0.0",
    kind: "campaign-checkpoint",
    campaignId,
    sequence: 1,
    createdAt: "2026-11-06T00:00:00.000Z",
    phase: "PRIMES",
    jobId,
    jobType: "PRIME_SEARCH",
    lastPublishedPackageId: 1,
    lastPublishedLogicalBlock: 99,
    nextLogicalBlockToPublish: 100,
    highestVerifiedResultBlock: 99,
    jobState: { jobId, jobStatus: "RUNNING", completedRanges: 100 },
    packageIndex,
    artifact: {
      kind: "RECOVERY_RESULTS_ARCHIVE",
      path: archivePath,
      sha256: createHash("sha256").update(archive).digest("hex"),
      sizeBytes: archive.byteLength,
    },
    unpublishedResultBlocks: [],
    ...overrides,
  };
}

/**
 * Fetch simulado que emula el flujo de commits de la GitHub API
 * (mismo patrón que github-project-state-store.test.ts).
 */
function createMockFetch(initialFiles: Record<string, string> = {}): {
  fetchImpl: typeof fetch;
  getCommitCount: () => number;
} {
  const storedFiles = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([path, content]) => [path, Buffer.from(content, "utf-8")])
  );
  const blobContents = new Map<string, string>();
  let commitCount = 0;

  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "GET" && url.includes("/contents/")) {
      const rawPath = url.split("/contents/")[1] ?? "";
      const path = decodeURIComponent(rawPath.split("?")[0]);
      const content = storedFiles.get(path);
      if (content === undefined) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(new Uint8Array(content).buffer, { status: 200 });
    }

    if (method === "GET" && url.includes("/git/ref/")) {
      return new Response(
        JSON.stringify({ object: { sha: "base-commit" } }),
        { status: 200 }
      );
    }

    if (method === "GET" && url.includes("/git/commits/")) {
      return new Response(
        JSON.stringify({ tree: { sha: "base-tree" } }),
        { status: 200 }
      );
    }

    if (method === "POST" && url.includes("/git/blobs")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const sha = `blob-${blobContents.size}`;
      blobContents.set(sha, body.content);
      return new Response(JSON.stringify({ sha }), { status: 201 });
    }

    if (method === "POST" && url.includes("/git/trees")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      for (const item of body.tree ?? []) {
        const base64 = blobContents.get(item.sha) ?? "";
        storedFiles.set(item.path, Buffer.from(base64, "base64"));
      }
      return new Response(JSON.stringify({ sha: "new-tree" }), { status: 201 });
    }

    if (method === "POST" && url.includes("/git/commits")) {
      commitCount += 1;
      return new Response(JSON.stringify({ sha: "new-commit" }), { status: 201 });
    }

    if (method === "PATCH" && url.includes("/git/refs/")) {
      return new Response(JSON.stringify({}), { status: 200 });
    }

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  return { fetchImpl, getCommitCount: () => commitCount };
}

describe("GithubCampaignCheckpointStore", () => {
  it("lee el puntero latest real en JSON plano y no crea commits", async () => {
    const pointerPath = `campaigns/${actualPointer.campaignId}/state/latest.json`;
    const { fetchImpl, getCommitCount } = createMockFetch({
      [pointerPath]: JSON.stringify(actualPointer, null, 2),
    });
    const storage = new GithubArtifactStorage(config, fetchImpl);

    const raw = await storage.load({ id: `campaign-checkpoint-latest-${actualPointer.campaignId}`, path: pointerPath });

    expect(parsePointer(actualPointer.campaignId, raw)).toEqual(actualPointer);
    expect(getCommitCount()).toBe(0);
  });

  it("getCheckpoint devuelve null cuando la campaña no tiene checkpoint", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    await expect(store.getCheckpoint(campaignId)).resolves.toBeNull();
  });

  it("propaga un error GitHub distinto de 404 al leer latest", async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/contents/")) return new Response(null, { status: 500 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const store = new GithubCampaignCheckpointStore(new GithubArtifactStorage(config, fetchImpl));

    await expect(store.getCheckpoint(campaignId)).rejects.toMatchObject({
      name: "GithubStorageError",
      code: "GITHUB_TRANSIENT_ERROR",
    });
  });

  it("publishCheckpoint publica y getCheckpoint lee el checkpoint", async () => {
    const { fetchImpl, getCommitCount } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    const result = await store.publishCheckpoint({
      snapshot: buildSnapshot(),
      archive,
      archivePath,
    });
    expect(result.alreadyPublished).toBe(false);
    expect(result.snapshotPath).toBe(
      `campaigns/${campaignId}/state/snapshots/checkpoint-000001.json`
    );

    const checkpoint = await store.getCheckpoint(campaignId);
    expect(checkpoint).not.toBeNull();
    if (!checkpoint) throw new Error("Expected a published checkpoint.");
    const { pointer, snapshot } = checkpoint;
    expect(pointer.sequence).toBe(1);
    expect(pointer.snapshotPath).toBe(result.snapshotPath);
    expect(pointer.snapshotSha256).toBe(result.snapshotSha256);
    expect(snapshot.campaignId).toBe(campaignId);
    expect(snapshot.artifact.path).toBe(archivePath);
    expect(getCommitCount()).toBe(1);
    await expect(store.getArtifact(snapshot.artifact)).resolves.toEqual(archive);
  });

  it("getArtifact rechaza contenido que no coincide con el SHA-256 del snapshot", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);
    const snapshot = buildSnapshot();
    await store.publishCheckpoint({ snapshot, archive, archivePath });
    await storage.saveAt(
      { id: `campaign-artifact-${archivePath}`, path: archivePath },
      new Uint8Array([0, 0, 0]),
      { type: "campaign-artifact", version: "1.0.0" }
    );

    await expect(store.getArtifact(snapshot.artifact)).rejects.toMatchObject({
      name: "CampaignCheckpointError",
      code: "CHECKPOINT_ARCHIVE_HASH_MISMATCH",
    });
  });

  it("publishCheckpoint es idempotente con la misma secuencia y contenido", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    await store.publishCheckpoint({ snapshot: buildSnapshot(), archive, archivePath });
    const result = await store.publishCheckpoint({
      snapshot: buildSnapshot(),
      archive,
      archivePath,
    });
    expect(result.alreadyPublished).toBe(true);
  });

  it("rechaza republicar la misma secuencia con contenido diferente", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    await store.publishCheckpoint({ snapshot: buildSnapshot(), archive, archivePath });
    await expect(
      store.publishCheckpoint({
        snapshot: buildSnapshot({ sequence: 1, createdAt: "2026-11-06T01:00:00.000Z" }),
        archive,
        archivePath,
      })
    ).rejects.toMatchObject({ code: "CHECKPOINT_SEQUENCE_CONFLICT" });
  });

  it("rechaza un snapshot cuyo artefacto no coincide con el hash", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    await expect(
      store.publishCheckpoint({
        snapshot: buildSnapshot({
          artifact: {
            kind: "RECOVERY_RESULTS_ARCHIVE",
            path: archivePath,
            sha256: "b".repeat(64),
            sizeBytes: archive.byteLength,
          },
        }),
        archive,
        archivePath,
      })
    ).rejects.toMatchObject({ code: "CHECKPOINT_INVALID" });
  });

  it("rechaza un snapshot con hash de snapshot distinto al del puntero (hash mismatch)", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubCampaignCheckpointStore(storage);

    // Publicar un checkpoint válido.
    await store.publishCheckpoint({ snapshot: buildSnapshot(), archive, archivePath });

    // Corromper el snapshot almacenado (cambia su contenido → hash mismatch).
    const snapshotPath = `campaigns/${campaignId}/state/snapshots/checkpoint-000001.json`;
    await storage.saveAt(
      { id: "snapshot", path: snapshotPath },
      { schemaVersion: "1.0.0", kind: "corrupted" },
      { type: "campaign-checkpoint-snapshot", version: "1.0.0" }
    );

    await expect(store.getCheckpoint(campaignId)).rejects.toMatchObject({
      name: "CampaignCheckpointError",
      code: "CHECKPOINT_HASH_MISMATCH",
    });
  });
});
