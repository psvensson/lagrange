/**
 * Scenario B (`tidb-distributed-risk-decision`) schema, server-side PL/pgSQL /
 * YSQL / Citus distributed function definitions, Citus shard distribution SQL,
 * and Lagrange colocated WASI service journey contract for the 4 risk services:
 * - `account-risk`
 * - `merchant-risk`
 * - `device-risk`
 * - `related-account-risk`
 */
import {
  objectFreeze,
} from '../harness/real-product-captured-intrinsics.js';

const SCENARIO_B_DDL_STATEMENTS = objectFreeze([
  'DROP TABLE IF EXISTS related_account_events',
  'DROP TABLE IF EXISTS related_accounts',
  'DROP TABLE IF EXISTS device_events',
  'DROP TABLE IF EXISTS devices',
  'DROP TABLE IF EXISTS merchant_events',
  'DROP TABLE IF EXISTS merchants',
  'DROP TABLE IF EXISTS account_events',
  'DROP TABLE IF EXISTS accounts',
  'CREATE TABLE accounts (' +
    'account_id VARCHAR(64) PRIMARY KEY, ' +
    'related_account_id VARCHAR(64) NOT NULL' +
  ')',
  'CREATE TABLE account_events (' +
    'event_id VARCHAR(64) NOT NULL, ' +
    'account_id VARCHAR(64) NOT NULL, ' +
    'amount_cents BIGINT NOT NULL, ' +
    'risk_points BIGINT NOT NULL, ' +
    'flagged INT NOT NULL, ' +
    'cross_entity_alert INT NOT NULL, ' +
    'payload_checksum BIGINT NOT NULL, ' +
    'event_payload TEXT NOT NULL, ' +
    'byte_size INT NOT NULL, ' +
    'PRIMARY KEY (account_id, event_id)' +
  ')',
  'CREATE TABLE merchants (' +
    'merchant_id VARCHAR(64) PRIMARY KEY, ' +
    'category_code INT NOT NULL' +
  ')',
  'CREATE TABLE merchant_events (' +
    'event_id VARCHAR(64) NOT NULL, ' +
    'merchant_id VARCHAR(64) NOT NULL, ' +
    'amount_cents BIGINT NOT NULL, ' +
    'risk_points BIGINT NOT NULL, ' +
    'chargeback_flag INT NOT NULL, ' +
    'payload_checksum BIGINT NOT NULL, ' +
    'event_payload TEXT NOT NULL, ' +
    'byte_size INT NOT NULL, ' +
    'PRIMARY KEY (merchant_id, event_id)' +
  ')',
  'CREATE TABLE devices (' +
    'device_id VARCHAR(64) PRIMARY KEY, ' +
    'os_family VARCHAR(32) NOT NULL' +
  ')',
  'CREATE TABLE device_events (' +
    'event_id VARCHAR(64) NOT NULL, ' +
    'device_id VARCHAR(64) NOT NULL, ' +
    'risk_points BIGINT NOT NULL, ' +
    'failed_auth_count INT NOT NULL, ' +
    'payload_checksum BIGINT NOT NULL, ' +
    'event_payload TEXT NOT NULL, ' +
    'byte_size INT NOT NULL, ' +
    'PRIMARY KEY (device_id, event_id)' +
  ')',
  'CREATE TABLE related_accounts (' +
    'related_account_id VARCHAR(64) PRIMARY KEY, ' +
    'linked_account_id VARCHAR(64) NOT NULL' +
  ')',
  'CREATE TABLE related_account_events (' +
    'event_id VARCHAR(64) NOT NULL, ' +
    'related_account_id VARCHAR(64) NOT NULL, ' +
    'risk_points BIGINT NOT NULL, ' +
    'flagged INT NOT NULL, ' +
    'payload_checksum BIGINT NOT NULL, ' +
    'event_payload TEXT NOT NULL, ' +
    'byte_size INT NOT NULL, ' +
    'PRIMARY KEY (related_account_id, event_id)' +
  ')',
]);

const SCENARIO_B_STAGE_PUSHDOWN_SQL = objectFreeze({
  'account': objectFreeze({
    pg:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      'COALESCE(SUM(amount_cents), 0) AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      'COALESCE(SUM(CASE WHEN cross_entity_alert > 0 THEN 1 ELSE 0 END), 0) ' +
      'AS cross_entity_alert_count ' +
      'FROM account_events WHERE account_id = $1',
    mysql:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      'COALESCE(SUM(amount_cents), 0) AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      'COALESCE(SUM(CASE WHEN cross_entity_alert > 0 THEN 1 ELSE 0 END), 0) ' +
      'AS cross_entity_alert_count ' +
      'FROM account_events WHERE account_id = ?',
  }),
  'merchant': objectFreeze({
    pg:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      'COALESCE(SUM(amount_cents), 0) AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN chargeback_flag > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM merchant_events WHERE merchant_id = $1',
    mysql:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      'COALESCE(SUM(amount_cents), 0) AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN chargeback_flag > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM merchant_events WHERE merchant_id = ?',
  }),
  'device': objectFreeze({
    pg:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      '0 AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN failed_auth_count > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM device_events WHERE device_id = $1',
    mysql:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      '0 AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN failed_auth_count > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM device_events WHERE device_id = ?',
  }),
  'related-account': objectFreeze({
    pg:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      '0 AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM related_account_events WHERE related_account_id = $1',
    mysql:
      'SELECT COUNT(*) AS rows_scanned, ' +
      'COALESCE(SUM(byte_size), 0) AS bytes_scanned, ' +
      '0 AS sum_amount_cents, ' +
      'COALESCE(SUM(risk_points), 0) AS sum_risk_points, ' +
      'COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END), 0) AS flagged_count, ' +
      '0 AS cross_entity_alert_count ' +
      'FROM related_account_events WHERE related_account_id = ?',
  }),
});

const SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL = [
  'CREATE OR REPLACE FUNCTION scenario_b_evaluate_risk_decision(',
  '  p_request_id TEXT,',
  '  p_account_id TEXT,',
  '  p_merchant_id TEXT,',
  '  p_device_id TEXT,',
  '  p_related_account_id TEXT,',
  '  p_amount_cents BIGINT',
  ') RETURNS JSONB LANGUAGE plpgsql AS $$',
  'DECLARE',
  '  acc_rows BIGINT; acc_bytes BIGINT; acc_amt BIGINT; acc_risk BIGINT;',
  '  acc_flag BIGINT; acc_alert BIGINT; acc_score BIGINT;',
  '  mer_rows BIGINT; mer_bytes BIGINT; mer_amt BIGINT; mer_risk BIGINT;',
  '  mer_flag BIGINT; mer_score BIGINT;',
  '  dev_rows BIGINT; dev_bytes BIGINT; dev_risk BIGINT; dev_flag BIGINT;',
  '  rel_rows BIGINT; rel_bytes BIGINT; rel_risk BIGINT; rel_flag BIGINT;',
  '  v_shape TEXT;',
  '  v_stages JSONB := \'[]\'::JSONB;',
  'BEGIN',
  '  SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(amount_cents),0),',
  '         COALESCE(SUM(risk_points),0),',
  '         COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END),0),',
  '         COALESCE(SUM(CASE WHEN cross_entity_alert > 0 THEN 1 ELSE 0 END),0)',
  '    INTO acc_rows, acc_bytes, acc_amt, acc_risk, acc_flag, acc_alert',
  '    FROM account_events WHERE account_id = p_account_id;',
  '  acc_score := acc_risk + (acc_flag * 25);',
  '  v_stages := v_stages || jsonb_build_array(jsonb_build_object(',
  '    \'stageName\', \'account\', \'entityId\', p_account_id,',
  '    \'rowsScanned\', acc_rows, \'bytesScanned\', acc_bytes,',
  '    \'sumAmountCents\', acc_amt, \'sumRiskPoints\', acc_risk,',
  '    \'flaggedCount\', acc_flag, \'crossEntityAlertCount\', acc_alert',
  '  ));',
  '  IF acc_score < 1000 THEN',
  '    v_shape := \'local-only\';',
  '  ELSIF acc_score >= 5000 AND acc_alert > 0 THEN',
  '    v_shape := \'fan-out\';',
  '    SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(amount_cents),0),',
  '           COALESCE(SUM(risk_points),0),',
  '           COALESCE(SUM(CASE WHEN chargeback_flag > 0 THEN 1 ELSE 0 END),0)',
  '      INTO mer_rows, mer_bytes, mer_amt, mer_risk, mer_flag',
  '      FROM merchant_events WHERE merchant_id = p_merchant_id;',
  '    SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(risk_points),0),',
  '           COALESCE(SUM(CASE WHEN failed_auth_count > 0 THEN 1 ELSE 0 END),0)',
  '      INTO dev_rows, dev_bytes, dev_risk, dev_flag',
  '      FROM device_events WHERE device_id = p_device_id;',
  '    SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(risk_points),0),',
  '           COALESCE(SUM(CASE WHEN flagged > 0 THEN 1 ELSE 0 END),0)',
  '      INTO rel_rows, rel_bytes, rel_risk, rel_flag',
  '      FROM related_account_events WHERE related_account_id = p_related_account_id;',
  '    v_stages := v_stages || jsonb_build_array(',
  '      jsonb_build_object(\'stageName\', \'merchant\', \'entityId\', p_merchant_id,',
  '        \'rowsScanned\', mer_rows, \'bytesScanned\', mer_bytes,',
  '        \'sumAmountCents\', mer_amt, \'sumRiskPoints\', mer_risk,',
  '        \'flaggedCount\', mer_flag, \'crossEntityAlertCount\', 0),',
  '      jsonb_build_object(\'stageName\', \'device\', \'entityId\', p_device_id,',
  '        \'rowsScanned\', dev_rows, \'bytesScanned\', dev_bytes,',
  '        \'sumAmountCents\', 0, \'sumRiskPoints\', dev_risk,',
  '        \'flaggedCount\', dev_flag, \'crossEntityAlertCount\', 0),',
  '      jsonb_build_object(\'stageName\', \'related-account\', \'entityId\', p_related_account_id,',
  '        \'rowsScanned\', rel_rows, \'bytesScanned\', rel_bytes,',
  '        \'sumAmountCents\', 0, \'sumRiskPoints\', rel_risk,',
  '        \'flaggedCount\', rel_flag, \'crossEntityAlertCount\', 0)',
  '    );',
  '  ELSE',
  '    SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(amount_cents),0),',
  '           COALESCE(SUM(risk_points),0),',
  '           COALESCE(SUM(CASE WHEN chargeback_flag > 0 THEN 1 ELSE 0 END),0)',
  '      INTO mer_rows, mer_bytes, mer_amt, mer_risk, mer_flag',
  '      FROM merchant_events WHERE merchant_id = p_merchant_id;',
  '    mer_score := mer_risk + (mer_flag * 25);',
  '    v_stages := v_stages || jsonb_build_array(jsonb_build_object(',
  '      \'stageName\', \'merchant\', \'entityId\', p_merchant_id,',
  '      \'rowsScanned\', mer_rows, \'bytesScanned\', mer_bytes,',
  '      \'sumAmountCents\', mer_amt, \'sumRiskPoints\', mer_risk,',
  '      \'flaggedCount\', mer_flag, \'crossEntityAlertCount\', 0',
  '    ));',
  '    IF mer_score >= 2000 THEN',
  '      v_shape := \'sequential\';',
  '      SELECT COUNT(*), COALESCE(SUM(byte_size),0), COALESCE(SUM(risk_points),0),',
  '             COALESCE(SUM(CASE WHEN failed_auth_count > 0 THEN 1 ELSE 0 END),0)',
  '        INTO dev_rows, dev_bytes, dev_risk, dev_flag',
  '        FROM device_events WHERE device_id = p_device_id;',
  '      v_stages := v_stages || jsonb_build_array(jsonb_build_object(',
  '        \'stageName\', \'device\', \'entityId\', p_device_id,',
  '        \'rowsScanned\', dev_rows, \'bytesScanned\', dev_bytes,',
  '        \'sumAmountCents\', 0, \'sumRiskPoints\', dev_risk,',
  '        \'flaggedCount\', dev_flag, \'crossEntityAlertCount\', 0',
  '      ));',
  '    ELSE',
  '      v_shape := \'one-remote-stage\';',
  '    END IF;',
  '  END IF;',
  '  RETURN jsonb_build_object(',
  '    \'requestId\', p_request_id,',
  '    \'actualGraphShape\', v_shape,',
  '    \'stages\', v_stages',
  '  );',
  'END;',
  '$$;',
].join('\n');

const SCENARIO_B_PLPGSQL_INVOKE_SQL =
  'SELECT scenario_b_evaluate_risk_decision($1, $2, $3, $4, $5, $6) AS decision_json';

const SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS = objectFreeze([
  'SELECT create_distributed_table(\'accounts\', \'account_id\')',
  'SELECT create_distributed_table(\'account_events\', \'account_id\', ' +
    'colocate_with => \'accounts\')',
  'SELECT create_distributed_table(\'merchants\', \'merchant_id\')',
  'SELECT create_distributed_table(\'merchant_events\', \'merchant_id\', ' +
    'colocate_with => \'merchants\')',
  'SELECT create_distributed_table(\'devices\', \'device_id\')',
  'SELECT create_distributed_table(\'device_events\', \'device_id\', ' +
    'colocate_with => \'devices\')',
  'SELECT create_distributed_table(\'related_accounts\', \'related_account_id\')',
  'SELECT create_distributed_table(\'related_account_events\', \'related_account_id\', ' +
    'colocate_with => \'related_accounts\')',
]);

const SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL =
  'SELECT create_distributed_function(' +
  '\'scenario_b_evaluate_risk_decision(text, text, text, text, text, bigint)\', ' +
  '\'p_account_id\', colocate_with => \'accounts\')';

const SCENARIO_B_RISK_SERVICE_NAMES = objectFreeze([
  'account-risk',
  'merchant-risk',
  'device-risk',
  'related-account-risk',
]);

const SCENARIO_B_RISK_CALL_BINDINGS = objectFreeze({
  'account': 'account-risk',
  'merchant': 'merchant-risk',
  'device': 'device-risk',
  'related-account': 'related-account-risk',
});

const SCENARIO_B_STAGE_ROWS_SQL = objectFreeze({
  'account': objectFreeze({
    pg:
      'SELECT event_id, account_id, amount_cents, risk_points, flagged, ' +
      'cross_entity_alert, payload_checksum, event_payload, byte_size ' +
      'FROM account_events WHERE account_id = $1 ORDER BY event_id ASC',
    mysql:
      'SELECT event_id, account_id, amount_cents, risk_points, flagged, ' +
      'cross_entity_alert, payload_checksum, event_payload, byte_size ' +
      'FROM account_events WHERE account_id = ? ORDER BY event_id ASC',
  }),
  'merchant': objectFreeze({
    pg:
      'SELECT event_id, merchant_id, amount_cents, risk_points, chargeback_flag, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM merchant_events WHERE merchant_id = $1 ORDER BY event_id ASC',
    mysql:
      'SELECT event_id, merchant_id, amount_cents, risk_points, chargeback_flag, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM merchant_events WHERE merchant_id = ? ORDER BY event_id ASC',
  }),
  'device': objectFreeze({
    pg:
      'SELECT event_id, device_id, risk_points, failed_auth_count, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM device_events WHERE device_id = $1 ORDER BY event_id ASC',
    mysql:
      'SELECT event_id, device_id, risk_points, failed_auth_count, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM device_events WHERE device_id = ? ORDER BY event_id ASC',
  }),
  'related-account': objectFreeze({
    pg:
      'SELECT event_id, related_account_id, risk_points, flagged, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM related_account_events WHERE related_account_id = $1 ORDER BY event_id ASC',
    mysql:
      'SELECT event_id, related_account_id, risk_points, flagged, ' +
      'payload_checksum, event_payload, byte_size ' +
      'FROM related_account_events WHERE related_account_id = ? ORDER BY event_id ASC',
  }),
});

const SCENARIO_B_BATCHED_STAGE_SPECS = objectFreeze({
  'account': objectFreeze({
    columns:
      'event_id, account_id, amount_cents, risk_points, flagged, ' +
      'cross_entity_alert, payload_checksum, event_payload, byte_size',
    entityCol: 'account_id',
    priority: 0,
    table: 'account_events',
  }),
  'merchant': objectFreeze({
    columns:
      'event_id, merchant_id, amount_cents, risk_points, chargeback_flag, ' +
      'payload_checksum, event_payload, byte_size',
    entityCol: 'merchant_id',
    priority: 1,
    table: 'merchant_events',
  }),
  'device': objectFreeze({
    columns:
      'event_id, device_id, risk_points, failed_auth_count, ' +
      'payload_checksum, event_payload, byte_size',
    entityCol: 'device_id',
    priority: 2,
    table: 'device_events',
  }),
  'related-account': objectFreeze({
    columns:
      'event_id, related_account_id, risk_points, flagged, ' +
      'payload_checksum, event_payload, byte_size',
    entityCol: 'related_account_id',
    priority: 3,
    table: 'related_account_events',
  }),
});

const SCENARIO_B_CREATE_TABLE_DEFINITIONS = objectFreeze([
  objectFreeze({
    body: 'account_id VARCHAR(64) PRIMARY KEY, related_account_id VARCHAR(64) NOT NULL',
    pgBody:
      'account_id VARCHAR(64) COLLATE "C" PRIMARY KEY, ' +
      'related_account_id VARCHAR(64) COLLATE "C" NOT NULL',
    nonClusteredBody:
      'account_id VARCHAR(64) NOT NULL, related_account_id VARCHAR(64) NOT NULL, ' +
      'PRIMARY KEY (account_id) NONCLUSTERED',
    tableName: 'accounts',
  }),
  objectFreeze({
    body:
      'event_id VARCHAR(64) NOT NULL, account_id VARCHAR(64) NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'flagged INT NOT NULL, cross_entity_alert INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (account_id, event_id)',
    pgBody:
      'event_id VARCHAR(64) COLLATE "C" NOT NULL, account_id VARCHAR(64) COLLATE "C" NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'flagged INT NOT NULL, cross_entity_alert INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (account_id, event_id)',
    nonClusteredBody:
      'event_id VARCHAR(64) NOT NULL, account_id VARCHAR(64) NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'flagged INT NOT NULL, cross_entity_alert INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (account_id, event_id) NONCLUSTERED',
    tableName: 'account_events',
  }),
  objectFreeze({
    body: 'merchant_id VARCHAR(64) PRIMARY KEY, category_code INT NOT NULL',
    pgBody: 'merchant_id VARCHAR(64) COLLATE "C" PRIMARY KEY, category_code INT NOT NULL',
    nonClusteredBody:
      'merchant_id VARCHAR(64) NOT NULL, category_code INT NOT NULL, ' +
      'PRIMARY KEY (merchant_id) NONCLUSTERED',
    tableName: 'merchants',
  }),
  objectFreeze({
    body:
      'event_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(64) NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'chargeback_flag INT NOT NULL, payload_checksum BIGINT NOT NULL, ' +
      'event_payload TEXT NOT NULL, byte_size INT NOT NULL, ' +
      'PRIMARY KEY (merchant_id, event_id)',
    pgBody:
      'event_id VARCHAR(64) COLLATE "C" NOT NULL, merchant_id VARCHAR(64) COLLATE "C" NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'chargeback_flag INT NOT NULL, payload_checksum BIGINT NOT NULL, ' +
      'event_payload TEXT NOT NULL, byte_size INT NOT NULL, ' +
      'PRIMARY KEY (merchant_id, event_id)',
    nonClusteredBody:
      'event_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(64) NOT NULL, ' +
      'amount_cents BIGINT NOT NULL, risk_points BIGINT NOT NULL, ' +
      'chargeback_flag INT NOT NULL, payload_checksum BIGINT NOT NULL, ' +
      'event_payload TEXT NOT NULL, byte_size INT NOT NULL, ' +
      'PRIMARY KEY (merchant_id, event_id) NONCLUSTERED',
    tableName: 'merchant_events',
  }),
  objectFreeze({
    body: 'device_id VARCHAR(64) PRIMARY KEY, os_family VARCHAR(32) NOT NULL',
    pgBody: 'device_id VARCHAR(64) COLLATE "C" PRIMARY KEY, os_family VARCHAR(32) NOT NULL',
    nonClusteredBody:
      'device_id VARCHAR(64) NOT NULL, os_family VARCHAR(32) NOT NULL, ' +
      'PRIMARY KEY (device_id) NONCLUSTERED',
    tableName: 'devices',
  }),
  objectFreeze({
    body:
      'event_id VARCHAR(64) NOT NULL, device_id VARCHAR(64) NOT NULL, ' +
      'risk_points BIGINT NOT NULL, failed_auth_count INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (device_id, event_id)',
    pgBody:
      'event_id VARCHAR(64) COLLATE "C" NOT NULL, device_id VARCHAR(64) COLLATE "C" NOT NULL, ' +
      'risk_points BIGINT NOT NULL, failed_auth_count INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (device_id, event_id)',
    nonClusteredBody:
      'event_id VARCHAR(64) NOT NULL, device_id VARCHAR(64) NOT NULL, ' +
      'risk_points BIGINT NOT NULL, failed_auth_count INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (device_id, event_id) NONCLUSTERED',
    tableName: 'device_events',
  }),
  objectFreeze({
    body: 'related_account_id VARCHAR(64) PRIMARY KEY, linked_account_id VARCHAR(64) NOT NULL',
    pgBody:
      'related_account_id VARCHAR(64) COLLATE "C" PRIMARY KEY, ' +
      'linked_account_id VARCHAR(64) COLLATE "C" NOT NULL',
    nonClusteredBody:
      'related_account_id VARCHAR(64) NOT NULL, linked_account_id VARCHAR(64) NOT NULL, ' +
      'PRIMARY KEY (related_account_id) NONCLUSTERED',
    tableName: 'related_accounts',
  }),
  objectFreeze({
    body:
      'event_id VARCHAR(64) NOT NULL, related_account_id VARCHAR(64) NOT NULL, ' +
      'risk_points BIGINT NOT NULL, flagged INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (related_account_id, event_id)',
    pgBody:
      'event_id VARCHAR(64) COLLATE "C" NOT NULL, ' +
      'related_account_id VARCHAR(64) COLLATE "C" NOT NULL, ' +
      'risk_points BIGINT NOT NULL, flagged INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (related_account_id, event_id)',
    nonClusteredBody:
      'event_id VARCHAR(64) NOT NULL, related_account_id VARCHAR(64) NOT NULL, ' +
      'risk_points BIGINT NOT NULL, flagged INT NOT NULL, ' +
      'payload_checksum BIGINT NOT NULL, event_payload TEXT NOT NULL, ' +
      'byte_size INT NOT NULL, PRIMARY KEY (related_account_id, event_id) NONCLUSTERED',
    tableName: 'related_account_events',
  }),
]);

const SCENARIO_B_DROP_TABLE_STATEMENTS = objectFreeze([
  'DROP TABLE IF EXISTS related_account_events',
  'DROP TABLE IF EXISTS related_accounts',
  'DROP TABLE IF EXISTS device_events',
  'DROP TABLE IF EXISTS devices',
  'DROP TABLE IF EXISTS merchant_events',
  'DROP TABLE IF EXISTS merchants',
  'DROP TABLE IF EXISTS account_events',
  'DROP TABLE IF EXISTS accounts',
]);

const SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL = objectFreeze({
  pg: objectFreeze([
    'CREATE INDEX IF NOT EXISTS idx_account_events_entity_flagged_event ' +
      'ON account_events (account_id, flagged, event_id)',
    'CREATE INDEX IF NOT EXISTS idx_merchant_events_entity_flagged_event ' +
      'ON merchant_events (merchant_id, chargeback_flag, event_id)',
    'CREATE INDEX IF NOT EXISTS idx_device_events_entity_flagged_event ' +
      'ON device_events (device_id, failed_auth_count, event_id)',
    'CREATE INDEX IF NOT EXISTS idx_related_account_events_entity_flagged_event ' +
      'ON related_account_events (related_account_id, flagged, event_id)',
  ]),
  tidb: objectFreeze([
    'CREATE INDEX idx_account_events_entity_flagged_event ' +
      'ON account_events (account_id, flagged, event_id)',
    'CREATE INDEX idx_merchant_events_entity_flagged_event ' +
      'ON merchant_events (merchant_id, chargeback_flag, event_id)',
    'CREATE INDEX idx_device_events_entity_flagged_event ' +
      'ON device_events (device_id, failed_auth_count, event_id)',
    'CREATE INDEX idx_related_account_events_entity_flagged_event ' +
      'ON related_account_events (related_account_id, flagged, event_id)',
  ]),
});

const SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL = [
  'CREATE OR REPLACE FUNCTION scenario_b_v2_evaluate_risk_decision(',
  '  p_request_id TEXT,',
  '  p_account_id TEXT,',
  '  p_amount_cents BIGINT,',
  '  p_max_depth INT DEFAULT 3,',
  '  p_max_child_calls_per_stage INT DEFAULT 4,',
  '  p_max_total_child_calls INT DEFAULT 12,',
  '  p_time_cutoff_sec BIGINT DEFAULT 1730000000',
  ') RETURNS JSONB LANGUAGE plpgsql AS $$',
  'DECLARE',
  '  v_stage_depth_cap INT := CASE WHEN p_max_depth <= 3 THEN 4 ELSE p_max_depth END;',
  '  v_visited_keys TEXT[] := ARRAY[\'account:\' || p_account_id];',
  '  v_stack JSONB := jsonb_build_array(jsonb_build_object(',
  '    \'stageName\', \'account\', \'entityId\', p_account_id, \'depth\', 1,',
  '    \'parentStage\', NULL, \'parentEntityId\', NULL,',
  '    \'ancestors\', to_jsonb(ARRAY[\'account:\' || p_account_id])',
  '  ));',
  '  v_frame JSONB;',
  '  v_stage_name TEXT; v_entity_id TEXT; v_depth INT;',
  '  v_parent_stage TEXT; v_parent_entity_id TEXT;',
  '  v_ancestors TEXT[]; v_next_ancestors TEXT[];',
  '  v_rows_scanned BIGINT; v_bytes_scanned BIGINT; v_sum_amount BIGINT;',
  '  v_sum_risk BIGINT; v_flagged_count BIGINT; v_alert_count BIGINT; v_score_bps BIGINT;',
  '  v_acc BIGINT; v_bytes BYTEA; v_len INT; v_i INT; v_is_flagged BOOLEAN;',
  '  v_ts_part TEXT; v_links_part TEXT; v_raw_links TEXT; v_ts BIGINT;',
  '  v_stage_links TEXT[]; v_sorted_links TEXT[]; v_tok TEXT;',
  '  v_child_stage TEXT; v_child_entity TEXT; v_child_key TEXT; v_child_depth INT;',
  '  v_stage_child_count INT; v_total_child_calls INT := 0;',
  '  v_max_observed_depth INT := 1; v_visited_stage_count INT := 0;',
  '  v_dedup_count INT := 0; v_cycle_count INT := 0; v_pruned_count INT := 0;',
  '  v_total_score_bps BIGINT := 0; v_total_rows BIGINT := 0;',
  '  v_total_bytes BIGINT := 0; v_total_emitted BIGINT := 0;',
  '  v_stage_json TEXT; v_stage_digest TEXT;',
  '  v_stage_order TEXT[] := ARRAY[]::TEXT[];',
  '  v_stage_entries JSONB := \'{}\'::JSONB;',
  '  v_edge_texts TEXT[] := ARRAY[]::TEXT[];',
  '  v_admitted_frames JSONB; v_propagate BOOLEAN;',
  '  v_shape TEXT; v_decision TEXT; v_seq_rounds INT;',
  '  v_rolled_pairs TEXT[] := ARRAY[]::TEXT[];',
  '  v_rolled_json_entries TEXT; v_stage_key TEXT; v_stage_arr JSONB; v_rolled_val TEXT;',
  '  v_edges_json TEXT; v_trace_json TEXT; v_graph_trace_digest TEXT;',
  '  v_decision_payload_text TEXT; v_decision_bytes INT; v_oracle_digest TEXT;',
  '  v_cur REFCURSOR;',
  '  r_ev RECORD;',
  'BEGIN',
  '  WHILE jsonb_array_length(v_stack) > 0 LOOP',
  '    v_frame := v_stack -> (jsonb_array_length(v_stack) - 1);',
  '    v_stack := v_stack - (jsonb_array_length(v_stack) - 1);',
  '    v_stage_name := v_frame ->> \'stageName\';',
  '    v_entity_id := v_frame ->> \'entityId\';',
  '    v_depth := (v_frame ->> \'depth\')::INT;',
  '    v_parent_stage := v_frame ->> \'parentStage\';',
  '    v_parent_entity_id := v_frame ->> \'parentEntityId\';',
  '    SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_ancestors',
  '      FROM jsonb_array_elements_text(v_frame -> \'ancestors\') AS x;',
  '    v_rows_scanned := 0; v_bytes_scanned := 0; v_sum_amount := 0;',
  '    v_sum_risk := 0; v_flagged_count := 0; v_alert_count := 0;',
  '    v_stage_links := ARRAY[]::TEXT[];',
  '    IF v_stage_name = \'account\' THEN',
  '      OPEN v_cur FOR',
  '        SELECT event_id, amount_cents, risk_points, flagged AS flag_val,',
  '               cross_entity_alert AS alert_val, payload_checksum, event_payload, byte_size',
  '          FROM account_events WHERE account_id = v_entity_id',
  '          ORDER BY event_id COLLATE "C" ASC;',
  '    ELSIF v_stage_name = \'merchant\' THEN',
  '      OPEN v_cur FOR',
  '        SELECT event_id, amount_cents, risk_points, chargeback_flag AS flag_val,',
  '               0 AS alert_val, payload_checksum, event_payload, byte_size',
  '          FROM merchant_events WHERE merchant_id = v_entity_id',
  '          ORDER BY event_id COLLATE "C" ASC;',
  '    ELSIF v_stage_name = \'device\' THEN',
  '      OPEN v_cur FOR',
  '        SELECT event_id, 0::BIGINT AS amount_cents, risk_points, failed_auth_count AS flag_val,',
  '               0 AS alert_val, payload_checksum, event_payload, byte_size',
  '          FROM device_events WHERE device_id = v_entity_id',
  '          ORDER BY event_id COLLATE "C" ASC;',
  '    ELSIF v_stage_name = \'related-account\' THEN',
  '      OPEN v_cur FOR',
  '        SELECT event_id, 0::BIGINT AS amount_cents, risk_points, flagged AS flag_val,',
  '               0 AS alert_val, payload_checksum, event_payload, byte_size',
  '          FROM related_account_events WHERE related_account_id = v_entity_id',
  '          ORDER BY event_id COLLATE "C" ASC;',
  '    ELSE',
  '      RAISE EXCEPTION \'SCENARIO_B_UNKNOWN_STAGE: %\', v_stage_name;',
  '    END IF;',
  '    LOOP',
  '      FETCH v_cur INTO r_ev;',
  '      EXIT WHEN NOT FOUND;',
  '      v_acc := 0;',
  '      v_bytes := convert_to(r_ev.event_payload, \'UTF8\');',
  '      v_len := octet_length(v_bytes);',
  '      FOR v_i IN 0..(v_len - 1) LOOP',
  '        v_acc := ((v_acc * 33) + get_byte(v_bytes, v_i)) % 10007;',
  '      END LOOP;',
  '      IF v_acc <> r_ev.payload_checksum THEN',
  '        CLOSE v_cur;',
  '        RAISE EXCEPTION \'SCENARIO_B_ROW_CHECKSUM_MISMATCH: %:% expected %, got %\',',
  '          v_stage_name, v_entity_id, v_acc, r_ev.payload_checksum;',
  '      END IF;',
  '      v_is_flagged := COALESCE(r_ev.flag_val, 0) > 0;',
  '      v_rows_scanned := v_rows_scanned + 1;',
  '      v_bytes_scanned := v_bytes_scanned + COALESCE(r_ev.byte_size, 0);',
  '      v_sum_amount := v_sum_amount + COALESCE(r_ev.amount_cents, 0);',
  '      v_sum_risk := v_sum_risk + COALESCE(r_ev.risk_points, 0);',
  '      IF v_is_flagged THEN v_flagged_count := v_flagged_count + 1; END IF;',
  '      IF COALESCE(r_ev.alert_val, 0) > 0 THEN v_alert_count := v_alert_count + 1; END IF;',
  '      IF v_is_flagged AND left(r_ev.event_payload, 3) = \'v2|\' THEN',
  '        v_ts_part := split_part(r_ev.event_payload, \'|\', 2);',
  '        v_links_part := split_part(r_ev.event_payload, \'|\', 3);',
  '        IF left(v_ts_part, 3) = \'ts=\' AND left(v_links_part, 6) = \'links=\' THEN',
  '          v_ts := substring(v_ts_part FROM 4)::BIGINT;',
  '          v_raw_links := substring(v_links_part FROM 7);',
  '          IF v_ts <= p_time_cutoff_sec AND v_raw_links <> \'\' AND v_raw_links <> \'none\' THEN',
  '            v_stage_links := v_stage_links || string_to_array(v_raw_links, \',\');',
  '          END IF;',
  '        END IF;',
  '      END IF;',
  '    END LOOP;',
  '    CLOSE v_cur;',
  '    IF v_rows_scanned = 0 THEN',
  '      RAISE EXCEPTION \'SCENARIO_B_STAGE_EMPTY: No matching rows for %:%\',',
  '        v_stage_name, v_entity_id;',
  '    END IF;',
  '    v_score_bps := v_sum_risk + (v_flagged_count * 25);',
  '    v_stage_json := format(',
  '      \'{"stageName":%s,"entityId":%s,"rowsScanned":%s,"bytesScanned":%s,\' ||',
  '      \'"sumAmountCents":%s,"sumRiskPoints":%s,"flaggedCount":%s,\' ||',
  '      \'"crossEntityAlertCount":%s,"scoreBps":%s}\',',
  '      to_json(v_stage_name), to_json(v_entity_id), v_rows_scanned, v_bytes_scanned,',
  '      v_sum_amount, v_sum_risk, v_flagged_count, v_alert_count, v_score_bps',
  '    );',
  '    v_stage_digest := encode(sha256(convert_to(v_stage_json, \'UTF8\')), \'hex\');',
  '    v_visited_stage_count := v_visited_stage_count + 1;',
  '    v_total_score_bps := v_total_score_bps + v_score_bps;',
  '    v_total_rows := v_total_rows + v_rows_scanned;',
  '    v_total_bytes := v_total_bytes + v_bytes_scanned;',
  '    v_total_emitted := v_total_emitted + 64;',
  '    IF NOT (v_stage_name = ANY(v_stage_order)) THEN',
  '      v_stage_order := array_append(v_stage_order, v_stage_name);',
  '      v_stage_entries := jsonb_set(v_stage_entries, ARRAY[v_stage_name], \'[]\'::JSONB);',
  '    END IF;',
  '    v_stage_entries := jsonb_set(',
  '      v_stage_entries, ARRAY[v_stage_name],',
  '      (v_stage_entries -> v_stage_name) || jsonb_build_array(',
  '        jsonb_build_object(\'entityId\', v_entity_id, \'stageDigest\', v_stage_digest)',
  '      )',
  '    );',
  '    IF v_parent_stage IS NOT NULL THEN',
  '      v_edge_texts := array_append(',
  '        v_edge_texts,',
  '        v_depth || \':\' || v_parent_stage || \':\' || v_parent_entity_id || \'->\' ||',
  '        v_stage_name || \':\' || v_entity_id || \':\' || v_stage_digest',
  '      );',
  '    END IF;',
  '    v_propagate := (v_stage_name = \'account\' AND v_score_bps >= 1000)',
  '      OR (v_stage_name = \'merchant\' AND v_score_bps >= 2000)',
  '      OR (v_stage_name = \'device\' AND v_score_bps >= 1800)',
  '      OR (v_stage_name = \'related-account\' AND v_score_bps >= 2000);',
  '    IF v_propagate AND array_length(v_stage_links, 1) IS NOT NULL THEN',
  '      SELECT COALESCE(array_agg(token ORDER BY prio ASC, eid COLLATE "C" ASC), ARRAY[]::TEXT[])',
  '        INTO v_sorted_links',
  '        FROM (',
  '          SELECT DISTINCT tok AS token,',
  '            CASE split_part(tok, \':\', 1)',
  '              WHEN \'account\' THEN 0 WHEN \'merchant\' THEN 1',
  '              WHEN \'device\' THEN 2 WHEN \'related-account\' THEN 3 ELSE 99 END AS prio,',
  '            substring(tok FROM position(\':\' IN tok) + 1) AS eid',
  '          FROM unnest(v_stage_links) AS tok',
  '          WHERE position(\':\' IN tok) > 1 AND position(\':\' IN tok) < char_length(tok)',
  '            AND split_part(tok, \':\', 1) IN',
  '              (\'account\', \'merchant\', \'device\', \'related-account\')',
  '        ) sub;',
  '      v_admitted_frames := \'[]\'::JSONB;',
  '      v_child_depth := v_depth + 1;',
  '      v_stage_child_count := 0;',
  '      FOREACH v_tok IN ARRAY v_sorted_links LOOP',
  '        v_child_stage := split_part(v_tok, \':\', 1);',
  '        v_child_entity := substring(v_tok FROM position(\':\' IN v_tok) + 1);',
  '        v_child_key := v_child_stage || \':\' || v_child_entity;',
  '        IF v_child_key = ANY(v_ancestors) THEN',
  '          v_cycle_count := v_cycle_count + 1;',
  '        ELSIF v_child_key = ANY(v_visited_keys) THEN',
  '          v_dedup_count := v_dedup_count + 1;',
  '        ELSIF v_child_depth > v_stage_depth_cap',
  '           OR v_stage_child_count >= p_max_child_calls_per_stage',
  '           OR v_total_child_calls >= p_max_total_child_calls THEN',
  '          v_pruned_count := v_pruned_count + 1;',
  '        ELSE',
  '          v_visited_keys := array_append(v_visited_keys, v_child_key);',
  '          v_stage_child_count := v_stage_child_count + 1;',
  '          v_total_child_calls := v_total_child_calls + 1;',
  '          IF v_child_depth > v_max_observed_depth THEN',
  '            v_max_observed_depth := v_child_depth;',
  '          END IF;',
  '          v_next_ancestors := array_append(v_ancestors, v_child_key);',
  '          v_admitted_frames := v_admitted_frames || jsonb_build_array(jsonb_build_object(',
  '            \'stageName\', v_child_stage, \'entityId\', v_child_entity,',
  '            \'depth\', v_child_depth, \'parentStage\', v_stage_name,',
  '            \'parentEntityId\', v_entity_id, \'ancestors\', to_jsonb(v_next_ancestors)',
  '          ));',
  '        END IF;',
  '      END LOOP;',
  '      FOR v_i IN REVERSE (jsonb_array_length(v_admitted_frames) - 1)..0 LOOP',
  '        v_stack := v_stack || jsonb_build_array(v_admitted_frames -> v_i);',
  '      END LOOP;',
  '    END IF;',
  '  END LOOP;',
  '  IF v_visited_stage_count <= 1 OR v_max_observed_depth <= 1 THEN',
  '    v_shape := \'local-only\';',
  '  ELSIF v_max_observed_depth = 2 THEN',
  '    v_shape := CASE WHEN v_visited_stage_count <= 2',
  '      THEN \'one-remote-stage\' ELSE \'fan-out\' END;',
  '  ELSIF v_max_observed_depth = 3 THEN',
  '    v_shape := CASE WHEN v_visited_stage_count = 3 THEN \'sequential\'',
  '      WHEN v_visited_stage_count <= 8 THEN \'nested-two-hop-fanout\'',
  '      ELSE \'nested-wide-correlation\' END;',
  '  ELSIF v_cycle_count > 0 OR v_visited_stage_count > 4 THEN',
  '    v_shape := \'nested-cycle-bounded-dag\';',
  '  ELSE',
  '    v_shape := \'nested-three-hop-chain\';',
  '  END IF;',
  '  v_decision := CASE WHEN v_total_score_bps >= 6000 THEN \'BLOCK\'',
  '    WHEN v_total_score_bps >= 1500 THEN \'REVIEW\' ELSE \'APPROVE\' END;',
  '  v_seq_rounds := GREATEST(0, v_max_observed_depth - 1);',
  '  FOREACH v_stage_key IN ARRAY v_stage_order LOOP',
  '    v_stage_arr := v_stage_entries -> v_stage_key;',
  '    IF jsonb_array_length(v_stage_arr) = 1 THEN',
  '      v_rolled_val := (v_stage_arr -> 0) ->> \'stageDigest\';',
  '    ELSE',
  '      SELECT encode(sha256(convert_to(',
  '        \'[\' || string_agg(to_json((el ->> \'entityId\') || \':\' || (el ->> \'stageDigest\'))::TEXT, \',\' ORDER BY ord) || \']\',',
  '        \'UTF8\'',
  '      )), \'hex\') INTO v_rolled_val',
  '      FROM jsonb_array_elements(v_stage_arr) WITH ORDINALITY AS t(el, ord);',
  '    END IF;',
  '    v_rolled_pairs := array_append(',
  '      v_rolled_pairs, to_json(v_stage_key)::TEXT || \':\' || to_json(v_rolled_val)::TEXT',
  '    );',
  '  END LOOP;',
  '  v_rolled_json_entries := COALESCE(array_to_string(v_rolled_pairs, \',\'), \'\');',
  '  SELECT COALESCE(string_agg(to_json(e)::TEXT, \',\' ORDER BY ord), \'\') INTO v_edges_json',
  '    FROM unnest(v_edge_texts) WITH ORDINALITY AS t(e, ord);',
  '  v_trace_json := format(',
  '    \'{"actualGraphShape":%s,"budgetPrunedCount":%s,"cycleRefusedCount":%s,\' ||',
  '    \'"deduplicatedBranchCount":%s,"edges":[%s],"maxObservedDepth":%s,"visitedStageCount":%s}\',',
  '    to_json(v_shape), v_pruned_count, v_cycle_count, v_dedup_count,',
  '    v_edges_json, v_max_observed_depth, v_visited_stage_count',
  '  );',
  '  v_graph_trace_digest := encode(sha256(convert_to(v_trace_json, \'UTF8\')), \'hex\');',
  '  v_decision_payload_text := format(',
  '    \'{"requestId":%s,"workloadVersion":"scenario-b-dynamic-investigation-v2",\' ||',
  '    \'"actualGraphShape":%s,"decision":%s,"totalScoreBps":%s,"maxObservedDepth":%s,\' ||',
  '    \'"visitedStageCount":%s,"deduplicatedBranchCount":%s,"cycleRefusedCount":%s,\' ||',
  '    \'"budgetPrunedCount":%s,"stageDigests":{%s},"graphTraceDigest":%s}\',',
  '    to_json(p_request_id), to_json(v_shape), to_json(v_decision), v_total_score_bps,',
  '    v_max_observed_depth, v_visited_stage_count, v_dedup_count, v_cycle_count,',
  '    v_pruned_count, v_rolled_json_entries, to_json(v_graph_trace_digest)',
  '  );',
  '  v_decision_bytes := octet_length(convert_to(v_decision_payload_text, \'UTF8\'));',
  '  IF v_decision_bytes > 1024 THEN',
  '    RAISE EXCEPTION \'Scenario B v2 decision payload exceeds 1 KiB limit\';',
  '  END IF;',
  '  v_oracle_digest := encode(sha256(convert_to(v_decision_payload_text, \'UTF8\')), \'hex\');',
  '  RETURN jsonb_build_object(',
  '    \'requestId\', p_request_id,',
  '    \'workloadVersion\', \'scenario-b-dynamic-investigation-v2\',',
  '    \'actualGraphShape\', v_shape,',
  '    \'decision\', v_decision,',
  '    \'totalScoreBps\', v_total_score_bps,',
  '    \'sequentialRemoteRounds\', v_seq_rounds,',
  '    \'maxObservedDepth\', v_max_observed_depth,',
  '    \'visitedStageCount\', v_visited_stage_count,',
  '    \'deduplicatedBranchCount\', v_dedup_count,',
  '    \'cycleRefusedCount\', v_cycle_count,',
  '    \'budgetPrunedCount\', v_pruned_count,',
  '    \'totalRowsScanned\', v_total_rows,',
  '    \'totalBytesScanned\', v_total_bytes,',
  '    \'totalEmittedBytes\', v_total_emitted,',
  '    \'decisionBytes\', v_decision_bytes,',
  '    \'stageDigests\', (\'{\' || v_rolled_json_entries || \'}\')::JSONB,',
  '    \'graphTraceDigest\', v_graph_trace_digest,',
  '    \'oracleDigest\', v_oracle_digest',
  '  );',
  'END;',
  '$$;',
].join('\n');

const SCENARIO_B_V2_PLPGSQL_INVOKE_SQL =
  'SELECT scenario_b_v2_evaluate_risk_decision($1, $2, $3, $4, $5, $6, $7) AS decision_json';

const SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL =
  'SELECT create_distributed_function(' +
  '\'scenario_b_v2_evaluate_risk_decision(text, text, bigint, int, int, int, bigint)\', ' +
  '\'p_account_id\', colocate_with => \'accounts\')';

function buildScenarioBBatchedStageRowsQuery({stageName, entityIds, dialect = 'mysql'}) {
  const spec = SCENARIO_B_BATCHED_STAGE_SPECS[stageName];
  if (!spec) {
    throw new Error(`Unsupported Scenario B stageName for batched query: ${stageName}`);
  }
  if (!Array.isArray(entityIds) || entityIds.length === 0) {
    throw new Error(`Batched query for stage "${stageName}" requires non-empty entityIds`);
  }
  const uniqueIds = [...new Set(entityIds.map((id) => String(id)))].sort();
  const placeholders = uniqueIds.map((_, idx) => (dialect === 'pg' ? `$${idx + 1}` : '?'));
  const sql =
    `SELECT ${spec.columns} FROM ${spec.table} ` +
    `WHERE ${spec.entityCol} IN (${placeholders.join(', ')}) ` +
    `ORDER BY ${spec.entityCol} ASC, event_id ASC`;
  return objectFreeze({
    dialect,
    entityCol: spec.entityCol,
    entityIds: objectFreeze(uniqueIds),
    params: objectFreeze(uniqueIds),
    sql,
    stageName,
    table: spec.table,
  });
}

function parseFrontierNodeRef(node, index) {
  const stageName = node?.stageName ?? node?.childStage;
  const entityId = node?.entityId ?? node?.childEntityId;
  if (!stageName || !entityId || !SCENARIO_B_BATCHED_STAGE_SPECS[stageName]) {
    throw new Error(`Invalid frontier node at index ${index}`);
  }
  return {entityId: String(entityId), stageName};
}

function buildScenarioBBatchedLevelQueries({frontierNodes, dialect = 'mysql'}) {
  if (!Array.isArray(frontierNodes) || frontierNodes.length === 0) {
    return objectFreeze([]);
  }
  const byStage = new Map();
  for (let i = 0; i < frontierNodes.length; i += 1) {
    const {entityId, stageName} = parseFrontierNodeRef(frontierNodes[i], i);
    const list = byStage.get(stageName) || [];
    list.push(entityId);
    byStage.set(stageName, list);
  }
  const sortedStages = [...byStage.keys()].sort(
    (a, b) => SCENARIO_B_BATCHED_STAGE_SPECS[a].priority -
      SCENARIO_B_BATCHED_STAGE_SPECS[b].priority,
  );
  return objectFreeze(sortedStages.map((stageName) =>
    buildScenarioBBatchedStageRowsQuery({
      dialect,
      entityIds: byStage.get(stageName),
      stageName,
    }),
  ));
}

function normalizeEngineName(engine) {
  const raw = typeof engine === 'string' ? engine.trim().toLowerCase() : 'postgresql';
  if (raw === 'tidb-tikv') return 'tidb';
  if (raw === 'pg') return 'postgresql';
  return raw;
}

function resolveTidbRegionClause(policy) {
  const targetPartitions = Number(policy?.targetPartitions ?? 1);
  if (!Number.isInteger(targetPartitions) || targetPartitions < 2) return '';
  const preSplitRegions = Number.isInteger(policy?.tidbPreSplitRegions) ?
    policy.tidbPreSplitRegions :
    Math.min(10, Math.max(1, Math.ceil(Math.log2(targetPartitions))));
  const shardRowIdBits = Number.isInteger(policy?.tidbShardRowIdBits) ?
    policy.tidbShardRowIdBits :
    Math.min(15, Math.max(4, preSplitRegions + 1));
  return ` SHARD_ROW_ID_BITS = ${shardRowIdBits} PRE_SPLIT_REGIONS = ${preSplitRegions}`;
}

const PG_COMPAT_ENGINES = objectFreeze(['postgresql', 'citus', 'yugabytedb']);

function buildLagrangePolicyClause(policy) {
  const parts = [];
  const storageThreshold = Number(policy?.splitStorageThresholdBytes ?? 0);
  if (Number.isSafeInteger(storageThreshold) && storageThreshold > 0) {
    parts.push(`split_storage_threshold = ${storageThreshold}`);
  }
  const trafficThreshold = Number(policy?.splitTrafficThresholdQpm ?? 0);
  if (Number.isSafeInteger(trafficThreshold) && trafficThreshold > 0) {
    parts.push(`split_traffic_threshold = ${trafficThreshold}`);
  }
  return parts.length > 0 ? ` WITH (${parts.join(', ')})` : '';
}

function buildCreateTableStatementForEngine(def, engine, policy) {
  if (engine === 'lagrange') {
    return `CREATE TABLE ${def.tableName} (${def.body})${buildLagrangePolicyClause(policy)}`;
  }
  if (engine === 'tidb') {
    const regionClause = resolveTidbRegionClause(policy);
    if (regionClause) {
      return `CREATE TABLE ${def.tableName} (${def.nonClusteredBody}) ` +
        `COLLATE = utf8mb4_bin${regionClause}`;
    }
    return `CREATE TABLE ${def.tableName} (${def.body}) COLLATE = utf8mb4_bin`;
  }
  if (PG_COMPAT_ENGINES.includes(engine)) {
    return `CREATE TABLE ${def.tableName} (${def.pgBody})`;
  }
  return `CREATE TABLE ${def.tableName} (${def.body})`;
}

function appendPgCompatiblePostTableDdl(statements, engine, options) {
  statements.push(...SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL.pg);
  if (engine === 'citus') {
    statements.push(...SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS);
  }
  if (options.includeV2PlpgsqlFunction !== false) {
    statements.push(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL);
  }
  if (engine === 'citus' && options.includeCitusDistributedFunction === true) {
    statements.push(SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL);
  }
}

function appendEnginePostTableDdl(statements, engine, options) {
  if (engine === 'tidb') {
    statements.push(...SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL.tidb);
    return;
  }
  if (PG_COMPAT_ENGINES.includes(engine)) {
    appendPgCompatiblePostTableDdl(statements, engine, options);
  }
}

function buildScenarioBDdlStatements(options = {}) {
  const engine = normalizeEngineName(options.engine);
  const supported = ['lagrange', 'sqlite', 'tidb', 'postgresql', 'citus', 'yugabytedb'];
  if (!supported.includes(engine)) {
    throw new Error(`Unsupported Scenario B DDL engine: ${options.engine}`);
  }
  const policies = options.partitionPolicies || {};
  const statements = [...SCENARIO_B_DROP_TABLE_STATEMENTS];
  for (let i = 0; i < SCENARIO_B_CREATE_TABLE_DEFINITIONS.length; i += 1) {
    const def = SCENARIO_B_CREATE_TABLE_DEFINITIONS[i];
    statements.push(buildCreateTableStatementForEngine(def, engine, policies[def.tableName]));
  }
  appendEnginePostTableDdl(statements, engine, options);
  return objectFreeze(statements);
}

export {
  SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS,
  SCENARIO_B_CITUS_V2_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_DDL_STATEMENTS,
  SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL,
  SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_PLPGSQL_INVOKE_SQL,
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  SCENARIO_B_STAGE_PUSHDOWN_SQL,
  SCENARIO_B_STAGE_ROWS_SQL,
  SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_V2_PLPGSQL_INVOKE_SQL,
  buildScenarioBBatchedLevelQueries,
  buildScenarioBBatchedStageRowsQuery,
  buildScenarioBDdlStatements,
};
