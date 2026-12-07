// Minimal valid impact-contract registry fixture shared by selection and
// delta-continuation tests, using a sentinel path no test changes.
export const SENTINEL_TEST = 'test/sentinel/registry.test.js';
export const SENTINEL_REGISTRY = Object.freeze({
  schemaVersion: 2,
  id: 'impact-contracts',
  contracts: {
    sentinel: {description: 'sentinel', owners: ['src/sentinel/'], tests: [SENTINEL_TEST]},
  },
  coupledPairs: {
    sentinel: {
      description: 'sentinel',
      contract: 'sentinel',
      endpoints: [
        {id: 'a', owners: ['src/sentinel/a.js']},
        {id: 'b', owners: ['src/sentinel/b.js']},
      ],
      witnessTests: [SENTINEL_TEST],
    },
  },
});
