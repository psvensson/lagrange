/**
 * Runs jscpd against repo-owned runtime, script, and test code and enforces
 * a duplication ratchet from the current baseline per target.
 *
 * Targets are ratcheted independently so the tight src/scripts baseline is
 * not diluted by the larger test corpus.
 *
 * Default mode: fails if any target's clone groups or duplicated lines
 * exceed that target's baseline.
 * --strict mode: fails if any duplicate clone group is present in the
 * src/scripts target (test duplication stays ratchet-governed only).
 */

import path from 'node:path';
import {METRIC_CACHE_REASON, METRIC_REPORTS} from './metric-report-constants.js';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, finishMetricMeasurement,
  readReusableMetricReportWithDiagnostics, requireCurrentMetricReport,
} from './metric-report-provenance.js';

import fs from 'node:fs';
import {createRequire} from 'node:module';

import {
  printRatchetTighteningHint,
} from './metric-check-helpers.js';

const LOCAL_STR_JSCPD = 'jscpd';
const LOCAL_NUM_ZERO = 0;
const LOCAL_STR_13JIR = 'Duplication violations:\n';
const LOCAL_NUM_ONE = 1;
const LOCAL_STR_1ARTH = 'No duplication detected.';
const LOCAL_STR_DUPLICATED_LINE_S = 'duplicated line(s).';
const LOCAL_STR_1Q3KT = 'scripts/check-duplication.js';

const MINIMUM_LINE_COUNT = 20;
const MINIMUM_TOKEN_COUNT = 100;
const STRICT_FLAG = '--strict';
const TOP_OFFENDER_COUNT = 10;

const RATCHET_TARGETS = [
  {
    // Re-anchored 2026-07-02: the 16/529 baseline had silently gone stale
    // (81/2853 measured at c9d41aae before that day's lint sweep reduced it
    // to 75/2283). Ratcheted DOWN 2026-07-05 after extracting the shared
    // count-based baseline machinery + getEnclosingFunctionName into
    // guideline-check-shared.js. Ratchet DOWN only from here.
    name: METRIC_REPORTS.duplicationSource.targetName,
    metricId: 'duplicationSource',
    // 2026-07-25: tightened 73/2239 -> 66/2095 (measured; one-way-baseline rule).
    // 2026-07-28: tightened 66/2095 -> 66/2088 (complexity-checker violation
    // mapping hoisted into metric-check-helpers; measured in a clean worktree).
    // 2026-08-05: tightened 66/2088 -> 65/2063 (quest evidence-harness receipt
    // loop extracted into quest-evidence-harness-runtime.js; measured).
    // 2026-08-07: tightened 65/2063 -> 63/2003 (measured after the V2a/V4
    // proof-cone landings; one-way-baseline rule).
    // 2026-08-14: tightened 62/1970 -> 61/1941 after stored-readiness snapshot
    // construction was consolidated behind its owner method.
    // 2026-08-23: tightened 61/1941 -> 59/1889 after the AdminControlSnapshot
    // literal table moved to its single owner in admin-constants.js.
    // 2026-08-29: tightened 59/1889 -> 58/1867 after the startup-authority
    // snapshot planning-read clone collapsed into one owner method and
    // recovery-protocol-snapshot reused the active-node-projection normalizers.
    // 2026-08-29: tightened 58/1867 -> 58/1865 while landing the formation-release
    // handoff candidate (incarnation-fence normalization shared one owner).
    // 2026-09-06: tightened 58/1865 -> 57/1845 after the solve-v2 phase-2
    // cutover deleted the v1 solver (checker hint).
    // 2026-09-21: tightened 57/1845 -> 56/1815 after the raft-rs operation
    // port removed the duplicated node/control implementation surface.
    // 2026-09-26: tightened 56/1815 -> 55/1777 on the O1 committed-read
    // branch (the partition row branch of the creation stamp deleted, the
    // bootstrap metadata carriers looped; checker hint).
    // 2026-09-28: tightened 55/1777 -> 55/1760 after extracting the shared
    // distributed UPDATE/DELETE mutation-result owner (checker hint).
    // 2026-09-29: tightened 55/1760 -> 54/1731 after the seed and joiner
    // runtime-service handler setup converged on one guarded initializer.
    // 2026-10-01: tightened 54/1731 -> 52/1652 after the WASM replica moved
    // onto its operation port and the legacy replica base was deleted.
    // 2026-10-01: tightened 52/1652 -> 51/1624 after the spike, provider
    // selection and migration tooling were deleted (checker hint).
    // 2026-10-03: tightened 51/1624 -> 49/1559 on the checker's hint after
    // the origin/main ec63fbb00 merge and the native-append inference
    // deletion.
    // origin/main 2026-10-03 tightened 54/1731 -> 52/1666 (failed-gate-
    // keeps-evidence, checker hint); the lower value here supersedes it.
    // 2026-10-04: tightened 49/1559 -> 48/1512 on the checker's hint
    // (spent-waits wiring replaced duplicated expiry log blocks).
    // 2026-10-05: tightened 48/1512 -> 48/1510 on the checker's hint (the
    // write paths open their transaction in one two-line call).
    // Replay's routed-write helper tightened the combined result further.
    // 2026-10-13: tightened 47/1473 -> 47/1462 on the checker's measured
    // hint during the TX1 deletion audit. The exact e6 predecessor also
    // measures 47/1462, so this quest claims no clone reduction.
    // 2026-10-24: tightened 47/1462 -> 46/1439 on the checker's hint; the
    // base 8c51246e2 already measured 46/1439 (no reduction claimed here).
    // Alpha API removal: tightened 46/1439 -> 44/1383 (WebSocketTransport
    // family, RouterMessageHandler and ReplicaLifecycleManager deleted).
    // Callback axis retirement: tightened 44/1383 -> 43/1358 on the checker's
    // hint after deleting the legacy partition_callback axis.
    // Publisher and corpus-ratchet speedups: tightened 43/1358 -> 42/1331
    // on the checker's hint.
    // 2026-11-02 (quest serve-eligibility-committed-epoch-read attempt 1b): tightened 42/1331 -> 41/1302 on the
    // checker's hint.
    // 2026-11-03 (composed-05-comparison-readiness): tightened 41/1302 -> 39/1236 on the
    // checker's hint.
    // 2026-11-06: tightened 39/1236 -> 38/1207 on the checker's hint after
    // control snapshots delegated their duplicate diagnostic helpers.
    // The remaining pressure/timeout clone tightens the measured bound again.
    // State-read named defaults (42/1330 on its branch) merged at the lower 37/1187;
    // 37/1187 -> 35/1109 on the checker's hint after the admin control snapshot
    // imported the one latest-membership-publication-row resolver.
    // 2026-11-25: tightened 35/1109 -> 32/1028 on the checker's hint.
    // 2026-12-14: tightened 32/1025 -> 31/1003 after deduplicating
    // test-dispatch-gate worker admission loop and bootstrap CDC subscription.
    baselineCloneGroupCount: 31,
    baselineDuplicatedLineCount: 1003,
    strictEligible: true,
  },
  {
    // Ratcheted DOWN 2026-07-03 after deduplicating the SQL-fallback
    // services-rows clones in the convergence snapshot test cases
    // (was 842/32222, anchored 2026-07-02 post primitive-alias codemod).
    // Re-anchored 2026-07-05: 842/32226 was already the measured state at
    // 2009194a (a pre-2026-07-05 commit landed one group without running
    // this gate locally — the drift the test:static wiring now prevents).
    // Re-anchored at the executable no-skip test corpus after the
    // proof-integrity cutover. Ratchet DOWN only from here.
    name: METRIC_REPORTS.duplicationTest.targetName,
    metricId: 'duplicationTest',
    // 2026-07-19: tightened 845/32308 -> 842/32209 (measured; one-way-baseline rule).
    // 2026-07-25: re-measured 842/32140 after extracting the shared
    // binding-compilation test harness; line baseline tightened, group
    // baseline already exact.
    // 2026-07-30: tightened 842/32140 -> 841/32119 after removing the
    // unconsumed measured-P0 planning export surface.
    // 2026-08-03: tightened 841/32119 -> 839/32044 (measured after the
    // call-cell gate-restoration batch; one-way-baseline rule).
    // 2026-08-03: tightened 839/32044 -> 838/31997 (measured after the
    // bounded-parallel-shard-dispatch landing; one-way-baseline rule).
    // 2026-08-03: tightened 838/31997 -> 836/31886 (measured after
    // extracting the shared two-node call-cell deployment fixture for
    // the HTTP-to-call composition proof; one-way-baseline rule).
    // 2026-08-04: tightened 836/31886 -> 834/31824 (measured after the
    // split/merge mirror-hardening batch; one-way-baseline rule).
    // 2026-08-08: tightened 834/31824 -> 833/31738 (measured after
    // extracting the quorum-conditioned remove-safety tail fixture
    // builders; one-way-baseline rule).
    // 2026-08-10: tightened 833/31738 -> 832/31718 (measured after
    // extracting the shared stall-repro stack builder in the
    // over-target-cap-spread-cure-wipe test additions; one-way-baseline
    // rule).
    // 2026-08-10: tightened 832/31718 -> 828/31601 (measured after
    // extracting the shared user-table topology helpers from the
    // public-path baseline scenario for user-table-leader-placement-
    // spread; one-way-baseline rule).
    // 2026-08-11: tightened 828/31601 -> 827/31572 after the available-read
    // fixture guard extracted the shared over-target cache setup.
    // 2026-08-11: tightened 827/31572 -> 826/31551 after the join mutation-
    // outcome matrix consolidated duplicated cases.
    // 2026-08-20: tightened 826/31551 -> 824/31498 after measuring the
    // terminal-create lifecycle fence regression additions.
    // 2026-08-21: tightened 824/31498 -> 821/31393 after deleting duplicate
    // runtime compatibility and alternate entity-identity test paths.
    // 2026-08-21: tightened 821/31393 -> 820/31367 after deleting the
    // bootstrap formation barrier's legacy placement-source matrix.
    // 2026-08-21: tightened 820/31367 -> 818/31275 after deleting the
    // test-only QueryRouter implementation and its duplicate routing suites.
    // 2026-08-21: tightened 818/31275 -> 818/31252 after replacing ambient
    // MovieLens module mocks with the comparison runner's owned test seam.
    // 2026-08-21: tightened 817/31236 -> 816/31209 after the model-contract
    // tests moved fresh-report execution behind one shared test helper.
    // 2026-08-23: tightened 816/31209 -> 810/31075 after the
    // no-use-before-define hoisting sweep broke up duplicated tail blocks.
    // 2026-08-29: tightened 810/31075 -> 809/31052 after the incarnation-fence
    // witnesses replaced a duplicated fixture block with one shared helper.
    // 2026-09-04: tightened 809/31052 -> 800/30745 after consolidating the
    // rebalancer liveness-projection test owner.
    // 2026-09-05: tightened 800/30745 -> 800/30731 after Quest 2's integration
    // double clone moved into one shared rebalancer-integration-doubles helper.
    // 2026-09-06: tightened 800/30731 -> 795/30575 after the solve-v2 phase-2
    // cutover deleted test/solve (checker hint).
    // 2026-09-09: tightened duplicated lines 30575 -> 30561 after the
    // formation-convergence owner/test decomposition (checker hint).
    // 2026-09-10: tightened 795/30561 -> 793/30519 after the publication-owner
    // harnesses converged on one prototype-complete fixture (checker hint).
    // 2026-09-23: tightened 793/30519 -> 791/30451 after the rs-raft cutover
    // witnesses moved their escape counter and seed query surface into one
    // shared fixture each (checker hint).
    // 2026-09-26: tightened 791/30451 -> 788/30356 after the two
    // replacement-election nudge tests of the quorum-conditioned tail moved
    // onto one shared scenario runner (checker hint).
    // 2026-09-26: tightened duplicated lines 30356 -> 30347 after the CL-043
    // completed-election tests were superseded (checker hint).
    // 2026-09-26: tightened 788/30356 -> 787/30313 on the O1 committed-read
    // branch (the D1 anchor moved onto the shared committed-membership
    // harness; checker hint).
    // The merged O1 + REPLACE owner branch keeps the lower of each pair and
    // tightens 787/30313 -> 787/30304 on the checker's hint after the merge.
    // 2026-09-26: tightened 787/30304 -> 787/30301 on the hint (fix-f1: the
    // leader-answered witness double factored into one helper).
    // 2026-09-26: tightened 787/30301 -> 781/29963 on the hint (fix-f1: the
    // seven per-leg evidence tests deleted with the evidence maps).
    // 2026-09-26 (integration 2): fix-f1 781/29963 and fix-f2 786/30288
    // merged at the lower of each pair, then tightened to 780/29947 on the
    // checker's hint.
    // 2026-09-27: tightened duplicated lines 29947 -> 29940 after the durable
    // lifecycle witness shared its authoritative-read fixture, then 29940 ->
    // 29935 after the final seed-admission fixtures removed their overlap.
    // 2026-09-28: tightened 779/29888 -> 775/29717 after the lifecycle
    // closure fixtures converged on the shared durable/projection owner,
    // then 775/29717 -> 773/29693 after the joiner fixtures shared one
    // boot-incarnation factory per file.
    // 2026-09-29: tightened 773/29693 -> 772/29624 after the endpoint and
    // runtime-generation fixtures shared one incarnation fixture and the
    // user-table discovery seed stopped restating its per-node rows; then
    // 29624 -> 29578 after the active-node projection cases shared one
    // ready-node row factory and the bootstrap ready-nodes fixture shared
    // the incarnation fixture.
    // 2026-09-30: tightened 772/29578 -> 771/29548 after the replica
    // lifecycle owner witness (F3) and the required boot incarnation contract.
    // 2026-09-30: tightened 771/29548 -> 765/29409 after the boot lifecycle
    // components took one test incarnation value owner.
    // 2026-09-30: tightened 765/29409 -> 765/29402 on the round-8 combined
    // tree (Track A boot incarnation + Track B handler identity).
    // 2026-09-30: tightened duplicated lines 29402 -> 29388 after the
    // rejoin-hints recovered-peer decision match became one constant.
    // 2026-10-01: tightened 765/29388 -> 728/27645 after the legacy replica
    // base, its packet-routing and backpressure tests, and the census-delete
    // group tests were deleted.
    // 2026-10-01: tightened 728/27645 -> 726/27594 after the dt6 publication
    // network tests moved onto the raft-rs network host.
    // 2026-10-03: tightened 726/27594 -> 718/27311 on the checker's hint
    // after the origin/main ec63fbb00 merge, the native-append test removal
    // and the single VirtualNetwork async drive.
    // 2026-10-03: tightened 718/27311 -> 717/27288 on the checker's hint
    // after the SQLite callback-facade round-trip property was retired.
    // origin/main 2026-10-03 tightened 765/29388 -> 765/29385 (failed-gate-
    // keeps-evidence, checker hint); the lower value here supersedes it.
    // 2026-10-04: tightened 717/27288 -> 713/27072 on the checker's hint
    // after the message-group MOVE_REPLICA tests were deleted.
    // 2026-10-04: tightened 713/27072 -> 713/27050 on the checker's hint
    // after the handler's CREATE acceptance cases became refusal cases (C3).
    // 2026-10-04: tightened 713/27072 -> 708/26760 on the checker's hint
    // (shared convergence stub policy targets in assertions-test-helpers).
    // 2026-10-04 (quest/one-spread-authority): tightened 717/27288 ->
    // 715/27221 on the checker's hint after the one-spread-authority deletion
    // (shared replay assertion, the three-case admin spread-authority fixture).
    // 2026-10-05: merge of quest/scenario-gates-ground-truth keeps the lower
    // of both sides' tightened values, then tightened 708/26760 -> 708/26738
    // on the checker's hint for the merged tree.
    // 2026-10-05: merge of quest/one-spread-authority keeps the lower values,
    // then tightened 708/26738 -> 706/26671 on the checker's hint.
    // Identity's shared routed-CREATE fixtures tighten the combined test
    // surface to the measured 697 groups / 26385 lines.
    // Reservation's shared dispatch/restart witnesses tighten the line count
    // to the measured 26369 without changing the exact 697 groups.
    // 2026-10-24: the rs-raft lineage's test copies import their shared
    // helpers (trace, native startup fixture, contender, schedules, stamp
    // oracle); tightened 697/26369 -> 692/26237 -> 689/26148 on the checker's hint.
    // D1e: tightened 689/26148 -> 679/25717 (volatile propagation tests deleted).
    // Alpha API removal: tightened 679/25717 -> 658/24752 (WebSocketTransport
    // family and ReplicaLifecycleManager tests deleted).
    // Q6 stages 1-2: tightened 658/24752 -> 656/24700 (no-handler property
    // tests read the transport owner).
    // Q6/seed-harness composition measured 654 groups and 24609 lines.
    // Callback axis retirement: tightened 24609 -> 24561 on the checker's hint.
    // Admin admission chain composition: tightened 654/24561 -> 651/24435 on
    // the checker's hint after deleting NodeLifecycleService tests and
    // obsolete harness partition repair stubs.
    // D4 window deletion: tightened 651/24435 -> 650/24386 on the checker's
    // hint (the window-pinning tests deleted).
    // Cloud metric runner composition: tightened 24386 -> 24374 on the
    // checker's hint.
    // Publisher and corpus-ratchet speedups: tightened 650/24370 -> 649/24346
    // on the checker's hint.
    // Failure-bundle evidence completeness: tightened 24346 -> 24333 on the
    // checker's hint.
    // readiness-service-constructor-injection: 24346 -> 24336 -> 24292 (round 2, clones 649 -> 648) -> 24272 (B1 repair).
    // Merged stream: the lower of the two one-way baselines, then tightened 24272 -> 24259 on the hint.
    // learner-host-from-committed-admission (peer-address-resolver tests
    // deleted): tightened 649/24346 -> 648/24311 on the checker's hint.
    // 2026-11-02 (quest serve-eligibility-committed-epoch-read attempt 1b): tightened 648/24311 -> 647/24308 on the
    // checker's hint (shared fixture helpers in the routing tests).
    // 2026-11-03 (composed-05-comparison-readiness): tightened 647/24308 -> 646/24270 on
    // the checker's hint after deduplicating query, rebalancer, and CDC test lifecycle fixtures.
    // 2026-11-05 (explicit-single-replica-partition-configuration): tightened
    // 646/24270 -> 641/24107 on the checker hint after RF3 fixture reconciliation.
    // 2026-11-06 (partition-placement-declared-target): tightened 24107 -> 24100
    // on the checker hint after consolidating shared table-policy fixtures.
    // 2026-11-06 (committed-readiness-fixture-custody): tightened 641/24100
    // to 637/23975 on the checker hint after unifying readiness fixtures.
    // 2026-11-06 (required-entity-operation-observation): tightened 637/23975
    // to 633/23857 after consolidating coordinator fixture construction.
    // 2026-11-06: shared Binding producer fixture, 632 groups / 23837 lines.
    // 2026-11-07: tightened 632/23837 -> 630/23777 -> 630/23772 -> 629/23740 -> 629/23695 on the checker hint.
    // 2026-11-08: tightened 629/23695 -> 629/23689 on the checker hint.
    // Alignment with PR #201 (code-navigability stream): the lower of the two
    // one-way baselines, then tightened 23689 -> 23629 -> 23624 on the hint.
    // 2026-11-09 (candidate-integration): tightened 629/23624 -> 624/23388 -> 623/23344 -> 623/23339 on the checker hint.
    // 2026-11-11: retiring failure-bundle forwarding aggregates tightened
    // 623/23339 -> 620/22292 on the canonical checker's measured hint.
    // 2026-11-15: tightened 620/22292 -> 618/22225 on the checker hint after
    // consolidating loadMysql2Promise in the comparative OLTP reference client.
    // 2026-11-17: tightened 618/22225 -> 618/22200 on the checker hint after
    // consolidating sleepWithAbortSignal across the TiDB reference harness.
    // 2026-11-18 (fix-removal-cleanup): tightened 21898 -> 21888 on the checker hint.
    // 2026-11-19: tightened 612/21888 -> 610/21830 on the checker hint.
    // 2026-11-21: measured after the SQLite fixture migration.
    // 2026-11-21 (leader-role dead arms): tightened 609/21780 -> 606/21632
    // on the checker hint.
    // 2026-11-25: tightened 606/21632 -> 594/21048 after extracting shared
    // recovery-tail and bootstrap-plan fixtures.
    // 2026-12-03: tightened 588/20880 -> 588/20878 -> 585/20800 on the checker
    // hint after convergence and P1 onboarding consolidation.
    // 2026-12-05: tightened 585/20800 -> 584/20760 on the checker hint after
    // sharing QueuedPartitionScenario between two raft-rs scenario harnesses,
    // then -> 583/20727 after the migration doubles shared their lane answers.
    // 2026-12-06: tightened 583/20727 -> 583/20725 on the checker hint.
    // 2026-12-07: tightened 583/20725 -> 582/20702 on the checker hint after
    // consolidating test/scripts fixtures and heartbeat-service mock setup.
    // 2026-12-09 (4-track 7-node GCP stabilization stack): tightened
    // 582/20702 -> 577/20496 on the checker hint.
    // 2026-12-09 (Tracks S1-S4 scale stack): tightened 577/20496 -> 575/20447
    // on the checker hint.
    // 2026-12-10 (Wave 1 pre-push change-proof fixes): tightened 575/20447 ->
    // 574/20412 on the checker hint.
    // 2026-12-12 (organic-partition-adaptation-liveness-and-efficiency):
    // tightened 574/20412 -> 573/20372 on the checker hint.
    // 2026-12-14: tightened duplicated lines 20372 -> 20341 after repairing
    // the 7 newly introduced test clones from the post-ee43e575e repair stack.
    baselineCloneGroupCount: 573,
    baselineDuplicatedLineCount: 20341,
    reportOutputDirectory: 'test-output/analysis/jscpd-test',
    strictEligible: false,
  },
];

let cachedDetectClones = null;

function loadDetectClones() {
  if (cachedDetectClones === null) {
    // Load jscpd lazily on cache miss via CJS require: jscpd's ESM bundle
    // (@jscpd/finder/dist/index.mjs) invokes an unsupported dynamic __require
    // shim for cli-table3 at module evaluation time.
    const require = createRequire(import.meta.url);
    cachedDetectClones = require(LOCAL_STR_JSCPD).detectClones;
  }
  return cachedDetectClones;
}

const strict = process.argv.includes(STRICT_FLAG);
const fromReport = process.argv.includes(FROM_REPORT_FLAG);

function summarizeDuplicationReport(report, reportRelativePath) {
  const sources = report?.statistics?.formats?.javascript?.sources;
  const totals = report?.statistics?.total;
  if (!sources || !totals) {
    throw new Error(`Refusing ${FROM_REPORT_FLAG}: malformed duplication report (${reportRelativePath}).`);
  }
  const sourceStats =
    Object.entries(sources)
      .map(([filePath, stats]) => ({
        filePath,
        duplicatedLines: stats.duplicatedLines,
        cloneCount: stats.clones,
      }))
      .filter((entry) => entry.duplicatedLines > LOCAL_NUM_ZERO)
      .sort((left, right) => right.duplicatedLines - left.duplicatedLines)
      .slice(LOCAL_NUM_ZERO, TOP_OFFENDER_COUNT);
  return {totals, sourceStats, reportRelativePath};
}

/**
 * Run jscpd for one ratchet target and return its parsed report totals.
 * @param {object} target
 * @return {Promise<{totals: object, sourceStats: object[]}>}
 */
async function measureTargetDuplication(target) {
  const stageStartedAt = Date.now();
  const descriptor = METRIC_REPORTS[target.metricId];
  const reportRelativePath = descriptor.reportPath;
  if (fromReport) {
    const report = requireCurrentMetricReport(process.cwd(), target.metricId);
    process.stderr.write(
      `[${target.name}] duplication stage: mode=from-report cache=hit totalMs=${Date.now() - stageStartedAt}\n`,
    );
    return summarizeDuplicationReport(report, reportRelativePath);
  }
  const lookup = readReusableMetricReportWithDiagnostics(process.cwd(), target.metricId);
  const cached = lookup.report;
  const hasStructuredStats = Boolean(
    cached?.statistics?.formats?.javascript?.sources && cached?.statistics?.total,
  );
  if (hasStructuredStats) {
    process.stderr.write(
      `[${target.name}] duplication stage: cache=hit source=${lookup.source} ` +
      `reason=${lookup.reason} lookupMs=${lookup.elapsedMs} totalMs=${Date.now() - stageStartedAt}\n`,
    );
    return summarizeDuplicationReport(cached, reportRelativePath);
  }
  const missReason = cached ? METRIC_CACHE_REASON.MISS_SCHEMA : lookup.reason;
  const detectClones = loadDetectClones();
  const measurement = beginMetricMeasurement(target.metricId);
  const scanStartedAt = Date.now();
  await detectClones({
    path: descriptor.targets,
    minLines: MINIMUM_LINE_COUNT,
    minTokens: MINIMUM_TOKEN_COUNT,
    format: ['javascript'],
    reporters: ['json'],
    output: path.dirname(descriptor.reportPath),
    silent: true,
    // The publish gate runs inside a worktree whose node_modules is a
    // symlink into the main tree; jscpd's default cache lives under
    // node_modules/.cache and would be shared across the two trees,
    // producing a duplication report that diverges from the checked-in
    // deterministic projection. Scanning uncached keeps the report a pure
    // function of the checked-out source.
    cache: false,
  });
  const scanMs = Date.now() - scanStartedAt;
  const reportPath = path.join(measurement.root, reportRelativePath);
  if (!fs.existsSync(reportPath)) {
    throw new Error(`jscpd did not produce ${reportRelativePath}.`);
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const sealStartedAt = Date.now();
  finishMetricMeasurement(measurement, report);
  process.stderr.write(
    `[${target.name}] duplication stage: cache=miss reason=${missReason} ` +
    `lookupMs=${lookup.elapsedMs} scanMs=${scanMs} sealMs=${Date.now() - sealStartedAt} ` +
    `totalMs=${Date.now() - stageStartedAt}\n`,
  );
  return summarizeDuplicationReport(report, reportRelativePath);
}

/**
 * Print the top duplication offenders for a target.
 * @param {object[]} sourceStats
 */
function printTopOffenders(sourceStats) {
  for (const entry of sourceStats) {
    console.log(
      `${entry.filePath}: ${entry.cloneCount} clone group(s), ` +
      `${entry.duplicatedLines} duplicated line(s)`,
    );
  }
}

let failed = false;

const UNKNOWN_TARGET_ERROR = 'Unknown duplication target';
const selectedTarget = process.argv.indexOf('--target');
const targetName = selectedTarget < 0 ? null : process.argv[selectedTarget + 1];
if (selectedTarget >= 0 && !RATCHET_TARGETS.some((target) => target.name === targetName)) {
  throw new Error(UNKNOWN_TARGET_ERROR);
}

const activeTargets = RATCHET_TARGETS.filter((target) => {
  if (targetName && target.name !== targetName) return false;
  if (strict && target.strictEligible !== true) return false;
  return true;
});

const serialMeasurements = [];
for (const target of activeTargets) {
  serialMeasurements.push(await measureTargetDuplication(target));
}

for (let index = 0; index < activeTargets.length; index += 1) {
  const target = activeTargets[index];
  const {totals, sourceStats, reportRelativePath} = serialMeasurements[index];

  if (strict) {
    if (totals.clones > LOCAL_NUM_ZERO) {
      console.log(LOCAL_STR_13JIR);
      printTopOffenders(sourceStats);
      console.log(
        `\n[${target.name}] ${totals.clones} clone group(s) found.`,
      );
      failed = true;
      continue;
    }
    console.log(`[${target.name}] ${LOCAL_STR_1ARTH}`);
    continue;
  }

  const exceedsCloneBaseline =
    totals.clones > target.baselineCloneGroupCount;
  const exceedsLineBaseline =
    totals.duplicatedLines > target.baselineDuplicatedLineCount;

  if (exceedsCloneBaseline || exceedsLineBaseline) {
    console.log(
      `[${target.name}] Duplication ratchet FAILED: ${totals.clones} ` +
      `clone group(s) and ${totals.duplicatedLines} duplicated line(s) ` +
      `exceed the current baseline of ${target.baselineCloneGroupCount} ` +
      `clone group(s) and ${target.baselineDuplicatedLineCount} ` +
      'duplicated line(s).\n',
    );
    printTopOffenders(sourceStats);
    failed = true;
    continue;
  }
  console.log(
    `[${target.name}] Duplication ratchet OK: ${totals.clones}/` +
    `${target.baselineCloneGroupCount} clone group(s), ` +
    `${totals.duplicatedLines}/${target.baselineDuplicatedLineCount} ` +
    LOCAL_STR_DUPLICATED_LINE_S,
  );
  console.log(`Saved duplication report to ${reportRelativePath}.`);
  printRatchetTighteningHint(
    `scripts/check-duplication.js [${target.name}] clone baseline`,
    totals.clones,
    target.baselineCloneGroupCount,
    LOCAL_STR_1Q3KT,
  );
  printRatchetTighteningHint(
    `scripts/check-duplication.js [${target.name}] duplicated-line baseline`,
    totals.duplicatedLines,
    target.baselineDuplicatedLineCount,
    LOCAL_STR_1Q3KT,
  );
}

if (failed) {
  process.exit(LOCAL_NUM_ONE);
}
