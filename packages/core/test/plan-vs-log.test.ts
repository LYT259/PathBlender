import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEOMETRY,
  DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S,
  DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS,
  DEFAULT_PLAN_VS_LOG_STEP_S,
  applyProfileToTrajectory,
  comparePlanVsLog,
  extractWpilogTrajectory,
  inspectWpilog,
  parseAutoStructure,
  parsePathPlannerAuto,
  parsePathPlannerPath,
  parseRobotProfile,
  sampleTrajectory,
  wrapAngle,
} from '../src';
import type {
  ParsedAuto,
  TimingSource,
  Trajectory,
  TrajectoryGap,
  TrajectorySample,
  TrajectorySource,
} from '../src';
import {
  WPILOG_RELIABILITY_EXPECTATION,
  buildWpilogReliabilityFixture,
} from './wpilog-reliability-fixture';
import { comparePlanVsLog as compareFromSubmodule } from '../src/compare/plan-vs-log';
import { comparePlanVsLog as compareFromCompareIndex } from '../src/compare';

const REFERENCE_DIR = resolve(__dirname, '../../../samples/pathplanner/reference');
const readRef = (name: string) => readFileSync(resolve(REFERENCE_DIR, name), 'utf-8');
const pickupText = readRef('Pickup.path');
const scoreText = readRef('Score.path');
const settingsText = readRef('settings.json');
const resolveReferencePaths = (name: string): string | undefined =>
  name === 'Pickup' ? pickupText : name === 'Score' ? scoreText : undefined;

const DEG = Math.PI / 180;

function expectAllNumbersFinite(value: unknown, path = 'root'): void {
  if (typeof value === 'number') {
    expect(Number.isFinite(value), `${path} must be finite, got ${String(value)}`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => expectAllNumbersFinite(item, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      expectAllNumbersFinite(entry, `${path}.${key}`);
    }
  }
}

function makeSample(
  t: number,
  x: number,
  y: number,
  heading = 0,
  vx = 0,
  vy = 0,
  omega = 0,
): TrajectorySample {
  return { t, x, y, heading, vx, vy, omega };
}

function makeTraj(
  samples: TrajectorySample[],
  overrides: Partial<Trajectory> = {},
): Trajectory {
  const lastT = samples.length > 0 ? samples[samples.length - 1]!.t : 0;
  return {
    id: overrides.id ?? 'traj-1',
    name: overrides.name ?? 'synthetic',
    teamName: '1234',
    teamNumber: '1234',
    source: (overrides.source ?? 'pathplanner-path') as TrajectorySource,
    alliance: 'blue',
    samples,
    durationS: lastT,
    geometry: { ...DEFAULT_GEOMETRY },
    geometrySource: 'default',
    moduleLocations: [],
    events: [],
    warnings: [],
    ...overrides,
  };
}

function linearTrajectory(opts: {
  durationS?: number;
  dtS?: number;
  x0?: number;
  y0?: number;
  vx?: number;
  vy?: number;
  heading?: number;
  source?: TrajectorySource;
  timingSource?: TimingSource;
} = {}): Trajectory {
  const durationS = opts.durationS ?? 4;
  const dtS = opts.dtS ?? 0.1;
  const x0 = opts.x0 ?? 0;
  const y0 = opts.y0 ?? 0;
  const vx = opts.vx ?? 1;
  const vy = opts.vy ?? 0;
  const heading = opts.heading ?? 0;
  const count = Math.max(1, Math.round(durationS / dtS));
  const samples: TrajectorySample[] = [];
  for (let i = 0; i <= count; i++) {
    const t = i === count ? durationS : (durationS * i) / count;
    samples.push(makeSample(t, x0 + vx * t, y0 + vy * t, heading, vx, vy, 0));
  }
  return makeTraj(samples, {
    durationS,
    source: opts.source ?? 'pathplanner-path',
    ...(opts.timingSource !== undefined ? { timingSource: opts.timingSource } : {}),
  });
}

/**
 * Log whose local sample tLog carries the plan state at tPlan = tLog + offsetS
 * (plus optional rigid spatial / heading offsets). Aligns with plan when
 * compared with the same logTimeOffsetS = offsetS (tLog = tPlan - offsetS).
 */
function logShiftedFromPlan(
  plan: Trajectory,
  offsetS: number,
  opts: {
    tStartS?: number;
    tEndS?: number;
    dtS?: number;
    dxM?: number;
    dyM?: number;
    dHeadingRad?: number;
  } = {},
): Trajectory {
  const tStartS = opts.tStartS ?? 0;
  const tEndS = opts.tEndS ?? plan.durationS;
  const dtS = opts.dtS ?? 0.05;
  const dx = opts.dxM ?? 0;
  const dy = opts.dyM ?? 0;
  const dh = opts.dHeadingRad ?? 0;
  const count = Math.max(1, Math.round((tEndS - tStartS) / dtS));
  const samples: TrajectorySample[] = [];
  for (let i = 0; i <= count; i++) {
    const tLog = i === count ? tEndS : tStartS + ((tEndS - tStartS) * i) / count;
    const s = sampleTrajectory(plan.samples, tLog + offsetS, plan.gaps)!;
    samples.push(makeSample(tLog, s.x + dx, s.y + dy, wrapAngle(s.heading + dh), s.vx, s.vy, s.omega));
  }
  return makeTraj(samples, {
    source: 'wpilog',
    timingSource: 'logged',
    durationS: tEndS,
  });
}

/* Byte-exact WPILOG writer local to this suite (never imported from other .test.ts). */
const POSE2D_SCHEMA = 'Translation2d translation;Rotation2d rotation';
const TRANSLATION2D_SCHEMA = 'double x;double y';
const ROTATION2D_SCHEMA = 'double value';
const CONTROL_WORD_SCHEMA =
  'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;';

function widthFor(value: number, max: number): number {
  for (let len = 1; len < max; len++) {
    if (value < 2 ** (8 * len)) return len;
  }
  return max;
}
function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}
function strBytes(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)];
  return [...u32(bytes.length), ...bytes];
}
function f64(...values: number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
  }
  return out;
}
function controlWordPayload(autonomous: boolean, enabled: boolean): number[] {
  let whole = BigInt(autonomous ? 1 : 2) << 56n;
  if (enabled) whole |= 1n << 58n;
  const bytes: number[] = [];
  for (let i = 0; i < 8; i++) bytes.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return bytes;
}

class MiniWpilog {
  private chunks: number[] = [
    ...[...'WPILOG'].map((c) => c.charCodeAt(0)),
    0,
    1,
    0,
    0,
    0,
    0,
  ];
  private nextId = 1;

  start(name: string, type: string, metadata = ''): number {
    const id = this.nextId++;
    this.record(0, 0, [0, ...u32(id), ...strBytes(name), ...strBytes(type), ...strBytes(metadata)]);
    return id;
  }

  record(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    const idLen = widthFor(entryId, 4);
    const sizeLen = widthFor(payload.length, 4);
    const tsLen = widthFor(timestampUs, 8);
    this.chunks.push((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4));
    for (const [value, len] of [
      [entryId, idLen],
      [payload.length, sizeLen],
      [timestampUs, tsLen],
    ] as Array<[number, number]>) {
      for (let i = 0; i < len; i++) this.chunks.push(Math.floor(value / 2 ** (8 * i)) % 256);
    }
    for (let i = 0; i < payload.length; i++) this.chunks.push(payload[i]!);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

function buildPoseLog(opts: {
  poseName?: string;
  samples: Array<{ tS: number; x: number; y: number; heading: number }>;
  autoStartS?: number;
  autoEndS?: number;
}): Uint8Array {
  const writer = new MiniWpilog();
  const sPose = writer.start('NT:/.schema/struct:Pose2d', 'structschema');
  writer.record(sPose, 0, [...new TextEncoder().encode(POSE2D_SCHEMA)]);
  const sTrans = writer.start('NT:/.schema/struct:Translation2d', 'structschema');
  writer.record(sTrans, 0, [...new TextEncoder().encode(TRANSLATION2D_SCHEMA)]);
  const sRot = writer.start('NT:/.schema/struct:Rotation2d', 'structschema');
  writer.record(sRot, 0, [...new TextEncoder().encode(ROTATION2D_SCHEMA)]);
  const sCw = writer.start('NT:/.schema/struct:ControlWord', 'structschema');
  writer.record(sCw, 0, [...new TextEncoder().encode(CONTROL_WORD_SCHEMA)]);

  const poseEntry = writer.start(opts.poseName ?? 'NT:/Drivetrain/Pose', 'struct:Pose2d');
  for (const p of opts.samples) {
    writer.record(poseEntry, Math.round(p.tS * 1e6), f64(p.x, p.y, p.heading));
  }
  if (opts.autoStartS !== undefined && opts.autoEndS !== undefined) {
    const cw = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
    writer.record(cw, 0, controlWordPayload(false, false));
    writer.record(cw, Math.round(opts.autoStartS * 1e6), controlWordPayload(true, true));
    writer.record(cw, Math.round(opts.autoEndS * 1e6), controlWordPayload(false, false));
  }
  return writer.bytes();
}

function extractCandidateLog(
  bytes: Uint8Array,
  fileName: string,
  interval: { mode: 'auto'; index: number } | { mode: 'manual'; startS: number; endS: number },
  entryName?: string,
): Trajectory {
  const inspection = inspectWpilog(bytes, fileName);
  const pose = entryName !== undefined
    ? inspection.candidates.find((c) => c.entryName === entryName)!
    : inspection.candidates[0]!;
  return extractWpilogTrajectory(bytes, inspection, {
    pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
    interval,
    lengthUnit: 'm',
    headingUnit: 'rad',
    name: fileName,
  });
}

describe('plan-vs-log public exports & basic zero-error comparison', () => {
  it('exports comparePlanVsLog from root barrel, compare barrel and submodule with defaults', () => {
    expect(comparePlanVsLog).toBe(compareFromSubmodule);
    expect(compareFromCompareIndex).toBe(comparePlanVsLog);
    expect(DEFAULT_PLAN_VS_LOG_STEP_S).toBeGreaterThan(0);
    expect(DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS).toBeGreaterThan(10);
    expect(DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S).toBeGreaterThan(0);
    const plan = linearTrajectory();
    const log = linearTrajectory({ dtS: 0.05 });
    log.source = 'wpilog';
    log.timingSource = 'logged';
    const result = comparePlanVsLog(plan, log);
    expectAllNumbersFinite(result);
    expect(result.compared).toBe(true);
    expect(result.logTimeOffsetS).toBe(0);
    expect(result.timeAlignment.autoApplied).toBe(false);
  });

  it('reports ~zero errors for identical trajectories and never mutates inputs', () => {
    const plan = linearTrajectory({ vx: 1.2, vy: 0.5, heading: 0.4 });
    const log = makeTraj(
      plan.samples.map((s) => ({ ...s })),
      { source: 'wpilog', timingSource: 'logged' },
    );
    const planSnapshot = JSON.parse(JSON.stringify(plan)) as Trajectory;
    const logSnapshot = JSON.parse(JSON.stringify(log)) as Trajectory;
    const result = comparePlanVsLog(plan, log, { stepS: 0.02 });
    expectAllNumbersFinite(result);
    expect(plan).toEqual(planSnapshot);
    expect(log).toEqual(logSnapshot);
    expect(result.positionError.meanM!).toBeCloseTo(0, 12);
    expect(result.positionError.rmsM!).toBeCloseTo(0, 12);
    expect(result.positionError.p95M!).toBeCloseTo(0, 12);
    expect(result.positionError.maxM!).toBeCloseTo(0, 12);
    expect(result.positionError.maxPoint).not.toBeNull();
    expect(result.positionError.maxPoint!.planPose.x).toBeCloseTo(result.positionError.maxPoint!.logPose.x, 12);
    expect(result.headingError).not.toBeNull();
    expect(result.headingError!.maxAbsRad!).toBeCloseTo(0, 12);
    expect(result.velocityError.maxDiffMps!).toBeCloseTo(0, 12);
    expect(result.startEnd.start!.distanceM).toBeCloseTo(0, 12);
    expect(result.startEnd.end!.distanceM).toBeCloseTo(0, 12);
    expect(result.durationDeltaS).toBeCloseTo(0, 12);
    expect(result.coverage.coverageRatio).toBeCloseTo(1, 9);
    expect(result.coverage.overlapCoverageRatio).toBeCloseTo(1, 9);
    expect(result.gaps.gapCount).toBe(0);
    expect(result.series.length).toBeGreaterThan(10);
  });

  it('interpolates unequal sampling rates without inventing position error on linear segments', () => {
    const plan = linearTrajectory({ dtS: 0.2, vx: 1.5, vy: 0.3 });
    const log = linearTrajectory({ dtS: 0.025, vx: 1.5, vy: 0.3 });
    const result = comparePlanVsLog(plan, log, { stepS: 0.03 });
    expect(result.positionError.maxM!).toBeLessThan(1e-9);
    expect(result.positionError.rmsM!).toBeLessThan(1e-9);
    expect(result.velocityError.maxDiffMps!).toBeLessThan(1e-9);
  });

  it('compares at matching times on loops instead of nearest spatial point', () => {
    // Plan goes out along +x for 2 s, then returns over the exact same line.
    const samples: TrajectorySample[] = [];
    for (let i = 0; i <= 80; i++) {
      const t = i * 0.05;
      const x = t <= 2 ? t : 4 - t;
      const vx = t <= 2 ? 1 : -1;
      samples.push(makeSample(t, x, 1, 0, vx, 0, 0));
    }
    const plan = makeTraj(samples, { durationS: 4 });
    // Log visits the same spatial points but shifted in time by 0.5 s:
    // log at tLog carries plan pose at tPlan = tLog + 0.5.
    const log = logShiftedFromPlan(plan, 0.5, { tStartS: 0, tEndS: 3.5, dtS: 0.05 });
    const zeroOffset = comparePlanVsLog(plan, log, { logTimeOffsetS: 0, stepS: 0.05 });
    // Nearest-point matching would find 0 m everywhere because the path overlaps itself;
    // true time-matched comparison must show non-zero error on the outbound/return overlap.
    expect(zeroOffset.positionError.maxM!).toBeGreaterThan(0.4);
    const aligned = comparePlanVsLog(plan, log, { logTimeOffsetS: 0.5, stepS: 0.05 });
    expect(aligned.positionError.maxM!).toBeLessThan(1e-6);
  });
});

describe('spatial translation, heading rotation and shortest-arc wrap', () => {
  it('reports constant 0.4 m lateral offset in position stats, endpoints and max pose', () => {
    const plan = linearTrajectory({ vx: 2, vy: 0, durationS: 5 });
    const log = logShiftedFromPlan(plan, 0, { dyM: 0.4, dtS: 0.05 });
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expect(result.positionError.meanM!).toBeCloseTo(0.4, 9);
    expect(result.positionError.rmsM!).toBeCloseTo(0.4, 9);
    expect(result.positionError.p95M!).toBeCloseTo(0.4, 9);
    expect(result.positionError.maxM!).toBeCloseTo(0.4, 9);
    expect(result.positionError.maxPoint!.logPose.y - result.positionError.maxPoint!.planPose.y).toBeCloseTo(0.4, 9);
    expect(result.startEnd.start!.distanceM).toBeCloseTo(0.4, 9);
    expect(result.startEnd.start!.dyM).toBeCloseTo(0.4, 9);
    expect(result.startEnd.start!.dxM).toBeCloseTo(0, 9);
    expect(result.startEnd.end!.distanceM).toBeCloseTo(0.4, 9);
    expect(result.velocityError.meanDiffMps!).toBeCloseTo(0, 9);
  });

  it('computes shortest-arc signed heading error across the +179° / -179° wrap', () => {
    const plan = linearTrajectory({ heading: 179 * DEG });
    const log = makeTraj(
      plan.samples.map((s) => ({ ...s, heading: -179 * DEG, vx: s.vx })),
      { source: 'wpilog' },
    );
    const result = comparePlanVsLog(plan, log);
    // log - plan = -358° -> shortest arc is +2°.
    expect(result.headingError).not.toBeNull();
    expect(result.headingError!.meanAbsRad!).toBeCloseTo(2 * DEG, 9);
    expect(result.headingError!.maxAbsRad!).toBeCloseTo(2 * DEG, 9);
    expect(result.headingError!.meanSignedRad!).toBeCloseTo(2 * DEG, 9);
    expect(result.headingError!.maxPoint!.errorRad).toBeCloseTo(2 * DEG, 9);
    expect(result.startEnd.start!.headingDiffRad!).toBeCloseTo(2 * DEG, 9);
    expect(result.startEnd.end!.headingDiffRad!).toBeCloseTo(2 * DEG, 9);

    const reversed = comparePlanVsLog(
      makeTraj(plan.samples.map((s) => ({ ...s, heading: -179 * DEG }))),
      makeTraj(log.samples.map((s) => ({ ...s, heading: 179 * DEG }))),
    );
    expect(reversed.headingError!.meanSignedRad!).toBeCloseTo(-2 * DEG, 9);
    expect(reversed.headingError!.maxAbsRad!).toBeCloseTo(2 * DEG, 9);
  });

  it('handles constant angular offset without wrap discontinuities', () => {
    const plan = linearTrajectory({ heading: -0.2 });
    const log = logShiftedFromPlan(plan, 0, { dHeadingRad: 0.25 });
    const result = comparePlanVsLog(plan, log);
    expect(result.headingError!.meanAbsRad!).toBeCloseTo(0.25, 9);
    expect(result.headingError!.rmsRad!).toBeCloseTo(0.25, 9);
    expect(result.headingError!.meanSignedRad!).toBeCloseTo(0.25, 9);
  });
});

describe('manual logTimeOffsetS and optional automatic time alignment', () => {
  it('applies manual logTimeOffsetS as tPlan = tLog + offset (tLog = tPlan - offset)', () => {
    const plan = linearTrajectory({ durationS: 4, vx: 2, vy: 0.5, x0: 1, heading: 0.3 });
    const offsetS = 0.4;
    const log = logShiftedFromPlan(plan, offsetS, { tStartS: 0, tEndS: 4, dtS: 0.04 });

    const unshifted = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expect(unshifted.positionError.meanM!).toBeGreaterThan(0.5);
    expect(unshifted.logTimeOffsetS).toBe(0);

    const shifted = comparePlanVsLog(plan, log, { logTimeOffsetS: offsetS, stepS: 0.05 });
    expectAllNumbersFinite(shifted);
    expect(shifted.logTimeOffsetS).toBeCloseTo(offsetS, 12);
    expect(shifted.timeAlignment.appliedOffsetS).toBeCloseTo(offsetS, 12);
    expect(shifted.timeAlignment.requestedOffsetS).toBeCloseTo(offsetS, 12);
    expect(shifted.positionError.maxM!).toBeLessThan(1e-9);
    expect(shifted.positionError.meanM!).toBeLessThan(1e-9);
    // Overlap on plan clock is [0.4, 4.0] -> 3.6 s of planned 4.0 s.
    expect(shifted.coverage.overlapDurationS).toBeCloseTo(3.6, 9);
    expect(shifted.coverage.coverageRatio).toBeCloseTo(0.9, 9);
  });

  it('does not force-align by first motion frame unless autoAlignTime is enabled', () => {
    const plan = linearTrajectory({ durationS: 4, vx: 1 });
    // Log starts moving 0.8 s later on the same local timeline: stationary for first 0.8 s.
    const samples: TrajectorySample[] = [];
    for (let i = 0; i <= 200; i++) {
      const t = i * 0.02;
      const x = t < 0.8 ? 0 : t - 0.8;
      samples.push(makeSample(t, x, 0, 0, t < 0.8 ? 0 : 1, 0, 0));
    }
    const log = makeTraj(samples, { durationS: 4, source: 'wpilog' });
    const manualZero = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expect(manualZero.logTimeOffsetS).toBe(0);
    expect(manualZero.timeAlignment.autoApplied).toBe(false);
    // During [0.8, 4] the two curves still differ by 0.8 m because the real delay is preserved.
    expect(manualZero.positionError.meanM!).toBeGreaterThan(0.5);
  });

  it('auto-aligns a positive time shift on a synthetic linear trajectory', () => {
    const plan = linearTrajectory({ durationS: 6, vx: 1.5, vy: 0.4, heading: 0.2 });
    const trueOffset = 0.45;
    const log = logShiftedFromPlan(plan, trueOffset, { dtS: 0.03 });
    const result = comparePlanVsLog(plan, log, { autoAlignTime: true, maxAutoOffsetS: 1.5, stepS: 0.02 });
    expectAllNumbersFinite(result);
    expect(result.timeAlignment.autoAlignEnabled).toBe(true);
    expect(result.timeAlignment.autoApplied).toBe(true);
    expect(result.timeAlignment.autoEstimatedOffsetS).not.toBeNull();
    expect(result.logTimeOffsetS).toBeCloseTo(trueOffset, 2);
    expect(result.timeAlignment.appliedOffsetS).toBe(result.logTimeOffsetS);
    expect(result.positionError.meanM!).toBeLessThan(1e-4);
    expect(result.positionError.maxM!).toBeLessThan(1e-3);
    expect(result.caveatCodes).toContain('auto-align-applied');
  });

  it('auto-aligns a negative time shift and respects maxAutoOffsetS search bound', () => {
    const plan = linearTrajectory({ durationS: 6, vx: 1.2, vy: 0.7, heading: -0.4 });
    const trueOffset = -0.55;
    const log = logShiftedFromPlan(plan, trueOffset, { dtS: 0.04 });
    const result = comparePlanVsLog(plan, log, { autoAlignTime: true, maxAutoOffsetS: 1.0, stepS: 0.02 });
    expect(result.timeAlignment.autoApplied).toBe(true);
    expect(result.logTimeOffsetS).toBeCloseTo(trueOffset, 2);
    expect(result.positionError.meanM!).toBeLessThan(1e-4);

    const bounded = comparePlanVsLog(plan, log, {
      autoAlignTime: true,
      maxAutoOffsetS: 0.2,
      stepS: 0.02,
    });
    expectAllNumbersFinite(bounded);
    expect(Math.abs(bounded.logTimeOffsetS)).toBeLessThanOrEqual(0.2 + 1e-9);
  });

  it('auto-aligns real PathPlanner Pickup.path timing shift within tight tolerance', () => {
    const plan = applyProfileToTrajectory(
      parsePathPlannerPath(pickupText, 'Pickup.path'),
      parseRobotProfile(settingsText, 'settings.json')!,
    );
    const trueOffset = 0.3;
    const log = logShiftedFromPlan(plan, trueOffset, { dtS: 0.02 });
    const manual = comparePlanVsLog(plan, log, { logTimeOffsetS: trueOffset, stepS: 0.02 });
    expect(manual.positionError.meanM!).toBeLessThan(1e-4);

    const auto = comparePlanVsLog(plan, log, { autoAlignTime: true, maxAutoOffsetS: 1, stepS: 0.02 });
    expectAllNumbersFinite(auto);
    expect(auto.logTimeOffsetS).toBeCloseTo(trueOffset, 2);
    expect(auto.positionError.meanM!).toBeLessThan(1e-3);
  });

  it('falls back to manual offset with caveat when auto alignment cannot find overlap', () => {
    const plan = linearTrajectory({ durationS: 2 });
    const log = linearTrajectory({ durationS: 2 });
    log.samples.forEach((s) => {
      s.t += 50;
    });
    log.durationS = 52;
    const result = comparePlanVsLog(plan, log, { autoAlignTime: true, maxAutoOffsetS: 1 });
    expectAllNumbersFinite(result);
    expect(result.timeAlignment.autoApplied).toBe(false);
    expect(result.logTimeOffsetS).toBe(0);
    expect(result.compared).toBe(false);
    expect(result.caveatCodes).toContain('auto-align-unavailable');
  });
});

describe('start/end point difference and time-weighted RMS / mean / p95 / peak', () => {
  it('compares own-clock start and end poses including dx, dy and heading diff', () => {
    const plan = linearTrajectory({ x0: 1, y0: 2, vx: 1, vy: 0.5, heading: 0.3, durationS: 4 });
    const log = logShiftedFromPlan(plan, 0, { dxM: -0.3, dyM: 0.4, dHeadingRad: 0.1 });
    const result = comparePlanVsLog(plan, log);
    const start = result.startEnd.start!;
    expect(start.planPose.x).toBeCloseTo(1, 9);
    expect(start.planPose.y).toBeCloseTo(2, 9);
    expect(start.logPose.x).toBeCloseTo(0.7, 9);
    expect(start.logPose.y).toBeCloseTo(2.4, 9);
    expect(start.dxM).toBeCloseTo(-0.3, 9);
    expect(start.dyM).toBeCloseTo(0.4, 9);
    expect(start.distanceM).toBeCloseTo(0.5, 9); // 3-4-5 triangle
    expect(start.headingDiffRad!).toBeCloseTo(0.1, 9);

    const end = result.startEnd.end!;
    expect(end.planTimeS).toBeCloseTo(4, 12);
    expect(end.logTimeS).toBeCloseTo(4, 12);
    expect(end.distanceM).toBeCloseTo(0.5, 9);
  });

  it('uses trapezoidal time weights across valid sub-windows and nearest-rank p95', () => {
    const plan = makeTraj([makeSample(0, 0, 0), makeSample(4, 0, 0)], { durationS: 4 });
    const log = makeTraj(
      [
        makeSample(0, 4, 0),
        makeSample(0.05, 4, 0),
        makeSample(1, 0, 0),
        makeSample(4, 0, 0),
      ],
      { durationS: 4, gaps: [{ startT: 0.05, endT: 1, kind: 'gap' }] },
    );
    const result = comparePlanVsLog(plan, log, { stepS: 0.1 });
    expectAllNumbersFinite(result);
    // Sub-windows: [0, 0.05] (L=0.05, N=1 -> weights 0.025+0.025, e=4) and [1, 4] (L=3, N=30 -> weights sum 3.0, e=0).
    // Total weight = 3.05; pointCount = 2 + 31 = 33.
    expect(result.coverage.pointCount).toBe(33);
    expect(result.coverage.comparedWindowCount).toBe(2);
    expect(result.positionError.meanM!).toBeCloseTo(0.2 / 3.05, 12);
    expect(result.positionError.rmsM!).toBeCloseTo(Math.sqrt(0.8 / 3.05), 12);
    // Nearest-rank p95 of 33 values: ceil(0.95*33)=32nd smallest; 31 zeros then 4 -> 4.
    expect(result.positionError.p95M!).toBeCloseTo(4, 12);
    expect(result.positionError.maxM!).toBeCloseTo(4, 12);
  });

  it('locates peak error time and poses for playback jump and keeps peak after series thinning', () => {
    const plan = linearTrajectory({ durationS: 10, vx: 1, dtS: 0.05 });
    const log = linearTrajectory({ durationS: 10, vx: 1, dtS: 0.05 });
    // Smooth Gaussian-like bump centered at t = 3.2 m of amplitude 0.8 m in y.
    log.samples = log.samples.map((s) => {
      const bump = 0.8 * Math.exp(-((s.t - 3.2) ** 2) / (2 * 0.15 ** 2));
      return { ...s, y: bump, vy: 0 };
    });
    log.durationS = 10;
    const result = comparePlanVsLog(plan, log, { stepS: 0.005, maxSeriesPoints: 50 });
    expectAllNumbersFinite(result);
    expect(result.positionError.maxM!).toBeGreaterThan(0.79);
    expect(result.positionError.maxPoint!.planTimeS).toBeCloseTo(3.2, 2);
    expect(result.positionError.maxPoint!.logTimeS).toBeCloseTo(3.2, 2);
    expect(result.positionError.maxPoint!.logPose.y).toBeGreaterThan(0.7);
    expect(result.series.length).toBeLessThanOrEqual(50);
    expect(result.series[0]!.planTimeS).toBeCloseTo(0, 9);
    expect(result.series[result.series.length - 1]!.planTimeS).toBeCloseTo(10, 9);
    const seriesMax = Math.max(...result.series.map((p) => p.positionErrorM));
    expect(seriesMax).toBeCloseTo(result.positionError.maxM!, 12);
    expect(result.caveatCodes).toContain('series-thinned');
    expect(result.coverage.pointCount).toBeGreaterThan(1000);
  });

  it('computes velocity vector difference and scalar speed delta', () => {
    const plan = linearTrajectory({ vx: 3, vy: 0, durationS: 2 });
    const log = linearTrajectory({ vx: 3, vy: 0, durationS: 2 });
    log.samples = log.samples.map((s) => ({ ...s, vx: 2.6, vy: 0.8 })); // |dv| = hypot(-0.4, 0.8)
    const result = comparePlanVsLog(plan, log);
    expect(result.velocityError.meanDiffMps!).toBeCloseTo(Math.hypot(-0.4, 0.8), 9);
    expect(result.velocityError.maxDiffMps!).toBeCloseTo(Math.hypot(-0.4, 0.8), 9);
    expect(result.velocityError.maxPoint!.speedDeltaMps).toBeCloseTo(Math.hypot(2.6, 0.8) - 3, 9);
    expect(result.velocityError.maxPoint!.planSpeedMps).toBeCloseTo(3, 9);
    expect(result.velocityError.maxPoint!.logSpeedMps).toBeCloseTo(Math.hypot(2.6, 0.8), 9);
  });
});

describe('06 contract: AutoTiming, timingSource, unknown named commands and profiles', () => {
  function importExampleAuto() {
    return parsePathPlannerAuto(readRef('Example Auto.auto'), 'Example Auto.auto', resolveReferencePaths);
  }

  it('exposes planned duration/path/wait split, named commands and full-config false-resolution caveats', () => {
    const plan = importExampleAuto();
    const fullProfile = parseRobotProfile(settingsText, 'settings.json')!;
    const full = applyProfileToTrajectory(plan, fullProfile);
    expect(full.timingSource).toBe('full-config');
    const timing = full.editable?.kind === 'pathplanner-auto' ? full.editable.auto.timing : undefined;
    expect(timing).toBeDefined();

    // Log mimics the preview duration plus extra real runtime (e.g. named commands + tracking).
    const log = makeTraj(
      full.samples.map((s) => ({ ...s, t: s.t + 0.3, x: s.x + 0.05 })),
      { source: 'wpilog', timingSource: 'logged' },
    );
    log.durationS = full.durationS + 0.6;
    const result = comparePlanVsLog(full, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    expect(result.plannedDurationS).toBeCloseTo(full.durationS, 12);
    expect(result.plannedPathS).toBeCloseTo(timing!.plannedPathS, 12);
    expect(result.plannedPathS!).toBeGreaterThan(0);
    expect(result.declaredWaitS).toBeCloseTo(2, 9);
    expect(result.actualDurationS).toBeCloseTo(log.durationS, 12);
    expect(result.durationDeltaS).toBeCloseTo(log.durationS - full.durationS, 12);
    expect(result.isFullyResolved).toBe(false);
    expect(result.timingSource).toBe('full-config');
    expect(result.unknownNamedCommands).toEqual(['print hello']);
    expect(Array.isArray(result.approximatedGroups)).toBe(true);

    expect(result.caveatCodes).toContain('unknown-named-commands');
    expect(result.caveatCodes).toContain('auto-timing-not-fully-resolved');
    expect(result.caveatCodes).not.toContain('timing-source-not-full-config');
    expect(result.caveats.join('\n')).toContain('print hello');
    // Even with full-config + unresolved, preview duration must never be called real-robot expectation.
    expect(result.caveatCodes).toContain('preview-not-robot-expected');
    expect(result.caveats.join('\n').toLowerCase()).toContain('preview');
  });

  it('flags non full-config timingSource (default and partial config) explicitly', () => {
    const defaultPlan = importExampleAuto();
    expect(defaultPlan.timingSource).toBe('default-config');
    const defaultResult = comparePlanVsLog(defaultPlan, logShiftedFromPlan(defaultPlan, 0));
    expect(defaultResult.timingSource).toBe('default-config');
    expect(defaultResult.caveatCodes).toContain('timing-source-not-full-config');
    expect(defaultResult.caveatCodes).toContain('preview-not-robot-expected');
    expect(defaultResult.declaredWaitS).toBe(2);

    const rawSettings = JSON.parse(settingsText) as Record<string, unknown>;
    delete rawSettings.driveCurrentLimit;
    const partialProfile = parseRobotProfile(JSON.stringify(rawSettings), 'partial-settings.json')!;
    const partialPlan = applyProfileToTrajectory(defaultPlan, partialProfile);
    expect(partialPlan.timingSource).toBe('partial-config');
    const partialResult = comparePlanVsLog(partialPlan, logShiftedFromPlan(partialPlan, 0));
    expect(partialResult.timingSource).toBe('partial-config');
    expect(partialResult.caveatCodes).toContain('timing-source-not-full-config');
    expect(partialResult.declaredWaitS).toBe(2);
  });

  it('handles timing === undefined on pathplanner-auto editable, plain paths and unknown timingSource', () => {
    const imported = importExampleAuto();
    const structureOnly: ParsedAuto = parseAutoStructure(
      readRef('Example Auto.auto'),
      'Example Auto.auto',
      resolveReferencePaths,
    );
    expect(structureOnly.timing).toBeUndefined();
    const noTimingAuto: Trajectory = {
      ...imported,
      editable: { kind: 'pathplanner-auto', auto: structureOnly },
    };
    const autoResult = comparePlanVsLog(noTimingAuto, logShiftedFromPlan(imported, 0));
    expectAllNumbersFinite(autoResult);
    expect(autoResult.plannedDurationS).toBeCloseTo(noTimingAuto.durationS, 12);
    expect(autoResult.plannedPathS).toBeNull();
    expect(autoResult.declaredWaitS).toBeNull();
    expect(autoResult.isFullyResolved).toBeNull();
    expect(autoResult.unknownNamedCommands).toEqual([]);
    expect(autoResult.approximatedGroups).toEqual([]);
    expect(autoResult.caveatCodes).toContain('timing-summary-unavailable');
    expect(autoResult.caveatCodes).toContain('timing-source-not-full-config');

    const singlePath = parsePathPlannerPath(pickupText, 'Pickup.path');
    expect(singlePath.editable?.kind).toBe('pathplanner');
    const pathResult = comparePlanVsLog(singlePath, logShiftedFromPlan(singlePath, 0));
    expectAllNumbersFinite(pathResult);
    expect(pathResult.plannedPathS).toBeNull();
    expect(pathResult.declaredWaitS).toBeNull();
    expect(pathResult.caveatCodes).toContain('timing-summary-unavailable');
    expect(pathResult.caveatCodes).toContain('timing-source-not-full-config');
  });

  it('surfaces approximatedGroups, unsupported types and missing references in output and caveats', () => {
    const root = {
      type: 'parallel',
      data: {
        commands: [
          { type: 'path', data: { pathName: 'Pickup' } },
          { type: 'path', data: { pathName: 'Score' } },
        ],
      },
    };
    const autoJson = JSON.stringify({
      version: '2025.0',
      command: root,
      resetOdom: true,
      folder: null,
      choreoAuto: false,
    });
    const plan = parsePathPlannerAuto(autoJson, 'Parallel.auto', resolveReferencePaths);
    const timing = plan.editable?.kind === 'pathplanner-auto' ? plan.editable.auto.timing : undefined;
    expect(timing).toBeDefined();
    expect(timing!.approximatedGroups.length).toBeGreaterThan(0);
    expect(timing!.isFullyResolved).toBe(false);
    const result = comparePlanVsLog(plan, logShiftedFromPlan(plan, 0));
    expect(result.approximatedGroups.length).toBe(timing!.approximatedGroups.length);
    expect(result.approximatedGroups[0]!.type).toBe(timing!.approximatedGroups[0]!.type);
    expect(result.caveatCodes).toContain('approximated-groups');
    expect(result.caveatCodes).toContain('auto-timing-not-fully-resolved');
  });
});

describe('08 contract: buildWpilogReliabilityFixture, gaps/jump exclusion, heading missing, likelyTarget', () => {
  it('consumes trajectory extracted from buildWpilogReliabilityFixture() without WPILOG coupling', () => {
    const bytes = buildWpilogReliabilityFixture();
    const log = extractCandidateLog(
      bytes,
      WPILOG_RELIABILITY_EXPECTATION.fileName,
      { mode: 'auto', index: 0 },
    );
    expect(log.durationS).toBe(WPILOG_RELIABILITY_EXPECTATION.durationS);
    expect(log.samples).toHaveLength(WPILOG_RELIABILITY_EXPECTATION.sampleCount);

    const plan = linearTrajectory({ x0: 1, y0: 2, vx: 0.4, vy: 0, heading: 0.2, durationS: 2.5, dtS: 0.05 });
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    expect(result.compared).toBe(true);
    expect(result.actualDurationS).toBeCloseTo(2.5, 12);
    expect(result.positionError.maxM!).toBeLessThan(1e-6);
    expect(result.headingError!.maxAbsRad!).toBeLessThan(1e-9);
    expect(result.logWarnings).toEqual(log.warnings);
    expect(result.logWarnings).not.toBe(log.warnings); // copy, not live alias

    // Also consume generator with non-default poseCount.
    const bytes7 = buildWpilogReliabilityFixture({ poseCount: 7 });
    const log7 = extractCandidateLog(bytes7, 'p7.wpilog', { mode: 'auto', index: 0 });
    const r7 = comparePlanVsLog(plan, log7, { stepS: 0.1 });
    expect(r7.compared).toBe(true);
    expect(r7.positionError.maxM!).toBeLessThan(1e-6);
  });

  it('excludes real extractor data gaps from error and reports gap counts and coverage', () => {
    // Auto window [1, 5] s; dense samples every 0.02 s outside [2.0, 3.5] dropout.
    const poseSamples: Array<{ tS: number; x: number; y: number; heading: number }> = [];
    for (let tS = 1.0; tS <= 2.0 + 1e-9; tS += 0.02) {
      poseSamples.push({ tS: Number(tS.toFixed(4)), x: tS, y: 2, heading: 0.3 });
    }
    for (let tS = 3.5; tS <= 5.0 + 1e-9; tS += 0.02) {
      poseSamples.push({ tS: Number(tS.toFixed(4)), x: tS, y: 2, heading: 0.3 });
    }
    const bytes = buildPoseLog({
      samples: poseSamples,
      autoStartS: 1,
      autoEndS: 5,
    });
    const log = extractCandidateLog(bytes, 'gap.wpilog', { mode: 'auto', index: 0 });
    expect(log.gaps).toHaveLength(1);
    expect(log.gaps![0]!.kind).toBe('gap');
    const gap = log.gaps![0]!;
    expect(gap.startT).toBeCloseTo(1, 5);
    expect(gap.endT).toBeCloseTo(2.5, 5);

    // Plan matches the underlying motion x = t + 1 everywhere outside the dropout.
    const plan = linearTrajectory({ x0: 1, y0: 2, vx: 1, vy: 0, heading: 0.3, durationS: 4, dtS: 0.02 });
    const result = comparePlanVsLog(plan, log, { stepS: 0.01 });
    expectAllNumbersFinite(result);
    expect(result.gaps.gapCount).toBe(1);
    expect(result.gaps.gapKindCount).toBe(1);
    expect(result.gaps.jumpCount).toBe(0);
    expect(result.gaps.totalGapDurationS).toBeCloseTo(1.5, 6);
    expect(result.gaps.overlapGapCount).toBe(1);
    expect(result.coverage.overlapDurationS).toBeCloseTo(4, 6);
    expect(result.coverage.excludedGapDurationS).toBeCloseTo(1.5, 6);
    expect(result.gaps.excludedDurationS).toBeCloseTo(1.5, 6);
    expect(result.coverage.validDurationS).toBeCloseTo(2.5, 6);
    expect(result.coverage.overlapCoverageRatio).toBeCloseTo(2.5 / 4, 6);
    expect(result.coverage.coverageRatio).toBeCloseTo(2.5 / 4, 6);
    expect(result.caveatCodes).toContain('gaps-excluded');

    // Outside the excluded window the log matches plan; held poses inside the gap
    // (which diverge by up to 1.5 m) never enter the error statistics or series.
    expect(result.positionError.maxM!).toBeLessThan(1e-6);
    expect(result.positionError.meanM!).toBeLessThan(1e-6);
    for (const point of result.series) {
      expect(point.logTimeS > gap.startT + 1e-6 && point.logTimeS < gap.endT - 1e-6).toBe(false);
    }
  });

  it('excludes jump/reset intervals from interpolated error and reports jump counts separately', () => {
    const poseSamples: Array<{ tS: number; x: number; y: number; heading: number }> = [];
    for (let tS = 1.0; tS <= 2.0 + 1e-9; tS += 0.02) {
      poseSamples.push({ tS: Number(tS.toFixed(4)), x: tS, y: 1, heading: 0 });
    }
    // Teleport to x=8 at t=2.02 (>0.75 m, speed >12 m/s -> jump), then continue moving.
    for (let i = 0; i <= 50; i++) {
      const tS = 2.02 + i * 0.02;
      poseSamples.push({ tS: Number(tS.toFixed(4)), x: 8 + i * 0.02, y: 1, heading: 0 });
    }
    const bytes = buildPoseLog({
      samples: poseSamples,
      autoStartS: 1,
      autoEndS: 3.04,
    });
    const log = extractCandidateLog(bytes, 'jump.wpilog', { mode: 'auto', index: 0 });
    expect(log.gaps).toHaveLength(1);
    expect(log.gaps![0]!.kind).toBe('jump');
    const jump = log.gaps![0]!;
    expect(jump.endT - jump.startT).toBeCloseTo(0.02, 5);

    const result = comparePlanVsLog(log, log, { stepS: 0.01 });
    expectAllNumbersFinite(result);
    expect(result.gaps.jumpCount).toBe(1);
    expect(result.gaps.gapKindCount).toBe(0);
    expect(result.gaps.gapCount).toBe(1);
    expect(result.coverage.excludedGapDurationS).toBeCloseTo(0.02, 4);
    for (const p of result.series) {
      expect(p.logTimeS > jump.startT + 1e-6 && p.logTimeS < jump.endT - 1e-6).toBe(false);
    }
    expect(result.positionError.maxM!).toBeCloseTo(0, 9);

    // Gap events must not be treated as covered just because sampleTrajectory holds pose:
    // compare a plan that moves steadily across the jump -> non-gap post-jump mismatch remains real,
    // while points strictly inside jump are still excluded.
    const steadyPlan = linearTrajectory({ x0: 1, y0: 1, vx: 1, durationS: log.durationS, dtS: 0.02 });
    const steadyResult = comparePlanVsLog(steadyPlan, log, { stepS: 0.01 });
    for (const p of steadyResult.series) {
      expect(p.logTimeS > jump.startT + 1e-6 && p.logTimeS < jump.endT - 1e-6).toBe(false);
    }
  });

  it('sets headingError and per-point heading errors to null on heading missing while keeping position error', () => {
    const writer = new MiniWpilog();
    const pose = writer.start('NT:/Drivetrain/Pose', 'double[]');
    for (let i = 0; i <= 25; i++) {
      const tS = 1 + i * 0.1;
      writer.record(pose, Math.round(tS * 1e6), f64(1 + 0.4 * i * 0.1, 2));
    }
    const log = extractCandidateLog(
      writer.bytes(),
      'headingless.wpilog',
      { mode: 'manual', startS: 1, endS: 3.5 },
    );
    expect(log.warnings.some((w) => w.includes('heading missing'))).toBe(true);

    const plan = linearTrajectory({ x0: 1, y0: 2, vx: 0.4, heading: 0.9, durationS: 2.5, dtS: 0.05 });
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    expect(result.headingMissing).toBe(true);
    expect(result.headingError).toBeNull();
    expect(result.positionError.maxM!).toBeLessThan(1e-6);
    expect(result.startEnd.start!.headingDiffRad).toBeNull();
    expect(result.startEnd.end!.headingDiffRad).toBeNull();
    expect(result.series.length).toBeGreaterThan(5);
    for (const p of result.series) expect(p.headingErrorRad).toBeNull();
    expect(result.caveatCodes).toContain('heading-missing');
  });

  it('treats heading missing warning as authoritative even when fallback sample headings are non-zero', () => {
    const log = linearTrajectory({ vx: 1, heading: 1.234, durationS: 4 });
    log.warnings = ['heading missing in some or all records — rendered as 0 until the first heading sample'];
    const plan = linearTrajectory({ vx: 1, heading: 0.1, durationS: 4 });
    const result = comparePlanVsLog(plan, log);
    expect(result.headingError).toBeNull();
    expect(result.headingMissing).toBe(true);
    for (const p of result.series) expect(p.headingErrorRad).toBeNull();
  });

  it('passes through likelyTarget warnings verbatim and flags likelyTarget', () => {
    const samples: Array<{ tS: number; x: number; y: number; heading: number }> = [];
    for (let i = 0; i <= 50; i++) {
      const tS = 1 + i * 0.05;
      samples.push({ tS, x: 1 + 0.5 * (tS - 1), y: 3, heading: 0.1 });
    }
    const bytes = buildPoseLog({
      poseName: 'NT:/Drive/TargetPose',
      samples,
      autoStartS: 1,
      autoEndS: 3.5,
    });
    const inspection = inspectWpilog(bytes, 'target.wpilog');
    const targetCandidate = inspection.candidates.find((c) => c.likelyTarget)!;
    expect(targetCandidate).toBeDefined();
    const log = extractCandidateLog(
      bytes,
      'target.wpilog',
      { mode: 'auto', index: 0 },
      'NT:/Drive/TargetPose',
    );
    expect(log.warnings.some((w) => w.includes('target/desired pose'))).toBe(true);

    const plan = linearTrajectory({ x0: 1, y0: 3, vx: 0.5, heading: 0.1, durationS: log.durationS, dtS: 0.05 });
    const result = comparePlanVsLog(plan, log);
    expectAllNumbersFinite(result);
    expect(result.likelyTarget).toBe(true);
    expect(result.likelyTargetWarnings.length).toBeGreaterThan(0);
    expect(result.likelyTargetWarnings[0]).toContain('entry name suggests a target/desired pose');
    for (const w of result.likelyTargetWarnings) expect(log.warnings).toContain(w);
    expect(result.logWarnings).toEqual(log.warnings);
    expect(result.caveatCodes).toContain('likely-target-pose');
  });
});

describe('degenerate inputs and adversarial values: zero NaN/Infinity', () => {
  const badSteps = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  it('handles empty plan samples, empty log samples and both empty', () => {
    const plan = linearTrajectory();
    const log = linearTrajectory();
    for (const [p, l] of [
      [makeTraj([], { durationS: 0 }), log],
      [plan, makeTraj([], { durationS: 0 })],
      [makeTraj([], { durationS: 0 }), makeTraj([], { durationS: 0 })],
    ] as Array<[Trajectory, Trajectory]>) {
      const result = comparePlanVsLog(p, l);
      expectAllNumbersFinite(result);
      expect(result.compared).toBe(false);
      expect(result.series).toEqual([]);
      expect(result.coverage.pointCount).toBe(0);
      expect(result.positionError.meanM).toBeNull();
      expect(result.positionError.rmsM).toBeNull();
      expect(result.positionError.p95M).toBeNull();
      expect(result.positionError.maxM).toBeNull();
      expect(result.positionError.maxPoint).toBeNull();
      expect(result.headingError).toBeNull();
      expect(result.velocityError.meanDiffMps).toBeNull();
      expect(result.velocityError.maxPoint).toBeNull();
      expect(result.coverage.coverageRatio).toBe(0);
      expect(result.coverage.overlapCoverageRatio).toBe(0);
      expect(result.caveatCodes).toContain('empty-samples');
      if (p.samples.length === 0 || l.samples.length === 0) {
        expect(result.startEnd.start).toBeNull();
        expect(result.startEnd.end).toBeNull();
      }
    }
  });

  it('handles single-sample trajectories and zero-duration timelines without NaN', () => {
    const singlePlan = makeTraj([makeSample(0, 1, 2, 0.5, 0, 0, 0)], { durationS: 0 });
    const normalLog = linearTrajectory({ x0: 1, y0: 2, durationS: 4 });
    const singleLog = makeTraj([makeSample(0, 1.1, 2.2, 0.6)], { durationS: 0, source: 'wpilog' });
    const zeroSpanPlan = makeTraj([makeSample(0, 1, 1), makeSample(1e-10, 1, 1)], { durationS: 0 });
    const dupTPlan = makeTraj([makeSample(0, 1, 1), makeSample(0, 1, 1), makeSample(0, 1, 1)], { durationS: 0 });

    for (const [p, l] of [
      [singlePlan, normalLog],
      [normalLog, singleLog],
      [singlePlan, singleLog],
      [zeroSpanPlan, normalLog],
      [normalLog, zeroSpanPlan],
      [dupTPlan, normalLog],
      [normalLog, dupTPlan],
    ] as Array<[Trajectory, Trajectory]>) {
      for (const stepS of [undefined, ...badSteps]) {
        const result = comparePlanVsLog(p, l, stepS === undefined ? undefined : { stepS });
        expectAllNumbersFinite(result);
        expect(result.compared).toBe(false);
        expect(result.series).toEqual([]);
        expect(result.positionError.meanM).toBeNull();
        expect(result.headingError).toBeNull();
        expect(result.coverage.coverageRatio).toBeGreaterThanOrEqual(0);
        expect(result.coverage.coverageRatio).toBeLessThanOrEqual(1);
        expect(result.coverage.overlapCoverageRatio).toBeGreaterThanOrEqual(0);
        expect(result.coverage.overlapCoverageRatio).toBeLessThanOrEqual(1);
      }
    }
    expect(comparePlanVsLog(singlePlan, normalLog).caveatCodes).toContain('single-sample');
    expect(comparePlanVsLog(zeroSpanPlan, normalLog).caveatCodes).toContain('zero-duration');
    // Spatial endpoint comparison still available and finite when poses exist.
    expect(comparePlanVsLog(singlePlan, normalLog).startEnd.start).not.toBeNull();
  });

  it('handles no-overlap with recovery hint and never interpolates outside overlap', () => {
    const plan = linearTrajectory({ durationS: 2, x0: 0 });
    const log = linearTrajectory({ durationS: 2, x0: 100 });
    log.samples.forEach((s) => {
      s.t += 20;
    });
    log.durationS = 22;
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    expect(result.compared).toBe(false);
    expect(result.series).toEqual([]);
    expect(result.coverage.overlapDurationS).toBe(0);
    expect(result.coverage.validDurationS).toBe(0);
    expect(result.coverage.coverageRatio).toBe(0);
    expect(result.coverage.overlapCoverageRatio).toBe(0);
    expect(result.positionError.maxM).toBeNull();
    expect(result.headingError).toBeNull();
    expect(result.caveatCodes).toContain('no-overlap');
    expect(result.caveats.join('\n')).toMatch(/logTimeOffsetS|autoAlignTime/);
  });

  it('handles all-gap overlap and malformed/overlapping/out-of-range gaps without double subtraction', () => {
    const plan = linearTrajectory({ durationS: 2, vx: 1 });
    const allGapLog = linearTrajectory({ durationS: 2, vx: 1 });
    allGapLog.gaps = [
      { startT: 0, endT: 1.2, kind: 'gap' },
      { startT: 0.8, endT: 2, kind: 'jump' },
    ];
    const allGap = comparePlanVsLog(plan, allGapLog);
    expectAllNumbersFinite(allGap);
    expect(allGap.compared).toBe(false);
    expect(allGap.series).toEqual([]);
    expect(allGap.coverage.overlapDurationS).toBeCloseTo(2, 12);
    expect(allGap.coverage.excludedGapDurationS).toBeCloseTo(2, 12); // union, not 2.4 s double-count
    expect(allGap.coverage.validDurationS).toBe(0);
    expect(allGap.coverage.coverageRatio).toBe(0);
    expect(allGap.coverage.overlapCoverageRatio).toBe(0);
    expect(allGap.positionError.maxM).toBeNull();
    expect(allGap.caveatCodes).toContain('all-gap-overlap');

    const messyLog = linearTrajectory({ durationS: 2, vx: 1 });
    messyLog.gaps = [
      { startT: Number.NaN, endT: 1, kind: 'gap' },
      { startT: 1.5, endT: 1.2, kind: 'jump' },
      { startT: -10, endT: -5, kind: 'gap' },
      { startT: 0.2, endT: 0.6, kind: 'gap' },
      { startT: 0.4, endT: 0.9, kind: 'gap' },
      { startT: 0, endT: 99, kind: 'jump' },
    ];
    const messy = comparePlanVsLog(plan, messyLog, { stepS: 0.03 });
    expectAllNumbersFinite(messy);
    expect(messy.coverage.excludedGapDurationS).toBeGreaterThanOrEqual(0);
    expect(messy.coverage.excludedGapDurationS).toBeLessThanOrEqual(messy.coverage.overlapDurationS + 1e-12);
    expect(messy.coverage.coverageRatio).toBeGreaterThanOrEqual(0);
    expect(messy.coverage.coverageRatio).toBeLessThanOrEqual(1);
  });

  it('falls back safely on illegal stepS and bounds tiny stepS grid work', () => {
    const plan = linearTrajectory({ durationS: 10, dtS: 0.05 });
    const log = logShiftedFromPlan(plan, 0, { dxM: 0.2 });
    for (const stepS of badSteps) {
      const result = comparePlanVsLog(plan, log, { stepS });
      expectAllNumbersFinite(result);
      expect(result.stepS).toBe(DEFAULT_PLAN_VS_LOG_STEP_S);
      expect(result.compared).toBe(true);
      expect(result.positionError.meanM!).toBeCloseTo(0.2, 6);
      expect(result.caveatCodes).toContain('invalid-step');
    }
    const tiny = comparePlanVsLog(plan, log, { stepS: 1e-9 });
    expectAllNumbersFinite(tiny);
    expect(tiny.stepS).toBeGreaterThan(0);
    expect(tiny.coverage.pointCount).toBeLessThanOrEqual(200_000);
    expect(tiny.series.length).toBeLessThanOrEqual(DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS);
    expect(tiny.positionError.meanM!).toBeCloseTo(0.2, 4);
  });

  it('sanitizes non-finite offsets and maxAutoOffsetS, and drops non-finite samples without mutating inputs', () => {
    const plan = linearTrajectory({ durationS: 3 });
    const log = logShiftedFromPlan(plan, 0, { dxM: 0.3 });
    const r1 = comparePlanVsLog(plan, log, { logTimeOffsetS: Number.NaN });
    expectAllNumbersFinite(r1);
    expect(r1.logTimeOffsetS).toBe(0);
    expect(r1.caveatCodes).toContain('invalid-offset');
    const r2 = comparePlanVsLog(plan, log, { logTimeOffsetS: Number.POSITIVE_INFINITY });
    expectAllNumbersFinite(r2);
    expect(r2.logTimeOffsetS).toBe(0);

    // Corrupt some samples with NaN/Infinity, unsorted timestamps, and extreme magnitudes.
    const dirtySamples: TrajectorySample[] = [
      makeSample(2, 2, 0),
      makeSample(Number.NaN, 5, 5),
      makeSample(0, 0, 0),
      makeSample(1, Number.POSITIVE_INFINITY, 1),
      makeSample(1, 1.1, 0.05), // duplicate t=1 kept last
      makeSample(3, 3, 0),
      makeSample(1.5, 1.5, 0, Number.NaN),
    ];
    dirtySamples.forEach((s, i) => {
      if (i === 2) s.vx = Number.NaN;
    });
    const dirtyLog = makeTraj(dirtySamples, { durationS: 3 });
    const frozenBefore = JSON.stringify(dirtyLog.samples);
    const r3 = comparePlanVsLog(plan, dirtyLog, { stepS: 0.1 });
    expectAllNumbersFinite(r3);
    expect(JSON.stringify(dirtyLog.samples)).toBe(frozenBefore); // input order & content untouched
    expect(r3.caveatCodes).toContain('non-finite-samples-dropped');

    const hugePlan = makeTraj([makeSample(0, 0, 0), makeSample(1, 1e200, 0)], { durationS: 1 });
    const hugeLog = makeTraj([makeSample(0, 0, 0), makeSample(1, -1e200, 0)], { durationS: 1 });
    const r4 = comparePlanVsLog(hugePlan, hugeLog, { stepS: 0.1 });
    expectAllNumbersFinite(r4);

    const frozenPlan = makeTraj([Object.freeze(makeSample(0, 0, 0)), Object.freeze(makeSample(2, 2, 0))], {
      durationS: 2,
      gaps: Object.freeze([]) as unknown as TrajectoryGap[],
      warnings: Object.freeze([]) as unknown as string[],
    });
    Object.freeze(frozenPlan.samples);
    const r5 = comparePlanVsLog(frozenPlan, frozenPlan);
    expectAllNumbersFinite(r5);
  });

  it('handles velocity absence without inventing zero speed differences', () => {
    const plan = linearTrajectory({ durationS: 2, vx: 1 });
    const log = linearTrajectory({ durationS: 2, vx: 1 });
    log.samples = log.samples.map((s) => ({ ...s, vx: Number.NaN, vy: Number.NaN }));
    const result = comparePlanVsLog(plan, log, { stepS: 0.1 });
    expectAllNumbersFinite(result);
    expect(result.positionError.maxM!).toBeCloseTo(0, 9);
    expect(result.velocityError.meanDiffMps).toBeNull();
    expect(result.velocityError.rmsDiffMps).toBeNull();
    expect(result.velocityError.maxDiffMps).toBeNull();
    expect(result.velocityError.maxPoint).toBeNull();
    for (const p of result.series) expect(p.velocityDiffMps).toBeNull();
  });
});

describe('frame and coverage honesty (07.txt semantics)', () => {
  it('consumes samples as blue-frame already without flipping red-alliance sources twice', () => {
    const plan = linearTrajectory({ x0: 12, y0: 5, vx: -0.8, heading: 2.8, durationS: 3 });
    const log = logShiftedFromPlan(plan, 0, { dxM: 0.1 });
    log.alliance = 'red';
    plan.alliance = 'red';
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    // If the comparator re-flipped either side by field dimensions, positions ~12 m apart would diverge by >10 m.
    expect(result.positionError.meanM!).toBeCloseTo(0.1, 9);
    expect(result.startEnd.start!.logPose.x).toBeCloseTo(log.samples[0]!.x, 12);
    expect(result.startEnd.start!.planPose.x).toBeCloseTo(plan.samples[0]!.x, 12);
  });

  it('never uses first/last hold to fake log coverage outside actual log sample times', () => {
    const plan = linearTrajectory({ durationS: 4, x0: 0, vx: 1, dtS: 0.05 });
    // Log only covers [0.6, 3.1] of the [0, 4] auto window (start/end dropout).
    const log = linearTrajectory({ durationS: 2.5, x0: 0.6, vx: 1, dtS: 0.05 });
    log.samples.forEach((s) => {
      s.t += 0.6;
    });
    log.durationS = log.samples[log.samples.length - 1]!.t;
    const result = comparePlanVsLog(plan, log, { stepS: 0.05 });
    expectAllNumbersFinite(result);
    expect(result.coverage.overlapDurationS).toBeCloseTo(2.5, 9);
    expect(result.coverage.validDurationS).toBeCloseTo(2.5, 9);
    expect(result.coverage.coverageRatio).toBeCloseTo(2.5 / 4, 9);
    for (const p of result.series) {
      expect(p.planTimeS).toBeGreaterThanOrEqual(0.6 - 1e-9);
      expect(p.planTimeS).toBeLessThanOrEqual(3.1 + 1e-9);
    }
  });

  it('treats touching-at-one-instant timelines as no-overlap without NaN', () => {
    const plan = linearTrajectory({ durationS: 2 });
    const log = linearTrajectory({ durationS: 2 });
    log.samples.forEach((s) => {
      s.t += 2;
    });
    log.durationS = 4;
    const result = comparePlanVsLog(plan, log, { stepS: 0.1 });
    expectAllNumbersFinite(result);
    expect(result.compared).toBe(false);
    expect(result.coverage.overlapDurationS).toBe(0);
    expect(result.coverage.pointCount).toBe(0);
    expect(result.series).toEqual([]);
    expect(result.positionError.rmsM).toBeNull();
    expect(result.caveatCodes).toContain('no-overlap');
  });
});
