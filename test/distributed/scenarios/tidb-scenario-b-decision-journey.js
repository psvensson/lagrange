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

export {
  SCENARIO_B_CITUS_DISTRIBUTED_FUNCTION_SQL,
  SCENARIO_B_CITUS_DISTRIBUTION_STATEMENTS,
  SCENARIO_B_DDL_STATEMENTS,
  SCENARIO_B_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_PLPGSQL_INVOKE_SQL,
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  SCENARIO_B_STAGE_PUSHDOWN_SQL,
  SCENARIO_B_STAGE_ROWS_SQL,
};
