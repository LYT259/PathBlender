/**
 * createCandidateEvaluator — the production detectors behind the shared
 * `Evaluate` contract (phase-2 task 12).
 *
 * Every trajectory here is synthetic and explicit: a 16 m × 8 m custom
 * field, straight-line routes at a stated speed, 0.9 m × 0.9 m bumpers.
 * Expectations are hand-derived from that geometry and cross-checked
 * against the original detectors called directly.
 */
import { describe, expect, it } from 'vitest';
import {
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  fieldById,
  makeCustomField,
  makeSession,
  minimumSeparation,
  obstaclesForField,
} from '../src';
import type { SessionRouteOption, SessionTrajectory, Trajectory, TrajectorySample } from '../src';
import {
  DELAY_EVALUATOR_DEFAULT_STEPS,
  createCandidateEvaluator,
  validateEvaluatorContext,
} from '../src/strategy/candidate-evaluator';
import type { DelayEvaluatorContext } from '../src/strategy/candidate-evaluator';
import { DELAY_REASON, parseDelayReason } from '../src/strategy/delay-contract';
import type { DelayPickedRoute } from '../src/strategy/delay-contract';
import { currentStartDelayS, withStartDelay } from '../src/strategy/delay-replay';

/* ------------------------------------------------------------------ */
/* Synthetic data                                                      */
/* ------------------------------------------------------------------ */

/** 0.9 m × 0.9 m bumper box centred on the pose. */
const GEOMETRY = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 } as const;

/** Synthetic playfield 16 m × 8 m, 15 s autonomous period. */
const FIELD = makeCustomField({
  name: 'Synthetic 16x8',
  lengthM: 16,
  widthM: 8,
  ppm: 100,
  marginM: 0.5,
  pixelWidth: 1700,
  pixelHeight: 900,
  autoPeriodS: 15,
});

type Point = [t: number, x: number, y: number, heading?: number];

/** Piecewise-linear route through the given (time, x, y[, heading]) points; velocity by central difference. */
function route(id: string, points: Point[], extra: Partial<Trajectory> = {}): Trajectory {
  const samples: TrajectorySample[] = points.map(([t, x, y, heading = 0], index) => {
    const before = points[index - 1] ?? [t, x, y];
    const after = points[index + 1] ?? [t, x, y];
    const dt = after[0] - before[0];
    return {
      t, x, y, heading,
      vx: dt > 0 ? (after[1] - before[1]) / dt : 0,
      vy: dt > 0 ? (after[2] - before[2]) / dt : 0,
      omega: 0,
    };
  });
  return {
    id,
    name: id,
    teamName: '',
    teamNumber: '',
    source: 'choreo-traj',
    alliance: 'blue',
    samples,
    durationS: samples[samples.length - 1]!.t,
    geometry: { ...GEOMETRY },
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
    timingSource: 'full-config',
    ...extra,
  };
}

/** Straight line from `from` to `to` taking `durationS` seconds; speed = distance / durationS. */
function line(id: string, from: [number, number], to: [number, number], durationS: number, extra: Partial<Trajectory> = {}): Trajectory {
  return route(id, [[0, from[0], from[1]], [durationS, to[0], to[1]]], extra);
}

function robot(trajectory: Trajectory, startDelayS = 0, extra: Partial<SessionTrajectory> = {}): SessionTrajectory {
  return { ...makeSession(trajectory), startDelayS, ...extra };
}

function pick(slotId: string, trajectory: Trajectory, startDelayS = 0, extra: Partial<SessionTrajectory> = {}): DelayPickedRoute {
  return { slotId, routeId: trajectory.id, robot: robot(trajectory, startDelayS, extra) };
}

/**
 * The joint sample shared with task 13. Three fixed slots A, B, C with 4, 5
 * and 3 routes (ids count from 1). A1 and B1 cross the field centre (8, 4)
 * at the same instant (t = 3 s, both at zero delay); C1 is far from it.
 * A2, B3 and C2 are a known-disjoint set.
 */
const A1 = line('A1', [2, 4], [14, 4], 6); // 2 m/s, centre at t = 3
const A2 = line('A2', [2, 5.5], [14, 5.5], 6); // 2 m/s
const A3 = line('A3', [2, 4], [14, 4], 8); // 1.5 m/s, centre at t = 4
const A4 = line('A4', [2, 2], [14, 2], 6); // 2 m/s
const B1 = line('B1', [8, 1], [8, 7], 6); // 1 m/s, centre at t = 3
const B2 = line('B2', [8, 1], [8, 7], 3); // 2 m/s, centre at t = 1.5
const B3 = line('B3', [5, 1], [5, 7], 6); // 1 m/s
const B4 = line('B4', [11, 1], [11, 7], 6); // 1 m/s
const B5 = line('B5', [8, 7], [8, 1], 6); // 1 m/s top→bottom, centre at t = 3
const C1 = line('C1', [1, 7], [5, 7], 4); // 1 m/s, top-left corner
const C2 = line('C2', [1, 1], [5, 1], 4); // 1 m/s, bottom-left corner
const C3 = line('C3', [15, 7], [11, 7], 4); // 1 m/s, top-right corner

const context = (over: Partial<DelayEvaluatorContext> = {}): DelayEvaluatorContext => ({
  field: FIELD,
  fieldVariant: 'welded',
  toleranceS: 0,
  deadlineS: 15,
  ...over,
});

const evaluateWith = (over: Partial<DelayEvaluatorContext> = {}) => createCandidateEvaluator(context(over));

const codes = (reasons: readonly string[]): string[] => reasons.map((reason) => parseDelayReason(reason).code);

/** Robots of a pick list, in order — what App.tsx hands its detectors. */
const robotsOf = (picks: readonly DelayPickedRoute[]): SessionTrajectory[] => picks.map((entry) => entry.robot);

/* ------------------------------------------------------------------ */
/* Context                                                             */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: context', () => {
  it('refuses a context that would loosen or corrupt the checks', () => {
    expect(validateEvaluatorContext(context())).toEqual([]);
    for (const toleranceS of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, 1.0001]) {
      expect(validateEvaluatorContext(context({ toleranceS }))).toHaveLength(1);
      expect(() => createCandidateEvaluator(context({ toleranceS }))).toThrow(TypeError);
    }
    expect(validateEvaluatorContext(context({ toleranceS: 1 }))).toEqual([]);
    expect(validateEvaluatorContext(context({ deadlineS: 0 }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ deadlineS: Number.NaN }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ fieldVariant: 'frank' as never }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ deadlineS: 10, deadlineMarginS: 10 }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ field: { ...FIELD, lengthM: -1 } }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ deadlineMarginS: 15 }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ expectedSlotIds: ['A', 'A'] }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ steps: { collisionS: 0 } }))).toHaveLength(1);
    expect(validateEvaluatorContext(context({ timingUncertainty: 'ignore' as never }))).toHaveLength(1);
  });

  it('binds the production conditions at creation', () => {
    const evaluate = evaluateWith({ toleranceS: 0.25, deadlineS: 12, deadlineMarginS: 1, fieldVariant: 'andymark' });
    expect(evaluate.conditions).toEqual({
      toleranceS: 0.25,
      deadlineS: 12,
      deadlineMarginS: 1,
      fieldVariant: 'andymark',
      obstacleCount: 0, // a custom field carries no obstacles
      steps: DELAY_EVALUATOR_DEFAULT_STEPS,
      timingUncertainty: 'caveat',
    });
    expect(DELAY_EVALUATOR_DEFAULT_STEPS).toEqual({ collisionS: 0.02, boundsS: 0.05, obstaclesS: 0.05, separationS: 0.05 });
  });
});

/* ------------------------------------------------------------------ */
/* Collision pairs                                                     */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: collision pairs', () => {
  it('reports the joint sample: A1 and B1 cross the centre simultaneously, C1 is far away', () => {
    const picks = [pick('A', A1), pick('B', B1), pick('C', C1)];
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('conflict');
    expect(detail.plannedPairs).toBe(1);
    expect(detail.tolerancePairs).toBe(0);
    expect(detail.boundsHits).toBe(0);
    expect(detail.obstacleHits).toBe(0);
    expect(detail.finishS).toBe(6);
    // Both robots are at (8, 4) at t = 3: a true zero (to interpolation
    // rounding), not a placeholder.
    expect(Math.abs(detail.minCenterDistanceM!)).toBeLessThan(1e-9);
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision]);
    expect(detail.pairs).toHaveLength(1);
    expect(detail.pairs[0]).toMatchObject({ aSlotId: 'A', bSlotId: 'B', kind: 'planned', plannedIntervals: 1, relation: 'teammates' });
    // Overlap while |2(t−3)| ≤ 0.9 and |t−3| ≤ 0.9: t ∈ [2.55, 3.45], which
    // on the detector's 0.02 s lattice (anchored at 0) is [2.56, 3.44].
    expect(detail.pairs[0]!.earliestT).toBeCloseTo(2.56, 5);
    expect(detail.pairs[0]!.latestT).toBeCloseTo(3.44, 5);
    // Same verdict as the original detector on the same robots.
    expect(detail.conflicts).toEqual(detectCollisions(robotsOf(picks)));
    expect(detail.conflicts.map((hit) => [hit.aId, hit.bId, hit.kind])).toEqual([['A1', 'B1', 'planned']]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B', 'C']);
    expect(detail.slots.map((slot) => [slot.slotId, slot.state, slot.startS, slot.endS, slot.timingBasis])).toEqual([
      ['A', 'evaluated', 0, 6, ['full-config']],
      ['B', 'evaluated', 0, 6, ['full-config']],
      ['C', 'evaluated', 0, 4, ['full-config']],
    ]);
  });

  it('the plain Assessment carries exactly the contract fields', () => {
    const assessment = evaluateWith()([pick('A', A1), pick('B', B1), pick('C', C1)]);
    expect(Object.keys(assessment).sort()).toEqual(
      ['boundsHits', 'finishS', 'minCenterDistanceM', 'obstacleHits', 'plannedPairs', 'reasons', 'status', 'tolerancePairs'],
    );
    expect(assessment).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6 });
  });

  it('is clear for the known-disjoint set A2 / B3 / C2 up to a large tolerance', () => {
    const picks = [pick('A', A2), pick('B', B3), pick('C', C2)];
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('clear');
    expect(detail.reasons).toEqual([]);
    expect(detail.pairs).toEqual([]);
    expect(detail.finishS).toBe(6);
    // A2 at (2 + 2t, 5.5), B3 at (5, 1 + t): closest at t = 2.1 → (1.2, 2.4)
    // apart → √7.2 ≈ 2.683 m (on the 0.05 s lattice exactly).
    expect(detail.minCenterDistanceM).toBeCloseTo(Math.sqrt(7.2), 5);
    expect(detail.minCenterDistanceM).toBe(minimumSeparation(robotsOf(picks))!.distanceM);
    // The tightest pair needs 1.65 s of relative slip to touch (A2 into
    // B3's lane while B3 is still there). The worst relative slip is 2δ, so
    // the set stays clear through δ = 0.5 and collides by δ = 0.9.
    expect(evaluateWith({ toleranceS: 0.3 })(picks).status).toBe('clear');
    expect(evaluateWith({ toleranceS: 0.5 })(picks).status).toBe('clear');
    expect(evaluateWith({ toleranceS: 0.9 })(picks)).toMatchObject({ status: 'conflict', tolerancePairs: 1, plannedPairs: 0 });
  });

  it('counts unordered slot pairs once each, and never double-counts a planned pair as tolerance-only', () => {
    const picks = [pick('A', A1), pick('B', B1), pick('C', B5)];
    const nominal = evaluateWith().detail(picks);
    // A×B, A×C and B×C all meet at the centre.
    expect(nominal.plannedPairs).toBe(3);
    expect(nominal.tolerancePairs).toBe(0);
    expect(nominal.pairs.map((pair) => `${pair.aSlotId}${pair.bSlotId}`).sort()).toEqual(['AB', 'AC', 'BC']);
    expect(nominal.conflicts).toEqual(detectCollisions(robotsOf(picks)));
    // Order of picks does not change the pair set.
    const reversed = evaluateWith().detail([...picks].reverse());
    expect(reversed.plannedPairs).toBe(3);
    expect(reversed.status).toBe('conflict');
    // A1 × B1 has a planned overlap and further tolerance-only windows; the
    // pair is planned once, and not also counted as a tolerance pair.
    const withTolerance = evaluateWith({ toleranceS: 0.3 }).detail([pick('A', A1), pick('B', B1)]);
    expect(withTolerance.plannedPairs).toBe(1);
    expect(withTolerance.tolerancePairs).toBe(0);
    expect(withTolerance.pairs[0]).toMatchObject({ kind: 'planned', plannedIntervals: 1 });
    expect(codes(withTolerance.reasons)).not.toContain(DELAY_REASON.toleranceCollision);
  });

  it('a tolerance-only collision is a conflict, not a clear', () => {
    // B1 1.5 s late: 0.15 s of paper clearance either side of A1's crossing.
    const picks = [pick('A', A1), pick('B', B1, 1.5)];
    expect(evaluateWith().detail(picks)).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0, reasons: [] });
    const detail = evaluateWith({ toleranceS: 0.3 }).detail(picks);
    expect(detail.status).toBe('conflict');
    expect(detail.plannedPairs).toBe(0);
    expect(detail.tolerancePairs).toBe(1);
    expect(detail.reasons).toEqual([DELAY_REASON.toleranceCollision]);
    expect(detail.pairs[0]).toMatchObject({ aSlotId: 'A', bSlotId: 'B', kind: 'tolerance', plannedIntervals: 0 });
    expect(detail.conflicts.length).toBeGreaterThan(0);
    expect(detail.conflicts.every((hit) => hit.kind === 'tolerance')).toBe(true);
    expect(detail.conflicts).toEqual(detectCollisions(robotsOf(picks), { toleranceS: 0.3 }));
  });

  it('treats the tolerance as the per-robot ±δ it is, not as a relative pair tolerance', () => {
    // Paper clearance between A1 and B1 needs |Δstart| ≥ 1.35 s. Under δ
    // each start may slip, so the worst relative slip is 2δ and clearance
    // needs 1.35 + 2δ.
    const pair = (startB: number) => [pick('A', A1), pick('B', B1, startB)];
    const evaluate = evaluateWith({ toleranceS: 0.3 });
    // 1.8 s apart clears a RELATIVE 0.3 s window (1.65) but not ±0.3 per
    // robot (1.95): still a tolerance collision.
    expect(evaluate(pair(1.8))).toMatchObject({ status: 'conflict', plannedPairs: 0, tolerancePairs: 1 });
    // 2.4 s apart clears 1.95.
    expect(evaluate(pair(2.4))).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0, reasons: [] });
  });

  it('keeps minimum centre distance as a nominal-time metric only', () => {
    const picks = [pick('A', A1), pick('B', B1, 1.5)];
    // A1 at (8 + 2(t−3), 4), B1 at (8, 4 + (t−4.5)): closest at t = 3.3,
    // dx = 0.6, dy = −1.2 → √1.8 m. On the 0.05 s lattice exactly.
    const expected = Math.sqrt(1.8);
    const a = evaluateWith().detail(picks).minCenterDistanceM;
    const b = evaluateWith({ toleranceS: 0.3 }).detail(picks).minCenterDistanceM;
    expect(a).toBeCloseTo(expected, 5);
    expect(b).toBeCloseTo(expected, 5);
    // …while the tolerance scan still finds the collision those two would have.
    expect(evaluateWith({ toleranceS: 0.3 })(picks).status).toBe('conflict');
  });

  it('reports null, never a made-up 0, when there is nothing to measure', () => {
    const single = evaluateWith().detail([pick('A', A1)]);
    expect(single).toMatchObject({ status: 'clear', minCenterDistanceM: null, plannedPairs: 0, finishS: 6, reasons: [] });
    const none = evaluateWith().detail([]);
    expect(none).toMatchObject({ status: 'invalid', minCenterDistanceM: null, finishS: null, reasons: [DELAY_REASON.invalidPicks] });
  });

  it('resolves pairs by slot even when two slots share one trajectory object', () => {
    // Slots A and C both carry the SAME trajectory object (same id) as the
    // slot's trajectory; C plays a composition that starts elsewhere, so
    // only A meets B1 at the centre. (Two slots literally waiting on one
    // start pose would overlap by the parked-before-start rule.)
    const shared = line('shared', [2, 4], [14, 4], 6);
    const elsewhere = line('elsewhere', [1, 1], [5, 1], 4);
    const options = [{ id: 'elsewhere', relPath: 'elsewhere.traj', trajectory: elsewhere }];
    const picks = [
      { slotId: 'A', routeId: 'r', robot: robot(shared) },
      { slotId: 'B', routeId: 'B1', robot: robot(B1) },
      { slotId: 'C', routeId: 'legs', robot: robot(shared, 1, {
        routeOptions: options,
        sequence: { segments: [{ id: 's1', routeId: 'elsewhere', waitBeforeS: 1 }] },
      }) },
    ];
    const detail = evaluateWith().detail(picks);
    expect(detail.plannedPairs).toBe(1);
    expect(detail.pairs[0]).toMatchObject({ aSlotId: 'A', bSlotId: 'B', kind: 'planned' });
    // Reported ids are the trajectories' own (duplicated) ids again.
    expect(detail.conflicts.map((hit) => [hit.aId, hit.bId])).toEqual([['shared', 'B1']]);
    // The slot-based count is what the App's detector cannot give by id alone.
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B', 'C']);
  });
});

/* ------------------------------------------------------------------ */
/* Field bounds and obstacles                                          */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: field bounds and obstacles', () => {
  it('counts out-of-bounds intervals as the bounds detector reports them', () => {
    // Runs off the far wall at 2 m/s: x = 16 − 0.45 + 0.0762 at t ≈ 6.81.
    const runaway = line('runaway', [2, 4], [17, 4], 7.5);
    const picks = [pick('A', runaway), pick('B', B3)];
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('conflict');
    expect(detail.plannedPairs).toBe(0);
    expect(detail.boundsHits).toBe(1);
    expect(detail.reasons).toEqual([DELAY_REASON.outOfBounds]);
    expect(detail.bounds).toEqual(detectFieldBounds(robotsOf(picks), FIELD));
    expect(detail.bounds[0]).toMatchObject({ robotId: 'runaway', edges: ['far'] });
    // Two separate excursions → two intervals.
    const twice = route('twice', [[0, 4, 4], [2, 16.4, 4], [4, 4, 4], [6, 16.4, 4]]);
    expect(evaluateWith()([pick('A', twice)]).boundsHits).toBe(2);
    // A wall hug inside the 3 in forgiveness is not a hit.
    const hug = line('hug', [2, 4], [15.5, 4], 6);
    expect(evaluateWith().detail([pick('A', hug)])).toMatchObject({ status: 'clear', boundsHits: 0, reasons: [] });
  });

  it('uses the construction variant for obstacle hulls (2025 coral station: welded hits, AndyMark does not)', () => {
    const field = fieldById('reefscape-2025');
    // Stationary at (1.201, 1.08), facing +y, 0.9 m box: SAT depth into
    // coral-station-blue-low is 0.0817 m on the welded hull (≥ 0.0762) and
    // 0.0704 m on the AndyMark hull (< 0.0762). In bounds either way.
    const parked = route('parked', [[0, 1.201, 1.08, Math.PI / 2], [3, 1.201, 1.08, Math.PI / 2]]);
    const picks = [pick('A', parked)];
    const welded = createCandidateEvaluator(context({ field, fieldVariant: 'welded' })).detail(picks);
    const andymark = createCandidateEvaluator(context({ field, fieldVariant: 'andymark' })).detail(picks);
    expect(welded).toMatchObject({ status: 'conflict', obstacleHits: 1, boundsHits: 0, reasons: [DELAY_REASON.obstacleCollision] });
    expect(welded.obstacleIntervals[0]!.obstacleId).toBe('coral-station-blue-low');
    expect(welded.conditions.obstacleCount).toBe(11);
    expect(andymark).toMatchObject({ status: 'clear', obstacleHits: 0, boundsHits: 0, reasons: [] });
    // Identical to what App.tsx computes for each variant.
    for (const [variant, detail] of [['welded', welded], ['andymark', andymark]] as const) {
      expect(detail.obstacleIntervals).toEqual(detectObstacleCollisions(robotsOf(picks), obstaclesForField(field, variant)));
    }
  });

  it('a season without an AndyMark set falls back to the welded hulls, exactly as the app does', () => {
    const field = fieldById('rebuilt-2026');
    const hull = obstaclesForField(field, 'welded')[0]!;
    const cx = hull.hull.reduce((sum, point) => sum + point.x, 0) / hull.hull.length;
    const cy = hull.hull.reduce((sum, point) => sum + point.y, 0) / hull.hull.length;
    const through = line('through', [cx - 2, cy], [cx + 2, cy], 2);
    const picks = [pick('A', through)];
    const welded = createCandidateEvaluator(context({ field, fieldVariant: 'welded' })).detail(picks);
    const andymark = createCandidateEvaluator(context({ field, fieldVariant: 'andymark' })).detail(picks);
    expect(welded.obstacleHits).toBeGreaterThan(0);
    // Everything but the recorded variant is identical between the two runs.
    expect({ ...andymark, conditions: welded.conditions }).toEqual(welded);
    expect(andymark.conditions.fieldVariant).toBe('andymark');
  });
});

/* ------------------------------------------------------------------ */
/* Never dropping a car silently                                       */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: nothing is dropped silently', () => {
  const disjoint = [pick('A', A2), pick('B', B3)];

  it('an expected slot that is absent makes the status unknown', () => {
    const detail = evaluateWith({ expectedSlotIds: ['A', 'B', 'C'] }).detail(disjoint);
    expect(detail.status).toBe('unknown');
    expect(detail.reasons).toEqual([`${DELAY_REASON.missingSlot}:C`]);
    expect(detail).toMatchObject({ plannedPairs: 0, finishS: 6 });
    expect(evaluateWith({ expectedSlotIds: ['A', 'B'] })(disjoint).status).toBe('clear');
  });

  it('names a hidden slot, an empty arrangement, an unresolvable segment and a logged reference', () => {
    const hidden = evaluateWith().detail([...disjoint, pick('C', C1, 0, { visible: false })]);
    expect(hidden.status).toBe('unknown');
    expect(hidden.reasons).toEqual([`${DELAY_REASON.invisibleSlot}:C`]);
    expect(hidden.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(hidden.slots[2]!.state).toBe('invisible');

    const empty = robot(C1, 0, { sequence: { segments: [] } });
    const emptyDetail = evaluateWith().detail([...disjoint, { slotId: 'C', routeId: 'none', robot: empty }]);
    expect(emptyDetail.status).toBe('unknown');
    expect(emptyDetail.reasons).toEqual([`${DELAY_REASON.emptyArrangement}:C`]);

    const leg = line('leg', [1, 7], [5, 7], 4);
    const unresolved = robot(leg, 1, {
      routeOptions: [{ id: 'leg', relPath: 'leg.traj', trajectory: leg }],
      sequence: { segments: [{ id: 's1', routeId: 'leg', waitBeforeS: 1 }, { id: 's2', routeId: 'gone', waitBeforeS: 0 }] },
    });
    const unresolvedDetail = evaluateWith().detail([...disjoint, { slotId: 'C', routeId: 'legs', robot: unresolved }]);
    expect(unresolvedDetail.status).toBe('unknown');
    expect(unresolvedDetail.reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(unresolvedDetail.evaluatedSlotIds).toEqual(['A', 'B']);

    for (const logged of [
      { ...C1, source: 'wpilog' as const, timingSource: 'logged' as const },
      { ...C1, timingSource: 'logged' as const },
    ]) {
      const detail = evaluateWith().detail([...disjoint, pick('C', logged)]);
      expect(detail.status).toBe('unknown');
      expect(detail.reasons).toEqual([`${DELAY_REASON.loggedReference}:C`]);
    }
  });

  it('refuses data it cannot evaluate, and says what is wrong', () => {
    const cases: Array<[Partial<Trajectory>, string]> = [
      [{ samples: [] }, DELAY_REASON.noSamples],
      // Each case breaks exactly one thing; durationS stays consistent
      // with the last sample unless the case is about durationS.
      [{ samples: C1.samples.map((sample) => ({ ...sample, x: Number.NaN })) }, DELAY_REASON.nonFiniteSample],
      [{ samples: C1.samples.map((sample) => ({ ...sample, omega: Number.POSITIVE_INFINITY })) }, DELAY_REASON.nonFiniteSample],
      [{ samples: [{ ...C1.samples[0]!, t: 2 }, { ...C1.samples[1]!, t: 4 }, { ...C1.samples[0]!, t: 1 }, { ...C1.samples[1]!, t: 4 }] }, DELAY_REASON.nonMonotonicTime],
      [{ durationS: 5 }, DELAY_REASON.badDuration],
      [{ durationS: Number.NaN }, DELAY_REASON.badDuration],
      [{ geometry: { ...GEOMETRY, widthM: 0 } }, DELAY_REASON.badGeometry],
      [{ geometry: { ...GEOMETRY, offsetX: Number.NaN } }, DELAY_REASON.badGeometry],
    ];
    for (const [patch, code] of cases) {
      const detail = evaluateWith().detail([...disjoint, pick('C', { ...C1, ...patch })]);
      expect(detail.status, code).toBe('invalid');
      expect(detail.reasons, code).toEqual([`${code}:C`]);
      expect(detail.evaluatedSlotIds, code).toEqual(['A', 'B']);
    }
    const badDelay = evaluateWith().detail([...disjoint, pick('C', C1, Number.NaN)]);
    expect(badDelay.status).toBe('invalid');
    expect(badDelay.reasons).toEqual([`${DELAY_REASON.badDelay}:C`]);
  });

  it('does not evaluate the trajectory core silently falls back to', () => {
    // The segment's routeId matches a library entry that carries no
    // trajectory; resolveSequence would play the slot's current trajectory
    // instead. That is an unresolvable segment, not a plan.
    const leg = line('leg', [1, 7], [5, 7], 4);
    const brokenLibrary = robot(leg, 0, {
      routeOptions: [{ id: 'leg', relPath: 'leg.traj', trajectory: undefined as unknown as Trajectory }],
      sequence: { segments: [{ id: 's1', routeId: 'leg', waitBeforeS: 0 }] },
    });
    const broken = evaluateWith().detail([pick('A', A2), { slotId: 'C', routeId: 'legs', robot: brokenLibrary }]);
    expect(broken.status).toBe('unknown');
    expect(broken.reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(broken.evaluatedSlotIds).toEqual(['A']);
    // A library entry that is not even an object is the same verdict.
    const junk = robot(leg, 0, {
      routeOptions: [null as unknown as SessionRouteOption],
      sequence: { segments: [{ id: 's1', routeId: 'leg', waitBeforeS: 0 }] },
    });
    expect(evaluateWith()([{ slotId: 'C', routeId: 'legs', robot: junk }]).status).toBe('unknown');
  });

  it('reports a known conflict even when another slot cannot be evaluated', () => {
    const detail = evaluateWith().detail([pick('A', A1), pick('B', B1), pick('C', C1, 0, { visible: false })]);
    expect(detail.status).toBe('conflict');
    expect(detail.plannedPairs).toBe(1);
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision, `${DELAY_REASON.invisibleSlot}:C`]);
    const withBadData = evaluateWith().detail([pick('A', A1), pick('B', B1), pick('C', { ...C1, durationS: 9 })]);
    expect(withBadData.status).toBe('conflict');
    expect(withBadData.reasons).toEqual([DELAY_REASON.plannedCollision, `${DELAY_REASON.badDuration}:C`]);
  });

  it('refuses malformed pick lists', () => {
    const evaluate = evaluateWith();
    expect(evaluate([] as DelayPickedRoute[]).reasons).toEqual([DELAY_REASON.invalidPicks]);
    expect(evaluate(undefined as unknown as DelayPickedRoute[]).status).toBe('invalid');
    expect(evaluate([{} as DelayPickedRoute, { slotId: 'B', routeId: 'B1' } as DelayPickedRoute]).reasons).toEqual([
      `${DELAY_REASON.invalidPicks}:#0`,
      `${DELAY_REASON.invalidPicks}:B`,
    ]);
    expect(evaluate([pick('A', A2), pick('A', B3)]).reasons).toEqual([`${DELAY_REASON.invalidPicks}:A`]);
    expect(evaluate([{ slotId: '', routeId: 'x', robot: robot(A2) }]).reasons).toEqual([`${DELAY_REASON.invalidPicks}:#0`]);
  });
});

/* ------------------------------------------------------------------ */
/* Deadline, timing basis, alliances                                   */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: deadline and caveats', () => {
  it('a finish exactly at the deadline is fine; past it is a conflict, by 1e-6', () => {
    const picks = [pick('A', A1)];
    expect(evaluateWith({ deadlineS: 6 })(picks)).toMatchObject({ status: 'clear', finishS: 6, reasons: [] });
    expect(evaluateWith({ deadlineS: 6 + 5e-7 })(picks).status).toBe('clear');
    const late = evaluateWith({ deadlineS: 5.999 }).detail(picks);
    expect(late.status).toBe('conflict');
    expect(late.reasons).toEqual([`${DELAY_REASON.finishOverDeadline}:A`]);
    expect(late.slots[0]!.finishOverDeadline).toBe(true);
  });

  it('reports the deadline margin as a caveat without changing the status', () => {
    const picks = [pick('A', A1), pick('B', B3)];
    const tight = evaluateWith({ deadlineS: 7, deadlineMarginS: 1 }).detail(picks);
    expect(tight.status).toBe('clear');
    expect(tight.reasons).toEqual([DELAY_REASON.withinDeadlineMargin]);
    expect(tight.conditions.deadlineMarginS).toBe(1);
    expect(evaluateWith({ deadlineS: 7, deadlineMarginS: 0.9 })(picks).reasons).toEqual([]);
    // Both finish at 4 s, well outside the 6 s margin line.
    expect(evaluateWith({ deadlineS: 7, deadlineMarginS: 1 })([pick('A', C1), pick('B', C2)]).reasons).toEqual([]);
  });

  it('an uncertain timing basis is a caveat by default and unknown under the strict policy', () => {
    const choreo = { ...A2, timingSource: undefined };
    const picks = [pick('A', choreo), pick('B', { ...B3, timingSource: 'default-config' as const }), pick('C', C2)];
    const caveat = evaluateWith().detail(picks);
    expect(caveat.status).toBe('clear');
    expect(caveat.reasons).toEqual([`${DELAY_REASON.timingUncertain}:A`, `${DELAY_REASON.timingUncertain}:B`]);
    expect(caveat.slots.map((slot) => slot.timingBasis)).toEqual([['unknown'], ['default-config'], ['full-config']]);
    const strict = evaluateWith({ timingUncertainty: 'unknown' }).detail(picks);
    expect(strict.status).toBe('unknown');
    expect(strict.reasons).toEqual(caveat.reasons);
    // A known conflict still wins under the strict policy.
    expect(evaluateWith({ timingUncertainty: 'unknown' })([pick('A', { ...A1, timingSource: undefined }), pick('B', B1)]).status)
      .toBe('conflict');
  });

  it('flags a mixed-alliance set and keeps the opponents relation on the pair', () => {
    const picks = [pick('A', A1), pick('B', B1, 0, { teamAlliance: 'red' })];
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('conflict');
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision, DELAY_REASON.mixedAlliance]);
    expect(detail.pairs[0]!.relation).toBe('opponents');
    expect(evaluateWith()([pick('A', A2), pick('B', { ...B1, alliance: 'red' })]).reasons).toEqual([]);
  });

  it('plays a composition from its first wait and flags out-of-sync delay fields', () => {
    const legA = line('legA', [2, 5.5], [6, 5.5], 2); // 2 m/s
    const legB = line('legB', [6, 5.5], [10, 5.5], 2);
    const options = [
      { id: 'legA', relPath: 'a.traj', trajectory: legA },
      { id: 'legB', relPath: 'b.traj', trajectory: legB },
    ];
    const composed = (firstWait: number, startDelayS: number) => robot(legA, startDelayS, {
      routeOptions: options,
      sequence: { segments: [{ id: 's1', routeId: 'legA', waitBeforeS: firstWait }, { id: 's2', routeId: 'legB', waitBeforeS: 1 }] },
    });
    const inSync = evaluateWith().detail([{ slotId: 'A', routeId: 'legs', robot: composed(2, 2) }]);
    expect(inSync).toMatchObject({ status: 'clear', finishS: 7, reasons: [] }); // 2 + 2 + 1 + 2
    expect(inSync.slots[0]!.startS).toBe(2);
    const outOfSync = evaluateWith().detail([{ slotId: 'A', routeId: 'legs', robot: composed(2, 0) }]);
    expect(outOfSync.status).toBe('clear');
    expect(outOfSync.reasons).toEqual([`${DELAY_REASON.delayFieldsOutOfSync}:A`]);
    // The first wait is what plays: the composition starts at 2, not at 0.
    expect(outOfSync.slots[0]!.startS).toBe(2);
    expect(outOfSync.finishS).toBe(7);
  });
});

/* ------------------------------------------------------------------ */
/* Purity                                                              */
/* ------------------------------------------------------------------ */

describe('start-delay evaluator: purity', () => {
  it('never mutates its input and repeats identically', () => {
    const picks = [pick('A', A1), pick('B', B1, 0.5), pick('C', C1)];
    const snapshot = structuredClone(picks);
    const evaluate = evaluateWith({ toleranceS: 0.2 });
    const first = evaluate.detail(picks);
    const second = evaluate.detail(picks);
    expect(second).toEqual(first);
    expect(picks).toEqual(snapshot);
    // Structural sharing: a pick rebuilt with the same delay is a new object
    // over the same untouched samples.
    const rebuilt = withStartDelay(picks[1]!.robot, 1.75);
    expect(rebuilt).not.toBe(picks[1]!.robot);
    expect(rebuilt.startDelayS).toBe(1.75);
    expect(rebuilt.trajectory).toBe(picks[1]!.robot.trajectory);
    expect(picks[1]!.robot.startDelayS).toBe(0.5);
    expect(currentStartDelayS(rebuilt)).toBe(1.75);
  });
});
