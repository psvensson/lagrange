/**
 * The jobs of one GitHub Actions workflow file, read from its text.
 *
 * One owner of "where a job starts and ends" for the budget rows that judge
 * workflow jobs (apparatus-release-consolidation-budget.js): the resource row
 * judges each job's runner and timeout, the concurrency row asks whether the
 * serialization is declared at the workflow's top or on every one of its jobs.
 *
 * Under scripts/checks, so every prototype method is captured at module load
 * (the ambient-intrinsic audit).
 */
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);

const JOBS_MARKER = '\njobs:';
const JOB_HEADER_PATTERN = /^ {2}([A-Za-z0-9_-]+):\s*$/gmu;
const WORKFLOW_CONCURRENCY_MARKER = /^concurrency:/mu;
const JOB_CONCURRENCY_MARKER = /^ {4}concurrency:/mu;

/** The jobs as `{id, text}` segments, in file order; none when there is no `jobs:`. */
export function workflowJobs(text) {
  const start = stringIndexOf(text, JOBS_MARKER);
  const body = start < 0 ? '' : text.slice(start);
  const headers = [...stringMatchAll(body, JOB_HEADER_PATTERN)];
  return arrayMap(headers, (header, index) => ({
    id: header[1],
    text: body.slice(header.index, headers[index + 1]?.index),
  }));
}

/**
 * A workflow declares concurrency when its top does, or when it has jobs and
 * every one of them does: a job without a group is unserialized work.
 */
export function workflowDeclaresConcurrency(text) {
  if (WORKFLOW_CONCURRENCY_MARKER.test(text)) return true;
  const jobs = workflowJobs(text);
  return jobs.length > 0 &&
    arrayEvery(jobs, (job) => JOB_CONCURRENCY_MARKER.test(job.text));
}
