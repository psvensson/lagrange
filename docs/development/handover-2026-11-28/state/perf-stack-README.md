# Latency stack `perf/latency-stack-20261128`

Base branch for the Scenario A latency line (lead ruling 214): main + the transaction telemetry
export (T-B) + the ACTIVE participant row removal (T-D), reconciled. A working line, not a
landing: each candidate still lands on main through its own quest (`solve land`), T-B first
(T-D's landing condition L3). Nothing here is pushed by the builder; the lead pushes.

- Worktree: `/mnt/data/peter/projects/.worktrees/perf-latency-stack-20261128`
- Branch: `perf/latency-stack-20261128`, from main `ab347e9625a64ed24b7700b8f958bd54d8e3db06`
- Reconciliation (the design point, L3): [`reconciliation.md`](reconciliation.md)

## Commits

| # | sha | title | content | commit path |
| --- | --- | --- | --- | --- |
| 1 | `fab0dce8ab93aa94a8743d3d96840c2f13532d89` | stack(telemetry): carry transaction-path-telemetry-export candidate bbac92457 onto main | T-B seal `86d4d392b` + candidate snapshot `bbac92457` (no conflicts); regenerated test/shards, src INDEX files, owner-debt inventory | real hook ran and failed only on main's findings (decision boundaries `src/node/participant-release-client.js`; navigability 2 in `src/query/query-executor-partition-delivery.js`), then `LAGRANGE_SKIP_PRECOMMIT=1`; log `step1/commit-hook.txt` |
| 2 | `f7c52b35c8c4a970aa29035c9a1df070bf130ef7` | stack(transactions): carry transaction-redundant-progress-writes candidate aa9736788 onto the telemetry export | T-D seals `d974dfb9a`..`e30b927da` (quest, epic) + candidate snapshot `aa9736788`; four conflicts resolved (reconciliation.md section 4) | real hook run 1 also failed file size on `tx-metadata-pgwire-and-result-representation.test.js` (1501 lines, mine: fixed to 1497); run 2 failed only on main's findings (eslint 13 errors in 3 files T-D touches, literal guideline 2 in `schema-provisioning-job-repository.js`, decision boundaries), then `LAGRANGE_SKIP_PRECOMMIT=1`; logs `step2/commit-hook*.txt`. At this commit the production-defaults probe and tx-metadata §1 & §2 are red by design (fixture still main's) |
| 3 | `8eed35a5d58988be88db0706e8bd4ebe01d93a20` | stack(telemetry): reconcile the transaction telemetry with the removed ACTIVE participant row | fixture re-measured on the tree after T-D; sampled handle's participant-row purpose default `participantAdmission` -> `preparing`; regenerated metadata | real hook failed only on main's decision-boundary finding (`src/node/participant-release-client.js`), then `LAGRANGE_SKIP_PRECOMMIT=1`; the hook's regeneration left the staged set equal to the lab snapshot; log `step3-commit-hook.txt` |

Snapshot of the step-3 tree used for the lab run (content = commit 3's tree):
`d1d2bf887388b25744b24883a8ecc7d289afc82d` (parent `f7c52b35c`, ref `refs/snapshots/perf/latency-stack-20261128/20261128T145114Z`). Its tree is
identical to commit 3's tree (`git rev-parse` of both `^{tree}`), so the lab result is a
result for commit 3.

## Proof on the stack (step 4; outputs in `step4/`)

| Check | Result |
| --- | --- |
| T-B quest guard `transaction-path-telemetry-export-guard.js --metric` | 0 |
| T-D quest guard `transaction-redundant-progress-writes-guard.js --metric` | 0 |
| T-D epic guard `scenario-a-measured-latency-and-efficiency-guard.js` | 0: new_order 14 rounds, payment 13, proposals 31 / 26 |
| `test/diagnostics/transaction-telemetry-export.test.js` | 9/9 |
| `test/bootstrap/transaction-telemetry-production-defaults.test.js` | 5/5 (against the re-measured fixture) |
| `test/admin/transaction-diagnostics-payload-bounds.test.js` | 6/6 |
| `test/query/transaction-redundant-progress-writes.test.js` | 16/16 |
| `test/query/transaction-redundant-progress-writes-recovery.test.js` | 18/18 |
| `test/scripts/transaction-redundant-progress-writes-guard.test.js`, `test/scripts/scenario-a-measured-latency-and-efficiency-guard.test.js` | 3/3, 4/4 |
| `test/query/tx-metadata-pgwire-and-result-representation.test.js` | 8/8 |
| `test/query/distributed-transaction-coordinator.test.js` | 109/109 |
| fast-path guard `scenario-a-transaction-coordination-fast-path-guard.js` | 2, the same two as on main: priority-1 "must persist sql_write_operations once with outcome", priority-5 "Missing canonical index idx_orders_customer_latest" |
| eslint on all 45 changed JS files | 13 errors in 3 files, the same 13 as on main's versions of those files; none elsewhere |
| `node scripts/check-unused-exports.js` | 1319/1297, 23 new: the same 23 identities as main's static gate (`lab/main-static-ab347e962/test-static-full.log`), 0 new versus main (`step4/unused-exports.txt`) |
| lab, 46 files (`lab-files.txt`) | tv-dator, 46 files, 39 green / 7 red, `foreignLedgerEntries` 0 (`lab/`, placement log `lab/d1d2bf887388-*.log`). Per subtest against main's corpus (`node cmp-subtests.mjs lab` -> `lab-vs-main.json`): 32 green on both; 7 new files green (no main record); 6 red files fail the same subtests with the same messages as on main; `distributed-transaction-coordinator.property.test.js` fails the same two subtests as on main for the same cause (`TableCreationService systemCache must implement find()`), the tool counts it as different only because the fast-check seed and counterexample text in the subtest name differ. Nothing green on main turned red; no red file is fixed by either candidate. |

## Rebuild from newer candidate snapshots

Set the two new snapshot shas (40 hex; never hand-expand a short sha) and a date suffix:

```bash
TB=$(git -C /mnt/data/peter/projects/.worktrees/perf-latency-stack-20261128 rev-parse <new T-B snapshot>)
TD=$(git -C /mnt/data/peter/projects/.worktrees/perf-latency-stack-20261128 rev-parse <new T-D snapshot>)
BASE=ab347e9625a64ed24b7700b8f958bd54d8e3db06
C=/mnt/data/peter/projects/lagrange-oltp-perf-20261128
P=$C/lab/perf-stack
OLD=/mnt/data/peter/projects/.worktrees/perf-latency-stack-20261128
NEW=/mnt/data/peter/projects/.worktrees/perf-latency-stack-<date>
SCR=<your scratch dir>
git -C $OLD worktree add -b perf/latency-stack-<date> $NEW $BASE
ln -s /mnt/data/peter/projects/lagrange/node_modules $NEW/node_modules
cd $NEW
X=(-- . ':(exclude)test/shards' ':(exclude)solve/changes' ':(glob,exclude)src/**/INDEX.md')

# Step 1: T-B
git diff $BASE $TB "${X[@]}" > $SCR/tb.patch && git apply --3way $SCR/tb.patch
$C/tools/heavy.sh npm run -s test:metadata:refresh
$C/tools/heavy.sh node scripts/generate-source-owner-index.js --write
$C/tools/light.sh node scripts/checks/transaction-path-telemetry-export-guard.js --metric   # 0
git add -A && $C/tools/heavy.sh git commit -F <message>
#   only if the hook fails solely on findings identical on main in the same files:
#   $C/tools/heavy.sh env LAGRANGE_SKIP_PRECOMMIT=1 git commit -F <message listing them>

# Step 2: T-D
git diff $BASE $TD "${X[@]}" > $SCR/td.patch && git apply --3way $SCR/td.patch
git ls-files -u | awk '{print $4}' | sort -u            # the conflicted files
# For each conflicted file f: if neither candidate changed it since this stack was built, the
# recorded resolution applies unchanged:
#   git diff bbac92457e6c790b093d30f2a874b6b3f6ae919e $TB -- f   (empty)
#   git diff aa97367886bbe65c4206c5d89e40d86f698c0340 $TD -- f   (empty)
#   git show f7c52b35c8c4a970aa29035c9a1df070bf130ef7:f > f && git add f
# otherwise resolve it by hand by the rule of reconciliation.md section 4 (both intentions;
# a rewritten assertion asserts at least what each side's version asserted).
git add -A && $C/tools/heavy.sh git commit -F <message>

# Step 3: reconciliation
#  (a) the telemetry default (and anything else of commit 3 outside the fixture):
git diff f7c52b35c8c4a970aa29035c9a1df070bf130ef7 8eed35a5d58988be88db0706e8bd4ebe01d93a20 -- src | git apply --3way
#  (b) the fixture, re-measured on the tree after T-D (two runs must be identical):
E=$SCR/base-after-td; rm -rf $E; mkdir -p $E
git archive $TD src test scripts package.json vendor | tar -x -C $E
ln -s /mnt/data/peter/projects/lagrange/node_modules $E/node_modules
git show $TB:test/bootstrap/transaction-telemetry-production-scenarios.js \
  > $E/test/bootstrap/transaction-telemetry-production-scenarios.js
for r in 1 2; do $C/tools/light.sh node $P/fixture/measure-production-baseline.mjs $E > $SCR/m$r.json; done
cmp $SCR/m1.json $SCR/m2.json
sed "s/aa97367886bbe65c4206c5d89e40d86f698c0340/$TD/" $P/fixture/header-stack.txt > $SCR/header.txt
node $P/fixture/emit-production-baseline.mjs $SCR/m1.json $SCR/header.txt $TD \
  > test/bootstrap/transaction-telemetry-production-baseline.js
#  Method check when T-B's fixture or scenarios changed: the same measurement on an export of
#  $BASE (with $TB's scenarios module) must reproduce $TB's own fixture:
#  node $P/fixture/compare-baseline.mjs <measurement of $BASE> <$TB's fixture file>  -> differences: 0
#  If the new T-B header text differs from fixture/header-tb.txt, carry its wording into header.txt.
$C/tools/heavy.sh bash -c 'npm run -s test:metadata:refresh && node scripts/generate-source-owner-index.js --write'
# then the step-4 proofs (README table above), a snapshot and the lab run:
SHA=$($C/tools/snapshot.sh $NEW "latency stack step 3")
node $C/tools/focused.mjs $SHA split $BASE $P/lab-<date> $(cat $P/lab-files.txt)
node $P/cmp-subtests.mjs $P/lab-<date>
git add -A && $C/tools/heavy.sh git commit -F <message>
```

Re-derive `lab-files.txt` if either candidate changes its `src` file set: the candidates' own
changed test files, plus every `*.test.js` that imports a changed `src` module directly
(`lab-files-importers.tsv` shows the current pairs), plus
`test/query/distributed-transaction-coordinator.test.js`.

## Building a product image from the stack (do NOT build on the reserved measurement host)

Recipe: `lab/td-experiment/images.md`. For this stack, at the step-3 commit `8eed35a5d58988be88db0706e8bd4ebe01d93a20` (or
any later commit of the branch):

```bash
REV=<sha40 of the stack commit>
git -C /mnt/data/peter/projects/.worktrees/perf-latency-stack-20261128 archive $REV \
  Dockerfile .dockerignore package.json package-lock.json src wit vendor/raft-rs-wasm > stack-$REV.tar
# on the build host, under ~/.lab/machine.lock, niced:
docker build --target runtime --build-arg VERSION=0.4.2 --build-arg VCS_REF=$REV \
  --build-arg BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) -t lagrange:exp-${REV:0:12} - < stack-$REV.tar
```

The Dockerfile's default final stage is `runtime`; record the image id, the content identity
(sha256 of the layers JSON), the revision and the build time in `images.md`, and distribute an
image pair with `tools/distribute-image-pair.sh` as for the T-D comparison.
