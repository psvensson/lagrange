// Canonical constants owner for the TLC model-report writer
// (scripts/model-tlc.js) and its output-tail owner
// (scripts/model-tlc-output-tail.js).

// TLC's no-error verdict sentinel: the convergence classifier keys on it, and
// it is the whole `outputTail` of a converged run.
export const TLC_NO_ERROR_VERDICT = 'No error has been found';

// Bounded line budget for the stable `outputTail` of a non-converged run (the
// end of the counterexample plus TLC's state-count summary).
export const TLC_OUTPUT_TAIL_LINE_LIMIT = 12;

// Pinned SHA-256 digest of tools/tla2tools.jar (TLA+ Tools v1.8.0) and the
// environment variable that forbids network download and enforces digest checks.
export const TLA_TOOLS_JAR_SHA256 =
  'cc4803dce2a8ffaf0f5920a9dc39df4b5ee34ab4cb53fb58ac557277a7e516b3';
export const TLA_NO_DOWNLOAD_ENV = 'LAGRANGE_TLA_NO_DOWNLOAD';

// Pinned SHA-256 digest of tools/alloy-6.2.0/bin/alloy (Alloy 6.2.0 linux-amd64).
export const ALLOY_LINUX_BIN_SHA256 =
  '6ca682d64b7d00d351483843ca4c58f3d2d2865ad351fdce8d56c183f7a72c69';
