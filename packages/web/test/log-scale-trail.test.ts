/**
 * 3D ground trail at match scale (task p2-log-scale, fixed in task:r1-trail-buffer).
 * Verifies linear buffer merging in createGroundTrail across match-sized logs
 * (751, 1501, 3001 samples) without spreading large arrays onto the call stack
 * (Issue #463), while preserving exact vertex order, 3D coordinates, trailTime
 * attributes, segment start offsets, gap splits, multi-segment concatenation,
 * and empty/short segment edge cases.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_ROBOT_GEOMETRY, extractWpilogTrajectory, inspectWpilog } from '@pathblender/core';
import type { SessionTrajectory, Trajectory, TrajectoryGap, TrajectorySample, WpilogExtractionSelection, WpilogInspection } from '@pathblender/core';
import { buildSyntheticWpilog } from '../../../scripts/log-bench/synth';
import { worldToRenderVec3 } from '../src/field3d-frame';
import { groundTrailData, TRAIL_HEIGHT_M } from '../src/ground-trail';
import { createGroundTrail } from '../src/ground-trail3d';

/** One 15 s auto window imported the way the dialog imports it by default. */
function imported(poseRateHz: number): SessionTrajectory {
  const bytes = buildSyntheticWpilog({ durationS: 150, poseRateHz, motion: 'curve', telemetryEntries: 8, telemetryRateHz: 10, decoyTarget: true, autoSpans: [{ startS: 1, endS: 16 }] });
  const inspection: WpilogInspection = inspectWpilog(bytes, 'match.wpilog');
  const candidate = inspection.candidates.find((item) => !item.likelyTarget) ?? inspection.candidates[0]!;
  const selection: WpilogExtractionSelection = {
    pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 },
    lengthUnit: 'm',
    headingUnit: 'rad',
    name: 'match.wpilog',
  };
  return { trajectory: extractWpilogTrajectory(bytes, inspection, selection), startDelayS: 0, color: '#00ff00', visible: true } as SessionTrajectory;
}

function makeTrajectory(id: string, samples: TrajectorySample[], gaps?: TrajectoryGap[]): Trajectory {
  return {
    id,
    name: id,
    sourceFormat: 'wpilog',
    alliance: 'blue',
    durationS: samples.length > 0 ? samples[samples.length - 1]!.t : 0,
    samples,
    geometry: DEFAULT_ROBOT_GEOMETRY,
    warnings: [],
    ...(gaps ? { gaps } : {}),
  };
}

function makeRobot(trajectory: Trajectory, extra: Partial<SessionTrajectory> = {}): SessionTrajectory {
  return {
    trajectory,
    startDelayS: 0,
    color: '#00ff00',
    visible: true,
    ...extra,
  } as SessionTrajectory;
}

function sample(x: number, y: number, t: number): TrajectorySample {
  return { x, y, heading: 0, vx: 0, vy: 0, omega: 0, t };
}

/** Independent linear oracle for expected position & trailTime buffers. */
function expectedBuffers(
  runs: ReadonlyArray<{ samples: readonly TrajectorySample[]; offsetS: number }>,
  cx: number,
  cy: number,
) {
  const positions: number[] = [];
  const times: number[] = [];
  for (const run of runs) {
    const part = groundTrailData(run.samples);
    for (let i = 0; i < part.times.length; i++) {
      const p = worldToRenderVec3(part.positions[i * 2]!, part.positions[i * 2 + 1]!, TRAIL_HEIGHT_M, cx, cy);
      positions.push(p.x, p.y, p.z);
      times.push(part.times[i]! + run.offsetS);
    }
  }
  return { positions: new Float32Array(positions), times: new Float32Array(times) };
}

// 6 vertices per segment quad plus a 36-vertex round join on every interior sample.
const trailVertexCount = (samples: number) => (samples <= 1 ? 0 : (samples - 2) * 42 + 6);

describe('3D ground trail with match-sized logs', () => {
  it('builds the tape for a 15 s window at 50 Hz (751 samples) in one gap-free segment', () => {
    const robot = imported(50);
    expect(robot.trajectory.samples).toHaveLength(751);
    expect(robot.trajectory.gaps ?? []).toHaveLength(0);
    const trail = createGroundTrail(robot, 0, 0);
    const position = trail.mesh.geometry.getAttribute('position');
    expect(position.count).toBe(trailVertexCount(751));
    expect(trail.mesh.geometry.getAttribute('trailTime').count).toBe(position.count);
    expect(trail.mesh.name).toBe('ground-trail');
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });

  it('builds the tape for a 15 s window at 100 Hz (1501 samples) without overflowing the call stack (Issue #463)', () => {
    const robot = imported(100);
    expect(robot.trajectory.samples).toHaveLength(1501);
    expect(robot.trajectory.gaps ?? []).toHaveLength(0);
    const trail = createGroundTrail(robot, 8.27, 4.03);
    const position = trail.mesh.geometry.getAttribute('position');
    const trailTime = trail.mesh.geometry.getAttribute('trailTime');
    expect(position.count).toBe(trailVertexCount(1501));
    expect(trailTime.count).toBe(position.count);
    expect(trail.mesh.name).toBe('ground-trail');
    expect(trailTime.getX(0)).toBeCloseTo(robot.trajectory.samples[0]!.t, 5);
    expect(trailTime.getX(trailTime.count - 1)).toBeCloseTo(robot.trajectory.samples[1500]!.t, 5);
    const material = trail.mesh.material as { uniforms: { cutoff: { value: number } } };
    expect(material.uniforms.cutoff.value).toBe(Infinity);
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });

  it('builds the tape for a 15 s window at 200 Hz (3001 samples) without overflowing times or positions', () => {
    const robot = imported(200);
    expect(robot.trajectory.samples).toHaveLength(3001);
    expect(robot.trajectory.gaps ?? []).toHaveLength(0);
    const trail = createGroundTrail(robot, 8.27, 4.03);
    const position = trail.mesh.geometry.getAttribute('position');
    const trailTime = trail.mesh.geometry.getAttribute('trailTime');
    expect(position.count).toBe(trailVertexCount(3001));
    expect(trailTime.count).toBe(position.count);
    expect(position.getY(0)).toBeCloseTo(TRAIL_HEIGHT_M, 6);
    expect(position.getY(position.count - 1)).toBeCloseTo(TRAIL_HEIGHT_M, 6);
    expect(trailTime.getX(0)).toBeCloseTo(robot.trajectory.samples[0]!.t, 5);
    expect(trailTime.getX(trailTime.count - 1)).toBeCloseTo(robot.trajectory.samples[3000]!.t, 5);
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });

  it('matches exact vertex order, 3D coordinates, and trailTime against a small trajectory reference', () => {
    const samples = [sample(1, 2, 0), sample(3, 2, 0.5), sample(3, 5, 1.25), sample(6, 6, 2.0)];
    const robot = makeRobot(makeTrajectory('small', samples));
    const cx = 8.27;
    const cy = 4.03;
    const expected = expectedBuffers([{ samples, offsetS: 0 }], cx, cy);

    const trail = createGroundTrail(robot, cx, cy);
    const pos = trail.mesh.geometry.getAttribute('position');
    const time = trail.mesh.geometry.getAttribute('trailTime');

    expect(pos.count).toBe(expected.times.length);
    expect(time.count).toBe(expected.times.length);
    expect(Array.from(pos.array as Float32Array)).toEqual(Array.from(expected.positions));
    expect(Array.from(time.array as Float32Array)).toEqual(Array.from(expected.times));
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });

  it('handles empty, one-point, stationary, and short (2-point / 3-point) segments cleanly', () => {
    const emptyCases: TrajectorySample[][] = [
      [],
      [sample(2, 3, 0)],
      [sample(2, 3, 0), sample(2, 3, 1.5)],
    ];
    for (const samples of emptyCases) {
      const trail = createGroundTrail(makeRobot(makeTrajectory('empty', samples)), 8, 4);
      expect(trail.mesh.geometry.getAttribute('position').count).toBe(0);
      expect(trail.mesh.geometry.getAttribute('trailTime').count).toBe(0);
      trail.mesh.geometry.dispose();
      trail.mesh.material.dispose();
    }

    const twoPts = [sample(0, 0, 0.2), sample(1.5, 0, 0.9)];
    const expectedTwo = expectedBuffers([{ samples: twoPts, offsetS: 0 }], 8, 4);
    const trailTwo = createGroundTrail(makeRobot(makeTrajectory('two', twoPts)), 8, 4);
    expect(trailTwo.mesh.geometry.getAttribute('position').count).toBe(6);
    expect(Array.from(trailTwo.mesh.geometry.getAttribute('position').array as Float32Array)).toEqual(Array.from(expectedTwo.positions));
    expect(Array.from(trailTwo.mesh.geometry.getAttribute('trailTime').array as Float32Array)).toEqual(Array.from(expectedTwo.times));
    trailTwo.mesh.geometry.dispose();
    trailTwo.mesh.material.dispose();

    const threePts = [sample(0, 0, 0), sample(1, 0, 0.5), sample(1, 1, 1.0)];
    const expectedThree = expectedBuffers([{ samples: threePts, offsetS: 0 }], 8, 4);
    const trailThree = createGroundTrail(makeRobot(makeTrajectory('three', threePts)), 8, 4);
    expect(trailThree.mesh.geometry.getAttribute('position').count).toBe(48);
    expect(Array.from(trailThree.mesh.geometry.getAttribute('position').array as Float32Array)).toEqual(Array.from(expectedThree.positions));
    expect(Array.from(trailThree.mesh.geometry.getAttribute('trailTime').array as Float32Array)).toEqual(Array.from(expectedThree.times));
    trailThree.mesh.geometry.dispose();
    trailThree.mesh.material.dispose();
  });

  it('splits at trajectory gaps without bridging across uncovered spans', () => {
    const beforeGap = [sample(0, 0, 0), sample(1, 0, 0.5), sample(2, 0, 1.0)];
    const insideGap = [sample(5, 5, 1.5)];
    const afterGap = [sample(8, 0, 2.0), sample(9, 0, 2.5), sample(10, 0, 3.0)];
    const gaps: TrajectoryGap[] = [{ startT: 1.0, endT: 2.0, kind: 'gap' }];
    const traj = makeTrajectory('gapped', [...beforeGap, ...insideGap, ...afterGap], gaps);
    const cx = 8.27;
    const cy = 4.03;

    const expected = expectedBuffers(
      [
        { samples: beforeGap, offsetS: 0 },
        { samples: afterGap, offsetS: 0 },
      ],
      cx,
      cy,
    );
    const trail = createGroundTrail(makeRobot(traj), cx, cy);
    const pos = trail.mesh.geometry.getAttribute('position');
    const time = trail.mesh.geometry.getAttribute('trailTime');

    expect(pos.count).toBe(trailVertexCount(3) + trailVertexCount(3));
    expect(Array.from(pos.array as Float32Array)).toEqual(Array.from(expected.positions));
    expect(Array.from(time.array as Float32Array)).toEqual(Array.from(expected.times));
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });

  it('concatenates composed multi-segment sequences with start offsets, waits, empty segments, and gaps', () => {
    const segASamples = [sample(0, 0, 0), sample(2, 0, 1.0), sample(4, 0, 2.0)];
    const segEmptySamples = [sample(4, 0, 0)];
    const segBFirst = [sample(4, 1, 0), sample(5, 1, 0.5)];
    const segBInsideGap = [sample(6, 9, 0.75)];
    const segBSecond = [sample(6, 1, 1.0), sample(7, 1, 1.5)];
    const segA = makeTrajectory('seg-a', segASamples);
    const segEmpty = makeTrajectory('seg-empty', segEmptySamples);
    const segB = makeTrajectory('seg-b', [...segBFirst, ...segBInsideGap, ...segBSecond], [{ startT: 0.5, endT: 1.0, kind: 'gap' }]);

    const robot = makeRobot(segA, {
      routeOptions: [
        { id: 'opt-a', label: 'A', trajectory: segA },
        { id: 'opt-empty', label: 'Empty', trajectory: segEmpty },
        { id: 'opt-b', label: 'B', trajectory: segB },
      ],
      sequence: {
        segments: [
          { id: 's1', routeId: 'opt-a', waitBeforeS: 0.75 },      // startS = 0.75, endS = 2.75
          { id: 's2', routeId: 'opt-empty', waitBeforeS: 0.25 },  // startS = 3.0,  endS = 3.0 (0 vertices)
          { id: 's3', routeId: 'opt-b', waitBeforeS: 1.5 },       // startS = 4.5,  endS = 6.0
        ],
      },
    });
    const cx = 8.27;
    const cy = 4.03;

    const expected = expectedBuffers(
      [
        { samples: segASamples, offsetS: 0.75 },
        { samples: segBFirst, offsetS: 4.5 },
        { samples: segBSecond, offsetS: 4.5 },
      ],
      cx,
      cy,
    );
    const trail = createGroundTrail(robot, cx, cy);
    const pos = trail.mesh.geometry.getAttribute('position');
    const time = trail.mesh.geometry.getAttribute('trailTime');

    expect(pos.count).toBe(trailVertexCount(3) + trailVertexCount(2) + trailVertexCount(2));
    expect(Array.from(pos.array as Float32Array)).toEqual(Array.from(expected.positions));
    expect(Array.from(time.array as Float32Array)).toEqual(Array.from(expected.times));
    trail.mesh.geometry.dispose();
    trail.mesh.material.dispose();
  });
});
