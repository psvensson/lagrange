# lagrange-node Helm chart

Deploys a Lagrange cluster: **1 seed node + N joiners** (default N=2 -> a
3-node cluster). Experimental alpha software under active development.

For current main, use a runtime image built from the same exact checkout as
this chart. Follow the [operator guide](../../docs/kubernetes-and-cloud-benchmarks.md#install-the-chart)
for explicit image selection. The chart defaults to the published release
image on [Docker Hub](https://hub.docker.com/r/psvensson/lagrange) using its
`appVersion`; that default does not establish that the image contains main's
changes. If evaluating a published release instead, use the matching
[release tag](https://github.com/psvensson/lagrange/releases).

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
| `node.extraEnv` | `[]` | Additional node environment variables; `NODE_HOST_ID` and the listener/admin names are reserved |
| `persistence.size` | `10Gi` | Per-pod volume |
| `resources` | 1 CPU / 2Gi | Per-pod resources |

## Deploying Services to the Cluster

The client-facing Kubernetes Service exposes REST. To inspect node readiness
with this installation and its default port, run:

```sh
kubectl port-forward svc/lagrange-lagrange-node 8080:8080
```

In a second terminal, request `http://127.0.0.1:8080/readyz`. PostgreSQL wire
needs a separately configured managed endpoint before the CLI can publish
or deploy an application. Use the [operator guide](../../docs/kubernetes-and-cloud-benchmarks.md)
for this boundary and the [deployment guide](../../docs/service-deployment-guide.md)
for service lifecycle operations.

## Operational Considerations and Caveats

- **Admin binding posture:** Values files containing `admin.websocketHost: 0.0.0.0` or
  `admin.allowInsecureExternalBind: true` fail rendering. The chart does not publish
  port 8081; use REST health and readiness endpoints (`/livez`, `/readyz`) for orchestration.
- **Rolling-restart convergence:** Rolling restarts converge via Raft voter consensus;
  see the repository `CHANGELOG.md` Known limitations before operating in high-churn environments.
- **Scaling:** Scaling `joiners.replicas` up adds nodes to the cluster; scale-down drains
  require consensus quorum rebalancing.
- **Seed StatefulSet:** The seed StatefulSet is a single replica by design. Fresh joiners
  need it up to bootstrap; already-joined nodes maintain their peer mesh.
