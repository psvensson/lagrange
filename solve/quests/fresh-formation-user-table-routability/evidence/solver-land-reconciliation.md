# Solver Landing Reconciliation (`fresh-formation-user-table-routability`)

Commit `abc410395` recorded the verified three-consecutive-run `evidence/receipt.json`
and independent approval (`subagent:166af1e9-cfc7-44a5-b728-c6effd573e68`) at
product candidate `cf96ce115da857f9e4aec9bafd4e48d8a1b6031d` without running
`node scripts/solve.js land`, leaving `solve.js board` reporting `open`
(`attempts=38`).

Local SHA-256 verification against `evidence/receipt.json` on 2026-12-15:

| Artifact | Verified Local SHA-256 | Receipt Match |
| --- | --- | --- |
| `test-output/v046-qual-cf96ce115/fresh-formation/run1.json` (`170,961 ms`) | `4f8fdbd4b46cecea84a4e4eedf2a21f4d02e3df9f75494eb9994ff57325188db` | exact |
| `test-output/v046-qual-cf96ce115/fresh-formation/run2.json` (`171,609 ms`) | `77695243831ab68b483c57e078ab1759c79301279ed60b0c086b525a5fa7f802` | exact |
| `test-output/v046-qual-cf96ce115/fresh-formation/run3.json` (`177,248 ms`) | `742fda94ea5f49a962e6c9828a01475058f51b39270e4c81b6cd431b84f2d0e5` | exact |
| `test/distributed/harness/fresh-formation-routability-predicate.js` | `7cb12b581ef2d3345d5e1bcf4d2f5b8fac2e97d0cdb218f3f2fdc09ac1fd3e79` | exact |
| `test/distributed/config/local-three-node.json` | `3f72bf75fd56210cb3f69704ee15a62a38ebf41d543542cb70d3ddd5e9e51718` | exact |

`node scripts/solve.js probe --id fresh-formation-user-table-routability` measures
`metric=0 target=0 done=true`. This quest-record-only landing reconciles the
Solver lifecycle from `open` to `prepared` without altering `evidence/receipt.json`
or re-attributing measurements away from `cf96ce115`. Publication-receipt closure
from `prepared` to `solved` remains unactivated in Solver v2.
