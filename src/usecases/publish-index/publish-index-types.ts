import type { ArtifactWrite } from "../../contracts/artifact-storage.js";
import type {
  AggregationPackageMetadata,
  AnchorPackageMetadata,
  PhaseType,
  PublishIndex,
  PublishIndexEntry,
} from "@prime/contracts/publication";

export type {
  AggregationPackageMetadata,
  AnchorCheckpointIndex,
  AnchorFactorReference,
  AnchorPackageMetadata,
  AnchorPartialCheckpointReference,
  LoosePrimeArtifactReference,
  PhaseType,
  ProductArtifactReference,
  PublishIndex,
  PublishIndexEntry,
} from "@prime/contracts/publication";

export interface PublishPackageInput {
  phase: PhaseType;
  packageId: number;
  archive: Uint8Array;
  blockRange: { first: number; size: number };
  /** Optional explicit block size; independent of blockCount. */
  blockSize?: number;
  generatorVersion: string;
  wheelVersion: string;
  /** Optional publication timestamp supplied by callers that snapshot the resulting index. */
  publishedAt?: string;
  products?: {
    strategyVersion: string;
    taskContractVersion: string;
    validatorVersion: string;
    sourceJobId: string;
    /** Legacy fields kept so no information from the previous model is lost. */
    sourceBlockIndex?: number;
    sourcePrimeHash?: string;
  };
  aggregation?: AggregationPackageMetadata;
  anchor?: AnchorPackageMetadata;
  /** Extra artifacts to include in the same publication operation (e.g. checkpoint state). */
  additionalArtifacts?: ArtifactWrite[];
}

export interface PublishPackageResult {
  status: "registered" | "already-published";
  entry: PublishIndexEntry;
  index: PublishIndex;
}
