/**
 * Raw composition segments are checked before any normalisation
 * (critical-fix batch 1 · task 21, #464).
 *
 * Core's replay layer self-heals a damaged composition on purpose:
 * `resolveSequence` turns a non-finite or negative wait into 0, plays the
 * whole route when `playS` is not a finite positive number, and falls back to
 * the slot's current trajectory when a route id does not resolve. Right for
 * playback, wrong for an assessment: a set scored on the silently repaired
 * arrangement is not the set the caller asked about. So the evaluator reads
 * every raw segment first, and the optimiser refuses such a plan on its own
 * account, whatever the evaluator says.
 *
 * The legal domain is the one every writer in the product already keeps
 * (session.ts `readSequence`, the web composer): a wait is a finite number
 * ≥ 0 on EVERY segment; `playS` is either omitted or a finite number > 0
 * (at or above the route duration the whole route plays, as before).
 *
 * Fixture: the joint sample of the other delay test files (16 m × 8 m custom
 * field, straight routes at a stated speed, 0.9 m × 0.9 m bumpers).
 */
import { describe, expect, it } from 'vitest';
import { makeCustomField, makeSession, samplePoseAt } from '../src';
import type { AutoSequenceSegment, SessionTrajectory, Trajectory, TrajectorySample } from '../src';
import { createCandidateEvaluator } from '../src/strategy/candidate-evaluator';
import type { DelayCandidateEvaluator, DelayEvaluatorContext } from '../src/strategy/candidate-evaluator';
import { optimizeStartDelays } from '../src/strategy/start-delay';
import type { OptimizeStartDelaysInput } from '../src/strategy/start-delay';
import { DELAY_REASON, hasInvalidInput, parseDelayReason, segmentIssueReason } from '../src/strategy/delay-contract';
import type { DelayAssessment, DelayEvaluate, DelayPickedRoute } from '../src/strategy/delay-contract';
import { rebuildPicksWithDelays, withStartDelay } from '../src/strategy/delay-replay';

/* ------------------------------------------------------------------ */
/* Synthetic data                                                      */
/* ------------------------------------------------------------------ */

const GEOMETRY = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 } as const;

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

function route(id: string, points: Point[]): Trajectory {
  const samples: TrajectorySample[] = points.map(([t, x, y, heading = 0], index) => {
    const before = points[index - 1] ?? [t, x, y];
    const after = points[index + 1] ?? [t, x, y];
    const dt = after[0] - before[0];
    return { t, x, y, heading, vx: dt > 0 ? (after[1] - before[1]) / dt : 0, vy: dt > 0 ? (after[2] - before[2]) / dt : 0, omega: 0 };
  });
  return {
    id, name: id, teamName: '', teamNumber: '', source: 'choreo-traj', alliance: 'blue',
    samples, durationS: samples[samples.length - 1]!.t, geometry: { ...GEOMETRY }, geometrySource: 'file',
    moduleLocations: [], events: [], warnings: [], timingSource: 'full-config',
  };
}

function line(id: string, from: [number, number], to: [number, number], durationS: number): Trajectory {
  return route(id, [[0, from[0], from[1]], [durationS, to[0], to[1]]]);
}

function robot(trajectory: Trajectory, startDelayS = 0, extra: Partial<SessionTrajectory> = {}): SessionTrajectory {
  return { ...makeSession(trajectory), startDelayS, ...extra };
}

function pick(slotId: string, trajectory: Trajectory, startDelayS = 0, extra: Partial<SessionTrajectory> = {}): DelayPickedRoute {
  return { slotId, routeId: trajectory.id, robot: robot(trajectory, startDelayS, extra) };
}

const A1 = line('A1', [2, 4], [14, 4], 6); // 2 m/s, centre at t = 3
const A2 = line('A2', [2, 5.5], [14, 5.5], 6);
const B1 = line('B1', [8, 1], [8, 7], 6); // 1 m/s, centre at t = 3 — crosses A1
const B3 = line('B3', [5, 1], [5, 7], 6);
const C1 = line('C1', [1, 7], [5, 7], 4); // top-left corner, away from everything below
const C2 = line('C2', [1, 1], [5, 1], 4); // bottom-left lane, 1 m/s
/** Slow traffic on C2's lane: at t = 2 it is at (3.25, 1), C2 at (3, 1). */
const LANE = route('lane', [[0, 3, 1], [4, 3.5, 1]]);

const context = (over: Partial<DelayEvaluatorContext> = {}): DelayEvaluatorContext => ({
  field: FIELD,
  fieldVariant: 'welded',
  toleranceS: 0,
  deadlineS: 15,
  ...over,
});

const evaluateWith = (over: Partial<DelayEvaluatorContext> = {}): DelayCandidateEvaluator => createCandidateEvaluator(context(over));

/* ------------------------------------------------------------------ */
/* Slot C as a composition over its own library route C2                */
/* ------------------------------------------------------------------ */

const C2_ENTRY = { id: 'C2', relPath: 'C2.traj', trajectory: C2 };

/**
 * Slot C playing `segments`. The first wait is mirrored into `startDelayS`,
 * as every writer in the session layer does; `extra` overrides anything else.
 */
function composed(segments: AutoSequenceSegment[], extra: Partial<SessionTrajectory> = {}): DelayPickedRoute {
  return {
    slotId: 'C',
    routeId: 'C2',
    robot: robot(C2, segments[0]!.waitBeforeS, { routeOptions: [C2_ENTRY], sequence: { segments }, ...extra }),
  };
}

/** The #464 arrangement: C2 whole, then half a second later the first 0.2 s of C2 again. */
const twoLegs = (): AutoSequenceSegment[] => [
  { id: 's1', routeId: 'C2', waitBeforeS: 0 },
  { id: 's2', routeId: 'C2', waitBeforeS: 0.5, playS: 0.2 },
];
const threeLegs = (): AutoSequenceSegment[] => [...twoLegs(), { id: 's3', routeId: 'C2', waitBeforeS: 0.25 }];

const withSegment = (segments: AutoSequenceSegment[], index: number, patch: Record<string, unknown>): AutoSequenceSegment[] =>
  segments.map((segment, i) => (i === index ? ({ ...segment, ...patch } as unknown as AutoSequenceSegment) : segment));

/** The disjoint trio A2 / B3 / C with C composed. */
const trio = (c: DelayPickedRoute): DelayPickedRoute[] => [pick('A', A2), pick('B', B3), c];
/** A1 × B1 cross the centre; C is whatever the case made of it. */
const crossing = (c: DelayPickedRoute): DelayPickedRoute[] => [pick('A', A1), pick('B', B1), c];

const ALL_LOCKED = { A: { locked: true }, B: { locked: true }, C: { locked: true } } as const;
const lockedRun = (picks: readonly DelayPickedRoute[], evaluate: DelayEvaluate = evaluateWith()) =>
  optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, slots: ALL_LOCKED } as OptimizeStartDelaysInput, evaluate);
const freeRun = (picks: readonly DelayPickedRoute[], evaluate: DelayEvaluate = evaluateWith(), over: Partial<OptimizeStartDelaysInput> = {}) =>
  optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, ...over }, evaluate);

const reasonOf = (code: string, index: number): string => `${code}:C#${index}`;

/* ------------------------------------------------------------------ */
/* The counterexamples of #464                                         */
/* ------------------------------------------------------------------ */

describe('raw composition segments: the #464 counterexamples', () => {
  it('the legal arrangement is clear, and a locked optimiser keeps it as is', () => {
    const picks = trio(composed(twoLegs()));
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6, reasons: [] });
    // 4 s of C2, half a second parked, then the first 0.2 s of C2.
    expect(detail.slots[2]).toMatchObject({ slotId: 'C', state: 'evaluated', startS: 0 });
    expect(detail.slots[2]!.endS).toBeCloseTo(4.7, 10);
    expect(detail.slots[2]).not.toHaveProperty('segmentIssues');
    const result = lockedRun(picks);
    expect(result).toMatchObject({ status: 'solved', stopReason: 'baseline-kept', exhaustive: true, issues: [] });
    expect(result.solutions).toHaveLength(1);
    expect(result.solutions[0]!.delays).toEqual({ A: 0, B: 0, C: 0 });
  });

  it.each([
    ['second wait NaN', 1, { waitBeforeS: Number.NaN }, DELAY_REASON.badSegmentWait],
    ['second wait −1', 1, { waitBeforeS: -1 }, DELAY_REASON.badSegmentWait],
    ['second playS NaN', 1, { playS: Number.NaN }, DELAY_REASON.badSegmentPlay],
  ])('%s: invalid, named by slot and segment, and no solution', (_label, index, patch, code) => {
    const picks = trio(composed(withSegment(twoLegs(), index, patch)));
    const evaluate = evaluateWith();
    const assessment = evaluate(picks);
    expect(assessment.status).toBe('invalid');
    expect(assessment.reasons).toEqual([reasonOf(code, index)]);
    // The other two cars are still evaluated and reported.
    expect(assessment).toMatchObject({ plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6 });
    const result = lockedRun(picks, evaluate);
    expect([result.status, result.solutions.length]).toEqual(['invalid-input', 0]);
    expect(result.search.evaluated).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Position                                                            */
/* ------------------------------------------------------------------ */

describe('raw composition segments: every position', () => {
  it.each([
    ['first wait', 0, { waitBeforeS: Number.NaN }, [`${DELAY_REASON.badDelay}:C`]],
    ['middle wait', 1, { waitBeforeS: Number.NaN }, [reasonOf(DELAY_REASON.badSegmentWait, 1)]],
    ['last wait', 2, { waitBeforeS: Number.NaN }, [reasonOf(DELAY_REASON.badSegmentWait, 2)]],
    ['first playS', 0, { playS: Number.NaN }, [reasonOf(DELAY_REASON.badSegmentPlay, 0)]],
    ['middle playS', 1, { playS: Number.NaN }, [reasonOf(DELAY_REASON.badSegmentPlay, 1)]],
    ['last playS', 2, { playS: Number.NaN }, [reasonOf(DELAY_REASON.badSegmentPlay, 2)]],
  ])('%s: invalid, and the reason names the segment', (_label, index, patch, reasons) => {
    const picks = trio(composed(withSegment(threeLegs(), index, patch)));
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('invalid');
    expect(detail.reasons).toEqual(reasons);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(detail.slots[2]!.state).toBe('invalid');
    expect(lockedRun(picks).solutions).toEqual([]);
  });

  it('the control with three legal legs is clear', () => {
    const detail = evaluateWith().detail(trio(composed(threeLegs())));
    expect(detail).toMatchObject({ status: 'clear', reasons: [] });
    // 4 + 0.5 + 0.2 + 0.25 + 4
    expect(detail.slots[2]!.endS).toBeCloseTo(8.95, 10);
  });

  it('lists every bad segment, in segment order, in the report', () => {
    const segments = withSegment(withSegment(threeLegs(), 1, { waitBeforeS: Number.NaN }), 2, { playS: 0 });
    const detail = evaluateWith().detail(trio(composed(segments)));
    expect(detail.status).toBe('invalid');
    expect(detail.reasons).toEqual([reasonOf(DELAY_REASON.badSegmentWait, 1), reasonOf(DELAY_REASON.badSegmentPlay, 2)]);
    expect(detail.slots[2]!.segmentIssues).toEqual([
      { index: 1, segmentId: 's2', code: DELAY_REASON.badSegmentWait },
      { index: 2, segmentId: 's3', code: DELAY_REASON.badSegmentPlay },
    ]);
    // Both values of one segment, wait before play; the first wait is the
    // slot-level bad-delay, as it always was.
    const both = withSegment(withSegment(threeLegs(), 1, { playS: -1 }), 0, { waitBeforeS: Number.NaN });
    const report = evaluateWith().detail(trio(composed(both)));
    expect(report.reasons).toEqual([`${DELAY_REASON.badDelay}:C`, reasonOf(DELAY_REASON.badSegmentPlay, 1)]);
    expect(report.slots[2]!.segmentIssues).toEqual([
      { index: 0, segmentId: 's1', code: DELAY_REASON.badDelay },
      { index: 1, segmentId: 's2', code: DELAY_REASON.badSegmentPlay },
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* The legal domain                                                    */
/* ------------------------------------------------------------------ */

describe('raw composition segments: the legal domain', () => {
  const ILLEGAL_WAITS: Array<[string, unknown]> = [
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
    ['−Infinity', Number.NEGATIVE_INFINITY],
    ['−1', -1],
    ['−1e-9', -1e-9],
    ['a string', '0.5'],
    ['null', null],
    ['undefined', undefined],
    ['false', false],
  ];
  const ILLEGAL_PLAYS: Array<[string, unknown]> = [
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
    ['−Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['−0', -0],
    ['−0.5', -0.5],
    ['a string', '0.2'],
    ['null', null],
    ['false', false],
  ];

  it.each(ILLEGAL_WAITS)('a later wait of %s is refused, not read as zero', (_label, waitBeforeS) => {
    const picks = trio(composed(withSegment(twoLegs(), 1, { waitBeforeS })));
    expect(evaluateWith()(picks)).toMatchObject({ status: 'invalid', reasons: [reasonOf(DELAY_REASON.badSegmentWait, 1)] });
    expect(lockedRun(picks).solutions).toEqual([]);
  });

  it.each(ILLEGAL_PLAYS)('a playS of %s is an illegal cut, not the whole route', (_label, playS) => {
    const picks = trio(composed(withSegment(twoLegs(), 1, { playS })));
    expect(evaluateWith()(picks)).toMatchObject({ status: 'invalid', reasons: [reasonOf(DELAY_REASON.badSegmentPlay, 1)] });
    expect(lockedRun(picks).solutions).toEqual([]);
  });

  it.each([
    ['omitted', undefined, 8.5],
    ['explicitly undefined', undefined, 8.5],
    ['0.2 s', 0.2, 4.7],
    ['exactly the route duration', 4, 8.5],
    ['longer than the route', 100, 8.5],
  ])('a playS of %s plays as the product plays it', (label, playS, endS) => {
    const second = label === 'omitted'
      ? { id: 's2', routeId: 'C2', waitBeforeS: 0.5 }
      : { id: 's2', routeId: 'C2', waitBeforeS: 0.5, playS: playS as number | undefined };
    const detail = evaluateWith().detail(trio(composed([{ id: 's1', routeId: 'C2', waitBeforeS: 0 }, second])));
    expect(detail).toMatchObject({ status: 'clear', reasons: [] });
    expect(detail.slots[2]!.endS).toBeCloseTo(endS, 10);
  });

  it('a cut really cuts: the second leg plays the first 0.2 s of C2 and parks there', () => {
    const c = composed(twoLegs()).robot;
    // During the wait: parked where the first leg ended.
    expect(samplePoseAt(c, 4.25)).toMatchObject({ x: 5, y: 1 });
    // Inside the cut: back at C2's start and moving (the join is
    // discontinuous; nothing is interpolated across it).
    expect(samplePoseAt(c, 4.6).x).toBeCloseTo(1.1, 9);
    // After the cut: parked at the cut pose — never at C2's end.
    expect(samplePoseAt(c, 6).x).toBeCloseTo(1.2, 9);
    const detail = evaluateWith().detail(trio(composed(twoLegs())));
    expect(detail.slots[2]!.endS).toBeCloseTo(4.7, 10);
    expect(detail.slots[2]!.timingBasis).toEqual(['full-config']);
  });
});

/* ------------------------------------------------------------------ */
/* References                                                          */
/* ------------------------------------------------------------------ */

describe('raw composition segments: references', () => {
  it.each([0, 1, 2])('a route id that resolves nowhere, at segment %i, is unknown and yields nothing', (index) => {
    const picks = trio(composed(withSegment(threeLegs(), index, { routeId: 'gone' })));
    const evaluate = evaluateWith();
    expect(evaluate(picks).status).toBe('unknown');
    expect(evaluate(picks).reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(evaluate.detail(picks).slots[2]!.segmentIssues).toEqual([
      { index: index, segmentId: `s${index + 1}`, code: DELAY_REASON.unresolvedSegment },
    ]);
    const result = lockedRun(picks, evaluate);
    expect([result.status, result.solutions.length]).toEqual(['invalid-input', 0]);
    // Refused on the optimiser's own account since #470 (task 28): the span
    // of an unresolvable segment would come from the trajectory core falls
    // back to, so no lattice bound — a deadline claim especially — is derived
    // from it. The evaluator's own verdict stays in the baseline.
    expect(result.issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(result.baseline.assessment).toEqual(evaluate(picks));
  });

  it('is not played on the slot’s current trajectory when the first library entry with that id is broken', () => {
    // The library lists C2 twice: first without a trajectory, then intact.
    // resolveSequence takes the FIRST match, finds no trajectory there and
    // plays the slot's current trajectory (C1, harmless) — while the plan
    // claims C2, which does meet B on the lane.
    const picks = [
      pick('A', A2),
      pick('B', LANE),
      composed(threeLegs(), {
        trajectory: C1,
        routeOptions: [{ id: 'C2', relPath: 'broken.traj', trajectory: undefined as unknown as Trajectory }, C2_ENTRY],
      }),
    ];
    const detail = evaluateWith().detail(picks);
    expect(detail.status).toBe('unknown');
    expect(detail.reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(detail.slots[2]!.state).toBe('unresolved');
    // What the plan claims really does collide.
    expect(evaluateWith()([pick('A', A2), pick('B', LANE), pick('C', C2)])).toMatchObject({ status: 'conflict', plannedPairs: 1 });
  });

  it('an illegal value and a dangling reference on one slot are both reported, invalid first', () => {
    const segments = withSegment(withSegment(threeLegs(), 1, { routeId: 'gone' }), 2, { waitBeforeS: Number.NaN });
    const detail = evaluateWith().detail(trio(composed(segments)));
    expect(detail.status).toBe('invalid');
    expect(detail.reasons).toEqual([reasonOf(DELAY_REASON.badSegmentWait, 2), `${DELAY_REASON.unresolvedSegment}:C`]);
    expect(detail.slots[2]!.state).toBe('invalid');
    expect(detail.slots[2]!.segmentIssues).toEqual([
      { index: 1, segmentId: 's2', code: DELAY_REASON.unresolvedSegment },
      { index: 2, segmentId: 's3', code: DELAY_REASON.badSegmentWait },
    ]);
    expect(lockedRun(trio(composed(segments))).solutions).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* A known collision is never swallowed                                */
/* ------------------------------------------------------------------ */

describe('raw composition segments: a known collision is never swallowed', () => {
  it('keeps the conflict and lists the illegal segment beside it', () => {
    const picks = crossing(composed(withSegment(twoLegs(), 1, { waitBeforeS: Number.NaN })));
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0 });
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision, reasonOf(DELAY_REASON.badSegmentWait, 1)]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
  });

  it.each([
    ['a NaN later wait', (segments: AutoSequenceSegment[]) => withSegment(segments, 1, { waitBeforeS: Number.NaN }), {}, reasonOf(DELAY_REASON.badSegmentWait, 1)],
    ['a NaN first wait', (segments: AutoSequenceSegment[]) => withSegment(segments, 0, { waitBeforeS: Number.NaN }), {}, `${DELAY_REASON.badDelay}:C`],
    ['a NaN playS', (segments: AutoSequenceSegment[]) => withSegment(segments, 1, { playS: Number.NaN }), {}, reasonOf(DELAY_REASON.badSegmentPlay, 1)],
    ['a NaN startDelayS beside a legal first wait', (segments: AutoSequenceSegment[]) => segments, { startDelayS: Number.NaN }, `${DELAY_REASON.badDelay}:C`],
  ])('%s plus a crossing elsewhere: refused, no solution, the crossing still reported', (_label, build, extra, reason) => {
    const picks = crossing(composed(build(twoLegs()), extra));
    const evaluate = evaluateWith();
    expect(evaluate(picks)).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(evaluate(picks).reasons).toEqual([DELAY_REASON.plannedCollision, reason]);
    const result = freeRun(picks, evaluate);
    expect(result).toMatchObject({ status: 'invalid-input', stopReason: 'invalid-input', exhaustive: false });
    expect(result.solutions).toEqual([]);
    // The baseline only: no lattice point was ever built from the repaired arrangement.
    expect(result.search.evaluated).toBe(1);
    expect(result.search.visited).toBe(1);
    expect(result.baseline.feasible).toBe(false);
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    // The same plan without the damage is searched and solved as before.
    const sound = freeRun(crossing(composed(twoLegs())), evaluate);
    expect(sound.status).toBe('solved');
    expect(sound.solutions[0]!.delays).toEqual({ A: 0, B: 1.5, C: 0 });
  });
});

/* ------------------------------------------------------------------ */
/* The optimiser on its own account                                    */
/* ------------------------------------------------------------------ */

describe('raw composition segments: the optimiser on its own account', () => {
  const CLEAR: DelayAssessment = { status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: null, minCenterDistanceM: null, reasons: [] };
  const lenient: DelayEvaluate = () => CLEAR;

  it.each([
    ['later wait NaN', 1, { waitBeforeS: Number.NaN }, reasonOf(DELAY_REASON.badSegmentWait, 1)],
    ['later wait −1', 1, { waitBeforeS: -1 }, reasonOf(DELAY_REASON.badSegmentWait, 1)],
    ['later playS NaN', 1, { playS: Number.NaN }, reasonOf(DELAY_REASON.badSegmentPlay, 1)],
    ['later playS 0', 1, { playS: 0 }, reasonOf(DELAY_REASON.badSegmentPlay, 1)],
    ['first wait NaN', 0, { waitBeforeS: Number.NaN }, `${DELAY_REASON.badDelay}:C`],
    ['first playS −Infinity', 0, { playS: Number.NEGATIVE_INFINITY }, reasonOf(DELAY_REASON.badSegmentPlay, 0)],
  ])('refuses %s before building a lattice, even when the evaluator says clear', (_label, index, patch, reason) => {
    const picks = trio(composed(withSegment(twoLegs(), index, patch)));
    const calls: Array<readonly DelayPickedRoute[]> = [];
    const spy: DelayEvaluate = (candidates) => { calls.push(candidates); return lenient(candidates); };
    const result = freeRun(picks, spy);
    expect(result).toMatchObject({ status: 'invalid-input', stopReason: 'invalid-input', exhaustive: false });
    expect(result.solutions).toEqual([]);
    expect(result.issues).toEqual([reason]);
    // Only the baseline reached the evaluator — the raw picks, not a repaired copy.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(picks);
  });

  it('refuses a baseline the evaluator calls invalid even when it also reports a conflict', () => {
    const picks = crossing(composed(twoLegs()));
    const conflicting: DelayEvaluate = () => ({ ...CLEAR, status: 'conflict', plannedPairs: 1, reasons: ['planned-collision', 'bad-duration:B'] });
    const result = freeRun(picks, conflicting);
    expect(result).toMatchObject({ status: 'invalid-input', stopReason: 'invalid-input' });
    expect(result.solutions).toEqual([]);
    expect(result.issues).toEqual(['baseline-invalid', 'planned-collision', 'bad-duration:B']);
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(result.search.evaluated).toBe(1);
    // The old exit still holds on its own: a conflict without invalid data is
    // searched to the end of its lattice.
    const bounded = { A: { maxAddedWaitS: 0.5 }, B: { maxAddedWaitS: 0.5 }, C: { maxAddedWaitS: 0.5 } };
    const searched = freeRun(picks, () => ({ ...CLEAR, status: 'conflict', plannedPairs: 1, reasons: ['planned-collision'] }), { slots: bounded });
    expect(searched).toMatchObject({ status: 'no-solution', exhaustive: true });
    expect(searched.search.evaluated).toBe(27);
  });
});

/* ------------------------------------------------------------------ */
/* Legal compositions still play and replay                            */
/* ------------------------------------------------------------------ */

describe('raw composition segments: legal compositions still play and replay', () => {
  it('a parked composition with a later wait and a cut is searched, and its later segments ride along untouched', () => {
    // P drives (2,4)→(6,4) in 2 s, waits 3 s parked at (6,4), then drives on
    // for 1.5 s. Q crosses x = 6 at (6,4) at t = 1.5 s and meets P arriving.
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const later: AutoSequenceSegment = { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 };
    const parked = robot(leg1, 0, {
      routeOptions: [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }, { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 }],
      sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 0 }, later] },
    });
    const picks = [{ slotId: 'P', routeId: 'legs', robot: parked }, pick('Q', line('Q', [6, 1], [6, 7], 3))];
    const production = evaluateWith();
    const seen: Array<readonly DelayPickedRoute[]> = [];
    const spy: DelayEvaluate = (candidates) => { seen.push(candidates); return production(candidates); };
    const result = freeRun(picks, spy);
    expect(result.baseline.assessment.status).toBe('conflict');
    expect(result.status).toBe('solved');
    expect(result.solutions[0]!.delays).toEqual({ P: 0.5, Q: 0 });
    expect(result.search.evaluated).toBe(6);
    // Every lattice evaluation saw the raw later segment — the very same object —
    // and a first wait taken from the lattice. P is the first pick.
    expect(seen).toHaveLength(6);
    expect(seen[0]).toBe(picks);
    for (const candidates of seen.slice(1)) {
      expect(candidates[0]!.robot.sequence!.segments[1]).toBe(later);
    }
    // Levels deepen by total wait and the first slot varies slowest, as the
    // optimiser's own order has it: (0,¼) (¼,0) (0,½) (¼,¼) (½,0) for P, Q.
    expect(seen.slice(1).map((candidates) => candidates[0]!.robot.sequence!.segments[0]!.waitBeforeS)).toEqual([0, 0.25, 0, 0.25, 0.5]);
    // The recommendation replays to the assessment it was found with.
    const best = result.solutions[0]!;
    expect(best.assessment).toMatchObject({ status: 'clear', plannedPairs: 0, reasons: [] });
    expect(production(rebuildPicksWithDelays(picks, new Map(Object.entries(best.delays))))).toEqual(best.assessment);
    expect(withStartDelay(parked, 0.5).sequence!.segments[1]).toEqual(later);
    expect(parked.sequence!.segments[0]!.waitBeforeS).toBe(0);
  });

  it('a composition with no cut at all evaluates exactly like its resolved timeline', () => {
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const picks = [composed([
      { id: 'a', routeId: 'leg1', waitBeforeS: 1.25 },
      { id: 'b', routeId: 'leg2', waitBeforeS: 0.75 },
    ], { routeOptions: [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }, { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 }] })];
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'clear', reasons: [], finishS: 6 }); // 1.25 + 2 + 0.75 + 2
    expect(detail.slots[0]!.startS).toBe(1.25);
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, slots: { C: { locked: true } } }, evaluateWith());
    expect(result).toMatchObject({ status: 'solved', stopReason: 'baseline-kept' });
    expect(result.solutions[0]!.delays).toEqual({ C: 1.25 });
  });
});

/* ------------------------------------------------------------------ */
/* Purity, budget, determinism                                         */
/* ------------------------------------------------------------------ */

describe('raw composition segments: purity, budget, determinism', () => {
  const damaged = (): DelayPickedRoute[] => {
    const picks = trio(composed(withSegment(withSegment(threeLegs(), 1, { waitBeforeS: Number.NaN }), 2, { playS: Number.NaN })));
    return picks;
  };

  it('never mutates the input, NaN included, and repeats identically', () => {
    const picks = damaged();
    const snapshot = structuredClone(picks);
    const evaluate = evaluateWith();
    const first = evaluate.detail(picks);
    const run = (): ReturnType<typeof freeRun> => freeRun(picks, evaluate);
    const second = run();
    expect(run()).toEqual(second);
    expect(evaluate.detail(picks)).toEqual(first);
    expect(picks).toEqual(snapshot);
    expect(Number.isNaN(picks[2]!.robot.sequence!.segments[1]!.waitBeforeS)).toBe(true);
    expect(Number.isNaN(picks[2]!.robot.sequence!.segments[2]!.playS)).toBe(true);
  });

  it('costs exactly one evaluation whatever the budget or the lattice', () => {
    const picks = damaged();
    for (const over of [{ budget: { maxEvaluations: 1 } }, { budget: { maxEvaluations: 100_000, maxVisited: 1 } }, { stepS: 0.001, maxCount: 5 }]) {
      const result = freeRun(picks, evaluateWith(), over);
      expect(result).toMatchObject({ status: 'invalid-input', stopReason: 'invalid-input', exhaustive: false });
      expect(result.solutions).toEqual([]);
      expect(result.search.evaluated).toBe(1);
      expect(result.search.visited).toBe(1);
      expect(result.baseline.feasible).toBe(false);
    }
    // Reversed pick order: the same verdicts, the same segment named.
    const reversed = freeRun([...picks].reverse(), evaluateWith());
    expect(reversed.status).toBe('invalid-input');
    expect(reversed.baseline.assessment.reasons).toEqual([reasonOf(DELAY_REASON.badSegmentWait, 1), reasonOf(DELAY_REASON.badSegmentPlay, 2)]);
  });
});

/* ------------------------------------------------------------------ */
/* The reason grammar                                                  */
/* ------------------------------------------------------------------ */

describe('raw composition segments: the reason grammar', () => {
  it('names the segment after the slot and parses back', () => {
    expect(segmentIssueReason('C', { index: 1, segmentId: 's2', code: DELAY_REASON.badSegmentWait })).toBe('bad-segment-wait:C#1');
    expect(parseDelayReason('bad-segment-wait:C#1')).toEqual({ code: 'bad-segment-wait', slotId: 'C', segmentIndex: 1 });
    expect(parseDelayReason('bad-delay:C')).toEqual({ code: 'bad-delay', slotId: 'C' });
    expect(parseDelayReason('unresolved-segment:C#1')).toEqual({ code: 'unresolved-segment', slotId: 'C#1' });
    // A slot id that itself contains '#' or ':' stays intact.
    expect(parseDelayReason('bad-segment-play:a#b:c#12')).toEqual({ code: 'bad-segment-play', slotId: 'a#b:c', segmentIndex: 12 });
    expect(parseDelayReason(DELAY_REASON.plannedCollision)).toEqual({ code: 'planned-collision' });
    // Slot-level codes never carry an index.
    expect(segmentIssueReason('C', { index: 0, segmentId: 's1', code: DELAY_REASON.badDelay })).toBe('bad-delay:C');
  });

  it('classifies the invalid family', () => {
    expect(hasInvalidInput(['planned-collision', 'bad-segment-wait:C#1'])).toBe(true);
    expect(hasInvalidInput(['planned-collision', 'bad-segment-play:C#0'])).toBe(true);
    expect(hasInvalidInput(['bad-delay:C'])).toBe(true);
    expect(hasInvalidInput(['planned-collision', 'unresolved-segment:C'])).toBe(false);
    expect(hasInvalidInput(['invisible-slot:C', 'timing-uncertain:A'])).toBe(false);
    expect(hasInvalidInput([])).toBe(false);
  });
});
