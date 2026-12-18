# Portable job bundles, retention, backups, and migrations

SQLite metadata and its WAL files are local authority and must never be synchronized through a file-sync service. Cross-device transfer uses a closed, versioned **bundle**. All actions below require operator authority and default to previews where they can delete or write.

## Export a bundle

```sh
tutorialx bundle.export --jobId <job-id> --destination ./transfer
```

`exportJobBundle` (adapters) writes `<bundle-id>.tutorialx-bundle/`:

| Path | Contents |
| --- | --- |
| `bundle.json` | `BundleManifest`: SHA-256 and size for every file, plan-history digests, approval origins, source-reference tokens, skipped payloads, policy exclusions, and a manifest `checksum` |
| `records/*.json` | job, all job-record revisions, **every plan revision**, approvals, artifact manifests, sources, evidence, workflow snapshots per revision, operations, and archived attempts |
| `files/artifacts/<artifact-id>` | accepted local artifact bytes, verified against the accepted digest while copying |
| `files/sources/<source-id>/...` | copied-source trees under `input/sources/<id>/files/` |

Never exported, by construction and by test: credentials (export **fails** if any record has a credential-like key or value, rather than editing history), browser sessions and `.tutorialx/` state, SQLite/WAL files, execution events, leases, fencing tokens, and the dispatch outbox. Artifact paths such as `sessions/`, `.env*`, `*.sqlite`, `credentials*`, or `*.pem` are skipped (`excluded-path`) even if a record points at them. Remote object references transfer as metadata only. Attempts are archived with leases removed; a running attempt is recorded as waiting with an uncertain outcome.

Source paths are rewritten before they enter the bundle: a file inside the workspace's n-th `sourceRoots` entry becomes `tutorialx-source-root:<n>/<relative>`; anything else becomes `tutorialx-external:<name>`. No device-specific absolute path is stored.

## Import a bundle

```sh
tutorialx bundle.import --bundlePath ./transfer/<bundle>.tutorialx-bundle            # preview (dryRun defaults to true)
tutorialx bundle.import --bundlePath ... --dryRun false \
  --sourceRootMap '{"0":"/home/me/docs"}' --trustedApprovalOrigins '["local-cli"]'
```

Verification happens before any write: manifest checksum, every file hash, no undeclared files, no symlinks, contained paths. Corrupt content is `BUNDLE_FILE_CORRUPT`, a missing file is `BUNDLE_FILE_MISSING`, extra files are `BUNDLE_UNEXPECTED_FILE`. A job ID that already exists is refused (`REVISION_CONFLICT`); imports never merge.

On import:

- **Ownership moves.** The job keeps its ID but its brief and artifact records are re-bound to the destination workspace. The job's revision history is replayed through the normal revision-advancing repository commits and one final import revision is added.
- **Plan history is preserved** exactly (immutable plans are compared by digest), including revisions that were never approved.
- **Leases and execution state are cleared.** No attempts, leases, or outbox entries are imported (attempts are archived under `work/imports/<bundle-id>/`). A `running`/`queued` job becomes `paused` and must be resumed through the usual gates. Operations that were `reserved` or `in-flight` become `uncertain`; reconcile provider-side effects and charges before any retry. The delivery pointer is device-local and is not carried over.
- **Approvals are evidence, not authority.** By default no imported approval is kept, so the plan needs a fresh approval here. An approval is kept only if its origin is listed in `trustedApprovalOrigins` *and* its plan/settings/evidence/provider digests still match the imported plan bytes. A forged or altered approval is dropped even from a trusted origin. Kept approvals are recorded with an operator-approval event attributed to the importing operator, which is what the local approval gate checks.
- **Source paths are remapped.** `sourceRootMap` overrides the destination's own `sourceRoots`. A token that cannot be resolved to an existing path leaves the source `missing` (unless a copied snapshot travelled), with an actionable reason.
- **Missing payloads** that were skipped at export (`remote-reference`, `excluded-path`, `not-present`, `too-large`) are listed in the report; the artifact metadata is retained and the stage can be re-run explicitly.

A failure after files are placed removes only the new job directory; a metadata failure part-way reports `BUNDLE_IMPORT_INCOMPLETE` with the job ID so it can be inspected rather than silently retried.

## Cleanup and retention

`workspace.clean` previews by default and lists exactly what would be deleted. Candidates come only from disposable locations and only when older than `maxAgeDays` and when their job is not active/paused:

| Category | Candidates |
| --- | --- |
| `cache` | `.tutorialx/cache/*` |
| `abandoned-staging` | `work/artifacts/staging/*` and `output/.hyperframes-*`/`.remotion-*` of finished jobs |
| `partial-output` | `output/.*.partial*` and `.tutorialx-*.tmp` |
| `orphan-artifact-object` | `work/artifacts/objects/**` not referenced by an accepted artifact |
| `old-backup` | `.tutorialx/backups/*` except the newest |

`input/`, `plan/`, `job.json`, accepted artifact payloads, accepted deliveries (`output/` finals and current-delivery pointers), and every file of an active job are never candidates. To apply, pass the preview's `planDigest` as `confirmPlanDigest`; the engine recomputes the plan and refuses if anything but time changed.

## Backups and migrations

`workspace.backup` snapshots metadata with SQLite `VACUUM INTO` (consistent while the store is live) and copies `workspace.json`, with a checksummed manifest. It reads, never mutates, the workspace; job content is backed up by your filesystem tooling or by bundles. `restoreWorkspaceBackup` verifies the manifest, moves an existing database aside as `metadata.sqlite.replaced-<time>` (never deletes it), then restores.

`workspace.migrate` previews pending steps (a metadata schema upgrade, and an explicit content-root relocation) and applies them only when `backupDestination` is supplied: it creates a verified backup first. A metadata schema newer than the engine is refused. Content-root relocation is copy, per-file checksum verification, then an atomic configuration switch with a revision bump; **the old tree is retained** for rollback. Rollback never replays uncertain external operations. Cloud schema changes remain additive per the design.
