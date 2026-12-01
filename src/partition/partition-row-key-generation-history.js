// The committed row-key and PK-prefix-span generation history of one partition
// service, as the participant session owner retains it: the scoped generations,
// per exact row key the latest generation that wrote it, and per canonical
// PK-prefix span the latest generation that wrote it. Pure operations on those
// collections; the session owner holds them and decides when to prune.

import {
  decodeGenerationHistoryFootprint,
  doExactKeyAndSpanOverlap,
  doPrefixSpansOverlap,
} from './partition-footprint-span.js';

const ZERO = 0;
const ONE = 1;
const MAX_RETAINED_COMMITTED_GENERATIONS = 1024;
const MAX_RETAINED_COMMITTED_ROW_KEYS = 16384;

function recordMapGeneration(genMap, tokens, generation) {
  if (!genMap) return;
  for (const token of tokens ?? []) {
    if ((genMap.get(token) ?? ZERO) < generation) {
      genMap.set(token, generation);
    }
  }
}

export function applyHydratedGenerationRow(
  row,
  expectedGen,
  scopedGens,
  committedGenMap,
  committedSpanMap = null,
) {
  const gen = Number(row?.generation);
  if (gen !== expectedGen || Number(row?.scoped) !== ONE) return false;
  const decoded = decodeGenerationHistoryFootprint(row.row_keys_text);
  if (decoded === null || (decoded.keys.length === ZERO && decoded.spans.length === ZERO)) {
    return false;
  }
  scopedGens.add(gen);
  recordMapGeneration(committedGenMap, decoded.keys, gen);
  recordMapGeneration(committedSpanMap, decoded.spans, gen);
  return true;
}

export function recordCommittedFootprintGenerations(
  generation,
  scopedGens,
  committedGenMap,
  committedSpanMap,
  footprint,
) {
  scopedGens.add(generation);
  recordMapGeneration(committedGenMap, footprint?.rowKeys, generation);
  recordMapGeneration(committedSpanMap, footprint?.prefixSpans, generation);
}

function hasAnyCommittedEntryOverlapping(committedMap, fromGen, tokens, overlaps) {
  if (!committedMap || committedMap.size === ZERO) return false;
  for (const [committedToken, gen] of committedMap.entries()) {
    if (gen <= fromGen) continue;
    for (const token of tokens) {
      if (overlaps(committedToken, token)) return true;
    }
  }
  return false;
}

function hasExactKeysConflictWithCommitted(fromGen, exactKeys, committedGenMap, committedSpanMap) {
  if (!exactKeys) return false;
  const keyList = Array.isArray(exactKeys) ? exactKeys : [...exactKeys];
  if (keyList.length === ZERO) return false;
  for (let i = ZERO; i < keyList.length; i += ONE) {
    if ((committedGenMap?.get(keyList[i]) ?? ZERO) > fromGen) return true;
  }
  return hasAnyCommittedEntryOverlapping(
    committedSpanMap, fromGen, keyList,
    (committedSpan, rk) => doExactKeyAndSpanOverlap(rk, committedSpan),
  );
}

function hasPrefixSpansConflictWithCommitted(
  fromGen,
  prefixSpans,
  committedGenMap,
  committedSpanMap,
) {
  if (!prefixSpans) return false;
  const spanList = Array.isArray(prefixSpans) ? prefixSpans : [...prefixSpans];
  if (spanList.length === ZERO) return false;
  return hasAnyCommittedEntryOverlapping(
    committedGenMap, fromGen, spanList, doExactKeyAndSpanOverlap,
  ) || hasAnyCommittedEntryOverlapping(
    committedSpanMap, fromGen, spanList, doPrefixSpansOverlap,
  );
}

export function hasUnmodifiedFootprintSince(
  fromGen,
  exactKeys,
  prefixSpans,
  committedGenMap,
  committedSpanMap,
) {
  if (hasExactKeysConflictWithCommitted(fromGen, exactKeys, committedGenMap, committedSpanMap)) {
    return false;
  }
  return !hasPrefixSpansConflictWithCommitted(
    fromGen, prefixSpans, committedGenMap, committedSpanMap,
  );
}

function deleteCommittedEntriesAtOrBelow(committedGenMap, committedSpanMap, maxGen) {
  if (committedGenMap) {
    for (const [rk, gen] of [...committedGenMap.entries()]) {
      if (gen <= maxGen) committedGenMap.delete(rk);
    }
  }
  if (committedSpanMap) {
    for (const [span, gen] of [...committedSpanMap.entries()]) {
      if (gen <= maxGen) committedSpanMap.delete(span);
    }
  }
}

function findLowestGeneration(scopedGens) {
  let lowestGen = Infinity;
  for (const gen of scopedGens ?? []) {
    if (gen < lowestGen) lowestGen = gen;
  }
  return lowestGen;
}

function pruneEntriesBelowMinGen(scopedGens, committedGenMap, committedSpanMap, minGen) {
  if (scopedGens) for (const gen of [...scopedGens]) if (gen <= minGen) scopedGens.delete(gen);
  deleteCommittedEntriesAtOrBelow(committedGenMap, committedSpanMap, minGen);
}

function evictOldestCommittedToken(committedGenMap, committedSpanMap) {
  const oldestKey = committedGenMap?.keys().next().value;
  if (oldestKey !== undefined) {
    committedGenMap.delete(oldestKey);
    return true;
  }
  const oldestSpan = committedSpanMap?.keys().next().value;
  if (oldestSpan !== undefined) {
    committedSpanMap.delete(oldestSpan);
    return true;
  }
  return false;
}

export function totalRetainedCommittedTokenCount(committedGenMap, committedSpanMap) {
  return (committedGenMap?.size ?? ZERO) + (committedSpanMap?.size ?? ZERO);
}

export function areScopedGenerationsContiguous(scopedGens, fromGen, toGen) {
  if (toGen === undefined || toGen <= fromGen) return true;
  if (!scopedGens) return false;
  for (let gen = fromGen + ONE; gen <= toGen; gen += ONE) {
    if (!scopedGens.has(gen)) return false;
  }
  return true;
}

function findMinRetainedGenerationBase(sessions, preparedMap) {
  let minGen = Infinity;
  for (const s of sessions?.values() ?? []) {
    if (typeof s.generationBase === 'number') minGen = Math.min(minGen, s.generationBase);
  }
  for (const e of preparedMap?.values() ?? []) {
    minGen = Math.min(minGen, typeof e.generationBase === 'number' ? e.generationBase : ZERO);
  }
  return minGen;
}

function advancePreparedBeforeEviction(
  preparedMap, scopedGens, committedGenMap, committedSpanMap, maxEvictedGen,
) {
  if (!preparedMap || preparedMap.size === ZERO) return;
  for (const entry of preparedMap.values()) {
    if (entry.hasUnscopedWrite || entry.hasUnscopedRead) continue;
    const fromGen = Math.max(
      entry.generationBase,
      entry.validatedThroughGeneration ?? entry.generationBase,
    );
    if (maxEvictedGen > fromGen &&
        areScopedGenerationsContiguous(scopedGens, fromGen, maxEvictedGen) &&
        hasUnmodifiedFootprintSince(
          entry.generationBase, entry.rowKeys, entry.prefixSpans,
          committedGenMap, committedSpanMap,
        ) &&
        hasUnmodifiedFootprintSince(
          entry.generationBase, entry.readKeys, entry.readPrefixSpans,
          committedGenMap, committedSpanMap,
        )) {
      entry.validatedThroughGeneration = maxEvictedGen;
    }
  }
}

function evictExcessScopedGenerations(preparedMap, scopedGens, committedGenMap, committedSpanMap) {
  if (!scopedGens || scopedGens.size <= MAX_RETAINED_COMMITTED_GENERATIONS) return;
  const sorted = [...scopedGens].sort((a, b) => a - b);
  const evictCount = scopedGens.size - MAX_RETAINED_COMMITTED_GENERATIONS;
  const highestEvicted = sorted[evictCount - ONE];
  advancePreparedBeforeEviction(
    preparedMap, scopedGens, committedGenMap, committedSpanMap, highestEvicted,
  );
  for (let i = ZERO; i < evictCount; i += ONE) scopedGens.delete(sorted[i]);
  deleteCommittedEntriesAtOrBelow(committedGenMap, committedSpanMap, highestEvicted);
}

function evictExcessCommittedTokens(preparedMap, scopedGens, committedGenMap, committedSpanMap) {
  while (totalRetainedCommittedTokenCount(committedGenMap, committedSpanMap) >
      MAX_RETAINED_COMMITTED_ROW_KEYS) {
    const lowestGen = findLowestGeneration(scopedGens);
    if (lowestGen < Infinity && scopedGens) {
      advancePreparedBeforeEviction(
        preparedMap, scopedGens, committedGenMap, committedSpanMap, lowestGen,
      );
      scopedGens.delete(lowestGen);
      deleteCommittedEntriesAtOrBelow(committedGenMap, committedSpanMap, lowestGen);
    } else if (!evictOldestCommittedToken(committedGenMap, committedSpanMap)) {
      break;
    }
  }
}

export function pruneAndEvictRetainedHistory({
  sessions,
  preparedMap,
  scopedGens,
  committedGenMap,
  committedSpanMap,
}) {
  if ((scopedGens?.size ?? ZERO) === ZERO &&
      totalRetainedCommittedTokenCount(committedGenMap, committedSpanMap) === ZERO) {
    return;
  }
  const minGen = findMinRetainedGenerationBase(sessions, preparedMap);
  if (minGen === Infinity) {
    scopedGens?.clear();
    committedGenMap?.clear();
    committedSpanMap?.clear();
    return;
  }
  pruneEntriesBelowMinGen(scopedGens, committedGenMap, committedSpanMap, minGen);
  evictExcessScopedGenerations(preparedMap, scopedGens, committedGenMap, committedSpanMap);
  evictExcessCommittedTokens(preparedMap, scopedGens, committedGenMap, committedSpanMap);
}

export function hydrateGenerationRows(rows, minGen, scopedGens, committedGenMap, committedSpanMap) {
  for (let idx = ZERO; idx < rows.length; idx += ONE) {
    if (!applyHydratedGenerationRow(
      rows[idx], minGen + idx + ONE, scopedGens, committedGenMap, committedSpanMap,
    )) {
      return false;
    }
  }
  return true;
}

export function addTokensToSet(targetSet, tokens) {
  const added = [];
  if (!(targetSet instanceof Set)) return added;
  for (let i = ZERO; i < tokens.length; i += ONE) {
    if (!targetSet.has(tokens[i])) {
      targetSet.add(tokens[i]);
      added.push(tokens[i]);
    }
  }
  return added;
}

export function deleteTokensFromSet(targetSet, tokens) {
  let changed = false;
  if (!Array.isArray(tokens) || !(targetSet instanceof Set)) return false;
  for (let i = ZERO; i < tokens.length; i += ONE) {
    if (targetSet.delete(tokens[i])) changed = true;
  }
  return changed;
}

export {
  MAX_RETAINED_COMMITTED_GENERATIONS,
};
