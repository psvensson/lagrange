import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import {
  ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  ARTIFACT_PAYLOADS_SCHEMA,
  ARTIFACT_PAYLOAD_STATE,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {generateCreateIndexSQL, generateCreateTableSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {TABLES} from '../../src/constants/index.js';
import {createSystemMetadataOwners} from
  '../../src/control-plane/owners/index.js';
import {
  deriveTenantPackageId,
} from '../../src/control-plane/owners/service-install-catalog-contract.js';
import {PUBLISH_ARTIFACT_ACTION} from
  '../../src/query/service-lifecycle-sql-contract.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  createArtifactPayloadStore,
} from '../../src/service/artifact-payload-store.js';
import {normalizeExternalServiceManifest} from
  '../../src/service/external-service-manifest.js';
import {
  ARTIFACT_SIGNATURE_POLICY_MODE,
  InstallableServiceArtifactResolver,
  buildArtifactSignaturePayload,
} from '../../src/service/installable-service-artifact-resolver.js';
import {OCI_IMAGE_MANIFEST_MEDIA_TYPE} from
  '../../src/service/oci-image-layout-contract.js';
import {SERVICE_LIFECYCLE_COMMAND} from
  '../../src/service/service-lifecycle-command-contract.js';
import {
  SERVICE_LIFECYCLE_COMMAND_ERROR_CODE,
  SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
  ServiceLifecycleCommandOwner,
} from '../../src/service/service-lifecycle-command-owner.js';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const CONTAINER_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
const CATALOG_TABLES = Object.freeze([
  TABLES.SERVICE_PACKAGES,
  TABLES.SERVICE_REVISIONS,
  TABLES.SERVICE_INSTALLATIONS,
  TABLES.SERVICE_INSTALL_FAILURES,
]);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class LifecycleCatalogGateway {
  constructor() {
    this.tables = new Map(CATALOG_TABLES.map((table) => [table, new Map()]));
  }

  primaryKey(table) {
    return {
      [TABLES.SERVICE_PACKAGES]: 'package_id',
      [TABLES.SERVICE_REVISIONS]: 'revision_id',
      [TABLES.SERVICE_INSTALLATIONS]: 'installation_id',
      [TABLES.SERVICE_INSTALL_FAILURES]: 'failure_id',
    }[table];
  }

  async readAuthoritativeRows(table, sql, params) {
    const rows = [...this.tables.get(table).values()];
    const match = / WHERE ([a-z_]+) = \?$/u.exec(sql);
    return {
      success: true,
      rows: clone(match ?
        rows.filter((row) => row[match[1]] === params[0]) :
        rows),
    };
  }

  async insertSystemTableRow(table, row) {
    const rows = this.tables.get(table);
    const key = row[this.primaryKey(table)];
    if (rows.has(key)) return {success: false, error: 'duplicate key'};
    if (table === TABLES.SERVICE_INSTALLATIONS &&
        [...rows.values()].some((entry) =>
          entry.operation_id === row.operation_id)) {
      return {success: false, error: 'duplicate operation'};
    }
    rows.set(key, clone(row));
    return {success: true, affectedRows: 1};
  }

  async updateSystemTableRow(table, where, data) {
    let affectedRows = 0;
    for (const [key, row] of this.tables.get(table)) {
      if (!Object.entries(where).every(([field, value]) =>
        row[field] === value)) continue;
      this.tables.get(table).set(key, clone({...row, ...data}));
      affectedRows += 1;
    }
    return {success: true, affectedRows};
  }

  async upsertSystemTableRow(table, row) {
    this.tables.get(table).set(row[this.primaryKey(table)], clone(row));
    return {success: true, affectedRows: 1};
  }

  async deleteSystemTableRow(table, where) {
    let affectedRows = 0;
    for (const [key, row] of this.tables.get(table)) {
      if (!Object.entries(where).every(([field, value]) =>
        row[field] === value)) continue;
      this.tables.get(table).delete(key);
      affectedRows += 1;
    }
    return {success: true, affectedRows};
  }

  rowCount(table) {
    return this.tables.get(table).size;
  }
}

class FixtureArtifactResolver {
  constructor(options = {}) {
    this.reject = options.reject === true;
    this.calls = [];
  }

  async resolve(request) {
    this.calls.push(request);
    if (this.reject) {
      return Object.freeze({
        status: 'rejected',
        errors: Object.freeze([Object.freeze({
          code: 'digest_mismatch',
          path: '/artifact/descriptor/digest',
          message: 'fixture digest mismatch',
        })]),
      });
    }
    return Object.freeze({
      status: 'resolved',
      artifact: Object.freeze({
        digest: request.manifest.artifact.digest,
        payloadMediaType: request.manifest.artifact.media_type,
        signature: Object.freeze({
          status: 'unsigned_allowed',
          keyId: null,
        }),
      }),
    });
  }
}

function manifest(version = '1.0.0', digest = DIGEST_A) {
  return {
    schema_version: 3,
    name: 'analytics-worker',
    version,
    exports: [{name: 'serve', interface: 'request_v1'}],
    artifact: {
      type: 'oci',
      ref: `registry.example.test/analytics-worker@${digest}`,
      digest,
      media_type: CONTAINER_MEDIA_TYPE,
    },
    runtime: {kind: 'oci_container'},
  };
}

function installPayload(overrides = {}) {
  return {
    config: {replicas: 2},
    idempotency_key: 'install-analytics-worker',
    manifest: manifest(),
    ...overrides,
  };
}

function securityContext(tenantId = 'tenant-a') {
  return Object.freeze({
    tenantId,
    principal: 'alice',
    roles: Object.freeze(['service-operator']),
  });
}

function createOwnerFixture(options = {}) {
  const gateway = new LifecycleCatalogGateway();
  let now = 1000;
  const catalogOwner = createSystemMetadataOwners({
    controlPlaneSystemTableGateway: gateway,
    now: () => now++,
  }).serviceInstallCatalogOwner;
  const artifactPayloadStore = options.artifactPayloadStore || {
    async findSealedPayloadByArtifactDigest(artifactDigest) {
      return {
        found: true,
        payload: {
          artifactDigest,
          chunkCount: 1,
          createdAt: 1000,
          mediaType: CONTAINER_MEDIA_TYPE,
          payloadDigest: artifactDigest,
          sealedAt: 1000,
          totalSize: 1024,
        },
      };
    },
    async putPayload() {
      return {alreadySealed: true};
    },
  };
  const artifactResolver = options.artifactResolver ||
    new FixtureArtifactResolver();
  const owner = new ServiceLifecycleCommandOwner({
    artifactPayloadStore,
    artifactResolver,
    catalogOwner,
    signaturePolicy: SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
  });
  return {artifactPayloadStore, artifactResolver, catalogOwner, gateway, owner};
}

describe('service lifecycle command and catalog composition', () => {
  it('records one stable install intent and replays without resolving again',
    async () => {
      const fixture = createOwnerFixture();
      const first = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.INSTALL,
        installPayload(),
        securityContext(),
      );
      const replay = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.INSTALL,
        installPayload(),
        securityContext(),
      );

      assert.equal(first.success, true);
      assert.equal(first.rows[0].operation_status, 'durable');
      assert.equal(first.rows[0].rollout_state, 'recorded_not_running');
      assert.equal(replay.rows[0].operation_status, 'replayed');
      assert.equal(replay.rows[0].operation_id, first.rows[0].operation_id);
      assert.equal(fixture.artifactResolver.calls.length, 1);
      assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_INSTALLATIONS), 1);
      assert.deepEqual(
        fixture.artifactResolver.calls[0].signaturePolicy,
        SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
      );
    });

  it('rejects changed intent for an existing idempotency identity', async () => {
    const fixture = createOwnerFixture();
    await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload(),
      securityContext(),
    );
    const result = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload({config: {replicas: 9}}),
      securityContext(),
    );

    assert.equal(result.success, false);
    assert.equal(
      result.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.IDEMPOTENCY_CONFLICT,
    );
    assert.equal(fixture.artifactResolver.calls.length, 1);
    assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_INSTALLATIONS), 1);

    const changedManifest = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload({manifest: {...manifest(), publisher: 'other-publisher'}}),
      securityContext(),
    );
    assert.equal(changedManifest.success, false);
    assert.equal(
      changedManifest.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.IDEMPOTENCY_CONFLICT,
    );

    const changedSource = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload({artifact_source: {kind: 'local_oci'}}),
      securityContext(),
    );
    assert.equal(changedSource.success, false);
    assert.equal(
      changedSource.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_SOURCE_RETIRED,
    );
    assert.equal(fixture.artifactResolver.calls.length, 1);
    assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_INSTALLATIONS), 1);
  });

  it('rejects unresolved artifacts before every catalog write', async () => {
    const artifactResolver = new FixtureArtifactResolver({reject: true});
    const fixture = createOwnerFixture({artifactResolver});
    const result = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload(),
      securityContext(),
    );

    assert.equal(result.success, false);
    assert.equal(
      result.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    );
    assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_PACKAGES), 0);
    assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_REVISIONS), 0);
    assert.equal(fixture.gateway.rowCount(TABLES.SERVICE_INSTALLATIONS), 0);
  });

  it('records upgrade and removal desired state and projects catalog truth',
    async () => {
      const fixture = createOwnerFixture();
      const installed = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.INSTALL,
        installPayload(),
        securityContext(),
      );
      const upgraded = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.UPGRADE,
        installPayload({
          idempotency_key: 'upgrade-analytics-worker',
          manifest: manifest('2.0.0', DIGEST_B),
        }),
        securityContext(),
      );
      const removed = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.REMOVE,
        {
          idempotency_key: 'remove-analytics-worker',
          service_name: 'analytics-worker',
        },
        securityContext(),
      );
      const status = await fixture.owner.execute(
        SERVICE_LIFECYCLE_COMMAND.SHOW_ONE,
        {service_name: 'analytics-worker'},
        securityContext(),
      );

      assert.equal(installed.success, true);
      assert.equal(upgraded.success, true);
      assert.notEqual(
        upgraded.rows[0].revision_id,
        installed.rows[0].revision_id,
      );
      assert.equal(removed.rows[0].desired_state, 'removed');
      assert.equal(removed.rows[0].revision_id, upgraded.rows[0].revision_id);
      assert.equal(status.rows[0].desired_state, 'removed');
      assert.equal(status.rows[0].rollout_state, 'recorded_not_running');
      assert.equal(Object.hasOwn(status.rows[0], 'running'), false);
    });

  it('derives tenant-scoped identities and tenant-filtered status', async () => {
    const fixture = createOwnerFixture();
    const tenantA = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload(),
      securityContext('tenant-a'),
    );
    const tenantB = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.INSTALL,
      installPayload(),
      securityContext('tenant-b'),
    );
    const tenantAList = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.SHOW_ALL,
      {},
      securityContext('tenant-a'),
    );
    const tenantBList = await fixture.owner.execute(
      SERVICE_LIFECYCLE_COMMAND.SHOW_ALL,
      {},
      securityContext('tenant-b'),
    );

    assert.notEqual(
      tenantA.rows[0].service_definition_id,
      tenantB.rows[0].service_definition_id,
    );
    assert.equal(tenantAList.rows.length, 1);
    assert.equal(tenantBList.rows.length, 1);
    assert.equal(
      tenantAList.rows[0].service_definition_id,
      tenantA.rows[0].service_definition_id,
    );
    assert.equal(
      tenantBList.rows[0].service_definition_id,
      tenantB.rows[0].service_definition_id,
    );
  });

  it('validates manifest, descriptor, signature policy, tenant package_id, ' +
    'and pending upload limit on PUBLISH_ARTIFACT', async () => {
    const db = new Database(':memory:');
    for (const schema of [
      ARTIFACT_PAYLOADS_SCHEMA,
      ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
    ]) {
      db.exec(generateCreateTableSQL(schema));
      for (const indexSql of generateCreateIndexSQL(schema)) {
        db.exec(indexSql);
      }
    }
    const store = createArtifactPayloadStore({
      chunkSizeBytes: 8,
      executeInternal: async (sql) => {
        try {
          const stmt = db.prepare(sql);
          return stmt.reader ?
            {rows: stmt.all(), success: true} :
            {affectedRows: stmt.run().changes, success: true};
        } catch (error) {
          return {error: error.message, success: false};
        }
      },
      maxPendingUploads: 1,
    });
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({format: 'pem', type: 'spki'});
    const signaturePolicy = {
      mode: ARTIFACT_SIGNATURE_POLICY_MODE.REQUIRED,
      trusted_keys: {'release-key-1': pubPem},
    };
    const gateway = new LifecycleCatalogGateway();
    let now = 2_000;
    const catalogOwner = createSystemMetadataOwners({
      controlPlaneSystemTableGateway: gateway,
      now: () => now++,
    }).serviceInstallCatalogOwner;
    const owner = new ServiceLifecycleCommandOwner({
      artifactPayloadStore: store,
      artifactResolver: new InstallableServiceArtifactResolver(),
      catalogOwner,
      signaturePolicy,
    });

    const wasmBytes = Buffer.from('signed-wasm-component-bytes-0123');
    const payloadDigest =
      `sha256:${createHash('sha256').update(wasmBytes).digest('hex')}`;
    const artifactDigest = `sha256:${'9'.repeat(64)}`;
    const unsignedManifest = {
      artifact: {
        digest: artifactDigest,
        media_type: 'application/wasm',
        ref: `registry.example.test/signed-svc@${artifactDigest}`,
        size_bytes: 384,
        type: 'oci',
      },
      exports: [{interface: 'request_v2', name: 'handle-request'}],
      name: 'signed-svc',
      runtime: {kind: 'wasm_component'},
      schema_version: 3,
      version: '1.0.0',
    };

    // Unsigned manifest refused at begin under REQUIRED signature policy.
    const unsignedBegin = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: Math.ceil(wasmBytes.length / 8),
        manifest: unsignedManifest,
        media_type: 'application/wasm',
        payload_digest: payloadDigest,
        total_size: wasmBytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(unsignedBegin.success, false);
    assert.equal(
      unsignedBegin.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    );

    const sigValue = sign(
      null, buildArtifactSignaturePayload(artifactDigest), privateKey,
    ).toString('base64');
    const signedManifest = {
      ...unsignedManifest,
      artifact: {
        ...unsignedManifest.artifact,
        signature: {
          algorithm: 'ed25519',
          key_id: 'release-key-1',
          value: sigValue,
        },
      },
    };

    // Bad descriptor digest rejected.
    const badDescriptor = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: Math.ceil(wasmBytes.length / 8),
        descriptor: {
          digest: DIGEST_A,
          mediaType: OCI_IMAGE_MANIFEST_MEDIA_TYPE,
          size: 384,
        },
        manifest: signedManifest,
        media_type: 'application/wasm',
        payload_digest: payloadDigest,
        total_size: wasmBytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(badDescriptor.success, false);
    assert.equal(
      badDescriptor.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    );

    // Valid signed manifest + OCI manifest descriptor (size 384 != payload 32).
    const signedBegin = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: Math.ceil(wasmBytes.length / 8),
        descriptor: {
          digest: artifactDigest,
          mediaType: OCI_IMAGE_MANIFEST_MEDIA_TYPE,
          size: 384,
        },
        manifest: signedManifest,
        media_type: 'application/wasm',
        payload_digest: payloadDigest,
        total_size: wasmBytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(signedBegin.success, true, JSON.stringify(signedBegin));
    const normalizedSigned = normalizeExternalServiceManifest(
      signedManifest,
    ).manifest;
    const expectedPgPkg = deriveTenantPackageId(normalizedSigned, 'postgres');
    const expectedTenantBPkg = deriveTenantPackageId(
      normalizedSigned, 'tenant-b',
    );
    assert.equal(signedBegin.rows[0].package_id, expectedPgPkg);
    assert.equal(signedBegin.rows[0].tenant_id, 'postgres');

    // Second concurrent upload with valid signed manifest hits
    // maxPendingUploads and preserves ownerCode.
    const secondBytes = Buffer.from('second-pending-component');
    const secondDigest =
      `sha256:${createHash('sha256').update(secondBytes).digest('hex')}`;
    const secondSig = sign(
      null, buildArtifactSignaturePayload(DIGEST_B), privateKey,
    ).toString('base64');
    const secondSignedManifest = {
      ...unsignedManifest,
      artifact: {
        ...unsignedManifest.artifact,
        digest: DIGEST_B,
        ref: `registry.example.test/signed-svc@${DIGEST_B}`,
        signature: {
          algorithm: 'ed25519',
          key_id: 'release-key-1',
          value: secondSig,
        },
      },
    };
    const limitHit = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: DIGEST_B,
        chunk_count: Math.ceil(secondBytes.length / 8),
        manifest: secondSignedManifest,
        media_type: 'application/wasm',
        payload_digest: secondDigest,
        total_size: secondBytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(limitHit.success, false);
    assert.equal(
      limitHit.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    );
    assert.equal(
      limitHit.detail.ownerCode,
      ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    );

    // Upload chunks and seal; different tenant gets distinct package_id.
    for (let i = 0; i < Math.ceil(wasmBytes.length / 8); i += 1) {
      const slice = wasmBytes.subarray(i * 8, Math.min((i + 1) * 8, wasmBytes.length));
      const chunkRes = await owner.execute(
        SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
        {
          action: PUBLISH_ARTIFACT_ACTION.CHUNK,
          artifact_digest: artifactDigest,
          chunk_bytes: slice.toString('base64'),
          chunk_digest:
            `sha256:${createHash('sha256').update(slice).digest('hex')}`,
          chunk_number: i,
          chunk_size: slice.length,
          payload_digest: payloadDigest,
        },
        securityContext('postgres'),
      );
      assert.equal(chunkRes.success, true, JSON.stringify(chunkRes));
    }
    const sealed = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.SEAL,
        artifact_digest: artifactDigest,
        manifest: signedManifest,
        payload_digest: payloadDigest,
      },
      securityContext('postgres'),
    );
    assert.equal(sealed.success, true, JSON.stringify(sealed));
    assert.equal(sealed.rows[0].package_id, expectedPgPkg);
    assert.equal(sealed.rows[0].tenant_id, 'postgres');

    const checkTenantB = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.CHECK,
        artifact_digest: artifactDigest,
        manifest: signedManifest,
      },
      securityContext('tenant-b'),
    );
    assert.equal(checkTenantB.success, true);
    assert.equal(checkTenantB.rows[0].package_id, expectedTenantBPkg);
    assert.notEqual(checkTenantB.rows[0].package_id, expectedPgPkg);
    db.close();
  });

  it('refuses omitted manifest on begin and seal under REQUIRED signature ' +
    'policy, avoids synthetic totalSize=0 on seal, and maps PAYLOAD_RECLAIMING',
  async () => {
    const db = new Database(':memory:');
    for (const schema of [
      ARTIFACT_PAYLOADS_SCHEMA,
      ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
    ]) {
      db.exec(generateCreateTableSQL(schema));
      for (const indexSql of generateCreateIndexSQL(schema)) {
        db.exec(indexSql);
      }
    }
    const store = createArtifactPayloadStore({
      chunkSizeBytes: 16,
      executeInternal: async (sql) => {
        try {
          const stmt = db.prepare(sql);
          return stmt.reader ?
            {rows: stmt.all(), success: true} :
            {affectedRows: stmt.run().changes, success: true};
        } catch (error) {
          return {error: error.message, success: false};
        }
      },
    });
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const signaturePolicy = {
      mode: ARTIFACT_SIGNATURE_POLICY_MODE.REQUIRED,
      trusted_keys: {
        'release-key-1': publicKey.export({format: 'pem', type: 'spki'}),
      },
    };
    const resolver = new InstallableServiceArtifactResolver();
    const observedHints = [];
    const spyingResolver = {
      async resolve(request) {
        observedHints.push(request.sealedPayload);
        return resolver.resolve(request);
      },
    };
    const gateway = new LifecycleCatalogGateway();
    let now = 5_000;
    const catalogOwner = createSystemMetadataOwners({
      controlPlaneSystemTableGateway: gateway,
      now: () => now++,
    }).serviceInstallCatalogOwner;
    const owner = new ServiceLifecycleCommandOwner({
      artifactPayloadStore: store,
      artifactResolver: spyingResolver,
      catalogOwner,
      signaturePolicy,
    });

    const bytes = Buffer.from('required-policy-wasm-bytes-12345');
    const payloadDigest =
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const artifactDigest = `sha256:${'7'.repeat(64)}`;

    // 1. Omitted manifest on BEGIN fails closed under REQUIRED policy with
    // zero rows created in artifact_payloads.
    const omittedBegin = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: Math.ceil(bytes.length / 16),
        media_type: 'application/wasm',
        payload_digest: payloadDigest,
        total_size: bytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(omittedBegin.success, false);
    assert.equal(
      omittedBegin.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM artifact_payloads').get().count,
      0,
    );

    const signedManifest = {
      artifact: {
        digest: artifactDigest,
        media_type: 'application/wasm',
        ref: `registry.example.test/strict-svc@${artifactDigest}`,
        signature: {
          algorithm: 'ed25519',
          key_id: 'release-key-1',
          value: sign(
            null, buildArtifactSignaturePayload(artifactDigest), privateKey,
          ).toString('base64'),
        },
        size_bytes: 256,
        type: 'oci',
      },
      exports: [{interface: 'request_v2', name: 'handle-request'}],
      name: 'strict-svc',
      runtime: {kind: 'wasm_component'},
      schema_version: 3,
      version: '1.0.0',
    };

    // Valid signed BEGIN + chunks.
    const begun = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: Math.ceil(bytes.length / 16),
        manifest: signedManifest,
        media_type: 'application/wasm',
        payload_digest: payloadDigest,
        total_size: bytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(begun.success, true, JSON.stringify(begun));
    for (let i = 0; i < Math.ceil(bytes.length / 16); i += 1) {
      const slice = bytes.subarray(i * 16, Math.min((i + 1) * 16, bytes.length));
      const chunkRes = await owner.execute(
        SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
        {
          action: PUBLISH_ARTIFACT_ACTION.CHUNK,
          artifact_digest: artifactDigest,
          chunk_bytes: slice.toString('base64'),
          chunk_digest:
            `sha256:${createHash('sha256').update(slice).digest('hex')}`,
          chunk_number: i,
          chunk_size: slice.length,
          payload_digest: payloadDigest,
        },
        securityContext('postgres'),
      );
      assert.equal(chunkRes.success, true, JSON.stringify(chunkRes));
    }

    // 2. Omitted manifest on SEAL fails closed under REQUIRED policy and
    // leaves the payload row unsealed.
    const omittedSeal = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.SEAL,
        artifact_digest: artifactDigest,
        payload_digest: payloadDigest,
      },
      securityContext('postgres'),
    );
    assert.equal(omittedSeal.success, false);
    assert.equal(
      omittedSeal.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    );
    const stillUploading = db.prepare(
      'SELECT state FROM artifact_payloads WHERE payload_digest = ?',
    ).get(payloadDigest);
    assert.equal(stillUploading.state, ARTIFACT_PAYLOAD_STATE.UPLOADING);

    // 3. Signed SEAL with omitted total_size passes sealedPayload=null (no
    // fabricated totalSize=0) and seals cleanly.
    const sealed = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.SEAL,
        artifact_digest: artifactDigest,
        manifest: signedManifest,
        payload_digest: payloadDigest,
      },
      securityContext('postgres'),
    );
    assert.equal(sealed.success, true, JSON.stringify(sealed));
    assert.equal(observedHints.at(-1), null);

    // 4. RECLAIMING row maps cleanly to PAYLOAD_RECLAIMING with ownerCode.
    const reclaimingDigest = `sha256:${'8'.repeat(64)}`;
    db.prepare(
      'INSERT INTO artifact_payloads (payload_digest, artifact_digest, ' +
      'media_type, total_size, chunk_count, state, created_at, sealed_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      reclaimingDigest,
      artifactDigest,
      'application/wasm',
      bytes.length,
      2,
      ARTIFACT_PAYLOAD_STATE.RECLAIMING,
      100,
      0,
    );
    const reclaimingBegin = await owner.execute(
      SERVICE_LIFECYCLE_COMMAND.PUBLISH_ARTIFACT,
      {
        action: PUBLISH_ARTIFACT_ACTION.BEGIN,
        artifact_digest: artifactDigest,
        chunk_count: 2,
        manifest: signedManifest,
        media_type: 'application/wasm',
        payload_digest: reclaimingDigest,
        total_size: bytes.length,
      },
      securityContext('postgres'),
    );
    assert.equal(reclaimingBegin.success, false);
    assert.equal(
      reclaimingBegin.errorCode,
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.PAYLOAD_RECLAIMING,
    );
    assert.equal(
      reclaimingBegin.detail.ownerCode,
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
    );
    db.close();
  });
});
