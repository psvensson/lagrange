---
audience: operator
documentClass: current
---

# Kubernetes deployment and comparison workloads

Use the Helm chart to evaluate cluster formation on your own private
Kubernetes cluster. For a first local service exercise, start with the
[first-hour guide](tutorials/first-hour.md). Comparative measurements have
their own workload definitions, deployment conditions and evidence.

## Part 1: Deploying Lagrange on an Existing Kubernetes Cluster (`charts/lagrange-node`)

### Install the chart

To evaluate main, use the chart from your exact source checkout and an image
built from that same revision. Record `git rev-parse HEAD`, make the built
image available to your private cluster, and set `IMAGE_REPOSITORY` and
`IMAGE_TAG` to its actual repository and immutable tag before running Helm.
The default chart `appVersion` selects a published image, not the latest
source. The default topology has one seed pod and two joiner pods. Use a
cluster with persistent volumes and enough distinct schedulable hosts for the
replica placement you intend to exercise. Select the intended Kubernetes
context and namespace.

```sh
helm install lagrange charts/lagrange-node \
  --set-string image.repository="${IMAGE_REPOSITORY:?Set the repository of your source-built image}" \
  --set-string image.tag="${IMAGE_TAG:?Set the immutable tag of that image}"
kubectl get pods -l app.kubernetes.io/instance=lagrange
```

Set `joiners.replicas` to change the number of joiners. For a published
release instead, use its [matching tagged chart and image](https://github.com/psvensson/lagrange/releases).
Neither image construction nor chart rendering proves useful service execution.
Consult the
[chart values and deployment model](../charts/lagrange-node/README.md)
before changing resource, network or persistence settings.

### Check the node before testing a service

Forward the chart's REST Service to loopback. With release name `lagrange`
and the default REST port, run:

```sh
kubectl port-forward svc/lagrange-lagrange-node 8080:8080
```

In another terminal:

```sh
curl -fsS http://127.0.0.1:8080/livez
curl -fsS http://127.0.0.1:8080/startupz
curl -fsS http://127.0.0.1:8080/readyz
```

HTTP 200 on `/readyz` indicates that the responding node is ready to serve.
A 503 supplies reasons to investigate. The [probe contract](bootstrap-readiness-probes.md)
explains all three responses. A ready node alone does not demonstrate a
deployed application, a healthy SQL connection or successful replication of
your fixture data.

The chart exposes REST on its client Service. PostgreSQL wire is a managed
endpoint and must be started, configured and made reachable separately before
using the service CLI against a cluster. Forwarding port 5432 on the chart's
REST Service cannot create that endpoint. The admin WebSocket is pod-local.

Once your deployment has an authenticated SQL endpoint, follow the
[service deployment guide](service-deployment-guide.md) for the publish receipt,
deployment and inspection steps. Configure the server credential tuple with `PGWIRE_AUTH_USER`,
`PGWIRE_AUTH_PASSWORD` and `PGWIRE_AUTH_DATABASE` on the nodes. Supply matching
client credentials in the client environment. Keep secrets out
of version-controlled values files. See [security](security.md) for transport
and TLS requirements.

## Part 2: Running All Comparison Scenarios in Your Own Cloud or Lab

Choose a workload before selecting machines. Scenario A exercises
transactional correctness under contention. Scenario B examines computation
on partitioned data. Scenario C examines freshness. The
[scenario definitions](benchmarks/tidb-reference-scenarios.md) specify the
work, and the [benchmark overview](benchmarks/README.md) records which arms
have observations, which are research, and which remain unmeasured.

For a reproducible comparative run, use the [campaign guide](benchmarks/cloud-reproduction-guide.md).
It specifies the product and load-generator hosts, smoke profile,
counterbalanced trials, retained observations and teardown. Its dry-run
command previews the plan. Starting an actual cloud campaign provisions
resources and incurs cost. The guide identifies the executable profiles and
what each can establish.

For a smaller application-level comparison, see the
[ranking tutorial](tutorials/rewrite-a-hot-path.md). A local example can check
result parity and illustrate placement. A capacity claim needs measurements
for equivalent workloads on the declared deployment.
