import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyAllianceChange,
  applyProfileToTrajectory,
  deserializeSession,
  detectFormat,
  exportTraj,
  makeSession,
  parseGhostAuto,
  parsePathFile,
  parseRobotProfile,
  parseTraj,
  REBUILT_2026,
  sampleTrajectory,
  serializeSession,
  ParseError,
} from '../src';
import type { TrajectorySample } from '../src';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (relative: string): string => readFileSync(resolve(SAMPLES, relative), 'utf8');

const realCases = [
  {
    file: 'v0_swerve.traj', version: 0, count: 55, duration: 2.525657212804956,
    start: [1.0000000000216895, 1.0000000000215898, 1.022219301466813e-9],
    end: [2.999999999978446, 3.0000000000561915, 3.1415926526043076], geometry: 'default',
  },
  {
    file: 'v1_swerve.traj', version: 1, count: 55, duration: 2.525657212804956,
    start: [1.0000000000216895, 1.0000000000215898, 1.022219301466813e-9],
    end: [2.999999999978446, 3.0000000000561915, 3.1415926526043076], geometry: 'default',
  },
  {
    file: 'v2_swerve.traj', version: 2, count: 55, duration: 2.525657212804956,
    start: [1.0000000000216895, 1.0000000000215898, 1.022219301466813e-9],
    end: [2.999999999978446, 3.0000000000561915, 3.1415926526043076], geometry: 'default',
  },
  {
    file: 'v3_swerve.traj', version: 3, count: 55, duration: 1.19651,
    start: [1, 1, 0], end: [3, 3, 3.12431], geometry: 'file',
  },
  {
    file: 'v3_differential.traj', version: 3, count: 29, duration: 1.33223,
    start: [1, 1, 0], end: [3, 1, 0], geometry: 'file',
  },
  {
    file: 'v2025.0.0_swerve.traj', version: 'v2025.0.0', count: 55, duration: 2.525657212804956,
    start: [1.0000000000216895, 1.0000000000215898, 1.0222193014668131e-9],
    end: [2.999999999978446, 3.0000000000561915, 3.1415926526043076], geometry: 'default',
  },
  {
    file: 'swerve_test.traj', version: 3, count: 17, duration: 1.3926677138988457,
    start: [2.618533611297608, 6.034867286682128, 0],
    end: [6.458227634429931, 4.456109523773194, 0], geometry: 'file',
  },
] as const;

const GEOMETRY_WARNING =
  'no robot geometry carried — attach a Choreo .chor or PathPlanner settings.json profile for real dimensions';

/**
 * Synthetic export shaped like a well-formed version 3 file unless told
 * otherwise. A property that is given (even as `undefined`) is written as
 * such — `JSON.stringify` then omits the key, as a legacy export omits
 * `sampleType`. `INF` / `NINF` are spliced in as raw JSON tokens:
 * `JSON.stringify` would turn Infinity into null and never exercise a
 * non-finite number.
 */
const INF = '__INF__';
const NINF = '__NINF__';
function syntheticTraj(samples: unknown[], options: { version?: unknown; sampleType?: unknown } = {}): string {
  const version = 'version' in options ? options.version : 3;
  const sampleType = 'sampleType' in options ? options.sampleType : 'Swerve';
  return JSON.stringify({
    name: 'Synthetic boundary',
    version,
    snapshot: { waypoints: [] },
    trajectory: { sampleType, samples, splits: [], waypoints: [] },
    events: [],
  }).replace(/"__INF__"/g, '1e999').replace(/"__NINF__"/g, '-1e999');
}

function sample(t: unknown, x: unknown, y: unknown, heading: unknown = 0): Record<string, unknown> {
  return { t, x, y, heading, vx: 0, vy: 0, omega: 0 };
}

function differentialSample(t: unknown, x: unknown, y: unknown, vl: unknown = 1, vr: unknown = 3): Record<string, unknown> {
  return { t, x, y, heading: 0, vl, vr, omega: 0 };
}

const swerveRows = (): Record<string, unknown>[] => [sample(0, 0, 0), sample(0.5, 5, 0, 0.25), sample(1, 10, 0, 0.5)];
const differentialRows = (): Record<string, unknown>[] => [differentialSample(0, 0, 0), differentialSample(1, 2, 0)];

/** Run a parse that must reject; returns the ParseError so each case names what it must carry. */
function rejection(run: () => unknown): ParseError {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ParseError);
  return caught as ParseError;
}

/** Corrupt (or drop, with `undefined`) one field of one row in an otherwise valid export. */
function withField(rows: Record<string, unknown>[], index: number, field: string, value: unknown): Record<string, unknown>[] {
  const copy = rows.map((row) => ({ ...row }));
  if (value === undefined) delete copy[index]![field];
  else copy[index]![field] = value;
  return copy;
}

describe('Choreo real .traj structures and numeric replay', () => {
  it.each(realCases)('parses $file with exact sample counts and endpoints', (fixture) => {
    const text = read(`traj/${fixture.file}`);
    const root = JSON.parse(text) as { version: unknown };
    const trajectory = parsePathFile(text, 'renamed.json');

    expect(root.version).toBe(fixture.version);
    expect(trajectory.source).toBe('choreo-traj');
    expect(trajectory.samples).toHaveLength(fixture.count);
    expect(trajectory.durationS).toBe(fixture.duration);
    expect(trajectory.geometrySource).toBe(fixture.geometry);
    expect(trajectory.samples[0]).toMatchObject({
      t: 0, x: fixture.start[0], y: fixture.start[1], heading: fixture.start[2],
    });
    expect(trajectory.samples.at(-1)).toMatchObject({
      t: fixture.duration, x: fixture.end[0], y: fixture.end[1], heading: fixture.end[2],
    });
    expect(trajectory.warnings.join('\n')).not.toContain('unknown .traj schema version');
    for (let index = 1; index < trajectory.samples.length; index++) {
      expect(trajectory.samples[index]!.t).toBeGreaterThan(trajectory.samples[index - 1]!.t);
    }
  });

  it('maps every real differential sample (heading 0) from vl/vr to field vx and zero vy', () => {
    const root = JSON.parse(read('traj/v3_differential.traj')) as {
      trajectory: { samples: { vl: number; vr: number }[] };
    };
    const trajectory = parseTraj(JSON.stringify(root), 'v3_differential.traj');

    trajectory.samples.forEach((actual, index) => {
      const source = root.trajectory.samples[index]!;
      expect(actual.vx).toBe((source.vl + source.vr) / 2);
      expect(actual.vy).toBe(0);
    });
  });

  it('uses embedded v3 bumper half-extents and mirrors module locations', () => {
    const trajectory = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');

    expect(trajectory.geometry).toEqual({ lengthM: 0.8128, widthM: 0.8128, offsetX: 0, offsetY: 0 });
    expect(trajectory.moduleLocations).toEqual([
      { x: 0.2794, y: 0.2794 },
      { x: 0.2794, y: -0.2794 },
      { x: -0.2794, y: 0.2794 },
      { x: -0.2794, y: -0.2794 },
    ]);
    expect(trajectory.warnings.join('\n')).not.toContain('no robot geometry');
  });

  it('warns and uses default geometry for real exports without config', () => {
    for (const file of ['v0_swerve.traj', 'v1_swerve.traj', 'v2_swerve.traj', 'v2025.0.0_swerve.traj']) {
      const trajectory = parseTraj(read(`traj/${file}`), file);
      expect(trajectory.geometrySource).toBe('default');
      expect(trajectory.geometry.lengthM).toBe(0.9652);
      expect(trajectory.warnings.join('\n')).toContain('attach a Choreo .chor');
    }
  });

  it('reads trajectory.waypoints as editable split times and preserves event timestamp offsets', () => {
    const root = JSON.parse(read('traj/swerve_test.traj')) as { trajectory: { waypoints: number[] } };
    const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

    expect(trajectory.editable?.kind).toBe('choreo');
    if (trajectory.editable?.kind !== 'choreo') throw new Error('expected Choreo editable data');
    expect(trajectory.editable.splits).toEqual(root.trajectory.waypoints);
    expect(trajectory.events).toEqual([{ name: 'testEvent', t: 0.3926677138988457 }]);
  });

  it('samples real v3 states at authored and intermediate times without regeneration', () => {
    const root = JSON.parse(read('traj/v3_swerve.traj')) as {
      trajectory: { samples: TrajectorySample[] };
    };
    const trajectory = parseTraj(JSON.stringify(root), 'v3_swerve.traj');
    const authored = root.trajectory.samples[20]!;
    expect(sampleTrajectory(trajectory.samples, authored.t)).toMatchObject({
      t: authored.t, x: authored.x, y: authored.y, heading: authored.heading,
      vx: authored.vx, vy: authored.vy, omega: authored.omega,
    });

    const left = root.trajectory.samples[10]!;
    const right = root.trajectory.samples[11]!;
    const midpoint = sampleTrajectory(trajectory.samples, (left.t + right.t) / 2)!;
    expect(midpoint.x).toBeCloseTo((left.x + right.x) / 2, 12);
    expect(midpoint.y).toBeCloseTo((left.y + right.y) / 2, 12);
    expect(midpoint.vx).toBeCloseTo((left.vx + right.vx) / 2, 12);

    const profile = parseRobotProfile(read('choreo/choreo.chor'), 'choreo/choreo.chor')!;
    const applied = applyProfileToTrajectory(trajectory, profile);
    expect(applied.samples).toBe(trajectory.samples);
    expect(applied.durationS).toBe(trajectory.durationS);
    expect(applied.timingSource).toBeUndefined();
  });

  it('preserves samples, events, warnings and timing provenance through a session round trip', () => {
    const trajectory = parseTraj(read('traj/swerve_test.traj'), 'swerve_test.traj');
    const restored = deserializeSession(serializeSession([makeSession(trajectory)], 'rebuilt-2026')).robots[0]!.trajectory;

    expect(restored.samples).toEqual(trajectory.samples);
    expect(restored.events).toEqual(trajectory.events);
    expect(restored.warnings).toEqual(trajectory.warnings);
    expect(restored.durationS).toBe(trajectory.durationS);
    expect(restored.timingSource).toBeUndefined();
  });

  it('records which real exports declare a drive type and keeps the legacy ones warning-free', () => {
    // Format fact: version 0 and "v2025.0.0" exports carry no trajectory.sampleType;
    // versions 1, 2 and 3 declare it. The legacy shape must not warn.
    const declared = (file: string): unknown =>
      (JSON.parse(read(`traj/${file}`)) as { trajectory: { sampleType?: unknown } }).trajectory.sampleType;
    expect(declared('v0_swerve.traj')).toBeUndefined();
    expect(declared('v2025.0.0_swerve.traj')).toBeUndefined();
    expect(declared('v1_swerve.traj')).toBe('Swerve');
    expect(declared('v2_swerve.traj')).toBe('Swerve');
    expect(declared('v3_swerve.traj')).toBe('Swerve');
    expect(declared('v3_differential.traj')).toBe('Differential');

    for (const file of ['v0_swerve.traj', 'v2025.0.0_swerve.traj']) {
      const warnings = parseTraj(read(`traj/${file}`), file).warnings.join('\n');
      expect(warnings).not.toContain('sampleType');
      expect(warnings).not.toContain('schema version');
    }
  });

  it('rejects a real export once a single sample is corrupted, naming that sample — nothing is dropped or sorted', () => {
    const root = JSON.parse(read('traj/v3_swerve.traj')) as { trajectory: { samples: { t: number; heading: number }[] } };
    const pristine = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
    expect(pristine.samples).toHaveLength(55);

    const duplicated = structuredClone(root);
    duplicated.trajectory.samples[20]!.t = duplicated.trajectory.samples[19]!.t;
    const duplicate = rejection(() => parseTraj(JSON.stringify(duplicated), 'v3_swerve.traj'));
    expect(duplicate.kind).toBe('unrecognized-format');
    expect(duplicate.message).toContain(
      `invalid time base: samples[20] (sample #21) has t = ${root.trajectory.samples[19]!.t}, the same timestamp as samples[19] (sample #20)`,
    );

    // Reversing the real rows must not be silently sorted back into order.
    const reversed = structuredClone(root);
    reversed.trajectory.samples.reverse();
    const backwards = rejection(() => parseTraj(JSON.stringify(reversed), 'v3_swerve.traj'));
    expect(backwards.message).toContain(
      `invalid time base: samples[1] (sample #2) has t = ${root.trajectory.samples.at(-2)!.t}, earlier than samples[0] (sample #1) at t = ${root.trajectory.samples.at(-1)!.t}`,
    );

    const zeroed = structuredClone(root) as { trajectory: { samples: Record<string, unknown>[] } };
    zeroed.trajectory.samples[7]!.heading = 'north';
    const heading = rejection(() => parseTraj(JSON.stringify(zeroed), 'v3_swerve.traj'));
    expect(heading.message).toContain('invalid sample: samples[7] (sample #8) field "heading" — expected a finite number, got string "north"');
  });
});

describe('Choreo angle boundaries and alliance normalization', () => {
  it('interpolates across +pi/-pi by the short arc', () => {
    const trajectory = parseTraj(syntheticTraj([
      sample(0, 1, 1, Math.PI - 0.02),
      sample(1, 2, 1, -Math.PI + 0.02),
    ]), 'Angle.traj');
    const midpoint = sampleTrajectory(trajectory.samples, 0.5)!;

    expect(Math.abs(midpoint.heading)).toBe(Math.PI);
    expect(midpoint.x).toBe(1.5);
  });

  it('rotates every real sample once for red view and restores it on the way back', () => {
    const trajectory = parseTraj(read('traj/v3_swerve.traj'), 'v3_swerve.traj');
    const red = applyAllianceChange(trajectory, 'red', REBUILT_2026);
    const source = trajectory.samples[0]!;
    const flipped = red.samples[0]!;

    expect(red.alliance).toBe('red');
    expect(flipped.x).toBeCloseTo(REBUILT_2026.lengthM - source.x, 12);
    expect(flipped.y).toBeCloseTo(REBUILT_2026.widthM - source.y, 12);
    expect(flipped.heading).toBeCloseTo(Math.PI, 12);
    expect(flipped.vx).toBe(-source.vx);
    expect(flipped.vy).toBe(-source.vy);
    expect(flipped.omega).toBe(source.omega);
    expect(red.events).toBe(trajectory.events);
    const restored = applyAllianceChange(red, 'blue', REBUILT_2026).samples;
    restored.forEach((entry, index) => {
      const original = trajectory.samples[index]!;
      expect(entry.t).toBe(original.t);
      expect(entry.x).toBeCloseTo(original.x, 12);
      expect(entry.y).toBeCloseTo(original.y, 12);
      expect(entry.heading).toBeCloseTo(original.heading, 12);
      expect(entry.vx).toBe(original.vx);
      expect(entry.vy).toBe(original.vy);
      expect(entry.omega).toBe(original.omega);
    });
  });
});

describe('Choreo synthetic variants — explicit rejection', () => {
  it('rejects empty, missing, truncated and non-object trajectory structures with ParseError', () => {
    const cases: [string, string][] = [
      [syntheticTraj([]), 'empty-trajectory'],
      [JSON.stringify({ version: 3, snapshot: {} }), 'missing-trajectory'],
      ['{"version":3,"trajectory":', 'invalid-json'],
      ['[]', 'unrecognized-format'],
    ];

    for (const [text, kind] of cases) {
      let caught: unknown;
      try { parsePathFile(text, 'Invalid.traj'); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(ParseError);
      expect((caught as ParseError).kind).toBe(kind);
    }
  });

  it.each([
    ['duplicate timestamps [0,0,1]',
      [sample(0, 0, 0), sample(0, 10, 0), sample(1, 20, 0)],
      'samples[1] (sample #2) has t = 0, the same timestamp as samples[0] (sample #1)'],
    ['duplicate timestamps later on [0,1,1,2]',
      [sample(0, 0, 0), sample(1, 10, 0), sample(1, 99, 0), sample(2, 20, 0)],
      'samples[2] (sample #3) has t = 1, the same timestamp as samples[1] (sample #2)'],
    ['reversed timestamps [1,0]',
      [sample(1, 0, 0), sample(0, 10, 0)],
      'samples[1] (sample #2) has t = 0, earlier than samples[0] (sample #1) at t = 1'],
    ['reversed timestamps later on [0,2,1]',
      [sample(0, 0, 0), sample(2, 10, 0), sample(1, 20, 0)],
      'samples[2] (sample #3) has t = 1, earlier than samples[1] (sample #2) at t = 2'],
  ] as const)('rejects %s instead of accepting an ambiguous time base', (_label, rows, detail) => {
    const error = rejection(() => parseTraj(syntheticTraj([...rows]), 'Timeline.traj'));
    expect(error.kind).toBe('unrecognized-format');
    expect(error.fileName).toBe('Timeline.traj');
    expect(error.message).toContain(`invalid time base: ${detail} — timestamps must strictly increase`);
  });

  it.each([
    [42, 'number 42'],
    [null, 'null'],
    [[0.5, 5, 0], 'an array (length 3)'],
    ['row', 'string "row"'],
  ] as const)('rejects a sample row that is not an object (%j)', (row, described) => {
    const error = rejection(() => parseTraj(syntheticTraj([sample(0, 0, 0), row, sample(1, 10, 0)]), 'Row.traj'));
    expect(error.message).toBe(
      `unrecognized-format: invalid sample: samples[1] (sample #2) — expected an object, got ${described}`,
    );
  });

  it.each([
    ['t', 'bad'], ['t', undefined], ['t', null], ['t', INF],
    ['x', 'east'], ['x', undefined], ['x', INF],
    ['y', undefined], ['y', NINF],
    ['heading', 'east'], ['heading', undefined], ['heading', null],
    ['vx', 'fast'], ['vy', undefined], ['omega', null], ['omega', INF],
  ] as const)('rejects a Swerve sample whose %s is %s — no row dropped, no value zeroed', (field, value) => {
    const error = rejection(() => parseTraj(syntheticTraj(withField(swerveRows(), 1, field, value)), 'Malformed.traj'));
    expect(error.kind).toBe('unrecognized-format');
    expect(error.fileName).toBe('Malformed.traj');
    expect(error.message).toContain(`invalid sample: samples[1] (sample #2) field "${field}" — expected a finite number`);
  });

  it('names what a rejected field contained: missing, null, a string, or a non-finite number', () => {
    const message = (value: unknown): string =>
      rejection(() => parseTraj(syntheticTraj(withField(swerveRows(), 1, 'x', value)), 'Malformed.traj')).message;
    expect(message(undefined)).toContain('field "x" — expected a finite number, got nothing (field missing)');
    expect(message(null)).toContain('field "x" — expected a finite number, got null');
    expect(message('east')).toContain('field "x" — expected a finite number, got string "east"');
    expect(message(INF)).toContain('field "x" — expected a finite number, got non-finite number Infinity');
    expect(message(NINF)).toContain('field "x" — expected a finite number, got non-finite number -Infinity');
  });

  it('rejects the first malformed sample of the original composition instead of dropping it and zeroing two fields', () => {
    const malformed = sample(0.5, 5, 0);
    malformed['vx'] = 'fast';
    malformed['heading'] = 'east';

    const dropped = rejection(() => parseTraj(syntheticTraj([
      sample(0, 0, 0), sample('bad', 2, 0), malformed, sample(1, 10, 0),
    ]), 'Malformed.traj'));
    expect(dropped.message).toContain('samples[1] (sample #2) field "t" — expected a finite number, got string "bad"');

    // With the bad timestamp gone, the string heading is still rejected — not rewritten to 0.
    const zeroed = rejection(() => parseTraj(syntheticTraj([sample(0, 0, 0), malformed, sample(1, 10, 0)]), 'Malformed.traj'));
    expect(zeroed.message).toContain('samples[1] (sample #2) field "heading" — expected a finite number, got string "east"');

    const velocity = rejection(() => parseTraj(syntheticTraj(withField(swerveRows(), 1, 'vx', 'fast')), 'Malformed.traj'));
    expect(velocity.message).toContain('samples[1] (sample #2) field "vx" — expected a finite number, got string "fast"');
  });

  it.each([
    ['vl', 'fast'], ['vl', undefined], ['vr', undefined], ['vr', INF], ['omega', null], ['heading', 'west'],
  ] as const)('rejects a Differential sample whose %s is %s', (field, value) => {
    const error = rejection(() => parseTraj(syntheticTraj(withField(differentialRows(), 1, field, value), { sampleType: 'Differential' }), 'Diff.traj'));
    expect(error.message).toContain(`invalid sample: samples[1] (sample #2) field "${field}" — expected a finite number`);
  });

  it('rejects an unknown declared drive type instead of reading its rows as a zero-velocity Swerve', () => {
    for (const sampleType of ['Tank', 'swerve', '']) {
      const error = rejection(() => parseTraj(syntheticTraj(differentialRows(), { sampleType }), 'Drive.traj'));
      expect(error.kind).toBe('not-yet-supported');
      expect(error.message).toBe(
        `not-yet-supported: trajectory.sampleType ${JSON.stringify(sampleType)} is not supported — expected "Swerve" or "Differential"`,
      );
    }
  });

  it('rejects a declared drive type that the sample fields contradict, instead of silently trusting the label', () => {
    const mislabeled = rejection(() => parseTraj(syntheticTraj(differentialRows(), { sampleType: 'Swerve' }), 'Drive.traj'));
    expect(mislabeled.message).toContain(
      'samples[0] (sample #1) field "vx" — expected a finite number, got nothing (field missing) (the row carries vl/vr — trajectory.sampleType "Swerve" and the sample fields disagree)',
    );

    const otherWay = rejection(() => parseTraj(syntheticTraj(swerveRows(), { sampleType: 'Differential' }), 'Drive.traj'));
    expect(otherWay.message).toContain(
      'samples[0] (sample #1) field "vl" — expected a finite number, got nothing (field missing) (the row carries vx/vy — trajectory.sampleType "Differential" and the sample fields disagree)',
    );
  });

  it.each([
    ['rows carry neither vx/vy nor vl/vr',
      [{ t: 0, x: 0, y: 0, heading: 0, omega: 0 }, { t: 1, x: 2, y: 0, heading: 0, omega: 0 }],
      'samples[0] (sample #1) carries neither vx/vy nor vl/vr'],
    ['one row carries both vx/vy and vl/vr',
      [swerveRows()[0], { ...swerveRows()[1], vl: 1, vr: 3 }, swerveRows()[2]],
      'samples[1] (sample #2) carries both vx/vy and vl/vr'],
    ['rows disagree with each other',
      [sample(0, 0, 0), differentialSample(0.5, 5, 0), sample(1, 10, 0)],
      'samples[1] (sample #2) carries vl/vr while samples[0] (sample #1) carries vx/vy'],
    ['a velocity pair is incomplete',
      [sample(0, 0, 0), { t: 0.5, x: 5, y: 0, heading: 0, vx: 1, omega: 0 }, sample(1, 10, 0)],
      'samples[1] (sample #2) carries neither vx/vy nor vl/vr'],
  ] as const)('rejects when no drive type is declared and %s', (_label, rows, detail) => {
    const error = rejection(() => parseTraj(syntheticTraj([...rows], { sampleType: undefined }), 'Drive.traj'));
    expect(error.kind).toBe('unrecognized-format');
    expect(error.message).toContain('cannot determine the drive type: trajectory.sampleType is missing and');
    expect(error.message).toContain(detail);
  });

  it('hands a malformed Choreo export to the Choreo parser only — the entry never retries it as another format', () => {
    const malformed = syntheticTraj([sample(0, 0, 0), sample(0, 10, 0), sample(1, 20, 0)]);
    expect(detectFormat(malformed, 'renamed.json')).toBe('choreo-traj');
    expect(rejection(() => parsePathFile(malformed, 'renamed.json')).message)
      .toBe(rejection(() => parseTraj(malformed, 'renamed.json')).message);

    // The same JSON also carries .ghostauto states and PathPlanner markers:
    // detection still names Choreo, and the Choreo rejection propagates.
    const both = JSON.stringify({
      version: '1.0',
      states: [sample(0, 0, 0), sample(1, 10, 0)],
      snapshot: { waypoints: [] },
      waypoints: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
      globalConstraints: { maxVelocity: 1 },
      command: {},
      resetOdom: {},
      trajectory: { sampleType: 'Swerve', samples: [sample(0, 0, 0), sample(0, 10, 0), sample(1, 20, 0)] },
    });
    expect(detectFormat(both, 'Both.json')).toBe('choreo-traj');
    const error = rejection(() => parsePathFile(both, 'Both.json'));
    expect(error.kind).toBe('unrecognized-format');
    expect(error.message).toContain('invalid time base: samples[1] (sample #2) has t = 0');

    const stringVelocity = JSON.stringify({
      version: 3, snapshot: { waypoints: [] }, command: {}, resetOdom: {}, states: [],
      trajectory: { sampleType: 'Swerve', samples: [sample(0, 0, 0), { ...sample(1, 10, 0), vx: 'fast' }] },
    });
    expect(rejection(() => parsePathFile(stringVelocity, 'Weird.traj')).message)
      .toContain('invalid sample: samples[1] (sample #2) field "vx" — expected a finite number, got string "fast"');
  });

  it('treats command-looking strings as inert JSON data', () => {
    const payload = 'globalThis.__pathBlenderFormatProbe = true';
    const text = syntheticTraj([sample(0, 1, 1), sample(1, 2, 1)]);
    const root = JSON.parse(text) as { name: string; events: unknown[] };
    root.name = payload;
    root.events = [{ name: payload, from: { targetTimestamp: 0 } }];
    const trajectory = parseTraj(JSON.stringify(root), 'Inert.traj');

    expect(trajectory.name).toBe(payload);
    expect(trajectory.events[0]!.name).toBe(payload);
    expect((globalThis as Record<string, unknown>).__pathBlenderFormatProbe).toBeUndefined();
  });
});

describe('Choreo synthetic variants — bounded warnings', () => {
  it('warns on unknown numeric and string schema versions while retaining valid samples', () => {
    for (const version of [4, 'v2026.0.0']) {
      const trajectory = parseTraj(syntheticTraj([sample(0, 1, 1), sample(1, 2, 1)], { version }), 'Future.traj');
      expect(trajectory.durationS).toBe(1);
      expect(trajectory.warnings.join('\n')).toContain(`unknown .traj schema version ${String(version)}`);
      expect(trajectory.warnings.join('\n')).toContain('parsed best-effort');
    }
  });

  it.each([
    [undefined, '.traj schema version is missing — parsed with the current schema rules'],
    [null, '.traj schema version is null — parsed with the current schema rules'],
    [{}, '.traj schema version is an object, not a number or string — parsed with the current schema rules'],
    [[], '.traj schema version is an array, not a number or string — parsed with the current schema rules'],
    [true, '.traj schema version is boolean true, not a number or string — parsed with the current schema rules'],
  ] as const)('warns exactly once instead of passing silently when version is %j', (version, warning) => {
    const trajectory = parseTraj(syntheticTraj([sample(0, 1, 1), sample(1, 2, 1)], { version }), 'MissingVersion.traj');
    expect(trajectory.durationS).toBe(1);
    expect(trajectory.samples).toHaveLength(2);
    expect(trajectory.warnings.filter((entry) => entry.includes('schema version'))).toEqual([warning]);
  });

  it('adds no drive-type warning when the declared drive type is usable', () => {
    for (const [sampleType, rows] of [['Swerve', swerveRows()], ['Differential', differentialRows()]] as const) {
      const warnings = parseTraj(syntheticTraj(rows, { sampleType }), 'Drive.traj').warnings.join('\n');
      expect(warnings).not.toContain('sampleType');
    }
  });

  it.each([
    [undefined, 'is missing'],
    [null, 'is null'],
    [1, 'is number 1, not a string'],
  ] as const)('reads differential rows correctly and warns once when sampleType is unusable (%j)', (sampleType, described) => {
    const trajectory = parseTraj(syntheticTraj(differentialRows(), { sampleType }), 'Drive.traj');
    // (vl + vr) / 2 = 2 — the previous blanket "Swerve" reading produced 0 here.
    expect(trajectory.samples.map((entry) => [entry.vx, entry.vy, entry.omega])).toEqual([[2, 0, 0], [2, 0, 0]]);
    expect(trajectory.durationS).toBe(1);
    expect(trajectory.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
      `trajectory.sampleType ${described} — drive type read as Differential from the vl/vr sample fields`,
    ]);
  });

  it('reads swerve rows and warns once when a version that declares drive types lacks sampleType', () => {
    for (const version of [1, 2, 3, 4, undefined]) {
      const trajectory = parseTraj(syntheticTraj(swerveRows(), { version, sampleType: undefined }), 'Drive.traj');
      expect(trajectory.samples.map((entry) => entry.heading)).toEqual([0, 0.25, 0.5]);
      expect(trajectory.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
        'trajectory.sampleType is missing — drive type read as Swerve from the vx/vy sample fields',
      ]);
    }
  });

  it('keeps warnings to one per finding, however many samples the file carries', () => {
    const rows = Array.from({ length: 2000 }, (_, index) => sample(index / 100, index / 100, 0));
    const trajectory = parseTraj(syntheticTraj(rows, { version: undefined, sampleType: undefined }), 'Large.traj');

    expect(trajectory.samples).toHaveLength(2000);
    expect(trajectory.durationS).toBe(19.99);
    expect(trajectory.warnings).toEqual([
      '.traj schema version is missing — parsed with the current schema rules',
      'trajectory.sampleType is missing — drive type read as Swerve from the vx/vy sample fields',
      GEOMETRY_WARNING,
    ]);
  });
});

describe('Choreo synthetic variants — legacy compatibility', () => {
  it.each([0, 'v2025.0.0'])('keeps a version %j export without sampleType warning-free when its rows are Swerve-shaped', (version) => {
    const trajectory = parseTraj(syntheticTraj(swerveRows(), { version, sampleType: undefined }), 'Legacy.traj');

    expect(trajectory.durationS).toBe(1);
    expect(trajectory.samples.map((entry) => entry.heading)).toEqual([0, 0.25, 0.5]);
    expect(trajectory.warnings).toEqual([GEOMETRY_WARNING]);
  });

  it.each([0, 'v2025.0.0'])('reads version %j differential rows as Differential with one warning, never as a zero-velocity Swerve', (version) => {
    const trajectory = parseTraj(syntheticTraj(differentialRows(), { version, sampleType: undefined }), 'LegacyDiff.traj');

    expect(trajectory.samples.map((entry) => [entry.vx, entry.vy])).toEqual([[2, 0], [2, 0]]);
    expect(trajectory.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
      `trajectory.sampleType is absent in schema version ${String(version)} exports — drive type read as Differential from the vl/vr sample fields`,
    ]);
  });

  it('still warns when a legacy version carries an explicit non-string sampleType', () => {
    const trajectory = parseTraj(syntheticTraj(swerveRows(), { version: 0, sampleType: null }), 'Legacy.traj');
    expect(trajectory.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
      'trajectory.sampleType is null — drive type read as Swerve from the vx/vy sample fields',
    ]);
  });

  it('reads a real v3 differential export whose sampleType was stripped as Differential, not as a zero-velocity Swerve', () => {
    const original = parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj');
    const root = JSON.parse(read('traj/v3_differential.traj')) as { trajectory: { sampleType?: unknown } };
    delete root.trajectory.sampleType;
    const stripped = parseTraj(JSON.stringify(root), 'v3_differential.traj');

    expect(stripped.samples).toEqual(original.samples);
    expect(stripped.durationS).toBe(original.durationS);
    expect(stripped.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
      'trajectory.sampleType is missing — drive type read as Differential from the vl/vr sample fields',
    ]);
  });
});

/**
 * A differential row as the legacy schemas wrote it (#478): the field set of
 * upstream `test-jsons/trajectory/{0,beta-6}/differential.traj` —
 * `t,x,y,heading,vl,vr,al,ar,fl,fr`, no omega and no alpha in any row — read
 * from those files on 2026-12-30. The numbers are this test's own: the
 * upstream bytes are not redistributed. Both upstream files carry the string
 * version "v2025.0.0"; upstream ships no numeric-0 differential file, so a
 * version-0 differential file here is synthetic by construction.
 */
function legacyDifferentialRow(t: number, x: number, vl: number, vr: number): Record<string, unknown> {
  return { t, x, y: 1, heading: 0, vl, vr, al: 0.4, ar: 0.4, fl: 10, fr: 10 };
}
const legacyDifferentialRows = (): Record<string, unknown>[] => [
  legacyDifferentialRow(0, 1, 0, 0),
  legacyDifferentialRow(0.5, 1.5, 1, 1),
  legacyDifferentialRow(1, 2.5, 2, 2),
];
const LEGACY_OMEGA_REFUSAL = (version: string, rows: number): string =>
  `legacy differential export (schema version ${version}): all ${rows} sample rows carry vl/vr but no "omega" — ` +
  'that Choreo version wrote no angular velocity, and it cannot be derived from the file; regenerate the trajectory in Choreo and export it again';

describe('Choreo legacy differential exports that never wrote ω are refused with the reason — never read, never called damaged (#478)', () => {
  it.each([
    ['v2025.0.0', 'the physical upstream shape'],
    [0, 'synthetic: upstream ships no numeric-0 differential file'],
  ] as const)('version %j (%s): refused as not-yet-supported with the Choreo instruction, not as a bad sample', (version, _origin) => {
    const error = rejection(() => parseTraj(syntheticTraj(legacyDifferentialRows(), { version, sampleType: undefined }), 'differential.traj'));

    expect(error.kind).toBe('not-yet-supported');
    expect(error.fileName).toBe('differential.traj');
    expect(error.message).toBe(`not-yet-supported: ${LEGACY_OMEGA_REFUSAL(String(version), 3)}`);
    expect(error.message).not.toContain('invalid sample');
    expect(error.message).not.toContain('corrupt');
  });

  it('is a whole-file diagnosis: the row count it names is every row of the file', () => {
    const rows = legacyDifferentialRows();
    rows.push(legacyDifferentialRow(1.5, 3.5, 2, 2), legacyDifferentialRow(2, 4.5, 1, 1));
    const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
    expect(error.message).toContain('all 5 sample rows carry vl/vr but no "omega"');
  });

  describe('only the whole historical shape qualifies — every other gap is still the damaged or ordinary file it is', () => {
    it.each([0, 'v2025.0.0'] as const)('version %j Swerve rows without ω are an invalid sample, not a legacy differential export', (version) => {
      const rows = swerveRows().map((row) => { const { omega: _dropped, ...rest } = row; return rest; });
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version, sampleType: undefined }), 'swerve.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('samples[0] (sample #1) field "omega" — expected a finite number, got nothing (field missing)');
    });

    it.each([0, 'v2025.0.0'] as const)('version %j differential rows that do state ω still import — the legacy version alone excuses nothing', (version) => {
      const rows = legacyDifferentialRows().map((row, i) => ({ ...row, omega: i * 0.1, alpha: 0.2 }));
      const trajectory = parseTraj(syntheticTraj(rows, { version, sampleType: undefined }), 'LegacyDiff.traj');
      expect(trajectory.samples.map((entry) => [entry.vx, entry.vy, entry.omega])).toEqual([[0, 0, 0], [1, 0, 0.1], [2, 0, 0.2]]);
    });

    it.each([
      ['a modern file: version 3 declaring Differential', { version: 3, sampleType: 'Differential' }],
      ['a modern file: version 3 with no sampleType', { version: 3, sampleType: undefined }],
      ['an unknown version 7 with no sampleType', { version: 7, sampleType: undefined }],
      ['a legacy version that declares Differential explicitly', { version: 'v2025.0.0', sampleType: 'Differential' }],
      ['a legacy version whose sampleType is null, not absent', { version: 'v2025.0.0', sampleType: null }],
    ] as const)('%s: rows without ω are an invalid sample', (_case, options) => {
      const error = rejection(() => parseTraj(syntheticTraj(legacyDifferentialRows(), options), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('samples[0] (sample #1) field "omega" — expected a finite number, got nothing (field missing)');
    });

    it.each([
      ['the last row', 2],
      ['a middle row', 1],
      ['the first row', 0],
    ] as const)('rows missing ω only on %s are an invalid sample naming that row', (_case, index) => {
      const rows: Record<string, unknown>[] = legacyDifferentialRows().map((row, i) => ({ ...row, omega: i * 0.1 }));
      delete rows[index]!.omega;
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain(`samples[${index}] (sample #${index + 1}) field "omega" — expected a finite number, got nothing (field missing)`);
    });

    it('ω present but null on every row is damage, not the historical shape', () => {
      const rows = legacyDifferentialRows().map((row) => ({ ...row, omega: null }));
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('samples[0] (sample #1) field "omega" — expected a finite number, got null');
    });

    it('a non-finite wheel speed on an otherwise legacy-shaped row is reported as that damaged field', () => {
      const rows = withField(legacyDifferentialRows(), 1, 'vl', 'fast');
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('samples[1] (sample #2) field "vl" — expected a finite number, got string "fast"');
    });

    it('a non-finite pose on a legacy-shaped row is reported before the legacy reason', () => {
      const rows = withField(legacyDifferentialRows(), 2, 'x', INF);
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 0, sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('samples[2] (sample #3) field "x" — expected a finite number, got non-finite number');
    });

    it('a broken time base on a legacy-shaped file is reported as the time base, not excused as legacy', () => {
      const rows = withField(legacyDifferentialRows(), 1, 't', 0);
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('invalid time base: samples[1] (sample #2) has t = 0, the same timestamp as samples[0] (sample #1)');
    });

    it('rows mixing vx/vy and vl/vr are still a drive type the file cannot state', () => {
      const rows = legacyDifferentialRows().map((row) => ({ ...row, vx: 0, vy: 0 }));
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain('cannot determine the drive type: trajectory.sampleType is missing and samples[0] (sample #1) carries both vx/vy and vl/vr');
    });

    it('a legacy-shaped file missing a wheel speed on one row cannot state its drive — reported by row, not as a legacy export', () => {
      const rows = withField(legacyDifferentialRows(), 2, 'vr', undefined);
      const error = rejection(() => parseTraj(syntheticTraj(rows, { version: 'v2025.0.0', sampleType: undefined }), 'differential.traj'));
      expect(error.kind).toBe('unrecognized-format');
      expect(error.message).toContain(
        'cannot determine the drive type: trajectory.sampleType is missing and samples[2] (sample #3) carries neither vx/vy nor vl/vr',
      );
    });
  });
});

describe('A differential export written by PathBlender re-reads as the same differential trajectory (#474)', () => {
  it('keeps the drive declaration, config, split times, snapshot, events, geometry and warnings of v3_differential.traj', () => {
    const root = JSON.parse(read('traj/v3_differential.traj')) as {
      snapshot: unknown;
      trajectory: { config: unknown; sampleType: unknown; waypoints: unknown; splits: unknown };
      events: unknown;
    };
    const trajectory = parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj');
    const out = JSON.parse(exportTraj(trajectory)) as typeof root;

    expect(out.snapshot).toEqual(root.snapshot);
    expect(out.trajectory).toEqual(root.trajectory);
    expect(out.events).toEqual(root.events);

    const back = parseTraj(exportTraj(trajectory), 'v3_differential.traj');
    back.samples.forEach((entry, index) => expect(entry).toEqual(trajectory.samples[index]));
    expect(back.durationS).toBe(trajectory.durationS);
    expect(back.events).toEqual(trajectory.events);
    expect(back.geometry).toEqual(trajectory.geometry);
    expect(back.moduleLocations).toEqual(trajectory.moduleLocations);
    expect(back.geometrySource).toBe('file');
    expect(back.warnings).toEqual(trajectory.warnings);
    expect(back.editable?.kind).toBe('choreo');
  });

  it('reads the exported rows as what they are: the chassis speed is the wheel-speed mean, and ω is the file\'s own value', () => {
    const root = JSON.parse(read('traj/v3_differential.traj')) as { trajectory: { samples: { vl: number; vr: number; omega: number }[] } };
    const back = parseTraj(exportTraj(parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj')), 'v3_differential.traj');

    // A real v3 differential row states omega itself; nothing is derived from
    // vl/vr or from differentialTrackWidth on the way back in.
    root.trajectory.samples.forEach((row, index) => {
      expect(back.samples[index]!.vx).toBe((row.vl + row.vr) / 2);
      expect(back.samples[index]!.vy).toBe(0);
      expect(back.samples[index]!.omega).toBe(row.omega);
    });
    if (back.editable?.kind !== 'choreo') throw new Error('expected Choreo editable data');
    expect((back.editable.raw as typeof root).trajectory.samples).toEqual(root.trajectory.samples);
  });

  it.each([0, 'v2025.0.0'])('a version %j export whose drive type is implied re-reads as Differential with the same single warning', (version) => {
    const root = JSON.parse(read('traj/v3_differential.traj')) as { version: unknown; trajectory: { sampleType?: unknown } };
    root.version = version;
    delete root.trajectory.sampleType;
    const first = parseTraj(JSON.stringify(root), 'LegacyDiff.traj');
    const back = parseTraj(exportTraj(first), 'LegacyDiff.traj');

    expect(back.samples).toEqual(first.samples);
    expect(back.events).toEqual(first.events);
    expect(back.warnings.filter((entry) => entry.includes('sampleType'))).toEqual([
      `trajectory.sampleType is absent in schema version ${String(version)} exports — drive type read as Differential from the vl/vr sample fields`,
    ]);
  });

  it('still rejects a differential file whose rows were written as vx/vy — the parser is not relaxed to make an export pass', () => {
    // The shape the exporter used to write for a differential source (#474):
    // chassis vx/vy in place of the wheel speeds, under a Differential label.
    const out = JSON.parse(exportTraj(parseTraj(read('traj/v3_differential.traj'), 'v3_differential.traj'))) as {
      trajectory: { sampleType: unknown; samples: Record<string, unknown>[] };
    };
    out.trajectory.samples = out.trajectory.samples.map((row) => ({ t: row.t, x: row.x, y: row.y, heading: row.heading, vx: 1, vy: 0, omega: row.omega }));

    const error = rejection(() => parseTraj(JSON.stringify(out), 'v3_differential.traj'));
    expect(error.kind).toBe('unrecognized-format');
    expect(error.message).toContain(
      'samples[0] (sample #1) field "vl" — expected a finite number, got nothing (field missing) (the row carries vx/vy — trajectory.sampleType "Differential" and the sample fields disagree)',
    );
  });
});

describe('Choreo events — a damaged event is reported by index and field, never dropped silently or moved (#472)', () => {
  /** swerve_test.traj: 17 samples, one event at 1.3926677138988457 s with a −1 s offset, no warnings. */
  interface EventRoot {
    version: unknown;
    events: Record<string, unknown>[];
  }
  const swerveTest = (): EventRoot => JSON.parse(read('traj/swerve_test.traj')) as EventRoot;
  const fromOf = (root: EventRoot, index = 0): Record<string, unknown> =>
    root.events[index]!.from as Record<string, unknown>;
  const offsetOf = (root: EventRoot): Record<string, unknown> => fromOf(root).offset as Record<string, unknown>;
  const eventWarnings = (trajectory: ReturnType<typeof parseTraj>): string[] =>
    trajectory.warnings.filter((entry) => entry.includes('events'));

  it('reads the real event at its exact time — the legal negative offset is applied, not dropped or zeroed', () => {
    const trajectory = parseTraj(read('traj/swerve_test.traj'), 'swerve_test.traj');

    expect(trajectory.events).toEqual([{ name: 'testEvent', t: 1.3926677138988457 - 1 }]);
    expect(trajectory.events[0]!.t).toBe(0.3926677138988457);
    expect(trajectory.warnings).toEqual([]);
  });

  it.each([
    ['from.targetTimestamp is a string', (r: EventRoot) => { fromOf(r).targetTimestamp = 'oops'; }, ['events[0]', 'from.targetTimestamp', 'string "oops"']],
    ['from.targetTimestamp is missing', (r: EventRoot) => { delete fromOf(r).targetTimestamp; }, ['events[0]', 'from.targetTimestamp', 'nothing (field missing)']],
    ['from.targetTimestamp is null', (r: EventRoot) => { fromOf(r).targetTimestamp = null; }, ['events[0]', 'from.targetTimestamp', 'null']],
    ['from.targetTimestamp is a numeric string', (r: EventRoot) => { fromOf(r).targetTimestamp = '1.5'; }, ['events[0]', 'from.targetTimestamp', 'string "1.5"']],
    ['from.offset.val is a string', (r: EventRoot) => { offsetOf(r).val = 'soon'; }, ['events[0]', 'from.offset.val', 'string "soon"']],
    ['from.offset.val is missing', (r: EventRoot) => { delete offsetOf(r).val; }, ['events[0]', 'from.offset.val', 'nothing (field missing)']],
    ['from.offset.val is null', (r: EventRoot) => { offsetOf(r).val = null; }, ['events[0]', 'from.offset.val', 'null']],
    ['from.offset is a string', (r: EventRoot) => { fromOf(r).offset = 'soon'; }, ['events[0]', '"from.offset"', 'string soon, not an object']],
    ['from.offset is a number', (r: EventRoot) => { fromOf(r).offset = 1; }, ['events[0]', '"from.offset"', 'number 1, not an object']],
    ['from is missing', (r: EventRoot) => { delete r.events[0]!.from; }, ['events[0]', '"from"', 'missing']],
    ['from is a string', (r: EventRoot) => { r.events[0]!.from = 'oops'; }, ['events[0]', '"from"', 'string oops, not an object']],
    ['from is null', (r: EventRoot) => { r.events[0]!.from = null; }, ['events[0]', '"from"', 'null']],
    ['the event is a string', (r: EventRoot) => { (r.events as unknown[])[0] = 'oops'; }, ['events[0]', 'expected an object, got string "oops"']],
    ['the event is null', (r: EventRoot) => { (r.events as unknown[])[0] = null; }, ['events[0]', 'expected an object, got null']],
    ['the event is an array', (r: EventRoot) => { (r.events as unknown[])[0] = [1, 2]; }, ['events[0]', 'expected an object, got an array (length 2)']],
    ['the event is a number', (r: EventRoot) => { (r.events as unknown[])[0] = 42; }, ['events[0]', 'expected an object, got number 42']],
  ])('skips the event and warns once naming the field when %s', (_case, damage, expectedParts) => {
    const root = swerveTest();
    damage(root);
    const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

    // Not silently dropped (one warning) and not moved to another time (no event).
    expect(trajectory.events).toEqual([]);
    expect(trajectory.warnings).toHaveLength(1);
    for (const part of expectedParts) expect(trajectory.warnings[0]).toContain(part);
    expect(trajectory.samples).toHaveLength(17);
  });

  it('skips only the damaged event — its neighbours keep their exact times', () => {
    const root = swerveTest();
    const event = root.events[0]!;
    const from = event.from as Record<string, unknown>;
    root.events = [
      { ...event, name: 'first', from: { ...from, targetTimestamp: 0.5, offset: { exp: '0 s', val: 0 } } },
      { ...event, name: 'second', from: { ...from, offset: { exp: 'soon', val: 'soon' } } },
      { ...event, name: 'third', from: { ...from, targetTimestamp: 2, offset: { exp: '0.25 s', val: 0.25 } } },
    ];
    const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

    expect(trajectory.events).toEqual([{ name: 'first', t: 0.5 }, { name: 'third', t: 2.25 }]);
    expect(trajectory.warnings).toEqual([
      'events[1] skipped: field "from.offset.val" — expected a finite number, got string "soon"',
    ]);
  });

  it('applies legal offsets of either sign and zero exactly, without a warning', () => {
    for (const [val, expected] of [[-1, 0.3926677138988457], [0, 1.3926677138988457], [0.5, 1.8926677138988457]] as const) {
      const root = swerveTest();
      offsetOf(root).val = val;
      const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

      expect(trajectory.events).toEqual([{ name: 'testEvent', t: expected }]);
      expect(trajectory.warnings).toEqual([]);
    }
  });

  it('reads an event without an offset object at its target timestamp, without a warning', () => {
    for (const absent of [undefined, null]) {
      const root = swerveTest();
      if (absent === undefined) delete fromOf(root).offset;
      else fromOf(root).offset = null;
      const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

      expect(trajectory.events).toEqual([{ name: 'testEvent', t: 1.3926677138988457 }]);
      expect(trajectory.warnings).toEqual([]);
    }
  });

  it.each([0, 1, 2, 3, 'v2025.0.0'])('reports the same damage in a version %j export and leaves its samples and legal events intact', (version) => {
    const root = swerveTest();
    root.version = version;
    const legal = parseTraj(JSON.stringify(root), 'swerve_test.traj');
    expect(legal.events).toEqual([{ name: 'testEvent', t: 0.3926677138988457 }]);
    expect(legal.warnings).toEqual([]);

    fromOf(root).targetTimestamp = 'oops';
    const damaged = parseTraj(JSON.stringify(root), 'swerve_test.traj');
    expect(damaged.events).toEqual([]);
    expect(damaged.warnings).toEqual([
      'events[0] skipped: field "from.targetTimestamp" — expected a finite number, got string "oops"',
    ]);
    expect(damaged.samples).toEqual(legal.samples);
    expect(damaged.durationS).toBe(legal.durationS);
  });

  it.each([
    ['a string', 'oops', 'events is string oops, not an array — no events read'],
    ['an object', {}, 'events is an object, not an array — no events read'],
  ])('warns once instead of reading nothing silently when events is %s', (_case, events, warning) => {
    const root = swerveTest();
    Object.assign(root, { events });
    const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

    expect(trajectory.events).toEqual([]);
    expect(trajectory.warnings).toEqual([warning]);
  });

  it('reports a time that overflows instead of keeping a non-finite event', () => {
    const root = swerveTest();
    fromOf(root).targetTimestamp = 1e308;
    offsetOf(root).val = 1e308;
    const trajectory = parseTraj(JSON.stringify(root), 'swerve_test.traj');

    expect(trajectory.events).toEqual([]);
    expect(trajectory.warnings).toHaveLength(1);
    expect(trajectory.warnings[0]).toContain('events[0] skipped');
    expect(trajectory.warnings[0]).toContain('not a finite number');
  });
});

describe('Related .ghostauto import boundary', () => {
  it('reads the repository-generated version 1.0 shape without calling it a real team export', () => {
    const root = JSON.parse(read('ghostauto/straight_run.ghostauto')) as { version: string };
    const trajectory = parseGhostAuto(JSON.stringify(root), 'straight_run.ghostauto');

    expect(root.version).toBe('1.0');
    expect(trajectory.source).toBe('ghostauto');
    expect(trajectory.samples).toHaveLength(84);
    expect(trajectory.durationS).toBe(8.3);
    expect(trajectory.geometrySource).toBe('file');
    expect(trajectory.samples[0]).toMatchObject({ t: 0, x: 2, y: 2, heading: 0 });
    expect(trajectory.samples.at(-1)).toMatchObject({ t: 8.3, x: 11.96, y: 2, heading: 0 });
  });

  it('currently accepts reversed generated-state times with a zero last-sample duration', () => {
    const trajectory = parseGhostAuto(JSON.stringify({
      version: '1.0',
      states: [sample(1, 0, 0), sample(0, 10, 0)],
    }), 'Reversed.ghostauto');

    expect(trajectory.durationS).toBe(0);
    expect(sampleTrajectory(trajectory.samples, 0.5)!.x).toBe(0);
    expect(trajectory.warnings.join('\n')).not.toContain('time');
  });

  it('rejects empty generated states and warns on unusable bumper geometry', () => {
    expect(() => parseGhostAuto(JSON.stringify({ version: '1.0', states: [] }), 'Empty.ghostauto'))
      .toThrowError(expect.objectContaining({ kind: 'empty-trajectory' }));

    const trajectory = parseGhostAuto(JSON.stringify({
      version: '1.0', states: [sample(0, 1, 1), sample(1, 2, 1)],
    }), 'Defaults.ghostauto');
    expect(trajectory.geometrySource).toBe('default');
    expect(trajectory.warnings).toContain('no usable bumperSize; using default geometry');
  });
});
