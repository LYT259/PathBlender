/**
 * Log-scale behaviour on deterministic synthetic WPILOGs (task p2-log-scale,
 * 2026-12-27). The generator in scripts/log-bench/synth.ts writes the same
 * byte format as the writer helpers of wpilog.test.ts, so these cases cover
 * the anomalies a real match log carries — duplicate stamps, late writes,
 * several auto windows, standing still, dropped frames, pose resets, missing
 * heading, truncation, corruption — with closed-form expectations instead of
 * "returned something": every count, time base, unit and diagnostic below is
 * derived from the generator's own plan, not from the parser's output.
 *
 * Sizes here stay small and fixed: the default suite keeps fast; the heavy
 * runs live in `node scripts/log-bench/run.mjs bench` (see its README).
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ParseError,
  extractWpilogTrajectory,
  inspectWpilog,
  sampleTrajectory,
} from '../src';
import type { Trajectory, WpilogExtractionSelection, WpilogInspection } from '../src';
import {
  SYNTH_DECOY_NAME,
  SYNTH_DEFAULT_POSE_NAME,
  SYNTH_DUPLICATE_OFFSET_M,
  SYNTH_RESET_STEP,
  buildSyntheticWpilog,
  planPoseRecords,
  resolveSynthOptions,
  synthExpectedSamples,
  synthPoseAt,
} from '../../../scripts/log-bench/synth';
import type { ResolvedSynthOptions, SynthOptions } from '../../../scripts/log-bench/synth';

const BASE: SynthOptions = { durationS: 10, poseRateHz: 50, telemetryEntries: 6, telemetryRateHz: 20, decoyTarget: true, seed: 7 };

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Inspect + extract the robot pose (never a target-named candidate) over one auto window. */
function extractAuto(bytes: Uint8Array, fileName: string, intervalIndex = 0, units: Pick<WpilogExtractionSelection, 'lengthUnit' | 'headingUnit'> = { lengthUnit: 'm', headingUnit: 'rad' }) {
  const inspection = inspectWpilog(bytes, fileName);
  const pose = inspection.candidates.find((candidate) => !candidate.likelyTarget)!;
  const trajectory = extractWpilogTrajectory(bytes, inspection, {
    pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: intervalIndex },
    ...units,
    name: fileName,
  });
  return { inspection, pose, trajectory };
}

/**
 * Oracle: what the writer wrote inside a log-clock window (last write per
 * stamp), metres/radians, t=0 at the window start — see synthExpectedSamples.
 */
function expectedSamples(resolved: ResolvedSynthOptions, startS: number, endS: number) {
  return synthExpectedSamples(resolved, startS, endS);
}

function expectTrajectoryToMatch(trajectory: Trajectory, expected: ReturnType<typeof expectedSamples>): void {
  expect(trajectory.samples).toHaveLength(expected.length);
  trajectory.samples.forEach((sample, index) => {
    const want = expected[index]!;
    expect(sample.t).toBeCloseTo(want.t, 9);
    expect(sample.x).toBeCloseTo(want.x, 9);
    expect(sample.y).toBeCloseTo(want.y, 9);
    expect(sample.heading).toBeCloseTo(want.heading, 9);
  });
}

describe('log-scale synthetic generator (determinism and format)', () => {
  it('is byte-identical for the same options and pins its SHA-256', () => {
    // The pin guards the generator itself: a drifted writer would silently
    // change every expectation below.
    const first = buildSyntheticWpilog(BASE);
    const second = buildSyntheticWpilog(BASE);
    expect(sha256(first)).toBe('dde08189f276333c7497b6780acb354ad6eeb59b00c258ca5ed459c689e90805');
    expect(sha256(second)).toBe(sha256(first));
    expect(first.length).toBe(44_134);
  });

  it('changes only telemetry values when the seed changes', () => {
    const a = extractAuto(buildSyntheticWpilog(BASE), 'seed-7.wpilog');
    const b = extractAuto(buildSyntheticWpilog({ ...BASE, seed: 8 }), 'seed-8.wpilog');
    expect(sha256(buildSyntheticWpilog(BASE))).not.toBe(sha256(buildSyntheticWpilog({ ...BASE, seed: 8 })));
    expect(b.trajectory.samples).toEqual(a.trajectory.samples.map((sample) => ({ ...sample })));
    expect(b.inspection.catalog.entries.map((entry) => entry.recordCount)).toEqual(
      a.inspection.catalog.entries.map((entry) => entry.recordCount),
    );
  });

  it('produces a complete WPILOG 1.0 container with the planned catalog', () => {
    const bytes = buildSyntheticWpilog(BASE);
    const inspection = inspectWpilog(bytes, 'base.wpilog');
    expect(inspection.header.version).toBe(0x0100);
    expect(inspection.advantageKit).toBe(false);
    expect(inspection.catalog.scan).toEqual({ stop: 'eof', stopOffset: bytes.length, wastedBytes: 0 });
    // 6 struct schemas (the Pose2d trio, ControlWord, SwerveModuleState for the
    // struct telemetry kind) + 6 telemetry entries + control word + decoy + robot pose.
    expect(inspection.catalog.entries).toHaveLength(14);
    expect(inspection.catalog.entries.at(-1)).toMatchObject({ name: SYNTH_DEFAULT_POSE_NAME, type: 'struct:Pose2d', recordCount: 501 });
    expect(inspection.firstTimestampUs).toBe(0);
    expect(inspection.lastTimestampUs).toBe(10_000_000);
    expect(inspection.warnings).toEqual([]);
  });

  it('refuses options no log can express instead of ignoring them', () => {
    expect(() => buildSyntheticWpilog({ poseRateHz: 0 })).toThrow(/at least 1 Hz/);
    expect(() => buildSyntheticWpilog({ durationS: 0 })).toThrow(/durationS must be positive/);
    expect(() => buildSyntheticWpilog({ autoSpans: [{ startS: 3, endS: 3 }] })).toThrow(/real window/);
    expect(() => buildSyntheticWpilog({ poseKind: 'struct', lengthUnit: 'cm' })).toThrow(/metres and radians/);
  });
});

describe('log-scale selection and units', () => {
  it('ranks the measured robot pose above a target-named decoy', () => {
    const { inspection } = extractAuto(buildSyntheticWpilog(BASE), 'rank.wpilog');
    expect(inspection.candidates).toHaveLength(2);
    const [robot, decoy] = inspection.candidates as [WpilogInspection['candidates'][number], WpilogInspection['candidates'][number]];
    expect(robot).toMatchObject({ entryName: SYNTH_DEFAULT_POSE_NAME, kind: 'struct-pose', likelyTarget: false, unitHint: 'm', hasHeading: true, outOfFieldRange: false });
    expect(decoy).toMatchObject({ entryName: SYNTH_DECOY_NAME, likelyTarget: true });
    expect(robot.score).toBeGreaterThan(decoy.score);
  });

  it('keeps a numeric-array pose in cm/deg honest: unit hint, range flag, exact conversion', () => {
    const options: SynthOptions = {
      durationS: 8, poseRateHz: 50, motion: 'curve', poseKind: 'numeric-array',
      lengthUnit: 'cm', headingUnit: 'deg', autoSpans: [{ startS: 1, endS: 7 }],
    };
    const bytes = buildSyntheticWpilog(options);
    const inspection = inspectWpilog(bytes, 'cm.wpilog');
    expect(inspection.candidates).toHaveLength(1);
    // The source values are centimetres (hundreds), far outside a field in
    // metres: the dialog's "wrong units?" flag must be up before anyone
    // trusts the preview.
    expect(inspection.candidates[0]).toMatchObject({ kind: 'numeric-array', unitHint: 'cm', hasHeading: true, outOfFieldRange: true, elementCount: 3 });
    const { trajectory } = extractAuto(bytes, 'cm.wpilog', 0, { lengthUnit: 'cm', headingUnit: 'deg' });
    const resolved = resolveSynthOptions(options);
    expect(trajectory.samples).toHaveLength(301);
    for (const index of [0, 1, 150, 300]) {
      const tS = 1 + index / 50;
      const pose = synthPoseAt(tS, resolved);
      expect(trajectory.samples[index]!.x).toBeCloseTo(pose.x, 9);
      expect(trajectory.samples[index]!.y).toBeCloseTo(pose.y, 9);
      // Degrees in the file, radians on the trajectory.
      expect(trajectory.samples[index]!.heading).toBeCloseTo(pose.headingRad, 9);
    }
  });
});

describe('log-scale time base', () => {
  it('rebases t=0 to each auto window and keeps several windows separate', () => {
    const options: SynthOptions = { durationS: 10, poseRateHz: 50, autoSpans: [{ startS: 1, endS: 4 }, { startS: 6, endS: 9 }] };
    const bytes = buildSyntheticWpilog(options);
    const { inspection } = extractAuto(bytes, 'multi.wpilog');
    expect(inspection.autoIntervals.map((interval) => [interval.startUs, interval.endUs])).toEqual([
      [1_000_000, 4_000_000],
      [6_000_000, 9_000_000],
    ]);
    expect(inspection.autoIntervals.every((interval) => interval.source.includes('ControlWord'))).toBe(true);

    const first = extractAuto(bytes, 'multi.wpilog', 0).trajectory;
    const second = extractAuto(bytes, 'multi.wpilog', 1).trajectory;
    expect(first.timingSource).toBe('logged');
    expect(first.samples).toHaveLength(151);
    expect(second.samples).toHaveLength(151);
    expect(first.durationS).toBeCloseTo(3, 9);
    expect(second.durationS).toBeCloseTo(3, 9);
    // Window 2 starts at log t=6 s: line motion x = 1 + 0.5·6 = 4.
    expect(second.samples[0]!.x).toBeCloseTo(4, 9);
    expect(second.samples[0]!.t).toBe(0);
    // Sample spacing is the logged 20 ms, never retimed.
    expect(first.samples[1]!.t).toBeCloseTo(0.02, 9);
  });

  it('keeps 250 Hz spacing and derives velocities without retiming', () => {
    const bytes = buildSyntheticWpilog({ durationS: 5, poseRateHz: 250, autoSpans: [{ startS: 0.5, endS: 4.5 }] });
    const { trajectory } = extractAuto(bytes, 'hz250.wpilog');
    expect(trajectory.samples).toHaveLength(1001);
    for (const [index, sample] of trajectory.samples.entries()) {
      expect(sample.t).toBeCloseTo(index * 0.004, 9);
      expect(sample.vx).toBeCloseTo(0.5, 6);
      expect(sample.vy).toBeCloseTo(0, 6);
      expect(sample.omega).toBeCloseTo(0, 6);
    }
  });

  it('derives the final sample velocity by a backward one-sided difference (Issue #454)', () => {
    const { trajectory } = extractAuto(buildSyntheticWpilog({ durationS: 5, poseRateHz: 250, autoSpans: [{ startS: 0.5, endS: 4.5 }] }), 'hz250.wpilog');
    const last = trajectory.samples.at(-1)!;
    expect(last.t).toBeCloseTo(4, 9);
    expect(last.vx).toBeCloseTo(0.5, 6);
    expect(last.vy).toBeCloseTo(0, 6);
    expect(last.omega).toBeCloseTo(0, 6);
  });
});

describe('log-scale anomalies', () => {
  const WINDOW: SynthOptions = { durationS: 6, poseRateHz: 50, autoSpans: [{ startS: 1, endS: 6 }] };

  it('duplicate timestamps keep the later correction', () => {
    const options: SynthOptions = { ...WINDOW, duplicateCount: 6 };
    const bytes = buildSyntheticWpilog(options);
    const { inspection, trajectory } = extractAuto(bytes, 'dupes.wpilog');
    const resolved = resolveSynthOptions(options);
    const plan = planPoseRecords(resolved);
    expect(plan.filter((record) => record.stale)).toHaveLength(6);
    // Every duplicate reached the catalog…
    expect(inspection.candidates[0]!.recordCount).toBe(plan.length);
    // …and no stale +0.3 m write survived into the trajectory.
    expectTrajectoryToMatch(trajectory, expectedSamples(resolved, 1, 6));
    expect(trajectory.warnings.filter((warning) => /gap|jump/.test(warning))).toEqual([]);
  });

  it('late writes are ordered by time, not by file position', () => {
    const options: SynthOptions = { ...WINDOW, outOfOrderCount: 5 };
    const plan = planPoseRecords(resolveSynthOptions(options));
    // The plan really is out of order in the file…
    const positions = plan.map((record) => record.timestampUs);
    let inversions = 0;
    for (let index = 1; index < positions.length; index++) if (positions[index]! < positions[index - 1]!) inversions++;
    expect(inversions).toBeGreaterThanOrEqual(5);
    // …while the trajectory is strictly time-ordered and matches the plan.
    const { trajectory } = extractAuto(buildSyntheticWpilog(options), 'ooo.wpilog');
    expect(trajectory.gaps ?? []).toHaveLength(0);
    expectTrajectoryToMatch(trajectory, expectedSamples(resolveSynthOptions(options), 1, 6));
  });

  it('dropped frames become a marked gap: held pose, no interpolation, honest diagnostics', () => {
    const options: SynthOptions = { ...WINDOW, dropouts: [{ startS: 2, endS: 3 }] };
    const { trajectory } = extractAuto(buildSyntheticWpilog(options), 'dropout.wpilog');
    expect(trajectory.gaps).toHaveLength(1);
    expect(trajectory.gaps![0]!.kind).toBe('gap');
    expect(trajectory.gaps![0]!.startT).toBeCloseTo(0.98, 9);
    expect(trajectory.gaps![0]!.endT).toBeCloseTo(2.0, 9);
    // Inside the gap the robot is at its last known pose (log t=1.98), not interpolated.
    const inside = sampleTrajectory(trajectory.samples, 1.5, trajectory.gaps)!;
    expect(inside.x).toBeCloseTo(1 + 0.5 * 1.98, 9);
    expect(inside.vx).toBe(0);
    expect(inside.vy).toBe(0);
    expect(trajectory.warnings).toContain('data gap 1.02 s at t=0.98 s (robot held at last known pose)');
    expect(trajectory.events).toEqual([{ name: 'log gap', t: 0.98 }]);
    // 251 window samples minus the 50 dropped at 50 Hz.
    expect(trajectory.samples).toHaveLength(201);
  });

  it('standing still while still logging: no gap, zero velocity, time preserved', () => {
    const options: SynthOptions = { ...WINDOW, stationary: [{ startS: 2, endS: 4 }] };
    const { trajectory } = extractAuto(buildSyntheticWpilog(options), 'still.wpilog');
    expect(trajectory.samples).toHaveLength(251);
    expect(trajectory.gaps ?? []).toHaveLength(0);
    const interior = trajectory.samples.filter((sample) => sample.t > 1.05 && sample.t < 2.95);
    expect(interior.length).toBeGreaterThan(80);
    for (const sample of interior) {
      expect(sample.x).toBeCloseTo(2, 9); // pose frozen at log t=2 s: x = 1 + 0.5·2
      expect(sample.vx).toBe(0);
      expect(sample.vy).toBe(0);
      expect(sample.omega).toBe(0);
    }
    expect(trajectory.durationS).toBeCloseTo(5, 9);
  });

  it('a silent hold (nothing logged, robot unchanged) collapses into a hold, not a gap', () => {
    const options: SynthOptions = { ...WINDOW, silentHolds: [{ startS: 2, endS: 4 }] };
    const { trajectory } = extractAuto(buildSyntheticWpilog(options), 'silent.wpilog');
    // 251 window samples minus the 100 the logger skipped.
    expect(trajectory.samples).toHaveLength(151);
    expect(trajectory.gaps ?? []).toHaveLength(0);
    expect(trajectory.warnings.filter((warning) => /gap|jump/.test(warning))).toEqual([]);
    // Across the 2.02 s of silence the pose is the one logged at log t=1.98.
    const middle = sampleTrajectory(trajectory.samples, 2.0)!;
    expect(middle.x).toBeCloseTo(1.99, 9);
  });

  it('a pose reset splits as a jump, not as motion', () => {
    const options: SynthOptions = { ...WINDOW, resets: [3] };
    const { trajectory } = extractAuto(buildSyntheticWpilog(options), 'reset.wpilog');
    expect(trajectory.gaps).toHaveLength(1);
    expect(trajectory.gaps![0]!.kind).toBe('jump');
    expect(trajectory.gaps![0]!.startT).toBeCloseTo(1.98, 9);
    expect(trajectory.gaps![0]!.endT).toBeCloseTo(2.0, 9);
    const before = sampleTrajectory(trajectory.samples, 1.99, trajectory.gaps)!;
    // Held at the pre-reset pose logged at log t=2.98: x = 1 + 0.5·2.98.
    expect(before.x).toBeCloseTo(2.49, 9);
    expect(before.vx).toBe(0);
    const after = trajectory.samples.find((sample) => Math.abs(sample.t - 2.0) < 1e-9)!;
    const base = synthPoseAt(3, resolveSynthOptions(options));
    // synthPoseAt already applies the reset for t ≥ 3; subtract it to get the pre-reset pose.
    expect(after.x).toBeCloseTo(base.x, 9);
    expect(after.y).toBeCloseTo(base.y, 9);
    expect(after.heading).toBeCloseTo(base.headingRad, 9);
    // The probe pose sits 1 µs before the reset (5e-7 m of line motion): 1e-5 tolerance.
    const preReset = synthPoseAt(3 - 1e-6, resolveSynthOptions(options));
    expect(after.x - preReset.x).toBeCloseTo(SYNTH_RESET_STEP.dxM, 5);
    expect(after.y - preReset.y).toBeCloseTo(SYNTH_RESET_STEP.dyM, 5);
    expect(after.heading - preReset.headingRad).toBeCloseTo(SYNTH_RESET_STEP.dHeadingRad, 5);
    expect(trajectory.warnings).toContain('pose jump/reset 0.02 s at t=1.98 s (robot held at last known pose)');
    expect(trajectory.events).toEqual([{ name: 'pose jump', t: 1.98 }]);
  });

  it('missing heading stays explicit: flagged, zero, and diagnosed', () => {
    const options: SynthOptions = {
      durationS: 4, poseRateHz: 50, poseKind: 'numeric-array', withHeading: false, autoSpans: [{ startS: 1, endS: 4 }],
    };
    const bytes = buildSyntheticWpilog(options);
    const inspection = inspectWpilog(bytes, 'noheading.wpilog');
    expect(inspection.candidates[0]).toMatchObject({ kind: 'numeric-array', hasHeading: false, elementCount: 2 });
    const { trajectory } = extractAuto(bytes, 'noheading.wpilog');
    expect(trajectory.samples).toHaveLength(151);
    expect(trajectory.samples.every((sample) => sample.heading === 0)).toBe(true);
    expect(trajectory.warnings).toContain('heading missing in some or all records — rendered as 0 until the first heading sample');
    expectTrajectoryToMatch(trajectory, expectedSamples(resolveSynthOptions(options), 1, 4));
  });

  it('the duplicate first write is really off by the documented offset', () => {
    const options: SynthOptions = { ...WINDOW, duplicateCount: 3 };
    const plan = planPoseRecords(resolveSynthOptions(options));
    const staleIndex = plan.findIndex((record) => record.stale);
    const stale = plan[staleIndex]!;
    const correction = plan[staleIndex + 1]!;
    expect(correction.stale).toBe(false);
    expect(correction.timestampUs).toBe(stale.timestampUs);
    expect(stale.values[0]! - correction.values[0]!).toBeCloseTo(SYNTH_DUPLICATE_OFFSET_M, 12);
  });
});

describe('log-scale damage tolerance', () => {
  // 6 s at 50 Hz: 301 pose records on the log clock, 251 inside the auto window.
  const WINDOW: SynthOptions = { durationS: 6, poseRateHz: 50, autoSpans: [{ startS: 1, endS: 6 }] };

  it('a truncated tail is reported and everything before it survives', () => {
    const bytes = buildSyntheticWpilog({ ...WINDOW, truncateBytes: 5 });
    const inspection = inspectWpilog(bytes, 'cut.wpilog');
    expect(inspection.catalog.scan.stop).toBe('truncated');
    expect(inspection.warnings).toEqual(['truncated tail: last 25 bytes ignored']);
    expect(inspection.candidates[0]!.recordCount).toBe(300);
    const { trajectory } = extractAuto(bytes, 'cut.wpilog');
    expect(trajectory.samples).toHaveLength(250);
    expect(trajectory.durationS).toBeCloseTo(4.98, 9);
  });

  it('an impossible timestamp mid-stream stops the scan at that byte', () => {
    const bytes = buildSyntheticWpilog({ ...WINDOW, corrupt: 'timestamp' });
    const inspection = inspectWpilog(bytes, 'badts.wpilog');
    expect(inspection.catalog.scan.stop).toBe('bad-timestamp');
    expect(inspection.warnings).toEqual([`corrupt timestamp at byte ${inspection.catalog.scan.stopOffset}: remaining records ignored`]);
    // The bad record lands after half of the 301 pose records; the control
    // word was written earlier, so the auto window is still known.
    expect(inspection.candidates[0]!.recordCount).toBe(150);
    expect(inspection.autoIntervals.map((interval) => interval.startUs)).toEqual([1_000_000]);
    const { trajectory } = extractAuto(bytes, 'badts.wpilog');
    expect(trajectory.samples).toHaveLength(100);
    expect(trajectory.durationS).toBeCloseTo(1.98, 9);
  });

  it('an over-long payload length on the last record reads as a truncated tail', () => {
    const bytes = buildSyntheticWpilog({ ...WINDOW, corrupt: 'payload-length' });
    const inspection = inspectWpilog(bytes, 'biglen.wpilog');
    expect(inspection.catalog.scan.stop).toBe('truncated');
    expect(inspection.warnings).toEqual(['truncated tail: last 30 bytes ignored']);
    expect(inspection.candidates[0]!.recordCount).toBe(300);
  });

  it('a destroyed container signature throws a clear ParseError', () => {
    const bytes = buildSyntheticWpilog({ ...WINDOW, corrupt: 'magic' });
    expect(() => inspectWpilog(bytes, 'notlog.wpilog')).toThrow(ParseError);
    try {
      inspectWpilog(bytes, 'notlog.wpilog');
    } catch (error) {
      expect((error as ParseError).kind).toBe('invalid-wpilog');
      expect((error as ParseError).message).toMatch(/WPILOG magic/);
    }
  });

  it('garbage in the middle of the stream never throws or hangs', () => {
    const bytes = buildSyntheticWpilog(BASE).slice();
    bytes.fill(0xff, 20_000, 20_200);
    const inspection = inspectWpilog(bytes, 'garbage.wpilog');
    // The 0xFF header claims a 4 GiB payload: the reader stops there and
    // says so. Everything after the damage is gone, including the robot pose
    // (written last) — reported, not invented.
    expect(inspection.catalog.scan.stop).toBe('truncated');
    expect(inspection.warnings).toEqual([`truncated tail: last ${inspection.catalog.scan.wastedBytes} bytes ignored`]);
    expect(inspection.candidates.some((candidate) => candidate.entryName === SYNTH_DEFAULT_POSE_NAME)).toBe(false);
    expect(() => extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: 999, elementIndex: 0 },
      interval: { mode: 'manual', startS: 0, endS: 1 },
      lengthUnit: 'm', headingUnit: 'rad', name: 'garbage.wpilog',
    })).toThrow(ParseError);
  });

  it('empty, header-only and tiny inputs fail or end honestly', () => {
    expect(() => inspectWpilog(new Uint8Array(0), 'empty.wpilog')).toThrow(/shorter than the smallest valid header/);
    expect(() => inspectWpilog(new Uint8Array([1, 2, 3]), 'tiny.wpilog')).toThrow(/shorter than the smallest valid header/);
    expect(() => inspectWpilog(new TextEncoder().encode('{"trajectory":{}}'), 'json.wpilog')).toThrow(/WPILOG magic/);
    const headerOnly = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00, 0x01, 0, 0, 0, 0]);
    const inspection = inspectWpilog(headerOnly, 'header.wpilog');
    expect(inspection.catalog.entries).toHaveLength(0);
    expect(inspection.candidates).toHaveLength(0);
    expect(inspection.autoIntervals).toEqual([]);
    expect(() => extractWpilogTrajectory(headerOnly, inspection, {
      pose: { mode: 'fields', xEntryId: 1, yEntryId: 2 },
      interval: { mode: 'manual', startS: 0, endS: 1 },
      lengthUnit: 'm', headingUnit: 'rad', name: 'header.wpilog',
    })).toThrow(/no pose samples/);
  });

  it('reports an AdvantageKit marker from the container header', () => {
    const inspection = inspectWpilog(buildSyntheticWpilog({ ...BASE, extraHeader: 'AdvantageKit' }), 'ak.wpilog');
    expect(inspection.advantageKit).toBe(true);
    expect(inspection.header.extraHeader).toBe('AdvantageKit');
  });
});

describe('real DogLog fixture: container, catalog and schema layers only', () => {
  // The committed sample (samples/wpilog/README.md) logs telemetry but no
  // field pose, so only the layers below it can be verified with it.
  const bytes = new Uint8Array(readFileSync(resolve(__dirname, '../../../samples/wpilog/WPILIB_TBD_aba74b981a582b4b.wpilog')));

  it('reads to the end, resolves schemas, and honestly reports no pose layer', () => {
    const inspection = inspectWpilog(bytes, 'WPILIB_TBD_aba74b981a582b4b.wpilog');
    expect(inspection.header.version).toBe(0x0100);
    expect(inspection.catalog.scan.stop).toBe('eof');
    expect(inspection.catalog.entries.length).toBeGreaterThan(60);
    expect(inspection.schemas.layouts.has('ControlWord')).toBe(true);
    expect(inspection.warnings).toEqual([]);
    // No pose source and no enabled-autonomous window: nothing to extract.
    expect(inspection.candidates).toHaveLength(0);
    expect(inspection.autoIntervals).toHaveLength(0);
    expect(() => extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: 1, elementIndex: 0 },
      interval: { mode: 'manual', startS: 0, endS: 1 },
      lengthUnit: 'm', headingUnit: 'rad', name: 'doglog.wpilog',
    })).toThrow(ParseError);
  });
});
