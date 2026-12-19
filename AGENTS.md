---
audience: agent
requires:
  - docs/steering/rules.md
  - docs/steering/router.md
---

# AGENTS

1. Read this file, then the cross-cutting [rules](docs/steering/rules.md).
2. Use the [router](docs/steering/router.md) to read the owners your change
   touches. Their documents hold the detail.
3. [Check your checkout and assignment](docs/development/solver-runbook.md#check-the-checkout-and-assignment)
   when starting or resuming. Record the rule-set revision, source commit and
   relevant instruction sources in the existing work record. Reconcile older
   handoffs with current owners before editing.

Use the [workflow](docs/steering/workflow-guidelines/solver-quests.md#choosing-the-unit)
to choose bounded direct work or a Quest before changing behavior or proof
meaning. This includes optimizations, filters, caches and defaults. Name the
affected decision and its production or proof path. Keep unrelated work
isolated and review the complete candidate. Solver collects all changes and
never pushes.

[Targeted tests, gate preview and recovery](docs/development/solver-runbook.md#test-a-change-and-publish-safely)
are in the runbook. Keep [repair, service and release claims separate](test/guidelines/release-gate.md#separate-acceptance-claims).
[Publish within existing authority](docs/steering/workflow-guidelines/solver-quests.md#publication-authority)
with `npm run publish` or the eligible [documentation-only PR route](docs/development/solver-runbook.md#documentation-only-publication).

Use `npm run commands` for project commands and `node scripts/solve.js board`
for open work. Search the [tools index](docs/steering/generated/tools-index.md)
before inventing an operational or proof command.

Ratchet baselines are one-way. Fix, de-export, extract or simplify rather than
raising them, and tighten a baseline when its checker prints the hint.
