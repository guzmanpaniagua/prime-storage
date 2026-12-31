import { describe, expect, it } from "vitest";
import { isValidAnchorCheckpointIndex, isValidPublishIndexEntry } from "../src/index.js";
import type {
  AnchorCheckpointIndex,
  PhaseType,
  PublishIndex,
  PublishIndexEntry,
  PublishPackageInput,
  PublishPackageResult,
  ProductArtifactReference,
} from "../src/index.js";

const productArtifactReference = (blockIndex: number): ProductArtifactReference => ({
  jobId: "source-job",
  jobType: "PRIME_PRODUCT",
  blockIndex,
  productHash: "a".repeat(64),
  packageId: 1,
  packageFilename: "products-pack-000001.zip",
  packageSha256: "b".repeat(64),
});

const anchorFactors = [{ kind: "AGGREGATED_PRODUCT" as const, product: productArtifactReference(0) }];

const anchorEntry: PublishIndexEntry = {
  packageId: 1,
  filename: "anchor-pack-000001.zip",
  sha256: "c".repeat(64),
  sizeBytes: 2048,
  firstLogicalBlock: 0,
  lastLogicalBlock: 0,
  blockSize: 1,
  blockCount: 1,
  generatorVersion: "1.0.0",
  wheelVersion: "primorial-13-v1",
  publishedAt: "2026-11-15T00:00:00.000Z",
  anchor: {
    strategyVersion: "anchors-package-v1",
    jobId: "anchor-job",
    targetDigits: 10,
    actualDigits: 10,
    rootProductSha256: "d".repeat(64),
    anchorValueSha256: "e".repeat(64),
    anchorHash: "f".repeat(64),
    sourceFactors: anchorFactors,
    checkpoints: [{
      jobId: "anchor-job",
      blockIndex: 0,
      filename: "anchor-partial-0.json",
      sha256: "1".repeat(64),
      sizeBytes: 1024,
      partialHash: "2".repeat(64),
      partialProductSha256: "3".repeat(64),
      currentDigits: 10,
      targetDigits: 10,
      sourceFactors: anchorFactors,
    }],
  },
};

describe("publish-index types", () => {
  it("validates the persisted entry contract independently of app-specific rules", () => {
    const entry: PublishIndexEntry = {
      packageId: 1,
      filename: "products-pack-000001.zip",
      sha256: "b".repeat(64),
      sizeBytes: 2048,
      firstLogicalBlock: 0,
      lastLogicalBlock: 99,
      blockSize: 300,
      blockCount: 100,
      generatorVersion: "1.0.0",
      wheelVersion: "primorial-13-v1",
      publishedAt: "2026-11-04T00:00:00.000Z",
      products: {
        strategyVersion: "products-v1",
        taskContractVersion: "task-v1",
        validatorVersion: "validator-v1",
        sourcePackageId: 1,
        sourceJobId: "job-1",
        sourceBlockIndex: 0,
        sourcePrimeHash: "c".repeat(64),
      },
    };

    expect(isValidPublishIndexEntry(entry, "PRODUCTS")).toBe(true);
    expect(isValidPublishIndexEntry({ ...entry, filename: "../escape.zip" }, "PRODUCTS")).toBe(false);
    expect(isValidPublishIndexEntry({ ...entry, extra: true }, "PRODUCTS")).toBe(false);
    expect(isValidPublishIndexEntry({ ...entry, products: {
      ...entry.products,
      sourcePrimeHash: "not-a-sha256",
    } }, "PRODUCTS")).toBe(false);
    expect(isValidPublishIndexEntry(entry, "PRIMES")).toBe(false);
  });

  it("allows every known phase value", () => {
    const phases: PhaseType[] = [
      "PRIMES",
      "PRODUCTS",
      "ANCHORS",
      "ANCHOR_SIEVE",
      "FACTORS",
      "SMALL_CERTIFICATES",
      "SUCCESSIVE_SIEVES",
      "FINAL_CERTIFICATION",
    ];

    expect(phases).toHaveLength(8);
  });

  it("models a complete PublishIndex with entries", () => {
    const entry: PublishIndexEntry = {
      packageId: 1,
      filename: "primes-pack-000001.zip",
      sha256: "a".repeat(64),
      sizeBytes: 1024,
      firstLogicalBlock: 0,
      lastLogicalBlock: 99,
      blockSize: 300,
      blockCount: 100,
      generatorVersion: "1.0.0",
      wheelVersion: "1.0.0",
      publishedAt: "2026-11-04T00:00:00.000Z",
    };
    const index: PublishIndex = { phase: "PRIMES", packages: [entry] };

    expect(index.phase).toBe("PRIMES");
    expect(index.packages[0]?.packageId).toBe(1);
  });

  it("supports the products extension on an entry", () => {
    const entry: PublishIndexEntry = {
      packageId: 1,
      filename: "products-pack-000001.zip",
      sha256: "b".repeat(64),
      sizeBytes: 2048,
      firstLogicalBlock: 0,
      lastLogicalBlock: 99,
      blockSize: 300,
      blockCount: 100,
      generatorVersion: "1.0.0",
      wheelVersion: "1.0.0",
      publishedAt: "2026-11-04T00:00:00.000Z",
      products: {
        strategyVersion: "1.0.0",
        taskContractVersion: "1.0.0",
        validatorVersion: "1.0.0",
        sourcePackageId: 1,
        sourceJobId: "job-1",
        sourceBlockIndex: 0,
        sourcePrimeHash: "c".repeat(64),
      },
    };

    expect(entry.products?.sourcePackageId).toBe(1);
    expect(entry.products?.strategyVersion).toBe("1.0.0");
    expect(entry.products?.taskContractVersion).toBe("1.0.0");
    expect(entry.products?.validatorVersion).toBe("1.0.0");
  });

  it("validates aggregation and final Anchor metadata only for ANCHORS", () => {
    const sources = [0, 1, 2, 3, 4].map(productArtifactReference);
    const aggregationEntry: PublishIndexEntry = {
      ...anchorEntry,
      anchor: undefined,
      aggregation: {
        strategyVersion: "anchors-package-v1",
        groupId: "group-0",
        groupIndex: 0,
        sourceReferences: [sources[0]!, sources[1]!, sources[2]!, sources[3]!, sources[4]!],
        digitCount: 20,
        aggregatedProductSha256: "4".repeat(64),
      },
    };

    expect(isValidPublishIndexEntry(aggregationEntry, "ANCHORS")).toBe(true);
    expect(isValidPublishIndexEntry(anchorEntry, "ANCHORS")).toBe(true);
    expect(isValidPublishIndexEntry({
      ...aggregationEntry,
      aggregation: { ...aggregationEntry.aggregation!, sourceReferences: sources.slice(0, 4) as never },
    }, "ANCHORS")).toBe(false);
    expect(isValidPublishIndexEntry({ ...anchorEntry, aggregation: aggregationEntry.aggregation }, "ANCHORS")).toBe(false);
    expect(isValidPublishIndexEntry(anchorEntry, "PRODUCTS")).toBe(false);
  });

  it("validates a contiguous checkpoint index and rejects entries after the final partial", () => {
    const checkpoint = anchorEntry.anchor!.checkpoints[0]!;
    const index: AnchorCheckpointIndex = {
      schemaVersion: "anchors-checkpoint-index-v1",
      phase: "ANCHORS",
      jobId: "anchor-job",
      checkpoints: [checkpoint],
    };

    expect(isValidAnchorCheckpointIndex(index)).toBe(true);
    expect(isValidAnchorCheckpointIndex({
      ...index,
      checkpoints: [checkpoint, { ...checkpoint, blockIndex: 1 }],
    })).toBe(false);
    expect(isValidAnchorCheckpointIndex({ ...index, phase: "PRODUCTS" })).toBe(false);
  });

  it("allows blockSize independent of blockCount", () => {
    const entry: PublishIndexEntry = {
      packageId: 1,
      filename: "primes-pack-000001.zip",
      sha256: "f".repeat(64),
      sizeBytes: 1024,
      firstLogicalBlock: 0,
      lastLogicalBlock: 99,
      blockSize: 512,
      blockCount: 100,
      generatorVersion: "1.0.0",
      wheelVersion: "1.0.0",
      publishedAt: "2026-11-04T00:00:00.000Z",
    };

    expect(entry.blockSize).toBe(512);
    expect(entry.blockCount).toBe(100);
  });

  it("models PublishPackageInput and PublishPackageResult", () => {
    const input: PublishPackageInput = {
      phase: "PRODUCTS",
      packageId: 1,
      archive: new Uint8Array([1, 2, 3]),
      blockRange: { first: 0, size: 300 },
      blockSize: 512,
      generatorVersion: "1.0.0",
      wheelVersion: "1.0.0",
      products: {
        strategyVersion: "1.0.0",
        taskContractVersion: "1.0.0",
        validatorVersion: "1.0.0",
        sourceJobId: "job-1",
        sourceBlockIndex: 0,
        sourcePrimeHash: "d".repeat(64),
      },
    };
    const result: PublishPackageResult = {
      status: "registered",
      entry: {
        packageId: 1,
        filename: "products-pack-000001.zip",
        sha256: "e".repeat(64),
        sizeBytes: 3,
        firstLogicalBlock: 0,
        lastLogicalBlock: 299,
        blockSize: 300,
        blockCount: 100,
        generatorVersion: "1.0.0",
        wheelVersion: "1.0.0",
        publishedAt: "2026-11-04T00:00:00.000Z",
      },
      index: { phase: "PRODUCTS", packages: [] },
    };

    expect(input.phase).toBe("PRODUCTS");
    expect(result.status).toBe("registered");
  });
});
