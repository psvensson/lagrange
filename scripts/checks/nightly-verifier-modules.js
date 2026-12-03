// Loaded by the commissioned Node runtime before static or executable-model code.
// Ordinary product modules remain available to tools as data. A module used as
// executable verifier code must match the independently installed module.
import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import {fileURLToPath} from 'node:url';

const INSTALLED = fileURLToPath(new URL('../../', import.meta.url));
const checkout = process.env.LAGRANGE_NIGHTLY_CHECKOUT;
const FILE_URL = 'file:';
const LINE_END = '\n';
const startsWith = Function.call.bind(String.prototype.startsWith);
const REFUSAL = 'nightly: independent verifier module unavailable';
const REFUSAL_STATUS = 78;

function refuseVerifier() {
  process.stderr.write(REFUSAL + LINE_END);
  process.exit(REFUSAL_STATUS);
}

if (typeof Module.registerHooks !== 'function' || !checkout || !path.isAbsolute(checkout)) {
  refuseVerifier();
}
const SUBJECT = checkout + path.sep;

Module.registerHooks({
  load(url, context, next) {
    if (startsWith(url, FILE_URL)) {
      const file = fileURLToPath(url);
      if (startsWith(file, SUBJECT)) {
        const approved = path.join(INSTALLED, file.slice(SUBJECT.length));
        if (!fs.existsSync(approved) || !fs.readFileSync(file).equals(fs.readFileSync(approved))) {
          refuseVerifier();
        }
      }
    }
    return next(url, context);
  },
});
