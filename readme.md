---
title: prime-storage
description: Storage and GitHub publication primitives for distributed prime-generation workflows.
ms.date: 2026-11-15
ms.topic: reference
---

## prime-storage

Storage and publication layer for the distributed prime generation platform.

`prime-storage` owns everything related to persistence:

- Artifact storage (local filesystem or GitHub-backed)
- Binary artifacts and ZIP archives
- Publication indexes with integrity verification (sha256 + size)
- Metadata management

It does **not** contain:

- Prime generation algorithms
- Factorization logic
- Workers
- Task distribution
- Admin workflows
- Mathematical validation

Those responsibilities belong to other repositories.

---

### Installation

The package is consumed directly from GitHub (not published to npm yet):

```bash
npm install github:guzmanpaniagua/prime-storage#v2.4.0
```

Or in your `package.json`:

```json
"dependencies": {
  "prime-storage": "github:guzmanpaniagua/prime-storage#v2.4.0"
}
```

Node.js 22 or newer is required. CI validates Node.js 22 and 24.

The v2.4.0 type surface imports publication-index and campaign-checkpoint data contracts from `@prime/contracts` 1.1.0. The dependency archive is versioned under `vendor/` and bundled into the package so consumers can resolve the exported declarations without a separate contract dependency.

You can also point to a branch (`#main`) or a commit SHA. The `prepare` script
builds the package automatically on install, so the compiled entry
(`dist/index.js`) is always available in the destination `node_modules`.

> **Note:** the README travels with the repo but is not needed at runtime —
> npm only copies package files into `node_modules`; consumers never need it.

### ANCHORS indexes

The publication-index use case accepts metadata for five-source aggregation ZIPs and the single final Anchor ZIP. `isValidAnchorCheckpointIndex()` validates the ordered, prefix-preserving index of portable partial results. The storage layer validates metadata and persists files/indexes; it does not calculate products, inspect prime mathematics, or impose an ANCHORS-specific size cap.

---

### Architecture

The platform is split into independent domains:

```text
prime-math
    ↓
    Mathematical algorithms

distributed-data-generator
    ↓
    Work distribution and orchestration

prime-storage
    ↓
    Persistence and publication
```

---

### Usage

#### Local artifact storage

```ts
import { LocalArtifactStorage } from "prime-storage";

const storage = new LocalArtifactStorage("./.storage");

const reference = await storage.save(
  { hello: "world" },
  { type: "example", version: "1.0.0" }
);

const data = await storage.load(reference);
const metadata = await storage.getMetadata(reference);
```

#### GitHub artifact storage

```ts
import { GithubArtifactStorage } from "prime-storage";

const storage = new GithubArtifactStorage({
  owner: "guzmanpaniagua",
  repository: "prime-storage",
  branch: "main",
  token: process.env.GITHUB_TOKEN!, // repo contents: read & write
});
```

Both implementations satisfy the same `ArtifactStorage` contract:

| Method | Description |
| --- | --- |
| `save(data, metadata)` | Persists content, returns an `ArtifactReference` (`id`, `path`). |
| `saveAt(reference, data, metadata)` | Persists content at an explicit reference. |
| `saveManyAt(writes, message?)` | Persists multiple explicit references together when the backend supports a single commit. Local storage writes sequentially. |
| `load(reference)` | Reads the stored content (JSON or `Uint8Array`). |
| `getMetadata(reference)` | Reads the artifact metadata (`type`, `version`). |

`GithubArtifactStorage.saveManyAt()` sends every file in one Git commit, so
GitHub readers see the batch as one repository update. `LocalArtifactStorage`
uses sequential file writes and does not guarantee rollback or atomicity if a
write fails. Publication stores use the batch operation when available and
retain a sequential fallback for compatible custom `ArtifactStorage`
implementations.

GitHub's generic `save()` artifacts keep a metadata envelope under
`artifacts/`. Explicit public paths written with `saveAt()` or `saveManyAt()`
use the repository's canonical representation: JSON values are plain JSON and
`Uint8Array` values are direct binary files. Reads accept these canonical
formats and continue to decode legacy enveloped artifacts. Since public files
do not carry storage metadata, `getMetadata()` is available only for enveloped
artifacts and reports `GITHUB_ARTIFACT_METADATA_UNAVAILABLE` for raw public
files.

### ZIP archives

```ts
import { FflateZipService } from "prime-storage";

const zip = new FflateZipService();
const archive = zip.compressJson(data);          // Uint8Array (data.json inside)
const data = zip.decompressJson<MyType>(archive);
```

### Publication index

The publish-index use case registers published packages per phase and keeps a
JSON index (`publish-index/<PHASE>.json`) alongside the archives, verifying
sha256 and size on read.

```ts
import {
  GithubArtifactStorage,
  GithubPublishIndexStore,
  phaseIndexFromStore,
  publishedPackageFromStore,
} from "prime-storage";

const storage = new GithubArtifactStorage({ /* ... */ });
const store = new GithubPublishIndexStore(storage);

// Register a published package (idempotent: re-publishing the same
// content returns "already-published").
const result = await store.registerPublishedPackage({
  phase: "PRIMES",
  packageId: 1,
  archive: zipBytes,
  blockRange: { first: 0, size: 100 },
  generatorVersion: "1.0.0",
  wheelVersion: "1.0.0",
});

// Optional related files (for example a campaign snapshot and latest pointer)
// are committed together with the archive and updated index.
const nextZipBytes = zip.compressJson({ packageId: 2 });
await store.registerPublishedPackage({
  phase: "PRIMES",
  packageId: 2,
  archive: nextZipBytes,
  blockRange: { first: 100, size: 100 },
  generatorVersion: "1.0.0",
  wheelVersion: "1.0.0",
  additionalArtifacts: [
    {
      reference: { id: "campaign-latest", path: "campaigns/demo/state/latest.json" },
      data: { sequence: 2 },
      metadata: { type: "campaign-checkpoint-latest", version: "1.0.0" },
    },
  ],
});

// Query
const packages = await store.getPublishedPackages("PRIMES");
const one = await store.getPublishedPackage("PRIMES", 1);
const bytes = await store.getPublishedArchive("PRIMES", 1);

// Integrity verification (sha256 + sizeBytes against the index entry)
await store.verifyPublishedArchive("PRIMES", 1);

// Adapters for the API layer
const phaseIndex = await phaseIndexFromStore(store, "PRIMES");
const published: { entry: PublishIndexEntry; bytes: Uint8Array } | null =
  await publishedPackageFromStore(store, "PRIMES", 1);
```
`GithubPublishIndexStore` commits the package archive, updated index, and any
`additionalArtifacts` in one GitHub commit. `GithubCampaignCheckpointStore`
commits the archive, immutable snapshot, and `latest` pointer together.
Its optional `getArtifact(reference)` method loads the referenced binary and
verifies its size and SHA-256 before returning it.

A local equivalent (`LocalPublishIndexStore` over `LocalArtifactStorage`) is
available for tests and local development.

---

### Errors

- `GithubStorageError` — GitHub API failures (auth, network, HTTP errors).
- `PublishIndexError` — publish-index failures, with codes such as
  `PACKAGE_NOT_FOUND`, `PACKAGE_ARCHIVE_MISSING`, `ARCHIVE_INTEGRITY_ERROR`,
  `GITHUB_INDEX_INVALID`.

---

### Development

```bash
npm install
npm run build   # tsc -> dist/
npm test        # vitest run
```

### Versioning

Versions are tagged in git (`v1.1.8`, ...). Pin the tag you have validated in
your dependency to get reproducible installs; `#main` tracks the tip of the
branch and may change without a versioned release.
