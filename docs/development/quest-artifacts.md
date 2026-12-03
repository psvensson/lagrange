---
audience: development
last_reviewed: 2026-11-26
---

> **Canonical source.** Quest artifact ownership and tracked data. Reached
> from the [`owner router`](../steering/router.md).

# Quest Artifacts

## Authored Records And Evidence

The current record layout is owned by `scripts/solve/schema.js` and
`scripts/solve/store.js`:

| Path | Authority |
| --- | --- |
| `solve/quests/<id>/quest.json` | The quest statement, owning epic (or `class: fix`), constraints, one `doneWhen`, and sealing head. |
| `solve/quests/<id>/log.ndjson` | Append-only findings, attempts, verifications and terminal entries. |
| `solve/quests/<id>/evidence/` | Small retained proof artifacts where the probe requires them. |
| `solve/epics/<id>.md` | Epic scope and acceptance, linked quests, and the integration owner's current summary. |

Track the record, log and required proof artifacts with the work. Preserve
sealed acceptance and historical entries; corrections are appended, and a dead
premise is explicitly superseded. `scripts/solve/probes.js` owns which artifact
paths a sealed probe requires. Historical `solve/changes/` artifacts remain
valid references for the attempts that recorded them.

Large or binary evidence belongs in the existing evidence store. Use
`node scripts/solve.js evidence add <path> --id <id>`; the command records the
reference only after upload, re-download and hash verification. Follow the
[`runbook`](solver-runbook.md#partial-clones-solve-v2-phase-1) for storage limits
and explicit replacement authority; the size thresholds and the relocation of
already committed evidence are in
[Bulk Evidence Goes To The Store](#bulk-evidence-goes-to-the-store). Do not
rewrite earlier evidence or imply that an old run measured a new candidate.

## One Current Summary

Follow [Documentation Lifecycle](documentation-lifecycle.md#current-summaries-and-steering-revisions)
for the epic's mutable `#current-work` index and handoff. A standalone `class: fix`
uses its existing Quest record and log. `probe` and `board` project those records
on demand; optional reports and caches cannot override them. Retired v1 state,
report paths and executor files do not define the current workflow.

## Bulk Evidence Goes To The Store

The tree keeps the evidence a reader needs to follow a quest: its receipts,
oracles and other proof its sealed `doneWhen` requires, and its short
reviewed documents (contracts, plans, designs, dossiers, reviews, handovers,
manifests). Raw measurement output does not stay in git. Lab and controller
logs, TAP streams, large JSON dumps, copied source trees and any archive
belong in the `solve-evidence` store, referenced from the quest log by the
evidence finding the store owner appends (sha256, size, asset name, URL).

Route evidence through the store when any of these holds:

- the file is an archive (`.tar.gz`, `.tgz`, `.tar`, `.gz`, `.zip`, `.7z`,
  `.xz`, `.bz2`), whatever its size; the pre-commit binary guard refuses it;
- a single evidence file is over 256 KiB;
- a quest's `evidence/` directory would grow past 1 MiB.

A single file is uploaded with
`node scripts/solve.js evidence add <path> --id <quest>`. Evidence that is
already committed, or a directory of raw output, is relocated as one bundle
with `node scripts/solve.js evidence relocate --id <quest> --paths-file <list>
--source-commit <sha>`: the listed paths are bundled with a `MANIFEST.json`
(path, bytes, sha256, adding commit), uploaded through the same add path,
downloaded again and verified member by member against the manifest and the
blob at the source commit, recorded in an inventory and a verification
record, and only then removed with `git rm`. It refuses quest records, quest
logs, required proof artifacts and paths outside `solve/`, and removes
nothing when any member fails. The inventory is where an old path is looked
up: its shard names the bundle, the bundle's sha256 and its release URL.
Historical documents that cite a relocated path stay as they are.

Relocation records live in `solve/changes/evidence-relocation/<quest>/`,
named by the record quest (`--record-to`, default the `--id` quest):
`relocation-inventory.json` (the index), `relocation-inventory/<bundle>.json`
(one shard per bundle) and `relocation-verification.json`. They never go in
a quest's `evidence/`. A closed quest keeps only `quest.json`, `log.ndjson`
and the artifacts its sealed `doneWhen` requires, so records written there
would go off-shape as soon as the record quest closes; and the records are
cross-cutting, mapping paths of many quests, so they belong with the other
cross-cutting records under `solve/changes/`. That directory still counts
toward the active-state budget, and the 1 MiB and binary rules still apply
there. The location is one constant of the evidence owner
(`RELOCATION.RECORDS_DIR` in `scripts/solve/evidence-store.js`), which the
relocation acceptance checker also reads.

## Artifact Boundaries

Use `docs/` for guidance and engineering plans, `solve/quests/` for bounded
work records, and `solve/epics/` for milestone coordination. Implementations,
tests and contracts remain in their owning directories. Keep each attempt's
changed interaction reviewable; put unrelated work in its own unit rather
than adding it to the same patch or replicating its status in another ledger.

## Nightly lab source admissions

The trusted observer retains raw results privately for the frozen date and SHA.
The evidence service publishes validated phase outcomes, durations, static and
model check IDs, and corpus costs and failures keyed by hashed file paths. It
stores this projection in the existing `solve-evidence` release, downloads the asset and checks
its digest before authorizing a link in the exact-SHA `nightly/lab` status.
Delivery retries verify existing bytes and preserve conflicting records. The
canonical proof authority records a new `corpus-full-v1` receipt from the
protected full execution report independently of status delivery.

Each new dated public observation consumes one asset. On December 3, 2026,
`solve-evidence` held 554 assets shared by all producers. GitHub allows 1,000
assets per release. Track available slots at the existing store and arrange a
reviewed rollover that preserves historical asset links before it fills.
[GitHub release quotas](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas)

Install and commission all roles using the [controller and worker procedure](home-lab.md#local-nightly-candidate-admission).
