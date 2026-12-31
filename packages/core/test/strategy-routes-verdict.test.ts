/**
 * Route search at the evaluator boundary (Phase 2 · batch 1 · task 13;
 * regression for #465).
 *
 * The search never judges risk, but it must not recommend a combination
 * whose own assessment contradicts the verdict. A `clear` that still counts
 * a nominal overlap, a field-bounds exit or an obstacle hit is filed under
 * `conflicts` with its counts and reasons intact, and a `clear` whose
 * counters cannot be read is not trusted as feasible. Everything the
 * evaluator got right keeps ranking exactly as before.
 *
 * The fixture and helpers are this file's own copy of the 4×5×3 synthetic
 * field of strategy-routes.test.ts (real Core detectors behind a test
 * adapter, or scripted callbacks); no task 12 code is involved. Expected
 * groups and rankings are derived independently from the same table the
 * evaluator answers from — never from the production bucketing.
 */
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  makeSession,
  minimumSeparation,
  samplePoseAt,
  type FieldObstacle,
  type FieldPackage,
  type SessionTrajectory,
  type Trajectory,
} from '../src';
import {
  ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES,
  searchRouteCombinations,
  type Assessment,
  type Evaluate,
  type PickedRoute,
  type RouteSlotCandidates,
} from '../src/strategy/route-search';

/* ------------------------------------------------------------------ */
/* Synthetic fixture (same geometry as strategy-routes.test.ts)         */
/* ------------------------------------------------------------------ */

type XY = readonly [number, number];

const FIELD: FieldPackage = {
  id: 'synthetic-route-search',
  name: 'Synthetic route-search field',
  year: 2026,
  autoPeriodS: 15,
  lengthM: 16.54,
  widthM: 8.07,
};
const CENTER: XY = [FIELD.lengthM / 2, FIELD.widthM / 2];
const BUMPER = 0.9;
const GEOMETRY = { lengthM: BUMPER, widthM: BUMPER, offsetX: 0, offsetY: 0 };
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
  speed: number;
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

function makeRobot(routeId: string): SessionTrajectory {
  return { ...makeSession(straightRoute(routeId)), startDelayS: ROUTE_SPECS[routeId]!.delayS };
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

function pickFrom(slots: readonly RouteSlotCandidates[], choices: Record<string, string>): PickedRoute[] {
  return slots
    .filter((slot) => choices[slot.slotId] !== undefined)
    .map((slot) => {
      const option = slot.options.find((candidate) => candidate.routeId === choices[slot.slotId])!;
      return { slotId: slot.slotId, routeId: option.routeId, robot: option.robot };
    });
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

/** Every combination key in the odometer order of the search (last slot fastest). */
const ALL_KEYS: readonly string[] = [...cartesian([SLOT_ROUTES.A!, SLOT_ROUTES.B!, SLOT_ROUTES.C!])]
  .map((routes) => `A=${routes[0]}|B=${routes[1]}|C=${routes[2]}`);

/* ------------------------------------------------------------------ */
/* Evaluators                                                           */
/* ------------------------------------------------------------------ */

const CLEAR: Assessment = {
  status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0,
  finishS: 6, minCenterDistanceM: 1.5, reasons: [],
};

function scripted(table: Record<string, Partial<Assessment>>): Evaluate {
  return (picks) => ({ ...CLEAR, ...(table[keyOf(picks)] ?? {}) });
}

/** One assessment of the test adapter over the real Core detectors (test status policy, not task 12's). */
function detectorAssessment(picks: readonly PickedRoute[], toleranceS = 0): Assessment {
  const robots = picks.map((pick) => pick.robot);
  const slotOf = new Map(robots.map((robot, index) => [robot.trajectory.id, picks[index]!.slotId]));
  const planned = new Set<string>();
  const tolerance = new Set<string>();
  for (const hit of detectCollisions(robots, { toleranceS })) {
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
}

function detectorEvaluate(options: { toleranceS?: number } = {}): Evaluate {
  return (picks) => detectorAssessment(picks, options.toleranceS ?? 0);
}

/** The contradictory callback of #465: counts and reasons kept, only the verdict says `clear`. */
function claimClear(evaluate: Evaluate): Evaluate {
  return (picks) => ({ ...evaluate(picks), status: 'clear' });
}

/**
 * Independent statement of the rule under test: a verdict is feasible only
 * when it says `clear`, counts no confirmed hit, and every count is a
 * readable non-negative integer.
 */
function trustworthy(assessment: Assessment): boolean {
  if (assessment.status !== 'clear') return false;
  if (assessment.plannedPairs > 0 || assessment.boundsHits > 0 || assessment.obstacleHits > 0) return false;
  return [assessment.plannedPairs, assessment.tolerancePairs, assessment.boundsHits, assessment.obstacleHits]
    .every((count) => Number.isInteger(count) && count >= 0);
}

/** Independent top K over the trustworthy part of a table, with its own comparator. */
function legalTopK(table: ReadonlyMap<string, Assessment>, limit: number): string[] {
  const rows = [...table.entries()]
    .filter(([, assessment]) => trustworthy(assessment))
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
  return rows.slice(0, limit).map((row) => row.key);
}

function report(caseName: string, measured: Record<string, unknown>): void {
  console.info(`[route-search-verdict] ${JSON.stringify({ case: caseName, ...measured })}`);
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('searchRouteCombinations · evaluator verdict boundary (#465)', () => {
  it('reproduces #465: the centre crossing called clear is filed as a conflict, never recommended', () => {
    const slots: RouteSlotCandidates[] = (['A1', 'B1', 'C1'] as const).map((routeId) => ({
      slotId: routeId[0]!,
      options: [{ routeId, robot: makeRobot(routeId) }],
    }));
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    // Precondition of the issue: A1 and B1 occupy the field centre at the same instant.
    expect(samplePoseAt(current[0]!.robot, 3)).toEqual({ x: CENTER[0], y: CENTER[1], heading: 0 });
    expect(samplePoseAt(current[1]!.robot, 3)).toEqual({ x: CENTER[0], y: CENTER[1], heading: Math.PI / 2 });
    // Control: the detectors report one nominal pair.
    const control = detectorAssessment(current);
    expect(control).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0 });
    expect(control.reasons).toEqual(['planned overlap A~B']);

    const result = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP }, claimClear(detectorEvaluate()));
    const first = result.recommended[0];
    report('inconsistent', {
      status: result.status,
      optimalGuaranteed: result.optimalGuaranteed,
      recommended: result.recommended.length,
      firstAssessment: first?.assessment,
      firstNotes: first?.notes,
      conflicts: result.conflicts.count,
      contradictoryAssessments: result.scale.contradictoryAssessments,
    });

    expect(result.recommended, 'a self-contradictory verdict must not be recommended').toEqual([]);
    expect(result.optimalGuaranteed).toBe(false);
    expect(result.status).toBe('no-solution');
    expect(result.stopReason).toBe('exhausted');
    expect(result.exhaustive).toBe(true);
    expect(result.conflicts.count).toBe(1);
    expect(result.conflicts.reasonCounts).toEqual([{ reason: 'planned overlap A~B', count: 1 }]);
    const [record] = result.conflicts.examples;
    expect(record).toMatchObject({ key: 'A=A1|B=B1|C=C1', ordinal: 0, alliance: 'blue', isBaseline: true, notes: ['hits-with-clear-status'] });
    // The evaluator's own words stay reviewable: verdict, counts and reasons.
    expect(record!.assessment).toEqual({ ...control, status: 'clear' });
    expect(record!.picks.map((pick) => pick.robot)).toEqual(current.map((pick) => pick.robot));
    expect(record!.details.map((detail) => [detail.slotId, detail.routeId, detail.startS, detail.endS]))
      .toEqual([['A', 'A1', 0, 6], ['B', 'B1', 0, 6], ['C', 'C1', 0, 0.8]]);
    expect(result.baseline).toMatchObject({ key: 'A=A1|B=B1|C=C1', match: 'same-object', notes: ['hits-with-clear-status'] });
    expect(result.baseline.assessment).toEqual({ ...control, status: 'clear' });
    expect(result.scale).toMatchObject({
      effectiveSpace: 1, enumerated: 1, evaluated: 0, baselineEvaluations: 1, reusedBaseline: 1,
      evaluationsTotal: 1, unvisited: 0, contradictoryAssessments: 1,
    });
    expect(result.budget).toEqual({ limit: NO_BUDGET_CAP, used: 1, baselineIncluded: true });
  });

  it('files every kind of confirmed hit the same way when it is the only candidate', () => {
    const cases: readonly { choices: Record<string, string>; hits: Partial<Assessment>; reason: string }[] = [
      { choices: { A: 'A1', B: 'B1', C: 'C1' }, hits: { plannedPairs: 1 }, reason: 'planned overlap A~B' },
      { choices: { A: 'A3', B: 'B2', C: 'C2' }, hits: { obstacleHits: 1 }, reason: 'obstacle 1' },
      { choices: { A: 'A1', B: 'B2', C: 'C3' }, hits: { boundsHits: 1 }, reason: 'field bounds 1' },
      { choices: { A: 'A2', B: 'B5', C: 'C2' }, hits: { boundsHits: 1 }, reason: 'field bounds 1' },
    ];
    for (const { choices, hits, reason } of cases) {
      const slots = fixtureSlots()
        .map((slot) => ({ slotId: slot.slotId, options: slot.options.filter((option) => option.routeId === choices[slot.slotId]) }))
        .filter((slot) => slot.options.length > 0);
      const current = pickFrom(slots, choices);
      const control = detectorAssessment(current);
      expect(control.status, keyOf(current)).toBe('conflict');
      const result = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP }, claimClear(detectorEvaluate()));
      expect(result.recommended, keyOf(current)).toEqual([]);
      expect(result.status, keyOf(current)).toBe('no-solution');
      expect(result.optimalGuaranteed, keyOf(current)).toBe(false);
      expect(result.conflicts.count, keyOf(current)).toBe(1);
      expect(result.conflicts.reasonCounts, keyOf(current)).toEqual([{ reason, count: 1 }]);
      expect(result.conflicts.examples[0], keyOf(current)).toMatchObject({
        key: keyOf(current), ordinal: 0, isBaseline: true, notes: ['hits-with-clear-status'],
        assessment: { status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, ...hits, reasons: [reason] },
      });
      expect(result.baseline.notes, keyOf(current)).toEqual(['hits-with-clear-status']);
      expect(result.scale.contradictoryAssessments, keyOf(current)).toBe(1);
      expect(result.unknown.count + result.invalid.count, keyOf(current)).toBe(0);
    }
  });

  it('ranks the legal combinations normally next to contradictory ones and reports every excluded one with its evidence', () => {
    const slots = fixtureSlots();
    // The table the evaluator answers from, and the independent truth, are the same detector run.
    const truth = new Map<string, Assessment>();
    for (const key of ALL_KEYS) {
      const choices = Object.fromEntries(key.split('|').map((part) => part.split('=')));
      truth.set(key, detectorAssessment(pickFrom(slots, choices as Record<string, string>)));
    }
    const claimed = new Map([...truth].map(([key, assessment]) => [key, { ...assessment, status: 'clear' as const }]));
    const evaluate: Evaluate = (picks) => claimed.get(keyOf(picks))!;
    const contradicted = [...truth].filter(([, assessment]) => assessment.plannedPairs + assessment.boundsHits + assessment.obstacleHits > 0);
    expect(claimed.size).toBe(60);
    expect(contradicted.length).toBe(46);
    expect(legalTopK(claimed, 60)).toHaveLength(14);

    const result = searchRouteCombinations({ slots, limit: 60, groupExamples: 60, budget: NO_BUDGET_CAP }, evaluate);
    expect(result.status).toBe('completed');
    expect(result.stopReason).toBe('exhausted');
    expect(result.optimalGuaranteed).toBe(true);
    // The 14 real combinations rank exactly as the independent comparator says.
    expect(result.recommended.map((item) => item.key)).toEqual(legalTopK(claimed, 60));
    expect(result.recommended.map((item) => item.rank)).toEqual(result.recommended.map((_, index) => index + 1));
    expect(result.recommended.every((item) => trustworthy(item.assessment) && item.notes.length === 0)).toBe(true);
    // Every contradictory combination is reported once, under conflicts, with everything it said.
    expect(result.conflicts.count).toBe(46);
    expect(result.conflicts.examples).toHaveLength(46);
    expect(result.conflicts.examples.map((item) => item.key)).toEqual(contradicted.map(([key]) => key));
    const byKey = new Map(slots.flatMap((slot) => slot.options.map((option) => [`${slot.slotId}=${option.routeId}`, option.robot])));
    for (const record of result.conflicts.examples) {
      expect(record.assessment, record.key).toEqual(claimed.get(record.key));
      expect(record.notes, record.key).toEqual(['hits-with-clear-status']);
      expect(record.ordinal, record.key).toBe(ALL_KEYS.indexOf(record.key));
      expect(record.alliance, record.key).toBe('blue');
      expect(record.details, record.key).toHaveLength(3);
      for (const pick of record.picks) expect(pick.robot, record.key).toBe(byKey.get(`${pick.slotId}=${pick.routeId}`));
    }
    const reasonTotals = new Map<string, number>();
    for (const [, assessment] of contradicted) {
      for (const reason of assessment.reasons) reasonTotals.set(reason, (reasonTotals.get(reason) ?? 0) + 1);
    }
    expect(result.conflicts.reasonCounts).toEqual(
      [...reasonTotals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([reason, count]) => ({ reason, count })),
    );
    expect(result.scale).toMatchObject({ enumerated: 60, evaluated: 60, evaluationsTotal: 60, reusedBaseline: 0, contradictoryAssessments: 46 });
    expect(result.unknown.count).toBe(0);
    expect(result.invalid.count).toBe(0);
    // Nothing is counted twice: every visited combination is in exactly one group.
    expect(result.recommended.length + result.conflicts.count + result.unknown.count + result.invalid.count).toBe(60);
  });

  it('does not launder an unreadable count into a feasible zero', () => {
    const unreadable: Record<string, unknown> = {
      nan: Number.NaN,
      negative: -1,
      fractional: 1.5,
      infinite: Number.POSITIVE_INFINITY,
      missing: undefined,
      text: '1',
      nothing: null,
    };
    const slots: RouteSlotCandidates[] = [{
      slotId: 'A',
      options: ['ok', ...Object.keys(unreadable)].map((routeId) => ({ routeId, robot: makeRobot('C1') })),
    }];
    const evaluate: Evaluate = (picks) => picks[0]!.routeId === 'ok'
      ? { ...CLEAR, finishS: 9 }
      : { ...CLEAR, plannedPairs: unreadable[picks[0]!.routeId] as number, reasons: ['unchecked'] };
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP, groupExamples: 60 }, evaluate);
    // Only the readable verdict is feasible, even though it is the slowest one.
    expect(result.recommended.map((item) => item.key)).toEqual(['A=ok']);
    expect(result.status).toBe('completed');
    expect(result.unknown.count).toBe(Object.keys(unreadable).length);
    expect(result.unknown.examples).toHaveLength(Object.keys(unreadable).length);
    for (const record of result.unknown.examples) {
      expect(record.assessment.status, record.key).toBe('unknown');
      expect(record.notes, record.key).toEqual(['malformed-assessment']);
      expect(record.assessment.reasons, record.key).toEqual(['unchecked']);
    }
    expect(result.conflicts.count).toBe(0);
    expect(result.scale.contradictoryAssessments).toBe(0);

    // Nothing but unreadable counts: no feasible optimum may be claimed.
    const blind = searchRouteCombinations({
      slots: [{ slotId: 'A', options: [{ routeId: 'nan', robot: makeRobot('C1') }] }], budget: NO_BUDGET_CAP,
    }, () => ({ ...CLEAR, plannedPairs: Number.NaN }));
    expect(blind).toMatchObject({ status: 'no-solution', stopReason: 'exhausted', optimalGuaranteed: false, recommended: [] });
    expect(blind.unknown.count).toBe(1);

    // A worse verdict is never upgraded by an unreadable count; a confirmed hit still wins over one.
    const mixed = searchRouteCombinations({
      slots: [{
        slotId: 'A',
        options: [
          { routeId: 'hit-and-garbage', robot: makeRobot('C1') },
          { routeId: 'conflict-and-garbage', robot: makeRobot('C1') },
          { routeId: 'unknown-and-garbage', robot: makeRobot('C1') },
          { routeId: 'invalid-and-garbage', robot: makeRobot('C1') },
        ],
      }],
      budget: NO_BUDGET_CAP,
    }, (picks) => {
      const garbage = { boundsHits: Number.NaN, reasons: ['garbage'] };
      switch (picks[0]!.routeId) {
        case 'hit-and-garbage': return { ...CLEAR, ...garbage, plannedPairs: 1, reasons: ['planned overlap A~B', 'garbage'] };
        case 'conflict-and-garbage': return { ...CLEAR, ...garbage, status: 'conflict', reasons: ['planned overlap A~B'] };
        case 'unknown-and-garbage': return { ...CLEAR, ...garbage, status: 'unknown' };
        default: return { ...CLEAR, ...garbage, status: 'invalid' };
      }
    });
    expect(mixed.recommended).toEqual([]);
    expect(mixed.conflicts.count).toBe(2);
    expect(mixed.conflicts.examples.map((item) => [item.picks[0]!.routeId, item.assessment.status, item.assessment.plannedPairs, item.notes])).toEqual([
      ['hit-and-garbage', 'clear', 1, ['malformed-assessment', 'hits-with-clear-status']],
      ['conflict-and-garbage', 'conflict', 0, ['malformed-assessment']],
    ]);
    expect(mixed.unknown.count).toBe(1);
    expect(mixed.invalid.count).toBe(1);
    expect(mixed.scale.contradictoryAssessments).toBe(1);
  });

  it('tells a legitimately absent metric from an unreadable count', () => {
    const table: Record<string, Partial<Assessment>> = {
      'A=A1': { finishS: null, minCenterDistanceM: null },
      'A=A2': { finishS: 5 },
      'A=A3': { finishS: Number.NaN, minCenterDistanceM: -1 },
      'A=A4': { plannedPairs: Number.NaN },
    };
    const result = searchRouteCombinations({ slots: fixtureSlots().slice(0, 1), budget: NO_BUDGET_CAP }, scripted(table));
    // Absent metrics are ranked as unknown (after every known value) and stay feasible;
    // the unreadable count is the one thing that leaves the recommendations.
    expect(result.recommended.map((item) => item.key)).toEqual(['A=A2', 'A=A1', 'A=A3']);
    expect(result.recommended.map((item) => [item.key, item.finishS, item.minCenterDistanceM, item.notes])).toEqual([
      ['A=A2', 5, 1.5, []],
      ['A=A1', null, null, ['unknown-metrics']],
      ['A=A3', null, null, ['malformed-assessment', 'unknown-metrics']],
    ]);
    expect(result.unknown.count).toBe(1);
    expect(result.unknown.examples[0]).toMatchObject({ key: 'A=A4', notes: ['malformed-assessment'], assessment: { status: 'unknown', plannedPairs: 0 } });
    expect(result.scale.contradictoryAssessments).toBe(0);
  });

  it('keeps a tolerance-only pair recommendable and flagged: by the shared contract it is not a confirmed hit', () => {
    const only = (...routeIds: string[]): RouteSlotCandidates[] => routeIds.map((routeId) => ({
      slotId: routeId[0]!, options: [{ routeId, robot: makeRobot(routeId) }],
    }));
    const slots = only('A4', 'B1', 'C1');
    const current = pickFrom(slots, { A: 'A4', B: 'B1', C: 'C1' });
    const control = detectorAssessment(current, 0.5);
    // Clear on paper; the pair overlaps only when A4 starts up to 0.5 s earlier.
    expect(control).toMatchObject({ status: 'unknown', plannedPairs: 0, tolerancePairs: 1, boundsHits: 0, obstacleHits: 0 });
    expect(control.reasons).toEqual(['tolerance-only overlap A~B']);

    // tolerancePairs counts pairs with no nominal overlap, so it contradicts nothing: the
    // combination stays feasible and carries the risk as a note, exactly as before #465.
    const result = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP }, claimClear(detectorEvaluate({ toleranceS: 0.5 })));
    expect(result).toMatchObject({ status: 'completed', optimalGuaranteed: true });
    expect(result.recommended).toHaveLength(1);
    expect(result.recommended[0]).toMatchObject({ key: 'A=A4|B=B1|C=C1', rank: 1, isBaseline: true, notes: ['tolerance-pairs'] });
    expect(result.recommended[0]!.assessment).toEqual({ ...control, status: 'clear' });
    expect(result.conflicts.count).toBe(0);
    expect(result.scale.contradictoryAssessments).toBe(0);
    expect(result.baseline).toMatchObject({ notes: ['tolerance-pairs'] });

    // Under the same tolerance the nominal crossing is still a confirmed hit.
    const crossing = only('A1', 'B1', 'C1');
    const crossed = searchRouteCombinations(
      { slots: crossing, current: pickFrom(crossing, { A: 'A1', B: 'B1', C: 'C1' }), budget: NO_BUDGET_CAP },
      claimClear(detectorEvaluate({ toleranceS: 0.5 })),
    );
    expect(crossed.recommended).toEqual([]);
    expect(crossed.conflicts.count).toBe(1);
    expect(crossed.scale.contradictoryAssessments).toBe(1);
  });

  it('applies the same rule to a reused contradictory baseline', () => {
    const slots = fixtureSlots();
    const evaluate = claimClear(detectorEvaluate());
    const control = detectorAssessment(pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' }));

    // Same robot objects: one evaluation, reused by the enumeration.
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    const reused = searchRouteCombinations({ slots, current, limit: 60, budget: NO_BUDGET_CAP }, evaluate);
    expect(reused.baseline).toMatchObject({ key: 'A=A1|B=B1|C=C1', match: 'same-object', notes: ['hits-with-clear-status'] });
    expect(reused.baseline.assessment).toEqual({ ...control, status: 'clear' });
    expect(reused.scale).toMatchObject({ evaluationsTotal: 60, evaluated: 59, baselineEvaluations: 1, reusedBaseline: 1, contradictoryAssessments: 46 });
    expect(reused.recommended).toHaveLength(14);
    expect(reused.recommended.some((item) => item.isBaseline)).toBe(false);
    const flagged = reused.conflicts.examples.find((item) => item.isBaseline)!;
    expect(flagged).toMatchObject({ key: 'A=A1|B=B1|C=C1', ordinal: 0, notes: ['hits-with-clear-status'] });
    expect(flagged.assessment).toEqual({ ...control, status: 'clear' });
    expect(flagged.picks.map((pick) => pick.robot)).toEqual(current.map((pick) => pick.robot));
    // The baseline is reported once — in the conflict group — never a second time on its own.
    expect(reused.conflicts.examples.filter((item) => item.key === 'A=A1|B=B1|C=C1')).toHaveLength(1);

    // Same ids, different objects: the baseline and the enumerated twin are both evaluated, both excluded.
    const twins = current.map((pick) => ({ ...pick, robot: { ...pick.robot } }));
    const twice = searchRouteCombinations({ slots, current: twins, limit: 60, budget: NO_BUDGET_CAP }, evaluate);
    expect(twice.baseline).toMatchObject({ match: 'same-ids', notes: ['hits-with-clear-status'] });
    expect(twice.scale).toMatchObject({ evaluationsTotal: 61, baselineEvaluations: 1, reusedBaseline: 0, contradictoryAssessments: 46 });
    expect(twice.recommended.some((item) => item.isBaseline)).toBe(false);
    expect(twice.conflicts.examples.find((item) => item.isBaseline)).toMatchObject({ key: 'A=A1|B=B1|C=C1', notes: ['hits-with-clear-status'] });

    // A consistent baseline is untouched: no note, nothing moved.
    const honest = searchRouteCombinations({ slots, current, limit: 60, budget: NO_BUDGET_CAP }, detectorEvaluate());
    expect(honest.baseline).toMatchObject({ match: 'same-object', notes: [] });
    expect(honest.baseline.assessment).toEqual(control);
    expect(honest.conflicts.examples.find((item) => item.isBaseline)).toMatchObject({ key: 'A=A1|B=B1|C=C1', notes: [] });
    expect(honest.scale.contradictoryAssessments).toBe(0);

    // A contradictory baseline outside the space is still evaluated and flagged on its own record;
    // nothing is enumerated for it, so the scale counter only reflects the enumerated records.
    const outside = searchRouteCombinations({ slots, current, limit: 60, budget: NO_BUDGET_CAP, excluded: [{ slotId: 'A', routeId: 'A1' }] }, evaluate);
    expect(outside.baseline).toMatchObject({ match: 'outside-space', notes: ['hits-with-clear-status'] });
    expect(outside.baseline.assessment).toEqual({ ...control, status: 'clear' });
    expect(outside.recommended.some((item) => item.isBaseline)).toBe(false);
    expect(outside.scale).toMatchObject({ effectiveSpace: 45, enumerated: 45, baselineEvaluations: 1, reusedBaseline: 0, evaluationsTotal: 46 });
    expect(outside.scale.contradictoryAssessments).toBe(outside.conflicts.count);
    expect(outside.conflicts.examples.some((item) => item.isBaseline)).toBe(false);
  });

  it('never recommends a contradictory record after the budget runs out', () => {
    const slots = fixtureSlots();
    const evaluate = claimClear(detectorEvaluate());
    const claimed = new Map(ALL_KEYS.map((key) => {
      const choices = Object.fromEntries(key.split('|').map((part) => part.split('=')));
      return [key, detectorAssessment(pickFrom(slots, choices as Record<string, string>))];
    }));
    const checkVisited = (result: ReturnType<typeof searchRouteCombinations>, visited: readonly string[]): void => {
      expect(result.optimalGuaranteed).toBe(false);
      expect(result.exhaustive).toBe(false);
      // The partial list is the independent top K of exactly the visited combinations.
      const visitedTable = new Map(visited.map((key) => [key, claimed.get(key)!]));
      expect(result.recommended.map((item) => item.key)).toEqual(legalTopK(visitedTable, visited.length));
      const expectedConflicts = visited.filter((key) => !trustworthy(claimed.get(key)!));
      expect(result.conflicts.count).toBe(expectedConflicts.length);
      expect(result.scale.contradictoryAssessments).toBe(expectedConflicts.length);
      expect(result.conflicts.examples.filter((item) => item.notes.includes('hits-with-clear-status')).length).toBe(expectedConflicts.length);
      expect(result.recommended.every((item) => trustworthy(item.assessment))).toBe(true);
      expect(result.recommended.length + result.conflicts.count + result.unknown.count + result.invalid.count).toBe(result.scale.enumerated);
    };

    // The baseline is the only visited combination: evaluated once, reused, filed as a conflict.
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    const one = searchRouteCombinations({ slots, current, budget: 1 }, evaluate);
    expect(one).toMatchObject({ status: 'truncated', stopReason: 'budget', recommended: [] });
    expect(one.budget).toEqual({ limit: 1, used: 1, baselineIncluded: true });
    expect(one.scale).toMatchObject({
      effectiveSpace: 60, enumerated: 1, evaluated: 0, baselineEvaluations: 1, reusedBaseline: 1, evaluationsTotal: 1, unvisited: 59,
    });
    checkVisited(one, ALL_KEYS.slice(0, 1));
    expect(one.conflicts.examples[0]).toMatchObject({ key: 'A=A1|B=B1|C=C1', isBaseline: true, notes: ['hits-with-clear-status'] });
    expect(one.baseline.notes).toEqual(['hits-with-clear-status']);

    // Ten evaluations into the mixed space, no baseline.
    const ten = searchRouteCombinations({ slots, budget: 10 }, evaluate);
    expect(ten).toMatchObject({ status: 'truncated', stopReason: 'budget' });
    expect(ten.budget).toEqual({ limit: 10, used: 10, baselineIncluded: true });
    expect(ten.scale).toMatchObject({ enumerated: 10, evaluated: 10, evaluationsTotal: 10, unvisited: 50 });
    checkVisited(ten, ALL_KEYS.slice(0, 10));
  });

  it('keeps contradictory records out of the recommendations when cancelled', () => {
    const slots = fixtureSlots();
    const base = detectorEvaluate();
    const claimed = new Map(ALL_KEYS.map((key) => [key, { ...detectorAssessment(pickFrom(slots, Object.fromEntries(key.split('|').map((part) => part.split('='))) as Record<string, string>)), status: 'clear' as const }]));
    const controller = new AbortController();
    const evaluate: Evaluate = (picks) => {
      const assessment = { ...base(picks), status: 'clear' as const };
      if (keyOf(picks) === 'A=A1|B=B2|C=C3') controller.abort(new Error('user stop'));
      return assessment;
    };
    const result = searchRouteCombinations({ slots, budget: NO_BUDGET_CAP, signal: controller.signal }, evaluate);
    // A1/B1/C1 … A1/B2/C3 = 6 evaluations before the signal is seen.
    expect(result).toMatchObject({ status: 'cancelled', stopReason: 'cancelled', cancelReason: 'user stop', optimalGuaranteed: false, exhaustive: false });
    expect(result.scale).toMatchObject({ evaluationsTotal: 6, enumerated: 6, unvisited: 54 });
    const visited = ALL_KEYS.slice(0, 6);
    expect(result.recommended.map((item) => item.key)).toEqual(legalTopK(new Map(visited.map((key) => [key, claimed.get(key)!])), visited.length));
    const expectedConflicts = visited.filter((key) => !trustworthy(claimed.get(key)!));
    expect(result.conflicts.count).toBe(expectedConflicts.length);
    expect(result.conflicts.examples.map((item) => [item.key, item.notes])).toEqual(expectedConflicts.map((key) => [key, ['hits-with-clear-status']]));
    expect(result.recommended.every((item) => trustworthy(item.assessment))).toBe(true);
    expect(result.recommended.length + result.conflicts.count).toBe(6);

    // Aborted before anything ran: nothing is evaluated or grouped.
    const preAborted = new AbortController();
    preAborted.abort('nope');
    const current = pickFrom(slots, { A: 'A1', B: 'B1', C: 'C1' });
    const nothing = searchRouteCombinations({ slots, current, budget: NO_BUDGET_CAP, signal: preAborted.signal }, evaluate);
    expect(nothing).toMatchObject({ status: 'cancelled', stopReason: 'cancelled', cancelReason: 'nope', recommended: [] });
    expect(nothing.baseline).toMatchObject({ assessment: null, notes: [] });
    expect(nothing.conflicts.count).toBe(0);
    expect(nothing.scale.evaluationsTotal).toBe(0);
  });

  it('keeps the default group-example cap for re-filed records', () => {
    const result = searchRouteCombinations({ slots: fixtureSlots(), budget: NO_BUDGET_CAP }, claimClear(detectorEvaluate()));
    expect(result.conflicts.count).toBe(46);
    expect(result.conflicts.examples).toHaveLength(ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES);
    expect(result.conflicts.examples.every((item) => item.notes.includes('hits-with-clear-status'))).toBe(true);
  });
});
