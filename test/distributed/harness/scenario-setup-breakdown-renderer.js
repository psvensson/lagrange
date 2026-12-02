// Per-phase time breakdown: phase timings come only from observed spans. No run
// records spans today, so no phase value can be admitted; earlier published
// phases were constants or fractions of a total (defect D09).
import {buildExperimentSection, renderClaimPage} from './comparative-landing-tables.js';

function renderScenarioSetupBreakdownSvg(matrix) {
  return renderClaimPage({
    title: 'Per-phase time breakdown',
    subtitle: 'Observed phase spans only; unmeasured or withdrawn spans remain explicit status cells.',
    intro: [],
    sources: matrix.sources,
    withdrawal: matrix.withdrawal,
    sections: [buildExperimentSection(matrix, 'scenario-setup-breakdown', '')],
  }).svg;
}

export {renderScenarioSetupBreakdownSvg};
