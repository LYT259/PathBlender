/**
 * Real-browser log round trip (task p2-log-scale, 2026-12-27): the built web
 * app in headless, muted system Chrome, driven through its real import
 * dialog with a synthetic WPILOG. Measures what Node cannot: the Web Worker
 * round trip the product actually runs (structured clone in → parse → clone
 * out → React render), the one-shot extraction worker, cancel during
 * inspection and during extraction, and what the page keeps alive after
 * repeated imports (dedicated worker targets, JS heap, DOM counters after a
 * forced GC). Isolated by construction: an ephemeral loopback port, a fresh
 * non-persistent browser context, headless and muted, no system changes.
 *
 *   node scripts/log-bench/run.mjs browser --log <preset|file.wpilog> [--repeat N] [--no-probe] [--out report.json]
 *
 * Two parts, reported separately:
 *  - measured flows on `--log` (default: a 7 MB log whose auto window holds
 *    751 samples). Any uncaught exception in the page aborts the flow at
 *    once with that exception in the report.
 *  - an import-size probe on a second log (default: 1501 samples) run after
 *    the flows, because Issue #463 blanks the app above ~1.4k samples: the
 *    probe records whether the page throws, whether #root empties, and
 *    whether a reload brings the app back. Facts only — the driver decides
 *    pass/fail.
 *
 * Needs `npm run build -w @pathblender/core && npm run build -w @pathblender/web`
 * first (restore packages/web/public/sw.js afterwards — the build rewrites
 * it) and an installed Google Chrome; without either, the stage reports
 * itself as skipped with the reason, never as passed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIST = join(ROOT, 'packages/web/dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
};
const TOAST_IMPORTED = /Imported 1 routes/;
/** Upper bound for one dialog wait. The 191 MB preset inspects in about a minute; anything longer is a hang. */
const ACTION_TIMEOUT_MS = 120000;
/** How long the probe watches the page after an import for the exception / the blank screen. */
const PROBE_WATCH_MS = 20000;

function round(value, digits = 1) {
  return typeof value === 'number' ? Math.round(value * 10 ** digits) / 10 ** digits : value;
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  return { n: sorted.length, medianMs: round(at(0.5)), minMs: round(sorted[0]), maxMs: round(sorted[sorted.length - 1]), samplesMs: sorted.map((value) => round(value)) };
}

/** The page threw an uncaught exception while a flow was waiting on it. */
class PageError extends Error {
  constructor(entry) {
    super(`页面出现未捕获异常：${entry.message}`);
    this.entry = entry;
  }
}

/** Loopback static server on an ephemeral port; also serves the bench logs from memory. */
function startServer(logs) {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
      const log = logs.get(path);
      if (log) {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': log.length, 'cache-control': 'no-store' });
        response.end(log);
        return;
      }
      let file = path.endsWith('/') ? `${path}index.html` : path;
      const absolute = normalize(join(DIST, file));
      if (!absolute.startsWith(DIST)) {
        response.writeHead(403).end();
        return;
      }
      const data = readFileSync(absolute);
      response.writeHead(200, { 'content-type': MIME[extname(absolute)] ?? 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-store' });
      response.end(data);
    } catch {
      response.writeHead(404).end('not found');
    }
  });
  return new Promise((done, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port }));
  });
}

/**
 * Runs in the page: press Import, and the moment the one-shot extraction
 * worker exists press Dismiss — in the same task chain, so the cancel lands
 * inside an extraction that lasts tens of milliseconds. Reports what it saw.
 */
function cancelExtractionInPage() {
  return new Promise((done) => {
    const stats = window.__logbenchWorkers;
    const importButton = document.querySelector('.wpilog-dialog .wpilog-actions button.accent');
    if (!stats || !importButton) {
      done({ outcome: 'not-ready' });
      return;
    }
    const started = performance.now();
    const constructedBefore = stats.constructed;
    importButton.click();
    const poll = () => {
      if (stats.constructed > constructedBefore) {
        const dismissed = performance.now();
        const liveAtDismiss = stats.constructed - stats.terminated;
        const dismissButton = document.querySelector('.wpilog-dialog .wpilog-actions button:not(.accent)');
        if (!dismissButton) {
          done({ outcome: 'dismiss-button-missing', importToDismissMs: dismissed - started, liveAtDismiss });
          return;
        }
        dismissButton.click();
        const untilGone = () => {
          if (!document.querySelector('.wpilog-dialog')) {
            done({ outcome: 'dismissed-during-extraction', importToDismissMs: dismissed - started, dialogGoneAfterDismissMs: performance.now() - dismissed, liveAtDismiss });
            return;
          }
          if (performance.now() - dismissed > 5000) {
            done({ outcome: 'dialog-stayed-open', importToDismissMs: dismissed - started, liveAtDismiss });
            return;
          }
          setTimeout(untilGone, 0);
        };
        untilGone();
        return;
      }
      if (!document.querySelector('.wpilog-dialog')) {
        done({ outcome: 'finished-before-cancel', afterMs: performance.now() - started });
        return;
      }
      if (performance.now() - started > 10000) {
        done({ outcome: 'timeout', afterMs: performance.now() - started });
        return;
      }
      setTimeout(poll, 0);
    };
    poll();
  });
}

export async function browserBench({ bytes, logName, samples = null, repeat, flags, probe = null }) {
  const report = { stage: 'browser', log: logName, bytes: bytes.length, samples, skipped: null, cycles: [], cancel: [], pageErrors: [], probe: null };
  if (!existsSync(join(DIST, 'index.html'))) {
    report.skipped = 'packages/web/dist 未构建：先运行 npm run build -w @pathblender/core && npm run build -w @pathblender/web';
    return report;
  }
  let browser;
  try {
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--mute-audio', '--enable-precise-memory-info', '--no-first-run', '--disable-background-networking', '--disable-component-update'],
    });
  } catch (error) {
    report.skipped = `无法启动系统 Chrome（channel: chrome）：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
    return report;
  }
  report.browserVersion = browser.version();
  report.headless = true;
  report.muted = true;

  const logRoute = `/__logbench/${logName}`;
  const logs = new Map([[logRoute, bytes]]);
  if (probe) logs.set(`/__logbench/probe-${probe.logName}`, probe.bytes);
  const { server, port } = await startServer(logs);
  report.port = port;
  const origin = `http://127.0.0.1:${port}`;
  // Fresh non-persistent context, English UI (the app follows navigator.languages).
  const context = await browser.newContext({ locale: 'en-US' });
  // Count what the product does with Web Workers: every construction and
  // every terminate() the client calls, observed from inside the page.
  await context.addInitScript(() => {
    const OriginalWorker = window.Worker;
    const stats = { constructed: 0, terminated: 0 };
    window.Worker = class extends OriginalWorker {
      constructor(...args) {
        super(...args);
        stats.constructed += 1;
      }
      terminate() {
        stats.terminated += 1;
        return super.terminate();
      }
    };
    window.__logbenchWorkers = stats;
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const networkFailures = [];
  const trace = process.env.LOG_BENCH_TRACE ? (line) => console.error(`   [trace] ${line}`) : () => undefined;
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200));
    trace(`console.${message.type()}: ${message.text().slice(0, 300)}`);
  });
  // Uncaught exceptions in the page. While the flows run, any one of them
  // rejects every pending wait at once (a blank app never becomes "ready",
  // so waiting would only burn the timeout). During the probe they are the
  // observation and reach it through `onObserved`.
  let phase = 'flows';
  const waiters = new Set();
  let lastPageError = null;
  let onObserved = null;
  page.on('pageerror', (error) => {
    const entry = { phase, message: String(error?.message ?? error).slice(0, 300), stack: String(error?.stack ?? '').slice(0, 700) };
    report.pageErrors.push(entry);
    trace(`pageerror: ${entry.message} | ${entry.stack.slice(0, 400)}`);
    if (onObserved) onObserved(entry);
    if (phase !== 'flows') return;
    lastPageError = entry;
    for (const reject of waiters) reject(new PageError(entry));
    waiters.clear();
  });
  /** `promise`, but rejected as soon as the page throws (only while flows are armed). */
  const armed = (promise) => new Promise((resolve, reject) => {
    if (lastPageError) {
      promise.catch(() => undefined);
      reject(new PageError(lastPageError));
      return;
    }
    const onReject = (reason) => {
      waiters.delete(onReject);
      reject(reason);
    };
    waiters.add(onReject);
    promise.then((value) => {
      waiters.delete(onReject);
      resolve(value);
    }, onReject);
  });
  page.on('requestfailed', (request) => {
    networkFailures.push(`${request.url()} ${request.failure()?.errorText ?? ''}`.slice(0, 200));
    trace(`requestfailed: ${request.url()}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) networkFailures.push(`${response.status()} ${response.url()}`.slice(0, 200));
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  // Dedicated worker targets seen by the browser (independent of the in-page
  // counter); null when the page-level CDP session is not allowed to list targets.
  let targetListingBroken = false;
  const workerTargets = async () => {
    if (targetListingBroken) return null;
    try {
      return (await cdp.send('Target.getTargets')).targetInfos.filter((target) => target.type === 'worker').length;
    } catch {
      targetListingBroken = true;
      return null;
    }
  };
  const otherTargets = async () => {
    if (targetListingBroken) return null;
    try {
      const counts = {};
      for (const target of (await cdp.send('Target.getTargets')).targetInfos) counts[target.type] = (counts[target.type] ?? 0) + 1;
      return counts;
    } catch {
      targetListingBroken = true;
      return null;
    }
  };
  const workerStats = () => page.evaluate(() => ({ ...window.__logbenchWorkers, live: window.__logbenchWorkers.constructed - window.__logbenchWorkers.terminated }));
  /** terminate() is called at once; the browser tears the target down a little later — poll until it is gone. */
  const awaitWorkersGone = async (maxMs) => {
    const started = Date.now();
    let count = await workerTargets();
    while (count !== null && count !== 0 && Date.now() - started < maxMs) {
      await page.waitForTimeout(50);
      count = await workerTargets();
    }
    return { workerTargets: count, afterMs: Date.now() - started };
  };
  // The 3D field canvas is a lazily loaded chunk that mounts once a route
  // exists; whether it is up when a cycle starts changes the extract round trip.
  const threeDState = () => page.evaluate(() => ({
    chunkLoaded: performance.getEntriesByType('resource').some((entry) => /FieldCanvas3D/.test(entry.name)),
    canvases: document.querySelectorAll('canvas').length,
  }));
  const memory = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const metrics = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((item) => [item.name, item.value]));
    const dom = await cdp.send('Memory.getDOMCounters');
    const used = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : null));
    return {
      jsHeapUsedMB: round((used ?? metrics.JSHeapUsedSize) / 2 ** 20, 2),
      jsHeapTotalSizeMB: round(metrics.JSHeapTotalSize / 2 ** 20, 2),
      documents: metrics.Documents, frames: metrics.Frames, nodes: metrics.Nodes, jsEventListeners: metrics.JSEventListeners,
      domNodes: dom.nodes, domListeners: dom.jsEventListeners,
    };
  };

  /** Synthesises a window drop with the log fetched from the bench server (no dialog, no disk). */
  const drop = (route = logRoute) => armed(page.evaluate((url) => new Promise((done, reject) => {
    fetch(url, { cache: 'no-store' })
      .then((response) => response.blob())
      .then((blob) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob], url.split('/').pop()));
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
        done(true);
      })
      .catch(reject);
  }), route));

  const waitDialog = () => armed(page.waitForSelector('.wpilog-dialog', { timeout: ACTION_TIMEOUT_MS }));
  const waitReady = () => armed(page.waitForFunction(() => {
    const button = document.querySelector('.wpilog-dialog .wpilog-actions button.accent');
    return !!button && !button.disabled && document.querySelectorAll('.wpilog-dialog input[type=radio]').length > 2;
  }, null, { timeout: ACTION_TIMEOUT_MS }));
  const waitImported = () => armed(page.waitForFunction((source) => {
    const toast = document.querySelector('.toast');
    return !!toast && new RegExp(source).test(toast.textContent ?? '');
  }, TOAST_IMPORTED.source, { timeout: ACTION_TIMEOUT_MS }));
  const waitDialogGone = () => armed(page.waitForFunction(() => !document.querySelector('.wpilog-dialog'), null, { timeout: 60000 }));
  const waitToastGone = () => armed(page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 30000 }));
  const pause = (ms) => armed(page.waitForTimeout(ms));
  const importedToastVisible = () => page.evaluate((source) => new RegExp(source).test(document.querySelector('.toast')?.textContent ?? ''), TOAST_IMPORTED.source);
  const radiosInDialog = () => page.evaluate(() => document.querySelectorAll('.wpilog-dialog input[type=radio]').length);
  const rootChildren = () => page.evaluate(() => document.querySelector('#root')?.childElementCount ?? null);

  /** Everything needed to understand a dialog that never became ready. */
  const dialogState = () => page.evaluate(() => ({
    dialog: !!document.querySelector('.wpilog-dialog'),
    radios: document.querySelectorAll('.wpilog-dialog input[type=radio]').length,
    accentDisabled: document.querySelector('.wpilog-dialog .wpilog-actions button.accent')?.disabled ?? null,
    alerts: [...document.querySelectorAll('[role=alert]')].map((node) => (node.textContent ?? '').slice(0, 160)),
    dialogText: (document.querySelector('.wpilog-dialog')?.innerText ?? '').slice(0, 600),
    workers: window.__logbenchWorkers ? { ...window.__logbenchWorkers } : null,
    toasts: [...document.querySelectorAll('.toast')].map((node) => node.textContent),
    rootChildren: document.querySelector('#root')?.childElementCount ?? null,
  }));

  try {
    await page.goto(`${origin}/`, { waitUntil: 'load', timeout: 60000 });
    await armed(page.waitForSelector('#root > *', { timeout: 60000 }));
    // Let the app finish its first paint and service-worker registration.
    await pause(1500);
    report.baseline = { ...(await memory()), workerTargets: await workerTargets(), targets: await otherTargets(), workers: await workerStats() };
    trace(`baseline ${JSON.stringify(report.baseline)}`);

    const importCycle = async (cycle) => {
      // Every single-file import shows the same toast text, so the previous
      // one must be gone before the drop — otherwise the "imported" wait
      // matches the stale toast and the extract round trip reads as the
      // click latency (36 ms instead of the real ~100 ms).
      await waitToastGone();
      const started = Date.now();
      const threeDAtStart = await threeDState();
      await drop();
      trace(`dropped; dialog…`);
      await waitDialog();
      trace(`dialog up; radios ${await radiosInDialog()}`);
      await waitReady();
      trace('ready');
      const inspected = Date.now();
      const workersDuringDialog = await workerTargets();
      await armed(page.click('.wpilog-dialog .wpilog-actions button.accent'));
      await waitImported();
      const imported = Date.now();
      await waitDialogGone();
      const workersAfter = await workerTargets();
      const statsAfter = await workerStats();
      const snapshot = await memory();
      return {
        cycle,
        threeD: threeDAtStart,
        inspectRoundTripMs: inspected - started,
        extractRoundTripMs: imported - inspected,
        workerTargetsDuringDialog: workersDuringDialog,
        workerTargetsAfter: workersAfter,
        workersLiveAfter: statsAfter.live,
        ...snapshot,
      };
    };

    // Warm-up cycle (cold caches, worker script compile), then the lazily
    // loaded 3D field canvas, then the measured ones — all in the same state.
    report.warmupCycle = await importCycle(0);
    const threeDStarted = Date.now();
    while (!(await threeDState()).chunkLoaded && Date.now() - threeDStarted < 20000) await pause(250);
    report.threeDAfterWarmup = { ...(await threeDState()), waitedMs: Date.now() - threeDStarted };
    trace(`3D after warm-up ${JSON.stringify(report.threeDAfterWarmup)}`);
    for (let cycle = 1; cycle <= repeat; cycle++) {
      report.cycles.push(await importCycle(cycle));
      console.error(`   浏览器第 ${cycle}/${repeat} 轮：inspect 往返 ${report.cycles.at(-1).inspectRoundTripMs} ms，extract 往返 ${report.cycles.at(-1).extractRoundTripMs} ms，worker 目标 ${report.cycles.at(-1).workerTargetsDuringDialog}→${report.cycles.at(-1).workerTargetsAfter}，存活 worker（页面计数）${report.cycles.at(-1).workersLiveAfter}，JS 堆 ${report.cycles.at(-1).jsHeapUsedMB} MB`);
    }
    const measured = report.cycles;
    report.summary = {
      cycles: measured.length,
      inspectRoundTrip: stats(measured.map((item) => item.inspectRoundTripMs)),
      extractRoundTrip: stats(measured.map((item) => item.extractRoundTripMs)),
      workerTargetsDuringDialogMax: Math.max(...measured.map((item) => item.workerTargetsDuringDialog)),
      workerTargetsAfterMax: measured.every((item) => item.workerTargetsAfter !== null) ? Math.max(...measured.map((item) => item.workerTargetsAfter)) : null,
      workersLiveAfterMax: Math.max(...measured.map((item) => item.workersLiveAfter)),
      jsHeapUsedMBRange: [Math.min(...measured.map((item) => item.jsHeapUsedMB)), Math.max(...measured.map((item) => item.jsHeapUsedMB))],
      domNodesRange: [Math.min(...measured.map((item) => item.domNodes)), Math.max(...measured.map((item) => item.domNodes))],
      note: '每轮导入后对话框关闭、提取 worker 已 terminate；堆与 DOM 计数在 CDP 强制 GC 后读取。会话中的路线每轮 +1，属正常累积',
    };

    // Cancel during inspection: the dialog is up, the big log is still being read.
    const cancelRounds = Math.max(2, Math.ceil(repeat / 2));
    for (let round_ = 1; round_ <= cancelRounds; round_++) {
      await waitToastGone(); // an earlier import's toast must not be mistaken for a late one
      await drop();
      await waitDialog();
      const radiosAtCancel = await radiosInDialog(); // 0 = still reading the log
      const clicked = Date.now();
      await armed(page.click('.wpilog-dialog .wpilog-actions button:not(.accent)'));
      await waitDialogGone();
      const closedAfterMs = Date.now() - clicked;
      const released = await awaitWorkersGone(5000);
      const statsAfterCancel = await workerStats();
      // A late reply must not resurrect anything: wait past a normal inspection.
      await pause(Math.max(2000, report.summary.inspectRoundTrip.medianMs * 1.5));
      const dialogResurrected = await page.evaluate(() => !!document.querySelector('.wpilog-dialog'));
      const toastAfterCancel = await importedToastVisible();
      // The same log imports cleanly right after the cancel.
      const retry = await importCycle(`retry-after-inspection-cancel-${round_}`);
      report.cancel.push({
        kind: 'cancel-during-inspection',
        round: round_,
        radiosAtCancel,
        dialogClosedAfterMs: closedAfterMs,
        workerTargetsAfterCancel: released.workerTargets,
        workerTargetsGoneAfterMs: released.afterMs,
        workersLiveAfterCancel: statsAfterCancel.live,
        dialogResurrected,
        toastAfterCancel,
        retryInspectRoundTripMs: retry.inspectRoundTripMs,
        retryExtractRoundTripMs: retry.extractRoundTripMs,
        retryWorkerTargetsAfter: retry.workerTargetsAfter,
        retryWorkersLiveAfter: retry.workersLiveAfter,
      });
      console.error(`   读取中取消第 ${round_} 轮：取消时单选框 ${radiosAtCancel}，对话框 ${closedAfterMs} ms 关闭，worker 目标 ${released.afterMs} ms 内降到 ${released.workerTargets}，页面计数存活 ${statsAfterCancel.live}；重试 inspect ${retry.inspectRoundTripMs} ms / extract ${retry.extractRoundTripMs} ms`);
    }
    // Cancel during extraction: Import pressed, Dismiss pressed inside the
    // extraction (same page task chain). An extraction that finishes before
    // the dismiss is recorded as such and the round is attempted again.
    const cancelAttempts = [];
    let extractionCancels = 0;
    for (let attempt = 1; attempt <= cancelRounds * 3 && extractionCancels < cancelRounds; attempt++) {
      await waitToastGone();
      await drop();
      await waitDialog();
      await waitReady();
      const seen = await armed(page.evaluate(cancelExtractionInPage));
      trace(`extraction-cancel attempt ${attempt}: ${JSON.stringify(seen)}`);
      if (seen.outcome !== 'dismissed-during-extraction') {
        cancelAttempts.push({ attempt, ...seen });
        if (seen.outcome === 'finished-before-cancel') {
          // The import completed: let the toast go before the next drop.
          await waitImported();
          await waitDialogGone();
        }
        continue;
      }
      extractionCancels += 1;
      const released = await awaitWorkersGone(5000);
      const statsAfterCancel = await workerStats();
      await pause(Math.max(2000, report.summary.extractRoundTrip.medianMs * 5));
      const dialogResurrected = await page.evaluate(() => !!document.querySelector('.wpilog-dialog'));
      const toastAfterCancel = await importedToastVisible();
      // A mid-extraction cancel must leave the next import intact.
      const retry = await importCycle(`retry-after-extraction-cancel-${extractionCancels}`);
      report.cancel.push({
        kind: 'cancel-during-extraction',
        round: extractionCancels,
        attempt,
        ...seen,
        dialogClosedAfterMs: Math.round(seen.importToDismissMs + seen.dialogGoneAfterDismissMs),
        workerTargetsAfterCancel: released.workerTargets,
        workerTargetsGoneAfterMs: released.afterMs,
        workersLiveAfterCancel: statsAfterCancel.live,
        dialogResurrected,
        toastAfterCancel,
        retryInspectRoundTripMs: retry.inspectRoundTripMs,
        retryExtractRoundTripMs: retry.extractRoundTripMs,
        retryWorkerTargetsAfter: retry.workerTargetsAfter,
        retryWorkersLiveAfter: retry.workersLiveAfter,
      });
      console.error(`   提取中取消第 ${extractionCancels} 轮（第 ${attempt} 次尝试）：导入→取消 ${seen.importToDismissMs} ms，取消时存活 worker ${seen.liveAtDismiss}，取消→对话框关闭 ${seen.dialogGoneAfterDismissMs} ms，取消后存活 worker ${statsAfterCancel.live}；重试 inspect ${retry.inspectRoundTripMs} ms / extract ${retry.extractRoundTripMs} ms`);
    }
    const inspectionCancels = report.cancel.filter((item) => item.kind === 'cancel-during-inspection');
    const extractionCancelRuns = report.cancel.filter((item) => item.kind === 'cancel-during-extraction');
    report.cancelAttempts = cancelAttempts;
    report.cancelSummary = {
      runs: report.cancel.length,
      cancelDuringInspection: inspectionCancels.length,
      cancelWhileStillReading: inspectionCancels.filter((item) => item.radiosAtCancel === 0).length,
      cancelDuringExtraction: extractionCancelRuns.length,
      extractionFinishedBeforeCancel: cancelAttempts.filter((item) => item.outcome === 'finished-before-cancel').length,
      allClosedUnderMs: Math.max(...report.cancel.map((item) => item.dialogClosedAfterMs)),
      anyDialogResurrected: report.cancel.some((item) => item.dialogResurrected),
      anyToastAfterCancel: report.cancel.some((item) => item.toastAfterCancel),
      workerTargetsAfterCancelMax: report.cancel.every((item) => item.workerTargetsAfterCancel !== null) ? Math.max(...report.cancel.map((item) => item.workerTargetsAfterCancel)) : null,
      workersLiveAfterCancelMax: Math.max(...report.cancel.map((item) => item.workersLiveAfterCancel)),
      allRetriesImported: report.cancel.every((item) => item.retryWorkersLiveAfter === 0),
    };
    report.final = { ...(await memory()), workerTargets: await workerTargets(), targets: await otherTargets(), workers: await workerStats(), rootChildren: await rootChildren() };
  } catch (error) {
    // Leave the facts behind: what the dialog showed, what the page logged,
    // what failed to load — a timeout alone says nothing about why.
    report.crashed = String(error instanceof Error ? error.message : error).slice(0, 300);
    report.failure = { message: report.crashed, pageError: error instanceof PageError ? error.entry : null, dialogState: await dialogState().catch(() => null) };
  }

  // Import-size probe: only meaningful on a page that is still alive.
  if (probe) {
    if (report.crashed || lastPageError) {
      report.probe = { log: probe.logName, bytes: probe.bytes.length, samples: probe.samples, skipped: `主流程已因页面异常中止（${lastPageError?.message ?? report.crashed}），探针未运行` };
    } else {
      phase = 'probe';
      lastPageError = null;
      const probeRoute = `/__logbench/probe-${probe.logName}`;
      const record = { log: probe.logName, bytes: probe.bytes.length, samples: probe.samples, watchMs: PROBE_WATCH_MS };
      report.probe = record;
      let observed = null;
      let observe = null;
      const observedPromise = new Promise((done) => {
        observe = (entry) => {
          if (observed) return;
          observed = entry;
          done(entry);
        };
      });
      onObserved = observe;
      /** Waits for the probe's own steps; an exception before the toast ends the wait at once. */
      const probeWait = (promise) => Promise.race([promise, observedPromise.then((entry) => Promise.reject(new PageError(entry)))]);
      try {
        await probeWait(drop(probeRoute));
        await probeWait(page.waitForSelector('.wpilog-dialog', { timeout: ACTION_TIMEOUT_MS }));
        await probeWait(page.waitForFunction(() => {
          const button = document.querySelector('.wpilog-dialog .wpilog-actions button.accent');
          return !!button && !button.disabled && document.querySelectorAll('.wpilog-dialog input[type=radio]').length > 2;
        }, null, { timeout: ACTION_TIMEOUT_MS }));
        await probeWait(page.click('.wpilog-dialog .wpilog-actions button.accent'));
        await probeWait(page.waitForFunction((source) => {
          const toast = document.querySelector('.toast');
          return !!toast && new RegExp(source).test(toast.textContent ?? '');
        }, TOAST_IMPORTED.source, { timeout: ACTION_TIMEOUT_MS }));
        const importedAt = Date.now();
        record.imported = true;
        record.rootChildrenAfterImport = await rootChildren();
        // The exception may follow seconds later (the 3D canvas builds its trail lazily).
        const error = await Promise.race([observedPromise, new Promise((done) => setTimeout(() => done(null), PROBE_WATCH_MS))]);
        if (error) {
          record.pageError = { message: error.message, stack: error.stack, afterImportMs: round(error.afterImportMs ?? Date.now() - importedAt, 0) };
          // The uncaught exception unmounts the app: give #root a moment to empty.
          const emptied = await page.waitForFunction(() => document.querySelector('#root')?.childElementCount === 0, null, { timeout: 5000 }).then(() => true).catch(() => false);
          record.rootEmptied = emptied;
          record.rootEmptiedAfterMs = emptied ? Date.now() - importedAt : null;
        } else {
          record.pageError = null;
          record.rootEmptied = (await rootChildren()) === 0;
        }
        await page.waitForTimeout(2000);
        record.rootChildrenAtEnd = await rootChildren();
        record.workersAtEnd = await workerStats();
        trace(`probe: ${JSON.stringify({ pageError: record.pageError?.message, rootEmptied: record.rootEmptied })}`);
      } catch (error) {
        record.crashed = String(error instanceof Error ? error.message : error).slice(0, 300);
        if (observed) record.pageError = { message: observed.message, stack: observed.stack, afterImportMs: null };
        record.dialogState = await dialogState().catch(() => null);
      }
      // Does a reload bring the app back? (The session is restored from the
      // app's own auto-save, which now holds the imported route.)
      phase = 'reload';
      onObserved = null;
      const errorsBeforeReload = report.pageErrors.length;
      const series = [];
      try {
        await page.goto(`${origin}/`, { waitUntil: 'load', timeout: 60000 });
        const reloadStarted = Date.now();
        while (Date.now() - reloadStarted < 12000) {
          series.push({ atMs: Date.now() - reloadStarted, rootChildren: await rootChildren() });
          await page.waitForTimeout(500);
        }
      } catch (error) {
        record.reloadCrashed = String(error instanceof Error ? error.message : error).slice(0, 300);
      }
      const last = series.at(-1)?.rootChildren ?? null;
      const firstRender = series.find((point) => point.rootChildren > 0);
      record.reload = {
        rootChildrenSeries: series,
        rendered: !!firstRender,
        firstRenderAtMs: firstRender?.atMs ?? null,
        rootChildrenAtEnd: last,
        recovered: last !== null && last > 0,
        errorsAfterReload: report.pageErrors.length - errorsBeforeReload,
      };
    }
  }

  report.consoleErrors = consoleErrors.slice(0, 40);
  report.networkFailures = networkFailures.slice(0, 40);
  await page.close().catch(() => undefined);
  await context.close().catch(() => undefined);
  await browser.close();
  await new Promise((done) => server.close(done));
  report.portReleased = !server.listening;
  return report;
}
