/**
 * ConnectionManager - WebSocket connection management with automatic reconnection
 * Handles connection to node's admin API with exponential backoff reconnection
 *
 * Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7
 */

import WebSocket from 'ws';
import {CLI_STREAM} from '../cli-constants.js';
import {ADMIN_MESSAGE_TYPE} from '../../admin/admin-constants.js';
import {ADMIN_OWNER_OPERATION_PATH} from
  '../../admin/admin-owner-operations.js';
import {
  SYSTEM_CACHE_PRIMARY_KEY_FIELDS,
  hasSystemCacheKeyDescriptor,
  resolveSystemCacheRowMergeKey,
} from '../../cache/system-cache-key-descriptor.js';

const LOCAL_NUM_TEN = 10;
const LOCAL_NUM_THOUSAND = 1000;
const LOCAL_NUM_THIRTY_THOUSAND = 30000;
const LOCAL_STR_DISCONNECTED = 'disconnected';
const LOCAL_STR_HTTP = 'http://';
const LOCAL_STR_HTTPS = 'https://';
const LOCAL_STR_WS = 'ws://';
const LOCAL_STR_WSS = 'wss://';
const LOCAL_STR_WS_2 = 'ws:';
const LOCAL_STR_WSS_2 = 'wss:';
const LOCAL_STR_HTTP_SCHEME = 'http:';
const LOCAL_STR_HTTPS_SCHEME = 'https:';
const LOCAL_STR_NOT_CONNECTED = 'Not connected to server';
const ADMIN_HTTP_METHOD = Object.freeze({
  PUT: 'PUT',
  POST: 'POST',
  DELETE: 'DELETE',
});
const ADMIN_HTTP_JSON_HEADERS = Object.freeze({
  'content-type': 'application/json',
});
const LOCAL_STR_CONNECTING = 'connecting';
const LOCAL_STR_CONNECTION_ALREADY_IN_PROGRESS = 'Connection already in progress';
const LOCAL_STR_OPEN = 'open';
const LOCAL_STR_CONNECTED = 'connected';
const LOCAL_STR_MESSAGE = 'message';
const LOCAL_STR_CLOSE = 'close';
const LOCAL_STR_ERROR = 'error';
const LOCAL_STR_UNKNOWN_ERROR = 'Unknown error';
const LOCAL_STR_FAILED = 'failed';
const LOCAL_STR_RECONNECTING = 'reconnecting';

/**
 * @typedef {'disconnected'|'connecting'|'connected'|'reconnecting'|'failed'} ConnectionStatus
 */

/**
 * @typedef {Object} ConnectionConfig
 * @property {number} [maxReconnectAttempts=10] - Maximum reconnection attempts
 * @property {number} [baseDelay=1000] - Base delay for exponential backoff (ms)
 * @property {number} [maxDelay=30000] - Maximum delay between reconnection attempts (ms)
 */

export class ConnectionManager {
  /**
   * @param {ConnectionConfig} config - Connection configuration
   */
  constructor(config = {}) {
    this.config = config;

    /** @type {WebSocket|null} */
    this.ws = null;

    /** @type {string|null} */
    this.currentAddress = null;

    /** @type {number} */
    this.reconnectAttempts = 0;

    /** @type {number} */
    this.maxReconnectAttempts = config.maxReconnectAttempts || LOCAL_NUM_TEN;

    /** @type {number} */
    this.baseDelay = config.baseDelay || LOCAL_NUM_THOUSAND;

    /** @type {number} */
    this.maxDelay = config.maxDelay || LOCAL_NUM_THIRTY_THOUSAND;

    /** @type {ConnectionStatus} */
    this.status = LOCAL_STR_DISCONNECTED;

    /** @type {NodeJS.Timeout|null} */
    this.reconnectTimer = null;

    /** @type {boolean} */
    this.intentionalDisconnect = false;

    // Callbacks
    /** @type {Function|null} */
    this.onCacheDump = null;

    /** @type {Function|null} */
    this.onCDCEvent = null;

    /** @type {Function|null} */
    this.onQueryResult = null;

    /** @type {Function|null} */
    this.onStatusChange = null;

    /** @type {Function|null} */
    this.onError = null;
  }

  /**
   * Get the current connection status
   * @returns {ConnectionStatus}
   */
  getStatus() {
    return this.status;
  }

  /**
   * Get the current node address
   * @returns {string|null}
   */
  getAddress() {
    return this.currentAddress;
  }

  /**
   * Get the number of reconnection attempts
   * @returns {number}
   */
  getReconnectAttempts() {
    return this.reconnectAttempts;
  }

  /**
   * Calculate the delay for the next reconnection attempt
   * @param {number} attempt - Current attempt number (0-based)
   * @returns {number} Delay in milliseconds
   */
  calculateBackoffDelay(attempt) {
    const delay = this.baseDelay * Math.pow(2, attempt);
    return Math.min(delay, this.maxDelay);
  }

  /**
   * Convert HTTP URL to WebSocket URL
   * @param {string} address - Node address (may include protocol)
   * @returns {string} WebSocket URL
   */
  buildWebSocketUrl(address) {
    let url = address;

    // Add protocol if missing
    if (!url.startsWith(LOCAL_STR_HTTP) && !url.startsWith(LOCAL_STR_HTTPS) &&
        !url.startsWith(LOCAL_STR_WS) && !url.startsWith(LOCAL_STR_WSS)) {
      url = `ws://${url}`;
    }

    // Convert http to ws
    url = url.replace(/^http:/, LOCAL_STR_WS_2).replace(/^https:/, LOCAL_STR_WSS_2);

    // Add API path if not present
    if (!url.includes(CLI_STREAM.ADMIN_PATH)) {
      url = url.replace(/\/$/, '') + CLI_STREAM.ADMIN_PATH;
    }

    return url;
  }

  /**
   * Connect to a node's admin API
   * @param {string} nodeAddress - Node address to connect to
   * @returns {Promise<void>}
   */
  async connect(nodeAddress) {
    if (this.status === LOCAL_STR_CONNECTING) {
      throw new Error(LOCAL_STR_CONNECTION_ALREADY_IN_PROGRESS);
    }

    this.currentAddress = nodeAddress;
    this.intentionalDisconnect = false;
    this.status = LOCAL_STR_CONNECTING;
    this.onStatusChange?.(LOCAL_STR_CONNECTING);

    const wsUrl = this.buildWebSocketUrl(nodeAddress);

    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(wsUrl);
      } catch (err) {
        this.status = LOCAL_STR_DISCONNECTED;
        this.onStatusChange?.(LOCAL_STR_DISCONNECTED);
        reject(err);
        return;
      }

      const connectionTimeout = setTimeout(() => {
        if (this.status === 'connecting') {
          this.ws?.close();
          this.status = 'disconnected';
          this.onStatusChange?.('disconnected');
          reject(new Error('Connection timeout'));
        }
      }, 10000);

      this.ws.on(LOCAL_STR_OPEN, () => {
        clearTimeout(connectionTimeout);
        this.status = LOCAL_STR_CONNECTED;
        this.reconnectAttempts = 0;
        this.onStatusChange?.(LOCAL_STR_CONNECTED);
        resolve();
      });

      this.ws.on(LOCAL_STR_MESSAGE, (data) => {
        this.handleMessage(data);
      });

      this.ws.on(LOCAL_STR_CLOSE, () => {
        clearTimeout(connectionTimeout);
        const wasConnected = this.status === 'connected';
        this.status = LOCAL_STR_DISCONNECTED;
        this.onStatusChange?.(LOCAL_STR_DISCONNECTED);

        // Only auto-reconnect if we were connected and didn't intentionally disconnect
        if (wasConnected && !this.intentionalDisconnect) {
          this.scheduleReconnect();
        }
      });

      this.ws.on(LOCAL_STR_ERROR, (err) => {
        clearTimeout(connectionTimeout);
        this.onError?.(err);

        // If we're still connecting, reject the promise
        if (this.status === LOCAL_STR_CONNECTING) {
          this.status = LOCAL_STR_DISCONNECTED;
          this.onStatusChange?.(LOCAL_STR_DISCONNECTED);
          reject(err);
        }
      });
    });
  }

  /**
   * Handle incoming WebSocket message
   * @param {Buffer|string} data - Raw message data
   */
  handleMessage(data) {
    try {
      const message = JSON.parse(data.toString());

      switch (message.type) {
      case ADMIN_MESSAGE_TYPE.CACHE_DUMP:
        if (this.onCacheDump) {
          this.onCacheDump(message.data);
        }
        break;
      case ADMIN_MESSAGE_TYPE.CDC_EVENT:
        // Server sends CDC event fields directly in message
        // Transform to format expected by RemoteCache.applyCDCEvent()
        if (this.onCDCEvent) {
          this.onCDCEvent({
            table: message.table,
            operation: message.operation?.toUpperCase(),
            data: message.record,
            key: this.resolveRecordKey(message.table, message.record),
            timestamp: message.timestamp,
          });
        }
        break;
      case ADMIN_MESSAGE_TYPE.QUERY_RESULT:
        if (this.onQueryResult) {
          this.onQueryResult(message);
        }
        break;
      case ADMIN_MESSAGE_TYPE.LIVE_QUERY_EVENT:
        if (this.onLiveQueryEvent) {
          this.onLiveQueryEvent(message);
        }
        break;
      case ADMIN_MESSAGE_TYPE.ERROR:
        if (this.onError) {
          this.onError(
            new Error(message.error || message.message || LOCAL_STR_UNKNOWN_ERROR),
          );
        }
        break;
      default:
        // Unknown message type - ignore
        break;
      }
    } catch (err) {
      if (this.onError) {
        this.onError(new Error(`Failed to parse message: ${err.message}`));
      }
    }
  }

  /**
   * Get the canonical primary key field (or tuple for composite-PK tables).
   * Returns null for unknown tables instead of guessing generic `id`.
   * @param {string} tableName - Table name
   * @return {string|readonly string[]|null} Primary key field(s), or null.
   */
  getPrimaryKeyField(tableName) {
    if (!hasSystemCacheKeyDescriptor(tableName)) {
      return null;
    }
    const keyFields = SYSTEM_CACHE_PRIMARY_KEY_FIELDS[tableName];
    return keyFields.length === 1 ? keyFields[0] : keyFields;
  }

  /**
   * Resolve the canonical single or composite merge key for a CDC record.
   * @param {string} tableName - System table name
   * @param {Object} record - Row payload
   * @return {*|undefined} Resolved key, or undefined if table/key is absent
   */
  resolveRecordKey(tableName, record) {
    if (!hasSystemCacheKeyDescriptor(tableName)) {
      return undefined;
    }
    return resolveSystemCacheRowMergeKey(tableName, record);
  }

  /**
   * Schedule a reconnection attempt with exponential backoff
   */
  scheduleReconnect() {
    if (this.intentionalDisconnect) {
      return;
    }

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.status = LOCAL_STR_FAILED;
      this.onStatusChange?.(LOCAL_STR_FAILED);
      return;
    }

    const delay = this.calculateBackoffDelay(this.reconnectAttempts);
    this.reconnectAttempts++;
    this.status = LOCAL_STR_RECONNECTING;
    this.onStatusChange?.(LOCAL_STR_RECONNECTING, delay);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionalDisconnect && this.currentAddress) {
        this.connect(this.currentAddress).catch(() => {
          // Connection failed, scheduleReconnect will be called from close handler
        });
      }
    }, delay);
  }

  /**
   * Cancel any pending reconnection
   */
  cancelReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Reset reconnection attempts counter
   */
  resetReconnectAttempts() {
    this.reconnectAttempts = 0;
  }

  /**
   * Send a SQL query to the server
   * @param {string} queryId - Unique query identifier
   * @param {string} sql - SQL statement
   * @param {Array} [params=[]] - Query parameters
   * @returns {boolean} Whether the message was sent
   */
  sendQuery(queryId, sql, params = []) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    this.ws.send(JSON.stringify({
      type: ADMIN_MESSAGE_TYPE.QUERY,
      queryId,
      sql,
      params,
    }));

    return true;
  }

  /**
   * The admin HTTP base URL of the connected node (same server as the
   * admin stream).
   * @returns {string|null}
   */
  buildAdminHttpBaseUrl() {
    if (!this.currentAddress) {
      return null;
    }
    return this.buildWebSocketUrl(this.currentAddress)
      .replace(/^ws:/, LOCAL_STR_HTTP_SCHEME)
      .replace(/^wss:/, LOCAL_STR_HTTPS_SCHEME)
      .replace(CLI_STREAM.ADMIN_PATH, '');
  }

  /**
   * Invoke one admin owner operation over HTTP.
   * @param {string} method - HTTP method.
   * @param {string} path - Operation path.
   * @param {Object} [body] - JSON body.
   * @returns {Promise<Object>} The operation's answer body.
   */
  async requestAdminOperation(method, path, body = undefined) {
    const baseUrl = this.buildAdminHttpBaseUrl();
    if (!baseUrl) {
      return {success: false, error: LOCAL_STR_NOT_CONNECTED};
    }
    const response = await fetch(baseUrl + path, {
      method,
      headers: body === undefined ? {} : ADMIN_HTTP_JSON_HEADERS,
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    return response.json();
  }

  /**
   * Set one configuration value through its owner.
   * @param {string} key
   * @param {*} value - Typed value.
   * @returns {Promise<Object>}
   */
  setConfigValue(key, value) {
    return this.requestAdminOperation(ADMIN_HTTP_METHOD.PUT,
      ADMIN_OWNER_OPERATION_PATH.configByKey(key), {value});
  }

  /**
   * Drain the connected node through its one-way lifecycle owner.
   * @param {string} nodeId
   * @returns {Promise<Object>}
   */
  drainNode(nodeId) {
    return this.requestAdminOperation(ADMIN_HTTP_METHOD.POST,
      ADMIN_OWNER_OPERATION_PATH.nodeDrain(nodeId), {});
  }

  /**
   * Remove a stopped or failed node's metadata row.
   * @param {string} nodeId
   * @param {{bootIncarnation: number, status: string}} observation
   * @returns {Promise<Object>}
   */
  removeNode(nodeId, observation) {
    return this.requestAdminOperation(ADMIN_HTTP_METHOD.DELETE,
      ADMIN_OWNER_OPERATION_PATH.nodeById(nodeId), observation);
  }

  /**
   * Subscribe to a live query
   * @param {string} subscriptionId - Unique subscription identifier
   * @param {string} sql - LIVE SELECT statement
   * @returns {boolean} Whether the message was sent
   */
  subscribeLiveQuery(subscriptionId, sql) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    this.ws.send(JSON.stringify({
      type: ADMIN_MESSAGE_TYPE.LIVE_QUERY_SUBSCRIBE,
      subscriptionId,
      sql,
    }));

    return true;
  }

  /**
   * Unsubscribe from a live query
   * @param {string} subscriptionId - Subscription identifier
   * @returns {boolean} Whether the message was sent
   */
  unsubscribeLiveQuery(subscriptionId) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    this.ws.send(JSON.stringify({
      type: ADMIN_MESSAGE_TYPE.LIVE_QUERY_UNSUBSCRIBE,
      subscriptionId,
    }));

    return true;
  }

  /**
   * Request a full cache dump from the server
   * @returns {boolean} Whether the message was sent
   */
  requestCacheDump() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    this.ws.send(JSON.stringify({
      type: ADMIN_MESSAGE_TYPE.REFRESH,
    }));

    return true;
  }

  /**
   * Disconnect from the server
   */
  disconnect() {
    this.intentionalDisconnect = true;
    this.cancelReconnect();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    this.status = LOCAL_STR_DISCONNECTED;
    this.onStatusChange?.(LOCAL_STR_DISCONNECTED);
  }

  /**
   * Check if connected
   * @returns {boolean}
   */
  isConnected() {
    return this.status === LOCAL_STR_CONNECTED &&
           this.ws !== null &&
           this.ws.readyState === WebSocket.OPEN;
  }
}
