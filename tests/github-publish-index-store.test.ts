import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GithubArtifactStorage,
  GithubPublishIndexStore,
  FflateZipService,
} from "../src/index.js";
import type { PhaseType, ProductArtifactReference, PublishIndex, PublishPackageInput } from "../src/index.js";

const config = {
  owner: "acme",
  repository: "prime-storage",
  branch: "main",
  token: "test-token",
};

// Cada fixture conserva una entrada publicada real; el archivo se reduce para mantener tests pequeños.
const realPrimesIndex = JSON.parse(
  readFileSync(join(__dirname, "fixtures/github/primes-publish-index.sample.json"), "utf-8")
) as PublishIndex;
const realProductsIndex = JSON.parse(
  readFileSync(join(__dirname, "fixtures/github/products-publish-index.sample.json"), "utf-8")
) as PublishIndex;
const realIndexCases: Array<{ phase: PhaseType; path: string; index: PublishIndex }> = [
  { phase: "PRIMES", path: "primes/publish-index.json", index: realPrimesIndex },
  { phase: "PRODUCTS", path: "products/publish-index.json", index: realProductsIndex },
];

/**
 * Fetch simulado que emula el flujo de commits de la GitHub API:
 * - GET   /git/ref/heads/<branch>   → base commit
 * - GET   /git/commits/<sha>        → commit padre (tree)
 * - POST  /git/blobs                → crea blobs (guarda el contenido por sha)
 * - POST  /git/trees                → crea el árbol y "almacena" los ficheros
 * - POST  /git/commits              → crea el commit
 * - PATCH /git/refs/heads/<branch>  → actualiza la rama
 * - GET   /contents/<path>          → lectura de ficheros ya "almacenados"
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
      if (new Headers(init?.headers).get("Accept") !== "application/vnd.github.raw+json") {
        return new Response(JSON.stringify({ message: "Unexpected media type" }), { status: 406 });
      }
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

function makeArchive(phase: PhaseType, packageId: number): Uint8Array {
  return new FflateZipService().compressJson({
    fixture: "storage-publication-test",
    phase,
    packageId,
  });
}

function makeInput(overrides: Partial<PublishPackageInput> = {}): PublishPackageInput {
  const phase = overrides.phase ?? "PRIMES";
  const packageId = overrides.packageId ?? 1;
  const firstLogicalBlock = (packageId - 1) * 100;
  return {
    phase,
    packageId,
    archive: makeArchive(phase, packageId),
    blockRange: { first: firstLogicalBlock, size: 100 },
    blockSize: 30030,
    generatorVersion: "1.0.0",
    wheelVersion: "primorial-13-v1",
    ...overrides,
  };
}

describe("GithubPublishIndexStore", () => {
  it.each(realIndexCases)("lee el índice $phase con el formato plano real sin crear commits", async ({ phase, path, index }) => {
    const { fetchImpl, getCommitCount } = createMockFetch({ [path]: JSON.stringify(index, null, 2) });
    const store = new GithubPublishIndexStore(new GithubArtifactStorage(config, fetchImpl));

    await expect(store.getPublishedPackages(phase)).resolves.toEqual(index.packages);
    expect(getCommitCount()).toBe(0);
  });

  it("registers a package and reads the index back", async () => {
    const { fetchImpl, getCommitCount } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubPublishIndexStore(storage);

    const result = await store.registerPublishedPackage(makeInput());

    expect(result.status).toBe("registered");
    expect(result.entry.packageId).toBe(1);
    expect(result.entry.filename).toBe("primes-pack-000001.zip");
    expect(result.entry.sha256).toMatch(/^[a-f0-9]{64}$/);

    const packages = await store.getPublishedPackages("PRIMES");
    expect(packages).toHaveLength(1);
    expect(packages[0]?.packageId).toBe(1);
    expect(getCommitCount()).toBe(1);
  });

  it("publishes a five-source aggregation ZIP under the ANCHORS index", async () => {
    const { fetchImpl, getCommitCount } = createMockFetch();
    const store = new GithubPublishIndexStore(new GithubArtifactStorage(config, fetchImpl));
    const sourceReferences = [0, 1, 2, 3, 4].map((blockIndex) => ({
      jobId: "source-job",
      jobType: "PRIME_PRODUCT" as const,
      blockIndex,
      productHash: "a".repeat(64),
      packageId: 1,
      packageFilename: "products-pack-000001.zip",
      packageSha256: "b".repeat(64),
    })) as [ProductArtifactReference, ProductArtifactReference, ProductArtifactReference,
      ProductArtifactReference, ProductArtifactReference];
    const result = await store.registerPublishedPackage(makeInput({
      phase: "ANCHORS",
      packageId: 1,
      blockRange: { first: 0, size: 1 },
      blockSize: 1,
      aggregation: {
        strategyVersion: "anchors-package-v1",
        groupId: "group-0",
        groupIndex: 0,
        sourceReferences,
        digitCount: 20,
        aggregatedProductSha256: "c".repeat(64),
      },
    }));

    expect(result.entry.filename).toBe("anchor-pack-000001.zip");
    expect(result.entry.aggregation?.sourceReferences).toHaveLength(5);
    expect(result.index.phase).toBe("ANCHORS");
    expect(getCommitCount()).toBe(1);
  });

  it("includes related checkpoint artifacts in the package commit", async () => {
    const { fetchImpl, getCommitCount } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubPublishIndexStore(storage);
    const checkpointRef = {
      id: "campaign-latest",
      path: "campaigns/camp-1/state/latest.json",
    };

    await store.registerPublishedPackage({
      ...makeInput(),
      additionalArtifacts: [{
        reference: checkpointRef,
        data: { sequence: 1 },
        metadata: { type: "campaign-checkpoint-latest", version: "1.0.0" },
      }],
    });

    expect(getCommitCount()).toBe(1);
    await expect(storage.load(checkpointRef)).resolves.toEqual({ sequence: 1 });
  });

  it("reads a package by packageId", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubPublishIndexStore(storage);

    await store.registerPublishedPackage(makeInput({ packageId: 3 }));

    const entry = await store.getPublishedPackage("PRIMES", 3);
    expect(entry).not.toBeNull();
    expect(entry?.packageId).toBe(3);
  });

  it("recovers the published ZIP with integrity verification", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubPublishIndexStore(storage);

    const archive = makeArchive("PRIMES", 1);
    await store.registerPublishedPackage(makeInput({ archive }));

    const recovered = await store.getPublishedArchive("PRIMES", 1);

    expect(recovered).not.toBeNull();
    expect(Array.from(recovered as Uint8Array)).toEqual(Array.from(archive));
  });

  it("is idempotent for the same package", async () => {
    const { fetchImpl } = createMockFetch();
    const storage = new GithubArtifactStorage(config, fetchImpl);
    const store = new GithubPublishIndexStore(storage);

    const input = makeInput();
    const first = await store.registerPublishedPackage(input);
    const second = await store.registerPublishedPackage(input);

    expect(first.status).toBe("registered");
    expect(second.status).toBe("already-published");
  });
});
