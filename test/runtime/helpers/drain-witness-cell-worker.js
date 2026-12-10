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
    if (message.callContext?.emitBuffer instanceof SharedArrayBuffer) {
      const encoded = Buffer.from('[]', 'utf8');
      const meta = new Int32Array(message.callContext.emitBuffer, 0, 2);
      new Uint8Array(message.callContext.emitBuffer).set(encoded, 8);
      Atomics.store(meta, 0, encoded.byteLength);
    }
    const value = workerData.world === CALL_WORLD ?
      JSON.stringify({hostResponse, ok: true}) :
      JSON.stringify({
        body: JSON.stringify({hostResponse, ok: true}),
        headers: [['content-type', 'application/json']],
        status: 200,
      });
    parentPort.postMessage({
      cpuDeltaUs: cpuDelta.user + cpuDelta.system,
      effects: [],
      id: message.id,
      totalCpuUsage: process.threadCpuUsage(),
      type: WORKER_MESSAGE.INVOKE_RESULT,
      value,
    });
  } catch (error) {
    parentPort.postMessage({
      error: {
        code: error?.code || 'request_cell_component_failed',
        message: error?.message || String(error),
      },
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
