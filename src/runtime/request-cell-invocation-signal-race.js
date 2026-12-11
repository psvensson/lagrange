/**
 * Races an in-flight Request Cell invocation promise against its
 * AbortSignal while deferring the abort rejection by one microtask so a
 * synchronous pre-execution waiter abort settles first with `invoked: false`.
 */

const ABORT_EVENT = 'abort';

function raceWithInvocationSignal(
  promise,
  signal,
  isDriverStarted,
  isPreExecutionAbortSettled,
  buildCancelledError,
) {
  if (signal.aborted && !isPreExecutionAbortSettled?.()) {
    return Promise.reject(
      signal.reason instanceof Error ?
        signal.reason : buildCancelledError(isDriverStarted()),
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    function onAbort() {
      if (settled) return;
      queueMicrotask(() => {
        if (settled || isPreExecutionAbortSettled?.()) return;
        settled = true;
        signal.removeEventListener(ABORT_EVENT, onAbort);
        reject(
          signal.reason instanceof Error ?
            signal.reason : buildCancelledError(isDriverStarted()),
        );
      });
    }
    signal.addEventListener(ABORT_EVENT, onAbort, {once: true});
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener(ABORT_EVENT, onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener(ABORT_EVENT, onAbort);
        reject(error);
      },
    );
  });
}

export {raceWithInvocationSignal};
