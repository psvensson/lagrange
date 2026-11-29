---
audience: development
---

# Scenario B readiness review and remaining OLTP work

Reviewed PR #240 at `9798519af93c4f9e16fe27532a5e6e9222863785` on
2026-11-29. This is an implementation proposal and current-source review, not a
claim that Scenario B ran or a new acceptance contract. No cloud resources were
started. The bounded OLTP/measurement repairs are prepared on top of this head;
the full all-system Scenario B implementation is separate follow-up work.

## Current execution boundary

The canonical `benchmark-workload-dispatch.js` refuses Scenario B for every
currently deployed target. Lagrange is blocked by
`missing-compiled-risk-decision-service-journey`; TiDB and PostgreSQL are
unsupported because `comparator-risk-decision-journey-not-implemented`.
All four graph shapes return no executable profile. The real workload driver
only invokes Scenario A. The CLI and campaign manifest have no runnable B
profile, and claim admission currently supports only `THROUGHPUT`, not
`DECISION_THROUGHPUT`. Adding an enum or removing the refusal is insufficient.

The manifest also maps both PostgreSQL deployment configurations to one system
identity and rejects duplicate systems. An all-configuration campaign needs
configuration identity separate from adapter-family identity.

## Advertised configurations and actual missing pieces

| Configuration | Existing reusable deployment | Missing live B path |
| --- | --- | --- |
| Lagrange, 3 nodes | Yes | Compile/install risk services; execute genuine distributed invocation |
| Lagrange, 5 nodes, RF3 | No comparative five-node deployer | Five-node deployment plus the same service journey |
| TiDB + TiKV | Yes | Native SQL reductions and application graph coordinator |
| PostgreSQL single primary + app | Yes | Native SQL reductions and application graph coordinator |
| PostgreSQL primary + two synchronous standbys + app | Yes | Same graph adapter, exact replication/resource evidence |
| PostgreSQL single primary + PL/pgSQL | Reuse PostgreSQL deployment | Register mode, install and invoke real server function |
| PostgreSQL synchronous standbys + PL/pgSQL | Reuse PostgreSQL deployment | Register mode, install and invoke real server function |
| Citus sharded SQL + app | No | Native deployer, distribution layout and graph adapter |
| Citus distributed function | No | Native deployer, colocated tables and actual function invocation |
| Yugabyte YSQL + app | No | Native deployer and graph adapter |
| Yugabyte stored procedure | No | Native deployer and procedure invocation |
| Ignite 3 colocated compute | No | Native deployer, deployed job and partition-target execution |
| PostgreSQL + Valkey synchronous | No | Native topology, verified preload and graph adapter |
| PostgreSQL + Valkey asynchronous | No | Native topology, verified preload and graph adapter |

The PostgreSQL synchronous deployment is streaming replication with
`synchronous_standby_names`; its older target identifier mentions Patroni but
the actual deployer does not start Patroni. Labels must describe execution.

## Older helpers cannot serve as live measurements

`scenario-b-comparators.js` remains a model/helper surface protected by the
canonical dispatch refusal. Its observed helper calls `fn(req)` without awaiting
ordinary asynchronous clients, executes a serial loop but derives duration as
sum of request latencies divided by four, and constructs warmup requests without
executing them. Its movement helper never calls the supplied movement adapter;
it fills fixed latency/convergence values. Adapter presence is converted into
unearned live-wire, movement, resource parity and admission assertions.

These are source findings about future reuse, not proof that currently admitted
Scenario A observations were corrupted. Reuse the real open-loop runner,
complete outcome accounting, measured windows and raw-v2 evidence owners.
The model must not become a fallback when a native adapter is missing.

## Dataset measurement

Executed the real `generateScenarioBRiskDataset({profileId})` and measured
`Buffer.byteLength(JSON.stringify(dataset.tables))`:

| Profile | Event rows | Declared logical bytes | Serialized table JSON bytes |
| --- | ---: | ---: | ---: |
| smoke | 184 | 23,552 | 20,954 |
| risk | 1,472 | 376,832 | 162,265 |
| heavy-correlation | 5,280 | 2,703,360 | 586,330 |

The `byteSize` number is a declared model quantity, not a payload of that size.
The current heavy profile cannot establish the specification's 5-50 MB account
history per active entity. A successor profile needs actual deterministic
content, verified loaded bytes and stable graph branching as history grows.
Serialized JSON size is not an engine's physical storage or scanned-byte metric.

## Shared semantics to retain

The existing Scenario B specification and oracle supply immutable preloaded
histories, integer/fixed-point reducers, four data-dependent shapes, compact final
decisions, per-stage/final digests, and native plus matched-total-resource views.
Keep the oracle outside the implementation being measured. Count external
application coordinators and mandatory database/cache processes in resources.

Both Valkey variants can participate in the static immutable-history workload
after verified preload. Scenario C freshness limitations do not imply that
static B is unavailable. Do not compare cached preaggregates against mandatory
raw-history reduction in other engines: either retain per-request reduction
everywhere or register a separate preaggregation experiment for every engine.

## Implementation sequence

1. Add one live B family to the existing campaign framework: dataset load and
   verification, actual warmup, asynchronous operation adapter, open-loop timing,
   complete terminal outcomes, independent oracle and retained raw evidence.
   Keep workload/configuration/artifact identities explicit.
2. First execute every graph shape through Lagrange's public compiled-service
   journey, TiDB SQL/application composition and both existing PostgreSQL
   deployment shapes. Reuse the service installation/invocation owners exercised
   by `examples/call-binding-account-summary` and `examples/service-data-affinity`.
3. Add PostgreSQL function variants and the missing native deployment/adapter
   families. Share one configuration registry across dispatch, planning,
   deployment and admission; distinguish native capabilities explicitly.
4. Give decision-throughput its own semantic validation in the raw/admission
   owner. A wrong result, missing stage, unresolved request or never-executed
   movement control must not produce a valid observation.
5. Establish warm same-zone baselines, then actual large-history profiles and
   per-shape load curves. Add latency impairment and movement as separately
   measured experiments after the baseline works.

Completion means useful requests through all advertised native configurations,
checked against the independent oracle, with observed windows, complete failures,
resource accounting and retained execution identity. A green model/version CI
job does not establish this claim.

## Remaining OLTP priorities after PR #240

Already in the reviewed head: ordinary participant admission deferred until
manifest freeze; locking-read durable admission retained; prepare evidence in
the decision; redundant coordinator PREPARED write removed; terminal participant
bookkeeping batched; row-key concurrency wired by the production factories;
ROLLING_BACK exempted centrally from expired transaction budgets. Do not repeat
these changes under new names.

The continuation repairs production-default engagement of the existing shared
Raft inbound scheduler. Its native witness changes three host wake acquisitions
to one while preserving delivery and teardown. It still requires the warm GCP
paired experiment before any end-to-end speedup claim.

Next useful research questions:

- Measure remaining critical-path consensus, SQLite persistence, transport and
  event-loop scheduling separately. Coordinator persistence sums overlap COMMIT
  wall time and cannot simply be added to it.
- Consider bounded post-response terminal bookkeeping only after specifying
  durable recovery custody, replay, queue bounds and session teardown. A floating
  background promise is not a correct implementation.
- Reduce repeated per-statement work. Extended PG execution currently computes
  descriptors already retained by the portal, but descriptor construction also
  validates catalog state; a skip requires a sound freshness/error contract.
- Benchmark sharing the existing AST copier between the parser memo and engine
  parse cache on actual Scenario A statements. Preserve mutation isolation,
  parameter mapping and template identity; generic AST semantics require care.
- Reduce conflict/retry waste with the existing admission owner. More workers
  or suppressed backoff alone do not establish useful committed throughput.

Parameterized SQL is already cached before binding, structural planning already
has templates, and participant BEGIN is already deduplicated. A fresh resolver
allocation found in a fallback helper is not on the production PG path.
