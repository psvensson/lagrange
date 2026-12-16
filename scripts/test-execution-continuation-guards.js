// Causal-order and unique-runId integrity guards for execution-report
// continuations, preventing time-travel forgiveness and duplicate-runId masking.

const CAUSAL_ORDER_DETAIL = 'the continuation reverses causal run order for file: ';
const ROUND_ORDER_DETAIL = 'the continuation reverses chronological round order';
const DUPLICATE_RUN_ID_DETAIL = 'the execution report contains a duplicate runId: ';

function hasUniqueRunIds(runs) {
  const seen = new Set();
  for (const run of runs) {
    if (seen.has(run?.runId)) return false;
    seen.add(run?.runId);
  }
  return true;
}

function duplicateRunIdProblems(runs, refusal) {
  const seen = new Set();
  const problems = [];
  for (const run of runs) {
    const id = run?.runId;
    if (typeof id !== 'string') continue;
    if (seen.has(id)) problems.push(refusal(DUPLICATE_RUN_ID_DETAIL + id));
    seen.add(id);
  }
  return problems;
}

function recordPriorBadIndices(runs, declaredIds, inSubject, settledResultsOf, isPassingResult) {
  const lastBad = new Map();
  runs.forEach((run, index) => {
    if (declaredIds.has(run?.runId) || !inSubject(run)) return;
    const passedInRun = new Set();
    for (const result of settledResultsOf(run)) {
      if (typeof result?.file !== 'string') continue;
      if (isPassingResult(result)) passedInRun.add(result.file);
      else lastBad.set(result.file, Math.max(lastBad.get(result.file) ?? -1, index));
    }
    for (const file of Array.isArray(run?.planned) ? run.planned : []) {
      if (!passedInRun.has(file)) {
        lastBad.set(file, Math.max(lastBad.get(file) ?? -1, index));
      }
    }
  });
  return lastBad;
}

function recordLaterPassIndices(runs, declaredIds, inSubject, settledResultsOf) {
  const lastPass = new Map();
  runs.forEach((run, index) => {
    if (!declaredIds.has(run?.runId) || !inSubject(run)) return;
    for (const result of settledResultsOf(run)) {
      // Match runProblems: ok===true establishes causal clearance order while letting
      // test-execution-report emit its typed zero-assertion-pass refusal when assertions===0.
      if (typeof result?.file === 'string' && result?.ok === true) {
        lastPass.set(result.file, Math.max(lastPass.get(result.file) ?? -1, index));
      }
    }
  });
  return lastPass;
}

function hasInvertedRoundOrder(runs, rounds) {
  const indexById = new Map(runs.map((run, index) => [run?.runId, index]));
  let prevMax = -1;
  for (const round of rounds) {
    const indices = round.runs.map((id) => indexById.get(id) ?? -1);
    const minIdx = Math.min(...indices);
    const maxIdx = Math.max(...indices);
    if (minIdx <= prevMax) return true;
    prevMax = maxIdx;
  }
  return false;
}

/**
 * Verify chronological causal integrity for a declared same-SHA continuation:
 * every file's deciding pass in `later` must occur strictly after its last
 * failure/truncation in `prior`, and rounds must not invert run order.
 * @param {{runs: Object[], declared: {files: Set<string>, runIds: Set<string>, rounds: Object[]},
 *   inSubject: Function, settledResultsOf: Function, isPassingResult: Function,
 *   refusal: Function}} input
 * @return {Array<{code: string, detail: string}>}
 */
function causalOrderProblems({
  runs, declared, inSubject, settledResultsOf, isPassingResult, refusal,
}) {
  const problems = [];
  if (hasInvertedRoundOrder(runs, declared.rounds)) {
    problems.push(refusal(ROUND_ORDER_DETAIL));
  }
  const lastBad = recordPriorBadIndices(
    runs, declared.runIds, inSubject, settledResultsOf, isPassingResult,
  );
  const lastPass = recordLaterPassIndices(
    runs, declared.runIds, inSubject, settledResultsOf,
  );
  for (const file of declared.files) {
    const badIdx = lastBad.get(file);
    if (badIdx === undefined) continue;
    const passIdx = lastPass.get(file) ?? -1;
    if (passIdx <= badIdx) problems.push(refusal(CAUSAL_ORDER_DETAIL + file));
  }
  return problems;
}

export {causalOrderProblems, duplicateRunIdProblems, hasUniqueRunIds};
