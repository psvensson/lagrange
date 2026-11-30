---
audience: operator
documentClass: current
---

# Kubernetes Deployment and Cloud Benchmarks Guide

This guide separates chart rendering, a live Kubernetes deployment, distributed
correctness scenarios, and comparative measurements. Passing one does not certify
the others. The 2026-11-30 source audit rendered and linted the chart; a live
Kubernetes cluster and cloud campaign were unavailable in that environment.

## Part 1: Deploying Lagrange on an Existing Kubernetes Cluster (`charts/lagrange-node`)

### 1. Prerequisites and topology

Use an existing Kubernetes context, Helm 3, kubectl, a storage provisioner, and a
container image built from the source revision being evaluated. Record that
revision and the image digest. The checked-in chart and package are version
0.4.2; this is not verification that a particular registry tag has been published.

The chart creates one seed StatefulSet and one joiner StatefulSet. Total node
count is `1 + joiners.replicas`: two joiners make three nodes. `NODE_HOST_ID`
comes from each pod's Kubernetes node name, so replica fault-domain placement
also depends on where the scheduler actually places those pods.

From the source checkout, install dependencies for the local service CLI and set
its location:

```bash
npm ci
export LAGRANGE_SOURCE="$PWD"
```

### 2. Configure server credentials and render the chart

Create a Secret in the namespace where the release will be installed. These are
disposable evaluation credentials; use your deployment's secret handling for a
real environment.

```bash
kubectl create secret generic lagrange-pgwire \
  --from-literal=username=postgres \
  --from-literal=password=lagrange-dev-password \
  --from-literal=database=postgres
```

Create `lagrange-values.yaml`:

```yaml
joiners:
  replicas: 2
node:
  restPort: 8080
  logLevel: info
  extraEnv:
    - name: PGWIRE_AUTH_USER
      valueFrom:
        secretKeyRef: {name: lagrange-pgwire, key: username}
    - name: PGWIRE_AUTH_PASSWORD
      valueFrom:
        secretKeyRef: {name: lagrange-pgwire, key: password}
    - name: PGWIRE_AUTH_DATABASE
      valueFrom:
        secretKeyRef: {name: lagrange-pgwire, key: database}
persistence:
  enabled: true
  size: 20Gi
resources:
  requests:
    cpu: "2"
    memory: 4Gi
  limits:
    memory: 4Gi
```

`PGUSER`, `PGPASSWORD`, and `PGDATABASE` configure clients; they do not configure
the node's password verifier. The server consumes the `PGWIRE_AUTH_*` tuple.

Set `LAGRANGE_IMAGE_REPOSITORY` and `LAGRANGE_IMAGE_TAG` to the image you have
built or verified, then inspect the rendered resources before installation:

```bash
: "${LAGRANGE_IMAGE_REPOSITORY:?Set the tested image repository}"
: "${LAGRANGE_IMAGE_TAG:?Set the tested image tag}"
helm lint charts/lagrange-node -f lagrange-values.yaml
helm template lagrange charts/lagrange-node -f lagrange-values.yaml \
  --set-string image.repository="$LAGRANGE_IMAGE_REPOSITORY" \
  --set-string image.tag="$LAGRANGE_IMAGE_TAG" > lagrange-rendered.yaml
helm upgrade --install lagrange charts/lagrange-node -f lagrange-values.yaml \
  --set-string image.repository="$LAGRANGE_IMAGE_REPOSITORY" \
  --set-string image.tag="$LAGRANGE_IMAGE_TAG"
```

### 3. Observe readiness and enable PostgreSQL wire

```bash
kubectl get pods -l app.kubernetes.io/name=lagrange-node -o wide
kubectl port-forward svc/lagrange-lagrange-node 8080:8080
```

Keep that forward running. In another terminal:

```bash
curl -fsS http://127.0.0.1:8080/livez
curl -fsS http://127.0.0.1:8080/startupz
curl -fsS http://127.0.0.1:8080/readyz
```

A successful `/readyz` response has `"ready":true`. A 503 needs investigation;
there is no fixed formation-time guarantee. Traffic readiness does not prove
that every partition has its desired replica count or that PostgreSQL wire is
listening.

The chart's client Service exposes REST only. PostgreSQL wire is a placed
service with zero desired replicas by default. The admin listener remains
pod-local. Forward the seed pod's admin port in a separate terminal:

```bash
kubectl port-forward pod/lagrange-lagrange-node-seed-0 8081:8081
```

Submit the desired listener configuration through that forward:

```bash
curl -fsS -X POST \
  -H 'content-type: application/json' \
  -d '{"replicaCount":1,"runtimeConfig":{"host":"127.0.0.1","port":5432,"authMode":"password","tlsMode":"disable"}}' \
  http://127.0.0.1:8081/api/admin/services/sys-postgres-wire/scale
```

This loopback listener is for the local port-forward exercise. The response
`scaleState: "desired_state_persisted"` confirms the desired state, not a running
listener. It does not restart an existing replica to apply changed configuration.

Open the admin CLI through the same forward:

```bash
node "$LAGRANGE_SOURCE/src/cli/bin/lagrange-admin.js" localhost:8081
```

Use the Services view to inspect `sys-postgres-wire`, or the SQL view (`6`, then
Ctrl+X to execute) to inspect its endpoint records:

```sql
SELECT * FROM service_endpoints WHERE protocol = 'postgresql';
```

For this loopback configuration the endpoint address is `127.0.0.1`; map its
`node_id` through the Nodes view or a second SQL query:

```sql
SELECT node_id, node_address FROM nodes;
```

Match the observed node address/pod DNS to `kubectl get pods -o wide`. Do not assume the
replica runs on the seed. Set `PGWIRE_POD` to that pod and `PGWIRE_PORT` to its
observed listener port, then start a third forward:

```bash
: "${PGWIRE_POD:?Set the observed PostgreSQL-wire pod}"
: "${PGWIRE_PORT:?Set the observed listener port}"
kubectl port-forward "pod/$PGWIRE_POD" "15432:$PGWIRE_PORT"
```

Set client variables in the terminal used for deployment:

```bash
export PGHOST=127.0.0.1
export PGPORT=15432
export PGUSER=postgres
export PGPASSWORD=lagrange-dev-password
export PGDATABASE=postgres
```

Prove an actual SQL connection, using the connection check in the
[first-hour tutorial](tutorials/first-hour.md#2-enable-postgresql-wire), before
publishing. Broader exposure needs an explicit listener, Service, endpoint, and
TLS/authentication design; port 5432 is not silently added by this chart.

### 4. Publish and deploy a service

Use the first-hour tutorial to create the table and Fetch/Hono application,
pointing its clients at the forwarded port above. From that service project:

```bash
node "$LAGRANGE_SOURCE/src/sea-entry.js" service generate .
node "$LAGRANGE_SOURCE/src/sea-entry.js" service build "$PWD"
node "$LAGRANGE_SOURCE/src/sea-entry.js" service publish .
node "$LAGRANGE_SOURCE/src/sea-entry.js" service deploy \
  .lagrange/publish-receipt.json --idempotency-key deploy-k8s-v1
node "$LAGRANGE_SOURCE/src/sea-entry.js" service inspect my-service
```

Publish prints JSON and writes the receipt. Deploy accepts the project directory
or receipt file, not `--package-id`; inspect accepts the service name or project,
not a package identity. Sealed component bytes are published to the replicated
artifact store, so deploying does not require a pod volume containing your source.

After achieved readiness, invoke the first-hour application's route:

```bash
curl -fsS -u "$PGUSER:$PGPASSWORD" \
  -H 'content-type: application/json' \
  -d '{"accountId":101}' http://127.0.0.1:8080/amounts/summary
```

Use the expected result for the actual seeded rows. A successful chart install,
scale request, or deployment submission alone does not prove this invocation.

## Part 2: Running All Comparison Scenarios in Your Own Cloud or Lab

The repository has several distinct execution owners. The canonical distributed
matrix selects resilience and baseline scenarios; it does not automatically run
every Scenario A/B/C comparison or establish identical treatment between systems.
Comparative admission also needs semantic proof, comparable hardware and workload
receipts, and the retained observation checks in the benchmark owner.

### 1. Plan the canonical distributed matrix

For the GCP matrix, start from `test/distributed/config/gcp-default.json` and
provide a template containing the intended `gcp` settings. For example,
`my-gcp-template.json` can contain:

```json
{
  "gcp": {
    "project": "my-cloud-project-id",
    "zone": "us-central1-a",
    "machineType": "e2-standard-4",
    "preemptible": false,
    "maxRunDurationSeconds": 7200
  }
}
```

Each `gcp` block must provide a positive whole-number `maxRunDurationSeconds`.
The provider applies this VM lifetime/deletion bound. Choose it to cover the run
and teardown; a missing or invalid bound is refused before provisioning.

The matrix template merges only its `docker` and `gcp` blocks. It forces one node
per host and derives `gcp.vmCount` from each selected base scenario's size
(currently three, five, or seven). A template `vmCount` does not override that
size, and top-level `resourceLimits` in this template are not copied. Inspect the
resolved plan rather than assuming those settings changed the campaign.

```bash
node scripts/run-distributed-matrix.js \
  --target gcp --profile canonical \
  --gcp-template my-gcp-template.json --dry-run
```

After reviewing that plan, a cloud-capable operator can run the same command
without `--dry-run`. `npm run distributed:gcp` uses its configured defaults; it
does not implicitly consume a custom template from the previous command.
`npm run distributed:lab` uses the registered lab route. These commands can create
or use real infrastructure and are distinct from the dry-plan check.

### 2. Select the required scenario owner

Scenario A `scenario-a-new-order-contention-lagrange` and the
`run-tidb-scenario-a-*-live.js` scripts are bounded semantic/correctness proofs.
They do not, by themselves, produce paired throughput/latency claims. Current
semantic and smoke records may explicitly set `comparable:false`.

A local Docker semantic run uses a complete scenario configuration:

```bash
node test/distributed/run.js \
  --config test/distributed/config/local-three-node.json \
  --scenario scenario-a-new-order-contention-lagrange
```

For an individual GCP run, adapt a complete GCP run configuration and pass it to
`test/distributed/run.js --config`; the small matrix template above is not a
complete standalone harness configuration.

PostgreSQL baseline and public-path scenarios have separate owners:

```bash
node test/distributed/run.js \
  --config test/distributed/config/local-benchmark-5node.json \
  --scenario postgres-baseline-comparison
node scripts/lab/lagrange-lab.js harness run public-path-multinode-baseline \
  --base test/distributed/config/local-three-node.json
```

For admitted paired measurements, follow the
[cloud reproduction guide](benchmarks/cloud-reproduction-guide.md),
[paired-run owner](benchmarks/tidb-reference-paired-owner.md), and
[semantic gate](benchmarks/tidb-reference-semantic-gate.md). Those owners specify
selected systems, datasets, order, repetitions, outcome accounting, and admission.
The canonical smoke profile is a wiring check, not a comparative result.

The MovieLens entrypoint remains:

```bash
npm run demo:movielens
```

It starts five local Lagrange node processes and requests three service
replicas; the observed data-partition count is separate. Its top-N candidate
budget has a reproduced correctness counterexample, so a timing result from it
cannot establish exact ranking correctness. See the
[example's current limitations](../examples/service-data-affinity/README.md).

### 3. Review retained receipts

Harness and matrix results are retained under their reported output directories,
including `test-output/reports/` and `test-output/distributed-matrix/`.

```bash
node scripts/summarize-harness-runs.js --report-dir test-output/reports
```

Inspect failures, refusals, missing measurements, source identity, topology,
input and output counts, and correctness before reading performance numbers.
An empty directory or an unavailable comparator is not a successful comparison.
Published comparative tables are projections of admitted retained observations;
withdrawn historical figures remain withdrawn. No analytical multiplier or
synthetic latency substitutes for an actual comparison.

## See Also

- [First Hour With Lagrange](tutorials/first-hour.md)
- [JavaScript Service Reference](reference/javascript-service-reference.md)
- [Performance and Network-Cost Measurement](performance-and-cost-estimation.md)
- [Helm Chart README](../charts/lagrange-node/README.md)
