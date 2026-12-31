#!/usr/bin/env node
/**
 * Log bench — repeatable WPILOG scale tests and performance records
 * (task p2-log-scale, 2026-12-27). Developer doc: scripts/log-bench/README.md (中文).
 *
 *   node scripts/log-bench/run.mjs inventory [--out report.json]
 *   node scripts/log-bench/run.mjs bench [--preset quick|full] [--repeat N] [--warmup N]
 *                                        [--only presets,entrySweep,worker,cancelRetry,repeatedImport]
 *                                        [--out report.json]
 *   node scripts/log-bench/run.mjs synth --out <dir> [--set tiny|field|bench]
 *   node scripts/log-bench/run.mjs browser [--log <preset|file.wpilog>] [--repeat N] [--no-probe] [--out report.json]
 *   node scripts/log-bench/run.mjs compat [--out report.json] [--max-combos N] [--require-fixtures] [--redact]
 *
 * Heavy work is explicit: nothing here runs under `npm test`; the default
 * suite keeps small deterministic regressions in
 * packages/{core,web}/test/log-scale*.test.ts and log-compat.test.ts. Needs a
 * built Core (`npm run build -w @pathblender/core`). Memory sampling needs
 * `node --expose-gc`, which the bench re-executes itself into when missing.
 *
 * `compat` (task r3-log-compat-verify) is read-only compatibility verification
 * of whatever the declared sample directories hold — see ./compat.ts for the
 * chain and docs/formats/log-compatibility-verification.md for the boundaries.
 *
 * Measured, never estimated: every timing is a wall-clock sample of a
 * production function. Fields that are arithmetic on measurements are
 * tagged `derived`; what this harness cannot observe (browser memory, a real
 * Web Worker) is reported as skipped with a reason, never filled in.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, loadavg, platform, totalmem } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSyntheticWpilog, resolveSynthOptions, synthExpectedSamples } from './synth.ts';
import {
  COMPAT_FIXED_FIXTURES,
  COMPAT_TASK,
  isHootConvertedName,
  isWpilogName,
  negativeControlsAllCaught,
  runNegativeControls,
  verifyHootBytes,
  verifyWpilogBytes,
} from './compat.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKER_URL = new URL('./worker-entry.mjs', import.meta.url);
const CORE_DIST = join(ROOT, 'packages/core/dist/index.js');
const CORE_VERSION = JSON.parse(readFileSync(join(ROOT, 'packages/core/package.json'), 'utf8')).version;
const SCHEMA = 'pathblender.log-bench/1';
const TASK = 'task:p2-log-scale';
const STAGES = ['presets', 'entrySweep', 'worker', 'cancelRetry', 'repeatedImport'];

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const [command = 'help', ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  const token = rest[i];
  if (!token.startsWith('--')) continue;
  const key = token.slice(2);
  const next = rest[i + 1];
  if (next === undefined || next.startsWith('--')) flags[key] = true;
  else {
    flags[key] = next;
    i++;
  }
}

function usage() {
  console.error(`用法：
  node scripts/log-bench/run.mjs inventory [--out report.json]
  node scripts/log-bench/run.mjs bench [--preset quick|full] [--repeat N] [--warmup N] [--only presets,entrySweep,worker,cancelRetry,repeatedImport] [--out report.json]
  node scripts/log-bench/run.mjs synth --out <dir> [--set tiny|field|bench]
  node scripts/log-bench/run.mjs browser [--log <预设|file.wpilog>] [--repeat N] [--probe-log <预设|file.wpilog>] [--no-probe] [--out report.json]
  node scripts/log-bench/run.mjs compat [--out report.json] [--max-combos N] [--require-fixtures] [--redact]
需先构建 Core：npm run build -w @pathblender/core（browser 另需构建 Web 与系统 Chrome）`);
}

const summary = (line) => console.error(line);

if (command === 'help' || command === '--help' || command === '-h') {
  usage();
  process.exit(0);
}
if (!['inventory', 'bench', 'synth', 'browser', 'compat'].includes(command)) {
  summary(`未知命令：${command}`);
  usage();
  process.exit(1);
}

// Memory sampling needs an exposed gc: re-exec once with the flag.
if (command === 'bench' && typeof globalThis.gc !== 'function' && process.env.LOG_BENCH_CHILD !== '1') {
  try {
    execFileSync(
      process.execPath,
      ['--expose-gc', '--no-warnings', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { stdio: 'inherit', env: { ...process.env, LOG_BENCH_CHILD: '1' } },
    );
    process.exit(0);
  } catch (error) {
    process.exit(typeof error.status === 'number' ? error.status : 1);
  }
}

if (!existsSync(CORE_DIST)) {
  summary(`Core 未构建（缺 packages/core/dist/index.js）。先运行：npm run build -w @pathblender/core`);
  process.exit(2);
}

const core = await import('@pathblender/core');
// The container pass is the one stage the package index does not export; the
// built module is the same instance the index loads (same file URL).
const { catalogWpilog, scanWpilogRecords, getWpilogScanCount, resetWpilogScanCount, measureWpilogScanOffsets } = await import(pathToFileURL(join(ROOT, 'packages/core/dist/parsers/wpilog/container.js')).href);

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function environment() {
  const cpu = cpus()[0];
  return {
    node: process.version,
    v8: process.versions.v8,
    platform: `${platform()} ${arch()}`,
    cpuModel: cpu ? cpu.model : null,
    logicalCores: cpus().length,
    totalMemBytes: totalmem(),
    loadavg1mBefore: round(loadavg()[0], 2),
    loadavg1mAfter: null,
    coreVersion: CORE_VERSION,
    coreDistBuiltAt: statSync(CORE_DIST).mtime.toISOString(),
    exposedGc: typeof globalThis.gc === 'function',
    timer: 'performance.now()',
  };
}

function round(value, digits = 3) {
  return typeof value === 'number' ? Math.round(value * 10 ** digits) / 10 ** digits : value;
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  return {
    n: sorted.length,
    medianMs: round(at(0.5)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    p25Ms: round(at(0.25)),
    p75Ms: round(at(0.75)),
    samplesMs: sorted.map((value) => round(value)),
  };
}

/** Time `fn` warmup + repeat times; gc before every run so one run's garbage is not the next run's pause. */
function measure(fn, { warmup, repeat }) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = [];
  for (let i = 0; i < repeat; i++) {
    globalThis.gc?.();
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  return stats(samples);
}

function writeReport(report, out) {
  report.environment.loadavg1mAfter = round(loadavg()[0], 2);
  const json = JSON.stringify(report, null, 2);
  if (typeof out === 'string') {
    const path = resolve(out);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${json}\n`);
    summary(`报告已写入 ${out}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function baseReport(extra, task = TASK) {
  return {
    schema: SCHEMA,
    task,
    command,
    generatedAt: new Date().toISOString(),
    git: { branch: git(['branch', '--show-current']), head: git(['rev-parse', 'HEAD']) },
    environment: environment(),
    ...extra,
  };
}

/* ------------------------------------------------------------------ */
/* Synthetic presets                                                   */
/* ------------------------------------------------------------------ */

/** Match-shaped: bounded curve motion, a decoy target pose, a 15 s auto window. */
function matchOptions(overrides = {}) {
  return {
    durationS: 150,
    poseRateHz: 100,
    motion: 'curve',
    decoyTarget: true,
    autoSpans: [{ startS: 1, endS: 16 }],
    ...overrides,
  };
}

const PRESETS = {
  tiny: {
    label: '15 s，100 Hz 位姿，8 条遥测 20 Hz',
    options: { durationS: 15, poseRateHz: 100, telemetryEntries: 8, telemetryRateHz: 20, decoyTarget: true },
  },
  'match-2m': {
    label: '150 s，100 Hz 位姿，40 条遥测 10 Hz，含目标位姿诱饵',
    options: matchOptions({ telemetryEntries: 40, telemetryRateHz: 10 }),
  },
  'match-7m': {
    label: '150 s，100 Hz 位姿，120 条遥测 20 Hz',
    options: matchOptions({ telemetryEntries: 120, telemetryRateHz: 20 }),
  },
  // Browser default: the 7 MB shape at 50 Hz, so the auto window holds 751
  // samples — under the ~1.4k-sample trail defect (Issue #463). match-7m
  // (1501 samples) is what the browser stage imports last, as its probe.
  'match-7m-50hz': {
    label: '150 s，50 Hz 位姿，120 条遥测 20 Hz',
    options: matchOptions({ poseRateHz: 50, telemetryEntries: 120, telemetryRateHz: 20 }),
  },
  'match-60m': {
    label: '150 s，100 Hz 位姿，400 条遥测 50 Hz',
    options: matchOptions({ telemetryEntries: 400, telemetryRateHz: 50 }),
  },
  'match-190m': {
    label: '160 s，250 Hz 位姿，600 条遥测 100 Hz',
    options: matchOptions({ durationS: 160, poseRateHz: 250, telemetryEntries: 600, telemetryRateHz: 100 }),
    // ~150 struct entries × a 190 MB scan per probe: one inspection is tens of
    // seconds, so the stress profile takes fewer samples of this preset.
    maxRepeat: 3,
  },
};

/** Roughly the same bytes (~6 MB of telemetry) with 4 / 32 / 128 struct-typed entries: isolates the per-entry cost. */
const ENTRY_SWEEP = [
  { name: 'sweep-4struct', options: matchOptions({ telemetryEntries: 16, telemetryRateHz: 100 }) },
  { name: 'sweep-32struct', options: matchOptions({ telemetryEntries: 128, telemetryRateHz: 12.5 }) },
  { name: 'sweep-128struct', options: matchOptions({ telemetryEntries: 512, telemetryRateHz: 3.125 }) },
];

/** Three-team input for field-handoff practice (task 09 reuse; see README). */
const FIELD_SET = [
  { name: 'team-a', options: matchOptions({ telemetryEntries: 60, telemetryRateHz: 20, seed: 11, resets: [9] }) },
  {
    name: 'team-b',
    options: matchOptions({
      durationS: 160, poseRateHz: 50, telemetryEntries: 30, telemetryRateHz: 10, seed: 23,
      autoSpans: [{ startS: 2, endS: 17 }, { startS: 60, endS: 75 }],
      dropouts: [{ startS: 8, endS: 8.4 }],
      stationary: [{ startS: 10, endS: 13 }],
    }),
  },
  {
    name: 'team-c',
    options: matchOptions({
      durationS: 151, poseRateHz: 200, poseKind: 'numeric-array', lengthUnit: 'cm', headingUnit: 'deg',
      telemetryEntries: 20, telemetryRateHz: 50, seed: 37,
      silentHolds: [{ startS: 5, endS: 7 }], duplicateCount: 40, outOfOrderCount: 25,
    }),
  },
];

const PROFILES = {
  quick: {
    presets: ['tiny', 'match-2m', 'match-7m'], repeat: 5, warmup: 1, repeatedImportCycles: 6,
    workerPreset: 'match-7m', cancelRetryPreset: 'match-7m', repeatedImportPreset: 'match-7m',
  },
  // The round trip runs on the 60 MB log; cancel/retry and repeated import
  // use the 7 MB log so dozens of cycles stay a matter of minutes — what they
  // measure (settlement, worker exit, memory release) does not need the
  // 14-second inspections of the larger preset.
  full: {
    presets: ['tiny', 'match-2m', 'match-7m', 'match-60m', 'match-190m'], repeat: 7, warmup: 2, repeatedImportCycles: 10,
    workerPreset: 'match-60m', cancelRetryPreset: 'match-7m', repeatedImportPreset: 'match-7m',
  },
};

/* ------------------------------------------------------------------ */
/* Product-level description of a parsed log (inventory + bench)       */
/* ------------------------------------------------------------------ */

/**
 * Coarse structural estimate of how many full-file scans inspectWpilog runs
 * after the shared-scan change (catalog pass + optional schema pass + one
 * shared candidate/auto pass). Still a MODEL, never a measurement: read the
 * real scan count from scanObservation (counted inside scanWpilogRecords).
 */
function modelScanCount(inspection) {
  const entries = inspection.catalog.entries;
  let scans = 1; // catalogWpilog pass
  const hasSchemas = entries.some((entry) => {
    const name = entry.name.startsWith('NT:') ? entry.name.slice(3) : entry.name;
    return name.startsWith('/.schema/') && (entry.type === 'structschema' || entry.type.startsWith('proto:'));
  });
  if (hasSchemas) scans += 1;
  if (entries.length > 0) scans += 1;
  return scans;
}

/** Count real scanWpilogRecords calls inside one untimed inspectWpilog run (never modelled). */
function measureInspectScans(bytes, fileName, firstRecordOffset) {
  resetWpilogScanCount();
  const started = performance.now();
  const { offsets } = measureWpilogScanOffsets(() => core.inspectWpilog(bytes, fileName));
  const inspectMs = performance.now() - started;
  return {
    measured: true,
    note: 'scanWpilogRecords 模块计数器实测的一次 inspectWpilog 全文件扫描次数（非 modelScanCount 估算）',
    scanCount: getWpilogScanCount(),
    allFromFirstRecordOffset: offsets.every((offset) => offset === firstRecordOffset),
    fromOffsets: offsets,
    singleRunMs: round(inspectMs),
  };
}

function memorySnapshotMB() {
  globalThis.gc?.();
  const usage = process.memoryUsage();
  return {
    heapUsedMB: round(usage.heapUsed / 2 ** 20, 2),
    rssMB: round(usage.rss / 2 ** 20, 2),
    externalMB: round(usage.external / 2 ** 20, 2),
    arrayBuffersMB: round(usage.arrayBuffers / 2 ** 20, 2),
  };
}

function countAllRecords(bytes, inspection) {
  let total = 0;
  scanWpilogRecords(bytes, inspection.catalog.header.firstRecordOffset, {
    onStart: () => void total++,
    onFinish: () => void total++,
    onMetadata: () => void total++,
    onData: () => void total++,
  });
  return total;
}

const LENGTH_UNITS = ['m', 'cm', 'in', 'ft'];

/** Inspect a real or synthetic log and describe every layer a user can reach. */
function describeLog(bytes, fileName, { withTrajectories = true } = {}) {
  const started = performance.now();
  const inspection = core.inspectWpilog(bytes, fileName);
  const inspectMs = performance.now() - started;
  const dataRecords = inspection.catalog.entries.reduce((sum, entry) => sum + entry.recordCount, 0);
  const poseSources = inspection.candidates.map((candidate) => ({
    entryName: candidate.entryName,
    kind: candidate.kind,
    recordCount: candidate.recordCount,
    meanRateHz: candidate.recordCount > 1 && candidate.spanS > 0 ? round((candidate.recordCount - 1) / candidate.spanS, 1) : null,
    hasHeading: candidate.hasHeading,
    likelyTarget: candidate.likelyTarget,
    unitHint: candidate.unitHint ?? null,
    outOfFieldRange: candidate.outOfFieldRange,
    score: candidate.score,
  }));
  const trajectories = [];
  if (withTrajectories) {
    inspection.candidates.forEach((candidate) => {
      inspection.autoIntervals.forEach((interval, index) => {
        const base = { pose: candidate.entryName, intervalIndex: index, windowS: [interval.startUs / 1e6, interval.endUs / 1e6] };
        try {
          const trajectory = core.extractWpilogTrajectory(bytes, inspection, {
            pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
            interval: { mode: 'auto', index },
            lengthUnit: LENGTH_UNITS.includes(candidate.unitHint) ? candidate.unitHint : 'm',
            headingUnit: 'rad',
            name: fileName,
          });
          const gaps = trajectory.gaps ?? [];
          trajectories.push({
            ...base,
            samples: trajectory.samples.length,
            durationS: round(trajectory.durationS, 3),
            gaps: gaps.filter((gap) => gap.kind === 'gap').length,
            jumps: gaps.filter((gap) => gap.kind === 'jump').length,
            warnings: trajectory.warnings,
          });
        } catch (error) {
          trajectories.push({ ...base, error: error instanceof Error ? error.message : String(error) });
        }
      });
    });
  }
  const usable = trajectories.filter((item) => item.samples > 1).length;
  return {
    fileName,
    bytes: bytes.length,
    inspectMs: round(inspectMs),
    header: { version: `0x${inspection.header.version.toString(16)}`, advantageKit: inspection.advantageKit },
    entries: inspection.catalog.entries.length,
    dataRecords,
    totalRecords: countAllRecords(bytes, inspection),
    schemaLayouts: inspection.schemas.layouts.size,
    scan: inspection.catalog.scan,
    timeSpanS: round((inspection.lastTimestampUs - inspection.firstTimestampUs) / 1e6, 3),
    warnings: inspection.warnings,
    poseSources,
    autoIntervals: inspection.autoIntervals.map((interval) => ({ startS: interval.startUs / 1e6, endS: interval.endUs / 1e6, source: interval.source })),
    trajectories,
    layers: {
      container: 'verified',
      catalog: inspection.catalog.entries.length > 0 ? 'verified' : 'absent',
      schemas: inspection.schemas.layouts.size > 0 ? 'verified' : 'absent',
      pose: poseSources.length > 0 ? 'verified' : 'absent',
      autoIntervals: inspection.autoIntervals.length > 0 ? 'verified' : 'absent',
      trajectories: trajectories.length === 0 ? 'not-attempted' : usable === trajectories.length ? 'verified' : usable > 0 ? 'partial' : 'failed',
    },
  };
}

/* ------------------------------------------------------------------ */
/* inventory                                                           */
/* ------------------------------------------------------------------ */

async function inventory() {
  // Declared sample locations only (samples/wpilog/README.md, samples/hoot/README.md,
  // packages/core/test/wpilog.test.ts, hoot-samples.test.ts). Nothing is
  // looked up elsewhere, downloaded or converted; env values are never printed.
  const fixtureDir = process.env.WPILog_FIXTURE_DIR;
  const hootDir = process.env.HOOT_SAMPLE_DIR;
  const items = [];

  const addReal = (category, fileName, directory, source, expectedSha256) => {
    const path = join(directory, fileName);
    if (!existsSync(path)) {
      items.push({ category, fileName, status: 'missing', source });
      return;
    }
    let bytes;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch (error) {
      items.push({ category, fileName, status: 'read-failed', source, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const base = { category, fileName, status: 'present', source, bytes: bytes.length, sha256: sha256(bytes) };
    if (expectedSha256 && base.sha256 !== expectedSha256) {
      items.push({ ...base, status: 'hash-mismatch', expectedSha256 });
      return;
    }
    try {
      items.push({ ...base, status: 'parsed', ...describeLog(bytes, fileName) });
    } catch (error) {
      items.push({ ...base, status: 'parse-failed', error: error instanceof Error ? error.message : String(error) });
    }
  };

  const largeFiles = ['FRC_20241110_165657__Q68.wpilog', 'FRC_20250727_235138__E14.wpilog', 'FRC_20251109_211045__E2.wpilog'];
  const largeSource = fixtureDir ? 'env:WPILog_FIXTURE_DIR' : 'default:/tmp/wpilog-samples';
  const largeDirectory = fixtureDir ? resolve(fixtureDir) : '/tmp/wpilog-samples';
  for (const fileName of largeFiles) addReal('raw-wpilog-large', fileName, largeDirectory, largeSource);
  addReal('raw-wpilog-committed', 'WPILIB_TBD_aba74b981a582b4b.wpilog', join(ROOT, 'samples/wpilog'), 'repo:samples/wpilog');
  addReal(
    'hoot-converted',
    'sim_2025-02-27_16-16-47.hoot.wpilog',
    hootDir ? resolve(hootDir) : join(ROOT, 'samples/hoot'),
    hootDir ? 'env:HOOT_SAMPLE_DIR' : 'default:samples/hoot',
    'b830e32bb1f7a516d5303046d731e4aa6184656b359877b8b362d76462073bcf',
  );
  // A raw .hoot has no declared sample location in the repo: nothing to look for.
  items.push({
    category: 'hoot-raw',
    fileName: null,
    status: 'missing',
    source: null,
    reason: '仓库未声明原始 .hoot 样本位置；桌面端到端另需 owlet 运行时下载（须由用户在 App 内同意 EULA）与构建的桌面壳',
  });

  const synthetic = Object.entries(PRESETS).map(([name, preset]) => {
    const bytes = buildSyntheticWpilog(preset.options);
    return { category: 'synthetic', name, label: preset.label, status: 'generated', bytes: bytes.length, sha256: sha256(bytes) };
  });

  const categories = {};
  for (const item of items) {
    categories[item.category] ??= [];
    categories[item.category].push({ fileName: item.fileName, status: item.status, bytes: item.bytes ?? null, source: item.source });
  }
  const parsed = items.filter((item) => item.status === 'parsed');
  const report = baseReport({
    declaredLocations: {
      WPILog_FIXTURE_DIR: fixtureDir ? '已设置（值不记录）' : '未设置 → 默认 /tmp/wpilog-samples',
      HOOT_SAMPLE_DIR: hootDir ? '已设置（值不记录）' : '未设置 → 默认 samples/hoot',
    },
    categories,
    realSamples: items,
    synthetic,
    desktopHootEndToEnd: {
      status: 'unverified',
      reasons: ['无原始 .hoot 样本', 'owlet 转换器须由用户在桌面 App 内同意 EULA 后运行时下载，本任务不得代为同意许可', '转换产物 .hoot.wpilog 解析成功也不能替代桌面端到端'],
    },
  });
  writeReport(report, flags.out);
  summary(
    `样本清单：${Object.entries(categories)
      .map(([category, list]) => `${category}=${list.map((item) => item.status).join('/')}`)
      .join('，')}；已解析 ${parsed.length} 个，合成预设 ${synthetic.length} 个`,
  );
}

/* ------------------------------------------------------------------ */
/* Worker plumbing (protocol of packages/web/src/wpilog/worker.ts)     */
/* ------------------------------------------------------------------ */

const liveWorkers = new Set();
let workerExits = 0;

function spawnWorker() {
  const constructed = performance.now();
  const worker = new Worker(WORKER_URL);
  const record = { worker, constructed, onlineAt: null, exited: false };
  liveWorkers.add(record);
  const exited = new Promise((done) => {
    worker.on('exit', () => {
      record.exited = true;
      liveWorkers.delete(record);
      workerExits++;
      done();
    });
  });
  worker.on('online', () => {
    record.onlineAt = performance.now();
  });
  worker.on('error', () => undefined); // surfaced through post()
  return {
    worker,
    exited,
    startupMs: () => (record.onlineAt ?? performance.now()) - constructed,
  };
}

function waitOnline(worker) {
  return new Promise((done, reject) => {
    worker.on('online', done);
    worker.on('error', reject);
  });
}

/**
 * Post one job. Resolves with the reply, the post→reply time and `mem` (a
 * promise for the 'mem' note the entry posts right after its result);
 * rejects with 'wpilog parse cancelled' when the worker exits first — the
 * same settlement the web client's dispose() gives its callers.
 */
function post(worker, message) {
  let settleMem;
  const mem = new Promise((done) => {
    settleMem = done;
  });
  const result = new Promise((resolveJob, rejectJob) => {
    let postedAt = 0;
    let replied = false;
    // The entry posts the result, then its 'mem' note: listeners stay until
    // that note (or the worker's exit) so the note is never dropped.
    const cleanup = () => {
      worker.off('message', onData);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onData = (data) => {
      if (data.type === 'mem') {
        settleMem(data);
        cleanup();
        return;
      }
      if (replied) return;
      replied = true;
      if (data.type === 'error') {
        settleMem(null);
        cleanup();
        rejectJob(new Error(data.message ?? 'wpilog worker failed'));
        return;
      }
      resolveJob({ data, jobMs: performance.now() - postedAt, mem });
    };
    const onError = (error) => {
      settleMem(null);
      cleanup();
      if (!replied) rejectJob(error);
    };
    const onExit = () => {
      settleMem(null);
      cleanup();
      if (!replied) rejectJob(new Error('wpilog parse cancelled'));
    };
    worker.on('message', onData);
    worker.on('error', onError);
    worker.on('exit', onExit);
    postedAt = performance.now();
    worker.postMessage(message);
  });
  result.catch(() => undefined); // callers decide whether a cancel is expected
  return result;
}

/** Inspect on a fresh worker: startup (construct→online) and job (post→reply) separately. */
async function workerInspect(bytes, fileName) {
  const handle = spawnWorker();
  await waitOnline(handle.worker);
  const startupMs = handle.startupMs();
  const job = await post(handle.worker, { type: 'inspect', bytes, fileName, requestId: 1 });
  return { handle, startupMs, jobMs: job.jobMs, inspection: job.data.inspection, mem: await job.mem };
}

async function terminate(handle) {
  const started = performance.now();
  const exit = handle.exited;
  await handle.worker.terminate();
  await exit;
  return performance.now() - started;
}

function selectionFor(inspection, fileName) {
  const pose = inspection.candidates.find((candidate) => !candidate.likelyTarget) ?? inspection.candidates[0];
  return {
    pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 },
    lengthUnit: 'm',
    headingUnit: 'rad',
    name: fileName,
  };
}

/* ------------------------------------------------------------------ */
/* bench: stages                                                       */
/* ------------------------------------------------------------------ */

/** Gaps a correct reader must mark: dropouts while moving and resets; silent holds and standing still mark nothing. */
function plannedGapCount(resolved) {
  const window = resolved.autoSpans[0];
  const inside = (span) => span.startS >= window.startS && span.endS <= window.endS;
  return resolved.dropouts.filter(inside).length + resolved.resets.filter((reset) => reset >= window.startS && reset <= window.endS).length;
}

function verifyPreset(bytes, options, inspection, trajectory) {
  const resolved = resolveSynthOptions(options);
  const window = resolved.autoSpans[0];
  const expected = synthExpectedSamples(resolved, window.startS, window.endS);
  const mismatches = [];
  if (inspection.catalog.scan.stop !== 'eof') mismatches.push(`scan stopped: ${inspection.catalog.scan.stop}`);
  if (inspection.warnings.length > 0) mismatches.push(`inspection warnings: ${inspection.warnings.join(' | ')}`);
  const candidateCount = resolved.decoyTarget ? 2 : 1;
  if (inspection.candidates.length !== candidateCount) mismatches.push(`candidates ${inspection.candidates.length} ≠ ${candidateCount}`);
  if (inspection.candidates[0]?.entryName !== resolved.poseName) mismatches.push('robot pose is not the top candidate');
  if (inspection.candidates[0]?.likelyTarget) mismatches.push('top candidate flagged as target');
  const [interval] = inspection.autoIntervals;
  if (inspection.autoIntervals.length !== 1 || interval.startUs !== Math.round(window.startS * 1e6) || interval.endUs !== Math.round(window.endS * 1e6)) {
    mismatches.push(`auto intervals ${JSON.stringify(inspection.autoIntervals.map((item) => [item.startUs, item.endUs]))}`);
  }
  if (trajectory.samples.length !== expected.length) mismatches.push(`samples ${trajectory.samples.length} ≠ ${expected.length}`);
  let maxError = 0;
  const count = Math.min(trajectory.samples.length, expected.length);
  for (let index = 0; index < count; index++) {
    const sample = trajectory.samples[index];
    const want = expected[index];
    maxError = Math.max(maxError, Math.abs(sample.t - want.t), Math.abs(sample.x - want.x), Math.abs(sample.y - want.y), Math.abs(sample.heading - want.heading));
  }
  if (maxError > 1e-9) mismatches.push(`max pose error ${maxError}`);
  const gaps = (trajectory.gaps ?? []).length;
  if (gaps !== plannedGapCount(resolved)) mismatches.push(`gaps ${gaps} ≠ ${plannedGapCount(resolved)}`);
  // #454 invariants: velocities finite and never -0; a last sample whose
  // preceding segment is not a gap gets the backward difference on it.
  for (const sample of trajectory.samples) {
    for (const key of ['vx', 'vy', 'omega']) {
      if (!Number.isFinite(sample[key]) || Object.is(sample[key], -0)) {
        mismatches.push(`non-finite or -0 ${key} at t=${sample.t}`);
        break;
      }
    }
  }
  const n = trajectory.samples.length;
  if (n >= 2) {
    const last = trajectory.samples[n - 1];
    const prev = trajectory.samples[n - 2];
    const afterGap = (trajectory.gaps ?? []).some((g) => Math.abs(g.startT - prev.t) < 1e-9 && Math.abs(g.endT - last.t) < 1e-9);
    if (!afterGap) {
      const dt = last.t - prev.t;
      if (Math.abs(last.vx - (last.x - prev.x) / dt) > 1e-6 || Math.abs(last.vy - (last.y - prev.y) / dt) > 1e-6) {
        mismatches.push(`last sample velocity (${last.vx}, ${last.vy}) != backward difference`);
      }
    }
  }
  return { ok: mismatches.length === 0, mismatches, samples: trajectory.samples.length, expectedSamples: expected.length, maxError, gaps, lastSampleVx: n > 0 ? trajectory.samples[n - 1].vx : null };
}

function benchPreset(name, preset, { warmup, repeat }) {
  const generationStarted = performance.now();
  const bytes = buildSyntheticWpilog(preset.options);
  const generateMs = performance.now() - generationStarted;
  const fileName = `${name}.wpilog`;
  const containerScan = measure(() => catalogWpilog(bytes, fileName), { warmup, repeat });
  const inspect = measure(() => core.inspectWpilog(bytes, fileName), { warmup, repeat });
  const inspection = core.inspectWpilog(bytes, fileName);
  const selection = selectionFor(inspection, fileName);
  const poseExtract = measure(() => core.extractWpilogTrajectory(bytes, inspection, selection), { warmup, repeat });
  const trajectory = core.extractWpilogTrajectory(bytes, inspection, selection);
  const scanObservation = measureInspectScans(bytes, fileName, inspection.catalog.header.firstRecordOffset);
  const memoryAfterBenchMB = memorySnapshotMB();
  return {
    name,
    label: preset.label,
    options: preset.options,
    bytes: bytes.length,
    sha256: sha256(bytes),
    generateMs: round(generateMs),
    entries: inspection.catalog.entries.length,
    dataRecords: inspection.catalog.entries.reduce((sum, entry) => sum + entry.recordCount, 0),
    poseRecords: inspection.candidates[0]?.recordCount ?? 0,
    modelScanCount: modelScanCount(inspection),
    scanObservation,
    memoryAfterBenchMB,
    stages: {
      containerScanMs: containerScan,
      inspectMs: inspect,
      candidateAndIntervalsMs: { derived: true, medianMs: round(inspect.medianMs - containerScan.medianMs), note: 'inspectMs − containerScanMs（两项实测之差）' },
      poseExtractMs: poseExtract,
      fullImportMs: { derived: true, medianMs: round(inspect.medianMs + poseExtract.medianMs), note: 'inspect + poseExtract（两项实测之和）' },
    },
    ratioInspectOverScan: round(inspect.medianMs / containerScan.medianMs, 1),
    ratioExtractOverScan: round(poseExtract.medianMs / containerScan.medianMs, 1),
    verified: verifyPreset(bytes, preset.options, inspection, trajectory),
  };
}

async function benchWorker(presetName, preset, { warmup, repeat }) {
  const bytes = buildSyntheticWpilog(preset.options);
  const fileName = `${presetName}.wpilog`;
  const reference = core.inspectWpilog(bytes, fileName);
  const selection = selectionFor(reference, fileName);
  const inThread = {
    inspectMs: measure(() => core.inspectWpilog(bytes, fileName), { warmup, repeat }),
    poseExtractMs: measure(() => core.extractWpilogTrajectory(bytes, reference, selection), { warmup, repeat }),
  };
  // Clone costs alone: the objects are built once, only the clone is timed.
  const referenceTrajectory = core.extractWpilogTrajectory(bytes, reference, selection);
  const structuredCloneCost = {
    bytesInMs: measure(() => structuredClone(bytes), { warmup, repeat }),
    inspectionOutMs: measure(() => structuredClone(reference), { warmup, repeat }),
    trajectoryOutMs: measure(() => structuredClone(referenceTrajectory), { warmup, repeat }),
  };
  // Fresh worker per job, like the web client's one-shot extraction workers;
  // the dialog's long-lived inspect worker pays startup only once.
  const inspectTrips = [];
  const extractTrips = [];
  const workerMemory = { inspect: [], extract: [] };
  for (let run = 0; run < warmup + repeat; run++) {
    const inspectHandle = spawnWorker();
    await waitOnline(inspectHandle.worker);
    const startupMs = inspectHandle.startupMs();
    const inspectJob = await post(inspectHandle.worker, { type: 'inspect', bytes, fileName, requestId: run + 1 });
    const inspectMem = await inspectJob.mem;
    const inspectExitMs = await terminate(inspectHandle);
    inspectTrips.push({ startupMs, jobMs: inspectJob.jobMs, totalMs: startupMs + inspectJob.jobMs, exitMs: inspectExitMs });
    workerMemory.inspect.push(memoryNote(inspectMem));

    const extractHandle = spawnWorker();
    await waitOnline(extractHandle.worker);
    const extractStartupMs = extractHandle.startupMs();
    const extractJob = await post(extractHandle.worker, { type: 'extract', bytes, inspection: inspectJob.data.inspection, selection });
    const extractMem = await extractJob.mem;
    const extractExitMs = await terminate(extractHandle);
    extractTrips.push({ startupMs: extractStartupMs, jobMs: extractJob.jobMs, totalMs: extractStartupMs + extractJob.jobMs, exitMs: extractExitMs });
    workerMemory.extract.push(memoryNote(extractMem));
  }
  const trimmed = (trips) => trips.slice(warmup);
  const statOf = (trips, key) => stats(trips.map((trip) => trip[key]));
  const trips = (list) => ({ startupMs: statOf(list, 'startupMs'), jobMs: statOf(list, 'jobMs'), totalMs: statOf(list, 'totalMs'), exitMs: statOf(list, 'exitMs') });
  return {
    preset: presetName,
    bytes: bytes.length,
    workerRuntime: 'node:worker_threads（与 packages/web/src/wpilog/worker.ts 同消息协议；非浏览器 Web Worker）',
    inThread,
    structuredCloneCost,
    firstRun: { inspect: inspectTrips[0], extract: extractTrips[0] },
    inspectRoundTrip: trips(trimmed(inspectTrips)),
    extractRoundTrip: trips(trimmed(extractTrips)),
    derived: {
      inspectRoundTripOverheadMs: round(statOf(trimmed(inspectTrips), 'jobMs').medianMs - inThread.inspectMs.medianMs),
      extractRoundTripOverheadMs: round(statOf(trimmed(extractTrips), 'jobMs').medianMs - inThread.poseExtractMs.medianMs),
      note: 'worker jobMs − 线程内实测（结构化克隆进出 + 消息开销的近似；两项实测之差）',
    },
    workerMemory,
  };
}

/** The worker's own memory right after its job, before any GC: a snapshot, not a peak. */
function memoryNote(mem) {
  if (!mem) return null;
  const mb = (value) => round(value / 2 ** 20, 2);
  return { parseMs: round(mem.parseMs), heapUsedMB: mb(mem.memory.heapUsed), rssMB: mb(mem.memory.rss), externalMB: mb(mem.memory.external), arrayBuffersMB: mb(mem.memory.arrayBuffers) };
}

/* ------------------------------------------------------------------ */
/* bench: cancel/retry and repeated import                             */
/* ------------------------------------------------------------------ */

function resourceCounts() {
  const counts = {};
  for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}

function memorySnapshot() {
  globalThis.gc?.();
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, rss: usage.rss, external: usage.external, arrayBuffers: usage.arrayBuffers };
}

/** Cancel an in-flight inspection at several points, then import the same log again on a fresh worker. */
async function benchCancelRetry(presetName, preset, { repeat }) {
  const bytes = buildSyntheticWpilog(preset.options);
  const fileName = `${presetName}.wpilog`;
  const referenceMs = measure(() => core.inspectWpilog(bytes, fileName), { warmup: 1, repeat }).medianMs;
  const reference = core.inspectWpilog(bytes, fileName);
  const fractions = [0.05, 0.3, 0.6];
  const runs = [];
  for (const fraction of fractions) {
    for (let run = 0; run < repeat; run++) {
      const handle = spawnWorker();
      await waitOnline(handle.worker);
      const pending = post(handle.worker, { type: 'inspect', bytes, fileName, requestId: 1 });
      pending.catch(() => undefined);
      await new Promise((done) => setTimeout(done, Math.max(1, referenceMs * fraction)));
      const cancelStarted = performance.now();
      const exitPromise = handle.exited;
      handle.worker.terminate();
      let settlement = 'resolved';
      try {
        await pending;
      } catch (error) {
        settlement = error.message;
      }
      const settledAfterMs = performance.now() - cancelStarted;
      await exitPromise;
      const exitedAfterMs = performance.now() - cancelStarted;
      // Retry at once on a fresh worker: the same bytes must still import.
      const retryStarted = performance.now();
      const retry = await workerInspect(bytes, fileName);
      const retryExitMs = await terminate(retry.handle);
      const retryShape = retry.inspection.catalog.entries.length === reference.catalog.entries.length
        && retry.inspection.candidates.length === reference.candidates.length;
      runs.push({
        cancelAfterFraction: fraction,
        settlement,
        settledAfterMs: round(settledAfterMs),
        exitedAfterMs: round(exitedAfterMs),
        retryJobMs: round(performance.now() - retryStarted),
        retryExitMs: round(retryExitMs),
        retryMatchesReference: retryShape,
        liveWorkersAfter: liveWorkers.size,
      });
    }
  }
  const settlements = [...new Set(runs.map((run) => run.settlement))];
  return {
    preset: presetName,
    bytes: bytes.length,
    referenceInspectMs: round(referenceMs),
    runs,
    summary: {
      runs: runs.length,
      settlements,
      allRetriesMatched: runs.every((run) => run.retryMatchesReference),
      noLiveWorkersLeft: runs.every((run) => run.liveWorkersAfter === 0),
      maxSettledAfterMs: Math.max(...runs.map((run) => run.settledAfterMs)),
      maxExitedAfterMs: Math.max(...runs.map((run) => run.exitedAfterMs)),
    },
  };
}

/** Consecutive full imports (inspect + extract through workers), memory and handles after each cycle. */
async function benchRepeatedImport(presetName, preset, { cycles }) {
  const bytes = buildSyntheticWpilog(preset.options);
  const fileName = `${presetName}.wpilog`;
  const before = { ...memorySnapshot(), resources: resourceCounts() };
  const exitsBefore = workerExits;
  const series = [];
  for (let cycle = 1; cycle <= cycles; cycle++) {
    const inspect = await workerInspect(bytes, fileName);
    const selection = selectionFor(inspect.inspection, fileName);
    const extractHandle = spawnWorker();
    await waitOnline(extractHandle.worker);
    const extract = await post(extractHandle.worker, { type: 'extract', bytes, inspection: inspect.inspection, selection });
    await terminate(inspect.handle);
    await terminate(extractHandle);
    const snapshot = { ...memorySnapshot(), resources: resourceCounts(), liveWorkers: liveWorkers.size };
    series.push({
      cycle,
      samples: extract.data.trajectory.samples.length,
      workerExitsSoFar: workerExits,
      ...snapshot,
      heapUsedMB: round(snapshot.heapUsed / 2 ** 20, 2),
      rssMB: round(snapshot.rss / 2 ** 20, 2),
      arrayBuffersMB: round(snapshot.arrayBuffers / 2 ** 20, 2),
    });
  }
  const warmed = series.slice(1);
  const spread = (key) => (warmed.length > 0 ? { min: Math.min(...warmed.map((item) => item[key])), max: Math.max(...warmed.map((item) => item[key])) } : null);
  return {
    preset: presetName,
    bytes: bytes.length,
    cycles,
    note: '每轮 = 新 worker inspect + 新 worker extract，两者 terminate 并等到 exit 事件后取样；取样前调用 gc（--expose-gc）',
    exposedGc: typeof globalThis.gc === 'function',
    before: { heapUsedMB: round(before.heapUsed / 2 ** 20, 2), rssMB: round(before.rss / 2 ** 20, 2) },
    series,
    spreadAfterFirstCycle: {
      heapUsedMB: spread('heapUsedMB') && { min: spread('heapUsedMB').min, max: spread('heapUsedMB').max },
      rssMB: spread('rssMB') && { min: spread('rssMB').min, max: spread('rssMB').max },
      arrayBuffersMB: spread('arrayBuffersMB') && { min: spread('arrayBuffersMB').min, max: spread('arrayBuffersMB').max },
    },
    allCyclesSameSamples: series.every((item) => item.samples === series[0].samples),
    noLiveWorkers: series.every((item) => item.liveWorkers === 0),
    workerExitsExpected: cycles * 2,
    workerExitsObserved: workerExits - exitsBefore,
  };
}

/* ------------------------------------------------------------------ */
/* bench: orchestration                                                */
/* ------------------------------------------------------------------ */

async function bench() {
  const profileName = flags.preset ?? 'quick';
  const profile = PROFILES[profileName];
  if (!profile) {
    summary(`未知 --preset：${profileName}（可选 ${Object.keys(PROFILES).join('|')}）`);
    process.exit(1);
  }
  const warmup = Number(flags.warmup ?? profile.warmup);
  const repeat = Number(flags.repeat ?? profile.repeat);
  const only = typeof flags.only === 'string' ? new Set(flags.only.split(',')) : new Set(STAGES);
  for (const stage of only) {
    if (!STAGES.includes(stage)) {
      summary(`未知 --only 阶段：${stage}（可选 ${STAGES.join(',')}）`);
      process.exit(1);
    }
  }
  const started = performance.now();
  const failed = [];
  const result = { profile: profileName, warmup, repeat, method: {
    warmupPerMeasurement: warmup,
    repeatsPerMeasurement: repeat,
    statistic: '每项给中位数、最小、最大与 p25/p75；样本逐个列出',
    gcBeforeEachRun: typeof globalThis.gc === 'function',
    stages: {
      containerScan: 'catalogWpilog（容器扫描/目录建立，dist 内部模块，与 index 同实例）',
      inspect: 'inspectWpilog（容器扫描 + schema + 一次有界共享扫描完成候选预览与自动信号，产品导出函数）',
      candidateAndIntervals: 'inspect − containerScan（派生）',
      poseExtract: 'extractWpilogTrajectory（首个非目标候选 × 第一个自动时段）',
      fullImport: 'inspect + poseExtract（派生）',
    },
    scanCount: 'scanObservation.scanCount 是容器计数器实测的全文件扫描次数；modelScanCount 仅为当前代码结构的粗估算，不可当实测',
    memory: 'memoryAfterBenchMB 是 benchPreset 计时与计数完成后 gc 一次的堆/RSS 快照（观察值，不设门限）',
  } };

  if (only.has('presets')) {
    result.presets = [];
    for (const name of profile.presets) {
      summary(`… 预设 ${name}（${PRESETS[name].label}）`);
      try {
        const presetRepeat = Math.min(repeat, PRESETS[name].maxRepeat ?? repeat);
        const item = benchPreset(name, PRESETS[name], { warmup: Math.min(warmup, presetRepeat), repeat: presetRepeat });
        result.presets.push(item);
        if (!item.verified.ok) failed.push({ class: `presets.${name}`, detail: item.verified.mismatches });
        summary(
          `   ${item.bytes} B，${item.entries} 条目，${item.dataRecords} 记录：容器扫描 ${item.stages.containerScanMs.medianMs} ms，inspect ${item.stages.inspectMs.medianMs} ms，提取 ${item.stages.poseExtractMs.medianMs} ms，inspect/扫描 ${item.ratioInspectOverScan}×（实测全文件扫描 ${item.scanObservation.scanCount} 次，模型估算 ${item.modelScanCount} 次）`,
        );
      } catch (error) {
        failed.push({ class: `presets.${name}`, detail: error instanceof Error ? error.stack ?? error.message : String(error) });
        summary(`   失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (only.has('entrySweep')) {
    result.entrySweep = [];
    for (const item of ENTRY_SWEEP) {
      try {
        const measured = benchPreset(item.name, { label: '同字节、不同 struct 条目数', options: item.options }, { warmup, repeat });
        result.entrySweep.push(measured);
        if (!measured.verified.ok) failed.push({ class: `entrySweep.${item.name}`, detail: measured.verified.mismatches });
        summary(`… ${item.name}：${measured.bytes} B，${measured.entries} 条目，容器扫描 ${measured.stages.containerScanMs.medianMs} ms，inspect ${measured.stages.inspectMs.medianMs} ms（实测全文件扫描 ${measured.scanObservation.scanCount} 次，模型估算 ${measured.modelScanCount} 次，inspect 后堆 ${measured.memoryAfterBenchMB.heapUsedMB} MB / RSS ${measured.memoryAfterBenchMB.rssMB} MB）`);
      } catch (error) {
        failed.push({ class: `entrySweep.${item.name}`, detail: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  if (only.has('worker')) {
    const name = profile.workerPreset;
    summary(`… worker 往返（${name}，${PRESETS[name].label}）`);
    try {
      result.workerRoundTrip = await benchWorker(name, PRESETS[name], { warmup, repeat });
      const trip = result.workerRoundTrip;
      summary(`   inspect 线程内 ${trip.inThread.inspectMs.medianMs} ms，worker 作业 ${trip.inspectRoundTrip.jobMs.medianMs} ms（启动 ${trip.inspectRoundTrip.startupMs.medianMs} ms）；extract 线程内 ${trip.inThread.poseExtractMs.medianMs} ms，worker 作业 ${trip.extractRoundTrip.jobMs.medianMs} ms（启动 ${trip.extractRoundTrip.startupMs.medianMs} ms）`);
    } catch (error) {
      failed.push({ class: 'worker', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  }
  if (only.has('cancelRetry')) {
    summary('… 取消与重试');
    try {
      result.cancelRetry = await benchCancelRetry(profile.cancelRetryPreset, PRESETS[profile.cancelRetryPreset], { repeat });
      summary(`   ${result.cancelRetry.summary.runs} 次取消：结算 ${result.cancelRetry.summary.settlements.join('/')}，最慢结算 ${result.cancelRetry.summary.maxSettledAfterMs} ms，重试全部一致 ${result.cancelRetry.summary.allRetriesMatched}`);
      if (!result.cancelRetry.summary.allRetriesMatched || !result.cancelRetry.summary.noLiveWorkersLeft) {
        failed.push({ class: 'cancelRetry', detail: result.cancelRetry.summary });
      }
    } catch (error) {
      failed.push({ class: 'cancelRetry', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  }
  if (only.has('repeatedImport')) {
    summary(`… 连续重复导入 ×${profile.repeatedImportCycles}`);
    try {
      result.repeatedImport = await benchRepeatedImport(profile.repeatedImportPreset, PRESETS[profile.repeatedImportPreset], { cycles: profile.repeatedImportCycles });
      const spread = result.repeatedImport.spreadAfterFirstCycle;
      summary(`   每轮 ${result.repeatedImport.series[0]?.samples} 样本；首轮后 heapUsed ${spread.heapUsedMB?.min}–${spread.heapUsedMB?.max} MB，rss ${spread.rssMB?.min}–${spread.rssMB?.max} MB，worker 退出 ${result.repeatedImport.workerExitsObserved} 次`);
      if (!result.repeatedImport.allCyclesSameSamples || !result.repeatedImport.noLiveWorkers) {
        failed.push({ class: 'repeatedImport', detail: { allCyclesSameSamples: result.repeatedImport.allCyclesSameSamples, noLiveWorkers: result.repeatedImport.noLiveWorkers } });
      }
    } catch (error) {
      failed.push({ class: 'repeatedImport', detail: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  }

  const executed = [];
  if (result.presets) executed.push({ class: '容器扫描 / 候选识别 / 位姿提取（分阶段计时）', evidence: 'presets[].stages' });
  if (result.presets) executed.push({ class: '合成规模日志读取到底并逐样本核对', evidence: 'presets[].verified' });
  if (result.entrySweep) executed.push({ class: '同字节不同 struct 条目数的扫描成本与实测全文件扫描次数', evidence: 'entrySweep[].stages / entrySweep[].scanObservation / entrySweep[].memoryAfterBenchMB' });
  if (result.workerRoundTrip) executed.push({ class: 'worker 往返（node:worker_threads，同消息协议）', evidence: 'workerRoundTrip' });
  if (result.cancelRetry) executed.push({ class: '取消后结算与立即重试', evidence: 'cancelRetry' });
  if (result.repeatedImport) executed.push({ class: '连续重复导入与资源释放（gc 后内存、worker 退出计数）', evidence: 'repeatedImport' });
  result.status = {
    executed,
    skipped: [
      { class: '浏览器 Web Worker 往返与页面内存', reason: '本命令在 Node 内运行；浏览器实测需单独的浏览器模式' },
      { class: '真实大型 WPILOG / 转换 .hoot.wpilog / 原始 .hoot', reason: '本机声明位置缺样本（见 inventory）' },
    ],
    failed,
    unverified: [
      { class: '桌面端 .hoot → wpilog 端到端', reason: '需 owlet 运行时下载（EULA）与原始样本' },
    ],
    knownDefects: [],
    resolvedDefects: [
      { issue: 454, resolution: '末样本及非跨缺口单侧差分已修复并纳入 verified 不变量与 log-scale-synthetic/wpilog 测试' },
      { issue: 462, resolution: '候选预览与自动信号改为一次有界共享扫描（预览上限仍为 96）；实测扫描次数见 scanObservation' },
    ],
    scopeNotes: [
      { issue: 463, note: '3D 贴地轨迹由任务 17（fix/r1-trail-buffer）独占；本 Node bench 不判定 #463，浏览器探针结果见 browser 阶段报告' },
    ],
    elapsedMs: round(performance.now() - started),
  };
  writeReport(baseReport({ bench: result }), flags.out);
  if (failed.length > 0) {
    summary(`失败 ${failed.length} 项：${failed.map((item) => item.class).join('，')}`);
    process.exitCode = 1;
  }
}

/* ------------------------------------------------------------------ */
/* synth: write logs for manual / browser / task-09 reuse              */
/* ------------------------------------------------------------------ */

async function synth() {
  const out = typeof flags.out === 'string' ? flags.out : null;
  if (!out) {
    summary('synth 需要 --out <dir>');
    process.exit(1);
  }
  const setName = typeof flags.set === 'string' ? flags.set : 'tiny';
  const set = setName === 'bench' ? Object.entries(PRESETS).map(([name, preset]) => ({ name, options: preset.options, label: preset.label }))
    : setName === 'field' ? FIELD_SET
    : setName === 'tiny' ? [{ name: 'tiny', options: PRESETS.tiny.options, label: PRESETS.tiny.label }]
    : null;
  if (!set) {
    summary(`未知 --set：${setName}（可选 tiny|field|bench）`);
    process.exit(1);
  }
  const directory = resolve(out);
  mkdirSync(directory, { recursive: true });
  const manifest = [];
  for (const item of set) {
    const bytes = buildSyntheticWpilog(item.options);
    const resolved = resolveSynthOptions(item.options);
    const path = join(directory, `${item.name}.wpilog`);
    writeFileSync(path, bytes);
    manifest.push({
      name: item.name,
      label: item.label ?? null,
      file: `${item.name}.wpilog`,
      bytes: bytes.length,
      sha256: sha256(bytes),
      options: item.options,
      pose: { name: resolved.poseName, kind: resolved.poseKind, units: { length: resolved.lengthUnit, heading: resolved.headingUnit }, hasHeading: resolved.poseKind === 'struct' || resolved.withHeading },
      autoWindowsS: resolved.autoSpans.map((span) => [span.startS, span.endS]),
      expectedSamplesPerWindow: resolved.autoSpans.map((span) => synthExpectedSamples(resolved, span.startS, span.endS).length),
      anomalyPlan: {
        dropouts: resolved.dropouts,
        stationary: resolved.stationary,
        silentHolds: resolved.silentHolds,
        resets: resolved.resets,
        duplicateCount: resolved.duplicateCount,
        outOfOrderCount: resolved.outOfOrderCount,
      },
    });
    summary(`${item.name}.wpilog：${bytes.length} B，sha256 ${manifest.at(-1).sha256.slice(0, 16)}…`);
  }
  const manifestPath = join(directory, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify({ generator: 'scripts/log-bench/synth.ts', format: 'WPILib DataLog File Format 1.0', set: setName, logs: manifest }, null, 2)}\n`);
  summary(`清单已写入 ${manifestPath}`);
}

/* ------------------------------------------------------------------ */
/* browser: real Web Worker + real import dialog in headless Chrome    */
/* ------------------------------------------------------------------ */

async function browser() {
  const logName = typeof flags.log === 'string' ? flags.log : 'match-7m-50hz';
  const repeat = Number(flags.repeat ?? 3);
  // A preset name builds deterministically; anything else is read as a file
  // path and goes through the product's tolerant parser as untrusted input.
  const loadLog = (key) => {
    const preset = PRESETS[key];
    if (preset) return { bytes: buildSyntheticWpilog(preset.options), name: `${key}.wpilog` };
    const path = resolve(key);
    return { bytes: new Uint8Array(readFileSync(path)), name: basename(path) };
  };
  /** What the dialog imports by default: top non-target candidate × first auto window. */
  const samplesOf = (bytes, name) => {
    const inspection = core.inspectWpilog(bytes, name);
    const candidate = inspection.candidates.find((item) => !item.likelyTarget) ?? inspection.candidates[0];
    if (!candidate || inspection.autoIntervals.length === 0) return 0;
    return core.extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: LENGTH_UNITS.includes(candidate.unitHint) ? candidate.unitHint : 'm',
      headingUnit: 'rad',
      name,
    }).samples.length;
  };
  const started = performance.now();
  const { bytes, name } = loadLog(logName);
  const log = { bytes, logName: name, samples: samplesOf(bytes, name) };
  // Import-size probe on a second log (default 1501 samples): see browser.mjs.
  let probe = null;
  if (!flags['no-probe']) {
    const loaded = loadLog(typeof flags['probe-log'] === 'string' ? flags['probe-log'] : 'match-7m');
    probe = { bytes: loaded.bytes, logName: loaded.name, samples: samplesOf(loaded.bytes, loaded.name) };
  }
  const { browserBench } = await import('./browser.mjs');
  let result;
  try {
    result = await browserBench({ ...log, repeat, flags, probe });
  } catch (error) {
    // The stage failed mid-way: still write what was collected (diagnostics,
    // cleanup facts) and exit non-zero — never a silent crash.
    result = { stage: 'browser', ...log, skipped: null, cycles: [], cancel: [], pageErrors: [], probe: null, crashed: String(error instanceof Error ? error.message : error).slice(0, 300) };
  }
  const failed = [];
  const executed = [];
  const skipped = [];
  if (!result.skipped) {
    const flowErrors = result.pageErrors.filter((item) => item.phase === 'flows');
    if (flowErrors.length > 0) failed.push({ class: 'browser.page-error', detail: flowErrors.map((item) => item.message).slice(0, 3) });
    if (result.summary) executed.push({ class: '浏览器真实导入往返（真实 Web Worker + 真实对话框，重复导入）', evidence: 'browser.cycles[] / browser.summary' });
    else skipped.push({ class: '浏览器真实导入往返', reason: result.crashed ?? '主流程未完成' });
    const cancel = result.cancelSummary;
    if (cancel) {
      executed.push({ class: '浏览器取消（读取中 / 提取中）与取消后重试', evidence: 'browser.cancel[] / browser.cancelSummary' });
      if (cancel.anyDialogResurrected) failed.push({ class: 'browser.cancel', detail: 'a cancelled dialog came back' });
      if (cancel.anyToastAfterCancel) failed.push({ class: 'browser.cancel', detail: 'an import toast appeared after a cancel' });
      if (!cancel.allRetriesImported) failed.push({ class: 'browser.cancel', detail: 'a retry after cancel did not import cleanly' });
      if (cancel.workersLiveAfterCancelMax > 0) failed.push({ class: 'browser.cancel', detail: `workers constructed but not terminated after cancel: ${cancel.workersLiveAfterCancelMax}` });
      if (cancel.cancelDuringExtraction === 0) skipped.push({ class: '提取中取消', reason: `提取在取消点击前已完成（${cancel.extractionFinishedBeforeCancel} 次）或未能点击；见 browser.cancelAttempts` });
    } else skipped.push({ class: '浏览器取消与取消后重试', reason: result.crashed ?? '取消流程未运行' });
    if (result.summary && result.summary.workersLiveAfterMax > 0) failed.push({ class: 'browser.import', detail: `workers constructed but not terminated after import: ${result.summary.workersLiveAfterMax}` });
    if (result.final && result.final.workers && result.final.workers.live !== 0) failed.push({ class: 'browser.cleanup', detail: `workers left alive at the end: ${result.final.workers.live}` });
    if (result.portReleased !== true) failed.push({ class: 'browser.cleanup', detail: 'loopback port still listening' });
    if (result.final) executed.push({ class: '重复导入后的页面资源（CDP 强制 GC 后的堆、DOM 计数、worker 目标）', evidence: 'browser.final' });
  }
  if (result.crashed) failed.push({ class: 'browser.run', detail: result.crashed });
  // The probe states facts; the driver turns them into a failure class.
  const probeResult = result.probe;
  let probeFailed = false;
  if (probeResult && !probeResult.skipped) {
    if (probeResult.pageError || probeResult.rootEmptied) {
      probeFailed = true;
      const afterReload = probeResult.reload ? (probeResult.reload.recovered ? '刷新后恢复' : '刷新后仍白屏') : '未刷新';
      failed.push({
        class: 'browser.import.large-sample',
        detail: `导入 ${probeResult.samples} 样本的日志后页面出现未捕获异常/白屏：${probeResult.pageError?.message ?? '#root 为空'}（Issue #463）；${afterReload}`,
        evidence: 'browser.probe',
      });
    } else if (!probeResult.imported) {
      skipped.push({ class: '导入规模探针', reason: probeResult.crashed ?? '探针未完成导入' });
    } else {
      executed.push({ class: `导入 ${probeResult.samples} 样本后页面存活`, evidence: 'browser.probe' });
    }
  } else if (probeResult?.skipped) skipped.push({ class: '导入规模探针', reason: probeResult.skipped });
  else if (flags['no-probe']) skipped.push({ class: '导入规模探针', reason: '--no-probe' });
  else skipped.push({ class: '导入规模探针', reason: '浏览器阶段被跳过' });
  const state = result.skipped ? 'skipped' : failed.length > 0 ? 'failed' : 'executed';
  const line = (item) => (item ? `${item.medianMs} ms（${item.minMs}–${item.maxMs}）` : '—');
  summary(
    result.skipped
      ? `浏览器阶段跳过：${result.skipped}`
      : `浏览器（Chrome ${result.browserVersion}，无头静音；${result.log}，${log.samples} 样本）${state}：inspect 往返中位 ${line(result.summary?.inspectRoundTrip)}，extract 往返中位 ${line(result.summary?.extractRoundTrip)}；` +
        (result.cancelSummary
          ? `取消 ${result.cancelSummary.runs} 次（读取中 ${result.cancelSummary.cancelDuringInspection}，其中日志仍在读取 ${result.cancelSummary.cancelWhileStillReading}；提取中 ${result.cancelSummary.cancelDuringExtraction}），最慢关闭 ${result.cancelSummary.allClosedUnderMs} ms，取消后存活 worker 最多 ${result.cancelSummary.workersLiveAfterCancelMax}，导入后存活 worker 最多 ${result.summary?.workersLiveAfterMax ?? '—'}`
          : `取消流程未完成：${result.crashed ?? '—'}`) +
        (probeResult?.skipped ? `；探针跳过：${probeResult.skipped}` : probeResult ? `；探针（${probeResult.samples} 样本）：${probeResult.pageError ? `页面异常「${probeResult.pageError.message}」` : probeResult.imported ? '页面存活' : probeResult.crashed ?? '未完成'}${probeResult.reload ? `，刷新后${probeResult.reload.recovered ? '恢复' : `仍白屏（#root 子节点 ${probeResult.reload.rootChildrenAtEnd}）`}` : ''}` : '') +
        (failed.length > 0 ? `；失败 ${failed.length} 项` : ''),
  );
  writeReport(baseReport({
    browser: result,
    status: {
      stage: 'browser', state, executed, skipped, failed,
      unverified: [
        { class: '真实大型 WPILOG 的浏览器往返', reason: '本机声明位置缺样本（见 inventory）' },
        { class: '桌面端 .hoot → wpilog 端到端', reason: '需 owlet 运行时下载（EULA）与原始样本' },
      ],
      knownDefects: probeFailed ? [{ issue: 463, summary: '导入约 1.4k 样本以上的轨迹后 3D 贴地轨迹构建抛 RangeError，应用白屏（见 browser.probe）' }] : [],
      elapsedMs: round(performance.now() - started),
    },
  }), flags.out);
  if (result.skipped) process.exitCode = 3;
  else if (failed.length > 0) process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* compat: real-sample compatibility verification (r3-log-compat-verify) */
/* ------------------------------------------------------------------ */

/** Discovery never leaves the configured directory: no symlinks, no dot-entries, bounded depth and count. */
const COMPAT_MAX_DEPTH = 3;
const COMPAT_MAX_FILES_PER_DIRECTORY = 256;

/** The declared sample locations only (samples READMEs, wpilog/hoot-samples tests). Env values stay out of every report. */
function compatDirectories() {
  const fixtureDir = process.env.WPILog_FIXTURE_DIR;
  const hootDir = process.env.HOOT_SAMPLE_DIR;
  return [
    { role: 'WPILog_FIXTURE_DIR', path: fixtureDir ? resolve(fixtureDir) : '/tmp/wpilog-samples', configured: fixtureDir ? 'env' : 'default', defaultPath: '/tmp/wpilog-samples' },
    { role: 'HOOT_SAMPLE_DIR', path: hootDir ? resolve(hootDir) : join(ROOT, 'samples/hoot'), configured: hootDir ? 'env' : 'default', defaultPath: 'samples/hoot' },
    { role: 'repo:samples/wpilog', path: join(ROOT, 'samples/wpilog'), configured: 'repo', defaultPath: 'samples/wpilog' },
  ];
}

function discoverCompatFiles(directory, depth = 0, out = []) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (depth < COMPAT_MAX_DEPTH) discoverCompatFiles(full, depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isWpilogName(entry.name) || /\.hoot$/i.test(entry.name)) out.push(full);
    if (out.length >= COMPAT_MAX_FILES_PER_DIRECTORY) return out;
  }
  return out;
}

/** SHA-256 of a whole file without holding it in memory (for `.hoot`, of which only the header is ever read). */
function sha256File(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** The first `length` bytes of a file (shorter when the file is shorter). */
function readHead(path, length) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    return new Uint8Array(buffer.subarray(0, readSync(fd, buffer, 0, length, 0)));
  } finally {
    closeSync(fd);
  }
}

/** --redact: keep every count, class and verdict; withhold anything a team could be identified by. */
function redactCompatResult(result, token) {
  const redacted = JSON.parse(JSON.stringify(result));
  redacted.originalNameWithheld = true;
  redacted.fileName = token;
  redacted.relativePath = undefined;
  if (redacted.poseSources) for (const source of redacted.poseSources) source.entryName = `entry#${source.entryId}`;
  if (redacted.autoIntervals) for (const interval of redacted.autoIntervals) interval.source = 'withheld';
  if (redacted.trajectories) {
    for (const item of redacted.trajectories) {
      item.pose = `entry#${item.poseEntryId}`;
      item.warningCount = item.warnings.length;
      item.warnings = [];
      if (item.error) item.error = /no pose samples inside/.test(item.error) ? 'no pose samples inside the window' : '<error withheld>';
    }
  }
  if (redacted.failures) for (const failure of redacted.failures) failure.detail = '<withheld>';
  if (redacted.header) redacted.header.extraHeader = redacted.header.extraHeader ? 'withheld' : '';
  return redacted;
}

async function compat() {
  const requireFixtures = flags['require-fixtures'] === true;
  const redact = flags.redact === true;
  const maxCombos = typeof flags['max-combos'] === 'string' ? Number(flags['max-combos']) : undefined;
  if (maxCombos !== undefined && (!Number.isInteger(maxCombos) || maxCombos < 0)) {
    summary(`--max-combos 需要非负整数，收到：${flags['max-combos']}`);
    process.exit(1);
  }
  const api = {
    inspectWpilog: core.inspectWpilog,
    extractWpilogTrajectory: core.extractWpilogTrajectory,
    makeSession: core.makeSession,
    serializeSession: core.serializeSession,
    deserializeSession: core.deserializeSession,
    detectCollisions: core.detectCollisions,
    probeHootFile: core.probeHootFile,
    isHootFileName: core.isHootFileName,
    hootCompliancyOffset: core.HOOT_COMPLIANCY_OFFSET,
    hootMinCompliancy: core.HOOT_MIN_COMPLIANCY,
    scanCounter: { reset: resetWpilogScanCount, get: getWpilogScanCount },
  };
  const synth = { buildSyntheticWpilog };

  // Declared directories only; the same directory configured twice is scanned once.
  const directories = [];
  const seenPaths = new Set();
  for (const dir of compatDirectories()) {
    if (seenPaths.has(dir.path)) continue;
    seenPaths.add(dir.path);
    directories.push({ ...dir, exists: existsSync(dir.path), candidates: [] });
  }
  const started = performance.now();
  for (const dir of directories) {
    if (!dir.exists) continue;
    dir.candidates = discoverCompatFiles(dir.path).map((path) => ({ path, fileName: basename(path), relativePath: relative(dir.path, path) }));
  }

  // Fixed fixtures match by file name across every configured directory, so a
  // file placed in the "wrong" one is still verified and the report says where.
  const located = new Map();
  for (const dir of directories) {
    for (const candidate of dir.candidates) {
      const fixture = COMPAT_FIXED_FIXTURES.find((item) => item.fileName === candidate.fileName) ?? null;
      located.set(candidate.path, { ...candidate, role: dir.role, fixture });
    }
  }
  const fixed = COMPAT_FIXED_FIXTURES.map((fixture) => {
    const hits = [...located.values()].filter((item) => item.fixture?.id === fixture.id);
    return { id: fixture.id, fileName: fixture.fileName, location: fixture.location, expectedSha256: fixture.expectedSha256, expectedBytes: fixture.expectedBytes, provenance: fixture.provenance, found: hits.length > 0, foundIn: hits[0]?.role ?? null, path: hits[0]?.path ?? null };
  });

  const results = [];
  let redactIndex = 0;
  const ordered = [...located.values()].sort((a, b) => (a.fixture ? 0 : 1) - (b.fixture ? 0 : 1) || a.fileName.localeCompare(b.fileName));
  for (const item of ordered) {
    const fixture = fixed.find((entry) => entry.id === item.fixture?.id) ?? null;
    const isRawHoot = /\.hoot$/i.test(item.fileName) && !isHootConvertedName(item.fileName);
    const token = `sample-${String(++redactIndex).padStart(2, '0')}${item.fileName.slice(item.fileName.lastIndexOf('.'))}`;
    const base = {
      fileName: redact && !fixture ? token : item.fileName,
      source: item.role,
      relativePath: redact && !fixture ? undefined : item.relativePath,
      fixtureId: fixture?.id ?? null,
    };
    let result;
    try {
      // A raw .hoot is never loaded whole: the probe reads the 71-byte header,
      // the size comes from stat and the digest streams in 4 MiB chunks.
      result = isRawHoot
        ? (() => {
          const head = readHead(item.path, core.HOOT_COMPLIANCY_OFFSET + 1);
          return { ...verifyHootBytes(api, head, item.fileName, { sha256: sha256File(item.path) }), bytes: statSync(item.path).size, headerBytesRead: head.length };
        })()
        : (() => {
          const bytes = new Uint8Array(readFileSync(item.path));
          return verifyWpilogBytes(api, bytes, item.fileName, { sha256: sha256(bytes), expectedSha256: fixture?.expectedSha256 ?? null, maxCombos });
        })();
    } catch (error) {
      result = {
        kind: isRawHoot ? 'hoot-raw' : 'wpilog', status: 'read-failed', bytes: null, sha256: null,
        failures: [{ class: 'io.read-failed', detail: error instanceof Error ? error.message : String(error) }],
      };
    }
    results.push({ ...base, ...(redact && !fixture ? redactCompatResult(result, token) : result) });
  }

  const negativeControls = runNegativeControls(api, synth);
  const controlsCaught = negativeControls.filter((item) => item.caught).length;

  // Status: every class is listed separately — missing, header-only and
  // unverified never count as verified, and any failure class fails the run.
  const failures = [];
  for (const result of results) for (const failure of result.failures ?? []) failures.push({ file: result.fileName, ...failure });
  for (const entry of fixed) {
    if (!entry.found) continue;
    const result = results.find((item) => item.fixtureId === entry.id);
    if (!result) failures.push({ file: entry.fileName, class: 'fixture.not-verified', detail: 'file was located but no verification result was produced' });
    // A digest mismatch is already a chain failure; a size mismatch is reported on its own so a
    // wrong file is obvious even before the hash is read.
    else if (entry.expectedBytes !== null && result.bytes !== null && result.bytes !== entry.expectedBytes) failures.push({ file: entry.fileName, class: 'fixture.size-mismatch', detail: `recorded ${entry.expectedBytes} bytes, got ${result.bytes}`, evidence: 'bytes' });
  }
  if (!negativeControlsAllCaught(negativeControls)) failures.push({ file: null, class: 'negative-control.not-caught', detail: `${negativeControls.length - controlsCaught} negative control(s) were not caught`, evidence: 'negativeControls[]' });

  const classify = (result) => {
    if (result.status === 'read-failed') return 'read-failed';
    if (result.status === 'header-probed') return result.failures.length > 0 ? 'header-probed-failed' : result.verdict === 'convertible' ? 'header-probed-convertible' : 'header-probed-rejected';
    if (result.status === 'parse-failed') return 'parse-failed';
    // verifyWpilogBytes records a digest mismatch only against a recorded digest.
    if (result.failures.some((failure) => failure.class === 'fixture.hash-mismatch')) return 'hash-mismatch';
    return result.status;
  };
  const counts = {};
  for (const result of results) {
    const state = classify(result);
    counts[state] = (counts[state] ?? 0) + 1;
    result.classification = state;
  }
  const missing = fixed.filter((entry) => !entry.found).map((entry) => ({ id: entry.id, fileName: entry.fileName, location: entry.location }));
  for (const entry of missing) counts.missing = (counts.missing ?? 0) + 1;

  const unverified = [
    { class: '桌面端 .hoot → owlet → .hoot.wpilog 端到端转换', reason: '须由用户在桌面 App 内同意 CTRE EULA 后运行转换器；本命令只做只读头部探测，不下载、不转换、不同意许可' },
    ...missing.map((entry) => ({ class: `${entry.fileName}（${entry.location}）`, reason: '既定配置目录中缺失，未验证' })),
    ...results.filter((result) => result.combos?.capped).map((result) => ({ class: `${result.fileName} 的候选 × 时段组合`, reason: `超过 --max-combos ${maxCombos}，${result.combos.planned - result.combos.attempted} 个组合未执行` })),
  ];

  const state = failures.length > 0 ? 'failed' : 'executed';
  const hootProbed = results.filter((result) => result.status === 'header-probed');
  const line = Object.entries(counts).map(([key, value]) => `${key}=${value}`).join('，') || '目录中没有样本';
  summary(
    `兼容验证（只读；仅既定配置目录）${state}：${line}；负对照 ${controlsCaught}/${negativeControls.length} 检出；` +
      (hootProbed.length > 0 ? `头部探测 ${hootProbed.length} 个（convertible ${hootProbed.filter((item) => item.verdict === 'convertible').length} / rejected ${hootProbed.filter((item) => item.verdict === 'rejected').length}）；` : '') +
      `未验 ${unverified.length} 项（含桌面 .hoot 端到端）` +
      (failures.length > 0 ? `；失败 ${failures.length} 项` : '') +
      (requireFixtures && missing.length > 0 ? `；--require-fixtures：缺件 ${missing.length}` : ''),
  );
  writeReport(baseReport({
    compat: {
      declaredLocations: {
        WPILog_FIXTURE_DIR: process.env.WPILog_FIXTURE_DIR ? '已设置（值不记录）' : '未设置 → 默认 /tmp/wpilog-samples',
        HOOT_SAMPLE_DIR: process.env.HOOT_SAMPLE_DIR ? '已设置（值不记录）' : '未设置 → 默认 samples/hoot',
        'samples/wpilog': '仓库已提交样本',
      },
      discovery: { recursive: true, maxDepth: COMPAT_MAX_DEPTH, maxFilesPerDirectory: COMPAT_MAX_FILES_PER_DIRECTORY, symlinksFollowed: false, dotEntriesSkipped: true, redacted: redact },
      directories: directories.map((dir) => ({ role: dir.role, configured: dir.configured, defaultPath: dir.defaultPath, exists: dir.exists, candidateFiles: dir.candidates.length })),
      fixedFixtures: fixed.map((entry) => ({ ...entry, path: undefined, classification: results.find((result) => result.fixtureId === entry.id)?.classification ?? 'missing' })),
      files: results,
      negativeControls,
      desktopHootEndToEnd: {
        status: 'unverified',
        reasons: ['本命令只对 .hoot 做只读头部与 compliancy 探测（offset 70，最低 6）', 'owlet 转换器须由用户在桌面 App 内同意 EULA 后运行时下载；严禁由脚本代为下载、转换或同意许可', '转换产物 .hoot.wpilog 解析成功也不能替代桌面端到端'],
      },
      status: { stage: 'compat', state, counts, missing, unverified, failures, negativeControlsCaught: controlsCaught, negativeControlsTotal: negativeControls.length, requireFixtures, elapsedMs: round(performance.now() - started) },
    },
  }, COMPAT_TASK), flags.out);
  if (failures.length > 0) process.exitCode = 1;
  else if (requireFixtures && missing.length > 0) process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* dispatch                                                            */
/* ------------------------------------------------------------------ */

if (command === 'inventory') await inventory();
else if (command === 'bench') await bench();
else if (command === 'synth') await synth();
else if (command === 'browser') await browser();
else if (command === 'compat') await compat();
