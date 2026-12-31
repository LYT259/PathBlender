/**
 * `.ghostauto` export states the drive its source states (#480).
 *
 * The fork's format carries `holonomic` (lib/auto/ghost_auto.dart: written
 * as held, defaulted to true on read) and `moduleLocations` — Swerve module
 * positions; its renderer draws modules only for a holonomic ghost that has
 * module states, and otherwise just the bumper. `exportGhostAuto` used to
 * write `holonomic: true` and the trajectory's module locations for every
 * source, so a differential Choreo file came out as a Swerve robot.
 *
 * The drive is read from what the source states — an explicit
 * `Trajectory.holonomic` (a profile, a differential `.traj` from `parseTraj`,
 * or a `.ghostauto` that said so), else the Choreo file's `sampleType` or row
 * shape — never from `vy === 0`. The fork's states are field-frame chassis
 * speeds (`fieldSpeeds`), and since #485 in-memory `vx`/`vy` are already
 * field-frame for differential Choreo imports too, so they are written as
 * held — never rotated a second time. Edited Choreo differential copies
 * (whose poses/headings were remapped without recomputing velocities) are
 * still refused; mirrored/flipped copies carry correctly transformed
 * field-frame velocities and are written. Every claim below is checked on
 * the written JSON (or the refusal), read against the source file, not
 * through the parsers.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  adjustedName,
  applyAllianceChange,
  deserializeSession,
  exportGhostAuto,
  makeSession,
  mirrorAcrossLongAxis,
  moveChoreoWaypoint,
  ParseError,
  REBUILT_2026,
  reparameterize,
  serializeSession,
} from '../src';
import type { Trajectory } from '../src';
import { parseGhostAuto } from '../src/parsers/ghostauto';
import { parseTraj } from '../src/parsers/traj';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (relative: string): string => readFileSync(resolve(SAMPLES, relative), 'utf8');

/** A written `.ghostauto`, as far as these tests read it. */
interface GhostJson {
  version: string;
  name: string;
  teamName: string;
  holonomic: boolean;
  moduleLocations: { x: number; y: number }[];
  states: Record<string, unknown>[];
}
const written = (traj: Trajectory): GhostJson => JSON.parse(exportGhostAuto(traj)) as GhostJson;

/** A differential row of samples/traj/v3_differential.traj. */
interface DifferentialRow {
  t: number;
  x: number;
  y: number;
  heading: number;
  vl: number;
  vr: number;
  omega: number;
}
const DIFFERENTIAL = 'traj/v3_differential.traj';
const differentialFileRows = (): DifferentialRow[] =>
  (JSON.parse(read(DIFFERENTIAL)) as { trajectory: { samples: DifferentialRow[] } }).trajectory.samples;
const differential = (): Trajectory => parseTraj(read(DIFFERENTIAL), 'v3_differential.traj');

/** Run an export that must refuse; returns the Error so each case names what it must carry. */
function refusal(run: () => unknown): Error {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(ParseError);
  return caught as Error;
}

/**
 * A differential export (a test fixture, not a real team file) that drives
 * straight along the field's +y axis while facing it: heading stays π/2,
 * x stays 1, y grows with the speed, and vl = vr = v with ω = 0 — a plan a
 * differential drive executes exactly. Its rows carry omega, so it imports
 * (this is not the #478 legacy shape). The point is the frame: the chassis
 * speed is along the heading, so the field velocity is (0, v), not (v, 0).
 */
function facingPlusY(speed: number, rowCount = 5, dt = 0.2): string {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    t: i * dt,
    x: 1,
    y: 1 + speed * i * dt,
    heading: Math.PI / 2,
    vl: speed,
    vr: speed,
    omega: 0,
    al: 0,
    ar: 0,
    alpha: 0,
    fl: 0,
    fr: 0,
  }));
  return JSON.stringify({
    name: 'Facing plus y',
    version: 3,
    snapshot: { waypoints: [{ x: 1, y: 1, heading: Math.PI / 2 }, { x: 1, y: 1 + speed * (rowCount - 1) * dt, heading: Math.PI / 2 }] },
    trajectory: { sampleType: 'Differential', waypoints: [0, (rowCount - 1) * dt], samples: rows, splits: [] },
    events: [],
  });
}

describe('.ghostauto export states the drive the source states (#480)', () => {
  it('v3_differential.traj: holonomic false, no module locations, and states that are the file rows read as chassis speeds', () => {
    const out = written(differential());
    const rows = differentialFileRows();

    expect(out.holonomic).toBe(false);
    expect(out.moduleLocations).toEqual([]);
    expect(out.states).toHaveLength(rows.length);
    out.states.forEach((state, i) => {
      // Exactly the state fields the fork writes; no Swerve module states.
      expect(Object.keys(state).sort()).toEqual(['omega', 'rotation', 't', 'vx', 'vy', 'x', 'y']);
      expect(state.t).toBe(rows[i]!.t);
      expect(state.x).toBe(rows[i]!.x);
      expect(state.y).toBe(rows[i]!.y);
      expect(state.rotation).toBe(rows[i]!.heading);
      expect(state.vx).toBe((rows[i]!.vl + rows[i]!.vr) / 2);
      expect(state.vy).toBe(0);
      expect(state.omega).toBe(rows[i]!.omega);
    });
    // The rest of the file is as it always was.
    expect(out.version).toBe('1.0');
    expect(out.name).toBe('differential-adjusted');
  });

  it('v3_differential.traj: the 29 state times are the file\'s own — no rounding, no merged timestamps', () => {
    const ts = written(differential()).states.map((state) => state.t);
    expect(ts).toHaveLength(29);
    expect(ts).toEqual(differentialFileRows().map((row) => row.t));
    expect(new Set(ts).size).toBe(29);
  });

  it.each([
    ['facing +y at +1 m/s', 1, [0, 1]],
    ['facing +y while reversing at −1 m/s', -1, [0, -1]],
  ] as const)('a differential export %s writes field-frame speeds along ±y, not the body-frame (v, 0)', (_case, speed, fieldV) => {
    const out = written(parseTraj(facingPlusY(speed), 'facing.traj'));
    expect(out.holonomic).toBe(false);
    expect(out.moduleLocations).toEqual([]);
    const moving = out.states.slice(1);
    expect(moving.length).toBeGreaterThan(0);
    for (const state of moving) {
      expect(state.vx).toBeCloseTo(fieldV[0], 12);
      expect(state.vy).toBeCloseTo(fieldV[1], 12);
      expect(state.rotation).toBe(Math.PI / 2);
      expect(state.omega).toBe(0);
    }
    // Direction-sensitive: the speed points where the poses go (+y or −y),
    // which the body-frame (v, 0) would have put on the x axis instead.
    const ys = out.states.map((state) => state.y as number);
    expect(ys.at(-1)! - ys[0]!).toBeCloseTo(speed * 0.8, 12);
    expect(out.states.every((state) => state.x === 1)).toBe(true);
  });

  it('survives a session save and reopen: the restored trajectory keeps holonomic false and exports the byte-identical file', () => {
    const traj = differential();
    expect(traj.holonomic).toBe(false);
    const restored = deserializeSession(serializeSession([makeSession(traj)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.holonomic).toBe(false);
    expect(exportGhostAuto(restored)).toBe(exportGhostAuto(traj));
    expect(written(restored).holonomic).toBe(false);
  });

  describe('vy === 0 never decides the drive', () => {
    it('a Swerve file driving straight (vy = 0 on every row) is still written as holonomic', () => {
      const root = JSON.parse(read('traj/v3_swerve.traj')) as { trajectory: { samples: Record<string, unknown>[] } };
      root.trajectory.samples = root.trajectory.samples.map((row) => ({ ...row, vy: 0 }));
      const traj = parseTraj(JSON.stringify(root), 'straight_swerve.traj');
      expect(traj.samples.every((sample) => sample.vy === 0)).toBe(true);

      const out = written(traj);
      expect(out.holonomic).toBe(true);
      expect(out.moduleLocations).toHaveLength(4);
      expect(out.states.every((state) => state.vy === 0)).toBe(true);
    });

    it.each([
      ['v3_swerve.traj (declared Swerve, config modules)', 'traj/v3_swerve.traj'],
      ['v2025.0.0_swerve.traj (no sampleType: Swerve read from its vx/vy rows, no modules)', 'traj/v2025.0.0_swerve.traj'],
    ])('%s: holonomic true with the module locations the file carried', (_case, file) => {
      const traj = parseTraj(read(file), file.split('/').at(-1)!);
      const out = written(traj);
      expect(out.holonomic).toBe(true);
      expect(out.moduleLocations).toEqual(traj.moduleLocations);
    });
  });

  describe('what was written before is written still — holonomic and unknown sources', () => {
    /** The pre-#480 writer, kept here as the regression oracle for sources whose drive is not differential. */
    const legacyWriter = (traj: Trajectory): string =>
      JSON.stringify(
        {
          version: '1.0',
          name: adjustedName(traj.name),
          teamName: traj.teamName,
          bumperSize: { width: traj.geometry.lengthM, height: traj.geometry.widthM },
          bumperOffset: { x: traj.geometry.offsetX ?? 0, y: traj.geometry.offsetY ?? 0 },
          holonomic: true,
          moduleLocations: traj.moduleLocations.map((m) => ({ x: m.x, y: m.y })),
          states: traj.samples.map((s) => ({ t: s.t, x: s.x, y: s.y, rotation: s.heading, vx: s.vx, vy: s.vy, omega: s.omega })),
        },
        null,
        2,
      );

    it.each(['v0_swerve.traj', 'v1_swerve.traj', 'v2_swerve.traj', 'v2025.0.0_swerve.traj', 'v3_swerve.traj', 'swerve_test.traj'])(
      '%s: byte-identical to the pre-#480 output',
      (file) => {
        const traj = parseTraj(read(`traj/${file}`), file);
        expect(exportGhostAuto(traj)).toBe(legacyWriter(traj));
      },
    );

    it.each(['straight_run', 'side_lane', 'stop_and_score', 'out_of_bounds'])('%s.ghostauto: byte-identical to the pre-#480 output', (name) => {
      const traj = parseGhostAuto(read(`ghostauto/${name}.ghostauto`), `${name}.ghostauto`);
      expect(exportGhostAuto(traj)).toBe(legacyWriter(traj));
    });

    it('a trajectory whose drive nothing states (no profile flag, not a Choreo file) keeps the format default, holonomic true', () => {
      const { editable: _dropped, ...rest } = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
      const unknown: Trajectory = { ...rest, source: 'wpilog', editable: undefined };
      const out = written(unknown);
      expect(out.holonomic).toBe(true);
      expect(out.moduleLocations).toHaveLength(4);
    });
  });

  describe('an explicit holonomic flag', () => {
    it('agreeing with the Choreo file: false on a differential export writes the same differential file as with no flag', () => {
      const traj = differential();
      expect(exportGhostAuto({ ...traj, holonomic: false })).toBe(exportGhostAuto(traj));
      const swerve = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
      expect(exportGhostAuto({ ...swerve, holonomic: true })).toBe(exportGhostAuto(swerve));
    });

    it('false on a trajectory that is not a Choreo file: states as held (already field-frame), no module locations', () => {
      const { editable: _dropped, ...rest } = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
      const differentialByProfile: Trajectory = { ...rest, source: 'wpilog', editable: undefined, holonomic: false };
      const out = written(differentialByProfile);
      expect(out.holonomic).toBe(false);
      expect(out.moduleLocations).toEqual([]);
      expect(out.states.map((state) => [state.vx, state.vy, state.omega])).toEqual(
        differentialByProfile.samples.map((sample) => [sample.vx, sample.vy, sample.omega]),
      );
    });

    it.each([
      ['true on a differential Choreo file', (): Trajectory => ({ ...differential(), holonomic: true }), '"differential" states two different drives: the applied profile says holonomic (Swerve) while its Choreo file says differential'],
      ['false on a Swerve Choreo file', (): Trajectory => ({ ...parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj'), holonomic: false }), '"swerve" states two different drives: the applied profile says differential while its Choreo file says holonomic (Swerve)'],
    ] as const)('%s contradicts the file and is refused — nothing is written for either claim', (_case, make, message) => {
      const error = refusal(() => exportGhostAuto(make()));
      expect(error.message).toContain(message);
      expect(error.message).toContain('cannot be written truthfully for either');
      expect(error.message).toContain('correct the profile first');
    });
  });

  describe('field-frame memory velocities are written directly; edited Choreo copies are refused, transformed copies are not rotated again', () => {
    it('an edited copy (waypoint moved): refused, naming the edit — remapChoreoGeometry leaves the pre-edit vx/vy unchanged', () => {
      const edited = reparameterize(moveChoreoWaypoint(differential(), 1, { x: 5.5, y: 0.5 }));
      expect(edited.edited).toBe(true);
      const error = refusal(() => exportGhostAuto(edited));
      expect(error.message).toContain('"differential" is a differential-drive Choreo trajectory');
      expect(error.message).toContain('edited after import');
    });

    it.each([
      ['mirrored across the long axis', (traj: Trajectory) => mirrorAcrossLongAxis(traj, REBUILT_2026)],
      ['flipped for the red alliance view', (traj: Trajectory) => applyAllianceChange(traj, 'red', REBUILT_2026)],
    ] as const)('a copy that was %s: exports holonomic false and its transformed field-frame (0, −1) velocity as held, with no second rotation', (_case, transform) => {
      const copy = transform(parseTraj(facingPlusY(1), 'facing.traj'));
      const out = written(copy);
      expect(out.holonomic).toBe(false);
      expect(out.moduleLocations).toEqual([]);
      out.states.forEach((state, i) => {
        expect(state.vx).toBe(copy.samples[i]!.vx);
        expect(state.vy).toBe(copy.samples[i]!.vy);
        expect(state.vx as number).toBeCloseTo(0, 12);
        expect(state.vy as number).toBeCloseTo(-1, 12);
        expect(state.rotation).toBe(-Math.PI / 2);
      });
      // Re-importing and exporting again never rotates the field speeds again.
      const twice = written(parseGhostAuto(exportGhostAuto(copy), 'again.ghostauto'));
      expect(twice.holonomic).toBe(false);
      expect(twice.moduleLocations).toEqual([]);
      expect(twice.states).toEqual(out.states);
    });

    it('a Choreo differential trajectory without editable rows (no snapshot or editable dropped): holonomic false and exact field-frame states as held', () => {
      const { editable: _dropped, ...rest } = parseTraj(facingPlusY(1), 'facing.traj');
      expect(rest.holonomic).toBe(false);
      const out = written({ ...rest, editable: undefined });
      expect(out.holonomic).toBe(false);
      expect(out.moduleLocations).toEqual([]);
      out.states.forEach((state, i) => {
        expect(state.vx).toBe(rest.samples[i]!.vx);
        expect(state.vy).toBe(rest.samples[i]!.vy);
      });
    });

    it('exportTraj still refuses transformed copies (#474), and exportGhostAuto no longer claims missing original rows when holonomic is false', () => {
      const { editable: _dropped, ...rest } = differential();
      expect(rest.holonomic).toBe(false);
      expect(exportGhostAuto(rest)).toBeTruthy();
      expect(() => exportGhostAuto({ ...rest, edited: true })).toThrow(/edited after import/);
    });
  });
});

describe('.ghostauto import keeps the drive the file states (#480)', () => {
  const base = JSON.parse(read('ghostauto/straight_run.ghostauto')) as Record<string, unknown>;
  const variant = (holonomic: unknown): string => JSON.stringify({ ...base, holonomic });

  it('a file stating holonomic: false keeps false — on the trajectory and through a re-export', () => {
    const traj = parseGhostAuto(variant(false), 'diff.ghostauto');
    expect(traj.holonomic).toBe(false);

    const out = written(traj);
    expect(out.holonomic).toBe(false);
    expect(out.moduleLocations).toEqual([]);
    // The file's own field speeds, as held.
    const fileStates = (base.states as Record<string, number>[]).map((state) => [state.t, state.x, state.y, state.rotation, state.vx, state.vy, state.omega]);
    expect(out.states.map((state) => [state.t, state.x, state.y, state.rotation, state.vx, state.vy, state.omega])).toEqual(fileStates);
  });

  it('a file stating holonomic: true keeps true', () => {
    expect(parseGhostAuto(variant(true), 'swerve.ghostauto').holonomic).toBe(true);
  });

  it('a file with no flag (or a non-boolean one) stays unknown — not assumed, not defaulted', () => {
    const { holonomic: _dropped, ...without } = base;
    expect('holonomic' in parseGhostAuto(JSON.stringify(without), 'none.ghostauto')).toBe(false);
    expect('holonomic' in parseGhostAuto(variant('yes'), 'text.ghostauto')).toBe(false);
    expect('holonomic' in parseGhostAuto(variant(null), 'null.ghostauto')).toBe(false);
  });

  it('a differential .ghostauto keeps its drive through a session save and reopen', () => {
    const traj = parseGhostAuto(variant(false), 'diff.ghostauto');
    const restored = deserializeSession(serializeSession([makeSession(traj)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.holonomic).toBe(false);
    expect(exportGhostAuto(restored)).toBe(exportGhostAuto(traj));
  });
});
