// Accessible, light/dark-readable SVG renderers shared by all comparative
// benchmark pages and the reader-first overview chart.
// - Every SVG carries role="img", aria-labelledby, <title>, <desc>, high-contrast
//   light/dark CSS (@media (prefers-color-scheme: dark)), explicit units and legend.
// - Never draws fabricated bars, fake series, or numeric 0 for missing metrics.
import {CLAIM_CELL_STATUS} from './benchmark-claim-admission.js';
import {HEADLINE_STATE} from './comparative-headline-view-model.js';

const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const numberIsFinite = Number.isFinite;
const numberToFixed = Function.call.bind(Number.prototype.toFixed);

const NON_NUMERIC_STATUSES = Object.freeze(Object.values(CLAIM_CELL_STATUS));

const STATUS_CLASS = Object.freeze({
  [CLAIM_CELL_STATUS.VALID_OBSERVED]: 'st-valid',
  [CLAIM_CELL_STATUS.PRODUCT_FAILURE]: 'st-failure',
  [CLAIM_CELL_STATUS.INVALID_MEASUREMENT]: 'st-invalid',
  [CLAIM_CELL_STATUS.BLOCKED]: 'st-blocked',
  [CLAIM_CELL_STATUS.UNSUPPORTED]: 'st-unsupported',
  [CLAIM_CELL_STATUS.NOT_MEASURED]: 'st-not-measured',
});

const LABEL_WIDTH = 470;
const CELL_WIDTH = 185;
const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 84;
const SECTION_GAP = 30;
const PAD = 20;
const OVERVIEW_WIDTH = 1240;
const BAR_TRACK_WIDTH = 340;
const BAR_LABEL_X = 36;
const BAR_TRACK_X = 370;
const BAR_VALUE_X = BAR_TRACK_X + BAR_TRACK_WIDTH + 14;
const THROUGHPUT_ROW_STEP = 48;
const LATENCY_ROW_STEP = 44;

const THEME_CSS =
  ':root{' +
  '--bg:#ffffff;--card:#f8fafc;--border:#cbd5e1;--track:#e2e8f0;' +
  '--fg:#0f172a;--fg2:#334155;--muted:#475569;--warn-bg:#fffbeb;--warn-bd:#d97706;--warn-fg:#92400e;' +
  '--bar-lagrange:#1d4ed8;--bar-tidb:#0f766e;--bar-pg-ha:#6d28d9;--bar-pg-single:#b45309;' +
  '--bar-other:#475569;--bar-miss-stroke:#c2410c;' +
  '--st-valid:#15803d;--st-failure:#c2410c;--st-invalid:#b91c1c;--st-blocked:#6d28d9;' +
  '--st-unsupported:#475569;--st-not-measured:#475569}' +
  '@media(prefers-color-scheme:dark){:root{' +
  '--bg:#0d1117;--card:#161b22;--border:#30363d;--track:#21262d;' +
  '--fg:#f0f6fc;--fg2:#c9d1d9;--muted:#9eaab8;--warn-bg:#2d1f06;--warn-bd:#f0883e;--warn-fg:#ffd28e;' +
  '--bar-lagrange:#58a6ff;--bar-tidb:#2dd4bf;--bar-pg-ha:#bc8cff;--bar-pg-single:#f2cc60;' +
  '--bar-other:#94a3b8;--bar-miss-stroke:#f0883e;' +
  '--st-valid:#3fb950;--st-failure:#ffa657;--st-invalid:#ff7b72;--st-blocked:#d2a8ff;' +
  '--st-unsupported:#a5b4c4;--st-not-measured:#a5b4c4}}' +
  '.bg{fill:var(--bg)}.card{fill:var(--card);stroke:var(--border);stroke-width:1}' +
  '.warn{fill:var(--warn-bg);stroke:var(--warn-bd);stroke-width:1.2}' +
  '.warn-tx{fill:var(--warn-fg)}.fg{fill:var(--fg)}.fg2{fill:var(--fg2)}.muted{fill:var(--muted)}' +
  '.track{fill:var(--track)}' +
  '.st-valid{color:var(--st-valid);fill:var(--st-valid);stroke:var(--st-valid)}' +
  '.st-failure{color:var(--st-failure);fill:var(--st-failure);stroke:var(--st-failure)}' +
  '.st-invalid{color:var(--st-invalid);fill:var(--st-invalid);stroke:var(--st-invalid)}' +
  '.st-blocked{color:var(--st-blocked);fill:var(--st-blocked);stroke:var(--st-blocked)}' +
  '.st-unsupported{color:var(--st-unsupported);fill:var(--st-unsupported);stroke:var(--st-unsupported)}' +
  '.st-not-measured{color:var(--st-not-measured);fill:var(--st-not-measured);stroke:var(--st-not-measured)}' +
  '.pill{fill-opacity:0.14;stroke-width:1}.bar-lagrange{fill:var(--bar-lagrange)}' +
  '.bar-tidb{fill:var(--bar-tidb)}.bar-pg-ha{fill:var(--bar-pg-ha)}' +
  '.bar-pg-single{fill:var(--bar-pg-single)}.bar-other{fill:var(--bar-other)}' +
  '.bar-miss{fill-opacity:0.22;stroke:var(--bar-miss-stroke);stroke-dasharray:4 2;stroke-width:1.5}';

function escapeXml(value) {
  const xmlMap = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;'};
  return stringReplace(String(value ?? ''), /[&<>"']/gu, (c) => xmlMap[c]);
}

function truncateText(text, maxLen) {
  const s = String(text ?? '');
  return s.length > maxLen ? `${stringSlice(s, 0, maxLen - 3)}...` : s;
}

/**
 * Format an observed number. A status word passes through; a missing value is
 * rendered as `not-measured`, never as 0.
 * @param {number|string|null|undefined} value
 * @param {number} digits
 * @return {string}
 */
function formatNum(value, digits = 2) {
  if (typeof value === 'number' && numberIsFinite(value)) return numberToFixed(value, digits);
  if (typeof value === 'string' && arrayIncludes(NON_NUMERIC_STATUSES, value)) return value;
  return CLAIM_CELL_STATUS.NOT_MEASURED;
}

function barClassForTarget(targetId) {
  if (stringStartsWith(String(targetId || ''), 'lagrange')) return 'bar-lagrange';
  if (targetId === 'tidb-tikv') return 'bar-tidb';
  if (targetId === 'pg-patroni-sync-ha-rf3' || targetId === 'pg-plpgsql-sync-ha-rf3') {
    return 'bar-pg-ha';
  }
  if (targetId === 'pg-single-primary' || targetId === 'pg-plpgsql-single-primary') {
    return 'bar-pg-single';
  }
  return 'bar-other';
}

function statusClassFor(status) {
  return Object.hasOwn(STATUS_CLASS, status) ? STATUS_CLASS[status] : 'st-not-measured';
}

function cellTitle(cell) {
  const reasons = cell.reasons.length > 0 ? `: ${arrayJoin(cell.reasons, ', ')}` : '';
  return `${cell.claimKey} ${cell.status}${reasons}`;
}

function cellBadgeText(cell) {
  const runs = cell.metrics ? cell.metrics.runs : null;
  const t = runs && runs[0] ? runs[0].timingsSec : null;
  if (cell.status === CLAIM_CELL_STATUS.VALID_OBSERVED && t &&
      typeof t.totalScenarioSec === 'number' && typeof t.workloadDrainSec === 'number') {
    return `${formatNum(t.totalScenarioSec)}s total (${formatNum(t.workloadDrainSec)}s wl)`;
  }
  const a = cell.metrics ? cell.metrics.accounting : null;
  if (cell.status === CLAIM_CELL_STATUS.VALID_OBSERVED && a) {
    return `${cell.status} (${a.committed}/${a.offered})`;
  }
  return cell.status;
}

function renderSvgCell(cell, x, y) {
  const cls = statusClassFor(cell.status);
  return `<g><title>${escapeXml(cellTitle(cell))}</title>` +
    `<rect x="${x + 2}" y="${y + 3}" width="${CELL_WIDTH - 4}" height="${ROW_HEIGHT - 6}" ` +
    `rx="4" class="pill ${cls}"/>` +
    `<text x="${x + CELL_WIDTH / 2}" y="${y + ROW_HEIGHT / 2 + 4}" text-anchor="middle" ` +
    `font-size="11" class="${cls}" stroke="none">${escapeXml(cellBadgeText(cell))}</text></g>`;
}

function renderSvgSection(section, top, labelWidth = LABEL_WIDTH) {
  const parts = [
    `<text x="${PAD}" y="${top + 18}" font-size="14" font-weight="600" class="fg">` +
      `${escapeXml(section.heading)}</text>`,
  ];
  section.columns.forEach((col, i) => {
    parts.push(
      `<text x="${PAD + labelWidth + i * CELL_WIDTH + CELL_WIDTH / 2}" ` +
      `y="${top + 40}" text-anchor="middle" font-size="11" font-weight="600" class="fg2">` +
      `${escapeXml(col.label)}</text>`,
    );
  });
  section.rows.forEach((row, r) => {
    const y = top + 48 + r * ROW_HEIGHT;
    parts.push(
      `<text x="${PAD}" y="${y + ROW_HEIGHT / 2 + 4}" font-size="11" class="fg">` +
      `${escapeXml(truncateText(row.label, 68))}</text>`,
    );
    section.columns.forEach((col, i) => {
      const cell = row.cells[col.key];
      if (!cell) throw new Error(`${row.label}/${col.key}: no admission cell`);
      parts.push(renderSvgCell(cell, PAD + labelWidth + i * CELL_WIDTH, y));
    });
  });
  return {svg: arrayJoin(parts, ''), height: 48 + section.rows.length * ROW_HEIGHT + SECTION_GAP};
}

function renderStatusLegendRow(y) {
  return arrayJoin(arrayMap(NON_NUMERIC_STATUSES, (status, i) => {
    const x = PAD + i * 165;
    const cls = statusClassFor(status);
    return `<circle cx="${x + 5}" cy="${y - 4}" r="4" class="${cls}" stroke="none"/>` +
      `<text x="${x + 14}" y="${y}" font-size="11" class="${cls}" stroke="none">` +
      `${escapeXml(status)}</text>`;
  }), '');
}

function wrapAccessibleSvg({width, height, title, desc, body}) {
  return '<svg xmlns="http://www.w3.org/2000/svg" role="img" ' +
    `aria-labelledby="svg-title svg-desc" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}" ` +
    'font-family="-apple-system, BlinkMacSystemFont, \'Segoe UI\', Helvetica, Arial, sans-serif">' +
    `<title id="svg-title">${escapeXml(title)}</title>` +
    `<desc id="svg-desc">${escapeXml(desc)}</desc>` +
    `<style>${THEME_CSS}</style>` +
    '<rect width="100%" height="100%" class="bg"/>' +
    `${body}</svg>\n`;
}

/**
 * Render a page's sections as an accessible, light/dark-readable SVG status grid.
 * @param {{title: string, subtitle?: string, sections: Array<Object>}} page
 * @return {string}
 */
function renderStatusGridSvg(page) {
  const maxColumns = Math.max(1, ...arrayMap(page.sections, (s) => s.columns.length));
  const width = Math.max(1040, PAD * 2 + LABEL_WIDTH + maxColumns * CELL_WIDTH);
  let top = HEADER_HEIGHT;
  const bodies = [];
  for (const section of page.sections) {
    const rendered = renderSvgSection(section, top);
    bodies.push(rendered.svg);
    top += rendered.height;
  }
  const subtitle = page.subtitle ||
    'Admission status grid derived strictly from raw observations and the invalidation ledger.';
  const header =
    `<text x="${PAD}" y="28" font-size="18" font-weight="700" class="fg">` +
      `${escapeXml(page.title)}</text>` +
    `<text x="${PAD}" y="46" font-size="11" class="muted">${escapeXml(subtitle)}</text>` +
    renderStatusLegendRow(68);
  return wrapAccessibleSvg({
    width,
    height: top,
    title: page.title,
    desc: `${page.title}: ${subtitle}`,
    body: `${header}${arrayJoin(bodies, '')}`,
  });
}

function renderEmptyScenarioCard(scenario, top) {
  const rows = scenario.emptyStatusRows || [];
  const cardHeight = 86 + rows.length * 24;
  const parts = [
    `<rect x="${PAD}" y="${top}" width="${OVERVIEW_WIDTH - PAD * 2}" height="${cardHeight}" ` +
      'rx="8" class="card"/>',
    `<text x="${PAD + 16}" y="${top + 26}" font-size="15" font-weight="700" class="fg">` +
      `${escapeXml(scenario.label)} - No admitted comparable capacity cohort yet</text>`,
    `<text x="${PAD + 16}" y="${top + 46}" font-size="11" class="muted">` +
      'No paired capacity cohort has passed claim admission and cross-arm comparability. ' +
      'Zero fabricated bars or synthetic ratios are drawn.</text>',
  ];
  rows.forEach((row, idx) => {
    const y = top + 72 + idx * 24;
    const cls = statusClassFor(row.cellStatus);
    parts.push(
      `<text x="${PAD + 16}" y="${y}" font-size="11" class="fg">` +
        `${escapeXml(`${row.label} [${row.availabilityScopeLabel}]`)}</text>`,
      `<rect x="680" y="${y - 13}" width="190" height="18" rx="4" class="pill ${cls}"/>`,
      `<text x="775" y="${y}" text-anchor="middle" font-size="10.5" class="${cls}" stroke="none">` +
        `${escapeXml(row.cellStatus)}</text>`,
      `<text x="886" y="${y}" font-size="10.5" class="muted">` +
        'No admitted comparable cohort</text>',
    );
  });
  return {svg: arrayJoin(parts, ''), height: cardHeight + 16};
}

function throughputValueForBar(arm) {
  if (arm.sustainableThroughput && numberIsFinite(arm.sustainableThroughput.median)) {
    return arm.sustainableThroughput.median;
  }
  const obs = arm.observedAtMatchedRate;
  return obs && obs.committedPerSec && numberIsFinite(obs.committedPerSec.median) ?
    obs.committedPerSec.median : null;
}

function findComparatorRatio(comparisons, targetId, ratioKey) {
  const match = arrayFind(comparisons || [], (c) => c.comparatorTargetId === targetId);
  return match ? match[ratioKey] : null;
}

function formatRatioBadge(ratioObj, prefix) {
  if (!ratioObj) return '';
  if (ratioObj.status === 'available') {
    const qual = ratioObj.boundQualification ? ` [${ratioObj.boundQualification}]` : '';
    return `${prefix}: ${ratioObj.display}${qual}`;
  }
  return `${prefix}: unavailable (${ratioObj.reason})`;
}

function formatDispersionNote(dist) {
  if (!dist) return 'no samples';
  const iqrPart = dist.iqr !== null ? ` | IQR ${formatNum(dist.iqr)}` : '';
  return `min ${formatNum(dist.min)} - max ${formatNum(dist.max)}${iqrPart} | ` +
    `n=${dist.nRuns} (${dist.committedTotal} commits)`;
}

function formatThroughputValueLabel(arm, val) {
  if (arm.capacityBoundKind === HEADLINE_STATE.NO_ELIGIBLE_RATE) {
    return `No SLO-eligible rate (obs ${formatNum(val)} ${arm.unit})`;
  }
  if (arm.capacityBoundKind === HEADLINE_STATE.SLO_NOT_PREREGISTERED) {
    return `SLO not preregistered (obs ${formatNum(val)} ${arm.unit})`;
  }
  if (arm.capacityBoundKind === HEADLINE_STATE.LOWER_BOUND) {
    return `>= ${formatNum(val)} ${arm.unit} (lower bound)`;
  }
  return `${formatNum(val)} ${arm.unit} (${arm.capacityBoundKind})`;
}

function isDashedThroughputBar(boundKind) {
  return boundKind === HEADLINE_STATE.NO_ELIGIBLE_RATE ||
    boundKind === HEADLINE_STATE.SLO_NOT_PREREGISTERED;
}

function renderThroughputBarRow({arm, maxVal, y, comparisons, isPrimary}) {
  const val = throughputValueForBar(arm);
  const ratio = isPrimary ?
    null : findComparatorRatio(comparisons, arm.targetId, 'sustainableThroughputRatio');
  const barWidth = val !== null && maxVal > 0 ?
    Math.max(4, Math.round((val / maxVal) * BAR_TRACK_WIDTH)) : 0;
  const barCls = `${barClassForTarget(arm.targetId)}` +
    `${isDashedThroughputBar(arm.capacityBoundKind) ? ' bar-miss' : ''}`;
  const valLabel = formatThroughputValueLabel(arm, val);
  const ratioLine = isPrimary ? 'Baseline (Lagrange)' : formatRatioBadge(ratio, 'L/C');
  const dist = arm.sustainableThroughput ||
    (arm.observedAtMatchedRate ? arm.observedAtMatchedRate.committedPerSec : null);
  return `<text x="${BAR_LABEL_X}" y="${y + 13}" font-size="11" font-weight="600" class="fg">` +
    `${escapeXml(truncateText(arm.label, 52))}</text>` +
    `<text x="${BAR_LABEL_X}" y="${y + 28}" font-size="10" class="muted">` +
    `${escapeXml(`[${arm.availabilityScopeLabel}]`)}</text>` +
    `<rect x="${BAR_TRACK_X}" y="${y}" width="${BAR_TRACK_WIDTH}" height="18" rx="4" class="track"/>` +
    (barWidth > 0 ?
      `<rect x="${BAR_TRACK_X}" y="${y}" width="${barWidth}" height="18" rx="4" class="${barCls}"/>` :
      '') +
    `<text x="${BAR_TRACK_X}" y="${y + 30}" font-size="10" class="muted">` +
      `${escapeXml(formatDispersionNote(dist))}</text>` +
    `<text x="${BAR_VALUE_X}" y="${y + 13}" font-size="11" class="fg">` +
      `${escapeXml(valLabel)}</text>` +
    `<text x="${BAR_VALUE_X}" y="${y + 28}" font-size="10" class="${isPrimary ? 'muted' : 'fg2'}">` +
      `${escapeXml(ratioLine)}</text>`;
}

function extractLatencyTriple(arm) {
  const obs = arm.observedAtMatchedRate;
  if (!obs) return {p50: null, p95: null, p99: null, reason: 'missing_p99'};
  return {
    p50: obs.p50Ms ? obs.p50Ms.median : null,
    p95: obs.p95Ms ? obs.p95Ms.median : null,
    p99: obs.p99Qualified && obs.p99Ms ? obs.p99Ms.median : null,
    reason: obs.p99UnqualifiedReason || 'tail_unqualified',
  };
}

function formatLatencySamplesNote(obs) {
  if (!obs) return 'no samples';
  return `n=${obs.nRuns} runs (${obs.committedTotal} commits)`;
}

function renderLatencyBarRow({arm, maxP95, y, comparisons, isPrimary}) {
  const {p50, p95, p99, reason} = extractLatencyTriple(arm);
  const barWidth = p95 !== null && maxP95 > 0 ?
    Math.max(4, Math.round((p95 / maxP95) * BAR_TRACK_WIDTH)) : 0;
  const ratio = isPrimary ? null : findComparatorRatio(comparisons, arm.targetId, 'p95LatencyRatio');
  const ratioLine = isPrimary ? 'Baseline (Lagrange)' : formatRatioBadge(ratio, 'C/L p95');
  const p99Text = p99 !== null ?
    ` / p99 ${formatNum(p99)} ms` : ` / p99 unqualified (${reason})`;
  const valueLine = `p50 ${formatNum(p50)} / p95 ${formatNum(p95)} ms${p99Text}`;
  return `<text x="${BAR_LABEL_X}" y="${y + 13}" font-size="11" class="fg">` +
    `${escapeXml(truncateText(arm.label, 52))}</text>` +
    `<text x="${BAR_LABEL_X}" y="${y + 27}" font-size="10" class="muted">` +
    `${escapeXml(`[${arm.availabilityScopeLabel}]`)}</text>` +
    `<rect x="${BAR_TRACK_X}" y="${y}" width="${BAR_TRACK_WIDTH}" height="16" rx="4" class="track"/>` +
    (barWidth > 0 ?
      `<rect x="${BAR_TRACK_X}" y="${y}" width="${barWidth}" height="16" rx="4" ` +
        `class="${barClassForTarget(arm.targetId)}"/>` : '') +
    `<text x="${BAR_TRACK_X}" y="${y + 28}" font-size="10" class="muted">` +
      `${escapeXml(formatLatencySamplesNote(arm.observedAtMatchedRate))}</text>` +
    `<text x="${BAR_VALUE_X}" y="${y + 13}" font-size="10.5" class="fg">` +
      `${escapeXml(valueLine)}</text>` +
    `<text x="${BAR_VALUE_X}" y="${y + 27}" font-size="10" class="${isPrimary ? 'muted' : 'fg2'}">` +
      `${escapeXml(ratioLine)}</text>`;
}

function formatScenarioBTelemetryLine(arms) {
  const segments = arrayMap(arms, (arm) => {
    const tel = arm.observedAtMatchedRate ? arm.observedAtMatchedRate.scenarioBTelemetry : null;
    const wire = tel && tel.wireBytesPerDecision ?
      `${formatNum(tel.wireBytesPerDecision.median, 1)} B/dec` : 'wire not-measured';
    const cost = tel && tel.costPerMillionDecisionsUsd ?
      `$${formatNum(tel.costPerMillionDecisionsUsd.median, 2)}/1M` : 'cost not-measured';
    const par = tel && tel.observedMaxParallelism !== null ?
      `par=${tel.observedMaxParallelism}` : 'par=not-measured';
    return `${truncateText(arm.targetId, 24)}: ${wire}, ${par}, ${cost}`;
  });
  return `Scenario B wire/parallelism/cost: ${arrayJoin(segments, ' | ')}`;
}

function formatSloHeaderCaption(scenario) {
  const slo = scenario.slo;
  const sloText = slo ?
    `SLO: p99 <= ${slo.p99Ms} ms, err <= ${slo.maxErrorRate}` : 'SLO: not preregistered';
  return `Cohort ${scenario.cohort.campaignId} (${scenario.cohort.profileId}) | ` +
    `${sloText} | Estimator: paired-cohort-median | > 1.0x favors Lagrange`;
}

function maxArmP95(arms) {
  return Math.max(0, ...arrayMap(arms, (a) => {
    const obs = a.observedAtMatchedRate;
    return obs && obs.p95Ms ? obs.p95Ms.median || 0 : 0;
  }));
}

function renderPopulatedScenarioCard(scenario, top) {
  const arms = scenario.arms || [];
  const primaryTargetId = scenario.lagrangeArm ? scenario.lagrangeArm.targetId : null;
  const isScenarioB = scenario.scenarioKey === 'scenarioB';
  const tpBlockHeight = 28 + arms.length * THROUGHPUT_ROW_STEP;
  const latBlockHeight = 28 + arms.length * LATENCY_ROW_STEP;
  const extraBHeight = isScenarioB ? 24 : 0;
  const cardHeight = 68 + tpBlockHeight + latBlockHeight + extraBHeight + 12;
  const maxTp = Math.max(0, ...arrayMap(arms, (a) => throughputValueForBar(a) || 0));
  const maxP95 = maxArmP95(arms);
  const parts = [
    `<rect x="${PAD}" y="${top}" width="${OVERVIEW_WIDTH - PAD * 2}" height="${cardHeight}" ` +
      'rx="8" class="card"/>',
    `<text x="${PAD + 16}" y="${top + 24}" font-size="15" font-weight="700" class="fg">` +
      `${escapeXml(scenario.label)}</text>`,
    `<text x="${PAD + 16}" y="${top + 42}" font-size="10.5" class="muted">` +
      `${escapeXml(formatSloHeaderCaption(scenario))}</text>`,
    `<text x="${BAR_LABEL_X}" y="${top + 64}" font-size="11.5" font-weight="600" class="fg2">` +
      `Sustainable / Observed Throughput (${escapeXml(scenario.unit)}, higher is better, L/C)</text>`,
  ];
  let cursor = top + 74;
  for (const arm of arms) {
    parts.push(renderThroughputBarRow({
      arm, maxVal: maxTp, y: cursor, comparisons: scenario.comparisons,
      isPrimary: arm.targetId === primaryTargetId,
    }));
    cursor += THROUGHPUT_ROW_STEP;
  }
  const matchedRate = scenario.matchedRatePerSec ?? (arms[0] ? arms[0].matchedRatePerSec : null);
  parts.push(
    `<text x="${BAR_LABEL_X}" y="${cursor + 12}" font-size="11.5" font-weight="600" class="fg2">` +
      `Queue-Inclusive Latency at matched ${escapeXml(matchedRate ?? '-')}/s offered (ms, lower is better, C/L)</text>`,
  );
  cursor += 24;
  for (const arm of arms) {
    parts.push(renderLatencyBarRow({
      arm, maxP95, y: cursor, comparisons: scenario.comparisons,
      isPrimary: arm.targetId === primaryTargetId,
    }));
    cursor += LATENCY_ROW_STEP;
  }
  if (isScenarioB) {
    parts.push(
      `<text x="${BAR_LABEL_X}" y="${cursor + 14}" font-size="10.5" class="muted">` +
        `${escapeXml(truncateText(formatScenarioBTelemetryLine(arms), 175))}</text>`,
    );
  }
  return {svg: arrayJoin(parts, ''), height: cardHeight + 16};
}

function renderScenarioCard(scenario, top) {
  return scenario.state === HEADLINE_STATE.NO_COMPARABLE_COHORT ?
    renderEmptyScenarioCard(scenario, top) :
    renderPopulatedScenarioCard(scenario, top);
}

function renderCohortNotices(viewModel, top) {
  const notices = [];
  if (viewModel.scenarioA.cohortNotice) notices.push(viewModel.scenarioA.cohortNotice);
  if (viewModel.scenarioB.cohortNotice) notices.push(viewModel.scenarioB.cohortNotice);
  if (notices.length === 0) return {svg: '', height: 0};
  const h = 24 + notices.length * 18;
  const lines = arrayMap(notices, (note, idx) =>
    `<text x="${PAD + 14}" y="${top + 20 + idx * 18}" font-size="11" font-weight="600" ` +
    `class="warn-tx">${escapeXml(truncateText(note, 148))}</text>`);
  return {
    svg: `<rect x="${PAD}" y="${top}" width="${OVERVIEW_WIDTH - PAD * 2}" height="${h}" ` +
      `rx="6" class="warn"/>${arrayJoin(lines, '')}`,
    height: h + 14,
  };
}

/**
 * Render the reader-first comparative overview SVG driven by the shared
 * headline view model, followed by the full admission status grid.
 * @param {{title: string, sections: Array<Object>}} page
 * @param {Object} viewModel
 * @return {string}
 */
function renderComparativeOverviewSvg(page, viewModel) {
  const scope = viewModel.scope;
  const counts = scope.statusCounts;
  const latestAt = scope.latestObservedAt || 'none';
  const scopeLine = `Latest observed: ${latestAt} | Comparable capacity cohorts: ` +
    `${scope.comparableCohortCount} | Smoke valid-observed: ${counts.smokeValid}/${counts.smokeTotal} ` +
    '| Direction: > 1.0x favors Lagrange (L/C throughput, C/L latency & wire bytes)';
  const parts = [
    `<text x="${PAD}" y="28" font-size="18" font-weight="700" class="fg">` +
      `${escapeXml(page.title)}</text>`,
    `<text x="${PAD}" y="46" font-size="11" class="muted">${escapeXml(scopeLine)}</text>`,
  ];
  let top = 62;
  const noticeBlock = renderCohortNotices(viewModel, top);
  parts.push(noticeBlock.svg);
  top += noticeBlock.height;
  for (const scenario of [viewModel.scenarioA, viewModel.scenarioB]) {
    const card = renderScenarioCard(scenario, top);
    parts.push(card.svg);
    top += card.height;
  }
  parts.push(renderStatusLegendRow(top + 14));
  top += 30;
  for (const section of page.sections) {
    const rendered = renderSvgSection(section, top);
    parts.push(rendered.svg);
    top += rendered.height;
  }
  const desc = `Reader-first comparative benchmark overview: ${scopeLine}`;
  return wrapAccessibleSvg({
    width: OVERVIEW_WIDTH,
    height: top,
    title: page.title,
    desc,
    body: arrayJoin(parts, ''),
  });
}

export {
  escapeXml,
  formatNum,
  renderComparativeOverviewSvg,
  renderStatusGridSvg,
};
