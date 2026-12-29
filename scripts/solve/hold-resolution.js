// Hold occurrence identity, merge-safe validation, matching across callers
// with or without questId, and prepared-void matching for Solver logs.

import crypto from 'node:crypto';
import {
  CURRENT_RECORD_VERSION, QUALIFIED_HOLD_REF_PATTERN, RECORD_VERSION,
  isPlainObject, parseHoldRef, text,
} from './schema.js';

const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const DIGEST_LENGTH = 8;
const HOLD_TOKEN = 'hold';
const FIELD_SEPARATOR = ':';
const EMPTY = null;

function normalizedField(value) {
  return typeof value === 'string' ? value : EMPTY;
}

function holdOccurrenceDigest(occurrence, entry) {
  const payload = JSON.stringify([
    occurrence,
    normalizedField(entry?.ts),
    normalizedField(entry?.nextOwner),
    normalizedField(entry?.text),
  ]);
  return crypto.createHash(HASH_ALGORITHM).update(payload)
    .digest(HASH_ENCODING).slice(0, DIGEST_LENGTH);
}

function formatHoldRef(questId, occurrence, entry) {
  const digest = holdOccurrenceDigest(occurrence, entry);
  const suffix = `${HOLD_TOKEN}${FIELD_SEPARATOR}${occurrence}${FIELD_SEPARATOR}${digest}`;
  return questId ? `${questId}${FIELD_SEPARATOR}${suffix}` : suffix;
}

function nextHoldOccurrence(entries) {
  let highest = Array.isArray(entries) ? entries.length : 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const parsed = parseHoldRef(entry?.holdRef);
    if (parsed && parsed.occurrence > highest) highest = parsed.occurrence;
  }
  return highest + 1;
}

function stampBlockedEntry(questId, entries, entry) {
  const ts = typeof entry.ts === 'string' && entry.ts ? entry.ts : new Date().toISOString();
  const occurrence = nextHoldOccurrence(entries);
  const stamped = {
    ts,
    recordVersion: CURRENT_RECORD_VERSION,
    ...entry,
  };
  stamped.holdRef = formatHoldRef(questId, occurrence, stamped);
  return stamped;
}

function validateBlockedHoldRef(entry, index, questId, seenHoldRefs) {
  const line = index + 1;
  if (entry.holdRef !== undefined) {
    if (typeof entry.holdRef !== 'string' || !QUALIFIED_HOLD_REF_PATTERN.test(entry.holdRef)) {
      const derived = formatHoldRef(questId || null, line, entry);
      return {
        ref: derived,
        parsed: parseHoldRef(derived),
        problem: `malformed holdRef at entry ${line}: ${JSON.stringify(entry.holdRef)}`,
      };
    }
    const parsed = parseHoldRef(entry.holdRef);
    if (questId && parsed.questId !== questId) {
      return {
        ref: entry.holdRef,
        parsed,
        problem: `holdRef at entry ${line} names quest ${parsed.questId}, expected ${questId}`,
      };
    }
    const expectedDigest = holdOccurrenceDigest(parsed.occurrence, entry);
    if (parsed.digest !== expectedDigest) {
      return {
        ref: entry.holdRef,
        parsed,
        problem: `holdRef digest mismatch at entry ${line} (${entry.holdRef})`,
      };
    }
    if (seenHoldRefs.has(entry.holdRef) || seenHoldRefs.has(parsed.suffix)) {
      return {
        ref: entry.holdRef,
        parsed,
        problem: `duplicate holdRef at entry ${line} (${entry.holdRef})`,
      };
    }
    return {ref: entry.holdRef, parsed, problem: null};
  }
  const derived = formatHoldRef(questId || null, line, entry);
  const parsed = parseHoldRef(derived);
  if (entry.recordVersion === RECORD_VERSION.DELIBERATE_HOLDS) {
    return {
      ref: derived,
      parsed,
      problem: `recordVersion ${RECORD_VERSION.DELIBERATE_HOLDS} blocked entry at entry ${line} is missing stamped holdRef`,
    };
  }
  return {ref: derived, parsed, problem: null};
}

function holdRefsMatch(resolutionRef, activeRef, questId) {
  const resolved = parseHoldRef(resolutionRef);
  const active = parseHoldRef(activeRef);
  if (!resolved || !active) return false;
  if (questId) {
    return resolved.questId === questId && resolutionRef === activeRef;
  }
  if (active.questId) {
    return resolved.questId === active.questId && resolutionRef === activeRef;
  }
  return resolved.suffix === active.suffix;
}

function isExactResolutionDuplicate(existing, entry) {
  const resolution = entry?.holdResolution;
  if (!existing || !isPlainObject(resolution)) return false;
  const parsedExisting = parseHoldRef(existing.holdRef);
  const parsedIncoming = parseHoldRef(resolution.holdRef);
  if (!parsedExisting || !parsedIncoming) return false;
  const sameSlug = parsedExisting.questId === parsedIncoming.questId ||
    !parsedExisting.questId || !parsedIncoming.questId;
  return sameSlug &&
    parsedExisting.suffix === parsedIncoming.suffix &&
    text(existing.basis) === text(resolution.basis) &&
    text(existing.text) === text(entry.text);
}

function preparedVoidRecordOf(preparedEntry) {
  const details = preparedEntry?.prepared;
  return {
    parent: details?.parent || null,
    contentDigest: details?.contentDigest ?? null,
    contentIdentity: details?.contentIdentity || null,
    preparedTs: typeof preparedEntry?.ts === 'string' ? preparedEntry.ts : null,
  };
}

function preparedMatchesVoided(preparedEntry, voided) {
  if (!isPlainObject(preparedEntry?.prepared) || !isPlainObject(voided)) return false;
  const details = preparedEntry.prepared;
  if (details.parent !== voided.parent) return false;
  if (details.contentIdentity !== voided.contentIdentity) return false;
  if ((details.contentDigest ?? null) !== (voided.contentDigest ?? null)) return false;
  if (voided.preparedTs && preparedEntry.ts !== voided.preparedTs) return false;
  return true;
}

export {
  holdRefsMatch, isExactResolutionDuplicate, preparedMatchesVoided,
  preparedVoidRecordOf, stampBlockedEntry, validateBlockedHoldRef,
};
