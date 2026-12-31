/**
 * Log-scale regression: full-match-shaped synthetic WPILOGs must read to the
 * end with exact counts (task p2-log-scale, 2026-12-27). Shapes here are
 * small enough for the default suite (≈ 1–2 MB, well under a second); the
 * heavier sizes and timings live in `node scripts/log-bench/run.mjs bench`.
 *
 * Every expectation is closed-form: sample counts follow from duration ×
 * rate, poses come from the generator's analytic path, gaps from the
 * injected anomalies — never from the parser's own output.
 */

import { describe, expect, it } from 'vitest';
import { extractWpilogTrajectory, inspectWpilog } from '../src';
import type { Trajectory } from '../src';
import {
  SYNTH_DECOY_NAME,
  SYNTH_DEFAULT_POSE_NAME,
  buildSyntheticWpilog,
  planPoseRecords,
  resolveSynthOptions,
  synthExpectedSamples,
  synthPoseAt,
} from '../../../scripts/log-bench/synth';
import type { SynthOptions } from '../../../scripts/log-bench/synth';

/** A 150 s match-shaped log: 100 Hz robot pose, 40 telemetry entries, a decoy, a 15 s auto window. */
const FULL_MATCH: SynthOptions = {
  durationS: 150, poseRateHz: 100, motion: 'curve',
  telemetryEntries: 40, telemetryRateHz: 10, decoyTarget: true,
  autoSpans: [{ startS: 1, endS: 16 }],
};

/** The same match with every anomaly at once, pose at 250 Hz, no telemetry. */
const FULL_MATCH_ANOMALIES: SynthOptions = {
  durationS: 150, poseRateHz: 250, motion: 'curve', autoSpans: [{ startS: 1, endS: 16 }],
  dropouts: [{ startS: 5, endS: 5.5 }],
  stationary: [{ startS: 8, endS: 11 }],
  silentHolds: [{ startS: 13, endS: 13.5 }],
  resets: [14],
  duplicateCount: 20,
  outOfOrderCount: 10,
};

function extractRobot(bytes: Uint8Array, fileName: string, intervalIndex = 0) {
  const inspection = inspectWpilog(bytes, fileName);
  const pose = inspection.candidates.find((candidate) => !candidate.likelyTarget)!;
  const trajectory = extractWpilogTrajectory(bytes, inspection, {
    pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: intervalIndex },
    lengthUnit: 'm',
    headingUnit: 'rad',
    name: fileName,
  });
  return { inspection, pose, trajectory };
}

function expectPoseSeries(trajectory: Trajectory, expected: ReturnType<typeof synthExpectedSamples>): void {
  expect(trajectory.samples).toHaveLength(expected.length);
  trajectory.samples.forEach((sample, index) => {
    const want = expected[index]!;
    expect(sample.t).toBeCloseTo(want.t, 9);
    expect(sample.x).toBeCloseTo(want.x, 9);
    expect(sample.y).toBeCloseTo(want.y, 9);
    expect(sample.heading).toBeCloseTo(want.heading, 9);
  });
}

describe('log-scale regression: match-shaped logs read to the end', () => {
  it('reads a 150 s match with 48 entries end to end: exact counts, poses, selection, time base', () => {
    const bytes = buildSyntheticWpilog(FULL_MATCH);
    expect(bytes.length).toBeGreaterThan(1_500_000);
    const { inspection, pose, trajectory } = extractRobot(bytes, 'match.wpilog');

    // Container + catalog: the scan finished and the totals are the plan's.
    expect(inspection.catalog.scan).toEqual({ stop: 'eof', stopOffset: bytes.length, wastedBytes: 0 });
    // 6 schemas + 40 telemetry + control word + decoy + robot pose.
    expect(inspection.catalog.entries).toHaveLength(48);
    expect(inspection.catalog.entries.reduce((sum, entry) => sum + entry.recordCount, 0)).toBe(78_050);
    expect(inspection.lastTimestampUs).toBe(150_000_000);
    expect(inspection.warnings).toEqual([]);

    // Selection: the robot pose ranks first, the decoy is flagged as a target.
    expect(inspection.candidates.map((candidate) => candidate.entryName)).toEqual([SYNTH_DEFAULT_POSE_NAME, SYNTH_DECOY_NAME]);
    expect(pose).toMatchObject({ kind: 'struct-pose', recordCount: 15_001, hasHeading: true, likelyTarget: false, outOfFieldRange: false });

    // Time base: the 15 s auto window is t=0..15 at the logged 100 Hz.
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]!.startUs).toBe(1_000_000);
    expect(inspection.autoIntervals[0]!.endUs).toBe(16_000_000);
    expect(trajectory.timingSource).toBe('logged');
    expect(trajectory.samples).toHaveLength(1501);
    expect(trajectory.durationS).toBeCloseTo(15, 9);
    expect(trajectory.gaps ?? []).toHaveLength(0);
    expect(trajectory.warnings).toEqual([]);

    // Poses: every sample equals the analytic path at its log time.
    expectPoseSeries(trajectory, synthExpectedSamples(resolveSynthOptions(FULL_MATCH), 1, 16));

    // Velocities: centered finite differences of the analytic path at
    // interior samples (and a backward one-sided difference at the final
    // sample), all inside the path's speed bound |v| ≤ hypot(1.4, 0.575) ≈ 1.51 m/s.
    const resolved = resolveSynthOptions(FULL_MATCH);
    for (const index of [1, 250, 500, 1000, 1499]) {
      const before = synthPoseAt(1 + (index - 1) / 100, resolved);
      const after = synthPoseAt(1 + (index + 1) / 100, resolved);
      const sample = trajectory.samples[index]!;
      expect(sample.vx).toBeCloseTo((after.x - before.x) / 0.02, 6);
      expect(sample.vy).toBeCloseTo((after.y - before.y) / 0.02, 6);
      let headingDelta = after.headingRad - before.headingRad;
      if (headingDelta > Math.PI) headingDelta -= 2 * Math.PI;
      if (headingDelta <= -Math.PI) headingDelta += 2 * Math.PI;
      expect(sample.omega).toBeCloseTo(headingDelta / 0.02, 6);
    }
    const lastSample = trajectory.samples.at(-1)!;
    const penultimate = trajectory.samples.at(-2)!;
    expect(lastSample.vx).toBeCloseTo((lastSample.x - penultimate.x) / (lastSample.t - penultimate.t), 6);
    expect(lastSample.vy).toBeCloseTo((lastSample.y - penultimate.y) / (lastSample.t - penultimate.t), 6);
    expect(Number.isFinite(lastSample.omega)).toBe(true);
    for (const sample of trajectory.samples) {
      expect(Number.isFinite(sample.vx) && Number.isFinite(sample.vy) && Number.isFinite(sample.omega)).toBe(true);
      expect(Math.hypot(sample.vx, sample.vy)).toBeLessThanOrEqual(1.6);
    }
  });

  it('keeps exact counts and gap marks through every anomaly at 250 Hz over a full match', () => {
    const resolved = resolveSynthOptions(FULL_MATCH_ANOMALIES);
    const plan = planPoseRecords(resolved);
    // The plan really carries what the options asked for.
    expect(plan.filter((record) => record.stale)).toHaveLength(20);
    let inversions = 0;
    for (let index = 1; index < plan.length; index++) {
      if (plan[index]!.timestampUs < plan[index - 1]!.timestampUs) inversions++;
    }
    expect(inversions).toBeGreaterThanOrEqual(10);

    const bytes = buildSyntheticWpilog(FULL_MATCH_ANOMALIES);
    const { inspection, pose, trajectory } = extractRobot(bytes, 'anomalies.wpilog');
    expect(inspection.catalog.scan.stop).toBe('eof');
    expect(pose.recordCount).toBe(plan.length);

    // 15 s × 250 Hz + 1 = 3751 window samples, minus the 125-sample dropout
    // and the 125-sample silent hold. Duplicates add records, never samples.
    expect(trajectory.samples).toHaveLength(3501);
    expectPoseSeries(trajectory, synthExpectedSamples(resolved, 1, 16));

    // Dropout while moving → gap; teleport → jump; silent hold and standing
    // still → nothing. Exactly these two marks, at these window times.
    expect(trajectory.gaps).toHaveLength(2);
    expect(trajectory.gaps![0]!.kind).toBe('gap');
    expect(trajectory.gaps![0]!.startT).toBeCloseTo(4.996 - 1, 9);
    expect(trajectory.gaps![0]!.endT).toBeCloseTo(4.5, 9);
    expect(trajectory.gaps![1]!.kind).toBe('jump');
    expect(trajectory.gaps![1]!.startT).toBeCloseTo(13.996 - 1, 9);
    expect(trajectory.gaps![1]!.endT).toBeCloseTo(13, 9);
    expect(trajectory.events.map((event) => event.name)).toEqual(['log gap', 'pose jump']);
    expect(trajectory.warnings.filter((warning) => /data gap|pose jump/.test(warning))).toEqual([
      'data gap 0.50 s at t=4.00 s (robot held at last known pose)',
      'pose jump/reset 0.00 s at t=13.00 s (robot held at last known pose)',
    ]);
  });

  it('standing still for 3 s inside a full match leaves velocities at zero and time intact', () => {
    const { trajectory } = extractRobot(buildSyntheticWpilog(FULL_MATCH_ANOMALIES), 'still.wpilog');
    const interior = trajectory.samples.filter((sample) => sample.t > 7.1 && sample.t < 10);
    expect(interior.length).toBeGreaterThan(700);
    for (const sample of interior) {
      expect(sample.vx).toBe(0);
      expect(sample.vy).toBe(0);
      expect(sample.omega).toBe(0);
    }
    // Time keeps flowing through the standstill: the window still ends at 15 s.
    expect(trajectory.samples.at(-1)!.t).toBeCloseTo(15, 9);
  });

  it('eight times more struct-typed telemetry leaves the pose result unchanged', () => {
    const few = buildSyntheticWpilog({ durationS: 20, poseRateHz: 100, motion: 'curve', telemetryEntries: 8, telemetryRateHz: 10, autoSpans: [{ startS: 1, endS: 19 }] });
    const many = buildSyntheticWpilog({ durationS: 20, poseRateHz: 100, motion: 'curve', telemetryEntries: 64, telemetryRateHz: 10, autoSpans: [{ startS: 1, endS: 19 }] });
    const a = extractRobot(few, 'few.wpilog');
    const b = extractRobot(many, 'many.wpilog');
    expect(a.inspection.catalog.entries).toHaveLength(15);
    expect(b.inspection.catalog.entries).toHaveLength(71);
    expect(b.inspection.catalog.scan.stop).toBe('eof');
    expect(b.trajectory.samples).toEqual(a.trajectory.samples);
    expect(b.trajectory.samples).toHaveLength(1801);
  });
});
