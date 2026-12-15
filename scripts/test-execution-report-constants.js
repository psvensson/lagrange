// Pure execution-report wire constants and section-append primitive shared by
// scripts/test-execution-report.js and scripts/lab/placement-execution-report-relay.js.
// Keeping these constants in a pure leaf prevents placement orchestration from
// statically importing the full report builder/validator.

import fs from 'node:fs';
import path from 'node:path';

const EXECUTION_SECTIONS_ENV = 'LAGRANGE_EXECUTION_REPORT';
const EXECUTION_SECTIONS_PATH = 'test-output/reports/execution-sections.ndjson';
const SECTION_KIND = Object.freeze({START: 'start', FILE: 'file', END: 'end', GATE: 'gate'});
const UTF8 = 'utf8';
const NEWLINE = '\n';

function appendExecutionSectionRecord(file, section) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.appendFileSync(file, `${JSON.stringify(section)}${NEWLINE}`, UTF8);
}

export {
  EXECUTION_SECTIONS_ENV,
  EXECUTION_SECTIONS_PATH,
  SECTION_KIND,
  appendExecutionSectionRecord,
};
