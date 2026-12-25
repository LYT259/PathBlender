import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  detectCollisions,
  makeSession,
  samplePoseAt,
  type CollisionInterval,
  type SessionTrajectory,
  type Trajectory,
  type TrajectorySample,
} from '../src';
import { obbOverlap, poseToObb } from '../src/collision/obb';

type Point = [t: number, x: number, y: number, heading?: number];

function robot(id: string, startDelayS: number, points: Point[]): SessionTrajectory {
  const samples: TrajectorySample[] = points.map(([t, x, y, heading = 0]) => ({
    t, x, y, heading, vx: 0, vy: 0, omega: 0,
  }));
  const trajectory: Trajectory = {
    id,
    name: id,
    teamName: id,
    teamNumber: '',
    source: 'ghostauto',
    alliance: 'blue',
    samples,
    durationS: samples.at(-1)?.t ?? 0,
    geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
  };
  return { ...makeSession(trajectory), startDelayS };
}

function linear(id: string, startDelayS: number, from: [number, number], to: [number, number], durationS = 1.5): SessionTrajectory {
  return robot(id, startDelayS, [[0, ...from], [durationS, ...to]]);
}

function crossing(): [SessionTrajectory, SessionTrajectory] {
  return [
    linear('A', 0, [5, 4], [11, 4]),
    linear('B', 0.5, [8, 1], [8, 7]),
  ];
}

function pairSet(hits: CollisionInterval[]): Set<string> {
  return new Set(hits.map((hit) => `${hit.aId}/${hit.bId}`));
}

function expectWitness(hit: CollisionInterval, a: SessionTrajectory, b: SessionTrajectory): void {
  const pa = samplePoseAt(a, hit.closestT);
  const pb = samplePoseAt(b, hit.closestT - hit.offsetS);
  expect(obbOverlap(poseToObb(pa, a.trajectory.geometry), poseToObb(pb, b.trajectory.geometry))).toBe(true);
  expect(pa).toEqual(hit.closestA);
  expect(pb).toEqual(hit.closestB);
  expect(hit.closestT).toBeGreaterThanOrEqual(hit.startT);
  expect(hit.closestT).toBeLessThanOrEqual(hit.endT);
  expect(Math.abs(hit.offsetS)).toBeLessThanOrEqual(2 * (hit.toleranceS ?? 0) + 1e-9);
}

describe('#428 tolerance monotonicity', () => {
  it('keeps the original crossing witness when tolerance grows from 0.5 to 1 s', () => {
    const [a, b] = crossing();
    expect(detectCollisions([a, b])).toHaveLength(0);
    for (const toleranceS of [0.5, 1]) {
      const hits = detectCollisions([a, b], { toleranceS });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.kind).toBe('tolerance');
      expect(hits[0]!.startT).toBeLessThanOrEqual(0.54);
      expect(hits[0]!.startT).toBeGreaterThanOrEqual(0);
      expect(hits[0]!.endT).toBeGreaterThanOrEqual(0.54);
      expect(hits[0]!.endT).toBeLessThanOrEqual(1.5);
      expectWitness(hits[0]!, a, b);
    }
    const [delayedA, delayedB] = crossing().map((st) => ({ ...st, startDelayS: 0.5 })) as [SessionTrajectory, SessionTrajectory];
    const nominal = detectCollisions([delayedA, delayedB]);
    expect(nominal).toHaveLength(1);
    expect(nominal[0]!.kind).toBe('planned');
    expect(nominal[0]!.offsetS).toBe(0);
    expect(nominal[0]!.startT).toBeCloseTo(1.04, 8);
    expect(nominal[0]!.endT).toBeCloseTo(1.46, 8);
    expectWitness(nominal[0]!, delayedA, delayedB);
  });

  it('never loses a pair while the 0.1 s control is increased then decreased', () => {
    const [a, b] = crossing();
    const ascending = Array.from({ length: 11 }, (_, i) => i / 10);
    const ascendingPairs = ascending.map((toleranceS) => pairSet(detectCollisions([a, b], { toleranceS })));
    for (let i = 1; i < ascending.length; i++) {
      for (const pair of ascendingPairs[i - 1]!) expect(ascendingPairs[i]!.has(pair)).toBe(true);
    }
    expect(ascendingPairs[0]!.size).toBe(0);
    expect(ascendingPairs[5]!.has('A/B')).toBe(true);
    expect(ascendingPairs[10]!.has('A/B')).toBe(true);
    for (const toleranceS of ascending.slice(0, -1).reverse()) {
      const index = Math.round(toleranceS * 10);
      expect(detectCollisions([a, b], { toleranceS })).toEqual(
        detectCollisions([a, b], { toleranceS: ascending[index]! }),
      );
    }
  });

  it('finds a legal offset outside the old five points with a non-integer tolerance and independent time step', () => {
    const [a, b] = crossing();
    const hits = detectCollisions([a, b], { toleranceS: 0.95, stepS: 0.03 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.offsetS).toBeCloseTo(-0.5, 10);
    expect(hits[0]!.closestT).toBeCloseTo(0.75, 10);
    expect([-1.9, -0.95, 0, 0.95, 1.9]).not.toContain(hits[0]!.offsetS);
    expectWitness(hits[0]!, a, b);
  });

  it('keeps genuinely separated robots clear at every tolerance', () => {
    const a = linear('A', 0, [5, 4], [11, 4]);
    const b = linear('B', 0.5, [8, 5.901], [8, 11.901]);
    for (const toleranceS of [0, 0.1, 0.37, 0.5, 0.95, 1]) {
      expect(detectCollisions([a, b], { toleranceS })).toHaveLength(0);
      expect(detectCollisions([b, a], { toleranceS })).toHaveLength(0);
    }
  });

  it('preserves the pair and reverses offset sign when robot input order is swapped', () => {
    const [a, b] = crossing();
    const forward = detectCollisions([a, b], { toleranceS: 1 });
    const swapped = detectCollisions([b, a], { toleranceS: 1 });
    expect(forward.length).toBeGreaterThan(0);
    expect(swapped).toHaveLength(forward.length);
    expect(swapped[0]!.aId).toBe('B');
    expect(swapped[0]!.bId).toBe('A');
    expect(Math.sign(swapped[0]!.offsetS)).toBe(-Math.sign(forward[0]!.offsetS));
    expect(swapped[0]!.minCenterDistanceM).toBeCloseTo(forward[0]!.minCenterDistanceM, 10);
    expect(swapped[0]!.relation).toBe(forward[0]!.relation);
    expectWitness(swapped[0]!, b, a);
  });

  it('retains tolerance and nominal risks on different pairs in a three-robot scan', () => {
    const [a, b] = crossing();
    const c = { ...robot('C', 0, [[0, 5, 4], [1.5, 5, 4]]), teamAlliance: 'red' as const };
    const hits = detectCollisions([a, b, c], { toleranceS: 1 });
    expect(pairSet(hits)).toEqual(new Set(['A/B', 'A/C']));
    const ab = hits.find((hit) => hit.aId === 'A' && hit.bId === 'B')!;
    const ac = hits.find((hit) => hit.aId === 'A' && hit.bId === 'C')!;
    expect(ab.kind).toBe('tolerance');
    expect(ab.relation).toBe('teammates');
    expect(ac.kind).toBe('planned');
    expect(ac.relation).toBe('opponents');
    expectWitness(ab, a, b);
    expectWitness(ac, a, c);
  });

  it('keeps planned semantics when nominal and tolerance windows touch', () => {
    const [a, b] = crossing().map((st) => ({ ...st, startDelayS: 0.5 })) as [SessionTrajectory, SessionTrajectory];
    const hits = detectCollisions([a, b], { toleranceS: 0.5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.kind === 'planned')).toBe(true);
    for (const hit of hits) expectWitness(hit, a, b);
  });
});

describe('#428 sampling and geometry boundaries', () => {
  it('includes exact start and end contacts without adding geometric tolerance', () => {
    const a = robot('A', 0, [[0, 0, 0], [0.1, 0, 0]]);
    const startB = linear('B', 0, [0.9, 0], [1, 0], 0.1);
    const start = detectCollisions([a, startB], { stepS: 0.02 });
    expect(start).toHaveLength(1);
    expect(start[0]!.startT).toBe(0);
    expect(start[0]!.endT).toBe(0);

    const endB = linear('B', 0, [1, 0], [0.9, 0], 0.1);
    const end = detectCollisions([a, endB], { stepS: 0.02 });
    expect(end).toHaveLength(1);
    expect(end[0]!.startT).toBeCloseTo(0.1, 10);
    expect(end[0]!.endT).toBeCloseTo(0.1, 10);
    expectWitness(end[0]!, a, endB);

    const separated = linear('B', 0, [0, 0.900001], [0, 0.900001], 0.1);
    expect(detectCollisions([a, separated], { stepS: 0.005 })).toHaveLength(0);
  });

  it('uses held start and end poses for stationary and hovering robots', () => {
    const a = robot('A', 0, [[0, 4, 4], [2, 4, 4]]);
    const leaving = linear('B', 0.5, [4, 4], [8, 4]);
    const startHits = detectCollisions([a, leaving], { stepS: 0.02 });
    expect(startHits[0]!.startT).toBe(0);
    expect(startHits[0]!.closestB).toEqual({ x: 4, y: 4, heading: 0 });

    const arriving = linear('B', 0, [0, 4], [4, 4]);
    const endHits = detectCollisions([a, arriving], { stepS: 0.02 });
    expect(endHits[0]!.endT).toBeCloseTo(activeEndT(a), 10);
    expect(endHits[0]!.closestB).toEqual({ x: 4, y: 4, heading: 0 });
  });

  it('covers a composed robot parked between multiple segments', () => {
    const first = linear('route-1', 0, [0, 0], [2, 0], 1).trajectory;
    const second = linear('route-2', 0, [2, 0], [3, 0], 1).trajectory;
    const a = makeSession(first);
    a.routeOptions = [
      { id: 'route-1', relPath: 'route-1.ghostauto', trajectory: first },
      { id: 'route-2', relPath: 'route-2.ghostauto', trajectory: second },
    ];
    a.sequence = { segments: [
      { id: 's1', routeId: 'route-1', waitBeforeS: 0 },
      { id: 's2', routeId: 'route-2', waitBeforeS: 3 },
    ] };
    const b = robot('B', 0, [[0, 2, 0], [5, 2, 0]]);
    const hits = detectCollisions([a, b], { toleranceS: 0.5, stepS: 0.25 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((hit) => hit.startT <= 2 && hit.endT >= 3.5)).toBe(true);
    for (const hit of hits) expectWitness(hit, a, b);
  });

  it('samples continuously changing heading and reports the corresponding pose', () => {
    const a = robot('A', 0, [[0, 4, 4], [1.5, 4, 4]]);
    const b = robot('B', 0, [[0, 4, 1, 0], [1.5, 4, 7, Math.PI / 2]]);
    const hits = detectCollisions([a, b], { stepS: 0.02 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.closestB.heading).toBeGreaterThan(0);
    expect(hits[0]!.closestB.heading).toBeLessThan(Math.PI / 2);
    expectWitness(hits[0]!, a, b);
  });

  it('makes the residual time-grid error explicit with a high-speed short crossing', () => {
    const a = robot('A', 0, [[0, 0, 0], [0.02, 0, 0]]);
    const b = linear('B', 0, [-4, 0], [4, 0], 0.02);
    expect(detectCollisions([a, b], { stepS: 0.02 })).toHaveLength(0);
    const hits = detectCollisions([a, b], { stepS: 0.005 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.closestT).toBeCloseTo(0.01, 10);
    expectWitness(hits[0]!, a, b);
  });

  it('rejects non-finite scan options and still accepts empty input', () => {
    expect(detectCollisions([], { toleranceS: 1 })).toEqual([]);
    const [a, b] = crossing();
    for (const stepS of [0, -0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => detectCollisions([a, b], { stepS })).toThrow(RangeError);
    }
    for (const toleranceS of [-0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => detectCollisions([a, b], { toleranceS })).toThrow(RangeError);
    }
  });
});
