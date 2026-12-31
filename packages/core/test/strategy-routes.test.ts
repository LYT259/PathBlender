/**
 * Route search behaviour (Phase 2 · batch 1 · task 13).
 *
 * Fixture: three fixed slots A (4 routes), B (5 routes), C (3 routes) on a
 * synthetic 16.54 m × 8.07 m field. Every route is a straight lane at a
 * constant speed (two samples, linear in between) and every robot carries a
 * 0.9 m bumper square, so an independent closed-form model (`refPose` plus
 * axis-aligned square overlap) predicts every pair without touching the
 * production search or the Core detectors. A1 and B1 cross at the field
 * centre at the same instant; C1 and C2 stay clear of everything; A3 drives
 * through a synthetic obstacle; B5 and C3 leave the field.
 *
 * Expected rankings are computed by an independent full enumeration with
 * its own comparator — never by the production sort.
 */
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  makeSession,
  minimumSeparation,
  mirrorAcrossLongAxis,
  samplePoseAt,
  type AutoSequenceSegment,
  type FieldObstacle,
  type FieldPackage,
  type SessionTrajectory,
  type Trajectory,
} from '../src';
import {
  ROUTE_SEARCH_DEFAULT_BUDGET,
  ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES,
  ROUTE_SEARCH_DEFAULT_LIMIT,
  ROUTE_SEARCH_MAX_BUDGET,
  ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT,
  ROUTE_SEARCH_MAX_SLOTS,
  searchRouteCombinations,
  type Assessment,
  type Evaluate,
  type PickedRoute,
  type RouteCandidateOption,
  type RouteRef,
  type RouteSearchInput,
  type RouteSearchResult,
  type RouteSlotCandidates,
} from '../src/strategy/route-search';

/* ------------------------------------------------------------------ */
/* Synthetic fixture                                                   */
/* ------------------------------------------------------------------ */

type XY = readonly [number, number];

/** Explicit synthetic field; no season data is used. */
const FIELD: FieldPackage = {
  id: 'synthetic-route-search',
  name: 'Synthetic route-search field',
  year: 2026,
  autoPeriodS: 15,
  lengthM: 16.54,
  widthM: 8.07,
};
const CENTER: XY = [FIELD.lengthM / 2, FIELD.widthM / 2];
/** Bumper square of every synthetic robot, metres. */
const BUMPER = 0.9;
const GEOMETRY = { lengthM: BUMPER, widthM: BUMPER, offsetX: 0, offsetY: 0 };
/** A convex synthetic block A3 drives straight through. */
const OBSTACLE: FieldObstacle = {
  id: 'synthetic-block',
  name: 'Synthetic block',
  hull: [{ x: 5.5, y: 5.5 }, { x: 6.5, y: 5.5 }, { x: 6.5, y: 6.5 }, { x: 5.5, y: 6.5 }],
  zMinM: 0,
  zMaxM: 0.5,
};

interface RouteSpec {
  from: XY;
  to: XY;
  /** Constant speed along the lane, m/s. */
  speed: number;
  /** The robot's own start delay, seconds. */
  delayS: number;
}

const ROUTE_SPECS: Record<string, RouteSpec> = {
  A1: { from: [2.27, 4.035], to: [14.27, 4.035], speed: 2, delayS: 0 }, // centre lane, centre at t = 3
  A2: { from: [2.27, 1.5], to: [14.27, 1.5], speed: 2, delayS: 0 }, // lower lane
  A3: { from: [4, 6], to: [8, 6], speed: 1, delayS: 0 }, // through the synthetic block
  A4: { from: [2.27, 4.035], to: [14.27, 4.035], speed: 2, delayS: 2 }, // A1 two seconds later
  B1: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 0 }, // centre column, centre at t = 3
  B2: { from: [2, 7.2], to: [6, 7.2], speed: 1, delayS: 0 }, // top-left lane
  B3: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 3 }, // B1 three seconds later
  B4: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 1 }, // B1 one second later
  B5: { from: [8.27, 1.035], to: [8.27, 8.5], speed: 1, delayS: 0 }, // leaves the field at the top
  C1: { from: [0.6, 0.6], to: [1.0, 0.6], speed: 0.5, delayS: 0 }, // far corner, away from the crossing
  C2: { from: [15.7, 0.5], to: [15.3, 0.5], speed: 0.5, delayS: 0 }, // opposite far corner
  C3: { from: [15.9, 2.0], to: [16.9, 2.0], speed: 0.5, delayS: 0 }, // leaves the field on the right
};
const SLOT_ROUTES: Record<string, readonly string[]> = {
  A: ['A1', 'A2', 'A3', 'A4'],
  B: ['B1', 'B2', 'B3', 'B4', 'B5'],
  C: ['C1', 'C2', 'C3'],
};
const SLOT_TEAMS: Record<string, string> = { A: '1000', B: '2000', C: '3000' };

function straightRoute(routeId: string): Trajectory {
  const spec = ROUTE_SPECS[routeId]!;
  const distance = Math.hypot(spec.to[0] - spec.from[0], spec.to[1] - spec.from[1]);
  const durationS = distance / spec.speed;
  const heading = Math.atan2(spec.to[1] - spec.from[1], spec.to[0] - spec.from[0]);
  const vx = Math.cos(heading) * spec.speed;
  const vy = Math.sin(heading) * spec.speed;
  const slot = routeId[0]!;
  return {
    id: `traj-${routeId}`,
    name: `${routeId}.traj`,
    teamName: `Synthetic ${slot}`,
    teamNumber: SLOT_TEAMS[slot]!,
    source: 'choreo-traj',
    alliance: 'blue',
    samples: [
      { t: 0, x: spec.from[0], y: spec.from[1], heading, vx, vy, omega: 0 },
      { t: durationS, x: spec.to[0], y: spec.to[1], heading, vx, vy, omega: 0 },
    ],
    durationS,
    geometry: { ...GEOMETRY },
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
  };
}

/** A fresh robot playing `routeId`, keeping the route's own delay. */
function makeRobot(routeId: string, overrides: Partial<SessionTrajectory> = {}): SessionTrajectory {
  return { ...makeSession(straightRoute(routeId)), startDelayS: ROUTE_SPECS[routeId]!.delayS, ...overrides };
}

function fixtureSlots(): RouteSlotCandidates[] {
  return Object.entries(SLOT_ROUTES).map(([slotId, routeIds]) => ({
    slotId,
    options: routeIds.map((routeId) => ({ routeId, robot: makeRobot(routeId), label: `${slotId}/${routeId}.traj` })),
  }));
}

const keyOf = (picks: readonly { slotId: string; routeId: string }[]): string =>
  picks.map((pick) => `${pick.slotId}=${pick.routeId}`).join('|');
const NO_BUDGET_CAP = 1000;

/* ------------------------------------------------------------------ */
/* Independent closed-form model of the fixture                        */
/* ------------------------------------------------------------------ */

function refPose(routeId: string, t: number): XY {
  const spec = ROUTE_SPECS[routeId]!;
  const distance = Math.hypot(spec.to[0] - spec.from[0], spec.to[1] - spec.from[1]);
  const f = Math.min(1, Math.max(0, (t - spec.delayS) / (distance / spec.speed)));
  return [spec.from[0] + (spec.to[0] - spec.from[0]) * f, spec.from[1] + (spec.to[1] - spec.from[1]) * f];
}

/** Two axis-aligned bumper squares overlap when both axis gaps are below the side length. */
function refOverlap(a: XY, b: XY): boolean {
  return Math.abs(a[0] - b[0]) < BUMPER && Math.abs(a[1] - b[1]) < BUMPER;
}

const T_MAX = 12;
const T_STEP = 0.005;

function refPair(a: string, b: string): { overlapSamples: number; minClearanceM: number } {
  let overlapSamples = 0;
  let minClearanceM = Number.POSITIVE_INFINITY;
  for (let t = 0; t <= T_MAX; t += T_STEP) {
    const pa = refPose(a, t);
    const pb = refPose(b, t);
    if (refOverlap(pa, pb)) overlapSamples++;
    // Separation margin: how far the larger axis gap is beyond touching.
    minClearanceM = Math.min(minClearanceM, Math.max(Math.abs(pa[0] - pb[0]), Math.abs(pa[1] - pb[1])) - BUMPER);
  }
  return { overlapSamples, minClearanceM };
}

const BOUNDS_TOLERANCE_M = 0.0762;
/** Deepest bumper penetration beyond a wall over the whole timeline; negative when inside. */
function refBoundsDepth(routeId: string): number {
  let depth = -Number.POSITIVE_INFINITY;
  for (let t = 0; t <= T_MAX; t += T_STEP) {
    const [x, y] = refPose(routeId, t);
    const h = BUMPER / 2;
    depth = Math.max(depth, x + h - FIELD.lengthM, -x + h, y + h - FIELD.widthM, -y + h);
  }
  return depth;
}

/** Deepest overlap with the synthetic block (axis-aligned SAT depth); 0 when clear of it. */
function refObstacleDepth(routeId: string): number {
  let depth = 0;
  const h = BUMPER / 2;
  for (let t = 0; t <= T_MAX; t += T_STEP) {
    const [x, y] = refPose(routeId, t);
    const ox = Math.min(x + h, 6.5) - Math.max(x - h, 5.5);
    const oy = Math.min(y + h, 6.5) - Math.max(y - h, 5.5);
    if (ox > 0 && oy > 0) depth = Math.max(depth, Math.min(ox, oy));
  }
  return depth;
}

interface RefCombo {
  routes: string[];
  key: string;
  status: 'clear' | 'conflict';
  conflicts: string[];
}

/** Full independent enumeration of the fixture with the closed-form model. */
function referenceCombos(): RefCombo[] {
  const combos: RefCombo[] = [];
  for (const a of SLOT_ROUTES.A!) {
    for (const b of SLOT_ROUTES.B!) {
      for (const c of SLOT_ROUTES.C!) {
        const conflicts: string[] = [];
        const pair = (x: string, y: string): void => {
          if (refPair(x, y).overlapSamples > 0) conflicts.push(`${x}~${y}`);
        };
        pair(a, b);
        pair(a, c);
        pair(b, c);
        for (const route of [a, b, c]) {
          if (refBoundsDepth(route) >= BOUNDS_TOLERANCE_M) conflicts.push(`${route}:bounds`);
          if (refObstacleDepth(route) >= BOUNDS_TOLERANCE_M) conflicts.push(`${route}:obstacle`);
        }
        combos.push({ routes: [a, b, c], key: `A=${a}|B=${b}|C=${c}`, status: conflicts.length ? 'conflict' : 'clear', conflicts });
      }
    }
  }
  return combos;
}

function* cartesian<T>(groups: readonly (readonly T[])[]): Generator<T[]> {
  if (groups.length === 0) {
    yield [];
    return;
  }
  const [head, ...rest] = groups;
  for (const item of head!) {
    for (const tail of cartesian(rest)) yield [item, ...tail];
  }
}

/* ------------------------------------------------------------------ */
/* Evaluator helpers                                                   */
/* ------------------------------------------------------------------ */

const CLEAR: Assessment = {
  status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0,
  finishS: 6, minCenterDistanceM: 1.5, reasons: [],
};
const allClear: Evaluate = () => ({ ...CLEAR });

function recorded(evaluate: Evaluate): { evaluate: Evaluate; calls: string[][]; objects: PickedRoute[][] } {
  const calls: string[][] = [];
  const objects: PickedRoute[][] = [];
  return {
    calls,
    objects,
    evaluate: (picks) => {
      calls.push(picks.map((pick) => pick.routeId));
      objects.push([...picks]);
      return evaluate(picks);
    },
  };
}

function scripted(table: Record<string, Partial<Assessment>>): Evaluate {
  return (picks) => ({ ...CLEAR, ...(table[keyOf(picks)] ?? {}) });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded synthetic assessments over the whole fixture, quantized so ties are common. */
function syntheticAssessments(seed: number): Map<string, Assessment> {
  const rand = mulberry32(seed);
  const table = new Map<string, Assessment>();
  for (const [a, b, c] of cartesian([SLOT_ROUTES.A!, SLOT_ROUTES.B!, SLOT_ROUTES.C!])) {
    const roll = rand();
    const status = roll < 0.55 ? 'clear' : roll < 0.75 ? 'conflict' : roll < 0.9 ? 'unknown' : 'invalid';
    table.set(`A=${a}|B=${b}|C=${c}`, {
      status,
      plannedPairs: status === 'conflict' ? 1 : 0,
      tolerancePairs: status === 'unknown' ? 1 : 0,
      boundsHits: 0,
      obstacleHits: 0,
      finishS: rand() < 0.15 ? null : Math.round((4 + rand() * 4) * 2) / 2,
      minCenterDistanceM: rand() < 0.15 ? null : Math.round(rand() * 12) / 4,
      reasons: [`synthetic ${status}`],
    });
  }
  return table;
}

/** Independent top-K with its own comparator and its own full enumeration. */
function independentTopK(table: Map<string, Assessment>, limit: number): string[][] {
  const rows = [...table.entries()]
    .filter(([, assessment]) => assessment.status === 'clear')
    .map(([key, assessment]) => ({ routes: key.split('|').map((part) => part.split('=')[1]!), key, assessment }));
  rows.sort((x, y) => {
    const fx = x.assessment.finishS ?? Number.POSITIVE_INFINITY;
    const fy = y.assessment.finishS ?? Number.POSITIVE_INFINITY;
    if (fx !== fy) return fx < fy ? -1 : 1;
    const dx = x.assessment.minCenterDistanceM ?? Number.NEGATIVE_INFINITY;
    const dy = y.assessment.minCenterDistanceM ?? Number.NEGATIVE_INFINITY;
    if (dx !== dy) return dx > dy ? -1 : 1;
    for (let i = 0; i < x.routes.length; i++) {
      if (x.routes[i] !== y.routes[i]) return x.routes[i]! < y.routes[i]! ? -1 : 1;
    }
    return 0;
  });
  return rows.slice(0, limit).map((row) => row.routes);
}

/**
 * Test adapter over the real Core detectors. It implements the shared
 * Assessment semantics (unordered slot pairs, nominal priority, interval
 * counts, nominal minimum centre distance) so the search can be driven by
 * genuine collision, bounds and obstacle results. Its status policy is a
 * test policy, not task 12's evaluator.
 */
function realDetectorEvaluate(options: { toleranceS?: number } = {}): Evaluate {
  return (picks) => {
    const robots = picks.map((pick) => pick.robot);
    const slotOf = new Map(robots.map((robot, index) => [robot.trajectory.id, picks[index]!.slotId]));
    const planned = new Set<string>();
    const tolerance = new Set<string>();
    for (const hit of detectCollisions(robots, { toleranceS: options.toleranceS ?? 0 })) {
      const pair = [slotOf.get(hit.aId) ?? hit.aId, slotOf.get(hit.bId) ?? hit.bId].sort().join('~');
      (hit.kind === 'planned' ? planned : tolerance).add(pair);
    }
    const toleranceOnly = [...tolerance].filter((pair) => !planned.has(pair));
    const boundsHits = detectFieldBounds(robots, FIELD).length;
    const obstacleHits = detectObstacleCollisions(robots, [OBSTACLE]).length;
    const separation = minimumSeparation(robots);
    const reasons = [
      ...[...planned].map((pair) => `planned overlap ${pair}`),
      ...toleranceOnly.map((pair) => `tolerance-only overlap ${pair}`),
      ...(boundsHits ? [`field bounds ${boundsHits}`] : []),
      ...(obstacleHits ? [`obstacle ${obstacleHits}`] : []),
    ];
    const plannedPairs = planned.size;
    const tolerancePairs = toleranceOnly.length;
    const status = plannedPairs + boundsHits + obstacleHits > 0 ? 'conflict' : tolerancePairs > 0 ? 'unknown' : 'clear';
    return {
      status,
      plannedPairs,
      tolerancePairs,
      boundsHits,
      obstacleHits,
      finishS: Math.max(...robots.map((robot) => activeEndT(robot))),
      minCenterDistanceM: separation ? separation.distanceM : null,
      reasons,
    };
  };
}

function pickFrom(slots: readonly RouteSlotCandidates[], choices: Record<string, string>): PickedRoute[] {
  return slots
    .filter((slot) => choices[slot.slotId] !== undefined)
    .map((slot) => {
      const option = slot.options.find((candidate) => candidate.routeId === choices[slot.slotId])!;
      return { slotId: slot.slotId, routeId: option.routeId, robot: option.robot };
    });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Fixture self-checks                                                 */
/* ------------------------------------------------------------------ */

describe('route-search synthetic fixture', () => {
  it('has A1 and B1 meet at the field centre at the same instant, with C1 far away', () => {
    const a1 = makeRobot('A1');
    const b1 = makeRobot('B1');
    expect(samplePoseAt(a1, 3)).toEqual({ x: CENTER[0], y: CENTER[1], heading: 0 });
    expect(samplePoseAt(b1, 3)).toEqual({ x: CENTER[0], y: CENTER[1], heading: Math.PI / 2 });
    expect(Math.hypot(refPose('C1', 3)[0] - CENTER[0], refPose('C1', 3)[1] - CENTER[1])).toBeGreaterThan(8);
    expect(detectCollisions([a1, b1]).map((hit) => hit.kind)).toEqual(['planned']);
  });

  it('keeps every pair either clearly overlapping or clearly apart', () => {
    const routes = Object.keys(ROUTE_SPECS);
    for (let i = 0; i < routes.length; i++) {
      for (let j = i + 1; j < routes.length; j++) {
        const { overlapSamples, minClearanceM } = refPair(routes[i]!, routes[j]!);
        if (overlapSamples > 0) {
          // Long enough that the 0.02 s detector lattice cannot step over it.
          expect(overlapSamples * T_STEP).toBeGreaterThanOrEqual(0.1);
        } else {
          expect(minClearanceM).toBeGreaterThanOrEqual(0.05);
        }
      }
    }
  });

  it('gives the bounds and obstacle routes decisive hits and the others clear margins', () => {
    for (const route of Object.keys(ROUTE_SPECS)) {
      const depth = refBoundsDepth(route);
      if (route === 'B5' || route === 'C3') expect(depth).toBeGreaterThan(0.5);
      else expect(depth).toBeLessThan(-0.04);
      const obstacle = refObstacleDepth(route);
      if (route === 'A3') expect(obstacle).toBeGreaterThan(0.5);
      else expect(obstacle).toBe(0);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Enumeration and accounting                                          */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · enumeration', () => {
  it('evaluates exactly the 60 distinct 4×5×3 combinations when nothing is filtered', () => {
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, recorder.evaluate);
    expect(result.status).toBe('completed');
    expect(result.stopReason).toBe('exhausted');
    expect(result.exhaustive).toBe(true);
    expect(result.optimalGuaranteed).toBe(true);
    expect(result.scale).toMatchObject({ slots: 3, rawOptions: 12, rawSpace: 60, effectiveOptions: 12, effectiveSpace: 60, enumerated: 60, evaluated: 60, baselineEvaluations: 0, evaluationsTotal: 60, reusedBaseline: 0, unvisited: 0 });
    expect(result.scale.rawOptionsPerSlot).toEqual([4, 5, 3]);
    expect(result.scale.groups).toEqual([{ alliance: 'blue', optionsPerSlot: [4, 5, 3], space: 60 }]);
    expect(result.budget).toEqual({ limit: NO_BUDGET_CAP, used: 60, baselineIncluded: true });
    const distinct = new Set(recorder.calls.map((routes) => routes.join(',')));
    expect(recorder.calls).toHaveLength(60);
    expect(distinct.size).toBe(60);
    const expected = [...cartesian([SLOT_ROUTES.A!, SLOT_ROUTES.B!, SLOT_ROUTES.C!])].map((routes) => routes.join(','));
    expect([...distinct].sort()).toEqual(expected.sort());
    // Odometer order: last slot fastest.
    expect(recorder.calls.slice(0, 4)).toEqual([['A1', 'B1', 'C1'], ['A1', 'B1', 'C2'], ['A1', 'B1', 'C3'], ['A1', 'B2', 'C1']]);
    expect(result.recommended).toHaveLength(ROUTE_SEARCH_DEFAULT_LIMIT);
    expect(result.conflicts).toEqual({ count: 0, reasonCounts: [], examples: [] });
  });

  it('hands the caller’s own robot objects to evaluate, untouched', () => {
    const slots = fixtureSlots();
    const recorder = recorded(allClear);
    searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, recorder.evaluate);
    const byKey = new Map(slots.flatMap((slot) => slot.options.map((option) => [`${slot.slotId}=${option.routeId}`, option.robot])));
    for (const picks of recorder.objects) {
      expect(picks.map((pick) => pick.slotId)).toEqual(['A', 'B', 'C']);
      for (const pick of picks) expect(pick.robot).toBe(byKey.get(`${pick.slotId}=${pick.routeId}`));
    }
  });

  it('enumerates the 12 combinations left after locking one B route', () => {
    const recorder = recorded(allClear);
    const result = searchRouteCombinations(
      { slots: fixtureSlots(), locked: [{ slotId: 'B', routeId: 'B2' }], budget: NO_BUDGET_CAP },
      recorder.evaluate,
    );
    expect(result.scale).toMatchObject({ lockedSlots: 1, effectiveSpace: 12, enumerated: 12, evaluationsTotal: 12 });
    expect(result.scale.groups).toEqual([{ alliance: 'blue', optionsPerSlot: [4, 1, 3], space: 12 }]);
    expect(recorder.calls.every(([, b]) => b === 'B2')).toBe(true);
  });

  it('leaves excluded routes out of the space and counts them', () => {
    const excluded: RouteRef[] = [{ slotId: 'A', routeId: 'A3' }, { slotId: 'C', routeId: 'C3' }];
    const result = searchRouteCombinations({ slots: fixtureSlots(), excluded, budget: NO_BUDGET_CAP }, allClear);
    expect(result.scale).toMatchObject({ excludedOptions: 2, effectiveOptions: 10, effectiveSpace: 30, enumerated: 30, evaluationsTotal: 30 });
  });

  it('keeps route ids that repeat across slots apart (same file name, two teams)', () => {
    const slots: RouteSlotCandidates[] = [
      { slotId: 'A', options: ['L1', 'L2'].map((routeId, i) => ({ routeId, robot: makeRobot(i ? 'A2' : 'A1') })) },
      { slotId: 'B', options: ['L1', 'L2'].map((routeId, i) => ({ routeId, robot: makeRobot(i ? 'B2' : 'B1') })) },
    ];
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, recorder.evaluate);
    expect(result.scale.evaluationsTotal).toBe(4);
    expect(new Set(result.recommended.map((item) => item.key))).toEqual(
      new Set(['A=L1|B=L1', 'A=L1|B=L2', 'A=L2|B=L1', 'A=L2|B=L2']));
  });

  it('searches a single slot on its own', () => {
    const slots: RouteSlotCandidates[] = [{ slotId: 'A', options: ['A1', 'A2', 'A3'].map((routeId) => ({ routeId, robot: makeRobot(routeId) })) }];
    const evaluate = scripted({ 'A=A2': { finishS: 5 }, 'A=A3': { finishS: 7 } });
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, evaluate);
    expect(result.scale.evaluationsTotal).toBe(3);
    expect(result.recommended.map((item) => item.key)).toEqual(['A=A2', 'A=A1', 'A=A3']);
  });

  it('is deterministic: the same inputs give a byte-identical result', () => {
    const run = (): string => JSON.stringify(searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, allClear));
    expect(run()).toBe(run());
  });

  it('never modifies its inputs', () => {
    const slots = deepFreeze(fixtureSlots());
    const current = deepFreeze(pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' }));
    const locked = deepFreeze([{ slotId: 'B', routeId: 'B1' }]);
    const excluded = deepFreeze([{ slotId: 'A', routeId: 'A3' }]);
    const before = JSON.stringify({ slots, current, locked, excluded });
    expect(() => searchRouteCombinations({ slots, current, locked, excluded, budget: 50 }, allClear)).not.toThrow();
    expect(JSON.stringify({ slots, current, locked, excluded })).toBe(before);
  });
});

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · ranking', () => {
  it('matches an independent full enumeration for the top K (several seeds and K values)', () => {
    for (const seed of [1, 7, 42, 2024]) {
      const table = syntheticAssessments(seed);
      const evaluate: Evaluate = (picks) => table.get(keyOf(picks))!;
      for (const limit of [1, 5, 10, 60]) {
        const result = searchRouteCombinations({ slots: fixtureSlots(), limit, budget: NO_BUDGET_CAP }, evaluate);
        expect(result.recommended.map((item) => item.picks.map((pick) => pick.routeId))).toEqual(independentTopK(table, limit));
        expect(result.recommended.map((item) => item.rank)).toEqual(result.recommended.map((_, index) => index + 1));
      }
    }
  });

  it('counts every non-clear status into its own group with reasons', () => {
    const table = syntheticAssessments(3);
    const evaluate: Evaluate = (picks) => table.get(keyOf(picks))!;
    const result = searchRouteCombinations({ slots: fixtureSlots(), limit: 60, budget: NO_BUDGET_CAP, groupExamples: 4 }, evaluate);
    const count = (status: string): number => [...table.values()].filter((assessment) => assessment.status === status).length;
    expect(result.recommended).toHaveLength(count('clear'));
    expect(result.conflicts.count).toBe(count('conflict'));
    expect(result.unknown.count).toBe(count('unknown'));
    expect(result.invalid.count).toBe(count('invalid'));
    expect(result.conflicts.examples.length).toBe(Math.min(4, count('conflict')));
    expect(result.unknown.reasonCounts).toEqual([{ reason: 'synthetic unknown', count: count('unknown') }]);
    expect(result.conflicts.examples.map((item) => item.key)).toEqual(
      [...cartesian([SLOT_ROUTES.A!, SLOT_ROUTES.B!, SLOT_ROUTES.C!])]
        .map((routes) => `A=${routes[0]}|B=${routes[1]}|C=${routes[2]}`)
        .filter((key) => table.get(key)!.status === 'conflict')
        .slice(0, 4));
    expect(result.recommended.every((item) => item.assessment.status === 'clear')).toBe(true);
  });

  it('breaks ties by stable id order', () => {
    const result = searchRouteCombinations({ slots: fixtureSlots(), limit: 60, budget: NO_BUDGET_CAP }, allClear);
    expect(result.recommended.map((item) => item.key)).toEqual(
      [...cartesian([SLOT_ROUTES.A!, SLOT_ROUTES.B!, SLOT_ROUTES.C!])].map((routes) => `A=${routes[0]}|B=${routes[1]}|C=${routes[2]}`));
  });

  it('never lets an unknown metric win: null finish sorts last, null distance sorts last within a finish', () => {
    const table: Record<string, Partial<Assessment>> = {
      'A=A1|B=B1|C=C1': { finishS: 8, minCenterDistanceM: 5 },
      'A=A2|B=B1|C=C1': { finishS: 6, minCenterDistanceM: null },
      'A=A3|B=B1|C=C1': { finishS: 6, minCenterDistanceM: 0.2 },
      'A=A4|B=B1|C=C1': { finishS: null, minCenterDistanceM: 99 },
    };
    const slots = fixtureSlots();
    const result = searchRouteCombinations({ slots, locked: [{ slotId: 'B', routeId: 'B1' }, { slotId: 'C', routeId: 'C1' }], budget: NO_BUDGET_CAP }, scripted(table));
    expect(result.recommended.map((item) => item.key)).toEqual(['A=A3|B=B1|C=C1', 'A=A2|B=B1|C=C1', 'A=A1|B=B1|C=C1', 'A=A4|B=B1|C=C1']);
    expect(result.recommended.map((item) => item.notes)).toEqual([[], ['unknown-metrics'], [], ['unknown-metrics']]);
  });

  it('keeps a clear verdict with confirmed hits out of the recommendations and reports its full evidence under conflicts', () => {
    const slots = fixtureSlots();
    const result = searchRouteCombinations(
      { slots, limit: 60, budget: NO_BUDGET_CAP },
      scripted({
        'A=A1|B=B1|C=C1': { tolerancePairs: 1 },
        'A=A2|B=B1|C=C1': { plannedPairs: 1, obstacleHits: 2, reasons: ['planned overlap A~B', 'obstacle 2'] },
      }),
    );
    const byKey = new Map(result.recommended.map((item) => [item.key, item]));
    // A tolerance-only pair is no confirmed hit by the shared contract: still recommended, still flagged.
    expect(byKey.get('A=A1|B=B1|C=C1')!.notes).toEqual(['tolerance-pairs']);
    expect(byKey.get('A=A1|B=B1|C=C1')!.assessment.tolerancePairs).toBe(1);
    // Confirmed hits contradict the verdict (#465): never recommended, filed once under conflicts with everything it said.
    expect(byKey.has('A=A2|B=B1|C=C1')).toBe(false);
    expect(result.recommended).toHaveLength(59);
    expect(result.recommended.every((item) => item.notes.length === 0 || item.notes.includes('tolerance-pairs'))).toBe(true);
    expect(result.conflicts.count).toBe(1);
    expect(result.conflicts.reasonCounts).toEqual([{ reason: 'obstacle 2', count: 1 }, { reason: 'planned overlap A~B', count: 1 }]);
    const [record] = result.conflicts.examples;
    expect(record).toMatchObject({
      key: 'A=A2|B=B1|C=C1', ordinal: 15, alliance: 'blue', isBaseline: false, notes: ['hits-with-clear-status'],
      finishS: 6, minCenterDistanceM: 1.5,
      assessment: {
        status: 'clear', plannedPairs: 1, tolerancePairs: 0, boundsHits: 0, obstacleHits: 2,
        finishS: 6, minCenterDistanceM: 1.5, reasons: ['planned overlap A~B', 'obstacle 2'],
      },
    });
    expect(record!.details.map((detail) => [detail.slotId, detail.routeId])).toEqual([['A', 'A2'], ['B', 'B1'], ['C', 'C1']]);
    for (const pick of record!.picks) {
      expect(pick.robot).toBe(slots.find((slot) => slot.slotId === pick.slotId)!.options.find((option) => option.routeId === pick.routeId)!.robot);
    }
    expect(result.scale.contradictoryAssessments).toBe(1);
    expect(result.optimalGuaranteed).toBe(true);
  });

  it('reports an all-conflict search as no solution without claiming a global optimum', () => {
    const everything: Evaluate = () => ({ ...CLEAR, status: 'conflict', plannedPairs: 1, reasons: ['overlap'] });
    const result = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, everything);
    expect(result.status).toBe('no-solution');
    expect(result.stopReason).toBe('exhausted');
    expect(result.exhaustive).toBe(true);
    expect(result.optimalGuaranteed).toBe(false);
    expect(result.recommended).toEqual([]);
    expect(result.conflicts).toEqual({ count: 60, reasonCounts: [{ reason: 'overlap', count: 60 }], examples: expect.any(Array) });
    expect(result.conflicts.examples).toHaveLength(ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES);
  });
});

/* ------------------------------------------------------------------ */
/* Baseline                                                            */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · baseline', () => {
  it('evaluates the current selection once, reuses it in the enumeration and flags it', () => {
    const slots = fixtureSlots();
    const current = pickFrom(slots, { A: 'A2', B: 'B2', C: 'C2' });
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, current, limit: 60, budget: NO_BUDGET_CAP }, recorder.evaluate);
    expect(result.scale).toMatchObject({ evaluationsTotal: 60, evaluated: 59, baselineEvaluations: 1, reusedBaseline: 1, enumerated: 60 });
    expect(result.baseline).toMatchObject({ key: 'A=A2|B=B2|C=C2', match: 'same-object', mixedAlliance: false });
    expect(result.baseline.assessment).toEqual(CLEAR);
    expect(result.baseline.picks).toEqual(current);
    expect(recorder.calls.filter((routes) => routes.join(',') === 'A2,B2,C2')).toHaveLength(1);
    const flagged = result.recommended.filter((item) => item.isBaseline);
    expect(flagged.map((item) => item.key)).toEqual(['A=A2|B=B2|C=C2']);
    expect(flagged[0]!.picks.map((pick) => pick.robot)).toEqual(current.map((pick) => pick.robot));
  });

  it('records absolute start times, the original delay and the configuration identity', () => {
    const slots = fixtureSlots();
    const profile = { id: 'profile-a', relPath: 'A/settings.json', profile: { name: 'A settings', geometry: { ...GEOMETRY }, moduleLocations: [] } };
    slots[0]!.options[3]!.robot = makeRobot('A4', {
      profileOptions: [profile], profileId: 'profile-a', mirrored: true,
      trajectory: { ...straightRoute('A4'), timingSource: 'partial-config' },
    });
    const current = pickFrom(slots, { A: 'A4', B: 'B3', C: 'C1' });
    const result = searchRouteCombinations({ slots, current, budget: 1 }, allClear);
    const [a4, b3, c1] = result.baseline.details;
    expect(a4).toMatchObject({
      slotId: 'A', routeId: 'A4', startS: 2, endS: 8, playback: { kind: 'route' },
      provenance: {
        trajectoryId: 'traj-A4', name: 'A4.traj', source: 'choreo-traj', teamNumber: '1000', alliance: 'blue', mirrored: true,
        profileId: 'profile-a', profileName: 'A settings', geometrySource: 'file', timingSource: 'partial-config',
        durationS: 6, startDelayS: 2, label: null, warningCount: 0,
      },
      caveats: ['timing-estimated'],
    });
    expect(b3).toMatchObject({ startS: 3, endS: 9, provenance: { startDelayS: 3 }, caveats: ['timing-source-unknown'] });
    expect(c1).toMatchObject({ startS: 0, endS: 0.8, caveats: ['timing-source-unknown'] });
  });

  it('evaluates a baseline whose robots are different objects under the same ids exactly once more', () => {
    const slots = fixtureSlots();
    const current = pickFrom(slots, { A: 'A2', B: 'B2', C: 'C2' }).map((pick) => ({ ...pick, robot: { ...pick.robot } }));
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, current, limit: 60, budget: NO_BUDGET_CAP }, recorder.evaluate);
    expect(result.baseline.match).toBe('same-ids');
    expect(result.scale).toMatchObject({ evaluationsTotal: 61, baselineEvaluations: 1, reusedBaseline: 0 });
    expect(recorder.calls.filter((routes) => routes.join(',') === 'A2,B2,C2')).toHaveLength(2);
    expect(result.recommended.filter((item) => item.isBaseline).map((item) => item.key)).toEqual(['A=A2|B=B2|C=C2']);
  });

  it('evaluates a baseline outside the space separately', () => {
    const slots = fixtureSlots();
    const current = pickFrom(slots, { A: 'A3', B: 'B2', C: 'C2' });
    const result = searchRouteCombinations({ slots, current, excluded: [{ slotId: 'A', routeId: 'A3' }], budget: NO_BUDGET_CAP }, allClear);
    expect(result.baseline.match).toBe('outside-space');
    expect(result.scale).toMatchObject({ effectiveSpace: 45, evaluated: 45, baselineEvaluations: 1, evaluationsTotal: 46, reusedBaseline: 0 });
    expect(result.recommended.some((item) => item.isBaseline)).toBe(false);
  });

  it('does not spend budget on the baseline and stops truncated when the budget runs out', () => {
    const slots = fixtureSlots();
    const result = searchRouteCombinations({ slots, current: pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' }), budget: 0 }, allClear);
    expect(result.status).toBe('truncated');
    expect(result.stopReason).toBe('budget');
    expect(result.baseline.assessment).toBeNull();
    expect(result.scale).toMatchObject({ evaluationsTotal: 0, enumerated: 0, unvisited: 60 });
    expect(result.optimalGuaranteed).toBe(false);

    const ten = searchRouteCombinations({ slots, budget: 10 }, allClear);
    expect(ten.status).toBe('truncated');
    expect(ten.budget).toEqual({ limit: 10, used: 10, baselineIncluded: true });
    expect(ten.scale).toMatchObject({ evaluated: 10, unvisited: 50 });
    expect(ten.recommended).toHaveLength(10);
    expect(ten.recommended.every((item) => item.ordinal! < 64)).toBe(true);
  });

  it('keeps a baseline with a conflict out of the recommendations but still reports it', () => {
    const slots = fixtureSlots();
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    const evaluate = scripted({ 'A=A1|B=B1|C=C1': { status: 'conflict', plannedPairs: 1, reasons: ['centre crossing'] } });
    const result = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP }, evaluate);
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(result.conflicts).toMatchObject({ count: 1, reasonCounts: [{ reason: 'centre crossing', count: 1 }] });
    expect(result.conflicts.examples[0]!.isBaseline).toBe(true);
    expect(result.recommended.some((item) => item.isBaseline)).toBe(false);
    expect(result.recommended).toHaveLength(ROUTE_SEARCH_DEFAULT_LIMIT);
  });
});

/* ------------------------------------------------------------------ */
/* Invalid and ineligible input                                        */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · invalid and ineligible input', () => {
  const issueCodes = (result: RouteSearchResult): string[] => result.issues.map((issue) => issue.code);

  it('refuses to search when a team of the current selection has no candidates', () => {
    const slots = fixtureSlots().slice(0, 2);
    const current = pickFrom(fixtureSlots(), { A: 'A1', B: 'B1', C: 'C1' });
    const result = searchRouteCombinations({ slots, current }, allClear);
    expect(result.status).toBe('invalid-input');
    expect(result.stopReason).toBe('invalid-input');
    expect(issueCodes(result)).toEqual(['missing-slot']);
    expect(result.issues[0]).toMatchObject({ slotId: 'C', routeId: 'C1' });
    expect(result.recommended).toEqual([]);
    expect(result.scale.evaluationsTotal).toBe(0);
    expect(result.baseline.assessment).toBeNull();
  });

  it('refuses to search when an expected slot has no candidates', () => {
    const result = searchRouteCombinations({ slots: fixtureSlots().slice(0, 2), expectedSlotIds: ['A', 'B', 'C'] }, allClear);
    expect(result.status).toBe('invalid-input');
    expect(result.issues).toEqual([{ code: 'missing-slot', message: 'expected slot "C" has no candidates', slotId: 'C', routeId: undefined }]);
  });

  it('reports a team whose every option is unusable as blocked instead of dropping it', () => {
    const slots = fixtureSlots();
    for (const option of slots[2]!.options) option.robot = { ...option.robot, visible: false };
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, allClear);
    expect(result.status).toBe('no-solution');
    expect(result.exhaustive).toBe(true);
    expect(result.optimalGuaranteed).toBe(false);
    expect(result.blockedSlots).toEqual([{ slotId: 'C', alliance: 'blue', reason: 'no-eligible-option', message: 'no eligible blue option' }]);
    expect(result.optionIssues.map((issue) => [issue.slotId, issue.routeId, issue.code])).toEqual([
      ['C', 'C1', 'hidden'], ['C', 'C2', 'hidden'], ['C', 'C3', 'hidden'],
    ]);
    expect(result.scale).toMatchObject({ hiddenOptions: 3, effectiveSpace: 0, evaluationsTotal: 0 });
  });

  it('refuses duplicate slot ids and duplicate route ids inside a slot', () => {
    const slots = fixtureSlots();
    const dupSlot: RouteSearchInput = { slots: [...slots, { slotId: 'A', options: [] }] };
    expect(issueCodes(searchRouteCombinations(dupSlot, allClear))).toEqual(['duplicate-slot-id']);
    const dupRoute = fixtureSlots();
    dupRoute[0] = { ...dupRoute[0]!, options: [...dupRoute[0]!.options, { routeId: 'A1', robot: makeRobot('A1') }] };
    const result = searchRouteCombinations({ slots: dupRoute }, allClear);
    expect(result.issues).toEqual([{ code: 'duplicate-route-id', message: 'route id "A1" appears twice in slot "A"', slotId: 'A', routeId: 'A1' }]);
  });

  it('refuses locks and exclusions that reference nothing', () => {
    const slots = fixtureSlots();
    expect(issueCodes(searchRouteCombinations({ slots, locked: [{ slotId: 'Z', routeId: 'B1' }] }, allClear))).toEqual(['invalid-lock']);
    expect(issueCodes(searchRouteCombinations({ slots, locked: [{ slotId: 'B', routeId: 'B9' }] }, allClear))).toEqual(['invalid-lock']);
    expect(issueCodes(searchRouteCombinations({ slots, excluded: [{ slotId: 'B', routeId: 'B9' }] }, allClear))).toEqual(['invalid-exclusion']);
    expect(issueCodes(searchRouteCombinations({
      slots, locked: [{ slotId: 'B', routeId: 'B1' }, { slotId: 'B', routeId: 'B2' }],
    }, allClear))).toEqual(['duplicate-lock']);
    expect(issueCodes(searchRouteCombinations({
      slots, locked: [{ slotId: 'B', routeId: 'B1' }], excluded: [{ slotId: 'B', routeId: 'B1' }],
    }, allClear))).toEqual(['lock-excluded-conflict']);
  });

  it('refuses malformed option counts and budgets', () => {
    const slots = fixtureSlots();
    expect(issueCodes(searchRouteCombinations({ slots: [] }, allClear))).toEqual(['no-slots']);
    expect(issueCodes(searchRouteCombinations({ slots, budget: -1 }, allClear))).toEqual(['invalid-budget']);
    expect(issueCodes(searchRouteCombinations({ slots, budget: ROUTE_SEARCH_MAX_BUDGET + 1 }, allClear))).toEqual(['invalid-budget']);
    expect(issueCodes(searchRouteCombinations({ slots, limit: 0 }, allClear))).toEqual(['invalid-limit']);
    expect(issueCodes(searchRouteCombinations({ slots, groupExamples: -1 }, allClear))).toEqual(['invalid-group-examples']);
    const tooMany = Array.from({ length: ROUTE_SEARCH_MAX_SLOTS + 1 }, (_, i): RouteSlotCandidates => ({
      slotId: `S${i}`, options: [{ routeId: 'r', robot: makeRobot('C1') }],
    }));
    expect(issueCodes(searchRouteCombinations({ slots: tooMany }, allClear))).toEqual(['too-many-slots']);
    const crowded: RouteSlotCandidates[] = [{
      slotId: 'A',
      options: Array.from({ length: ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT + 1 }, (_, i) => ({ routeId: `r${i}`, robot: makeRobot('C1') })),
    }];
    expect(issueCodes(searchRouteCombinations({ slots: crowded }, allClear))).toEqual(['too-many-options']);
    expect(issueCodes(searchRouteCombinations(null as unknown as RouteSearchInput, allClear))).toEqual(['malformed-input']);
  });

  it('rejects a robot whose composition references a route it does not have', () => {
    const slots = fixtureSlots();
    const routeOptions = ['A1', 'A2', 'A3', 'A4'].map((routeId) => ({ id: `r${routeId}`, relPath: `A/${routeId}.traj`, trajectory: straightRoute(routeId) }));
    const composed = (routeId: string, segments: AutoSequenceSegment[]): SessionTrajectory =>
      makeRobot('A1', { routeOptions, routeId, startDelayS: Math.max(0, segments[0]?.waitBeforeS ?? 0), sequence: { segments } });
    const good = composed('rA1', [{ id: 's1', routeId: 'rA1', waitBeforeS: 0.5 }, { id: 's2', routeId: 'rA2', waitBeforeS: 1 }]);
    const dangling = composed('rA2', [{ id: 's1', routeId: 'rA2', waitBeforeS: 0 }, { id: 's2', routeId: 'gone', waitBeforeS: 0 }]);
    // An alternative trajectory stuffed onto a robot that still plays its old composition.
    const stuffed: SessionTrajectory = { ...good, trajectory: straightRoute('A3'), routeId: 'rA3' };
    const empty = composed('empty-plan', []);
    const negativeWait = composed('rA4', [{ id: 's1', routeId: 'rA4', waitBeforeS: -1 }]);
    const unplayable = makeRobot('A1', {
      routeOptions: [{ id: 'broken', relPath: 'A/broken.traj', trajectory: { ...straightRoute('A1'), samples: [] } }],
      routeId: 'broken', sequence: { segments: [{ id: 's1', routeId: 'broken', waitBeforeS: 0 }] },
    });
    slots[0] = { slotId: 'A', options: [
      { routeId: 'good', robot: good }, { routeId: 'dangling', robot: dangling }, { routeId: 'stuffed', robot: stuffed },
      { routeId: 'empty', robot: empty }, { routeId: 'negativeWait', robot: negativeWait }, { routeId: 'unplayable', robot: unplayable },
    ] };
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, allClear);
    expect(result.optionIssues.map((issue) => [issue.routeId, issue.code, issue.index])).toEqual([
      ['dangling', 'dangling-segment-route', 1],
      ['stuffed', 'sequence-route-mismatch', 2],
      ['empty', 'empty-arrangement', 3],
      ['negativeWait', 'invalid-segment-wait', 4],
      ['unplayable', 'invalid-segment-route', 5],
    ]);
    expect(result.optionIssues[0]!.message).toBe('a composition segment references a route that is not in this slot\u2019s route options');
    expect(result.scale).toMatchObject({ invalidOptions: 5, effectiveSpace: 15, evaluationsTotal: 15 });
    expect(result.recommended.every((item) => item.picks[0]!.routeId === 'good')).toBe(true);
    // The one usable composition plays both legs.
    expect(result.recommended[0]!.details[0]!.playback).toEqual({
      kind: 'sequence', segments: [{ routeId: 'rA1', startS: 0.5, endS: 6.5 }, { routeId: 'rA2', startS: 7.5, endS: 13.5 }],
    });
  });

  it('rejects non-finite and empty trajectory data instead of scoring it', () => {
    const slots = fixtureSlots();
    const nanSample = makeRobot('A1');
    nanSample.trajectory = { ...nanSample.trajectory, samples: [{ ...nanSample.trajectory.samples[0]!, y: Number.NaN }, nanSample.trajectory.samples[1]!] };
    const noSamples = makeRobot('A1');
    noSamples.trajectory = { ...noSamples.trajectory, samples: [], durationS: 0 };
    const badDelay = makeRobot('A1', { startDelayS: Number.POSITIVE_INFINITY });
    const badGeometry = makeRobot('A1');
    badGeometry.trajectory = { ...badGeometry.trajectory, geometry: { lengthM: 0, widthM: 0.9, offsetX: 0, offsetY: 0 } };
    slots[0] = { slotId: 'A', options: [
      { routeId: 'ok', robot: makeRobot('A1') },
      { routeId: 'nan', robot: nanSample }, { routeId: 'empty', robot: noSamples },
      { routeId: 'delay', robot: badDelay }, { routeId: 'geometry', robot: badGeometry },
      { routeId: 'garbage', robot: undefined as unknown as SessionTrajectory },
    ] };
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, allClear);
    expect(result.optionIssues.map((issue) => [issue.routeId, issue.code])).toEqual([
      ['nan', 'invalid-sample'], ['empty', 'empty-trajectory'], ['delay', 'invalid-delay'],
      ['geometry', 'invalid-geometry'], ['garbage', 'malformed-robot'],
    ]);
    expect(result.scale.evaluationsTotal).toBe(15);
  });

  it('reports an invalid baseline state and still searches', () => {
    const slots = fixtureSlots();
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    current[0] = { ...current[0]!, robot: makeRobot('A1', { sequence: { segments: [{ id: 's', routeId: 'gone', waitBeforeS: 0 }] } }) };
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP }, recorder.evaluate);
    expect(result.status).toBe('completed');
    expect(result.baseline.assessment).toBeNull();
    expect(result.baseline.issues).toEqual([{ slotId: 'A', routeId: 'A1', code: 'dangling-segment-route', message: expect.any(String) }]);
    expect(result.scale).toMatchObject({ evaluationsTotal: 60, baselineEvaluations: 0, reusedBaseline: 0 });
    expect(result.recommended.find((item) => item.key === 'A=A1|B=B1|C=C1')!.isBaseline).toBe(true);
  });

  it('leaves hidden and logged choices out by default and includes them on request', () => {
    const slots = fixtureSlots();
    slots[0]!.options[0]!.robot.visible = false;
    slots[0]!.options[1]!.robot = makeRobot('A2', { trajectory: { ...straightRoute('A2'), source: 'wpilog', timingSource: 'logged' } });
    const def = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, allClear);
    expect(def.optionIssues.map((issue) => issue.code)).toEqual(['hidden', 'logged-reference']);
    expect(def.scale).toMatchObject({ hiddenOptions: 1, loggedOptions: 1, effectiveSpace: 30 });
    const allowed = searchRouteCombinations({ slots, limit: 60, budget: NO_BUDGET_CAP, eligibility: { allowHidden: true, allowLogged: true } }, allClear);
    expect(allowed.optionIssues).toEqual([]);
    expect(allowed.scale.effectiveSpace).toBe(60);
    const caveats = new Map(allowed.recommended.map((item) => [item.picks[0]!.routeId, item.details[0]!.caveats]));
    expect(caveats.get('A1')).toEqual(['hidden', 'timing-source-unknown']);
    expect(caveats.get('A2')).toEqual(['logged-reference']);
  });

  it('searches each alliance on its own and never drops a team to build a recommendation', () => {
    const slots = fixtureSlots();
    for (const option of slots[2]!.options) option.robot = { ...option.robot, teamAlliance: 'red' };
    const separate = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP }, allClear);
    expect(separate.status).toBe('no-solution');
    expect(separate.recommended).toEqual([]);
    expect(separate.blockedSlots.map((slot) => [slot.slotId, slot.alliance, slot.reason])).toEqual([
      ['C', 'blue', 'no-eligible-option'], ['A', 'red', 'no-eligible-option'], ['B', 'red', 'no-eligible-option'],
    ]);
    expect(separate.scale).toMatchObject({ effectiveSpace: 0 });
    expect(separate.scale.groups.map((group) => [group.alliance, group.optionsPerSlot, group.space])).toEqual([
      ['blue', [4, 5, 0], 0], ['red', [0, 0, 3], 0],
    ]);
    const mixed = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP, eligibility: { allowMixedAlliance: true },
      current: pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' }) }, allClear);
    expect(mixed.scale.evaluationsTotal).toBe(60);
    expect(mixed.recommended.every((item) => item.alliance === 'mixed')).toBe(true);
    expect(mixed.baseline.mixedAlliance).toBe(true);
    expect(mixed.scale.groups).toEqual([{ alliance: 'mixed', optionsPerSlot: [4, 5, 3], space: 60 }]);
  });

  it('reports a locked route that cannot be used by its alliance group', () => {
    const slots = fixtureSlots();
    for (const option of slots[2]!.options) option.robot = { ...option.robot, teamAlliance: 'red' };
    const result = searchRouteCombinations({ slots, locked: [{ slotId: 'C', routeId: 'C1' }], budget: NO_BUDGET_CAP }, allClear);
    expect(result.status).toBe('no-solution');
    expect(result.blockedSlots).toContainEqual({ slotId: 'C', alliance: 'blue', reason: 'lock-unavailable', message: 'locked route "C1" plays for red, not blue' });
    expect(result.scale.groups.map((group) => [group.alliance, group.space])).toEqual([['blue', 0], ['red', 0]]);
  });
});

/* ------------------------------------------------------------------ */
/* Compositions, mirrors and delays                                    */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · compositions, mirrors and delays', () => {
  function composedSlots(): RouteSlotCandidates[] {
    const slots = fixtureSlots();
    const routeOptions = [
      { id: 'rA1', relPath: 'A/A1.traj', trajectory: straightRoute('A1') },
      { id: 'rA2', relPath: 'A/A2.traj', trajectory: straightRoute('A2') },
    ];
    const composed = makeRobot('A1', { routeOptions, routeId: 'rA1', startDelayS: 0.5, sequence: { segments: [
      { id: 's1', routeId: 'rA1', waitBeforeS: 0.5 }, { id: 's2', routeId: 'rA2', waitBeforeS: 1 },
    ] } });
    // The slot's own routeId may be stale here; the pseudo leg plays the robot's own trajectory either way.
    const pseudo = makeRobot('A1', { routeId: 'stale-id', startDelayS: 0.25, sequence: { segments: [
      { id: 's0', routeId: 'current:traj-A1', waitBeforeS: 0.25 },
    ] } });
    slots[0] = { slotId: 'A', options: [{ routeId: 'composed', robot: composed }, { routeId: 'pseudo', robot: pseudo }] };
    return slots;
  }

  it('accepts a multi-segment composition and records what it plays on the absolute clock', () => {
    const slots = composedSlots();
    const result = searchRouteCombinations({ slots, locked: [{ slotId: 'B', routeId: 'B2' }, { slotId: 'C', routeId: 'C2' }], budget: NO_BUDGET_CAP }, realDetectorEvaluate());
    const composed = result.recommended.find((item) => item.key === 'A=composed|B=B2|C=C2')!;
    expect(composed.details[0]).toMatchObject({
      startS: 0.5, endS: 13.5,
      playback: { kind: 'sequence', segments: [{ routeId: 'rA1', startS: 0.5, endS: 6.5 }, { routeId: 'rA2', startS: 7.5, endS: 13.5 }] },
      provenance: { startDelayS: 0.5 },
    });
    expect(composed.finishS).toBe(13.5);
  });

  it('accepts the editor’s pseudo route that names the slot’s own current trajectory', () => {
    const slots = composedSlots();
    const result = searchRouteCombinations({ slots, locked: [{ slotId: 'B', routeId: 'B2' }, { slotId: 'C', routeId: 'C2' }], budget: NO_BUDGET_CAP }, allClear);
    expect(result.optionIssues).toEqual([]);
    const pseudo = result.recommended.find((item) => item.key === 'A=pseudo|B=B2|C=C2')!;
    expect(pseudo.details[0]).toMatchObject({ startS: 0.25, playback: { kind: 'sequence', segments: [{ routeId: 'current:traj-A1', startS: 0.25, endS: 6.25 }] } });
  });

  it('takes mirrored candidates as given — no second mirror, the flag rides along', () => {
    const slots = fixtureSlots();
    const mirrored = mirrorAcrossLongAxis(straightRoute('A1'), FIELD);
    slots[0] = { slotId: 'A', options: [{ routeId: 'A1', robot: makeRobot('A1', { mirrored: true, trajectory: mirrored }) }] };
    const seen: number[] = [];
    const evaluate: Evaluate = (picks) => {
      seen.push(picks[0]!.robot.trajectory.samples[0]!.y);
      return allClear(picks);
    };
    const result = searchRouteCombinations({ slots, locked: [{ slotId: 'B', routeId: 'B2' }], budget: NO_BUDGET_CAP }, evaluate);
    expect(seen.length).toBe(3);
    expect(seen.every((y) => y === FIELD.widthM - 4.035)).toBe(true);
    expect(result.recommended[0]!.details[0]!.provenance.mirrored).toBe(true);
  });

  it('keeps every robot’s own start delay and never re-times it', () => {
    const slots = fixtureSlots();
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, limit: 60, budget: NO_BUDGET_CAP }, recorder.evaluate);
    for (const picks of recorder.objects) {
      for (const pick of picks) expect(pick.robot.startDelayS).toBe(ROUTE_SPECS[pick.routeId]!.delayS);
    }
    const delayed = result.recommended.find((item) => item.picks.some((pick) => pick.routeId === 'A4'))!;
    const a4 = delayed.details.find((detail) => detail.routeId === 'A4')!;
    expect(a4).toMatchObject({ startS: 2, endS: 8, provenance: { startDelayS: 2 } });
    const b3 = result.recommended.find((item) => item.picks.some((pick) => pick.routeId === 'B3'))!.details.find((detail) => detail.routeId === 'B3')!;
    expect(b3).toMatchObject({ startS: 3, endS: 9 });
  });
});

/* ------------------------------------------------------------------ */
/* Budget, cancellation, huge spaces and evaluator failures            */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · budget, cancellation and runaway inputs', () => {
  it('stops at a small budget inside a huge space without materializing it', () => {
    const lanes = (slotId: string, count: number): RouteSlotCandidates => ({
      slotId,
      options: Array.from({ length: count }, (_, i): RouteCandidateOption => {
        const robot = makeRobot('C1');
        robot.trajectory = { ...robot.trajectory, samples: robot.trajectory.samples.map((sample) => ({ ...sample, y: 1 + i * 0.01 })) };
        return { routeId: `${slotId}${i}`, robot };
      }),
    });
    // 40^5 = 102,400,000 combinations.
    const slots = ['P', 'Q', 'R', 'S', 'T'].map((slotId) => lanes(slotId, 40));
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots, budget: 25 }, recorder.evaluate);
    expect(result.status).toBe('truncated');
    expect(result.stopReason).toBe('budget');
    expect(result.exhaustive).toBe(false);
    expect(result.optimalGuaranteed).toBe(false);
    expect(result.scale).toMatchObject({ rawSpace: 102_400_000, effectiveSpace: 102_400_000, enumerated: 25, evaluated: 25, unvisited: 102_400_000 - 25, evaluationsTotal: 25 });
    expect(result.recommended).toHaveLength(ROUTE_SEARCH_DEFAULT_LIMIT);
    expect(recorder.calls[24]).toEqual(['P0', 'Q0', 'R0', 'S0', 'T24']);
    expect(result.budget).toEqual({ limit: 25, used: 25, baselineIncluded: true });
  });

  it('refuses a space beyond the safe integer range before enumerating anything', () => {
    const slots = Array.from({ length: 10 }, (_, s): RouteSlotCandidates => ({
      slotId: `S${s}`,
      options: Array.from({ length: ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT }, (_, i) => ({ routeId: `r${i}`, robot: makeRobot('C1') })),
    }));
    const recorder = recorded(allClear);
    const result = searchRouteCombinations({ slots }, recorder.evaluate);
    expect(result.status).toBe('invalid-input');
    expect(result.issues.map((issue) => issue.code)).toEqual(['search-space-too-large']);
    expect(result.scale).toMatchObject({ rawSpace: Number.POSITIVE_INFINITY, evaluationsTotal: 0 });
    expect(recorder.calls).toEqual([]);
  });

  it('stops on cancellation and reports it as its own outcome', () => {
    const controller = new AbortController();
    const evaluate: Evaluate = (picks) => {
      const assessment = allClear(picks);
      if (picks[2]!.routeId === 'C3' && picks[1]!.routeId === 'B2') controller.abort(new Error('user stop'));
      return assessment;
    };
    const result = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP, signal: controller.signal }, evaluate);
    expect(result.status).toBe('cancelled');
    expect(result.stopReason).toBe('cancelled');
    expect(result.exhaustive).toBe(false);
    expect(result.optimalGuaranteed).toBe(false);
    // A1/B1/C1 … A1/B2/C3 = 6 evaluations before the signal is seen.
    expect(result.scale).toMatchObject({ evaluationsTotal: 6, unvisited: 54 });
    expect(result.cancelReason).toBe('user stop');
    expect(result.recommended).toHaveLength(6);

    const preAborted = new AbortController();
    preAborted.abort('nope');
    const nothing = searchRouteCombinations({ slots: fixtureSlots(), signal: preAborted.signal }, allClear);
    expect(nothing).toMatchObject({ status: 'cancelled', stopReason: 'cancelled', cancelReason: 'nope', recommended: [] });
    expect(nothing.scale.evaluationsTotal).toBe(0);
  });

  it('turns an evaluator that throws into unknown assessments, and stops when every call throws', () => {
    const flaky: Evaluate = (picks) => {
      if (picks[2]!.routeId === 'C3') throw new Error('detector exploded');
      return allClear(picks);
    };
    const result = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, flaky);
    expect(result.status).toBe('completed');
    expect(result.unknown.count).toBe(20);
    expect(result.unknown.reasonCounts).toEqual([{ reason: 'evaluator threw: detector exploded', count: 20 }]);
    expect(result.recommended).toHaveLength(ROUTE_SEARCH_DEFAULT_LIMIT);
    expect(result.scale).toMatchObject({ evaluatorErrors: 20, evaluationsTotal: 60 });

    const broken: Evaluate = () => {
      throw new Error('no field');
    };
    const stopped = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, broken);
    expect(stopped.status).toBe('truncated');
    expect(stopped.stopReason).toBe('evaluator-error');
    expect(stopped.exhaustive).toBe(false);
    expect(stopped.issues).toEqual([{ code: 'evaluator-error', message: 'evaluate threw on every one of the first 5 calls; search stopped' }]);
    expect(stopped.scale).toMatchObject({ evaluationsTotal: 5, evaluatorErrors: 5, unvisited: 55 });
  });

  it('treats a malformed assessment as unknown rather than trusting it', () => {
    const garbage = ((): Evaluate => (() => ({ status: 'maybe', plannedPairs: -1, finishS: Number.NaN }) as unknown as Assessment))();
    const result = searchRouteCombinations({ slots: fixtureSlots().slice(0, 1), budget: NO_BUDGET_CAP }, garbage);
    expect(result.status).toBe('no-solution');
    expect(result.unknown.count).toBe(4);
    expect(result.unknown.examples[0]).toMatchObject({
      finishS: null, minCenterDistanceM: null, notes: ['malformed-assessment'],
      assessment: { status: 'unknown', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: null, minCenterDistanceM: null, reasons: [] },
    });
  });
});

/* ------------------------------------------------------------------ */
/* Real Core detectors                                                 */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · real Core detectors on the synthetic field', () => {
  const reference = referenceCombos();

  it('predicts the fixture: 14 clear combinations, A1×B1 in conflict at the centre', () => {
    const clear = new Set(reference.filter((combo) => combo.status === 'clear').map((combo) => combo.key));
    expect(clear.size).toBe(14);
    for (const key of ['A=A1|B=B2|C=C2', 'A=A1|B=B3|C=C1', 'A=A2|B=B1|C=C1', 'A=A2|B=B2|C=C2', 'A=A2|B=B4|C=C2', 'A=A4|B=B1|C=C2', 'A=A4|B=B2|C=C1']) {
      expect(clear.has(key), key).toBe(true);
    }
    for (const key of ['A=A1|B=B1|C=C1', 'A=A1|B=B5|C=C1', 'A=A1|B=B4|C=C2', 'A=A2|B=B3|C=C2', 'A=A4|B=B4|C=C1', 'A=A4|B=B3|C=C1', 'A=A3|B=B2|C=C2', 'A=A1|B=B2|C=C3', 'A=A2|B=B5|C=C2']) {
      expect(clear.has(key), key).toBe(false);
    }
    expect(reference.find((combo) => combo.key === 'A=A1|B=B1|C=C1')!.conflicts).toEqual(['A1~B1']);
    expect(reference.find((combo) => combo.key === 'A=A3|B=B2|C=C2')!.conflicts).toEqual(['A3:obstacle']);
    expect(reference.find((combo) => combo.key === 'A=A1|B=B2|C=C3')!.conflicts).toEqual(['C3:bounds']);
    expect(reference.find((combo) => combo.key === 'A=A2|B=B5|C=C2')!.conflicts).toEqual(['B5:bounds']);
  });

  it('agrees with the independent model on all 60 combinations', () => {
    const slots = fixtureSlots();
    const evaluate = realDetectorEvaluate();
    for (const combo of reference) {
      const assessment = evaluate(pickFrom(slots, Object.fromEntries(combo.routes.map((route) => [route[0]!, route]))));
      const pairs = combo.conflicts.filter((item) => item.includes('~')).length;
      const bounds = combo.conflicts.filter((item) => item.endsWith(':bounds')).length;
      const obstacles = combo.conflicts.filter((item) => item.endsWith(':obstacle')).length;
      expect([combo.key, assessment.status, assessment.plannedPairs, assessment.boundsHits, assessment.obstacleHits, assessment.tolerancePairs], combo.key)
        .toEqual([combo.key, combo.status, pairs, bounds, obstacles, 0]);
      expect(assessment.finishS, combo.key).toBeCloseTo(Math.max(...combo.routes.map((route) => activeEndT(makeRobot(route)))), 9);
    }

    const searched = searchRouteCombinations({ slots, limit: 60, budget: NO_BUDGET_CAP }, realDetectorEvaluate());
    expect(searched.status).toBe('completed');
    expect([...searched.recommended.map((item) => item.key)].sort()).toEqual(
      reference.filter((combo) => combo.status === 'clear').map((combo) => combo.key).sort());
    expect(searched.conflicts.count).toBe(46);
    expect(searched.unknown.count).toBe(0);
    expect(searched.invalid.count).toBe(0);
  });

  it('reports the centre crossing, the obstacle route, the bounds routes and the clear trio with real detector numbers', () => {
    const slots = fixtureSlots();
    const single = (choices: Record<string, string>, toleranceS = 0): Assessment =>
      realDetectorEvaluate({ toleranceS })(pickFrom(slots, choices));

    const crossing = single({ A: 'A1', B: 'B1', C: 'C1' });
    expect(crossing).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6 });
    expect(crossing.reasons).toEqual(['planned overlap A~B']);

    const obstacle = single({ A: 'A3', B: 'B2', C: 'C2' });
    expect(obstacle).toMatchObject({ status: 'conflict', plannedPairs: 0, obstacleHits: 1, boundsHits: 0 });

    const bounds = single({ A: 'A1', B: 'B2', C: 'C3' });
    expect(bounds).toMatchObject({ status: 'conflict', plannedPairs: 0, boundsHits: 1, obstacleHits: 0 });
    const topWall = single({ A: 'A2', B: 'B5', C: 'C2' });
    expect(topWall).toMatchObject({ status: 'conflict', plannedPairs: 0, boundsHits: 1, obstacleHits: 0 });

    const disjoint = single({ A: 'A2', B: 'B2', C: 'C2' });
    expect(disjoint.status).toBe('clear');
    expect(disjoint.plannedPairs + disjoint.tolerancePairs + disjoint.boundsHits + disjoint.obstacleHits).toBe(0);
    expect(disjoint.finishS).toBe(6);
    // A2 parks at (14.27, 1.5) while C2 parks at (15.3, 0.5): the closest pair, both at rest.
    expect(disjoint.minCenterDistanceM).toBeCloseTo(Math.hypot(15.3 - 14.27, 1.5 - 0.5), 9);
  });

  it('ranks the clear combinations with the real detectors by finish time, then distance, then ids', () => {
    const result = searchRouteCombinations({ slots: fixtureSlots(), limit: 60, budget: NO_BUDGET_CAP }, realDetectorEvaluate());
    expect(result.recommended.map((item) => item.picks.map((pick) => pick.routeId))).toEqual(independentTopK(new Map(result.recommended.map((item) => [item.key, item.assessment])), 60));
    // Finish = the later of A's and B's end: six combinations at 6 s, A1×B4 at 7 s, A4 pairs at 8 s, A1×B3 at 9 s.
    expect(result.recommended.map((item) => item.finishS)).toEqual([6, 6, 6, 6, 6, 6, 7, 7, 8, 8, 8, 8, 9, 9]);
    expect(result.recommended[0]!.minCenterDistanceM).toBeGreaterThanOrEqual(result.recommended[5]!.minCenterDistanceM!);
    expect(result.recommended.at(-1)!.key.startsWith('A=A1|B=B3|')).toBe(true);
  });

  it('dedups unordered slot pairs with nominal priority under a start tolerance', () => {
    const slots = fixtureSlots();
    const at = (choices: Record<string, string>): Assessment => realDetectorEvaluate({ toleranceS: 0.5 })(pickFrom(slots, choices));
    // Nominal overlap: the pair counts once as planned and never again as tolerance-only.
    expect(at({ A: 'A1', B: 'B1', C: 'C1' })).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0 });
    // Clear on paper, overlapping only when A4 starts up to 0.5 s earlier.
    expect(at({ A: 'A4', B: 'B1', C: 'C1' })).toMatchObject({ status: 'unknown', plannedPairs: 0, tolerancePairs: 1 });
    expect(at({ A: 'A4', B: 'B1', C: 'C1' }).reasons).toEqual(['tolerance-only overlap A~B']);
    // More than a tolerance apart on paper stays clear.
    expect(at({ A: 'A2', B: 'B2', C: 'C2' })).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0 });

    const searched = searchRouteCombinations({ slots, limit: 60, budget: NO_BUDGET_CAP, locked: [{ slotId: 'C', routeId: 'C1' }] },
      realDetectorEvaluate({ toleranceS: 0.5 }));
    expect(searched.unknown.count).toBeGreaterThan(0);
    // Locked C leaves 4 × 5 × 1 = 20 combinations.
    expect(searched.conflicts.count + searched.unknown.count + searched.recommended.length).toBe(20);
    expect(searched.scale.effectiveSpace).toBe(20);
    for (const item of [...searched.recommended, ...searched.unknown.examples]) {
      expect(item.assessment.plannedPairs + item.assessment.tolerancePairs).toBeLessThanOrEqual(3);
    }
  });
});
