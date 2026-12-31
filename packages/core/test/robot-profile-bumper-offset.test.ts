/**
 * PathPlanner settings.json bumperOffsetX / bumperOffsetY reach the collision
 * footprint (#458).
 *
 * The parser used to keep only robotWidth / robotLength, so a team's bumper
 * box silently stayed centered on the robot origin while geometrySource
 * still read 'file'. Semantics verified against pathplanner v2025.2.7
 * (see parsers/robot-profile.ts ppBumperOffsets): meters, bumper-box center
 * offset from the robot origin in the robot frame (+X forward, +Y left),
 * rotated with the heading — the same transform collision/obb.ts
 * poseToObb already applies. PathPlannerLib never reads the fields, so
 * timing and dynamics must not move with them.
 *
 * Every profile below is the complete official reference settings.json with
 * a few fields overridden in memory; the reference file is never modified.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProfileToRobot,
  applyProfileToTrajectory,
  deserializeSession,
  detectCollisions,
  makeSession,
  parsePathFile,
  parsePathPlannerAuto,
  parseRobotProfile,
  poseToObb,
  resolveRobotConfig,
  robotVisualGeometry,
  serializeSession,
} from '../src';
import type { Pose2d, RobotGeometry, RobotProfile, SessionTrajectory, Trajectory } from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string): string => readFileSync(resolve(REFERENCE, name), 'utf8');
const settings = JSON.parse(read('settings.json')) as Record<string, unknown>;
const pickupText = read('Pickup.path');
const scoreText = read('Score.path');
const exampleAutoText = read('Example Auto.auto');
const referenceProfile = parseRobotProfile(read('settings.json'), 'reference/settings.json')!;
const referenceTrajectory = applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), referenceProfile);

const PROFILE_NAME = 'reference/settings.json';
/** profile.name is the folder the settings file lives in (existing naming rule). */
const PROFILE_LABEL = 'from profile "reference"';

/** The complete official settings with the given fields overridden. */
function profileWith(patch: Record<string, unknown>): RobotProfile {
  const text = JSON.stringify({ ...settings, ...patch }).replace('"__INFINITY__"', '1e400');
  return parseRobotProfile(text, PROFILE_NAME)!;
}
const applied = (profile: RobotProfile): Trajectory =>
  applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), profile);
const bumperWarnings = (trajectory: Trajectory): string[] =>
  trajectory.warnings.filter((warning) => warning.startsWith('bumper offset "'));
const offsets = (geometry: RobotGeometry): [number, number] => [geometry.offsetX, geometry.offsetY];

/** A robot standing still for one second with the given footprint. */
function standing(pose: Pose2d, geometry: RobotGeometry, id: string): SessionTrajectory {
  const sample = { t: 0, ...pose, vx: 0, vy: 0, omega: 0 };
  return makeSession({
    id,
    name: id,
    teamName: '',
    teamNumber: '',
    source: 'ghostauto',
    alliance: 'blue',
    samples: [sample, { ...sample, t: 1 }],
    durationS: 1,
    geometry,
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
  });
}

const issueProfile = (): RobotProfile => profileWith({ bumperOffsetX: 0.1, bumperOffsetY: -0.05 });

describe('PathPlanner settings.json applies bumper offsets (#458)', () => {
  it('carries (0.1, -0.05) from parse through apply into the trajectory geometry', () => {
    const profile = issueProfile();
    const trajectory = applied(profile);

    expect(profile.geometry).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 });
    expect(trajectory.geometry).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 });
    expect(trajectory.geometrySource).toBe('file');
    expect(profile.rejectedGeometryFields).toBeUndefined();
    expect(bumperWarnings(trajectory)).toEqual([]);
  });

  it('moves the bumper box and the chassis inside it by the same offset, exactly once', () => {
    const visual = robotVisualGeometry(applied(issueProfile()), 2026);

    expect(visual.outer).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 });
    expect(visual.chassis.offsetX).toBe(0.1);
    expect(visual.chassis.offsetY).toBe(-0.05);
  });

  it('leaves samples, duration, warnings and dynamics identical to the zero-offset reference', () => {
    const profile = issueProfile();
    const trajectory = applied(profile);

    expect(trajectory.durationS).toBe(referenceTrajectory.durationS);
    expect(trajectory.samples).toEqual(referenceTrajectory.samples);
    expect(trajectory.events).toEqual(referenceTrajectory.events);
    expect(trajectory.timingSource).toBe('full-config');
    expect(trajectory.warnings).toEqual(referenceTrajectory.warnings);
    expect(profile.dynamics).toEqual(referenceProfile.dynamics);
    expect(profile.defaultConstraints).toEqual(referenceProfile.defaultConstraints);
    expect(profile.moduleLocations).toEqual(referenceProfile.moduleLocations);
    expect(resolveRobotConfig(profile)).toEqual(resolveRobotConfig(referenceProfile));
    expect(resolveRobotConfig(profile).provenance).toMatchObject({ massKG: 'file', holonomic: 'file' });
  });
});

describe('the applied offset is the upstream bumper-box center: pose + R(heading) · offset', () => {
  // pose (2, 3), offset (0.1, -0.05) in the robot frame, bumper 0.9 × 0.9.
  const pose: Pose2d = { x: 2, y: 3, heading: 0 };
  const geometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 };

  it.each([
    ['0°', 0, 2.1, 2.95],
    ['90°', Math.PI / 2, 2.05, 3.1],
    ['180°', Math.PI, 1.9, 3.05],
    ['270°', (3 * Math.PI) / 2, 1.95, 2.9],
  ] as const)('heading %s → center (%s, %s)', (_label, heading, cx, cy) => {
    const box = poseToObb({ ...pose, heading }, geometry);
    expect(box.cx).toBeCloseTo(cx, 12);
    expect(box.cy).toBeCloseTo(cy, 12);
    expect(box.hl).toBe(0.45);
    expect(box.hw).toBe(0.45);
    expect(box.angle).toBe(heading);
  });

  it('uses the trajectory geometry that came from the profile, not a hard-coded value', () => {
    const box = poseToObb({ ...pose, heading: Math.PI / 2 }, applied(issueProfile()).geometry);
    expect([box.cx, box.cy]).toEqual([expect.closeTo(2.05, 12), expect.closeTo(3.1, 12)]);
    const zero = poseToObb({ ...pose, heading: Math.PI / 2 }, applied(referenceProfile).geometry);
    expect([zero.cx, zero.cy]).toEqual([2, 3]);
  });
});

describe('an offset changes a collision verdict the zero offset cannot reach', () => {
  const square = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };

  it('facing +x: offsetX=0.1 closes a 0.05 m gap to a neighbour at x=0.95', () => {
    const offset = issueProfile().geometry;
    const robot = standing({ x: 0, y: 0, heading: 0 }, offset, 'A');
    const neighbour = standing({ x: 0.95, y: 0, heading: 0 }, square, 'B');

    // Same pair with the zero offset: 0.45 < 0.50, clear by 0.05 m.
    expect(detectCollisions([
      standing({ x: 0, y: 0, heading: 0 }, square, 'A0'),
      standing({ x: 0.95, y: 0, heading: 0 }, square, 'B0'),
    ])).toEqual([]);
    // With the offset A spans x ∈ [-0.35, 0.55] → overlaps B's x ∈ [0.50, 1.40].
    const hits = detectCollisions([robot, neighbour]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ aId: 'A', bId: 'B', startT: 0, endT: 1, kind: 'planned' });
  });

  it('facing +x: the offset only reaches forward — the other three sides stay clear', () => {
    const offset = issueProfile().geometry;
    const sides = [
      ['+x', 0.95, 0, 1],
      ['-x', -0.95, 0, 0],
      ['+y', 0, 1.0, 0],
      ['-y', 0, -1.0, 0],
    ] as const;
    for (const [side, x, y, expected] of sides) {
      const hits = detectCollisions([
        standing({ x: 0, y: 0, heading: 0 }, offset, 'A'),
        standing({ x, y, heading: 0 }, square, `B${side}`),
      ]);
      expect(hits.length, side).toBe(expected);
    }
  });

  it('rotated 90°: the offset turns with the robot — only the +y and +x neighbours are hit', () => {
    // A at the origin, heading 90°: bumper center = R(90°)·(0.1, -0.05) = (0.05, 0.10),
    // so A spans x ∈ [-0.40, 0.50], y ∈ [-0.35, 0.55]. Each neighbour is a
    // 0.9 m square 0.92 m from the origin on one world axis, spanning [0.47, 1.37].
    // A flipped Y sign moves the box to x ∈ [-0.50, 0.40] (hits -x instead of +x),
    // a flipped X sign moves it to y ∈ [-0.55, 0.35] (misses +y), and an
    // unrotated offset leaves y ∈ [-0.50, 0.40] (misses +y).
    const offset = issueProfile().geometry;
    const hits = (x: number, y: number): number => detectCollisions([
      standing({ x: 0, y: 0, heading: Math.PI / 2 }, offset, 'A'),
      standing({ x, y, heading: 0 }, square, 'B'),
    ]).length;

    expect(hits(0, 0.92)).toBe(1);
    expect(hits(0.92, 0)).toBe(1);
    expect(hits(0, -0.92)).toBe(0);
    expect(hits(-0.92, 0)).toBe(0);
  });
});

describe('bumper offset field shapes', () => {
  const withoutOffsets = (): Record<string, unknown> => {
    const { bumperOffsetX: _x, bumperOffsetY: _y, ...rest } = settings;
    return rest;
  };

  it.each([
    ['absent', withoutOffsets(), [0, 0]],
    ['explicit zero', { bumperOffsetX: 0, bumperOffsetY: 0 }, [0, 0]],
    ['single axis X', { bumperOffsetX: 0.2 }, [0.2, 0]],
    ['single axis Y', { bumperOffsetY: 0.3 }, [0, 0.3]],
    ['negative on both axes', { bumperOffsetX: -0.1, bumperOffsetY: -0.2 }, [-0.1, -0.2]],
    ['null (upstream default)', { bumperOffsetX: null, bumperOffsetY: null }, [0, 0]],
    ['exactly half the bumper size', { bumperOffsetX: 0.45, bumperOffsetY: -0.45 }, [0.45, -0.45]],
  ] as const)('%s → offset %s, no warning', (_label, patch, expected) => {
    const profile = profileWith(patch as Record<string, unknown>);
    const trajectory = applied(profile);

    expect(offsets(profile.geometry)).toEqual(expected);
    expect(offsets(trajectory.geometry)).toEqual(expected);
    expect(profile.rejectedGeometryFields).toBeUndefined();
    expect(bumperWarnings(trajectory)).toEqual([]);
    expect(trajectory.durationS).toBe(referenceTrajectory.durationS);
  });

  it('reads the same keys from the legacy nested robotConfig shape', () => {
    const nested = parseRobotProfile(JSON.stringify({
      robotConfig: { robotWidth: 0.9, robotLength: 0.9, bumperOffsetX: 0.2, bumperOffsetY: -0.1 },
      generationSettings: {},
    }), 'legacy/settings.json')!;
    expect(offsets(nested.geometry)).toEqual([0.2, -0.1]);
  });

  it.each([
    ['string', { bumperOffsetX: '0.1' }, 'bumperOffsetX'],
    ['boolean', { bumperOffsetY: true }, 'bumperOffsetY'],
    ['object', { bumperOffsetX: { x: 0.1, y: 0 } }, 'bumperOffsetX'],
    ['array', { bumperOffsetY: [-0.05, 0] }, 'bumperOffsetY'],
    ['non-finite number (JSON 1e400)', { bumperOffsetX: '__INFINITY__' }, 'bumperOffsetX'],
    ['beyond the bumper box', { bumperOffsetX: 4 }, 'bumperOffsetX'],
  ] as const)('rejects a %s value on the named axis and says so', (_label, patch, field) => {
    const profile = profileWith(patch as Record<string, unknown>);
    const trajectory = applied(profile);

    expect(profile.rejectedGeometryFields).toBeDefined();
    expect(Object.keys(profile.rejectedGeometryFields!)).toEqual([field]);
    expect(offsets(profile.geometry)).toEqual([0, 0]);
    expect(offsets(trajectory.geometry)).toEqual([0, 0]);
    const warnings = bumperWarnings(trajectory);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`"${field}"`);
    expect(warnings[0]).toContain(PROFILE_LABEL);
    expect(warnings[0]).toContain('not applied');
    // Timing provenance is untouched by a geometry field.
    expect(trajectory.timingSource).toBe('full-config');
    expect(trajectory.durationS).toBe(referenceTrajectory.durationS);
  });

  it('rejects an offset larger than half the bumper width on Y', () => {
    const profile = profileWith({ bumperOffsetY: -0.46 });
    expect(offsets(profile.geometry)).toEqual([0, 0]);
    expect(Object.keys(profile.rejectedGeometryFields!)).toEqual(['bumperOffsetY']);
    expect(bumperWarnings(applied(profile))[0]).toContain('half the bumper width');
  });

  it('applies the valid axis and rejects only the invalid one', () => {
    const profile = profileWith({ bumperOffsetX: 0.1, bumperOffsetY: 'x' });
    const trajectory = applied(profile);

    expect(offsets(trajectory.geometry)).toEqual([0.1, 0]);
    expect(profile.rejectedGeometryFields).toEqual({ bumperOffsetY: 'x' });
    const warnings = bumperWarnings(trajectory);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"bumperOffsetY"');
    expect(warnings[0]).not.toContain('bumperOffsetX');
  });

  it('does not echo an untrusted non-numeric value into the warning', () => {
    const secret = 'team-private-text-0123456789';
    const warning = bumperWarnings(applied(profileWith({ bumperOffsetX: secret })))[0]!;
    expect(warning).not.toContain(secret);
    expect(warning).toContain('found a string');
  });
});

describe('applying offsets never accumulates or leaves stale claims', () => {
  it('re-applying the same profile keeps the same offset instead of adding it', () => {
    const once = applied(issueProfile());

    expect(offsets(applyProfileToTrajectory(once, issueProfile()).geometry)).toEqual([0.1, -0.05]);
    expect(offsets(applyProfileToTrajectory(applyProfileToTrajectory(once, issueProfile()), issueProfile()).geometry))
      .toEqual([0.1, -0.05]);
  });

  it('switching back to a zero-offset profile restores zero', () => {
    const switched = applyProfileToTrajectory(applied(issueProfile()), referenceProfile);
    expect(offsets(switched.geometry)).toEqual([0, 0]);
    expect(switched.warnings).toEqual(referenceTrajectory.warnings);
  });

  it('applies the same footprint to the current trajectory and every route option', () => {
    const robot: SessionTrajectory = {
      ...makeSession(parsePathFile(pickupText, 'Pickup.path')),
      routeOptions: [{ id: 'score', relPath: 'Score.path', trajectory: parsePathFile(scoreText, 'Score.path') }],
    };
    const appliedRobot = applyProfileToRobot(robot, issueProfile());
    expect(offsets(appliedRobot.trajectory.geometry)).toEqual([0.1, -0.05]);
    expect(appliedRobot.routeOptions?.map((option) => offsets(option.trajectory.geometry))).toEqual([[0.1, -0.05]]);
  });

  it('emits an invalid-offset warning once, and removes it when a clean profile replaces it', () => {
    const invalid = profileWith({ bumperOffsetX: 'oops' });
    const twice = applyProfileToTrajectory(applied(invalid), invalid);
    expect(bumperWarnings(twice)).toHaveLength(1);

    // A geometry-only profile on a trajectory that is never regenerated keeps
    // its warnings array, so the stale note has to be dropped explicitly.
    const geometryOnly = (offset: unknown): RobotProfile =>
      parseRobotProfile(JSON.stringify({ robotWidth: 0.9, robotLength: 0.9, bumperOffsetX: offset }), 'geom/settings.json')!;
    const ghost = parsePathFile(readFileSync(resolve(REFERENCE, '../../ghostauto/straight_run.ghostauto'), 'utf8'), 'straight_run.ghostauto');
    const warned = applyProfileToTrajectory(ghost, geometryOnly('oops'));
    expect(bumperWarnings(warned)).toHaveLength(1);
    const cleaned = applyProfileToTrajectory(warned, geometryOnly(0.1));
    expect(bumperWarnings(cleaned)).toEqual([]);
    expect(offsets(cleaned.geometry)).toEqual([0.1, 0]);
  });
});

describe('routines and saved sessions carry the same footprint', () => {
  const resolveReference = (name: string): string | undefined =>
    name === 'Pickup' ? pickupText : name === 'Score' ? scoreText : undefined;

  it('applies the offset to a .auto routine without moving its timeline', () => {
    const imported = parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', resolveReference);
    const offset = applyProfileToTrajectory(imported, issueProfile());
    const zero = applyProfileToTrajectory(imported, referenceProfile);

    expect(offsets(offset.geometry)).toEqual([0.1, -0.05]);
    expect(offset.geometrySource).toBe('file');
    expect(offset.durationS).toBe(9.219360109303606);
    expect(offset.samples).toEqual(zero.samples);
    expect(offset.timingSource).toBe('full-config');
  });

  it('keeps the offset and geometrySource through a session round trip', () => {
    const session = serializeSession([makeSession(applied(issueProfile()))], 'offset-check');
    const restored = deserializeSession(session).robots[0]!.trajectory;

    expect(offsets(restored.geometry)).toEqual([0.1, -0.05]);
    expect(restored.geometrySource).toBe('file');
    expect(restored.durationS).toBe(referenceTrajectory.durationS);
  });
});
