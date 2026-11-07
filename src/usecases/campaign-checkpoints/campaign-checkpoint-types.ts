/**
 * Modelos públicos para Campaign Checkpoints.
 * Copia exacta del modelo de datos de docs/checkPointTypes.ts (monolito),
 * representando los artefactos persistidos:
 *
 *   campaigns/<campaignId>/
 *     state/latest.json                          ← CampaignCheckpointPointer
 *     state/snapshots/checkpoint-<sequence>.json ← CampaignCheckpointSnapshot
 *
 * Issue 40a: solo el modelo de datos, sin validaciones, stores ni lógica GitHub.
 */
import type { PublishIndexEntry } from "@prime/contracts/publication";

export type {
  CampaignArtifactKind,
  CampaignArtifactReference,
  CampaignCheckpointPointer,
  CampaignCheckpointSnapshot,
} from "@prime/contracts/checkpoints";

/** Input file shape used when validating checkpoint artifacts bundled with a package publication. */
export interface PackageCheckpointFile {
  path: string;
  content: string | Uint8Array;
}

/** Package fields required to validate the corresponding immutable checkpoint snapshot. */
export type PackageCheckpointEntry = Pick<
  PublishIndexEntry,
  "packageId" | "filename" | "sha256" | "sizeBytes" | "lastLogicalBlock"
>;
