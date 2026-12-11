import {createHash} from 'node:crypto';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {
  bindDeploymentArtifact,
  buildBindingRow,
  canonicalJson,
  normalizeDeploymentBinding,
  projectBinding,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  buildActivatedRequestBindingServiceDefinition,
  buildRequestBindingServiceDefinition,
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function buildBindingDeployment({
  artifactDigest,
  budgets = {},
  bytes = null,
  kind = 'call',
  name,
  packageId,
  path,
  payloadLabel,
  securityContext,
  statement,
}) {
  const manifest = {
    artifact: {
      digest: artifactDigest,
      media_type: 'application/wasm',
      ref: `registry.example.test/acme/${name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{
      interface: kind === 'request' ? 'request_v1' : 'call_v1',
      name: 'run',
    }],
    name,
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  };
  const payload = bytes ?? Buffer.from(payloadLabel || `fixture-${name}`);
  const artifact = {
    artifactDigest,
    bytes: payload,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId,
    payloadDigest: sha256(payload),
  };
  const source = kind === 'request' ?
    {kind: 'request', method: 'POST', path} :
    {kind: 'call', name, statement};
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        context_bytes: 4_096,
        cpu_time_ms: 100,
        input_bytes: 16_384,
        memory_bytes: 64 * 1024 * 1024,
        output_bytes: 4_096,
        wall_time_ms: 1_000,
        ...budgets,
      },
      name,
      schema_version: 2,
      source,
      target: {
        export_name: 'run',
        manifest_digest: artifact.manifestDigest,
        package_id: artifact.packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(declaration, securityContext, 1, 1);
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition =
    buildActivatedRequestBindingServiceDefinition(compiled, binding);
  return {artifact, bindingRow, definition};
}

function createRuntimeReplicaRow(
  serviceId, replicaId, nodeId, status = ReplicaStatus.ACTIVE,
) {
  return {
    created_at: Date.now(),
    definition_id: serviceId,
    node_id: nodeId,
    service_id: replicaId,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status,
    updated_at: Date.now(),
  };
}

export {
  buildBindingDeployment,
  createRuntimeReplicaRow,
};
