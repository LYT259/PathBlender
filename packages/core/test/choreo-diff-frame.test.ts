import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyAllianceChange,
  applyProfileToTrajectory,
  comparePlanVsLog,
  deserializeSession,
  exportGhostAuto,
  exportTraj,
  flipTrajectoryForTeam,
  makeSession,
  mirrorAcrossLongAxis,
  moduleSteeringAngles,
  moveChoreoWaypoint,
  parseGhostAuto,
  parseRobotProfile,
  parseTraj,
  reparameterize,
  resetToOriginal,
  REBUILT_2026,
  serializeSession,
} from '../src';
import type { Trajectory, TrajectorySample } from '../src';
import { ParseError } from '../src/parsers/parse-error';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (relative: string): string => readFileSync(resolve(SAMPLES, relative), 'utf8');

const TRACK_WIDTH = 0.6;
const MODULES = [
  { x: 0.3, y: 0.3 },
  { x: -0.3, y: 0.3 },
  { x: -0.3, y: -0.3 },
  { x: 0.3, y: -0.3 },
];

interface DiffRow {
  t: number;
  x: number;
  y: number;
  heading: number;
  vl: number;
  vr: number;
  omega: number;
  al: number;
  ar: number;
  alpha: number;
  fl: number;
  fr: number;
}

function straightDiffRoot(options: {
  heading?: number;
  vl?: number;
  vr?: number;
  count?: number;
  dt?: number;
  version?: unknown;
  sampleType?: unknown;
  snapshot?: 'two' | 'empty' | 'one' | 'absent';
  name?: string;
} = {}): { name: string; version: unknown; snapshot?: { waypoints: { x: number; y: number; heading: number }[] }; trajectory: Record<string, unknown>; events: unknown[] } {
  const heading = options.heading ?? 0;
  const vl = options.vl ?? 1;
  const vr = options.vr ?? 1;
  const count = options.count ?? 29;
  const dt = options.dt ?? 0.05;
  const rows: DiffRow[] = Array.from({ length: count }, (_, i) => {
    const t = i * dt;
    return {
      t,
      x: 2 + vl * Math.cos(heading) * t,
      y: 2 + vr * Math.sin(heading) * t,
      heading,
      vl,
      vr,
      omega: (vr - vl) / TRACK_WIDTH,
      al: 0,
      ar: 0,
      alpha: 0,
      fl: 0,
      fr: 0,
    };
  });
  // Keep pose and body speed kinematically honest for straight rows: x advances by v·cosθ, y by v·sinθ.
  const v = (vl + vr) / 2;
  rows.forEach((row, i) => {
    row.x = 2 + v * Math.cos(heading) * row.t;
    row.y = 2 + v * Math.sin(heading) * row.t;
  });
  const endX = 2 + v * Math.cos(heading) * (count - 1) * dt;
  const endY = 2 + v * Math.sin(heading) * (count - 1) * dt;
  const trajectory: Record<string, unknown> = {
    waypoints: [0, (count - 1) * dt],
    samples: rows,
    splits: [],
    config: { differentialTrackWidth: TRACK_WIDTH, mass: 50, cof: 1, bumper: { front: 0.35, side: 0.3, back: 0.35 } },
  };
  if (options.sampleType !== undefined) trajectory.sampleType = options.sampleType;
  const root: ReturnType<typeof straightDiffRoot> = {
    name: options.name ?? 'diff-straight',
    version: options.version ?? 3,
    trajectory,
    events: [],
  };
  const mode = options.snapshot ?? 'two';
  if (mode === 'two') {
    root.snapshot = { waypoints: [{ x: 2, y: 2, heading }, { x: endX, y: endY, heading }] };
  } else if (mode === 'empty') {
    root.snapshot = { waypoints: [] };
  } else if (mode === 'one') {
    root.snapshot = { waypoints: [{ x: 2, y: 2, heading }] };
  }
  return root;
}

function turningDiffRoot(snapshot: 'two' | 'absent' = 'two'): Record<string, unknown> {
  const dt = 0.05;
  const count = 41;
  const curvature = 0.5;
  const accel = 2.4;
  const topSpeed = 1.8;
  const speedAt = (t: number): number => Math.min(topSpeed, accel * t);
  const rows: DiffRow[] = [];
  let x = 1;
  let y = 1;
  let heading = 0.3;
  for (let index = 0; index < count; index++) {
    const t = index * dt;
    const v = speedAt(t);
    const omega = curvature * v;
    const half = (omega * TRACK_WIDTH) / 2;
    rows.push({ t, x, y, heading, vl: v - half, vr: v + half, omega, al: 0, ar: 0, alpha: 0, fl: 0, fr: 0 });
    const subDt = dt / 100;
    for (let k = 0; k < 100; k++) {
      const vMid = speedAt(t + (k + 0.5) * subDt);
      const omegaMid = curvature * vMid;
      const hMid = heading + omegaMid * 0.5 * subDt;
      x += vMid * Math.cos(hMid) * subDt;
      y += vMid * Math.sin(hMid) * subDt;
      heading += omegaMid * subDt;
    }
  }
  const root: Record<string, unknown> = {
    name: 'Turning differential',
    version: 3,
    trajectory: { sampleType: 'Differential', config: { differentialTrackWidth: TRACK_WIDTH }, waypoints: [0, (count - 1) * dt], samples: rows, splits: [] },
    events: [],
  };
  if (snapshot === 'two') {
    root.snapshot = { waypoints: [{ x: 1, y: 1, heading: 0.3 }, { x: 3, y: 1, heading: Math.PI / 2 }] };
  }
  return root;
}

const refusal = (run: () => unknown): Error => {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(ParseError);
  return caught as Error;
};

const sessionRoundtrip = (traj: Trajectory): Trajectory =>
  deserializeSession(serializeSession([makeSession(traj)], REBUILT_2026.id)).robots[0]!.trajectory;

describe('#485 differential Choreo in-memory vx/vy is field-frame velocity', () => {
  it.each([
    ['heading π/2 forward 1 m/s', Math.PI / 2, 1, 1],
    ['heading π/2 reverse −1 m/s', Math.PI / 2, -1, -1],
    ['heading π/3 straight along heading', Math.PI / 3, 1.8, 1.8],
    ['heading −3π/4 reverse along heading', -3 * Math.PI / 4, -1.25, -1.25],
  ] as const)('%s: samples carry v·(cosθ, sinθ), not the robot-frame (v, 0)', (_label, heading, vl, vr) => {
    const v = (vl + vr) / 2;
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading, vl, vr })), 'straight.traj');
    expect(traj.samples).toHaveLength(29);
    for (const s of traj.samples) {
      expect(s.vx).toBeCloseTo(v * Math.cos(heading), 12);
      expect(s.vy).toBeCloseTo(v * Math.sin(heading), 12);
      // Transforming field velocity back to the robot frame returns (v, 0).
      expect(s.vx * Math.cos(s.heading) + s.vy * Math.sin(s.heading)).toBeCloseTo(v, 12);
      expect(-s.vx * Math.sin(s.heading) + s.vy * Math.cos(s.heading)).toBeCloseTo(0, 12);
    }
  });

  it('heading 0 stays bit-exactly (v, 0) including reversing (no −0 for strict equality)', () => {
    const fwd = parseTraj(JSON.stringify(straightDiffRoot({ heading: 0, vl: 2, vr: 2 })), 'fwd.traj');
    for (const s of fwd.samples) {
      expect(s.vx).toBe(2);
      expect(s.vy).toBe(0);
    }
    const rev = parseTraj(JSON.stringify(straightDiffRoot({ heading: 0, vl: -2, vr: -2 })), 'rev.traj');
    for (const s of rev.samples) {
      expect(s.vx).toBe(-2);
      expect(s.vy).toBe(0);
      expect(Object.is(s.vx, -0)).toBe(false);
      expect(Object.is(s.vy, -0)).toBe(false);
    }
  });

  it('uses exact bit-identical formula v=(vl+vr)/2, vx=v*cos(heading), vy=v*sin(heading) for turning rows', () => {
    const root = straightDiffRoot({ heading: Math.PI / 3, vl: 1.1, vr: 2.3 });
    root.trajectory.samples = (root.trajectory.samples as DiffRow[]).map((row, i) => ({
      ...row,
      heading: Math.PI / 3 + i * 0.02,
    }));
    const traj = parseTraj(JSON.stringify(root), 'turn-formula.traj');
    const sourceRows = root.trajectory.samples as DiffRow[];
    sourceRows.forEach((row, i) => {
      const v = (row.vl + row.vr) / 2;
      const fx = v * Math.cos(row.heading);
      const fy = v * Math.sin(row.heading);
      expect(traj.samples[i]!.vx).toBe(fx === 0 ? 0 : fx);
      expect(traj.samples[i]!.vy).toBe(fy === 0 ? 0 : fy);
      expect(traj.samples[i]!.omega).toBe(row.omega);
    });
  });

  it('moduleSteeringAngles: a diff robot facing π/2 and driving along +y points modules at 0 (straight), not −π/2', () => {
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 })), 'plus-y.traj');
    const s = traj.samples[10]!;
    expect(s.heading).toBe(Math.PI / 2);
    const angles = moduleSteeringAngles(s, MODULES);
    for (const angle of angles) {
      expect(angle).not.toBeNull();
      expect(angle!).toBeCloseTo(0, 12);
    }
  });

  it('moduleSteeringAngles: steering while turning differs from straight and matches v + ω × r kinematics', () => {
    const root = straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 });
    root.trajectory.samples = (root.trajectory.samples as DiffRow[]).map((row) => ({ ...row, omega: 0.8 }));
    const s = parseTraj(JSON.stringify(root), 'spin.traj').samples[10]!;
    const angles = moduleSteeringAngles(s, MODULES)!;
    // v_robot = (1, 0); for each module m: px = 1 − ω·m.y, py = ω·m.x in robot frame.
    MODULES.forEach((m, i) => {
      expect(angles[i]).toBeCloseTo(Math.atan2(0.8 * m.x, 1 - 0.8 * m.y), 12);
    });
  });

  it('flipTrajectoryForTeam (180°): heading becomes −π/2 and velocity (0, −1), matching flipped pose deltas; involution holds', () => {
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 })), 'plus-y.traj');
    const flipped = flipTrajectoryForTeam(traj, REBUILT_2026);
    flipped.samples.forEach((s, i) => {
      expect(s.heading).toBe(-Math.PI / 2);
      expect(s.vx).toBeCloseTo(0, 12);
      expect(s.vy).toBe(-1);
      if (i + 1 < flipped.samples.length) {
        const n = flipped.samples[i + 1]!;
        expect((n.x - s.x) / (n.t - s.t)).toBeCloseTo(s.vx, 11);
        expect((n.y - s.y) / (n.t - s.t)).toBeCloseTo(s.vy, 11);
      }
    });
    const twice = flipTrajectoryForTeam(flipped, REBUILT_2026);
    twice.samples.forEach((s, i) => {
      expect(s.vx).toBeCloseTo(traj.samples[i]!.vx, 12);
      expect(s.vy).toBe(traj.samples[i]!.vy);
    });
  });

  it('mirrorAcrossLongAxis and applyAllianceChange: mirrored/flipped field velocity is (0, −1) at heading −π/2, matching pose deltas', () => {
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 })), 'plus-y.traj');
    for (const copy of [mirrorAcrossLongAxis(traj, REBUILT_2026), applyAllianceChange(traj, 'red', REBUILT_2026)]) {
      copy.samples.forEach((s, i) => {
        expect(s.heading).toBe(-Math.PI / 2);
        expect(s.vx).toBeCloseTo(0, 12);
        expect(s.vy).toBe(-1);
        if (i + 1 < copy.samples.length) {
          const n = copy.samples[i + 1]!;
          expect((n.x - s.x) / (n.t - s.t)).toBeCloseTo(s.vx, 11);
          expect((n.y - s.y) / (n.t - s.t)).toBeCloseTo(s.vy, 11);
        }
      });
    }
  });

  it('plan-vs-log: a +y straight differential plan compared with its real field-velocity log has 0 velocity error (was √2)', () => {
    const plan = parseTraj(JSON.stringify(straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 })), 'plan.traj');
    const rows = JSON.parse(JSON.stringify(straightDiffRoot({ heading: Math.PI / 2, vl: 1, vr: 1 }))).trajectory.samples as DiffRow[];
    const logSamples: TrajectorySample[] = rows.map((r) => ({
      t: r.t,
      x: r.x,
      y: r.y,
      heading: r.heading,
      vx: 0,
      vy: 1,
      omega: 0,
    }));
    const log: Trajectory = { ...plan, id: 'log', source: 'wpilog', samples: logSamples, editable: undefined, moduleLocations: [] };
    const res = comparePlanVsLog(plan, log, { stepS: 0.02 });
    expect(res.compared).toBe(true);
    expect(res.velocityError.meanDiffMps!).toBeLessThan(1e-12);
    expect(res.velocityError.rmsDiffMps!).toBeLessThan(1e-12);
    expect(res.velocityError.maxDiffMps!).toBeLessThan(1e-12);
  });

  it('plan-vs-log: turning differential (vl ≠ vr, non-zero heading) compared with matching log has 0 velocity error', () => {
    const text = JSON.stringify(turningDiffRoot());
    const plan = parseTraj(text, 'plan-turn.traj');
    const rows = (JSON.parse(text) as { trajectory: { samples: DiffRow[] } }).trajectory.samples;
    const logSamples: TrajectorySample[] = rows.map((r) => {
      const v = (r.vl + r.vr) / 2;
      return { t: r.t, x: r.x, y: r.y, heading: r.heading, vx: v * Math.cos(r.heading), vy: v * Math.sin(r.heading), omega: r.omega };
    });
    const log: Trajectory = { ...plan, id: 'log-turn', source: 'wpilog', samples: logSamples, editable: undefined, moduleLocations: [] };
    const res = comparePlanVsLog(plan, log, { stepS: 0.01 });
    expect(res.velocityError.maxDiffMps!).toBeLessThan(1e-12);
  });

  it('field-frame samples survive a session save and reopen bit-for-bit', () => {
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading: -3 * Math.PI / 4, vl: 1.1, vr: 2.3 })), 's.traj');
    const restored = sessionRoundtrip(traj);
    expect(restored.samples).toEqual(traj.samples);
  });
});

describe('#485 exportTraj #474 wheel-speed fidelity keeps working with field-frame memory vx/vy', () => {
  it('turning differential (heading ≠ 0, vl ≠ vr): exportTraj writes original rows verbatim, two rounds byte-identical', () => {
    const root = turningDiffRoot();
    const originalRows = (root.trajectory as { samples: DiffRow[] }).samples;
    const traj = parseTraj(JSON.stringify(root), 'turning.traj');
    const once = exportTraj(traj);
    expect((JSON.parse(once) as { trajectory: { samples: unknown } }).trajectory.samples).toStrictEqual(originalRows);
    const back = parseTraj(once, 'turning.traj');
    expect(back.samples).toEqual(traj.samples);
    expect(exportTraj(back)).toBe(once);
  });

  it('assertStillOriginalRows still refuses edited, mirrored and flipped copies, and resetToOriginal restores byte-identical export', () => {
    const traj = parseTraj(JSON.stringify(turningDiffRoot()), 'turning.traj');
    const edited = reparameterize(moveChoreoWaypoint(traj, 1, { x: 5.5, y: 0.5 }));
    expect(refusal(() => exportTraj(edited)).message).toContain('edited after import');
    for (const transformed of [
      mirrorAcrossLongAxis(traj, REBUILT_2026),
      applyAllianceChange(traj, 'red', REBUILT_2026),
      flipTrajectoryForTeam(traj, REBUILT_2026),
    ]) {
      expect(refusal(() => exportTraj(transformed)).message).toContain('no longer match the original file rows');
    }
    expect(exportTraj(resetToOriginal(edited))).toBe(exportTraj(traj));
  });

  it('assertStillOriginalRows checks field-frame vx and vy derived from row vl/vr/heading: tampering either is caught by field name', () => {
    const traj = parseTraj(JSON.stringify(straightDiffRoot({ heading: Math.PI / 3, vl: 1.2, vr: 1.8 })), 'tilt.traj');
    const at = (index: number, change: Partial<Trajectory['samples'][number]>): Trajectory => ({
      ...traj,
      samples: traj.samples.map((s, i) => (i === index ? { ...s, ...change } : s)),
    });
    // Pristine tilted sample has non-zero vx and vy and exports fine.
    expect(traj.samples[5]!.vy).not.toBe(0);
    expect(exportTraj(traj)).toBeTruthy();
    expect(refusal(() => exportTraj(at(5, { vx: traj.samples[5]!.vx + 1e-6 }))).message).toContain('samples[5] (sample #6): vx differs');
    expect(refusal(() => exportTraj(at(5, { vy: 0 }))).message).toContain('samples[5] (sample #6): vy differs');
  });

  it('exportTraj session roundtrip of turning differential stays byte-identical', () => {
    const traj = parseTraj(JSON.stringify(turningDiffRoot()), 'turning.traj');
    expect(exportTraj(sessionRoundtrip(traj))).toBe(exportTraj(traj));
  });
});

describe('#480 residual: differential .traj without snapshot or with <2 waypoints keeps its drive and exports as differential', () => {
  interface GhostOut {
    version: string;
    name: string;
    holonomic: boolean;
    moduleLocations: { x: number; y: number }[];
    states: { t: number; x: number; y: number; rotation: number; vx: number; vy: number; omega: number }[];
  }
  const ghost = (traj: Trajectory): GhostOut => JSON.parse(exportGhostAuto(traj)) as GhostOut;
  const diffFileRoot = (): Record<string, unknown> & { snapshot?: { waypoints: unknown[] } } =>
    JSON.parse(read('traj/v3_differential.traj')) as Record<string, unknown> & { snapshot?: { waypoints: unknown[] } };

  function expectDifferentialGhost(out: GhostOut, samples: readonly TrajectorySample[], rows: readonly DiffRow[]): void {
    expect(out.holonomic).toBe(false);
    expect(out.moduleLocations).toEqual([]);
    expect(out.states).toHaveLength(samples.length);
    out.states.forEach((state, i) => {
      expect(Object.keys(state).sort()).toEqual(['omega', 'rotation', 't', 'vx', 'vy', 'x', 'y']);
      expect(state.t).toBe(rows[i]!.t);
      expect(state.x).toBe(rows[i]!.x);
      expect(state.y).toBe(rows[i]!.y);
      expect(state.rotation).toBe(rows[i]!.heading);
      expect(state.omega).toBe(rows[i]!.omega);
      // Exactly in-memory field-frame vx/vy — never rotated a second time.
      expect(state.vx).toBe(samples[i]!.vx);
      expect(state.vy).toBe(samples[i]!.vy);
      const v = (rows[i]!.vl + rows[i]!.vr) / 2;
      expect(state.vx).toBeCloseTo(v * Math.cos(rows[i]!.heading), 12);
      expect(state.vy).toBeCloseTo(v * Math.sin(rows[i]!.heading), 12);
    });
  }

  function expectSecondExportNoRotation(first: Trajectory, firstText: string): void {
    const reparsed = parseGhostAuto(firstText, 'roundtrip.ghostauto');
    expect(reparsed.holonomic).toBe(false);
    const second = ghost(reparsed);
    expect(second.holonomic).toBe(false);
    expect(second.moduleLocations).toEqual([]);
    expect(second.states).toEqual((JSON.parse(firstText) as GhostOut).states);
    expect(exportGhostAuto(reparsed)).toBe(firstText);
    void first;
  }

  it.each(['absent', 'empty', 'one', 'null'] as const)(
    'v3_differential.traj with snapshot %s: parseTraj keeps holonomic false, session roundtrip preserves it, exportGhostAuto writes holonomic false + [] + exact field speeds',
    (mode) => {
      const root = diffFileRoot();
      if (mode === 'absent') delete root.snapshot;
      else if (mode === 'empty') root.snapshot = { waypoints: [] };
      else if (mode === 'one') root.snapshot = { waypoints: [root.snapshot!.waypoints[0]] };
      else root.snapshot = null as unknown as { waypoints: unknown[] };
      const rows = (root.trajectory as { samples: DiffRow[] }).samples;

      const traj = parseTraj(JSON.stringify(root), 'v3_differential.traj');
      expect(traj.samples).toHaveLength(29);
      expect(traj.editable).toBeUndefined();
      expect(traj.holonomic).toBe(false);

      // exportTraj still refuses per #474 and points to .ghostauto; that target now writes a differential robot.
      expect(refusal(() => exportTraj(traj)).message).toContain('export as .path or .ghostauto');

      const restored = sessionRoundtrip(traj);
      expect(restored.holonomic).toBe(false);
      expect(restored.editable).toBeUndefined();
      expect(restored.samples).toEqual(traj.samples);
      expect(exportGhostAuto(restored)).toBe(exportGhostAuto(traj));

      for (const t of [traj, restored]) {
        const text = exportGhostAuto(t);
        expectDifferentialGhost(ghost(t), t.samples, rows);
        expect(JSON.parse(text).moduleLocations).toEqual([]);
        expectSecondExportNoRotation(t, text);
      }
    },
  );

  it.each([
    ['heading π/2, vl=vr=1 forward', Math.PI / 2, 1, 1, 'absent'],
    ['heading π/2, vl=vr=1 forward, waypoints=[]', Math.PI / 2, 1, 1, 'empty'],
    ['heading π/2, vl=vr=-1 reverse, 1 waypoint', Math.PI / 2, -1, -1, 'one'],
    ['heading π/3, vl=1.2, vr=2.4 turning, waypoints=[]', Math.PI / 3, 1.2, 2.4, 'empty'],
    ['heading −3π/4, vl=vr=1.5 forward, absent snapshot', -3 * Math.PI / 4, 1.5, 1.5, 'absent'],
  ] as const)('non-zero heading differential without ≥2 waypoints (%s): exact field-frame (v·cosθ, v·sinθ), never robot-frame or holonomic', (_label, heading, vl, vr, mode) => {
    const root = straightDiffRoot({ heading, vl, vr, snapshot: mode });
    const rows = root.trajectory.samples as DiffRow[];
    const traj = parseTraj(JSON.stringify(root), 'angled-nosnap.traj');
    expect(traj.holonomic).toBe(false);

    for (const t of [traj, sessionRoundtrip(traj)]) {
      expect(t.holonomic).toBe(false);
      const text = exportGhostAuto(t);
      expectDifferentialGhost(ghost(t), t.samples, rows);
      expectSecondExportNoRotation(t, text);
      if (heading === Math.PI / 2 && vl === 1) {
        for (const st of ghost(t).states) {
          expect(st.vx).toBeCloseTo(0, 12);
          expect(st.vy).toBeCloseTo(1, 12);
          expect(Math.abs(st.vx)).toBeLessThan(1e-12);
        }
      }
    }
  });

  it.each([0, 'v2025.0.0'] as const)(
    'readable legacy version %j differential WITH omega (explicit sampleType or vl/vr-inferred, no snapshot or empty waypoints): drive survives session and exports holonomic false',
    (version) => {
      for (const sampleType of ['Differential', undefined]) {
        for (const snapshotMode of ['absent', 'empty', 'one'] as const) {
          const root = straightDiffRoot({ heading: -3 * Math.PI / 4, vl: 1.25, vr: 1.25, version, sampleType, snapshot: snapshotMode });
          const rows = root.trajectory.samples as DiffRow[];
          const traj = parseTraj(JSON.stringify(root), `legacy-${String(version)}.traj`);
          expect(traj.holonomic).toBe(false);
          expect(traj.samples).toHaveLength(rows.length);
          if (sampleType === undefined) {
            expect(traj.warnings.filter((w) => w.includes('drive type read as Differential'))).toHaveLength(1);
          }

          const restored = sessionRoundtrip(traj);
          expect(restored.holonomic).toBe(false);
          expect(restored.samples).toEqual(traj.samples);

          for (const t of [traj, restored]) {
            const text = exportGhostAuto(t);
            expectDifferentialGhost(ghost(t), t.samples, rows);
            expectSecondExportNoRotation(t, text);
          }
        }
      }
    },
  );

  it('turning differential (vl ≠ vr) without snapshot: in-memory field vx/vy and .ghostauto states both equal v·(cosθ, sinθ) row by row', () => {
    const traj = parseTraj(JSON.stringify(turningDiffRoot('absent')), 'turning-nosnap.traj');
    expect(traj.editable).toBeUndefined();
    expect(traj.holonomic).toBe(false);
    const rows = (turningDiffRoot('absent').trajectory as { samples: DiffRow[] }).samples;
    for (const t of [traj, sessionRoundtrip(traj)]) {
      const out = ghost(t);
      expectDifferentialGhost(out, t.samples, rows);
      expectSecondExportNoRotation(t, exportGhostAuto(t));
    }
  });

  it('swerve .traj files keep holonomic omitted (undefined), including without snapshot; exportGhostAuto still writes holonomic true with modules', () => {
    for (const file of ['v0_swerve.traj', 'v1_swerve.traj', 'v2_swerve.traj', 'v2025.0.0_swerve.traj', 'v3_swerve.traj', 'swerve_test.traj']) {
      for (const stripSnapshot of [false, true]) {
        const root = JSON.parse(read(`traj/${file}`)) as Record<string, unknown>;
        if (stripSnapshot) delete root.snapshot;
        const traj = parseTraj(JSON.stringify(root), file);
        expect('holonomic' in traj).toBe(false);
        expect(traj.holonomic).toBeUndefined();
        expect(sessionRoundtrip(traj).holonomic).toBeUndefined();
        const out = ghost(traj);
        expect(out.holonomic).toBe(true);
        expect(out.moduleLocations).toEqual(traj.moduleLocations);
      }
    }
  });

  it('#478 contracts unchanged: legacy 0 / "v2025.0.0" without omega still not-yet-supported (with or without snapshot), 8 damage classes still unrecognized-format', () => {
    const legacyRow = (t: number, x: number): Record<string, unknown> => ({ t, x, y: 1, heading: 0, vl: 1, vr: 1, al: 0, ar: 0, fl: 10, fr: 10 });
    const legacyBase = (version: unknown, snapshot: 'two' | 'absent'): Record<string, unknown> => ({
      name: 'legacy',
      version,
      ...(snapshot === 'two' ? { snapshot: { waypoints: [{ x: 0, y: 1, heading: 0 }, { x: 2, y: 1, heading: 0 }] } } : {}),
      trajectory: { samples: [legacyRow(0, 0), legacyRow(0.5, 0.5), legacyRow(1, 1.5)], waypoints: [], splits: [] },
    });
    for (const version of [0, 'v2025.0.0']) {
      for (const snapshot of ['two', 'absent'] as const) {
        let err: unknown;
        try {
          parseTraj(JSON.stringify(legacyBase(version, snapshot)), 'legacy.traj');
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(ParseError);
        expect((err as ParseError).kind).toBe('not-yet-supported');
      }
    }

    const goodRows = Array.from({ length: 3 }, (_, i) => ({
      t: i * 0.5, x: i, y: 1, heading: 0.2 * i, vl: 1, vr: 1, omega: 0.3, al: 0, ar: 0, fl: 0, fr: 0,
    }));
    const damaged = (mutate: (root: Record<string, unknown>, samples: Record<string, unknown>[]) => void): unknown => {
      const samples = structuredClone(goodRows) as unknown as Record<string, unknown>[];
      const root: Record<string, unknown> = { version: 3, trajectory: { sampleType: 'Differential', samples, waypoints: [] } };
      mutate(root, samples);
      try {
        parseTraj(JSON.stringify(root), 'damaged.traj');
        return undefined;
      } catch (e) {
        return e;
      }
    };
    const cases: [string, unknown][] = [
      ['modern v3 missing omega', damaged((_r, s) => { delete s[0]!.omega; })],
      ['legacy declaring sampleType missing omega', damaged((r, _s) => { r.version = 'v2025.0.0'; (r.trajectory as Record<string, unknown>).sampleType = 'Differential'; for (const row of _s) delete row.omega; })],
      ['only partial rows missing omega', damaged((_r, s) => { delete s[1]!.omega; })],
      ['omega null', damaged((_r, s) => { for (const row of s) row.omega = null; })],
      ['non-finite vl on later row', damaged((_r, s) => { s[2]!.vl = 'fast'; })],
      ['duplicate timestamp', damaged((_r, s) => { s[1]!.t = s[0]!.t; })],
      ['mixing vx/vy and vl/vr with sampleType omitted', damaged((r, s) => { delete (r.trajectory as Record<string, unknown>).sampleType; for (const row of s) { row.vx = 1; row.vy = 0; } })],
      ['legacy swerve missing omega', damaged((r, s) => { r.version = 0; delete (r.trajectory as Record<string, unknown>).sampleType; for (const row of s) { delete row.omega; delete row.vl; delete row.vr; row.vx = 1; row.vy = 0; } })],
    ];
    for (const [label, err] of cases) {
      expect(err, label).toBeInstanceOf(ParseError);
      expect((err as ParseError).kind, label).toBe('unrecognized-format');
    }
  });

  it('explicit holonomic conflict is still refused when Choreo file rows are present (#480 conflict contract unchanged)', () => {
    const swerveProfile = parseRobotProfile(read('choreo/choreo.chor'), 'choreo.chor')!;
    expect(swerveProfile.holonomic).toBe(true);
    const diffChorRoot = { ...JSON.parse(read('choreo/choreo.chor')), type: 'Differential' };
    const diffProfile = parseRobotProfile(JSON.stringify(diffChorRoot), 'diff.chor')!;
    expect(diffProfile.holonomic).toBe(false);

    const withSnap = parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj');
    const afterSwerveProfile = applyProfileToTrajectory(withSnap, swerveProfile);
    expect(afterSwerveProfile.holonomic).toBe(true);
    // Choreo editable.raw still declares Differential, so ghostAutoDrive refuses the contradiction.
    expect(() => exportGhostAuto(afterSwerveProfile)).toThrow(/states two different drives/);

    const afterDiffProfile = applyProfileToTrajectory(withSnap, diffProfile);
    expect(afterDiffProfile.holonomic).toBe(false);
    expect(ghost(afterDiffProfile).holonomic).toBe(false);

    const swerveTraj = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
    const swerveAfterDiff = applyProfileToTrajectory(swerveTraj, diffProfile);
    expect(swerveAfterDiff.holonomic).toBe(false);
    expect(() => exportGhostAuto(swerveAfterDiff)).toThrow(/states two different drives/);

    const swerveAfterSwerve = applyProfileToTrajectory(swerveTraj, swerveProfile);
    expect(swerveAfterSwerve.holonomic).toBe(true);
    expect(ghost(swerveAfterSwerve).holonomic).toBe(true);
  });
});

describe('#480 profile-apply.ts interaction matrix (verified; profile-apply.ts itself is outside this task and always overwrites traj.holonomic)', () => {
  const swerveProfile = parseRobotProfile(read('choreo/choreo.chor'), 'choreo.chor')!;
  const diffProfile = parseRobotProfile(
    JSON.stringify({ ...JSON.parse(read('choreo/choreo.chor')), type: 'Differential' }),
    'diff.chor',
  )!;
  const noDriveFlagProfile = { ...swerveProfile, holonomic: undefined };

  const variants = (): { name: string; traj: Trajectory }[] => [
    { name: 'diff with snapshot', traj: parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj') },
    {
      name: 'diff without snapshot',
      traj: (() => {
        const root = JSON.parse(read('traj/v3_differential.traj')) as Record<string, unknown>;
        delete root.snapshot;
        return parseTraj(JSON.stringify(root), 'v3_differential.traj');
      })(),
    },
    { name: 'swerve with snapshot', traj: parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj') },
    {
      name: 'swerve without snapshot',
      traj: (() => {
        const root = JSON.parse(read('traj/v3_swerve.traj')) as Record<string, unknown>;
        delete root.snapshot;
        return parseTraj(JSON.stringify(root), 'v3_swerve.traj');
      })(),
    },
  ];

  it('applyProfileToTrajectory unconditionally sets trajectory.holonomic = profile.holonomic (true, false, or undefined)', () => {
    for (const { traj } of variants()) {
      expect(applyProfileToTrajectory(traj, swerveProfile).holonomic).toBe(true);
      expect(applyProfileToTrajectory(traj, diffProfile).holonomic).toBe(false);
      expect(applyProfileToTrajectory(traj, noDriveFlagProfile).holonomic).toBeUndefined();
    }
  });

  it('with snapshot: Choreo file declaration still guards exportGhostAuto — conflicts refuse, missing profile flag keeps the Choreo drive', () => {
    const [diffSnap, , swerveSnap] = variants();
    expect(() => exportGhostAuto(applyProfileToTrajectory(diffSnap!.traj, swerveProfile))).toThrow(/states two different drives/);
    expect(() => exportGhostAuto(applyProfileToTrajectory(swerveSnap!.traj, diffProfile))).toThrow(/states two different drives/);
    expect(JSON.parse(exportGhostAuto(applyProfileToTrajectory(diffSnap!.traj, noDriveFlagProfile))).holonomic).toBe(false);
    expect(JSON.parse(exportGhostAuto(applyProfileToTrajectory(swerveSnap!.traj, noDriveFlagProfile))).holonomic).toBe(true);
  });

  it('without snapshot: no editable.raw remains, so exportGhostAuto follows the applied profile flag after explicit profile application (plain parse/session never overwrites it)', () => {
    const [, diffNoSnap, , swerveNoSnap] = variants();
    // Plain session roundtrip without a profile keeps drive identity for both.
    expect(JSON.parse(exportGhostAuto(sessionRoundtrip(diffNoSnap!.traj))).holonomic).toBe(false);
    expect(JSON.parse(exportGhostAuto(sessionRoundtrip(swerveNoSnap!.traj))).holonomic).toBe(true);

    // Once applyProfileToTrajectory is explicitly invoked, its overwrite decides for objects with no editable.raw:
    const diffAppliedSwerve = applyProfileToTrajectory(diffNoSnap!.traj, swerveProfile);
    expect(JSON.parse(exportGhostAuto(diffAppliedSwerve)).holonomic).toBe(true);
    const swerveAppliedDiff = applyProfileToTrajectory(swerveNoSnap!.traj, diffProfile);
    expect(JSON.parse(exportGhostAuto(swerveAppliedDiff)).holonomic).toBe(false);
    const diffAppliedNoFlag = applyProfileToTrajectory(diffNoSnap!.traj, noDriveFlagProfile);
    expect(diffAppliedNoFlag.holonomic).toBeUndefined();
    expect(JSON.parse(exportGhostAuto(diffAppliedNoFlag)).holonomic).toBe(true);
    const diffAppliedDiff = applyProfileToTrajectory(diffNoSnap!.traj, diffProfile);
    expect(JSON.parse(exportGhostAuto(diffAppliedDiff)).holonomic).toBe(false);
  });
});
