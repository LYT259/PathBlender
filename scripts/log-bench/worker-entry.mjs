/**
 * Bench worker for scripts/log-bench/run.mjs.
 *
 * Mirrors the message protocol of packages/web/src/wpilog/worker.ts exactly:
 *   'inspect' → { type: 'inspection', inspection, requestId } | { type: 'error', … }
 *   'extract' → { type: 'trajectory', trajectory }          | { type: 'error', … }
 * so a round trip here is the same structured-clone-in → parse →
 * structured-clone-out work the browser's Web Worker does (Node's
 * worker_threads and structured clone stand in for the browser's). After
 * each result it adds a bench-only 'mem' note: the isolate's memory right
 * after the job, before any GC — a snapshot, not a peak.
 */

import { parentPort } from 'node:worker_threads';
import { extractWpilogTrajectory, inspectWpilog } from '@pathblender/core';

parentPort.on('message', (message) => {
  const post = (payload) => parentPort.postMessage(payload);
  const started = performance.now();
  try {
    if (message.type === 'inspect') {
      const inspection = inspectWpilog(message.bytes, message.fileName);
      post({ type: 'inspection', inspection, requestId: message.requestId });
      post({ type: 'mem', stage: 'inspect', parseMs: performance.now() - started, memory: process.memoryUsage() });
    } else if (message.type === 'extract') {
      const trajectory = extractWpilogTrajectory(message.bytes, message.inspection, message.selection);
      post({ type: 'trajectory', trajectory });
      post({ type: 'mem', stage: 'extract', parseMs: performance.now() - started, memory: process.memoryUsage() });
    } else {
      post({ type: 'error', message: `unknown request type: ${String(message.type)}` });
    }
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error), requestId: message.requestId });
  }
});
