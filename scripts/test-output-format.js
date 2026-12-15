// Pure output-line formatting and regex definitions shared by the leaf test
// runner (scripts/run-test-files.js) and the lab placement dispatcher
// (scripts/lab/probe.js, scripts/lab/placement-execution-report-relay.js).
// Keeping this leaf pure prevents placement orchestration from statically
// importing the leaf runner's execution body.

const TEST_FILE_LINE = Object.freeze({
  VERDICT: /^(ok|not ok) (\S+) \((\d+) assertions, \d+ms\)$/u,
  VERDICT_HEAD: /^(?:ok|not ok) [^\s\d]/u,
  RETRIED_PASS: /^# retried-once pass (\S+)$/u,
  SUMMARY: /^# test-files total=(\d+) pass=\d+ fail=\d+ assertions=\d+$/u,
  PLANNED: /^# test-files planned=(\d+)$/u,
  BATCH_SIGNAL: /^# test-files batch ended by (\S+):/u,
  RELAYED_PREFIX: /^\[[^\]]+\] /u,
});

function formatTestFilesSummary(summary) {
  return `# test-files total=${summary.total} pass=${summary.passed} ` +
    `fail=${summary.failed} assertions=${summary.assertions}`;
}

function relayedLine(name, line) {
  return `[${name}] ${line}`;
}

export {
  TEST_FILE_LINE,
  formatTestFilesSummary,
  relayedLine,
};
