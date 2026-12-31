import { createHash } from "node:crypto";
import { isUint8Array } from "../../models/persisted-artifact-document.js";
import type { ArtifactStorage, ArtifactWrite } from "../../contracts/artifact-storage.js";
import { PublishIndexError } from "./publish-index-error.js";
import { isStorageNotFoundError } from "../../utils/storage-errors.js";
import type {
  PhaseType,
  PublishIndex,
  PublishIndexEntry,
  PublishPackageInput,
  PublishPackageResult,
} from "./publish-index-types.js";

export const PHASE_PREFIXES: Record<PhaseType, string> = {
  PRIMES: "primes",
  PRODUCTS: "products",
  ANCHORS: "anchor",
  ANCHOR_SIEVE: "anchor-sieve",
  FACTORS: "factors",
  SMALL_CERTIFICATES: "small-certificates",
  SUCCESSIVE_SIEVES: "successive-sieves",
  FINAL_CERTIFICATION: "final-certificates",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SHA256 = /^[a-f0-9]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

function validProductArtifactReference(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 7) return false;
  return typeof value.jobId === "string" && !!value.jobId.trim()
    && (value.jobType === "PRIME_PRODUCT" || value.jobType === "PRODUCT_AGGREGATION")
    && Number.isSafeInteger(value.blockIndex) && (value.blockIndex as number) >= 0
    && typeof value.productHash === "string" && SHA256.test(value.productHash)
    && Number.isSafeInteger(value.packageId) && (value.packageId as number) > 0
    && typeof value.packageFilename === "string" && /^[a-z0-9-]+\.zip$/.test(value.packageFilename)
    && typeof value.packageSha256 === "string" && SHA256.test(value.packageSha256);
}

function validLoosePrimeReference(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 8) return false;
  return typeof value.primeValue === "string" && DECIMAL.test(value.primeValue)
    && typeof value.sourceJobId === "string" && !!value.sourceJobId.trim()
    && Number.isSafeInteger(value.sourceBlockIndex) && (value.sourceBlockIndex as number) >= 0
    && typeof value.sourcePrimeHash === "string" && SHA256.test(value.sourcePrimeHash)
    && Number.isSafeInteger(value.sourcePackageId) && (value.sourcePackageId as number) > 0
    && typeof value.sourcePackageFilename === "string" && /^[a-z0-9-]+\.zip$/.test(value.sourcePackageFilename)
    && typeof value.sourcePackageSha256 === "string" && SHA256.test(value.sourcePackageSha256)
    && typeof value.wheelVersion === "string" && !!value.wheelVersion.trim();
}

function validAnchorFactorReference(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 2
    && (value.kind === "AGGREGATED_PRODUCT"
      ? validProductArtifactReference(value.product)
      : value.kind === "LOOSE_PRIME" && validLoosePrimeReference(value.prime));
}

function validAggregationMetadata(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 6
    || value.strategyVersion !== "anchors-package-v1"
    || typeof value.groupId !== "string" || !value.groupId.trim()
    || !Number.isSafeInteger(value.groupIndex) || (value.groupIndex as number) < 0
    || !Number.isSafeInteger(value.digitCount) || (value.digitCount as number) < 1
    || typeof value.aggregatedProductSha256 !== "string" || !SHA256.test(value.aggregatedProductSha256)
    || !Array.isArray(value.sourceReferences) || value.sourceReferences.length !== 5
    || !value.sourceReferences.every(validProductArtifactReference)) return false;
  const sources = value.sourceReferences as Array<Record<string, unknown>>;
  return sources.every((source) => source.jobType === "PRIME_PRODUCT")
    && new Set(sources.map((source) => `${source.jobId}:${source.blockIndex}`)).size === 5
    && sources.every((source, index) => index === 0
      || (source.jobId === sources[0]?.jobId && source.blockIndex === Number(sources[index - 1]?.blockIndex) + 1));
}

function validAnchorCheckpoint(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 10) return false;
  return typeof value.jobId === "string" && !!value.jobId.trim()
    && Number.isSafeInteger(value.blockIndex) && (value.blockIndex as number) >= 0
    && typeof value.filename === "string" && /^[a-z0-9-]+\.json$/.test(value.filename)
    && typeof value.sha256 === "string" && SHA256.test(value.sha256)
    && Number.isSafeInteger(value.sizeBytes) && (value.sizeBytes as number) > 0
    && typeof value.partialHash === "string" && SHA256.test(value.partialHash)
    && typeof value.partialProductSha256 === "string" && SHA256.test(value.partialProductSha256)
    && Number.isSafeInteger(value.currentDigits) && (value.currentDigits as number) > 0
    && Number.isSafeInteger(value.targetDigits) && (value.targetDigits as number) > 0
    && Array.isArray(value.sourceFactors) && value.sourceFactors.every(validAnchorFactorReference);
}

function validAnchorMetadata(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 9
    || value.strategyVersion !== "anchors-package-v1"
    || typeof value.jobId !== "string" || !value.jobId.trim()
    || !Number.isSafeInteger(value.targetDigits) || (value.targetDigits as number) < 1
    || !Number.isSafeInteger(value.actualDigits) || (value.actualDigits as number) < (value.targetDigits as number)
    || typeof value.rootProductSha256 !== "string" || !SHA256.test(value.rootProductSha256)
    || typeof value.anchorValueSha256 !== "string" || !SHA256.test(value.anchorValueSha256)
    || typeof value.anchorHash !== "string" || !SHA256.test(value.anchorHash)
    || !Array.isArray(value.sourceFactors) || value.sourceFactors.length === 0
    || !value.sourceFactors.every(validAnchorFactorReference)
    || !Array.isArray(value.checkpoints) || !value.checkpoints.every(validAnchorCheckpoint)) return false;
  const checkpoints = value.checkpoints as Array<{
    jobId: string;
    blockIndex: number;
    sourceFactors: unknown[];
    currentDigits: number;
    targetDigits: number;
  }>;
  const finalCheckpoint = checkpoints.at(-1);
  return checkpoints.length > 0 && checkpoints.every((checkpoint, index) => {
    const previous = checkpoints[index - 1];
    const orderedPrefix = !previous || (checkpoint.sourceFactors.length >= previous.sourceFactors.length
      && canonicalJson(checkpoint.sourceFactors.slice(0, previous.sourceFactors.length))
        === canonicalJson(previous.sourceFactors));
    return checkpoint.jobId === value.jobId
      && checkpoint.blockIndex === index
      && orderedPrefix
      && (index === checkpoints.length - 1 || checkpoint.currentDigits < checkpoint.targetDigits);
  })
    && !!finalCheckpoint && finalCheckpoint.currentDigits >= finalCheckpoint.targetDigits
    && finalCheckpoint.currentDigits === value.actualDigits
    && canonicalJson(finalCheckpoint.sourceFactors) === canonicalJson(value.sourceFactors);
}

export function isValidAnchorCheckpointIndex(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 4
    || value.schemaVersion !== "anchors-checkpoint-index-v1"
    || value.phase !== "ANCHORS"
    || typeof value.jobId !== "string" || !value.jobId.trim()
    || !Array.isArray(value.checkpoints)
    || !value.checkpoints.every(validAnchorCheckpoint)) return false;
  const checkpoints = value.checkpoints as Array<{
    jobId: string;
    blockIndex: number;
    sourceFactors: unknown[];
    currentDigits: number;
    targetDigits: number;
  }>;
  return checkpoints.every((checkpoint, index) => {
    const previous = checkpoints[index - 1];
    return checkpoint.jobId === value.jobId
      && checkpoint.blockIndex === index
      && (!previous || (checkpoint.sourceFactors.length >= previous.sourceFactors.length
        && canonicalJson(checkpoint.sourceFactors.slice(0, previous.sourceFactors.length))
          === canonicalJson(previous.sourceFactors)))
      && (index === checkpoints.length - 1 || checkpoint.currentDigits < checkpoint.targetDigits);
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function isValidPublishIndexEntry(
  value: unknown,
  phase: PhaseType
): value is PublishIndexEntry {
  if (!isRecord(value)) return false;
  const entry = value;
  if (Object.keys(entry).some((key) => ![
    "packageId", "filename", "sha256", "sizeBytes", "firstLogicalBlock",
    "lastLogicalBlock", "blockSize", "blockCount", "generatorVersion",
    "wheelVersion", "publishedAt", "products", "aggregation", "anchor",
  ].includes(key))) {
    return false;
  }

  const packageId = entry.packageId;
  const validCore = Number.isSafeInteger(packageId)
    && (packageId as number) > 0
    && entry.filename === `${PHASE_PREFIXES[phase]}-pack-${String(packageId).padStart(6, "0")}.zip`
    && typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256)
    && Number.isSafeInteger(entry.sizeBytes) && (entry.sizeBytes as number) > 0
    && Number.isSafeInteger(entry.firstLogicalBlock) && (entry.firstLogicalBlock as number) >= 0
    && Number.isSafeInteger(entry.lastLogicalBlock) && (entry.lastLogicalBlock as number) >= (entry.firstLogicalBlock as number)
    && Number.isSafeInteger(entry.blockSize) && (entry.blockSize as number) > 0
    && Number.isSafeInteger(entry.blockCount) && (entry.blockCount as number) > 0
    && (entry.lastLogicalBlock as number) - (entry.firstLogicalBlock as number) + 1 === entry.blockCount
    && typeof entry.generatorVersion === "string" && !!entry.generatorVersion.trim() && entry.generatorVersion.length <= 64
    && typeof entry.wheelVersion === "string" && !!entry.wheelVersion.trim()
    && typeof entry.publishedAt === "string" && Number.isFinite(Date.parse(entry.publishedAt));

  const products = entry.products;
  const validProducts = phase === "PRODUCTS"
    ? isRecord(products)
      && !Object.keys(products).some((key) => ![
        "strategyVersion", "taskContractVersion", "validatorVersion", "sourcePackageId",
        "sourceJobId", "sourceBlockIndex", "sourcePrimeHash",
      ].includes(key))
      && typeof products.strategyVersion === "string" && !!products.strategyVersion.trim()
      && typeof products.taskContractVersion === "string" && !!products.taskContractVersion.trim()
      && typeof products.validatorVersion === "string" && !!products.validatorVersion.trim()
      && Number.isSafeInteger(products.sourcePackageId) && (products.sourcePackageId as number) > 0
      && typeof products.sourceJobId === "string" && !!products.sourceJobId.trim()
      && (products.sourceBlockIndex === undefined || (Number.isSafeInteger(products.sourceBlockIndex) && (products.sourceBlockIndex as number) >= 0))
      && (products.sourcePrimeHash === undefined || (typeof products.sourcePrimeHash === "string" && /^[a-f0-9]{64}$/.test(products.sourcePrimeHash)))
    : products === undefined;

  const aggregation = entry.aggregation;
  const anchor = entry.anchor;
  const validAnchors = phase === "ANCHORS"
    ? (validAggregationMetadata(aggregation) && anchor === undefined)
      || (validAnchorMetadata(anchor) && aggregation === undefined)
    : aggregation === undefined && anchor === undefined;

  return validCore && validProducts && validAnchors;
}

export function emptyIndex(phase: PhaseType): PublishIndex {
  return { phase, packages: [] };
}

export function sameEntry(
  existing: PublishIndexEntry,
  incoming: PublishIndexEntry
): boolean {
  return existing.packageId === incoming.packageId
    && existing.filename === incoming.filename
    && existing.sha256 === incoming.sha256
    && existing.sizeBytes === incoming.sizeBytes
    && existing.firstLogicalBlock === incoming.firstLogicalBlock
    && existing.lastLogicalBlock === incoming.lastLogicalBlock
    && existing.blockSize === incoming.blockSize
    && existing.blockCount === incoming.blockCount
    && existing.generatorVersion === incoming.generatorVersion
    && existing.wheelVersion === incoming.wheelVersion
    && sameProductsMetadata(existing.products, incoming.products)
    && canonicalJson(existing.aggregation) === canonicalJson(incoming.aggregation)
    && canonicalJson(existing.anchor) === canonicalJson(incoming.anchor);
  // publishedAt se excluye deliberadamente: no participa en la igualdad.
}

function sameProductsMetadata(
  existing: PublishIndexEntry["products"],
  incoming: PublishIndexEntry["products"]
): boolean {
  // Source metadata is part of PRODUCTS identity; undefined must match undefined.
  return existing?.strategyVersion === incoming?.strategyVersion
    && existing?.taskContractVersion === incoming?.taskContractVersion
    && existing?.validatorVersion === incoming?.validatorVersion
    && existing?.sourcePackageId === incoming?.sourcePackageId
    && existing?.sourceJobId === incoming?.sourceJobId
    && existing?.sourceBlockIndex === incoming?.sourceBlockIndex
    && existing?.sourcePrimeHash === incoming?.sourcePrimeHash;
}

export const PHASE_FOLDERS: Record<PhaseType, string> = {
  PRIMES: "primes",
  PRODUCTS: "products",
  ANCHORS: "anchors",
  ANCHOR_SIEVE: "sieves/anchor-sieve",
  FACTORS: "factors",
  SMALL_CERTIFICATES: "certificates/small",
  SUCCESSIVE_SIEVES: "sieves/successive",
  FINAL_CERTIFICATION: "certificates/final",
};

export function phaseFolder(phase: PhaseType): string {
  return PHASE_FOLDERS[phase];
}

export function indexReference(phase: PhaseType) {
  return {
    id: `publish-index-${phase}`,
    path: `${phaseFolder(phase)}/publish-index.json`,
  };
}

export function archiveReference(phase: PhaseType, entry: PublishIndexEntry) {
  return {
    id: `publish-archive-${phase}-${entry.packageId}`,
    path: `${phaseFolder(phase)}/${entry.filename}`,
  };
}

export function validatePublishInput(input: PublishPackageInput): void {
  if (!Number.isSafeInteger(input.packageId) || input.packageId < 1) {
    throw new Error("packageId must be a positive integer.");
  }
  if (!(input.phase in PHASE_PREFIXES)) {
    throw new Error(`Unknown phase: ${String(input.phase)}.`);
  }
  if (input.phase === "ANCHORS") {
    const hasAggregation = input.aggregation !== undefined;
    const hasAnchor = input.anchor !== undefined;
    if (hasAggregation === hasAnchor
      || (hasAggregation && !validAggregationMetadata(input.aggregation))
      || (hasAnchor && !validAnchorMetadata(input.anchor))) {
      throw new Error("ANCHORS packages require exactly one valid aggregation or final Anchor metadata block.");
    }
  } else if (input.aggregation !== undefined || input.anchor !== undefined) {
    throw new Error("Aggregation and Anchor metadata are only valid in the ANCHORS phase.");
  }
  if (
    !Number.isSafeInteger(input.blockRange.first) ||
    input.blockRange.first < 0
  ) {
    throw new Error("blockRange.first must be a non-negative integer.");
  }
  if (
    !Number.isSafeInteger(input.blockRange.size) ||
    input.blockRange.size < 1
  ) {
    throw new Error("blockRange.size must be a positive integer.");
  }
}

export function buildEntry(input: PublishPackageInput): PublishIndexEntry {
  const sha256 = createHash("sha256").update(input.archive).digest("hex");
  const lastLogicalBlock = input.blockRange.first + input.blockRange.size - 1;

  const entry: PublishIndexEntry = {
    packageId: input.packageId,
    filename: `${PHASE_PREFIXES[input.phase]}-pack-${String(input.packageId).padStart(6, "0")}.zip`,
    sha256,
    sizeBytes: input.archive.byteLength,
    firstLogicalBlock: input.blockRange.first,
    lastLogicalBlock,
    blockSize: input.blockSize ?? input.blockRange.size,
    blockCount: input.blockRange.size,
    generatorVersion: input.generatorVersion,
    wheelVersion: input.wheelVersion,
    publishedAt: input.publishedAt ?? new Date().toISOString(),
  };

  if (input.products) {
    entry.products = {
      strategyVersion: input.products.strategyVersion,
      taskContractVersion: input.products.taskContractVersion,
      validatorVersion: input.products.validatorVersion,
      sourcePackageId: input.packageId,
      sourceJobId: input.products.sourceJobId,
      sourceBlockIndex: input.products.sourceBlockIndex,
      sourcePrimeHash: input.products.sourcePrimeHash,
    };
  }
  if (input.aggregation) entry.aggregation = input.aggregation;
  if (input.anchor) entry.anchor = input.anchor;

  return entry;
}

export async function loadIndex(
  storage: ArtifactStorage,
  phase: PhaseType
): Promise<PublishIndex> {
  let content: unknown;
  try {
    content = await storage.load(indexReference(phase));
  } catch (error) {
    if (isStorageNotFoundError(error)) return emptyIndex(phase);
    throw error;
  }

  if (
    !content ||
    typeof content !== "object" ||
    (content as PublishIndex).phase !== phase ||
    !Array.isArray((content as PublishIndex).packages)
  ) {
    throw new PublishIndexError(
      "INDEX_INVALID",
      `The publish index for phase ${phase} has an invalid structure.`
    );
  }
  const packages = (content as PublishIndex).packages;
  let priorPackageId = 0;
  if (packages.some((entry) => {
    if (!isValidPublishIndexEntry(entry, phase) || entry.packageId <= priorPackageId) return true;
    priorPackageId = entry.packageId;
    return false;
  })) {
    throw new PublishIndexError(
      "INDEX_INVALID",
      `The publish index for phase ${phase} contains invalid, duplicate or out-of-order entries.`
    );
  }
  return content as PublishIndex;
}

export async function persistIndex(
  storage: ArtifactStorage,
  phase: PhaseType,
  index: PublishIndex
): Promise<void> {
  await storage.saveAt(indexReference(phase), index, {
    type: `publish-index-${phase.toLowerCase()}`,
    version: "1.0.0",
  });
}

export async function persistArchive(
  storage: ArtifactStorage,
  phase: PhaseType,
  entry: PublishIndexEntry,
  archive: Uint8Array
): Promise<void> {
  await storage.saveAt(archiveReference(phase, entry), archive, {
    type: `publish-archive-${phase.toLowerCase()}`,
    version: "1.0.0",
  });
}

export async function persistWrites(
  storage: ArtifactStorage,
  writes: readonly ArtifactWrite[],
  message: string
): Promise<void> {
  const paths = new Set<string>();
  for (const { reference } of writes) {
    if (paths.has(reference.path)) {
      throw new PublishIndexError(
        "DUPLICATE_ARTIFACT_PATH",
        `A publication batch cannot write the same path more than once: ${reference.path}.`
      );
    }
    paths.add(reference.path);
  }

  if (storage.saveManyAt) {
    await storage.saveManyAt(writes, message);
    return;
  }
  for (const write of writes) {
    await storage.saveAt(write.reference, write.data, write.metadata);
  }
}

/**
 * Repairs missing related artifacts without replacing existing content on an
 * idempotent package retry. Existing divergent content is a hard conflict.
 */
export async function persistMissingWrites(
  storage: ArtifactStorage,
  writes: readonly ArtifactWrite[],
  message: string
): Promise<void> {
  const missing: ArtifactWrite[] = [];
  for (const write of writes) {
    try {
      await storage.getMetadata(write.reference);
    } catch (error) {
      if (isStorageNotFoundError(error)) {
        missing.push(write);
        continue;
      }
      throw error;
    }
    const current = await storage.load(write.reference);
    if (!sameArtifactContent(current, write.data)) {
      throw new PublishIndexError(
        "ADDITIONAL_ARTIFACT_CONFLICT",
        `Related artifact ${write.reference.path} already exists with different content.`
      );
    }
  }
  if (missing.length) await persistWrites(storage, missing, message);
}

function sameArtifactContent(left: unknown, right: unknown): boolean {
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    return left instanceof Uint8Array
      && right instanceof Uint8Array
      && left.byteLength === right.byteLength
      && left.every((value, index) => value === right[index]);
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return Object.is(left, right);
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function loadArchive(
  storage: ArtifactStorage,
  phase: PhaseType,
  entry: PublishIndexEntry
): Promise<Uint8Array | null> {
  try {
    const content = await storage.load(archiveReference(phase, entry));
    if (!isUint8Array(content)) return null;
    return content;
  } catch (error) {
    if (isStorageNotFoundError(error)) return null;
    throw error;
  }
}

export function verifyArchive(
  entry: PublishIndexEntry,
  archive: Uint8Array
): void {
  const sha256 = createHash("sha256").update(archive).digest("hex");
  if (archive.byteLength !== entry.sizeBytes || sha256 !== entry.sha256) {
    throw new PublishIndexError(
      "ARCHIVE_INTEGRITY_ERROR",
      `Published archive ${entry.filename} failed integrity check (size or sha256 mismatch).`
    );
  }
}

/**
 * Comprueba si la referencia física del archive ya existe en el storage,
 * sin cargar su contenido completo cuando el backend lo permite.
 */
export async function archiveExists(
  storage: ArtifactStorage,
  phase: PhaseType,
  entry: PublishIndexEntry
): Promise<boolean> {
  try {
    await storage.getMetadata(archiveReference(phase, entry));
    return true;
  } catch (error) {
    if (isStorageNotFoundError(error)) return false;
    throw error;
  }
}
