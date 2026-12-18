// Constants for append-only research archive push classification and
// validation (`data/tidb-comparison/gcp-research-*`). Zero external deps.

export const RESEARCH_ARCHIVE_PREFIX = 'data/tidb-comparison/gcp-research-';
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

export const RESEARCH_ARCHIVE_EXIT = Object.freeze({
  ADMITTED: 0,
  REFUSED: 1,
  NOT_RESEARCH_ARCHIVE: 2,
});

export const RESEARCH_ARCHIVE_VERDICT = Object.freeze({
  ADMITTED: 'ADMITTED',
  REFUSED: 'REFUSED',
  NOT_RESEARCH_ARCHIVE: 'NOT_RESEARCH_ARCHIVE',
});

export const ARCHIVE_FILE_KIND = Object.freeze({
  UNMATCHED: 'unmatched',
  MANIFEST: 'manifest',
  RAW_OBSERVATIONS: 'raw-observations',
  SUMMARY: 'summary',
  RESEARCH_SESSION_SUMMARY: 'research-session-summary',
  SEMANTIC_EVIDENCE: 'semantic-evidence',
  STORAGE_BREAKDOWN: 'storage-breakdown',
});
