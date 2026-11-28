/**
 * The single positive PREPARE-evidence predicate of a participant's PREPARE
 * answer, shared by the participant wire and the coordinator's decision
 * formation. A coordinator may record COMMIT only when every participant's
 * answer supplied all three coordinates; the decision record then carries
 * each prepared digest, the one durable record of it.
 */

import {copyStrictOwnDataRecord} from '../../utils/strict-own-data.js';
import {isPositiveSafeInteger} from '../../utils/safe-integer.js';

function completePrepareEvidenceOf(value) {
  // This boundary is also called by injected participant adapters in unit
  // and recovery owners. Capture an ordinary own-data record once so an
  // inherited field or getter cannot change the evidence between validation
  // and retention. The production wire has already bound this canonical
  // evidence to the exact PREPARE request before returning it here.
  const captured = copyStrictOwnDataRecord(value);
  if (captured === null ||
      typeof captured.preparedDigest !== 'string' ||
      captured.preparedDigest.length === 0 ||
      !isPositiveSafeInteger(captured.prepareIndex) ||
      !isPositiveSafeInteger(captured.prepareTerm)) {
    return null;
  }
  return {
    preparedDigest: captured.preparedDigest,
    prepareIndex: captured.prepareIndex,
    prepareTerm: captured.prepareTerm,
  };
}

export {completePrepareEvidenceOf};
