/**
 * A bad start delay and a damaged composition object are refused with a
 * verdict, never with an exception (critical-fix batch 2 · task 28, #469 and
 * #470; batch 4 · task 41, #481 and #482).
 *
 * The two judge entries — `createCandidateEvaluator` and
 * `optimizeStartDelays` — read every robot's structure and raw values BEFORE
 * anything of core's replay layer touches it. `resolveSequence` repairs a
 * composition on purpose (a non-finite or negative wait becomes 0, an
 * unresolvable route id falls back to the slot's current trajectory) and
 * throws on a `sequence` that is not an object of segments; `withStartDelay`
 * throws on a non-finite start delay. Neither may reach a judge entry: the
 * evaluator names the slot (`invalid` / `unknown`), the optimiser returns
 * `invalid-input` with no solution and the baseline it could still obtain.
 *
 * In-memory damage is told apart from what a session file can carry (the
 * last describe): the loader heals or rejects most of these shapes, so a
 * hole, a null `sequence` or a non-array `segments` in memory is a damaged
 * object — `invalid`. A legacy `startDelayS` that is negative, a string or
 * null is refused by the load boundary since #476 (#482), so in memory it is
 * a mutated or hand-built robot; only a dangling route id still comes out of
 * a file. Each is reported for what it is.
 *
 * Fixture: the joint sample of the other delay test files (16 m × 8 m custom
 * field, straight routes at a stated speed, 0.9 m × 0.9 m bumpers).
 */
import { describe, expect, it } from 'vitest';
import { activeEndT, activeStartT, deserializeSession, makeCustomField, makeSession, serializeSession } from '../src';
import type { AutoSequence, AutoSequenceSegment, SessionTrajectory, Trajectory, TrajectorySample } from '../src';
import { createCandidateEvaluator } from '../src/strategy/candidate-evaluator';
import type { DelayCandidateEvaluator, DelayEvaluatorContext } from '../src/strategy/candidate-evaluator';
import { optimizeStartDelays } from '../src/strategy/start-delay';
import type { OptimizeStartDelaysInput, OptimizeStartDelaysResult } from '../src/strategy/start-delay';
import { DELAY_REASON, describeSequenceDamage, rawSegmentIssues, sequenceStructureIssue, unresolvedSegments } from '../src/strategy/delay-contract';
import type { DelayAssessment, DelayEvaluate, DelayPickedRoute, DelaySequenceStructureIssue } from '../src/strategy/delay-contract';
import { activeSpanS, currentStartDelayS, rebuildPicksWithDelays, rebuildSessionRobots, withStartDelay } from '../src/strategy/delay-replay';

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
/** Twenty seconds of driving: past any 15 s deadline, however late it starts. */
const LONG = line('long', [10, 7], [12, 7], 20);

const context = (over: Partial<DelayEvaluatorContext> = {}): DelayEvaluatorContext => ({
  field: FIELD,
  fieldVariant: 'welded',
  toleranceS: 0,
  deadlineS: 15,
  ...over,
});

const evaluateWith = (over: Partial<DelayEvaluatorContext> = {}): DelayCandidateEvaluator => createCandidateEvaluator(context(over));

const freeRun = (picks: readonly DelayPickedRoute[], evaluate: DelayEvaluate = evaluateWith(), over: Partial<OptimizeStartDelaysInput> = {}): OptimizeStartDelaysResult =>
  optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, ...over }, evaluate);

const CLEAR: DelayAssessment = { status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: null, minCenterDistanceM: null, reasons: [] };
/** An evaluator that never objects: whatever the optimiser still refuses, it refuses on its own account. */
const lenient: DelayEvaluate = () => CLEAR;
const ALL_LOCKED = { A: { locked: true }, B: { locked: true }, C: { locked: true } } as const;

/** A1 × B1 cross the centre; C is whatever the case made of it. */
const crossing = (c: DelayPickedRoute): DelayPickedRoute[] => [pick('A', A1), pick('B', B1), c];
/** The disjoint trio A2 / B3 / C. */
const disjoint = (c: DelayPickedRoute): DelayPickedRoute[] => [pick('A', A2), pick('B', B3), c];

const C2_ENTRY = { id: 'C2', relPath: 'C2.traj', trajectory: C2 };

/** Slot C carrying `sequence` as written; `extra` overrides anything else on the robot. */
const carries = (sequence: unknown, extra: Partial<SessionTrajectory> = {}): DelayPickedRoute =>
  ({ slotId: 'C', routeId: 'C2', robot: robot(C1, 0, { routeOptions: [C2_ENTRY], sequence: sequence as AutoSequence | undefined, ...extra }) });

/** Slot C playing `segments` as a sound composition; `extra` overrides anything else on the robot. */
const composed = (segments: readonly unknown[], extra: Partial<SessionTrajectory> = {}): DelayPickedRoute => carries({ segments }, extra);

const firstLeg = (patch: Record<string, unknown> = {}): AutoSequenceSegment => ({ id: 's1', routeId: 'C2', waitBeforeS: 0, ...patch }) as AutoSequenceSegment;
/** Two legal legs over C2: the whole route, half a second later the whole route again. */
const LEGS: readonly AutoSequenceSegment[] = [firstLeg(), firstLeg({ id: 's2', waitBeforeS: 0.5 })];

/** What a refused run must look like on the optimiser, whatever refused it. */
const refusedRun = (picks: readonly DelayPickedRoute[], evaluate: DelayEvaluate, over: Partial<OptimizeStartDelaysInput> = {}): OptimizeStartDelaysResult => {
  const result = freeRun(picks, evaluate, over);
  expect(result).toMatchObject({ status: 'invalid-input', stopReason: 'invalid-input', exhaustive: false });
  expect(result.solutions).toEqual([]);
  // The baseline only, and it was the raw picks the evaluator saw.
  expect(result.search.evaluated).toBe(1);
  expect(result.search.visited).toBe(1);
  expect(result.baseline.feasible).toBe(false);
  return result;
};

const startOf = (result: OptimizeStartDelaysResult, slotId: string) =>
  result.baseline.starts.find((start) => start.slotId === slotId)!;
const stepsOf = (result: OptimizeStartDelaysResult, slotId: string) =>
  result.search.stepsPerSlot.find((entry) => entry.slotId === slotId)!.maxSteps;

/* ------------------------------------------------------------------ */
/* #469 — a legacy car with a bad startDelayS                          */
/* ------------------------------------------------------------------ */

/**
 * A legacy `startDelayS` no session file can carry (JSON has no NaN or
 * Infinity), with the finish its start line reports for C1 (4 s): the start
 * plus the span while both are finite, withheld (NaN) otherwise.
 */
const BAD_DELAYS: Array<[label: string, startDelayS: number, finishS: number]> = [
  ['−1', -1, 3],
  ['NaN', Number.NaN, Number.NaN],
  ['+Infinity', Number.POSITIVE_INFINITY, Number.NaN],
  ['−Infinity', Number.NEGATIVE_INFINITY, Number.NaN],
];

describe('#469: a legacy car whose startDelayS is not a finite non-negative number', () => {
  it.each(BAD_DELAYS)('startDelayS %s: the evaluator says invalid and keeps the crossing of the other two', (_label, startDelayS) => {
    const detail = evaluateWith().detail(crossing(pick('C', C1, startDelayS)));
    expect(detail).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0 });
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision, `${DELAY_REASON.badDelay}:C`]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(detail.slots[2]!.state).toBe('invalid');
  });

  it.each(BAD_DELAYS)('startDelayS %s: the optimiser returns invalid-input instead of throwing', (_label, startDelayS, finishS) => {
    const picks = crossing(pick('C', C1, startDelayS));
    const evaluate = evaluateWith();
    const result = refusedRun(picks, evaluate);
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    // The obtainable baseline: the assessment in full, the crossing included,
    // and a start line per slot — C with the value it really carries.
    expect(result.baseline.assessment).toEqual(evaluate(picks));
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(result.baseline.starts.map((start) => start.slotId)).toEqual(['A', 'B', 'C']);
    // The start line keeps the raw numbers for the diagnosis. They are read
    // off the object in memory: JSON would turn NaN and ±Infinity into null
    // alike, so a serialized copy cannot tell a withheld finish from an
    // infinite one (#481).
    const line = startOf(result, 'C')!;
    expect(line).toMatchObject({ slotId: 'C', routeId: 'C1', addedWaitS: 0 });
    if (Number.isNaN(startDelayS)) {
      expect(Number.isNaN(line.previousDelayS)).toBe(true);
      expect(Number.isNaN(line.delayS)).toBe(true);
    } else {
      expect(line.previousDelayS).toBe(startDelayS);
      expect(line.delayS).toBe(startDelayS);
    }
    // The finish: start + span while both are finite (the −1 s car finishes
    // its 4 s route at 3 s, as before); withheld outright otherwise.
    if (Number.isNaN(finishS)) expect(Number.isNaN(line.finishS)).toBe(true);
    else expect(line.finishS).toBe(finishS);
    for (const slotId of ['A', 'B']) {
      expect(startOf(result, slotId)!.addedWaitS).toBe(0);
      expect(Number.isFinite(startOf(result, slotId)!.finishS)).toBe(true);
    }
    // A refused slot has no lattice; A and B keep theirs (36 steps each up to
    // the 15 s deadline), so the statistics stay finite.
    expect(stepsOf(result, 'C')).toBe(0);
    expect(result.search.stepsPerSlot).toEqual([{ slotId: 'A', maxSteps: 36 }, { slotId: 'B', maxSteps: 36 }, { slotId: 'C', maxSteps: 0 }]);
    expect(result.search.latticeSteps).toBe(72);
    // The same plan with a legal delay is searched and solved as before.
    expect(freeRun(crossing(pick('C', C1)), evaluate).solutions[0]!.delays).toEqual({ A: 0, B: 1.5, C: 0 });
  });

  it('is refused on its own account: a lenient evaluator changes nothing', () => {
    const picks = crossing(pick('C', C1, Number.NaN));
    const calls: Array<readonly DelayPickedRoute[]> = [];
    const spy: DelayEvaluate = (candidates) => { calls.push(candidates); return lenient(candidates); };
    expect(refusedRun(picks, spy).issues).toEqual(['bad-robot-timing:C']);
    // Only the baseline reached the evaluator — the raw picks, not a repaired copy.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(picks);
  });

  it('adds no bound, range or deadline complaint for the refused slot', () => {
    const picks = crossing(pick('C', C1, -1));
    // A maxDelayS below the current start would be `max-below-current:C`; the
    // refusal is the one reason, whatever rules the slot carries.
    expect(freeRun(picks, lenient, { slots: { C: { maxDelayS: 2 } } }).issues).toEqual(['bad-robot-timing:C']);
    // Without a deadline nothing bounds A and B, and C is not said to be
    // unbounded either: its timing was never read.
    expect(freeRun(picks, lenient, { deadlineS: undefined }).issues).toEqual(['unbounded-range:A', 'unbounded-range:B', 'bad-robot-timing:C']);
    // Locked or not, the refusal stands and is never a kept baseline.
    expect(refusedRun(picks, evaluateWith(), { slots: ALL_LOCKED }).issues).toEqual(['bad-robot-timing:C']);
  });

  it.each([
    ['a string', { startDelayS: '1' }],
    ['null', { startDelayS: null }],
    ['undefined', { startDelayS: undefined }],
  ])('a startDelayS of %s (built in memory) is refused the same way', (_label, patch) => {
    const picks = disjoint(pick('C', C1, 0, patch as Partial<SessionTrajectory>));
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'invalid', plannedPairs: 0 });
    expect(detail.reasons).toEqual([`${DELAY_REASON.badDelay}:C`]);
    const result = refusedRun(picks, lenient);
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    // Not a number: the start line says so instead of inventing one.
    expect(startOf(result, 'C')).toMatchObject({ previousDelayS: Number.NaN, delayS: Number.NaN, addedWaitS: 0 });
    expect(Number.isNaN(startOf(result, 'C')!.finishS)).toBe(true);
  });

  it('names every bad slot, in pick order, whichever way round the picks are', () => {
    const picks = crossing(pick('C', C1, -1));
    picks[0] = pick('A', A1, Number.NaN);
    expect(refusedRun(picks, lenient).issues).toEqual(['bad-robot-timing:A', 'bad-robot-timing:C']);
    expect(refusedRun([...picks].reverse(), lenient).issues).toEqual(['bad-robot-timing:C', 'bad-robot-timing:A']);
  });

  it('does not mutate the input and repeats identically', () => {
    const picks = crossing(pick('C', C1, Number.NaN));
    const snapshot = structuredClone(picks);
    const evaluate = evaluateWith();
    const first = freeRun(picks, evaluate);
    expect(freeRun(picks, evaluate)).toEqual(first);
    expect(evaluate.detail(picks)).toEqual(evaluate.detail(picks));
    expect(picks).toEqual(snapshot);
    expect(Number.isNaN(picks[2]!.robot.startDelayS)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* #481 — a refused slot never reports ±Infinity as its finish          */
/* ------------------------------------------------------------------ */

describe('#481: the finish of a refused slot is NaN outright, never ±Infinity', () => {
  it.each([
    ['NaN', Number.NaN],
    ['+Infinity', Number.POSITIVE_INFINITY],
    ['−Infinity', Number.NEGATIVE_INFINITY],
    ['−0.5', -0.5],
  ])('a composition refused for its first wait %s keeps the wait as written and withholds the finish', (_label, waitBeforeS) => {
    // A refused composition yields no timing: its start is the raw first
    // wait, its span nothing. The finish is NaN because the span is — by the
    // rule, whatever `wait + span` would happen to give.
    const result = refusedRun(disjoint(composed([firstLeg({ waitBeforeS })])), evaluateWith());
    expect(result.issues).toEqual([`${DELAY_REASON.badDelay}:C`]);
    const line = startOf(result, 'C')!;
    expect(line).toMatchObject({ slotId: 'C', routeId: 'C2', addedWaitS: 0 });
    if (Number.isNaN(waitBeforeS)) {
      expect(Number.isNaN(line.previousDelayS)).toBe(true);
      expect(Number.isNaN(line.delayS)).toBe(true);
    } else {
      expect(line.previousDelayS).toBe(waitBeforeS);
      expect(line.delayS).toBe(waitBeforeS);
    }
    expect(Number.isNaN(line.finishS)).toBe(true);
  });

  it('a legacy car with a legal start but a non-finite span: the legal start stays, the finish is withheld', () => {
    // The other half of the rule: the start is a finite, legal number and it
    // is the span that cannot be read. `0.5 + Infinity` is not a finish.
    const picks = crossing(pick('C', { ...C1, durationS: Number.POSITIVE_INFINITY }, 0.5));
    const result = refusedRun(picks, evaluateWith());
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    expect(startOf(result, 'C')).toMatchObject({ slotId: 'C', routeId: 'C1', previousDelayS: 0.5, delayS: 0.5, addedWaitS: 0 });
    expect(Number.isNaN(startOf(result, 'C')!.finishS)).toBe(true);
    // The legal cars are not touched by the refusal: their lines are the
    // finishes of the robots as they stand.
    expect(startOf(result, 'A')).toMatchObject({ previousDelayS: 0, delayS: 0, addedWaitS: 0, finishS: 6 });
    expect(startOf(result, 'B')).toMatchObject({ previousDelayS: 0, delayS: 0, addedWaitS: 0, finishS: 6 });
  });

  it('legal values keep their real finish in the baseline, refused slot or none', () => {
    const picks = crossing(pick('C', C1, 0.5));
    expect(startOf(freeRun(picks, evaluateWith()), 'C')).toMatchObject({ previousDelayS: 0.5, delayS: 0.5, addedWaitS: 0, finishS: 4.5 });
    // A finite but illegal start still reports the finish the robot implies.
    const refused = freeRun(crossing(pick('C', C1, -1)), evaluateWith());
    expect(startOf(refused, 'C')).toMatchObject({ previousDelayS: -1, delayS: -1, addedWaitS: 0, finishS: 3 });
    expect(Number.isNaN(startOf(refused, 'C')!.finishS)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* #470 — structurally damaged compositions                            */
/* ------------------------------------------------------------------ */

const SEGMENT = firstLeg();
type ExpectedDamage = Pick<DelaySequenceStructureIssue, 'damage'> & { segmentIndexes?: readonly number[] };
const NOT_AN_OBJECT: ExpectedDamage = { damage: 'sequence-not-an-object' };
const NOT_AN_ARRAY: ExpectedDamage = { damage: 'segments-not-an-array' };
/** Every shape a `sequence` can have that is not "an object whose segments is an array of objects". */
const DAMAGED: Array<[label: string, sequence: unknown, expected: ExpectedDamage]> = [
  ['sequence null', null, NOT_AN_OBJECT],
  ['sequence a number', 42, NOT_AN_OBJECT],
  ['sequence a string', 'legs', NOT_AN_OBJECT],
  ['sequence an array', [], NOT_AN_OBJECT],
  ['segments a number', { segments: 42 }, NOT_AN_ARRAY],
  ['segments null', { segments: null }, NOT_AN_ARRAY],
  ['segments a string', { segments: 'legs' }, NOT_AN_ARRAY],
  ['segments an object that merely looks like one', { segments: { length: 1, 0: SEGMENT } }, NOT_AN_ARRAY],
  ['a sparse Array(1)', { segments: Array(1) }, { damage: 'segment-not-an-object', segmentIndexes: [0] }],
  ['a sparse Array(3)', { segments: Array(3) }, { damage: 'segment-not-an-object', segmentIndexes: [0, 1, 2] }],
  ['a hole between two segments', { segments: [SEGMENT, , SEGMENT] }, { damage: 'segment-not-an-object', segmentIndexes: [1] }],
  ['a null segment', { segments: [SEGMENT, null] }, { damage: 'segment-not-an-object', segmentIndexes: [1] }],
  ['a number segment', { segments: [42] }, { damage: 'segment-not-an-object', segmentIndexes: [0] }],
  ['a string segment', { segments: ['s1'] }, { damage: 'segment-not-an-object', segmentIndexes: [0] }],
  ['a boolean segment', { segments: [true] }, { damage: 'segment-not-an-object', segmentIndexes: [0] }],
  ['an array segment', { segments: [[1, 2]] }, { damage: 'segment-not-an-object', segmentIndexes: [0] }],
];
const segmentIssuesOf = (expected: ExpectedDamage) =>
  (expected.segmentIndexes ?? []).map((index) => ({ index, segmentId: '', code: DELAY_REASON.invalidPicks }));

describe('#470: a structurally damaged composition', () => {
  it.each(DAMAGED)('%s: the evaluator says invalid and names the slot', (_label, sequence, expected) => {
    const detail = evaluateWith().detail(disjoint(carries(sequence)));
    expect(detail).toMatchObject({ status: 'invalid', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6 });
    expect(detail.reasons).toEqual([`${DELAY_REASON.invalidPicks}:C`]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(detail.slots[2]).toEqual({ slotId: 'C', routeId: 'C2', state: 'invalid', ...(segmentIssuesOf(expected).length > 0 ? { segmentIssues: segmentIssuesOf(expected) } : {}) });
    // The callable form and the detail agree.
    expect(evaluateWith()(disjoint(carries(sequence))).reasons).toEqual(detail.reasons);
  });

  it.each(DAMAGED)('%s: the optimiser returns invalid-input instead of throwing', (_label, sequence) => {
    const picks = disjoint(carries(sequence));
    const evaluate = evaluateWith();
    const result = refusedRun(picks, evaluate);
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    expect(result.baseline.assessment).toEqual(evaluate(picks));
    expect(result.baseline.assessment.reasons).toEqual([`${DELAY_REASON.invalidPicks}:C`]);
    // Nothing of the damaged object was read into a number.
    expect(startOf(result, 'C')).toEqual({ slotId: 'C', routeId: 'C2', previousDelayS: Number.NaN, delayS: Number.NaN, addedWaitS: 0, finishS: Number.NaN });
    expect(Number.isNaN(startOf(result, 'C')!.finishS)).toBe(true);
    expect(stepsOf(result, 'C')).toBe(0);
    expect(Number.isFinite(result.search.latticeSteps)).toBe(true);
  });

  it('is refused on its own account: a lenient evaluator changes nothing', () => {
    const calls: Array<readonly DelayPickedRoute[]> = [];
    const spy: DelayEvaluate = (candidates) => { calls.push(candidates); return lenient(candidates); };
    for (const [_label, sequence] of DAMAGED) {
      calls.length = 0;
      const picks = disjoint(carries(sequence));
      expect(refusedRun(picks, spy).issues).toEqual(['bad-robot-timing:C']);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe(picks);
    }
  });

  it.each([
    ['sequence null', null],
    ['segments a number', { segments: 42 }],
    ['a sparse Array(1)', { segments: Array(1) }],
    ['a number segment', { segments: [SEGMENT, 42] }],
  ])('%s beside a crossing: the other two cars’ collision is not lost', (_label, sequence) => {
    const picks = crossing(carries(sequence));
    const evaluate = evaluateWith();
    const detail = evaluate.detail(picks);
    expect(detail).toMatchObject({ status: 'conflict', plannedPairs: 1, tolerancePairs: 0 });
    expect(detail.reasons).toEqual([DELAY_REASON.plannedCollision, `${DELAY_REASON.invalidPicks}:C`]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    const result = refusedRun(picks, evaluate);
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    expect(result.baseline.assessment).toEqual(evaluate(picks));
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(result.baseline.assessment.reasons).toContain(DELAY_REASON.plannedCollision);
  });

  it('a slot the optimiser must rebuild is read even when it is locked or hidden', () => {
    expect(refusedRun(disjoint(carries({ segments: 42 })), evaluateWith(), { slots: ALL_LOCKED }).issues).toEqual(['bad-robot-timing:C']);
    // The evaluator sets a hidden slot aside without reading it; the optimiser
    // rebuilds every slot, so it still refuses — and the hidden slot is in
    // the baseline assessment for whoever reads it.
    const hidden = disjoint(carries({ segments: 42 }, { visible: false }));
    const result = refusedRun(hidden, evaluateWith());
    expect(result.issues).toEqual(['bad-robot-timing:C']);
    expect(result.baseline.assessment.reasons).toEqual([`${DELAY_REASON.invisibleSlot}:C`]);
  });

  it('is refused before any illegal value on another slot, both named', () => {
    const picks = disjoint(carries({ segments: 42 }));
    picks[1] = pick('B', B3, 0, {
      routeOptions: [{ id: 'B3', relPath: 'B3.traj', trajectory: B3 }],
      sequence: { segments: [{ id: 'q', routeId: 'B3', waitBeforeS: 0 }, { id: 'r', routeId: 'B3', waitBeforeS: Number.NaN }] },
    });
    expect(refusedRun(picks, lenient).issues).toEqual(['bad-segment-wait:B#1', 'bad-robot-timing:C']);
  });

  it('never mutates the damaged object and repeats identically', () => {
    for (const [_label, sequence] of DAMAGED) {
      const picks = disjoint(carries(sequence));
      const snapshot = structuredClone(picks);
      const evaluate = evaluateWith();
      const first = freeRun(picks, evaluate);
      expect(freeRun(picks, evaluate)).toEqual(first);
      expect(evaluate.detail(picks)).toEqual(evaluate.detail(picks));
      expect(picks).toEqual(snapshot);
    }
  });
});

/* ------------------------------------------------------------------ */
/* The shared reads                                                     */
/* ------------------------------------------------------------------ */

describe('the shared reads of a composition', () => {
  it.each(DAMAGED)('sequenceStructureIssue reports %s', (_label, sequence, expected) => {
    const issue = sequenceStructureIssue(sequence)!;
    expect(issue).toEqual({ damage: expected.damage, segmentIndexes: expected.segmentIndexes ?? [] });
    const indexes = expected.segmentIndexes ?? [];
    const words = expected.damage === 'sequence-not-an-object' ? 'sequence is not an object'
      : expected.damage === 'segments-not-an-array' ? 'sequence.segments is not an array'
      : indexes.length === 1 ? `segment ${indexes[0]} is not an object`
      : `segments ${indexes.join(', ')} are not objects`;
    expect(describeSequenceDamage(issue)).toBe(words);
    // The value reader has nothing to judge on a shape like this.
    expect(rawSegmentIssues(sequence as AutoSequence | undefined)).toEqual([]);
  });

  it('finds nothing to object to in a legacy robot or a sound composition, empty included', () => {
    expect(sequenceStructureIssue(undefined)).toBeUndefined();
    expect(sequenceStructureIssue({ segments: [] })).toBeUndefined();
    expect(sequenceStructureIssue({ segments: [SEGMENT] })).toBeUndefined();
    expect(sequenceStructureIssue({ segments: [...LEGS] })).toBeUndefined();
    // Extra keys are not damage.
    expect(sequenceStructureIssue({ segments: [SEGMENT], note: 'hand-written' })).toBeUndefined();
    // And the value reader reads a sound composition as before.
    expect(rawSegmentIssues({ segments: [firstLeg({ waitBeforeS: Number.NaN })] }).map((issue) => issue.code)).toEqual([DELAY_REASON.badDelay]);
    expect(rawSegmentIssues(undefined)).toEqual([]);
  });

  it('unresolvedSegments mirrors the library entry the replay layer would play', () => {
    const sound = composed([SEGMENT, firstLeg({ id: 's2', routeId: 'gone' })]).robot;
    expect(unresolvedSegments(sound)).toEqual([{ index: 1, segmentId: 's2', code: DELAY_REASON.unresolvedSegment }]);
    // The first library entry with the id must carry its trajectory.
    const twice = composed([SEGMENT], { routeOptions: [{ id: 'C2', relPath: 'broken.traj', trajectory: undefined as unknown as Trajectory }, C2_ENTRY] }).robot;
    expect(unresolvedSegments(twice)).toEqual([{ index: 0, segmentId: 's1', code: DELAY_REASON.unresolvedSegment }]);
    // A legacy robot has no segments to resolve.
    expect(unresolvedSegments(pick('C', C1).robot)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* An empty arrangement and legitimate omissions are not damage         */
/* ------------------------------------------------------------------ */

describe('an empty arrangement and legitimate omissions are not damage', () => {
  it('an empty composition is unknown, yields nothing, and stays empty', () => {
    const picks = disjoint(carries({ segments: [] }));
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'unknown', plannedPairs: 0, finishS: 6 });
    expect(detail.reasons).toEqual([`${DELAY_REASON.emptyArrangement}:C`]);
    expect(detail.slots[2]!.state).toBe('empty');
    const result = refusedRun(picks, evaluateWith());
    expect(result.issues).toEqual(['baseline-unknown', `${DELAY_REASON.emptyArrangement}:C`]);
    expect(startOf(result, 'C')).toMatchObject({ previousDelayS: 0, delayS: 0, addedWaitS: 0, finishS: 0 });
    const delayed = withStartDelay(carries({ segments: [] }).robot, 1);
    expect(delayed.sequence).toEqual({ segments: [] });
    expect(delayed.startDelayS).toBe(1);
    expect(rebuildPicksWithDelays([carries({ segments: [] })], new Map())[0]!.robot.sequence).toEqual({ segments: [] });
    expect(currentStartDelayS(carries({ segments: [] }).robot)).toBe(0);
    expect(activeSpanS(carries({ segments: [] }).robot)).toBe(0);
  });

  it('a robot without a sequence is a legacy car, with or without a route library', () => {
    // C2 on its own is clear in this trio (C1, the composed slot's parked
    // trajectory, would end where B3 passes at t = 6).
    expect(evaluateWith()(disjoint(pick('C', C2)))).toMatchObject({ status: 'clear', reasons: [] });
    expect(evaluateWith()(disjoint(pick('C', C2, 0, { routeOptions: [C2_ENTRY] })))).toMatchObject({ status: 'clear', reasons: [] });
    expect(freeRun(disjoint(pick('C', C2)), evaluateWith(), { slots: ALL_LOCKED })).toMatchObject({ status: 'solved', stopReason: 'baseline-kept' });
  });

  it('an omitted playS plays the whole route, as before', () => {
    const detail = evaluateWith().detail(disjoint(composed([...LEGS])));
    expect(detail).toMatchObject({ status: 'clear', reasons: [] });
    expect(detail.slots[2]!.endS).toBeCloseTo(8.5, 10);
  });
});

/* ------------------------------------------------------------------ */
/* Missing and invalid route references                                */
/* ------------------------------------------------------------------ */

const REFERENCE_CASES: Array<[label: string, build: () => DelayPickedRoute]> = [
  ['routeId omitted', () => composed([{ id: 's1', waitBeforeS: 0 }, LEGS[1]])],
  ['routeId a number', () => composed([firstLeg({ routeId: 42 }), LEGS[1]])],
  ['routeId null', () => composed([firstLeg({ routeId: null }), LEGS[1]])],
  ['routeId not in the library', () => composed([firstLeg({ routeId: 'gone' }), LEGS[1]])],
  ['the first library entry with the id carries no trajectory', () => composed(LEGS, { routeOptions: [{ id: 'C2', relPath: 'broken.traj', trajectory: undefined as unknown as Trajectory }, C2_ENTRY] })],
  ['the library is a number', () => composed(LEGS, { routeOptions: 42 as unknown as SessionTrajectory['routeOptions'] })],
  ['the library is null', () => composed(LEGS, { routeOptions: null as unknown as SessionTrajectory['routeOptions'] })],
  ['the library holds a non-object', () => composed(LEGS, { routeOptions: [null as unknown as typeof C2_ENTRY] })],
  ['the library is omitted', () => composed(LEGS, { routeOptions: undefined })],
  ['the second segment dangles', () => composed([SEGMENT, firstLeg({ id: 's2', waitBeforeS: 0.5, routeId: 'gone' })])],
];

describe('a missing or invalid route reference', () => {
  it.each(REFERENCE_CASES)('%s: unknown, and never scored on the slot’s current trajectory', (_label, build) => {
    // The slot holds C1 (harmless, top-left) and claims C2, which meets B on
    // the lane. Falling back to C1 would call this clear.
    const picks = [pick('A', A2), pick('B', LANE), build()];
    const detail = evaluateWith().detail(picks);
    expect(detail).toMatchObject({ status: 'unknown', plannedPairs: 0, finishS: 6 });
    expect(detail.reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(detail.evaluatedSlotIds).toEqual(['A', 'B']);
    expect(detail.slots[2]!.state).toBe('unresolved');
    // What the slot claims really does collide.
    expect(evaluateWith()([pick('A', A2), pick('B', LANE), pick('C', C2)])).toMatchObject({ status: 'conflict', plannedPairs: 1 });
  });

  it.each(REFERENCE_CASES)('%s: the optimiser refuses it on its own account, before any lattice', (_label, build) => {
    const picks = [pick('A', A2), pick('B', LANE), build()];
    const evaluate = evaluateWith();
    const result = refusedRun(picks, evaluate);
    expect(result.issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(result.baseline.assessment).toEqual(evaluate(picks));
    // The start is readable (it is the first wait); the finish is not — it
    // depends on a route that does not resolve.
    expect(startOf(result, 'C')).toMatchObject({ previousDelayS: 0, delayS: 0, addedWaitS: 0 });
    expect(Number.isNaN(startOf(result, 'C')!.finishS)).toBe(true);
    expect(stepsOf(result, 'C')).toBe(0);
    expect(refusedRun(picks, lenient).issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
  });

  it('is not reported as “no solution” when the fallback trajectory would miss the deadline', () => {
    // resolveSequence would play the slot's 20 s current trajectory: past any
    // 15 s deadline, at every start. That is the fallback's fact, not the
    // plan's — the plan cannot be evaluated until the reference resolves.
    const longLeg = composed([SEGMENT], { trajectory: LONG, routeOptions: [] });
    const evaluate = evaluateWith();
    expect(evaluate([longLeg]).status).toBe('unknown');
    const result = refusedRun([longLeg], evaluate);
    expect(result.issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(result.baseline.assessment).toEqual(evaluate([longLeg]));
    expect(refusedRun([longLeg], evaluate, { slots: { C: { locked: true } } }).issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
  });

  it('rides along untouched when a delay is applied: nothing is substituted', () => {
    const dangling = composed([firstLeg({ routeId: 'gone' }), LEGS[1]]).robot;
    const delayed = withStartDelay(dangling, 1);
    expect(delayed.sequence!.segments[0]).toEqual({ id: 's1', routeId: 'gone', waitBeforeS: 1 });
    expect(delayed.sequence!.segments[1]).toBe(dangling.sequence!.segments[1]);
    expect(delayed.trajectory).toBe(C1);
    const rebuilt = rebuildSessionRobots([{ slotId: 'C', routeId: 'C2', robot: dangling }], new Map([['C', 1]]));
    expect(rebuilt[0]!.sequence!.segments[0]!.routeId).toBe('gone');
    expect(rebuilt[0]!.trajectory).toBe(C1);
    expect(currentStartDelayS(dangling)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* The related public replay entries                                   */
/* ------------------------------------------------------------------ */

describe('the related public replay entries', () => {
  it.each(DAMAGED)('%s: applying a delay refuses the object instead of inventing a segment', (_label, sequence) => {
    const target = carries(sequence);
    const snapshot = structuredClone(target.robot);
    // Before the fix a sparse hole came back as `{ waitBeforeS: 1 }` — a
    // segment with neither id nor route.
    expect(() => withStartDelay(target.robot, 1)).toThrow(TypeError);
    expect(() => withStartDelay(target.robot, 1)).toThrow(/structurally damaged/);
    expect(() => rebuildPicksWithDelays([target], new Map([['C', 1]]))).toThrow(TypeError);
    expect(() => rebuildPicksWithDelays([target], new Map())).toThrow(TypeError);
    expect(() => rebuildSessionRobots([target], new Map([['C', 1]]))).toThrow(TypeError);
    expect(() => rebuildSessionRobots([pick('A', A2), target], new Map([['A', 1], ['C', 1]]))).toThrow(/slot C/);
    expect(() => currentStartDelayS(target.robot)).toThrow(TypeError);
    expect(() => activeSpanS(target.robot)).toThrow(TypeError);
    expect(target.robot).toEqual(snapshot);
  });

  it('reads every pick before building anything, and still names an unknown slot', () => {
    expect(() => rebuildPicksWithDelays([pick('A', A2), carries({ segments: 42 })], new Map([['A', 1]]))).toThrow(/slot C/);
    expect(() => rebuildPicksWithDelays([pick('A', A2)], new Map([['Z', 1]]))).toThrow(RangeError);
  });

  it.each([
    ['a legacy car with a NaN startDelayS', () => pick('C', C1, Number.NaN)],
    ['a legacy car with a negative startDelayS', () => pick('C', C1, -1)],
    ['a composition with a NaN first wait', () => composed([firstLeg({ waitBeforeS: Number.NaN })])],
    ['a composition with a negative first wait', () => composed([firstLeg({ waitBeforeS: -0.5 })])],
  ])('%s: a slot left out of `delays` is refused, not rebuilt with no wait', (_label, build) => {
    const target = build();
    // Before the fix the NaN first wait came back as 0: the repaired value
    // core's replay layer would have played.
    expect(() => rebuildPicksWithDelays([target], new Map())).toThrow(RangeError);
    expect(() => rebuildPicksWithDelays([target], new Map())).toThrow(/slot C/);
    expect(() => rebuildSessionRobots([target], new Map())).toThrow(RangeError);
  });

  it('applies legal delays as before: every slot in `delays`, or none', () => {
    const plan = composed([...LEGS]);
    const delayed = rebuildPicksWithDelays([plan], new Map([['C', 1]]))[0]!.robot;
    expect(delayed.startDelayS).toBe(1);
    expect(delayed.sequence!.segments.map((segment) => segment.waitBeforeS)).toEqual([1, 0.5]);
    // The slot's current start, read as written, is kept when it is legal.
    expect(rebuildPicksWithDelays([plan], new Map())[0]!.robot).toEqual(plan.robot);
    expect(rebuildPicksWithDelays([pick('C', C1, 0.37)], new Map())[0]!.robot.startDelayS).toBe(0.37);
    expect(currentStartDelayS(plan.robot)).toBe(0);
    expect(activeSpanS(plan.robot)).toBe(8.5);
    expect(() => rebuildPicksWithDelays([plan], new Map([['C', Number.NaN]]))).toThrow(RangeError);
    expect(() => rebuildPicksWithDelays([plan], new Map([['C', Number.NaN]]))).toThrow(/slot C/);
  });

  it('the two readers report the timing the replay layer honours; judging a value is the judge entries’ job', () => {
    // A structurally sound composition with an illegal first wait is not
    // structural damage: `currentStartDelayS` / `activeSpanS` keep reading the
    // effective timing core's timeline honours, as they always did. The value
    // is refused where it is judged — by the evaluator, by the optimiser, and
    // by a rebuild that would have to keep it (above).
    const illegal = composed([firstLeg({ waitBeforeS: Number.NaN })]);
    expect(currentStartDelayS(illegal.robot)).toBe(activeStartT(illegal.robot));
    expect(activeSpanS(illegal.robot)).toBe(activeEndT(illegal.robot) - activeStartT(illegal.robot));
    expect(evaluateWith()(disjoint(illegal)).reasons).toEqual([`${DELAY_REASON.badDelay}:C`]);
    expect(refusedRun(disjoint(illegal), lenient).issues).toEqual([`${DELAY_REASON.badDelay}:C`]);
  });
});

/* ------------------------------------------------------------------ */
/* In-memory damage versus what a session file can carry               */
/* ------------------------------------------------------------------ */

/**
 * Hand edits of a legacy `startDelayS` — values JSON can carry. The load
 * boundary refuses each by name since #476, so none of them reaches memory
 * through a file any more (#482).
 */
const HAND_EDITED_DELAYS: Array<[string, unknown]> = [['−1', -1], ['a string', '1'], ['null', null]];

describe('in-memory damage versus what a session file can carry', () => {
  /** A one-robot session file around `robot`, patched field by field. */
  const fileAround = (target: SessionTrajectory, patch: Record<string, unknown> = {}): string => {
    const file = JSON.parse(serializeSession([target], 'synthetic-16x8')) as { robots: Record<string, unknown>[] };
    return JSON.stringify({ ...file, robots: [{ ...file.robots[0], ...patch }] });
  };
  /** A one-robot legacy file around C2 (clear in the disjoint trio) with `patch` applied; `omitDelayKey` drops `startDelayS` altogether. */
  const legacyFile = (patch: Record<string, unknown> = {}, omitDelayKey = false): string => {
    const parsed = JSON.parse(fileAround(pick('C', C2).robot, patch)) as { robots: Record<string, unknown>[] };
    if (omitDelayKey) delete parsed.robots[0]!.startDelayS;
    return JSON.stringify(parsed);
  };
  const loaded = (text: string): DelayPickedRoute => {
    const first = deserializeSession(text).robots[0]!;
    return { slotId: 'C', routeId: 'C2', robot: first };
  };

  it.each([
    ['sequence null', { sequence: null }],
    ['segments a number', { sequence: { segments: 42 } }],
  ])('a file with %s loads as a legacy car: the loader heals it before anyone judges it', (_label, patch) => {
    // The slot's own route is C2, clear in this trio on its own.
    const target = loaded(fileAround(composed(LEGS, { trajectory: C2 }).robot, patch));
    expect(target.robot.sequence).toBeUndefined();
    expect(target.robot.trajectory.id).toBe('C2');
    expect(evaluateWith()(disjoint(target))).toMatchObject({ status: 'clear', reasons: [] });
  });

  it.each([
    ['a non-object segment', { sequence: { segments: [42] } }],
    ['a null segment', { sequence: { segments: [SEGMENT, null] } }],
    ['a segment without a route id', { sequence: { segments: [{ id: 's1', waitBeforeS: 0 }] } }],
    ['a segment without an id', { sequence: { segments: [{ routeId: 'C2', waitBeforeS: 0 }] } }],
  ])('a file with %s is rejected by the loader, so in memory it can only be damage', (_label, patch) => {
    expect(() => deserializeSession(fileAround(composed([...LEGS]).robot, patch))).toThrow('invalid auto sequence');
  });

  it('a damaged wait in a file is healed to the value the product plays, and that value is judged', () => {
    // JSON has no NaN; a null wait is what a hand edit leaves, and
    // readSequence clamps it to 0.
    const target = loaded(fileAround(composed([...LEGS]).robot, { sequence: { segments: [firstLeg({ waitBeforeS: null }), LEGS[1]] } }));
    expect(target.robot.sequence!.segments[0]!.waitBeforeS).toBe(0);
    expect(evaluateWith()(disjoint(target))).toMatchObject({ status: 'clear', reasons: [] });
  });

  it('a dangling route id comes out of a file as written: unknown, not damage', () => {
    const target = loaded(fileAround(composed([firstLeg({ routeId: 'gone' })]).robot));
    expect(target.robot.sequence!.segments[0]!.routeId).toBe('gone');
    const picks = [pick('A', A2), pick('B', LANE), target];
    expect(evaluateWith().detail(picks)).toMatchObject({ status: 'unknown', plannedPairs: 0 });
    expect(evaluateWith()(picks).reasons).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
    expect(refusedRun(picks, evaluateWith()).issues).toEqual([`${DELAY_REASON.unresolvedSegment}:C`]);
  });

  it.each(HAND_EDITED_DELAYS)('a legacy startDelayS of %s in a hand-edited file is refused by the loader, naming robots[0].startDelayS', (_label, startDelayS) => {
    // The load matrix itself is session-delay-validation.test.ts (#476); this
    // is only the premise of the case below. Nothing catches the refusal to
    // make it pass either way: without the load boundary it is red, by design.
    expect(() => deserializeSession(legacyFile({ startDelayS })))
      .toThrow('invalid start delay: robots[0].startDelayS must be a finite number of seconds >= 0');
  });

  it.each([
    ['no startDelayS key at all (the old file format)', 0, {}, true],
    ['startDelayS 0', 0, { startDelayS: 0 }, false],
    ['startDelayS 0.5', 0.5, { startDelayS: 0.5 }, false],
  ] as const)('a session file with %s loads with the delay %s s: an ordinary legal car to the judges', (_label, startDelayS, patch, omitDelayKey) => {
    // What a file CAN carry of a legacy start delay: nothing (the old
    // format, read as no delay) or a finite number ≥ 0, kept exactly as
    // written. The loaded car is an ordinary legal car to both judges: C2
    // on its own is clear in this trio (C1 would end where B3 passes).
    const target = loaded(legacyFile(patch, omitDelayKey));
    expect(target.robot.sequence).toBeUndefined();
    expect(target.robot.trajectory.id).toBe('C2');
    expect(target.robot.startDelayS).toBe(startDelayS);
    expect(evaluateWith()(disjoint(target))).toMatchObject({ status: 'clear', reasons: [] });
    expect(freeRun(disjoint(target), evaluateWith(), { slots: ALL_LOCKED })).toMatchObject({ status: 'solved', stopReason: 'baseline-kept' });
  });

  it.each(HAND_EDITED_DELAYS)('a legacy startDelayS of %s built in memory is judged for what it is (#469, #482)', (_label, startDelayS) => {
    // The loader refuses the file (above), so in memory this is a mutated or
    // a hand-built robot. Built directly, with the value exactly as written —
    // nothing washes it to 0 before a judge reads it.
    const target = pick('C', C1, 0, { startDelayS } as Partial<SessionTrajectory>);
    expect(target.robot.startDelayS).toBe(startDelayS);
    const detail = evaluateWith().detail(disjoint(target));
    expect(detail).toMatchObject({ status: 'invalid', plannedPairs: 0 });
    expect(detail.reasons).toEqual([`${DELAY_REASON.badDelay}:C`]);
    expect(refusedRun(disjoint(target), evaluateWith()).issues).toEqual(['bad-robot-timing:C']);
  });
});
