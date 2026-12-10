import {parentPort, workerData} from 'node:worker_threads';
import {createWorkerHostCallClient} from
  '../../../src/runtime/cell-host-call-protocol.js';

const WORKER_MESSAGE = Object.freeze({
  INVOKE: 'invoke',
  INVOKE_RESULT: 'invoke_result',
  PING: 'ping',
  PONG: 'pong',
  READY: 'ready',
});

const CALL_WORLD = 'call-cell';

function writeEmptyEmitBuffer(callContext) {
  if (!(callContext?.emitBuffer instanceof SharedArrayBuffer)) return;
  const encoded = Buffer.from('[]', 'utf8');
  const meta = new Int32Array(callContext.emitBuffer, 0, 2);
  new Uint8Array(callContext.emitBuffer).set(encoded, 8);
  Atomics.store(meta, 0, encoded.byteLength);
}

function buildWorkerResultValue(hostResponse) {
  if (workerData.world === CALL_WORLD) {
    return JSON.stringify({hostResponse, ok: true});
  }
  return JSON.stringify({
    body: JSON.stringify({hostResponse, ok: true}),
    headers: [['content-type', 'application/json']],
    status: 200,
  });
}

function buildWorkerErrorPayload(error) {
  const payload = error?.payload;
  return {
    code: payload?.code || error?.code || 'request_cell_component_failed',
    message: payload?.message || error?.message || String(error),
  };
}

function handleInvoke(message) {
  const cpuBefore = process.threadCpuUsage();
  try {
    let hostResponse = null;
    if (message.hostCall?.descriptor) {
      const client = createWorkerHostCallClient({
        deadlineMs: message.deadlineMs,
        descriptor: message.hostCall.descriptor,
        maxCalls: message.hostCall.maxCalls ?? 4,
        postToParent: (request) => parentPort.postMessage(request),
      });
      hostResponse = client.call('delayed-child', JSON.stringify({
        args: message.args,
      }));
    }
    const cpuDelta = process.threadCpuUsage(cpuBefore);
    writeEmptyEmitBuffer(message.callContext);
    parentPort.postMessage({
      cpuDeltaUs: cpuDelta.user + cpuDelta.system,
      effects: [],
      id: message.id,
      totalCpuUsage: process.threadCpuUsage(),
      type: WORKER_MESSAGE.INVOKE_RESULT,
      value: buildWorkerResultValue(hostResponse),
    });
  } catch (error) {
    parentPort.postMessage({
      error: buildWorkerErrorPayload(error),
      id: message.id,
      totalCpuUsage: process.threadCpuUsage(),
      type: WORKER_MESSAGE.INVOKE_RESULT,
    });
  }
}

parentPort.on('message', (message) => {
  if (message.type === WORKER_MESSAGE.PING) {
    parentPort.postMessage({id: message.id, type: WORKER_MESSAGE.PONG});
  } else if (message.type === WORKER_MESSAGE.INVOKE) {
    handleInvoke(message);
  }
});

parentPort.postMessage({
  cpuUsage: process.threadCpuUsage(),
  type: WORKER_MESSAGE.READY,
});
