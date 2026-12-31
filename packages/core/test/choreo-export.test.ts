/**
 * Derived-copy export precision and round trip (#471), and the differential
 * export contract (#474).
 *
 * A file PathBlender writes must reopen through its own strict parsers with
 * every sample — its time, its order and its state — intact. Real Choreo
 * exports end with samples only 0.3 µs–20 µs apart, so the old 4-decimal
 * rounding of the sample row merged them onto shared timestamps and the
 * strict-increase import rule (#446) rejected PathBlender's own file.
 *
 * A differential drive states its motion as left/right wheel speeds (vl/vr).
 * In memory the parser keeps their mean rotated by heading into field-frame
 * vx/vy (#485), not vl/vr themselves, so exportTraj writes the file's own rows
 * back — and only while the in-memory samples still are those rows. Anything
 * else (an edit, a mirror, an alliance flip) is refused rather than written
 * with wheel speeds that no longer describe the trajectory.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addChoreoWaypoint,
  applyAllianceChange,
  deserializeSession,
  exportGhostAuto,
  exportTraj,
  flipTrajectoryForTeam,
  makeSession,
  mirrorAcrossLongAxis,
  moveChoreoWaypoint,
  ParseError,
  removeChoreoWaypoint,
  reparameterize,
  resetToOriginal,
  REBUILT_2026,
  serializeSession,
} from '../src';
import type { Trajectory } from '../src';
import { parseGhostAuto } from '../src/parsers/ghostauto';
import { parseTraj } from '../src/parsers/traj';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (relative: string): string => readFileSync(resolve(SAMPLES, relative), 'utf8');

/** Real Swerve-shaped exports, one per schema version. */
const swerveExports = [
  'v0_swerve.traj',
  'v1_swerve.traj',
  'v2_swerve.traj',
  'v2025.0.0_swerve.traj',
  'v3_swerve.traj',
  'swerve_test.traj',
];

/** The exports that carry a middle waypoint (swerve_test.traj has two). */
const threeWaypointExports = swerveExports.filter((file) => file !== 'swerve_test.traj');

const realGhostAutos = ['straight_run', 'side_lane', 'stop_and_score', 'out_of_bounds'];

const times = (traj: Trajectory): number[] => traj.samples.map((s) => s.t);
const adjacentDuplicates = (ts: readonly number[]): number =>
  ts.reduce((count, t, i) => count + (i > 0 && t === ts[i - 1] ? 1 : 0), 0);

/** A written `.traj` sample row, as far as these tests read it. */
interface SampleRow {
  t: number;
  ax: number;
  ay: number;
  alpha: number;
}
const dynamicsAreFinite = (rows: readonly SampleRow[]): boolean =>
  rows.every((row) => [row.ax, row.ay, row.alpha].every(Number.isFinite));

/** Run a parse that must reject; returns the ParseError so each case names what it must carry. */
function rejection(run: () => unknown): ParseError {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ParseError);
  return caught as ParseError;
}

/** A version 3 Swerve export with the given sample times, 1 mm apart along x. */
function syntheticTraj(ts: number[]): string {
  return JSON.stringify({
    name: 'Tiny intervals',
    version: 3,
    snapshot: { waypoints: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
    trajectory: {
      sampleType: 'Swerve',
      samples: ts.map((t, i) => ({ t, x: i * 0.001, y: 0, heading: 0, vx: 1, vy: 0, omega: 0 })),
      waypoints: [0, ts.at(-1)],
      splits: [],
    },
    events: [],
  });
}

describe('Choreo export keeps the sampled time base (#471)', () => {
  it.each(swerveExports)('$file: an unedited export re-imports with every sample, its order and its time intact', (file) => {
    const traj = parseTraj(read(`traj/${file}`), file);
    const json = exportTraj(traj);
    const rows = (JSON.parse(json) as { trajectory: { samples: SampleRow[] } }).trajectory.samples;

    expect(rows).toHaveLength(traj.samples.length);
    expect(adjacentDuplicates(rows.map((row) => row.t))).toBe(0);
    expect(dynamicsAreFinite(rows)).toBe(true);

    const back = parseTraj(json, file);
    expect(times(back)).toEqual(times(traj));
    back.samples.forEach((sample, i) => expect(sample).toEqual(traj.samples[i]));
    expect(back.durationS).toBe(traj.durationS);
  });

  it('writes the 5-decimal tail of v3_swerve.traj with its own timestamps instead of collapsing it onto 1.1962', () => {
    const traj = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
    const ts = times(parseTraj(exportTraj(traj), 'v3_swerve.traj'));

    expect(ts).toHaveLength(55);
    expect(ts.slice(27, 32)).toEqual([1.19616, 1.19618, 1.19619, 1.1962, 1.19622]);
    // 24 adjacent pairs used to share a timestamp, leaving 31 distinct values.
    expect(new Set(ts).size).toBe(55);
  });

  it.each(threeWaypointExports)('$file: after moving a middle waypoint the export keeps the original timing point by point and re-imports the edit', (file) => {
    const traj = parseTraj(read(`traj/${file}`), file);
    const moved = reparameterize(moveChoreoWaypoint(traj, 1, { x: 5.5, y: 0.5 }));
    const back = parseTraj(exportTraj(moved), file);

    expect(times(back)).toEqual(times(traj));
    back.samples.forEach((sample, i) => expect(sample).toEqual(moved.samples[i]));
    if (back.editable?.kind !== 'choreo') throw new Error('expected Choreo editable data');
    expect(back.editable.waypoints[1]!.x).toBe(5.5);
    expect(back.editable.waypoints[1]!.y).toBe(0.5);
  });

  it.each(swerveExports)('$file: exporting the re-imported copy again is byte-identical', (file) => {
    const traj = parseTraj(read(`traj/${file}`), file);
    const once = exportTraj(traj);
    const twice = exportTraj(parseTraj(once, file));

    expect(twice).toBe(once);
    expect(times(parseTraj(twice, file))).toEqual(times(traj));
  });

  it('writes the related time references — split times and event timestamps — exactly as the file stated them', () => {
    const root = JSON.parse(read('traj/v3_swerve.traj')) as { trajectory: { waypoints: unknown }; events: unknown };
    const out = JSON.parse(exportTraj(parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj'))) as {
      trajectory: { waypoints: unknown };
      events: unknown;
    };

    expect(out.trajectory.waypoints).toEqual(root.trajectory.waypoints);
    expect(out.events).toEqual(root.events);
  });

  it('keeps tiny positive intervals — 0.35 µs and 10 µs — strictly increasing with no epsilon added', () => {
    const ts = [0, 3.5e-7, 1e-5, 2e-5, 1];
    const traj = parseTraj(syntheticTraj(ts), 'tiny.traj');
    const json = exportTraj(traj);
    const rows = (JSON.parse(json) as { trajectory: { samples: { t: number }[] } }).trajectory.samples;

    expect(rows.map((row) => row.t)).toEqual(ts);
    expect(adjacentDuplicates(rows.map((row) => row.t))).toBe(0);
    const back = parseTraj(json, 'tiny.traj');
    expect(times(back)).toEqual(ts);
    expect(back.samples).toEqual(traj.samples);
  });

  it('still rejects a genuine duplicate or reversed time on re-import — nothing is added, dropped or merged to hide it', () => {
    const traj = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');

    const duplicated: Trajectory = {
      ...traj,
      samples: traj.samples.map((s, i) => (i === 20 ? { ...s, t: traj.samples[19]!.t } : s)),
    };
    const json = exportTraj(duplicated);
    const rows = (JSON.parse(json) as { trajectory: { samples: { t: number }[] } }).trajectory.samples;
    expect(rows).toHaveLength(55);
    expect(rows.map((row) => row.t)).toEqual(times(duplicated));
    const duplicate = rejection(() => parseTraj(json, 'v3_swerve.traj'));
    expect(duplicate.message).toContain(
      `invalid time base: samples[20] (sample #21) has t = ${traj.samples[19]!.t}, the same timestamp as samples[19] (sample #20)`,
    );

    const reversed: Trajectory = { ...traj, samples: [...traj.samples].reverse() };
    const backwards = rejection(() => parseTraj(exportTraj(reversed), 'v3_swerve.traj'));
    expect(backwards.message).toContain(
      `invalid time base: samples[1] (sample #2) has t = ${traj.samples[53]!.t}, earlier than samples[0] (sample #1) at t = ${traj.samples[54]!.t}`,
    );
  });
});

/** The repository's one real differential export — a straight run (vl === vr, ω = 0). */
const DIFFERENTIAL = 'traj/v3_differential.traj';

/** A differential sample row as that real export states it. */
interface DifferentialRow {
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

interface DifferentialRoot {
  version: unknown;
  snapshot: unknown;
  trajectory: {
    config?: Record<string, unknown>;
    sampleType?: unknown;
    waypoints: unknown;
    samples: DifferentialRow[];
    splits: unknown;
  };
  events: unknown;
}

const differentialRoot = (): DifferentialRoot => JSON.parse(read(DIFFERENTIAL)) as DifferentialRoot;
const rowsOf = (json: string): DifferentialRow[] => (JSON.parse(json) as DifferentialRoot).trajectory.samples;

/** `trajectory.config.differentialTrackWidth` of samples/traj/v3_differential.traj, metres. */
const TRACK_WIDTH = 0.5588;

/**
 * A constructed differential export that turns (a test fixture, not a real
 * team file): the robot follows a 2 m radius arc, accelerating to 1.8 m/s.
 * Wheel speeds obey the relation Choreo generates with —
 * vl = v − ω·L/2, vr = v + ω·L/2 with ω = κ·v — so vl ≠ vr and ω ≠ 0 wherever
 * it moves. Poses are integrated numerically between samples; al/ar/alpha are
 * the analytic derivatives of that relation.
 */
function turningDifferentialTraj(): string {
  const dt = 0.05;
  const substeps = 200;
  const curvature = 0.5; // 1/m
  const topSpeed = 1.8; // m/s
  const accel = 2.4; // m/s²
  const speedAt = (t: number): number => Math.min(topSpeed, accel * t);
  const accelAt = (t: number): number => (t < topSpeed / accel ? accel : 0);

  const rows: Omit<DifferentialRow, 'fl' | 'fr'>[] = [];
  let x = 1;
  let y = 1;
  let heading = 0;
  for (let index = 0; index <= 40; index++) {
    const t = index * dt;
    const v = speedAt(t);
    const a = accelAt(t);
    const omega = curvature * v;
    const half = (omega * TRACK_WIDTH) / 2;
    const halfAccel = (curvature * a * TRACK_WIDTH) / 2;
    rows.push({ t, x, y, heading, vl: v - half, vr: v + half, omega, al: a - halfAccel, ar: a + halfAccel, alpha: curvature * a });
    for (let k = 0; k < substeps; k++) {
      const vMid = speedAt(t + ((k + 0.5) * dt) / substeps);
      x += vMid * Math.cos(heading) * (dt / substeps);
      y += vMid * Math.sin(heading) * (dt / substeps);
      heading += curvature * vMid * (dt / substeps);
    }
  }
  return JSON.stringify({
    name: 'Turning differential',
    version: 3,
    snapshot: { waypoints: [{ x: 1, y: 1, heading: 0 }, { x: 3, y: 1, heading: Math.PI / 2 }], constraints: [], targetDt: dt },
    trajectory: { config: { differentialTrackWidth: TRACK_WIDTH }, sampleType: 'Differential', waypoints: [0, 2], samples: rows, splits: [] },
    events: [],
  });
}

describe('Choreo differential export keeps the true left/right wheel speeds (#474)', () => {
  const parseDifferential = (): Trajectory => parseTraj(read(DIFFERENTIAL), 'v3_differential.traj');

  /** Run an export that must refuse; returns the Error so each case names what it must carry. */
  function refusal(run: () => unknown): Error {
    let caught: unknown;
    try { run(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ParseError);
    return caught as Error;
  }

  it('v3_differential.traj (straight, vl === vr): an unedited export re-opens with every row exactly as the file stated it', () => {
    const traj = parseDifferential();
    const json = exportTraj(traj);
    const rows = rowsOf(json);
    const original = differentialRoot().trajectory.samples;

    // The rows are the file's own — wheel speeds, wheel accelerations and
    // wheel forces alike — never a vx/vy row.
    expect(rows).toStrictEqual(original);
    expect(rows.every((row) => row.vl === row.vr)).toBe(true);
    for (const field of ['vl', 'vr', 'al', 'ar', 'alpha', 'fl', 'fr']) expect(field in rows[0]!).toBe(true);
    expect(rows.some((row) => 'vx' in row || 'vy' in row)).toBe(false);

    const back = parseTraj(json, 'v3_differential.traj');
    expect(times(back)).toEqual(times(traj));
    expect(back.durationS).toBe(traj.durationS);
    back.samples.forEach((sample, i) => {
      expect(sample).toEqual(traj.samples[i]);
      // Left and right are read back with their real meaning: heading 0 maps
      // the wheel-speed mean straight to vx (0 for vy), and ω is the row's own.
      expect(sample.vx).toBe((original[i]!.vl + original[i]!.vr) / 2);
      expect(sample.vy).toBe(0);
      expect(sample.omega).toBe(original[i]!.omega);
    });
  });

  it('v3_differential.traj: keeps the exact time base of all 29 rows — no rounding, no merged timestamps', () => {
    const traj = parseDifferential();
    const rows = rowsOf(exportTraj(traj));

    expect(rows).toHaveLength(29);
    expect(rows.map((row) => row.t)).toEqual(times(traj));
    expect(adjacentDuplicates(rows.map((row) => row.t))).toBe(0);
  });

  it('v3_differential.traj: exporting the re-imported copy again is byte-identical, and so is a third round', () => {
    const once = exportTraj(parseDifferential());
    const twice = exportTraj(parseTraj(once, 'v3_differential.traj'));
    const third = exportTraj(parseTraj(twice, 'v3_differential.traj'));

    expect(twice).toBe(once);
    expect(third).toBe(once);
  });

  it('a turning differential export (vl !== vr, ω !== 0): rows verbatim, two rounds, byte-identical, same turn', () => {
    const text = turningDifferentialTraj();
    const traj = parseTraj(text, 'turning.traj');
    const moving = rowsOf(text).filter((row) => row.t > 0);
    // The fixture is an honest differential turn: left and right differ, and
    // (vr − vl)/L is the row's own ω.
    expect(moving.length).toBeGreaterThan(0);
    expect(moving.every((row) => row.vl !== row.vr && row.omega !== 0)).toBe(true);
    moving.forEach((row) => expect((row.vr - row.vl) / TRACK_WIDTH).toBeCloseTo(row.omega, 12));

    const once = exportTraj(traj);
    expect(rowsOf(once)).toStrictEqual(rowsOf(text));
    const back = parseTraj(once, 'turning.traj');
    back.samples.forEach((sample, i) => expect(sample).toEqual(traj.samples[i]));
    const twice = exportTraj(back);
    expect(twice).toBe(once);
    expect(parseTraj(twice, 'turning.traj').samples).toEqual(traj.samples);

    // Nothing was recomputed or swapped: every written pair still belongs to
    // the written ω, so left stays left and the turn keeps its direction.
    rowsOf(once).forEach((row) => expect((row.vr - row.vl) / TRACK_WIDTH).toBeCloseTo(row.omega, 12));
  });

  it.each([0, 'v2025.0.0'])('a version %j export with no sampleType (drive read from its vl/vr rows) exports those rows verbatim', (version) => {
    const root = differentialRoot();
    root.version = version;
    delete root.trajectory.sampleType;
    const traj = parseTraj(JSON.stringify(root), 'legacy.traj');
    const json = exportTraj(traj);

    // The legacy shape is left as found: no sampleType is added.
    expect(JSON.parse(json)).not.toHaveProperty('trajectory.sampleType');
    expect(rowsOf(json)).toStrictEqual(root.trajectory.samples);
    const back = parseTraj(json, 'legacy.traj');
    expect(back.samples).toEqual(traj.samples);
    expect(exportTraj(back)).toBe(json);
  });

  const withoutTrackWidth = (config: Record<string, unknown>): Record<string, unknown> => {
    const { differentialTrackWidth: _dropped, ...rest } = config;
    return rest;
  };
  it.each([
    ['a config without differentialTrackWidth', withoutTrackWidth],
    ['no config at all', (): undefined => undefined],
    ['a zero differentialTrackWidth', (config: Record<string, unknown>) => ({ ...config, differentialTrackWidth: 0 })],
    ['a negative differentialTrackWidth', (config: Record<string, unknown>) => ({ ...config, differentialTrackWidth: -0.5 })],
    ['a non-numeric differentialTrackWidth', (config: Record<string, unknown>) => ({ ...config, differentialTrackWidth: 'wide' })],
  ] as const)('needs no differentialTrackWidth — %s: the wheel speeds are the rows\', nothing is recomputed', (_case, variant) => {
    const root = differentialRoot();
    const config = variant(root.trajectory.config ?? {});
    if (config === undefined) delete root.trajectory.config;
    else root.trajectory.config = config;
    const traj = parseTraj(JSON.stringify(root), 'v3_differential.traj');
    const json = exportTraj(traj);

    expect(rowsOf(json)).toStrictEqual(differentialRoot().trajectory.samples);
    expect(parseTraj(json, 'v3_differential.traj').samples).toEqual(traj.samples);
  });

  it('survives a session round trip: the restored trajectory exports byte-identically and re-opens', () => {
    const traj = parseDifferential();
    const restored = deserializeSession(serializeSession([makeSession(traj)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.editable).toEqual(traj.editable);

    const json = exportTraj(restored);
    expect(json).toBe(exportTraj(traj));
    expect(parseTraj(json, 'v3_differential.traj').samples).toEqual(traj.samples);
  });

  it('leaves Swerve exports as they were — vx/vy rows with the rebuilt dynamics, no wheel-speed fields', () => {
    const traj = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
    const rows = (JSON.parse(exportTraj(traj)) as { trajectory: { samples: Record<string, unknown>[] } }).trajectory.samples;

    expect(Object.keys(rows[0]!).sort()).toEqual(['alpha', 'ax', 'ay', 'heading', 'omega', 't', 'vx', 'vy', 'x', 'y']);
  });

  describe('a differential trajectory that is no longer the original rows is refused — never written with the file\'s vl/vr or invented ones', () => {
    it.each([
      ['moveChoreoWaypoint', (traj: Trajectory) => reparameterize(moveChoreoWaypoint(traj, 1, { x: 5.5, y: 0.5 }))],
      ['addChoreoWaypoint', (traj: Trajectory) => reparameterize(addChoreoWaypoint(traj, 1))],
      ['removeChoreoWaypoint', (traj: Trajectory) => reparameterize(removeChoreoWaypoint(traj, 1))],
    ] as const)('%s + reparameterize: refuses, naming the sample and why the wheel speeds cannot be rewritten', (_edit, edit) => {
      const traj = parseDifferential();
      const edited = edit(traj);
      // What the remap really does: same timing and chassis speed, new poses.
      expect(edited.edited).toBe(true);
      expect(times(edited)).toEqual(times(traj));
      expect(edited.samples.map((s) => s.vx)).toEqual(traj.samples.map((s) => s.vx));
      expect(edited.samples.some((s, i) => s.x !== traj.samples[i]!.x || s.y !== traj.samples[i]!.y)).toBe(true);

      const error = refusal(() => exportTraj(edited));
      expect(error.message).toContain('"differential" is a differential-drive Choreo trajectory');
      expect(error.message).toMatch(/samples\[\d+\] \(sample #\d+\): (x|y|heading) differs/);
      expect(error.message).toContain('edited after import');
      expect(error.message).toContain('original timing');
      expect(error.message).toContain('does not run Choreo');
      expect(error.message).toContain('Reset to the original');
    });

    it('resetToOriginal makes it exportable again — byte-identical to the never-edited export', () => {
      const traj = parseDifferential();
      const edited = reparameterize(moveChoreoWaypoint(traj, 1, { x: 5.5, y: 0.5 }));
      expect(() => exportTraj(edited)).toThrow(/differential-drive/);

      const reset = resetToOriginal(edited);
      expect(reset.samples).toEqual(traj.samples);
      expect(exportTraj(reset)).toBe(exportTraj(traj));
    });

    it.each([
      ['mirrored across the long axis', (traj: Trajectory) => mirrorAcrossLongAxis(traj, REBUILT_2026), 'omega'],
      ['flipped for the red alliance view', (traj: Trajectory) => applyAllianceChange(traj, 'red', REBUILT_2026), 'x'],
      ['flipped as a red-team route', (traj: Trajectory) => flipTrajectoryForTeam(traj, REBUILT_2026), 'x'],
    ] as const)('a copy that was %s is refused: its samples are not the file rows, and the file rows are all it has', (_case, transform, firstDiffers) => {
      const text = turningDifferentialTraj();
      const traj = parseTraj(text, 'turning.traj');
      const copy = transform(traj);
      const moving = traj.samples.findIndex((s) => s.omega > 0.1);
      expect(moving).toBeGreaterThan(0);

      // Direction-sensitive: the copy is not the original — it turns the
      // other way (mirror) or is rotated onto the red wall — while the rows
      // it still carries are the untransformed originals, left on the left.
      expect(copy.edited).not.toBe(true);
      expect(copy.samples[moving]![firstDiffers]).not.toBe(traj.samples[moving]![firstDiffers]);
      if (firstDiffers === 'omega') expect(copy.samples[moving]!.omega).toBe(-traj.samples[moving]!.omega);
      if (copy.editable?.kind === 'choreo') expect((copy.editable.raw as DifferentialRoot).trajectory.samples).toStrictEqual(rowsOf(text));

      const error = refusal(() => exportTraj(copy));
      expect(error.message).toContain('"Turning differential" is a differential-drive Choreo trajectory');
      expect(error.message).toMatch(/samples\[\d+\] \(sample #\d+\): \w+ differs/);
      expect(error.message).toContain('mirrored, alliance-flipped or otherwise transformed');
      expect(error.message).toContain('Export the original');
      expect(error.message).not.toContain('edited after import');
    });

    it('refuses when samples were added or removed relative to the file rows', () => {
      const traj = parseDifferential();
      const last = traj.samples.at(-1)!;
      const grown: Trajectory = { ...traj, samples: [...traj.samples, { ...last, t: last.t + 0.02 }] };
      expect(refusal(() => exportTraj(grown)).message).toContain('the file has 29 sample rows, the trajectory has 30');
      const shrunk: Trajectory = { ...traj, samples: traj.samples.slice(0, -1) };
      expect(refusal(() => exportTraj(shrunk)).message).toContain('the file has 29 sample rows, the trajectory has 28');
    });

    it('refuses when only a velocity changed — the rows\' field-frame v·(cosθ, sinθ) and ω must equal what is in memory', () => {
      const traj = parseDifferential();
      const at = (index: number, change: Partial<Trajectory['samples'][number]>): Trajectory => ({
        ...traj,
        samples: traj.samples.map((s, i) => (i === index ? { ...s, ...change } : s)),
      });
      expect(refusal(() => exportTraj(at(7, { vx: traj.samples[7]!.vx + 0.1 }))).message).toContain('samples[7] (sample #8): vx differs');
      expect(refusal(() => exportTraj(at(9, { omega: 0.5 }))).message).toContain('samples[9] (sample #10): omega differs');
      expect(refusal(() => exportTraj(at(3, { vy: 0.2 }))).message).toContain('samples[3] (sample #4): vy differs');
    });

    it('refuses, by index and field, when the original rows it would have to write are unusable', () => {
      const traj = parseDifferential();
      const withRaw = (raw: unknown): Trajectory => ({ ...traj, editable: { ...traj.editable, raw } as Trajectory['editable'] });

      const noRows = differentialRoot() as unknown as { trajectory: Record<string, unknown> };
      delete noRows.trajectory.samples;
      expect(refusal(() => exportTraj(withRaw(noRows))).message).toContain('original sample rows are missing');

      const hole = differentialRoot();
      delete (hole.trajectory.samples[1] as Partial<DifferentialRow>).vl;
      expect(refusal(() => exportTraj(withRaw(hole))).message).toContain(
        'original sample row samples[1] (sample #2) is unusable: field "vl" — expected a finite number, got nothing (field missing)',
      );

      const notAnObject = differentialRoot() as unknown as { trajectory: { samples: unknown[] } };
      notAnObject.trajectory.samples[4] = 'oops';
      expect(refusal(() => exportTraj(withRaw(notAnObject))).message).toContain(
        'original sample row samples[4] (sample #5) is unusable: expected an object, got string "oops"',
      );
    });
  });
});

describe('.ghostauto export keeps the sampled time base (#471)', () => {
  it.each(realGhostAutos)('%s.ghostauto: states re-import exactly, time and state alike', (name) => {
    const traj = parseGhostAuto(read(`ghostauto/${name}.ghostauto`), `${name}.ghostauto`);
    const back = parseGhostAuto(exportGhostAuto(traj), `${name}.ghostauto`);

    expect(times(back)).toEqual(times(traj));
    expect(back.samples).toEqual(traj.samples);
    expect(back.durationS).toBe(traj.durationS);
  });

  it('keeps tiny positive intervals strictly increasing instead of merging them', () => {
    const traj = parseGhostAuto(read('ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto');
    const squeezed: Trajectory = { ...traj, samples: traj.samples.map((s, i) => ({ ...s, t: i * 1.5e-5 })) };
    const json = exportGhostAuto(squeezed);
    const states = (JSON.parse(json) as { states: { t: number }[] }).states;

    // 84 states 15 µs apart used to collapse onto 13 distinct timestamps.
    expect(states).toHaveLength(squeezed.samples.length);
    expect(adjacentDuplicates(states.map((state) => state.t))).toBe(0);
    const back = parseGhostAuto(json, 'back.ghostauto');
    expect(times(back)).toEqual(times(squeezed));
    expect(back.samples).toEqual(squeezed.samples);
  });
});
