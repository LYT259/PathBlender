/**
 * Log compatibility verification chain (task r3-log-compat-verify, 2026-12-29).
 * Developer doc: docs/formats/log-compatibility-verification.md (中文).
 *
 * Everything a configured sample directory holds goes through ONE chain that
 * mirrors what the product does on import, plus the checks the import dialog
 * never runs (end-velocity invariant, session save/load round trip, a basic
 * collision call):
 *
 *   .wpilog / .hoot.wpilog  inspectWpilog → every pose candidate × every auto
 *                           interval extractWpilogTrajectory → trajectory health
 *                           → makeSession+serializeSession+deserializeSession →
 *                           detectCollisions (no throw)
 *   .hoot                   probeHootFile ONLY — header byte + compliancy. The
 *                           owlet download / conversion / EULA never runs here;
 *                           the desktop end-to-end stays `unverified` in report.
 *
 * The chain never decides a damaged or missing input is fine: a parse error, a
 * hash mismatch, a non-finite sample, a round-trip mismatch or a thrown
 * collision call is a failure class in the result, and the negative controls
 * (`runNegativeControls`) prove each detector can actually fire.
 *
 * Zero runtime imports: the product functions, the scan counter, SHA-256 and
 * the synthetic generator are injected, so the same chain runs under Node type
 * stripping (scripts/log-bench/run.mjs, against the built Core) and under
 * vitest (packages/core/test/log-compat.test.ts, against the Core source).
 */

import type { Trajectory } from '../../packages/core/src/types';
import type { SessionTrajectory } from '../../packages/core/src/session';
import type { CollisionInterval } from '../../packages/core/src/collision/detect';
import type { HootProbeResult } from '../../packages/core/src/parsers/hoot';
import type { WpilogExtractionSelection, WpilogInspection } from '../../packages/core/src/parsers/wpilog';

export const COMPAT_TASK = 'task:r3-log-compat-verify';

/** Field id every round-trip session is serialized against (a repo field, no custom geometry). */
export const COMPAT_FIELD_ID = 'rebuilt-2026';

/** #462 contract: one inspectWpilog never needs more than three full-file scans, whatever the entry count. */
export const COMPAT_MAX_INSPECT_SCANS = 3;

export const COMPAT_LENGTH_UNITS: readonly string[] = ['m', 'cm', 'in', 'ft'];

const VELOCITY_EPS = 1e-9;
const TIME_EPS = 1e-12;
const SAMPLE_KEYS = ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'] as const;
type Sample = Trajectory['samples'][number];

/* ------------------------------------------------------------------ */
/* Injected product API                                                */
/* ------------------------------------------------------------------ */

/**
 * The product functions the chain calls. Injected so the vitest suite passes
 * the Core source modules and the driver passes the built dist — the chain
 * itself never imports Core.
 */
export interface CompatProductApi {
  inspectWpilog(bytes: Uint8Array, fileName: string): WpilogInspection;
  extractWpilogTrajectory(
    bytes: Uint8Array,
    inspection: WpilogInspection,
    selection: WpilogExtractionSelection,
  ): Trajectory;
  makeSession(traj: Trajectory, colorIndex?: number): SessionTrajectory;
  serializeSession(robots: readonly SessionTrajectory[], fieldId: string): string;
  deserializeSession(text: string): { robots: SessionTrajectory[] };
  detectCollisions(
    robots: readonly SessionTrajectory[],
    opts?: { stepS?: number; toleranceS?: number },
  ): CollisionInterval[];
  probeHootFile(bytes: Uint8Array): HootProbeResult;
  isHootFileName(name: string): boolean;
  hootCompliancyOffset: number;
  hootMinCompliancy: number;
  /** Module-level container scan counter (#462 guard): reset before one inspect, read after. */
  scanCounter?: { reset(): void; get(): number };
}

/** The deterministic generator the negative controls build their damaged inputs with. */
export interface CompatSynth {
  buildSyntheticWpilog(options: Record<string, unknown>): Uint8Array;
}

/* ------------------------------------------------------------------ */
/* Fixed fixtures (the files the repo asks users to fetch locally)      */
/* ------------------------------------------------------------------ */

export type CompatFixtureLocation = 'WPILog_FIXTURE_DIR' | 'HOOT_SAMPLE_DIR' | 'repo:samples/wpilog';

export interface CompatFixedFixture {
  id: string;
  fileName: string;
  /** Declared directory the file is expected in. */
  location: CompatFixtureLocation;
  /** SHA-256 the repo records for this file; null = no digest is recorded (never invented). */
  expectedSha256: string | null;
  /** Size the repo records for this file; null = not recorded. */
  expectedBytes: number | null;
  provenance: string;
}

/**
 * The four local-only fixtures plus the committed DogLog sample. Only the
 * hoot conversion product has a digest in the repo (samples/hoot/README.md);
 * the three large DS logs have none recorded, so they are hashed and reported
 * but cannot be pinned. The committed sample's digest is its committed bytes'.
 */
export const COMPAT_FIXED_FIXTURES: readonly CompatFixedFixture[] = [
  { id: 'wpilog-large-q68', fileName: 'FRC_20241110_165657__Q68.wpilog', location: 'WPILog_FIXTURE_DIR', expectedSha256: null, expectedBytes: null, provenance: 'samples/wpilog/README.md（jonahsnider/wpilog-parser 夹具集，FRC DS 日志）' },
  { id: 'wpilog-large-e14', fileName: 'FRC_20250727_235138__E14.wpilog', location: 'WPILog_FIXTURE_DIR', expectedSha256: null, expectedBytes: null, provenance: 'samples/wpilog/README.md（同上）' },
  { id: 'wpilog-large-e2', fileName: 'FRC_20251109_211045__E2.wpilog', location: 'WPILog_FIXTURE_DIR', expectedSha256: null, expectedBytes: null, provenance: 'samples/wpilog/README.md（同上）' },
  {
    id: 'hoot-converted-sim',
    fileName: 'sim_2025-02-27_16-16-47.hoot.wpilog',
    location: 'HOOT_SAMPLE_DIR',
    expectedSha256: 'b830e32bb1f7a516d5303046d731e4aa6184656b359877b8b362d76462073bcf',
    expectedBytes: 102933199,
    provenance: 'samples/hoot/README.md（Chief Delphi 公开附件，Phoenix 6 SysId 仿真转换产物；无明示许可，不入库）',
  },
  {
    id: 'wpilog-committed-doglog',
    fileName: 'WPILIB_TBD_aba74b981a582b4b.wpilog',
    location: 'repo:samples/wpilog',
    expectedSha256: '58b384db73bd74fbb7a5507d471d539bccaf9ee51d4a4f9a49794b7a410862f1',
    expectedBytes: 40295,
    provenance: '仓库已提交（samples/wpilog/README.md，MIT wpilog-parser 夹具）',
  },
];

/* ------------------------------------------------------------------ */
/* File-name routing                                                   */
/* ------------------------------------------------------------------ */

/** `.hoot.wpilog` — the owlet conversion product; still a WPILOG container. */
export function isHootConvertedName(name: string): boolean {
  return /\.hoot\.wpilog$/i.test(name);
}

export function isWpilogName(name: string): boolean {
  return /\.wpilog$/i.test(name);
}

/* ------------------------------------------------------------------ */
/* Trajectory health                                                   */
/* ------------------------------------------------------------------ */

export interface CompatHealth {
  samples: number;
  /** Every t/x/y/heading/vx/vy/omega is a finite number. */
  finite: boolean;
  /** t[0] >= 0 and strictly increasing time. */
  monotonicTime: boolean;
  durationMatchesLastT: boolean;
  /** Gaps/jumps sorted, startT <= endT, inside [0, duration], non-overlapping, known kind. */
  gapsWellFormed: boolean;
  /** Samples whose velocity is a negative zero. Harmless numerically (JSON writes it as 0); an observation, never a failure — the product normalizes -0 only on the one-sided (#454) branch. */
  negativeZeroVelocities: number;
  /** First sample velocity equals the forward difference when linked to its neighbour (null: fewer than two samples). */
  firstVelocityConsistent: boolean | null;
  /** Last sample velocity equals the backward difference when linked (#454 invariant; null: fewer than two samples). */
  lastVelocityConsistent: boolean | null;
  maxSpeedMps: number | null;
  maxAbsOmegaRadS: number | null;
  problems: string[];
}

export function trajectoryHealthy(health: CompatHealth): boolean {
  return (
    health.finite &&
    health.monotonicTime &&
    health.durationMatchesLastT &&
    health.gapsWellFormed &&
    health.firstVelocityConsistent !== false &&
    health.lastVelocityConsistent !== false &&
    health.problems.length === 0
  );
}

function shortestAngleDelta(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Closed-form checks on one extracted trajectory. The end-velocity checks
 * restate the product's finite-difference rule (#454): a sample linked to its
 * neighbour differentiates against it; a sample cut off by a gap or jump (or
 * alone) stays at zero. Nothing here reads the log — only the output.
 */
export function checkTrajectoryHealth(trajectory: Trajectory): CompatHealth {
  const samples = trajectory.samples;
  const gaps = trajectory.gaps ?? [];
  const problems: string[] = [];
  let finite = true;
  let monotonicTime = true;
  let negativeZeroVelocities = 0;
  let maxSpeed = 0;
  let maxOmega = 0;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (!SAMPLE_KEYS.every((key) => Number.isFinite(sample[key]))) {
      finite = false;
      problems.push(`sample ${i} carries a non-finite value`);
    }
    if (Object.is(sample.vx, -0) || Object.is(sample.vy, -0) || Object.is(sample.omega, -0)) negativeZeroVelocities++;
    if (sample.t < 0) {
      monotonicTime = false;
      problems.push(`sample ${i} time ${sample.t} is negative`);
    }
    if (i > 0 && !(sample.t > samples[i - 1]!.t)) {
      monotonicTime = false;
      problems.push(`sample ${i} time ${sample.t} does not increase over ${samples[i - 1]!.t}`);
    }
    if (Number.isFinite(sample.vx) && Number.isFinite(sample.vy)) maxSpeed = Math.max(maxSpeed, Math.hypot(sample.vx, sample.vy));
    if (Number.isFinite(sample.omega)) maxOmega = Math.max(maxOmega, Math.abs(sample.omega));
  }

  const lastT = samples.length === 0 ? 0 : samples[samples.length - 1]!.t;
  const durationMatchesLastT = Math.abs(trajectory.durationS - lastT) <= TIME_EPS;
  if (!durationMatchesLastT) problems.push(`durationS ${trajectory.durationS} differs from the last sample time ${lastT}`);

  let gapsWellFormed = true;
  let previousEnd = -Infinity;
  for (let i = 0; i < gaps.length; i++) {
    const gap = gaps[i]!;
    if (gap.kind !== 'gap' && gap.kind !== 'jump') {
      gapsWellFormed = false;
      problems.push(`gap ${i} has unknown kind ${String(gap.kind)}`);
    }
    if (!Number.isFinite(gap.startT) || !Number.isFinite(gap.endT) || gap.startT > gap.endT) {
      gapsWellFormed = false;
      problems.push(`gap ${i} spans [${gap.startT}, ${gap.endT}]`);
    }
    if (gap.startT < -TIME_EPS || gap.endT > lastT + TIME_EPS) {
      gapsWellFormed = false;
      problems.push(`gap ${i} [${gap.startT}, ${gap.endT}] lies outside [0, ${lastT}]`);
    }
    if (gap.startT < previousEnd - TIME_EPS) {
      gapsWellFormed = false;
      problems.push(`gap ${i} overlaps the previous gap`);
    }
    previousEnd = gap.endT;
  }

  /** A gap/jump is recorded from the sample before it to the sample after it. */
  const gapBetween = (i: number, j: number): boolean =>
    gaps.some((gap) => Math.abs(gap.startT - samples[i]!.t) <= TIME_EPS && Math.abs(gap.endT - samples[j]!.t) <= TIME_EPS);
  const matchesDifference = (a: Sample, b: Sample, sample: Sample): boolean => {
    const dt = b.t - a.t;
    if (!(dt > 1e-9)) return true;
    const expected = { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt, omega: shortestAngleDelta(a.heading, b.heading) / dt };
    const close = (got: number, want: number) => Math.abs(got - want) <= VELOCITY_EPS * Math.max(1, Math.abs(want));
    return close(sample.vx, expected.vx) && close(sample.vy, expected.vy) && close(sample.omega, expected.omega);
  };
  const heldAtZero = (sample: Sample): boolean => sample.vx === 0 && sample.vy === 0 && sample.omega === 0;

  let firstVelocityConsistent: boolean | null = null;
  let lastVelocityConsistent: boolean | null = null;
  if (samples.length >= 2) {
    firstVelocityConsistent = gapBetween(0, 1) ? heldAtZero(samples[0]!) : matchesDifference(samples[0]!, samples[1]!, samples[0]!);
    if (!firstVelocityConsistent) problems.push('first sample velocity disagrees with its linked neighbour (or is not held at zero across a gap)');
    const last = samples.length - 1;
    lastVelocityConsistent = gapBetween(last - 1, last) ? heldAtZero(samples[last]!) : matchesDifference(samples[last - 1]!, samples[last]!, samples[last]!);
    if (!lastVelocityConsistent) problems.push('last sample velocity disagrees with its linked neighbour (#454) or is not held at zero across a gap');
  }

  return {
    samples: samples.length,
    finite,
    monotonicTime,
    durationMatchesLastT,
    gapsWellFormed,
    negativeZeroVelocities,
    firstVelocityConsistent,
    lastVelocityConsistent,
    maxSpeedMps: samples.length > 0 ? maxSpeed : null,
    maxAbsOmegaRadS: samples.length > 0 ? maxOmega : null,
    problems,
  };
}

/* ------------------------------------------------------------------ */
/* Session round trip                                                  */
/* ------------------------------------------------------------------ */

export interface CompatRoundTrip {
  ok: boolean;
  samples: number;
  mismatches: number;
  firstMismatch: string | null;
  gapsKept: boolean;
  sourceKept: boolean;
  timingSourceKept: boolean;
  durationKept: boolean;
  error: string | null;
  /** The restored slot for a caller's follow-up check; consumers must clear it before serializing. */
  restored: SessionTrajectory | null;
}

/**
 * makeSession → serializeSession → deserializeSession on one trajectory, then
 * compare every sample field exactly (session files are plain JSON, so a
 * double must come back bit-identical), plus gaps, source, timing source and
 * duration. A mutating or throwing (de)serializer injected through the api is
 * how the negative controls prove this detector fires.
 */
export function checkSessionRoundTrip(api: CompatProductApi, trajectory: Trajectory): CompatRoundTrip {
  const result: CompatRoundTrip = {
    ok: false, samples: trajectory.samples.length, mismatches: 0, firstMismatch: null,
    gapsKept: false, sourceKept: false, timingSourceKept: false, durationKept: false, error: null, restored: null,
  };
  let text: string;
  try {
    text = api.serializeSession([api.makeSession(trajectory, 0)], COMPAT_FIELD_ID);
  } catch (error) {
    result.error = `serialize threw: ${messageOf(error)}`;
    return result;
  }
  let restored: SessionTrajectory | undefined;
  try {
    restored = api.deserializeSession(text).robots[0];
  } catch (error) {
    result.error = `deserialize threw: ${messageOf(error)}`;
    return result;
  }
  if (!restored) {
    result.error = 'deserialize returned no robot';
    return result;
  }
  result.restored = restored;
  const back = restored.trajectory;
  const count = Math.min(back.samples.length, trajectory.samples.length);
  for (let i = 0; i < count; i++) {
    const got = back.samples[i]!;
    const want = trajectory.samples[i]!;
    for (const key of SAMPLE_KEYS) {
      if (got[key] !== want[key]) {
        result.mismatches++;
        result.firstMismatch ??= `sample ${i} ${key}: ${String(want[key])} → ${String(got[key])}`;
      }
    }
  }
  if (back.samples.length !== trajectory.samples.length) {
    result.mismatches += Math.abs(back.samples.length - trajectory.samples.length);
    result.firstMismatch ??= `sample count ${trajectory.samples.length} → ${back.samples.length}`;
  }
  result.gapsKept = JSON.stringify(back.gaps ?? []) === JSON.stringify(trajectory.gaps ?? []);
  result.sourceKept = back.source === trajectory.source;
  result.timingSourceKept = back.timingSource === trajectory.timingSource;
  result.durationKept = back.durationS === trajectory.durationS;
  result.ok = result.mismatches === 0 && result.gapsKept && result.sourceKept && result.timingSourceKept && result.durationKept;
  if (!result.ok && result.firstMismatch === null) {
    result.firstMismatch = [
      !result.gapsKept ? 'gaps changed' : null,
      !result.sourceKept ? `source ${trajectory.source} → ${String(back.source)}` : null,
      !result.timingSourceKept ? `timingSource ${String(trajectory.timingSource)} → ${String(back.timingSource)}` : null,
      !result.durationKept ? `durationS ${trajectory.durationS} → ${back.durationS}` : null,
    ].find((line) => line !== null) ?? 'unknown mismatch';
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Collision smoke call                                                */
/* ------------------------------------------------------------------ */

export interface CompatCollision {
  ok: boolean;
  /** Intervals from a single-robot call (the product returns none for one robot). */
  singleCount: number;
  /** Intervals from the restored robot paired with a second copy of itself — the overlap detector must at least run. */
  pairCount: number;
  pairOverlapsWholeRun: boolean | null;
  error: string | null;
}

function finiteCollisionIntervals(intervals: unknown): boolean {
  if (!Array.isArray(intervals)) return false;
  return intervals.every((item) => {
    if (typeof item !== 'object' || item === null) return false;
    const record = item as Record<string, unknown>;
    return ['startT', 'endT', 'minCenterDistanceM', 'closestT'].every(
      (key) => typeof record[key] === 'number' && Number.isFinite(record[key] as number),
    );
  });
}

/**
 * Basic no-throw check. A single robot must report nothing; the restored robot
 * paired with an exact copy of itself must overlap for its whole run (an empty
 * result would mean the detector never saw the pair). Interval bounds must be
 * finite. Nothing here is a collision-correctness oracle — that lives in the
 * core collision suites.
 */
export function checkCollisionCall(api: CompatProductApi, robot: SessionTrajectory, trajectory: Trajectory): CompatCollision {
  const result: CompatCollision = { ok: false, singleCount: 0, pairCount: 0, pairOverlapsWholeRun: null, error: null };
  try {
    const single = api.detectCollisions([robot]);
    const pair = api.detectCollisions([robot, api.makeSession(trajectory, 1)]);
    if (!finiteCollisionIntervals(single) || !finiteCollisionIntervals(pair)) {
      result.error = 'detectCollisions returned a non-array or an interval with non-finite numbers';
      return result;
    }
    result.singleCount = single.length;
    result.pairCount = pair.length;
    if (result.singleCount !== 0) result.error = `a single robot reported ${result.singleCount} collision intervals`;
    // A trajectory shorter than one scan step (a single sample) has no run to
    // overlap over: the call must merely return an array.
    if (trajectory.durationS > 0) {
      if (result.pairCount === 0) {
        result.pairOverlapsWholeRun = false;
        result.error ??= 'a trajectory paired with an exact copy of itself produced no collision interval';
      } else {
        const first = pair[0]!;
        const last = pair[pair.length - 1]!;
        // The scan walks a fixed 0.02 s grid, so the end may land one step short.
        result.pairOverlapsWholeRun = Math.abs(first.startT) <= 1e-9 && last.endT >= trajectory.durationS - 0.05;
        if (!result.pairOverlapsWholeRun) result.error ??= `self-pair collision spans [${first.startT}, ${last.endT}] instead of [0, ${trajectory.durationS}]`;
      }
    }
    result.ok = result.error === null;
  } catch (error) {
    result.error = `detectCollisions threw: ${messageOf(error)}`;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* The wpilog chain                                                    */
/* ------------------------------------------------------------------ */

export type CompatLayerState = 'verified' | 'partial' | 'absent' | 'failed' | 'not-attempted';

export interface CompatFailure {
  class: string;
  detail: string;
  evidence?: string;
}

export interface CompatTrajectory {
  poseRank: number;
  poseEntryId: number;
  pose: string;
  poseKind: string;
  likelyTarget: boolean;
  unitHint: string | null;
  intervalIndex: number | null;
  intervalMode: 'auto' | 'manual-fallback';
  windowS: [number, number];
  /** extracted: samples came out; empty: no sample inside the window (honest product outcome); error: anything else. */
  outcome: 'extracted' | 'empty' | 'error';
  samples: number;
  durationS: number;
  gaps: number;
  jumps: number;
  warnings: string[];
  health: CompatHealth | null;
  roundTrip: CompatRoundTrip | null;
  collision: CompatCollision | null;
  error: string | null;
}

export type CompatLayerName =
  | 'container' | 'catalog' | 'schemas' | 'pose' | 'autoIntervals'
  | 'trajectories' | 'health' | 'sessionRoundTrip' | 'collision';

export interface CompatWpilogResult {
  kind: 'wpilog' | 'hoot-converted';
  fileName: string;
  bytes: number;
  sha256: string | null;
  /** verified: every attempted layer held. failed: at least one failure class. parse-failed: inspectWpilog threw. */
  status: 'verified' | 'failed' | 'parse-failed';
  inspectMs: number | null;
  inspectScanCount: number | null;
  header: { version: string; extraHeader: string; advantageKit: boolean } | null;
  entries: number | null;
  dataRecords: number | null;
  schemaLayouts: number | null;
  scan: WpilogInspection['catalog']['scan'] | null;
  timeSpanS: number | null;
  warnings: string[];
  poseSources: Array<{
    rank: number;
    entryId: number;
    entryName: string;
    kind: string;
    recordCount: number;
    spanS: number;
    hasHeading: boolean;
    likelyTarget: boolean;
    unitHint: string | null;
    outOfFieldRange: boolean;
    score: number;
  }>;
  autoIntervals: Array<{ startS: number; endS: number; source: string }>;
  combos: { candidates: number; intervals: number; planned: number; attempted: number; capped: boolean; manualFallback: boolean };
  layers: Record<CompatLayerName, CompatLayerState>;
  trajectories: CompatTrajectory[];
  failures: CompatFailure[];
}

export interface CompatWpilogOptions {
  sha256?: string | null;
  /** Recorded digest to compare against (null/undefined = nothing recorded). */
  expectedSha256?: string | null;
  /** Hard cap on candidate × interval extractions; anything beyond is reported as not attempted. */
  maxCombos?: number;
  /** Skip the extraction / round-trip / collision layers (inspect only). */
  inspectOnly?: boolean;
}

function round(value: number, digits = 3): number {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}

const EMPTY_LAYERS = (): Record<CompatLayerName, CompatLayerState> => ({
  container: 'not-attempted', catalog: 'not-attempted', schemas: 'not-attempted', pose: 'not-attempted',
  autoIntervals: 'not-attempted', trajectories: 'not-attempted', health: 'not-attempted', sessionRoundTrip: 'not-attempted', collision: 'not-attempted',
});

function aggregateLayer(items: readonly CompatTrajectory[], pick: (item: CompatTrajectory) => { ok: boolean } | null): CompatLayerState {
  const checked = items.map(pick).filter((entry): entry is { ok: boolean } => entry !== null);
  if (checked.length === 0) return 'not-attempted';
  const oks = checked.filter((entry) => entry.ok).length;
  if (oks === checked.length) return 'verified';
  return oks > 0 ? 'partial' : 'failed';
}

function hasFailure(result: { failures: CompatFailure[] }, className: string): boolean {
  return result.failures.some((failure) => failure.class === className);
}

/**
 * Run the whole chain on one log's bytes. Never throws for log content: every
 * problem lands in `failures` with a class so the driver can exit non-zero.
 */
export function verifyWpilogBytes(
  api: CompatProductApi,
  bytes: Uint8Array,
  fileName: string,
  options: CompatWpilogOptions = {},
): CompatWpilogResult {
  const failures: CompatFailure[] = [];
  const result: CompatWpilogResult = {
    kind: isHootConvertedName(fileName) ? 'hoot-converted' : 'wpilog',
    fileName,
    bytes: bytes.length,
    sha256: options.sha256 ?? null,
    status: 'verified',
    inspectMs: null,
    inspectScanCount: null,
    header: null,
    entries: null,
    dataRecords: null,
    schemaLayouts: null,
    scan: null,
    timeSpanS: null,
    warnings: [],
    poseSources: [],
    autoIntervals: [],
    combos: { candidates: 0, intervals: 0, planned: 0, attempted: 0, capped: false, manualFallback: false },
    layers: EMPTY_LAYERS(),
    trajectories: [],
    failures,
  };

  if (options.expectedSha256 && options.sha256 && options.expectedSha256 !== options.sha256) {
    failures.push({
      class: 'fixture.hash-mismatch',
      detail: 'bytes are not the recorded fixture',
      evidence: `expected ${options.expectedSha256.slice(0, 12)}…, got ${options.sha256.slice(0, 12)}…`,
    });
  }

  api.scanCounter?.reset();
  const started = performance.now();
  let inspection: WpilogInspection;
  try {
    inspection = api.inspectWpilog(bytes, fileName);
  } catch (error) {
    result.inspectMs = round(performance.now() - started);
    result.layers.container = 'failed';
    result.status = 'parse-failed';
    failures.push({ class: 'container.parse-error', detail: messageOf(error) });
    return result;
  }
  result.inspectMs = round(performance.now() - started);
  result.inspectScanCount = api.scanCounter?.get() ?? null;
  if (result.inspectScanCount !== null && result.inspectScanCount > COMPAT_MAX_INSPECT_SCANS) {
    failures.push({ class: 'inspect.scan-count', detail: `inspectWpilog ran ${result.inspectScanCount} full-file scans (#462 contract: ≤ ${COMPAT_MAX_INSPECT_SCANS})`, evidence: 'inspectScanCount' });
  }
  result.layers.container = 'verified';
  // Container damage is a property of the file, not of the product — but a
  // damaged sample must never be read as a clean verification.
  for (const warning of inspection.warnings) {
    if (warning.startsWith('corrupt timestamp')) failures.push({ class: 'container.corrupt-timestamp', detail: warning, evidence: 'warnings[]' });
    else if (warning.startsWith('truncated tail')) failures.push({ class: 'container.truncated-tail', detail: warning, evidence: 'warnings[]' });
  }
  result.warnings = [...inspection.warnings];
  result.header = {
    version: `0x${inspection.header.version.toString(16)}`,
    extraHeader: inspection.header.extraHeader,
    advantageKit: inspection.advantageKit,
  };
  result.entries = inspection.catalog.entries.length;
  result.dataRecords = inspection.catalog.entries.reduce((sum, entry) => sum + entry.recordCount, 0);
  result.schemaLayouts = inspection.schemas.layouts.size;
  result.scan = inspection.catalog.scan;
  result.timeSpanS = round((inspection.lastTimestampUs - inspection.firstTimestampUs) / 1e6);
  result.layers.catalog = result.entries > 0 ? 'verified' : 'absent';
  result.layers.schemas = result.schemaLayouts > 0 ? 'verified' : 'absent';
  if (result.entries === 0) failures.push({ class: 'catalog.empty', detail: 'the container parsed but holds no entries' });

  result.poseSources = inspection.candidates.map((candidate, rank) => ({
    rank,
    entryId: candidate.entryId,
    entryName: candidate.entryName,
    kind: candidate.kind,
    recordCount: candidate.recordCount,
    spanS: round(candidate.spanS),
    hasHeading: candidate.hasHeading,
    likelyTarget: candidate.likelyTarget,
    unitHint: candidate.unitHint ?? null,
    outOfFieldRange: candidate.outOfFieldRange,
    score: candidate.score,
  }));
  result.autoIntervals = inspection.autoIntervals.map((interval) => ({
    startS: interval.startUs / 1e6,
    endS: interval.endUs / 1e6,
    source: interval.source,
  }));
  result.layers.pose = inspection.candidates.length > 0 ? 'verified' : 'absent';
  result.layers.autoIntervals = inspection.autoIntervals.length > 0 ? 'verified' : 'absent';
  result.combos.candidates = inspection.candidates.length;
  result.combos.intervals = inspection.autoIntervals.length;

  // Every candidate × every detected auto interval. With no DS signal at all
  // the product offers a manual range, so the chain still exercises the later
  // layers on each candidate's own logged span (labelled, never counted as an
  // auto interval).
  interface Plan {
    candidate: WpilogInspection['candidates'][number];
    rank: number;
    intervalIndex: number | null;
    mode: CompatTrajectory['intervalMode'];
    windowS: [number, number];
  }
  const plans: Plan[] = [];
  result.combos.manualFallback = inspection.autoIntervals.length === 0;
  if (result.combos.manualFallback) {
    for (const [rank, candidate] of inspection.candidates.entries()) {
      const entry = inspection.catalog.byId.get(candidate.entryId);
      if (!entry || entry.recordCount < 2) continue;
      const startS = (entry.firstTimestampUs - inspection.firstTimestampUs) / 1e6;
      const endS = (entry.lastTimestampUs - inspection.firstTimestampUs) / 1e6;
      if (endS <= startS) continue;
      plans.push({ candidate, rank, intervalIndex: null, mode: 'manual-fallback', windowS: [round(startS), round(endS)] });
    }
  } else {
    for (const [rank, candidate] of inspection.candidates.entries()) {
      for (const [index, interval] of inspection.autoIntervals.entries()) {
        plans.push({ candidate, rank, intervalIndex: index, mode: 'auto', windowS: [round(interval.startUs / 1e6), round(interval.endUs / 1e6)] });
      }
    }
  }
  result.combos.planned = plans.length;
  if (options.inspectOnly) {
    if (failures.length > 0) result.status = 'failed';
    return result;
  }
  const cap = typeof options.maxCombos === 'number' && options.maxCombos >= 0 ? options.maxCombos : Number.POSITIVE_INFINITY;
  const run = plans.length > cap ? plans.slice(0, cap) : plans;
  result.combos.capped = plans.length > run.length;
  result.combos.attempted = run.length;

  for (const plan of run) {
    const { candidate } = plan;
    const label = `${candidate.entryName} × ${plan.intervalIndex === null ? 'manual' : `auto#${plan.intervalIndex}`}`;
    const item: CompatTrajectory = {
      poseRank: plan.rank,
      poseEntryId: candidate.entryId,
      pose: candidate.entryName,
      poseKind: candidate.kind,
      likelyTarget: candidate.likelyTarget,
      unitHint: candidate.unitHint ?? null,
      intervalIndex: plan.intervalIndex,
      intervalMode: plan.mode,
      windowS: plan.windowS,
      outcome: 'error',
      samples: 0,
      durationS: 0,
      gaps: 0,
      jumps: 0,
      warnings: [],
      health: null,
      roundTrip: null,
      collision: null,
      error: null,
    };
    result.trajectories.push(item);
    const lengthUnit = COMPAT_LENGTH_UNITS.includes(candidate.unitHint ?? '') ? candidate.unitHint : 'm';
    const selection: WpilogExtractionSelection = {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: plan.intervalIndex === null
        ? { mode: 'manual', startS: plan.windowS[0], endS: plan.windowS[1] }
        : { mode: 'auto', index: plan.intervalIndex },
      lengthUnit: lengthUnit as WpilogExtractionSelection['lengthUnit'],
      headingUnit: 'rad',
      name: fileName,
    };
    let trajectory: Trajectory;
    try {
      trajectory = api.extractWpilogTrajectory(bytes, inspection, selection);
    } catch (error) {
      const message = messageOf(error);
      item.error = message;
      // A candidate with no samples inside the window is an honest product
      // outcome (a teleop-only target pose, say), not a chain failure.
      if (/no pose samples inside/.test(message)) {
        item.outcome = 'empty';
      } else {
        failures.push({ class: 'extract.threw', detail: `${label}: ${message}`, evidence: 'trajectories[].error' });
      }
      continue;
    }
    item.outcome = 'extracted';
    item.samples = trajectory.samples.length;
    item.durationS = round(trajectory.durationS);
    const gaps = trajectory.gaps ?? [];
    item.gaps = gaps.filter((gap) => gap.kind === 'gap').length;
    item.jumps = gaps.filter((gap) => gap.kind === 'jump').length;
    item.warnings = trajectory.warnings;

    item.health = checkTrajectoryHealth(trajectory);
    if (!trajectoryHealthy(item.health)) {
      failures.push({ class: 'health.failed', detail: `${label}: ${item.health.problems.slice(0, 3).join('; ')}`, evidence: 'trajectories[].health.problems' });
    }
    item.roundTrip = checkSessionRoundTrip(api, trajectory);
    const restored = item.roundTrip.restored;
    // The restored slot is only for the collision call below; it must never
    // ride along into a report (it would embed the whole trajectory again).
    item.roundTrip.restored = null;
    if (!item.roundTrip.ok) {
      failures.push({ class: 'roundtrip.mismatch', detail: `${label}: ${item.roundTrip.error ?? item.roundTrip.firstMismatch ?? 'mismatch'}`, evidence: 'trajectories[].roundTrip' });
    } else if (restored) {
      item.collision = checkCollisionCall(api, restored, trajectory);
      if (!item.collision.ok) {
        failures.push({ class: 'collision.failed', detail: `${label}: ${item.collision.error ?? 'failed'}`, evidence: 'trajectories[].collision' });
      }
    }
  }

  result.layers.trajectories = aggregateLayer(result.trajectories, (item) =>
    item.outcome === 'error' ? { ok: false } : item.outcome === 'extracted' ? { ok: true } : null);
  result.layers.health = aggregateLayer(result.trajectories, (item) => item.health ? { ok: trajectoryHealthy(item.health) } : null);
  result.layers.sessionRoundTrip = aggregateLayer(result.trajectories, (item) => item.roundTrip ? { ok: item.roundTrip.ok } : null);
  result.layers.collision = aggregateLayer(result.trajectories, (item) => item.collision ? { ok: item.collision.ok } : null);
  if (failures.length > 0) result.status = 'failed';
  return result;
}

/* ------------------------------------------------------------------ */
/* The .hoot header probe                                              */
/* ------------------------------------------------------------------ */

export interface CompatHootResult {
  kind: 'hoot-raw';
  fileName: string;
  bytes: number;
  sha256: string | null;
  /** Header-only: never 'verified'. */
  status: 'header-probed';
  verdict: 'convertible' | 'rejected';
  nameMatches: boolean;
  probe: HootProbeResult;
  compliancyOffset: number;
  minCompliancy: number;
  /** Owlet conversion needs the desktop app, a user-accepted EULA and the real converter — none of which this chain touches. */
  desktopEndToEnd: 'unverified';
  failures: CompatFailure[];
}

/** Read-only header probe. Nothing here downloads, converts or records consent. */
export function verifyHootBytes(
  api: CompatProductApi,
  bytes: Uint8Array,
  fileName: string,
  options: { sha256?: string | null } = {},
): CompatHootResult {
  const probe = api.probeHootFile(bytes);
  const failures: CompatFailure[] = [];
  if (probe.kind === 'rejected' && probe.reason === 'truncated') {
    failures.push({ class: 'hoot.truncated', detail: `file ends before the compliancy byte at offset ${api.hootCompliancyOffset}`, evidence: 'probe' });
  }
  const nameMatches = api.isHootFileName(fileName);
  if (!nameMatches) failures.push({ class: 'hoot.name', detail: 'file name does not end in .hoot', evidence: 'nameMatches' });
  return {
    kind: 'hoot-raw',
    fileName,
    bytes: bytes.length,
    sha256: options.sha256 ?? null,
    status: 'header-probed',
    verdict: probe.kind === 'convertible' ? 'convertible' : 'rejected',
    nameMatches,
    probe,
    compliancyOffset: api.hootCompliancyOffset,
    minCompliancy: api.hootMinCompliancy,
    desktopEndToEnd: 'unverified',
    failures,
  };
}

/** Synthetic `.hoot` stub: zero bytes with one compliancy byte at `offset` (a stub cut at `offset` has none). */
export function hootStub(compliancy: number, length: number, offset: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (length > offset) new DataView(bytes.buffer).setUint8(offset, compliancy);
  return bytes;
}

/* ------------------------------------------------------------------ */
/* Negative controls                                                   */
/* ------------------------------------------------------------------ */

export interface CompatNegativeControl {
  id: string;
  /** What the detector must do for the control to count as caught. */
  expects: string;
  caught: boolean;
  observed: string;
}

function control(id: string, expects: string, caught: boolean, observed: string): CompatNegativeControl {
  return { id, expects, caught, observed };
}

const classesOf = (result: { failures: CompatFailure[] }): string => result.failures.map((failure) => failure.class).join('|') || 'none';

/**
 * Deliberately damaged inputs run through the SAME chain. A control is
 * "caught" only when the expected failure class or verdict appears; the
 * driver exits non-zero when any control is not caught, so a detector that
 * goes silent cannot hide behind a green run. Every input here is synthetic
 * (the deterministic generator or a zero-byte stub) — no real sample is read.
 */
export function runNegativeControls(api: CompatProductApi, synth: CompatSynth): CompatNegativeControl[] {
  const controls: CompatNegativeControl[] = [];

  // A clean, real product output: the baseline every sabotaged detector is
  // measured against, and the template for the hand-damaged trajectories.
  const cleanBytes = synth.buildSyntheticWpilog({ durationS: 4, poseRateHz: 50, telemetryEntries: 4, telemetryRateHz: 10, decoyTarget: true, seed: 3 });
  const cleanInspection = api.inspectWpilog(cleanBytes, 'neg-clean.wpilog');
  const cleanCandidate = cleanInspection.candidates.find((candidate) => !candidate.likelyTarget) ?? cleanInspection.candidates[0];
  if (!cleanCandidate || cleanInspection.autoIntervals.length === 0) {
    controls.push(control('baseline.synthetic-log', 'the generator yields a measured pose and an auto interval', false, `candidates=${cleanInspection.candidates.length}, intervals=${cleanInspection.autoIntervals.length}`));
    return controls;
  }
  const clean = api.extractWpilogTrajectory(cleanBytes, cleanInspection, {
    pose: { mode: 'candidate', entryId: cleanCandidate.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 },
    lengthUnit: 'm', headingUnit: 'rad', name: 'neg-clean.wpilog',
  });

  // 1–4. The health detector on hand-damaged copies of the clean output.
  const withSamples = (patch: (sample: Sample, index: number) => Sample, count = clean.samples.length): Trajectory => {
    const samples = clean.samples.slice(0, count).map(patch);
    return { ...clean, samples, durationS: samples[samples.length - 1]!.t, gaps: undefined, events: [] };
  };
  const nan = checkTrajectoryHealth(withSamples((sample, index) => (index === 1 ? { ...sample, vx: Number.NaN } : sample)));
  controls.push(control('health.non-finite', 'finite=false with a problem line', !nan.finite && nan.problems.length > 0, `finite=${nan.finite}, problems=${nan.problems.length}`));
  const backwards = checkTrajectoryHealth(withSamples((sample, index) => (index === 2 ? { ...sample, t: sample.t - 1 } : sample)));
  controls.push(control('health.non-monotonic', 'monotonicTime=false', !backwards.monotonicTime, `monotonicTime=${backwards.monotonicTime}`));
  const last = clean.samples.length - 1;
  const still = checkTrajectoryHealth(withSamples((sample, index) => (index === last ? { ...sample, vx: 0, vy: 0, omega: 0 } : sample)));
  controls.push(control('health.last-velocity-zero (#454)', 'lastVelocityConsistent=false', still.lastVelocityConsistent === false, `lastVelocityConsistent=${String(still.lastVelocityConsistent)}`));
  const healthy = checkTrajectoryHealth(withSamples((sample) => sample));
  controls.push(control('health.clean-baseline', 'the untouched product output is healthy', trajectoryHealthy(healthy), `healthy=${trajectoryHealthy(healthy)}, problems=${healthy.problems.length}`));

  // 5–8. Round trip and collision detectors with a sabotaged api.
  const mutating: CompatProductApi = {
    ...api,
    deserializeSession: (text) => {
      const restored = api.deserializeSession(text);
      const first = restored.robots[0]!.trajectory.samples[0]!;
      first.x += 0.001;
      return restored;
    },
  };
  const mutated = checkSessionRoundTrip(mutating, clean);
  controls.push(control('roundtrip.mismatch', 'ok=false with a sample mismatch', !mutated.ok && mutated.mismatches > 0, `ok=${mutated.ok}, mismatches=${mutated.mismatches}`));
  const throwing: CompatProductApi = { ...api, deserializeSession: () => { throw new Error('sabotaged'); } };
  const thrown = checkSessionRoundTrip(throwing, clean);
  controls.push(control('roundtrip.deserialize-throws', 'ok=false with an error', !thrown.ok && thrown.error !== null, `ok=${thrown.ok}, error=${thrown.error ?? 'null'}`));
  const collisionThrows: CompatProductApi = { ...api, detectCollisions: () => { throw new RangeError('sabotaged collision'); } };
  const robot = api.makeSession(clean, 0);
  const collision = checkCollisionCall(collisionThrows, robot, clean);
  controls.push(control('collision.throws', 'ok=false with an error', !collision.ok && collision.error !== null, `ok=${collision.ok}, error=${collision.error ?? 'null'}`));
  const collisionClean = checkCollisionCall(api, robot, clean);
  controls.push(control('collision.clean-baseline', 'the real detector accepts a single robot and reports a self-pair', collisionClean.ok, `ok=${collisionClean.ok}, pair=${collisionClean.pairCount}, error=${collisionClean.error ?? 'null'}`));

  // 9–11. Damaged containers through the real chain.
  const base = { durationS: 4, poseRateHz: 50, telemetryEntries: 4, telemetryRateHz: 10, decoyTarget: true, seed: 3 };
  const magic = verifyWpilogBytes(api, synth.buildSyntheticWpilog({ ...base, corrupt: 'magic' }), 'neg-magic.wpilog');
  controls.push(control('container.bad-magic', 'status=parse-failed with container.parse-error', magic.status === 'parse-failed' && hasFailure(magic, 'container.parse-error'), `status=${magic.status}, classes=${classesOf(magic)}`));
  const truncated = verifyWpilogBytes(api, synth.buildSyntheticWpilog({ ...base, truncateBytes: 40 }), 'neg-truncated.wpilog');
  const truncatedExtracted = truncated.trajectories.filter((item) => item.outcome === 'extracted').length;
  controls.push(control('container.truncated', 'container.truncated-tail recorded as a failure while the intact data still extracts', hasFailure(truncated, 'container.truncated-tail') && truncated.status === 'failed' && truncatedExtracted > 0, `status=${truncated.status}, classes=${classesOf(truncated)}, extracted=${truncatedExtracted}`));
  const badStamp = verifyWpilogBytes(api, synth.buildSyntheticWpilog({ ...base, corrupt: 'timestamp' }), 'neg-timestamp.wpilog');
  controls.push(control('container.bad-timestamp', 'container.corrupt-timestamp recorded', hasFailure(badStamp, 'container.corrupt-timestamp'), `status=${badStamp.status}, classes=${classesOf(badStamp)}`));

  // 12–13. #462 guard: a sabotaged counter must trip; the real counter must not.
  const inflated: CompatProductApi = { ...api, scanCounter: { reset: () => undefined, get: () => COMPAT_MAX_INSPECT_SCANS + 4 } };
  const scanInflated = verifyWpilogBytes(inflated, cleanBytes, 'neg-scans.wpilog', { inspectOnly: true });
  controls.push(control('inspect.scan-count', `inspect.scan-count recorded above ${COMPAT_MAX_INSPECT_SCANS} scans`, hasFailure(scanInflated, 'inspect.scan-count'), `scans=${String(scanInflated.inspectScanCount)}, classes=${classesOf(scanInflated)}`));
  // Both real callers (the driver and the vitest suite) inject the module counter; a caller
  // that does not cannot pass this control — the #462 guard is not optional here.
  const scanReal = verifyWpilogBytes(api, synth.buildSyntheticWpilog({ ...base, telemetryEntries: 64 }), 'neg-scans-real.wpilog', { inspectOnly: true });
  controls.push(control(
    'inspect.scan-count-baseline',
    `a real inspect stays ≤ ${COMPAT_MAX_INSPECT_SCANS} scans with many entries (needs the injected scan counter)`,
    scanReal.inspectScanCount !== null && scanReal.inspectScanCount <= COMPAT_MAX_INSPECT_SCANS && !hasFailure(scanReal, 'inspect.scan-count'),
    `scans=${String(scanReal.inspectScanCount)}`,
  ));

  // 14–17. .hoot header boundaries (synthetic stubs only; no real .hoot is read here).
  const offset = api.hootCompliancyOffset;
  const old = verifyHootBytes(api, hootStub(5, offset + 1, offset), 'neg-old.hoot');
  controls.push(control('hoot.compliancy-too-old', 'verdict=rejected with compliancy 5 and no failure class', old.verdict === 'rejected' && old.probe.kind === 'rejected' && old.probe.compliancy === 5 && old.failures.length === 0, `verdict=${old.verdict}, probe=${JSON.stringify(old.probe)}`));
  const cut = verifyHootBytes(api, hootStub(9, offset, offset), 'neg-cut.hoot');
  controls.push(control('hoot.truncated', 'verdict=rejected with hoot.truncated', cut.verdict === 'rejected' && hasFailure(cut, 'hoot.truncated'), `verdict=${cut.verdict}, classes=${classesOf(cut)}`));
  const floor = verifyHootBytes(api, hootStub(api.hootMinCompliancy, offset + 1, offset), 'neg-floor.hoot');
  controls.push(control('hoot.convertible-floor', `verdict=convertible at compliancy ${api.hootMinCompliancy}, desktopEndToEnd=unverified`, floor.verdict === 'convertible' && floor.probe.kind === 'convertible' && floor.desktopEndToEnd === 'unverified', `verdict=${floor.verdict}, compliancy=${floor.probe.kind === 'convertible' ? floor.probe.compliancy : 'n/a'}, e2e=${floor.desktopEndToEnd}`));
  const misnamed = verifyHootBytes(api, hootStub(9, offset + 1, offset), 'neg-name.hoot.bak');
  controls.push(control('hoot.name-mismatch', 'hoot.name recorded for a file that does not end in .hoot', hasFailure(misnamed, 'hoot.name'), `classes=${classesOf(misnamed)}`));

  return controls;
}

export function negativeControlsAllCaught(controls: readonly CompatNegativeControl[]): boolean {
  return controls.length > 0 && controls.every((item) => item.caught);
}
