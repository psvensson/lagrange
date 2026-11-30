# lagrange-node Helm chart

Deploys a Lagrange cluster: **1 seed node + N joiners** (default N=2 -> a
3-node cluster). Experimental alpha software under active development.

- **Chart and default image version**: `0.4.2`, from `Chart.yaml`
- **Source package version**: `0.4.2`, from the repository `package.json`

These checked-in versions do not establish which image tags are currently
available in a registry. Select and verify the intended image before deploying.

```sh
helm install lagrange charts/lagrange-node \
  --set joiners.replicas=2
```

The default `image.repository` (`docker.io/psvensson/lagrange`) is the
published release image on
[Docker Hub](https://hub.docker.com/r/psvensson/lagrange).
For local or custom builds, build and push your own image and pass
`--set image.repository=<your-registry>/lagrange --set image.tag=<tag>`.

For the complete guide on Kubernetes deployment and cloud benchmark automation, see
[Kubernetes Deployment and Cloud Benchmarks Guide](../../docs/kubernetes-and-cloud-benchmarks.md).

## Shape and why

- **Two StatefulSets (seed + joiners), not one.** The node entrypoint has
  distinct seed/joiner startup branches (seed = no `SEED_NODE_ADDRESS`, no
  self-seed guard), and the runtime image is distroless (no shell), so
  ordinal-based "pod-0 is the seed" logic cannot run in-container.
- **Name-first addressing.** Every pod registers (`NODE_ADDRESS`) and
  advertises (`NODE_ADVERTISED_WS_ADDRESS`) its stable headless-service DNS
  name, and binds wide (`TRANSPORT_WS_HOST=0.0.0.0`). Peers re-resolve the
  name on reconnect, so nodes survive pod restarts that change the pod IP.
- **Durable identity.** `NODE_ID` is not set: join admission requires a UUID,
  so the runtime mints one on first boot and restores it from the data
  directory (the durable boot-incarnation store) on restart. Identity rides the PVC.
- **Host identity.** Every pod declares `NODE_HOST_ID` as the Kubernetes node
  it is scheduled on (downward API `spec.nodeName`). The runtime requires it
  and refuses to start without it; replica placement spreads across distinct
  hosts, never inferring one from a node id. A rescheduled pod re-declares its
  host at its next start. `NODE_HOST_ID` is reserved: `node.extraEnv` cannot
  set it. On a rolling upgrade from a chart without host identity, a pod not
  yet restarted keeps a membership record without a host (`HOST_UNDECLARED`)
  and is not a placement target until it restarts with the new template.
- **Upgrades across a cluster format revision.** An image of another cluster
  format revision never reopens the release's PVCs: the seed refuses its
  retained founding (`ORIGINAL_ALLOCATION_FOUNDING_LAYOUT_UNSUPPORTED`) and a
  joining pod is refused `OUTSIDE_SUPPORT_ENVELOPE`. There is no in-place
  `helm upgrade` or rollback across a revision: export the data, uninstall the
  release, delete its PVCs, install the new release and reload (the
  re-founding procedure in `docs/operations-readiness.md`).
- **Ports**: REST `node.restPort` (default 8080), admin WS restPort+1, and
  transport WS restPort+2. Set `admin.websocketPort` or `node.wsPort` to
  override either derived WS port. Admin WS remains pod-local on loopback;
  it is absent from Services and container-port declarations. The pgwire SQL
  endpoint is a managed service started on demand; no 5432 boot listener.
- **Probes**: process liveness `/livez`, readiness `/readyz` on the REST port.
  `/health` remains a compatibility endpoint and is not an orchestrator
  readiness or liveness signal.
- **Admin exposure**: none. The chart enforces loopback binding and rejects
  wildcard/insecure values, including `node.extraEnv` overrides. External
  admin access remains unsupported until an authenticated proxy or runtime
  handshake is designed and tested.
- **Storage**: one PVC per pod mounted at `/data`, passed as `--data-dir`.

## Key values

| Value | Default | Meaning |
| --- | --- | --- |
| `joiners.replicas` | `2` | Non-seed nodes; cluster size = this + 1 |
| `image.repository` / `image.tag` | `docker.io/psvensson/lagrange` / appVersion | Runtime image |
| `node.restPort` | `8080` | REST base port; admin WS = +1 and transport WS = +2 by default |
| `admin.websocketPort` / `node.wsPort` | derived | Optional individual admin/transport WS overrides |
| `node.maxOldSpaceSizeMb` | `1536` | V8 heap cap; keep under the memory limit |
| `admin.websocketHost` / `admin.allowInsecureExternalBind` | `127.0.0.1` / `false` | Fixed pod-local admin posture; insecure overrides fail rendering |
| `node.extraEnv` | `[]` | Extra env (server credentials use `PGWIRE_AUTH_USER`, `PGWIRE_AUTH_PASSWORD`, and `PGWIRE_AUTH_DATABASE`); `NODE_HOST_ID` and the listener/admin names are reserved |
| `persistence.size` | `10Gi` | Per-pod volume |
| `resources` | 1 CPU / 2Gi | Per-pod resources |

## Deploying Services to the Cluster

The chart creates REST and transport Services. It does **not** start or expose
PostgreSQL wire automatically: `templates/service.yaml` publishes only the REST
port. A command forwarding `5432` from that Service cannot work.

First provision server credentials through `node.extraEnv` (prefer Kubernetes
Secret references) using `PGWIRE_AUTH_USER`, `PGWIRE_AUTH_PASSWORD`, and
`PGWIRE_AUTH_DATABASE`. The client variables `PGUSER` and `PGPASSWORD` do not
configure the server. Activate `sys-postgres-wire` through its scale owner,
wait for a healthy `service_endpoints` row, and identify the pod and actual port
hosting that listener. The activation and discovery contract is described in
[Service Deployment Guide](../../docs/service-deployment-guide.md).

REST can be forwarded from the chart's Service:

```sh
kubectl port-forward svc/lagrange-lagrange-node 8080:8080
```

In a separate terminal, forward the **observed** listener pod and port (replace
the shell variables with values from service discovery):

```sh
kubectl port-forward "pod/$PGWIRE_POD" "15432:$PGWIRE_PORT"
```

Use matching client credentials and the actual database, then generate, build,
publish, and deploy the service from its project directory:

```sh
export PGHOST=127.0.0.1
export PGPORT=15432
export PGUSER="$LAGRANGE_DATABASE_USER"
export PGPASSWORD="$LAGRANGE_DATABASE_PASSWORD"
export PGDATABASE="$LAGRANGE_DATABASE_NAME"

npx lagrange service generate .
npx lagrange service build "$PWD"
npx lagrange service publish .
npx lagrange service deploy . --idempotency-key deploy-k8s-v1
```

`publish` transfers component bytes and writes a registration receipt. `deploy`
consumes the project directory's receipt or an explicit receipt JSON path; the
CLI has no `--package-id` option. Use an absolute project path for `build`:
the current bundler rejects `service build .` because its working directory
must be absolute. Fetch/Hono declarations generate
`service-cell-v2` exports and schema-v3 Bindings; the older handler and request
fixtures use an earlier ABI that remains accepted by the default composition.
See the [example boundaries](../../examples/README.md#source-shapes-and-execution-requirements).
The Fetch/Hono source shape is documented in the
[JavaScript service reference](../../docs/reference/javascript-service-reference.md).

Once installation and Binding readiness succeed, invoke the route declared by
that service through the REST forward. Artifact payloads are replicated by the
runtime; deployment does not require shared component-file mounts.

## Operational Considerations and Caveats

- **Admin binding posture:** Values files containing `admin.websocketHost: 0.0.0.0` or
  `admin.allowInsecureExternalBind: true` fail rendering. The chart does not publish
  port 8081; use REST health and readiness endpoints (`/livez`, `/readyz`) for orchestration.
- **Rolling-restart convergence:** Rolling restarts converge via Raft voter consensus;
  see the repository `CHANGELOG.md` Known limitations before operating in high-churn environments.
- **Scaling:** Scaling `joiners.replicas` up adds nodes to the cluster. The
  chart does not implement a drain controller or pre-stop membership handoff;
  reducing replicas is not proof that quorum-safe data movement completed.
- **Seed StatefulSet:** The seed StatefulSet is a single replica by design. Fresh joiners
  need it up to bootstrap; already-joined nodes maintain their peer mesh.
