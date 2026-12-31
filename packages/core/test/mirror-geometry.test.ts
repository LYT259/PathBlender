/**
 * A single-team left/right mirror reflects the robot itself, not only its
 * samples (#473).
 *
 * `mirrorAcrossLongAxis` reflects poses across the field's long centerline:
 * (x, y, θ) → (x, W − y, −θ). A reflection changes chirality, so a rigid body
 * carried by the pose has every robot-frame y coordinate negated while x
 * survives: the bumper-box centre offset (`geometry.offsetY`) and each
 * module location's y, in place — the module that was front-left is the
 * front-right one of the mirrored robot. Before the fix only the samples
 * moved, so with offsetY ≠ 0 the mirrored bumper box sat 2·offsetY away from
 * the reflected centre and collision / field-bound verdicts changed under
 * mirroring.
 *
 * Oracle: nothing below mirrors a value by negating it. The expectation is
 * always the world point of the ORIGINAL body, reflected — a robot-frame
 * point (lx, ly) under pose (x, y, θ) sits at p + R(θ)·(lx, ly) (rotation
 * matrix, hand-derived), and the mirror must send every such world point to
 * (x, W − y). A wrong sign, a swapped axis or a re-ordered module list all
 * break it, and a symmetric input cannot hide behind symmetry because the
 * offsets and modules used here are deliberately asymmetric.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEOMETRY,
  FIELDS,
  REBUILT_2026,
  applyAllianceChange,
  applyProfileToTrajectory,
  chassisModules,
  detectCollisions,
  detectFieldBounds,
  makeSession,
  mirrorAcrossLongAxis,
  parsePathFile,
  parseRobotProfile,
  poseToObb,
  resolveSequence,
  robotVisualGeometry,
  samplePoseAt,
  sampleStateAt,
  seasonRobotProfile,
  withSeasonGeometry,
} from '../src';
import type {
  FieldPackage,
  ModuleLocation,
  Pose2d,
  RobotGeometry,
  SessionTrajectory,
  Trajectory,
  TrajectorySample,
} from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string): string => readFileSync(resolve(REFERENCE, name), 'utf8');
const settings = JSON.parse(read('settings.json')) as Record<string, unknown>;

const W = REBUILT_2026.widthM;
const L = REBUILT_2026.lengthM;

type Point = { x: number; y: number };

/** Robot-frame (lx, ly) under a pose → world point: p + R(θ)·(lx, ly). */
function worldPoint(pose: Pose2d, lx: number, ly: number): Point {
  const c = Math.cos(pose.heading);
  const s = Math.sin(pose.heading);
  return { x: pose.x + lx * c - ly * s, y: pose.y + lx * s + ly * c };
}

/** Reflection across the field's long centerline. */
function reflected(p: Point, widthM = W): Point {
  return { x: p.x, y: widthM - p.y };
}

/** The alliance flip: 180° about the field centre. */
function rotated180(p: Point): Point {
  return { x: L - p.x, y: W - p.y };
}

/** Bumper-box centre of a pose carrying a geometry, as a point. */
function bumperCentre(pose: Pose2d, geometry: RobotGeometry): Point {
  const box = poseToObb(pose, geometry);
  return { x: box.cx, y: box.cy };
}

function expectPoint(actual: Point, expected: Point): void {
  expect(actual.x).toBeCloseTo(expected.x, 12);
  expect(actual.y).toBeCloseTo(expected.y, 12);
}

/** The flipped lateral coordinate as the body carries it: −y, and +0 stays +0 (never −0). */
const flipped = (y: number): number => -y || 0;

/** One sample at the given pose, carrying the given body. */
function carried(pose: Pose2d, geometry: RobotGeometry, moduleLocations: ModuleLocation[], id = 't'): Trajectory {
  const sample: TrajectorySample = { t: 0, x: pose.x, y: pose.y, heading: pose.heading, vx: 1.2, vy: -0.4, omega: 0.3 };
  return {
    id,
    name: id,
    teamName: '',
    teamNumber: '',
    source: 'ghostauto',
    alliance: 'blue',
    samples: [sample],
    durationS: 0,
    geometry,
    geometrySource: 'file',
    moduleLocations,
    events: [],
    warnings: [],
  };
}

/**
 * The whole body of `mirrored` is the reflection of `original`'s: pose,
 * bumper centre, every bumper corner, the OBB's extents and direction, and
 * every module in its own slot — compared against the reflected ORIGINAL
 * world points, never against a negated coordinate.
 */
function expectBodyReflected(
  original: Trajectory,
  mirrored: Trajectory,
  field: Pick<FieldPackage, 'widthM'> = REBUILT_2026,
  sampleIndex = 0,
): void {
  const a = original.samples[sampleIndex]!;
  const b = mirrored.samples[sampleIndex]!;
  const g = original.geometry;
  const h = mirrored.geometry;

  // Pose: x survives, y reflects, the heading direction has its sine negated.
  expect(b.x).toBe(a.x);
  expect(b.y).toBeCloseTo(field.widthM - a.y, 12);
  expect(Math.cos(b.heading)).toBeCloseTo(Math.cos(a.heading), 12);
  expect(Math.sin(b.heading)).toBeCloseTo(-Math.sin(a.heading), 12);

  // The box keeps its size and its forward offset; only the lateral one flips.
  expect(h.lengthM).toBe(g.lengthM);
  expect(h.widthM).toBe(g.widthM);
  expect(h.offsetX).toBe(g.offsetX);
  expect(h.offsetY).toBe(flipped(g.offsetY));

  // Bumper centre — what collision, field bounds and both painters consume.
  expectPoint(bumperCentre(b, h), reflected(bumperCentre(a, g), field.widthM));
  // The OBB is not resized or re-axed by the mirror: same half-extents on the
  // same axes (not swapped), direction = reflected heading.
  const box = poseToObb(b, h);
  expect(box.hl).toBeCloseTo(g.lengthM / 2, 12);
  expect(box.hw).toBeCloseTo(g.widthM / 2, 12);
  expect(Math.cos(box.angle)).toBeCloseTo(Math.cos(a.heading), 12);
  expect(Math.sin(box.angle)).toBeCloseTo(-Math.sin(a.heading), 12);

  // Every bumper corner: corner (sx, sy) of the mirrored body is the
  // reflection of corner (sx, −sy) of the original — the body's y flipped, so
  // the lateral sign swaps while the longitudinal one survives.
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
    expectPoint(
      worldPoint(b, sx * h.lengthM / 2 + h.offsetX, sy * h.widthM / 2 + h.offsetY),
      reflected(
        worldPoint(a, sx * g.lengthM / 2 + g.offsetX, -sy * g.widthM / 2 + g.offsetY),
        field.widthM,
      ),
    );
  }

  // Modules: same count, same order, each one the reflection of its own.
  expect(mirrored.moduleLocations).toHaveLength(original.moduleLocations.length);
  original.moduleLocations.forEach((m, i) => {
    const n = mirrored.moduleLocations[i]!;
    expect(n.x).toBe(m.x);
    expect(n.y).toBe(flipped(m.y));
    expectPoint(worldPoint(b, n.x, n.y), reflected(worldPoint(a, m.x, m.y), field.widthM));
  });
}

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

/** The official reference settings with a few fields overridden in memory; the file is never touched. */
const referenceWith = (patch: Record<string, unknown>): string => JSON.stringify({ ...settings, ...patch });

/** settings.json with the #473 offsets and an asymmetric front-left module (0.30, 0.14). */
const ISSUE_SETTINGS = { bumperOffsetX: 0.1, bumperOffsetY: -0.05, flModuleX: 0.30, flModuleY: 0.14 };
const issueProfile = () => parseRobotProfile(referenceWith(ISSUE_SETTINGS), 'reference/settings.json')!;
const ISSUE_GEOMETRY: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 };
/** Module order as the profile parser builds it: [fl, fr, bl, br]. */
const ISSUE_MODULES: ModuleLocation[] = [
  { x: 0.3, y: 0.14 },
  { x: 0.273, y: -0.273 },
  { x: -0.273, y: 0.273 },
  { x: -0.273, y: -0.273 },
];
const ISSUE_MODULES_MIRRORED: ModuleLocation[] = [
  { x: 0.3, y: -0.14 },
  { x: 0.273, y: 0.273 },
  { x: -0.273, y: -0.273 },
  { x: -0.273, y: 0.273 },
];

describe('#473: the reference profile with (0.1, −0.05) bumper offsets on Pickup.path', () => {
  const profile = issueProfile();
  const applied = applyProfileToTrajectory(parsePathFile(read('Pickup.path'), 'Pickup.path'), profile);

  it('reaches the trajectory as offsetY = −0.05 with the asymmetric module, before any mirroring', () => {
    expect(profile.geometry).toEqual(ISSUE_GEOMETRY);
    expect(profile.moduleLocations).toEqual(ISSUE_MODULES);
    expect(applied.geometry).toEqual(ISSUE_GEOMETRY);
    expect(applied.moduleLocations).toEqual(ISSUE_MODULES);
  });

  it('heading 0: the mirrored bumper centre is (x, W − y) of the original and the module y flips sign', () => {
    // Before the fix the mirrored centre was (2.1, 5.02) — 0.10 m = 2·offsetY
    // low — and the module still read +0.14.
    const original = { ...applied, samples: [{ t: 0, x: 2, y: 3, heading: 0, vx: 0, vy: 0, omega: 0 }], durationS: 0 };
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);

    expectBodyReflected(original, mirrored);
    expectPoint(bumperCentre(mirrored.samples[0]!, mirrored.geometry), { x: 2.1, y: W - 2.95 });
    expect(mirrored.geometry).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: 0.05 });
    expect(mirrored.moduleLocations).toEqual(ISSUE_MODULES_MIRRORED);
  });

  it('every generated Pickup.path sample (general headings): centre and modules land on the reflection', () => {
    const mirrored = mirrorAcrossLongAxis(applied, REBUILT_2026);
    expect(applied.samples.length).toBeGreaterThan(2);
    applied.samples.forEach((_, i) => expectBodyReflected(applied, mirrored, REBUILT_2026, i));
    // Timing, events and provenance are not the mirror's business.
    expect(mirrored.durationS).toBe(applied.durationS);
    expect(mirrored.events).toEqual(applied.events);
    expect(mirrored.timingSource).toBe(applied.timingSource);
  });
});

describe('hand-derived rigid-body reflection: local x survives, local y flips', () => {
  const eccentricNonSquare: RobotGeometry = { lengthM: 1.0, widthM: 0.8, offsetX: 0.15, offsetY: 0.2 };
  const bodies: Array<[string, RobotGeometry]> = [
    ['positive offsetY', { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0.2 }],
    ['negative offsetY', ISSUE_GEOMETRY],
    ['zero offsetY', { lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: 0 }],
    ['offsetX only', { lengthM: 0.9, widthM: 0.9, offsetX: -0.3, offsetY: 0 }],
    ['eccentric non-square', eccentricNonSquare],
  ];
  const headings: Array<[string, number]> = [
    ['0', 0],
    ['+π/2', Math.PI / 2],
    ['−π/2', -Math.PI / 2],
    ['π', Math.PI],
    ['−π', -Math.PI],
    ['general 0.7', 0.7],
    ['general −2.3', -2.3],
    ['general 2.9', 2.9],
    ['tiny 1e-9', 1e-9],
  ];

  // One test per body × heading so a failure names both.
  const cases = bodies.flatMap(([body, geometry]) =>
    headings.map(([at, heading]) => [`${body} at heading ${at}`, geometry, heading] as const));

  it.each(cases)('%s: the body is reflected', (_label, geometry, heading) => {
    const original = carried({ x: 2, y: 3, heading }, geometry, ISSUE_MODULES);
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    expectBodyReflected(original, mirrored);
  });

  it('the eccentric non-square box keeps length on its own axis (no swap) at ±π/2', () => {
    for (const heading of [Math.PI / 2, -Math.PI / 2]) {
      const original = carried({ x: 5, y: 4, heading }, eccentricNonSquare, ISSUE_MODULES);
      const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
      expectBodyReflected(original, mirrored);
      const box = poseToObb(mirrored.samples[0]!, mirrored.geometry);
      expect(box.hl).toBeCloseTo(0.5, 12);
      expect(box.hw).toBeCloseTo(0.4, 12);
      // The mirrored offset is (0.15, −0.2), rotated by the mirrored heading:
      // R(∓π/2)·(0.15, −0.2) = (∓0.2, ∓0.15) — rotated with the robot, never
      // re-axed by hand.
      const sign = heading > 0 ? -1 : 1;
      expect(box.cx).toBeCloseTo(5 + sign * 0.2, 12);
      expect(box.cy).toBeCloseTo(W - 4 + sign * 0.15, 12);
    }
  });

  it('is an involution: mirroring twice restores geometry, modules and samples bit-for-bit', () => {
    for (const [, geometry] of bodies) {
      const original = carried({ x: 2, y: 3, heading: -2.3 }, geometry, ISSUE_MODULES);
      const twice = mirrorAcrossLongAxis(mirrorAcrossLongAxis(original, REBUILT_2026), REBUILT_2026);
      expect(twice.geometry).toEqual(original.geometry);
      expect(twice.moduleLocations).toEqual(original.moduleLocations);
      expect(twice.samples).toEqual(original.samples);
      expect(Object.is(twice.geometry.offsetY, original.geometry.offsetY)).toBe(true);
      twice.moduleLocations.forEach((m, i) => expect(Object.is(m.y, original.moduleLocations[i]!.y)).toBe(true));
    }
  });
});

describe('module lists', () => {
  const pose: Pose2d = { x: 2, y: 3, heading: 0.7 };

  it('no modules stays empty; the renderer\'s default layout is the same symmetric set', () => {
    const original = carried(pose, ISSUE_GEOMETRY, []);
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    expectBodyReflected(original, mirrored);
    expect(mirrored.moduleLocations).toEqual([]);
    const chassis = { lengthM: 0.7, widthM: 0.7 };
    const layout = chassisModules(mirrored, chassis);
    const referenceLayout = chassisModules(original, chassis);
    expect(layout).toHaveLength(4);
    // Reflecting the default layout's own y gives the same set of positions.
    const key = (m: ModuleLocation): string => `${m.x},${m.y}`;
    expect(new Set(layout.map(key))).toEqual(new Set(referenceLayout.map((m) => key({ x: m.x, y: flipped(m.y) }))));
    expect(new Set(layout.map(key))).toEqual(new Set(referenceLayout.map(key)));
  });

  it('an asymmetric list keeps its order and length; each module keeps x and flips y', () => {
    const original = carried(pose, ISSUE_GEOMETRY, ISSUE_MODULES);
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    expectBodyReflected(original, mirrored);
    expect(mirrored.moduleLocations).toEqual(ISSUE_MODULES_MIRRORED);
  });

  it('a module on the centreline (y = 0) keeps +0, never −0', () => {
    const original = carried(pose, { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 }, [
      { x: 0.3, y: 0 },
      { x: -0.3, y: 0.2 },
    ]);
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    expectBodyReflected(original, mirrored);
    expect(Object.is(mirrored.moduleLocations[0]!.y, 0)).toBe(true);
    expect(mirrored.moduleLocations[1]!.y).toBe(-0.2);
    expect(Object.is(mirrored.geometry.offsetY, 0)).toBe(true);
  });
});

describe('the derived view never touches the source', () => {
  it('leaves the profile, its geometry object, the module list and the samples untouched', () => {
    const profile = issueProfile();
    const applied = applyProfileToTrajectory(parsePathFile(read('Pickup.path'), 'Pickup.path'), profile);
    // applyProfileToTrajectory hands the trajectory the profile's own geometry
    // object — a mirror that wrote into it would edit the team's profile.
    expect(applied.geometry).toBe(profile.geometry);
    expect(applied.moduleLocations).toBe(profile.moduleLocations);
    const geometrySnapshot = { ...profile.geometry };
    const moduleSnapshot = profile.moduleLocations.map((m) => ({ ...m }));
    const sampleSnapshot = applied.samples.map((s) => ({ ...s }));
    // Any in-place write into the source now throws (ESM strict mode).
    Object.freeze(profile.geometry);
    profile.moduleLocations.forEach((m) => Object.freeze(m));
    Object.freeze(profile.moduleLocations);

    const mirrored = mirrorAcrossLongAxis(applied, REBUILT_2026);

    expect(profile.geometry).toEqual(geometrySnapshot);
    expect(profile.geometry).toEqual(ISSUE_GEOMETRY);
    expect(profile.moduleLocations).toEqual(moduleSnapshot);
    expect(profile.moduleLocations).toEqual(ISSUE_MODULES);
    expect(profile.moduleLocations[0]).toEqual({ x: 0.3, y: 0.14 });
    expect(applied.geometry).toBe(profile.geometry);
    expect(applied.moduleLocations).toBe(profile.moduleLocations);
    expect(applied.samples).toEqual(sampleSnapshot);
    // The mirror hands out new objects for everything it changed.
    expect(mirrored.samples).not.toBe(applied.samples);
    expect(mirrored.geometry).not.toBe(applied.geometry);
    expect(mirrored.moduleLocations).not.toBe(applied.moduleLocations);
    mirrored.moduleLocations.forEach((m, i) => expect(m).not.toBe(applied.moduleLocations[i]));
    // Everything that is neither a pose nor a body coordinate is carried as is.
    expect(mirrored.events).toBe(applied.events);
    expect(mirrored.warnings).toBe(applied.warnings);
    expect(mirrored.regenFrom).toBe(applied.regenFrom);
    expect(mirrored.editable).toBe(applied.editable);
    expect(mirrored.geometrySource).toBe(applied.geometrySource);
  });
});

describe('compositions: the whole slot mirrors consistently', () => {
  const route = (id: string, from: Pose2d, to: Pose2d, seconds: number): Trajectory => {
    const n = Math.round(seconds * 20);
    const samples: TrajectorySample[] = Array.from({ length: n + 1 }, (_, i) => {
      const u = i / n;
      return {
        t: u * seconds,
        x: from.x + (to.x - from.x) * u,
        y: from.y + (to.y - from.y) * u,
        heading: from.heading + (to.heading - from.heading) * u,
        vx: 1.2,
        vy: -0.4,
        omega: 0.3,
      };
    });
    return {
      ...carried(from, ISSUE_GEOMETRY, ISSUE_MODULES, id),
      samples,
      durationS: seconds,
    };
  };
  const routeA = route('a', { x: 2, y: 3, heading: 0.3 }, { x: 3, y: 3.2, heading: 0.5 }, 2);
  const routeB = route('b', { x: 3, y: 3.2, heading: 0.5 }, { x: 4, y: 2.8, heading: -0.2 }, 2);
  const slot: SessionTrajectory = {
    ...makeSession(routeA),
    routeOptions: [
      { id: 'a', relPath: 'a.path', trajectory: routeA },
      { id: 'b', relPath: 'b.path', trajectory: routeB },
    ],
    sequence: { segments: [{ id: 's1', routeId: 'a', waitBeforeS: 0.5 }, { id: 's2', routeId: 'b', waitBeforeS: 1 }] },
  };
  // The alliance view mirrors the slot's current trajectory AND every route
  // option (web session-alliance.ts robotsForAlliance); core has no wrapper,
  // so the same derivation is spelled out here.
  const view: SessionTrajectory = {
    ...slot,
    trajectory: mirrorAcrossLongAxis(slot.trajectory, REBUILT_2026),
    routeOptions: slot.routeOptions!.map((option) => ({ ...option, trajectory: mirrorAcrossLongAxis(option.trajectory, REBUILT_2026) })),
  };

  it('poses, bumper centres and modules are the reflection through both segments, the wait and the park', () => {
    for (let t = 0; t <= 6.5 + 1e-9; t += 0.05) {
      const a = sampleStateAt(slot, t)!;
      const b = sampleStateAt(view, t)!;
      expect(b.x).toBeCloseTo(a.x, 12);
      expect(b.y).toBeCloseTo(W - a.y, 12);
      expect(Math.cos(b.heading)).toBeCloseTo(Math.cos(a.heading), 12);
      expect(Math.sin(b.heading)).toBeCloseTo(-Math.sin(a.heading), 12);
      expect(b.vx).toBeCloseTo(a.vx, 12);
      expect(b.vy).toBeCloseTo(-a.vy, 12);
      expect(b.omega).toBeCloseTo(-a.omega, 12);
      const poseA = samplePoseAt(slot, t);
      const poseB = samplePoseAt(view, t);
      expectPoint(
        bumperCentre(poseB, view.trajectory.geometry),
        reflected(bumperCentre(poseA, slot.trajectory.geometry)),
      );
      slot.trajectory.moduleLocations.forEach((m, i) => {
        const n = view.trajectory.moduleLocations[i]!;
        expectPoint(worldPoint(poseB, n.x, n.y), reflected(worldPoint(poseA, m.x, m.y)));
      });
    }
  });

  it('every resolved segment carries the reflected geometry and modules', () => {
    const original = resolveSequence(slot)!;
    const mirrored = resolveSequence(view)!;
    expect(original.map((s) => s.routeId)).toEqual(['a', 'b']);
    expect(mirrored.map((s) => [s.startS, s.endS])).toEqual(original.map((s) => [s.startS, s.endS]));
    original.forEach((segment, i) => {
      const m = mirrored[i]!.trajectory;
      expect(m.geometry).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: 0.05 });
      expect(m.moduleLocations).toEqual(ISSUE_MODULES_MIRRORED);
      segment.trajectory.samples.forEach((_, k) => {
        expectPoint(bumperCentre(m.samples[k]!, m.geometry), reflected(bumperCentre(segment.trajectory.samples[k]!, segment.trajectory.geometry)));
      });
    });
    // The renderer's module positions come from the view trajectory.
    expect(chassisModules(view.trajectory, { lengthM: 0.9, widthM: 0.9 })).toEqual(view.trajectory.moduleLocations);
    // The source slot is untouched.
    expect(slot.trajectory.geometry).toEqual(ISSUE_GEOMETRY);
    expect(slot.trajectory.moduleLocations).toEqual(ISSUE_MODULES);
    expect(slot.routeOptions!.map((o) => o.trajectory.geometry)).toEqual([ISSUE_GEOMETRY, ISSUE_GEOMETRY]);
    expect(slot.routeOptions!.map((o) => o.trajectory.moduleLocations)).toEqual([ISSUE_MODULES, ISSUE_MODULES]);
  });
});

describe('composes with the alliance flip in either order', () => {
  const geometry: RobotGeometry = { lengthM: 1.0, widthM: 0.8, offsetX: 0.15, offsetY: 0.2 };
  const pose: Pose2d = { x: 2, y: 3, heading: -2.3 };
  const original = carried(pose, geometry, ISSUE_MODULES);

  it('flip-then-mirror (the red view) and mirror-then-flip agree and both reflect the body', () => {
    const flipThenMirror = mirrorAcrossLongAxis(applyAllianceChange(original, 'red', REBUILT_2026), REBUILT_2026);
    const mirrorThenFlip = applyAllianceChange(mirrorAcrossLongAxis(original, REBUILT_2026), 'red', REBUILT_2026);
    expect(flipThenMirror.samples).toEqual(mirrorThenFlip.samples);
    expect(flipThenMirror.geometry).toEqual(mirrorThenFlip.geometry);
    expect(flipThenMirror.moduleLocations).toEqual(mirrorThenFlip.moduleLocations);

    for (const view of [flipThenMirror, mirrorThenFlip]) {
      expect(view.alliance).toBe('red');
      expectPoint(bumperCentre(view.samples[0]!, view.geometry), reflected(rotated180(bumperCentre(pose, geometry))));
      original.moduleLocations.forEach((m, i) => {
        const n = view.moduleLocations[i]!;
        expectPoint(worldPoint(view.samples[0]!, n.x, n.y), reflected(rotated180(worldPoint(pose, m.x, m.y))));
      });
      // The 180° flip is a rotation: the body keeps its own frame through it,
      // so the lateral flip belongs to the mirror alone.
      expect(applyAllianceChange(original, 'red', REBUILT_2026).geometry).toBe(geometry);
      expect(view.geometry.offsetX).toBe(geometry.offsetX);
      expect(view.geometry.offsetY).toBe(flipped(geometry.offsetY));
    }
  });
});

describe('what the consumers read: season override and visual geometry', () => {
  const years = [2022, 2023, 2024, 2025, 2026, 0, 2030];
  const pose: Pose2d = { x: 2, y: 3, heading: 0.7 };

  it('a file-geometry robot keeps the reflected offsets through the season override and the visual model', () => {
    const original = carried(pose, ISSUE_GEOMETRY, ISSUE_MODULES);
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    for (const year of years) {
      const robot = { trajectory: mirrored };
      const resolved = withSeasonGeometry(robot, year);
      expect(resolved).toBe(robot);
      const visual = robotVisualGeometry(resolved.trajectory, year);
      expect(visual.outer).toEqual({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: 0.05 });
      expect(visual.chassis.offsetX).toBe(0.1);
      expect(visual.chassis.offsetY).toBe(0.05);
      expect(chassisModules(resolved.trajectory, visual.chassis)).toEqual(ISSUE_MODULES_MIRRORED);
      expectPoint(bumperCentre(resolved.trajectory.samples[0]!, visual.outer), reflected(bumperCentre(pose, ISSUE_GEOMETRY)));
    }
  });

  it('a default-geometry robot takes the season rule-max box on both sides, centre on the pose', () => {
    const original: Trajectory = { ...carried(pose, DEFAULT_GEOMETRY, []), geometrySource: 'default' };
    const mirrored = mirrorAcrossLongAxis(original, REBUILT_2026);
    for (const year of years) {
      const outer = seasonRobotProfile(year).outer;
      const a = withSeasonGeometry({ trajectory: original }, year).trajectory.geometry;
      const b = withSeasonGeometry({ trajectory: mirrored }, year).trajectory.geometry;
      expect(b).toEqual(a);
      expect(b).toEqual(outer);
      expect(Object.is(b.offsetY, 0)).toBe(true);
      expectPoint(bumperCentre(mirrored.samples[0]!, b), reflected(bumperCentre(pose, a)));
      expect(Object.is(robotVisualGeometry(mirrored, year).chassis.offsetY, 0)).toBe(true);
    }
  });

  it('holds on every bundled field with that field\'s own width', () => {
    expect(FIELDS.length).toBeGreaterThan(1);
    for (const field of FIELDS) {
      const original = carried({ x: 2, y: 3, heading: 1.1 }, ISSUE_GEOMETRY, ISSUE_MODULES);
      const mirrored = mirrorAcrossLongAxis(original, field);
      expectBodyReflected(original, mirrored, field);
      const twice = mirrorAcrossLongAxis(mirrored, field);
      expect(twice.samples).toEqual(original.samples);
      expect(twice.geometry).toEqual(original.geometry);
      expect(twice.moduleLocations).toEqual(original.moduleLocations);
    }
  });
});

describe('verdicts the 0.10 m error flips (mirror invariance)', () => {
  const square: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };
  const poseA: Pose2d = { x: 2, y: 3, heading: 0 };
  // A with the #473 geometry: bumper centre y = 3 − 0.05, so y ∈ [2.50, 3.40].
  const mirrorAll = (robots: SessionTrajectory[]): SessionTrajectory[] =>
    robots.map((r) => ({ ...r, trajectory: mirrorAcrossLongAxis(r.trajectory, REBUILT_2026) }));

  it('collision: a neighbour overlapping A by 0.05 m still overlaps in the mirrored view (was missed)', () => {
    // B at (2.1, 2.1): y ∈ [1.65, 2.55] → overlaps A by 0.05 m.
    const pair = [standing(poseA, ISSUE_GEOMETRY, 'A'), standing({ x: 2.1, y: 2.1, heading: 0 }, square, 'B')];
    const expected = [{ aId: 'A', bId: 'B', startT: 0, endT: 1, kind: 'planned' }];
    expect(detectCollisions(pair)).toMatchObject(expected);
    // Mirrored: A's pose is (2, 5.07), its centre (2.1, 5.12) → y ∈ [4.67, 5.57];
    // B's pose (2.1, 5.97) → y ∈ [5.52, 6.42]. The un-flipped offsetY put A's
    // centre at 5.02 → y ∈ [4.57, 5.47], a 0.05 m gap: the collision vanished.
    expect(detectCollisions(mirrorAll(pair))).toMatchObject(expected);
  });

  it('collision: a neighbour 0.05 m clear of A stays clear in the mirrored view (was a false alarm)', () => {
    // B at (2.1, 3.9): y ∈ [3.45, 4.35] → 0.05 m clear of A.
    const pair = [standing(poseA, ISSUE_GEOMETRY, 'A'), standing({ x: 2.1, y: 3.9, heading: 0 }, square, 'B')];
    expect(detectCollisions(pair)).toEqual([]);
    // Mirrored B sits at (2.1, 4.17) → y ∈ [3.72, 4.62]; the un-flipped A
    // reached down to 4.57 and overlapped it by 0.05 m.
    expect(detectCollisions(mirrorAll(pair))).toEqual([]);
  });

  it('field bounds: 0.10 m through the near-side wall is reported on either side (was silent)', () => {
    // A at y = 0.40: bumper y ∈ [−0.10, 0.80] → 0.10 m past the y = 0 wall
    // (≥ the 0.0762 m tolerance). Mirrored to y = 7.67 the un-flipped offset
    // gave y ∈ [7.17, 8.02]: inside, nothing reported.
    const robot = standing({ x: 2, y: 0.4, heading: 0 }, ISSUE_GEOMETRY, 'A');
    expect(detectFieldBounds([robot], REBUILT_2026)).toMatchObject([{ robotId: 'A', edges: ['right'], maxPenetrationM: expect.closeTo(0.1, 12) }]);
    expect(detectFieldBounds(mirrorAll([robot]), REBUILT_2026)).toMatchObject([{ robotId: 'A', edges: ['left'], maxPenetrationM: expect.closeTo(0.1, 12) }]);
  });

  it('field bounds: a robot 0.05 m inside the far-side wall stays inside when mirrored (was a false alarm)', () => {
    // A at y = 7.67: bumper y ∈ [7.17, 8.02] → inside. Mirrored to y = 0.40
    // the un-flipped offset gave y ∈ [−0.10, 0.80] → 0.10 m out.
    const robot = standing({ x: 2, y: W - 0.4, heading: 0 }, ISSUE_GEOMETRY, 'A');
    expect(detectFieldBounds([robot], REBUILT_2026)).toEqual([]);
    expect(detectFieldBounds(mirrorAll([robot]), REBUILT_2026)).toEqual([]);
  });
});
