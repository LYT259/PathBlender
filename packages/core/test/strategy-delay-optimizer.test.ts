/**
 * optimizeStartDelays — the pure start-delay optimiser (phase-2 task 12).
 *
 * Synthetic data throughout: a 16 m × 8 m custom field, straight-line
 * routes at a stated speed, 0.9 m × 0.9 m bumpers. The joint sample (slots
 * A / B / C with 4 / 5 / 3 routes) is the one shared with task 13.
 *
 * Two independent references pin the search:
 *  - a naive full-grid enumeration written here from scratch (lattice,
 *    constraints and ranking re-implemented in the simplest way), and
 *  - controllable `evaluate` callbacks that decide exactly which lattice
 *    vectors are clear, so each tier of the ranking can be isolated.
 * Every scenario also states its hand-derived expectation.
 */
import { describe, expect, it } from 'vitest';
import { makeCustomField, makeSession } from '../src';
import type { SessionTrajectory, Trajectory, TrajectorySample } from '../src';
import { fieldById } from '../src';
import { optimizeStartDelays } from '../src/strategy/start-delay';
import type { DelaySearchBudget, DelaySolution, OptimizeStartDelaysInput } from '../src/strategy/start-delay';
import { createCandidateEvaluator } from '../src/strategy/candidate-evaluator';
import type { DelayEvaluatorContext } from '../src/strategy/candidate-evaluator';
import type { DelayAssessment, DelayEvaluate, DelayPickedRoute } from '../src/strategy/delay-contract';
import { activeSpanS, currentStartDelayS, withStartDelay } from '../src/strategy/delay-replay';
import { activeEndT } from '../src';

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

function route(id: string, points: Point[], extra: Partial<Trajectory> = {}): Trajectory {
  const samples: TrajectorySample[] = points.map(([t, x, y, heading = 0], index) => {
    const before = points[index - 1] ?? [t, x, y];
    const after = points[index + 1] ?? [t, x, y];
    const dt = after[0] - before[0];
    return { t, x, y, heading, vx: dt > 0 ? (after[1] - before[1]) / dt : 0, vy: dt > 0 ? (after[2] - before[2]) / dt : 0, omega: 0 };
  });
  return {
    id, name: id, teamName: '', teamNumber: '', source: 'choreo-traj', alliance: 'blue',
    samples, durationS: samples[samples.length - 1]!.t, geometry: { ...GEOMETRY }, geometrySource: 'file',
    moduleLocations: [], events: [], warnings: [], timingSource: 'full-config', ...extra,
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

/** Joint sample: A1 × B1 cross the centre (8, 4) at t = 3 s; C1 is far from it. */
const A1 = line('A1', [2, 4], [14, 4], 6); // 2 m/s
const A2 = line('A2', [2, 5.5], [14, 5.5], 6);
const A3 = line('A3', [2, 4], [14, 4], 8); // 1.5 m/s, centre at t = 4
const A4 = line('A4', [2, 2], [14, 2], 6);
const B1 = line('B1', [8, 1], [8, 7], 6); // 1 m/s
const B2 = line('B2', [8, 1], [8, 7], 3);
const B3 = line('B3', [5, 1], [5, 7], 6);
const B4 = line('B4', [11, 1], [11, 7], 6);
const B5 = line('B5', [8, 7], [8, 1], 6);
const C1 = line('C1', [1, 7], [5, 7], 4);
const C2 = line('C2', [1, 1], [5, 1], 4);
const C3 = line('C3', [15, 7], [11, 7], 4);

const CROSSING = [pick('A', A1), pick('B', B1), pick('C', C1)];

/** The crossing on a 0.25 s lattice inside a 15 s stage (the optimizer's own deadline). */
const crossing = (over: Partial<OptimizeStartDelaysInput> = {}): OptimizeStartDelaysInput =>
  ({ picks: CROSSING, stepS: 0.25, deadlineS: 15, ...over });

const production = (over: Partial<DelayEvaluatorContext> = {}): DelayEvaluate =>
  createCandidateEvaluator({ field: FIELD, fieldVariant: 'welded', toleranceS: 0, deadlineS: 15, ...over });

/** Evaluate on rebuilt picks, as the optimiser does; counts calls. */
const delayVector = (picks: readonly DelayPickedRoute[], base: readonly number[], stepS: number): number[] =>
  picks.map((entry, index) => Math.round((currentStartDelayS(entry.robot) - (base[index] as number)) / stepS));

function fakeEvaluate(
  picks: readonly DelayPickedRoute[],
  stepS: number,
  isClear: (steps: readonly number[]) => boolean,
  onCall?: (steps: readonly number[]) => void,
): DelayEvaluate {
  const base = picks.map((entry) => currentStartDelayS(entry.robot));
  const conflict: DelayAssessment = { status: 'conflict', plannedPairs: 1, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: null, minCenterDistanceM: null, reasons: ['planned-collision'] };
  const clear: DelayAssessment = { status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: null, minCenterDistanceM: null, reasons: [] };
  return (candidates) => {
    const steps = delayVector(candidates, base, stepS);
    onCall?.(steps);
    return isClear(steps) ? clear : conflict;
  };
}

/* ------------------------------------------------------------------ */
/* Naive reference: the whole grid, the simplest ranking               */
/* ------------------------------------------------------------------ */

interface NaiveOptions {
  stepS: number;
  maxAddedWaitS: number;
  deadlineS?: number;
  maxCount: number;
  order?: readonly (readonly [number, number])[];
  priority?: readonly number[];
}

function naiveSearch(picks: readonly DelayPickedRoute[], options: NaiveOptions, evaluate: DelayEvaluate): number[][] {
  const current = picks.map((entry) => currentStartDelayS(entry.robot));
  const span = picks.map((entry) => activeSpanS(entry.robot));
  const cap = picks.map((_, index) => {
    let k = Math.floor(options.maxAddedWaitS / options.stepS + 1e-9);
    if (options.deadlineS !== undefined) {
      k = Math.min(k, Math.floor((options.deadlineS + 1e-6 - current[index]! - span[index]!) / options.stepS + 1e-9));
    }
    return Math.max(0, k);
  });
  const found: Array<{ steps: number[]; delays: number[]; finish: number }> = [];
  const walk = (index: number, steps: number[]): void => {
    if (index === picks.length) {
      const delays = current.map((start, i) => start + (steps[i] as number) * options.stepS);
      if (options.order?.some(([a, b]) => (delays[a] as number) > (delays[b] as number) + 1e-9)) return;
      const candidates = picks.map((entry, i) => ({ slotId: entry.slotId, routeId: entry.routeId, robot: withStartDelay(entry.robot, delays[i] as number) }));
      if (evaluate(candidates).status === 'clear') {
        found.push({ steps: [...steps], delays, finish: Math.max(...delays.map((delay, i) => delay + (span[i] as number))) });
      }
      return;
    }
    for (let k = 0; k <= (cap[index] as number); k++) walk(index + 1, [...steps, k]);
  };
  walk(0, []);
  const priorityOf = (steps: number[]): number => steps.reduce((sum, k, i) => sum + (options.priority?.includes(i) ? k : 0), 0);
  found.sort((x, y) =>
    x.steps.reduce((a, b) => a + b) - y.steps.reduce((a, b) => a + b) ||
    priorityOf(x.steps) - priorityOf(y.steps) ||
    Math.max(...x.steps) - Math.max(...y.steps) ||
    x.finish - y.finish ||
    x.steps.reduce((cmp, k, i) => cmp || k - (y.steps[i] as number), 0));
  return found.slice(0, options.maxCount).map((entry) => entry.delays);
}

const delaysOf = (solutions: readonly DelaySolution[]): number[][] => solutions.map((solution) => solution.starts.map((start) => start.delayS));

function expectDelaysEqual(actual: number[][], expected: number[][]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((row, i) => {
    expect(row).toHaveLength((expected[i] as number[]).length);
    row.forEach((value, j) => expect(value).toBeCloseTo((expected[i] as number[])[j] as number, 9));
  });
}

/* ------------------------------------------------------------------ */
/* The joint sample                                                    */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: three cars crossing', () => {
  it('finds the least extra wait and matches the naive full-grid search', () => {
    const input = crossing();
    const evaluate = production();
    const result = optimizeStartDelays(input, evaluate);
    // A1 and B1 clear each other once their starts are ≥ 1.35 s apart →
    // 6 steps. Both single-car options cost the same; the stable slot order
    // keeps A (the first slot) where it is, so B waits 1.5 s.
    expect(result.status).toBe('solved');
    expect(result.stopReason).toBe('optimal-found');
    expect(result.exhaustive).toBe(true);
    expectDelaysEqual(delaysOf(result.solutions), [[0, 1.5, 0]]);
    expect(result.solutions[0]).toMatchObject({ rank: 1, totalAddedWaitS: 1.5, maxAddedWaitS: 1.5, levelSteps: 6, finishS: 7.5, optimal: true });
    expect(result.solutions[0]!.delays).toEqual({ A: 0, B: 1.5, C: 0 });
    expect(result.solutions[0]!.starts.map((start) => [start.slotId, start.routeId, start.previousDelayS, start.delayS, start.addedWaitS, start.finishS]))
      .toEqual([['A', 'A1', 0, 0, 0, 6], ['B', 'B1', 0, 1.5, 1.5, 7.5], ['C', 'C1', 0, 0, 0, 4]]);
    expect(result.solutions[0]!.assessment.status).toBe('clear');
    // Levels 0..6 hold 1 + 3 + 6 + 10 + 15 + 21 + 28 vectors, all evaluated.
    expect(result.search).toMatchObject({ evaluated: 84, visited: 84, skipped: 0, levelsCompleted: 6, variableSlotCount: 3 });
    // A1 and B1 finish at 6 s → 36 steps each; C1 at 4 s → 44.
    expect(result.search.stepsPerSlot).toEqual([{ slotId: 'A', maxSteps: 36 }, { slotId: 'B', maxSteps: 36 }, { slotId: 'C', maxSteps: 44 }]);
    expect(result.search.latticeSteps).toBe(116);
    expect(result.search.gridPoints).toBe(37 * 37 * 45);
    // Baseline: the unchanged plan and its conflict.
    expect(result.baseline.feasible).toBe(false);
    expect(result.baseline.assessment).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    expect(result.baseline.starts.map((start) => start.delayS)).toEqual([0, 0, 0]);
    // …and the same answer as the naive search on a bounded grid.
    const naive = naiveSearch(CROSSING, { stepS: 0.25, maxAddedWaitS: 2, maxCount: 3 }, evaluate);
    const bounded = optimizeStartDelays({ ...input, maxCount: 3, slots: { A: { maxAddedWaitS: 2 }, B: { maxAddedWaitS: 2 }, C: { maxAddedWaitS: 2 } } }, evaluate);
    expectDelaysEqual(delaysOf(bounded.solutions), naive);
    expect(bounded.search.gridPoints).toBe(9 ** 3);
    expect(bounded.exhaustive).toBe(true);
  });

  it('needs more clearance under a tolerance, which the optimiser cannot lower', () => {
    const input = crossing();
    // Clearance needs 1.35 + 2δ with δ = 0.3 → 1.95 s → 8 steps.
    const tolerated = optimizeStartDelays(input, production({ toleranceS: 0.3 }));
    expect(tolerated.status).toBe('solved');
    expectDelaysEqual(delaysOf(tolerated.solutions), [[0, 2, 0]]);
    expect(tolerated.search.evaluated).toBe(165); // levels 0..8
    // The same picks with no tolerance bound: the 1.5 s plan is enough — the
    // optimiser has no tolerance knob of its own.
    const paper = optimizeStartDelays(input, production());
    expectDelaysEqual(delaysOf(paper.solutions), [[0, 1.5, 0]]);
    // A plan that clears on paper but not under tolerance is not kept.
    const paperOnly = [pick('A', A1), pick('B', B1, 1.5), pick('C', C1)];
    expect(optimizeStartDelays({ picks: paperOnly, stepS: 0.25, deadlineS: 15 }, production()).stopReason).toBe('baseline-kept');
    const fixed = optimizeStartDelays({ picks: paperOnly, stepS: 0.25, deadlineS: 15 }, production({ toleranceS: 0.3 }));
    expectDelaysEqual(delaysOf(fixed.solutions), [[0, 2, 0]]);
    expect(fixed.solutions[0]!.totalAddedWaitS).toBe(0.5);
  });

  it('ranks several solutions and proves the ordering tier by tier', () => {
    const result = optimizeStartDelays(crossing({ maxCount: 3 }), production());
    // Level 6: (0,6,0) and (6,0,0). Level 7's best is (0,6,1) — the extra
    // quarter second sits on C, which finishes early, so the plan still
    // finishes at 7.5 s and outranks (0,7,0) at 7.75 s.
    expectDelaysEqual(delaysOf(result.solutions), [[0, 1.5, 0], [1.5, 0, 0], [0, 1.5, 0.25]]);
    expect(result.solutions.map((solution) => solution.finishS)).toEqual([7.5, 7.5, 7.5]);
    expect(result.solutions.map((solution) => solution.rank)).toEqual([1, 2, 3]);
    expect(result.search).toMatchObject({ evaluated: 120, levelsCompleted: 7 });
    expect(result.solutions.every((solution) => solution.optimal)).toBe(true);

    // Tier 2 — priority: with B the priority car, A waits instead.
    const priority = optimizeStartDelays(crossing({ prioritySlotIds: ['B'] }), production());
    expectDelaysEqual(delaysOf(priority.solutions), [[1.5, 0, 0]]);
    expect(priority.solutions[0]!.priorityAddedWaitS).toBe(0);
    const priorityB = optimizeStartDelays(crossing({ prioritySlotIds: ['A'] }), production());
    expectDelaysEqual(delaysOf(priorityB.solutions), [[0, 1.5, 0]]);

    // Tiers 3 and 4 beat the slot order (the lexicographic tie-break would
    // always pick the vector that leaves slot A alone): isolated with
    // controllable evaluators. Slot A runs a 6 s route, slot B a 3 s one.
    const two = [pick('A', A1), pick('B', B2)];
    const boundedTwo = (over: Partial<OptimizeStartDelaysInput> = {}): OptimizeStartDelaysInput =>
      ({ picks: two, stepS: 0.25, deadlineS: 15, ...over });
    // Tier 3 — worst single wait: (1,1) beats (0,2) although (0,2) is
    // lexicographically first.
    const spread = optimizeStartDelays(boundedTwo({ maxCount: 2 }),
      fakeEvaluate(two, 0.25, (k) => k[0]! + k[1]! === 2));
    expectDelaysEqual(delaysOf(spread.solutions), [[0.25, 0.25], [0, 0.5]]);
    // Tier 4 — finish time: here the FIRST slot is the short route, so
    // delaying it finishes earlier (6 < 6.5) even though (0,2) would win
    // on slot order.
    const shortFirst = [pick('A', B2), pick('B', A1)];
    const byFinish = optimizeStartDelays({ picks: shortFirst, stepS: 0.25, deadlineS: 15, maxCount: 2 },
      fakeEvaluate(shortFirst, 0.25, (k) => (k[0] === 2 && k[1] === 0) || (k[0] === 0 && k[1] === 2)));
    expectDelaysEqual(delaysOf(byFinish.solutions), [[0.5, 0], [0, 0.5]]);
    expect(byFinish.solutions.map((solution) => solution.finishS)).toEqual([6, 6.5]);
    // Tier 2 — priority: B the priority car makes (2,0) win over (0,2).
    const byPriority = optimizeStartDelays(boundedTwo({ maxCount: 2, prioritySlotIds: ['B'] }),
      fakeEvaluate(two, 0.25, (k) => (k[0] === 2 && k[1] === 0) || (k[0] === 0 && k[1] === 2)));
    expectDelaysEqual(delaysOf(byPriority.solutions), [[0.5, 0], [0, 0.5]]);
  });
});

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: scenarios', () => {
  it('keeps the current plan when it already satisfies everything', () => {
    const picks = [pick('A', A2), pick('B', B3), pick('C', C2)];
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, production());
    expect(result.status).toBe('solved');
    expect(result.stopReason).toBe('baseline-kept');
    expect(result.exhaustive).toBe(true);
    expect(result.search).toMatchObject({ evaluated: 1, visited: 1, feasible: 1, levelsCompleted: 0 });
    expect(result.baseline.feasible).toBe(true);
    expectDelaysEqual(delaysOf(result.solutions), [[0, 0, 0]]);
    expect(result.solutions[0]!.totalAddedWaitS).toBe(0);
    expect(result.solutions[0]!.optimal).toBe(true);
  });

  it('a locked car keeps its start; its partner has to wait', () => {
    const lockedA = optimizeStartDelays(crossing({ slots: { A: { locked: true } } }), production());
    expectDelaysEqual(delaysOf(lockedA.solutions), [[0, 1.5, 0]]);
    expect(lockedA.search.lockedSlotIds).toEqual(['A']);
    expect(lockedA.search.stepsPerSlot).toEqual([{ slotId: 'A', maxSteps: 0 }, { slotId: 'B', maxSteps: 36 }, { slotId: 'C', maxSteps: 44 }]);
    const lockedB = optimizeStartDelays(crossing({ slots: { B: { locked: true } } }), production());
    expectDelaysEqual(delaysOf(lockedB.solutions), [[1.5, 0, 0]]);
    const both = optimizeStartDelays(crossing({ slots: { A: { locked: true }, B: { locked: true } } }), production());
    expect(both.status).toBe('no-solution');
    // C alone is still free to wait; none of its 45 starts helps.
    expect(both.search).toMatchObject({ evaluated: 45, visited: 45, levelsCompleted: 44, gridPoints: 45, latticeSteps: 44 });
  });

  it('a start-order rule is a hard constraint', () => {
    // B no later than A: only the plan that waits on A satisfies it.
    const bFirst = optimizeStartDelays(crossing({ startNoLaterThan: [['B', 'A']] }), production());
    expectDelaysEqual(delaysOf(bFirst.solutions), [[1.5, 0, 0]]);
    // Every vector with kB > kA over levels 0..6 is skipped unseen:
    // Σ (T_L − (⌊L/2⌋ + 1)) / 2 = 0 + 1 + 2 + 4 + 6 + 9 + 12.
    expect(bFirst.search.skipped).toBe(34);
    expect(bFirst.search.visited).toBe(84);
    expect(bFirst.search.evaluated).toBe(50);
    // Contradictory rules: nothing on the lattice can satisfy both.
    const impossible = optimizeStartDelays(crossing({ startNoLaterThan: [['A', 'B'], ['B', 'A']] }), production());
    expect(impossible.status).toBe('no-solution');
    expect(impossible.exhaustive).toBe(true);
    // A clear plan that violates the rule is not kept as is.
    const picks = [pick('A', A2, 1), pick('B', B3), pick('C', C2)];
    const late = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, startNoLaterThan: [['A', 'B']] }, production());
    expect(late.baseline.assessment.status).toBe('clear');
    expect(late.baseline.feasible).toBe(false);
    expect(late.stopReason).toBe('optimal-found');
    expectDelaysEqual(delaysOf(late.solutions), [[1, 1, 0]]);
  });

  it('holds the deadline exactly: a finish at the deadline passes, one step more does not', () => {
    const at = optimizeStartDelays(crossing({ deadlineS: 7.5 }), production());
    expectDelaysEqual(delaysOf(at.solutions), [[0, 1.5, 0]]);
    expect(at.solutions[0]!.finishS).toBe(7.5);
    expect(at.search.stepsPerSlot).toEqual([{ slotId: 'A', maxSteps: 6 }, { slotId: 'B', maxSteps: 6 }, { slotId: 'C', maxSteps: 14 }]);
    // 7.4: neither car may wait the 1.5 s the crossing needs.
    const under = optimizeStartDelays(crossing({ deadlineS: 7.4 }), production());
    expect(under.status).toBe('no-solution');
    expect(under.exhaustive).toBe(true);
    expect(under.search).toMatchObject({ gridPoints: 6 * 6 * 14, evaluated: 504 });
    // A car that already finishes after the deadline can never make it.
    const hopeless = optimizeStartDelays(crossing({ deadlineS: 5 }), production());
    expect(hopeless.status).toBe('no-solution');
    expect(hopeless.exhaustive).toBe(true);
    expect(hopeless.issues).toEqual(['deadline-infeasible:A', 'deadline-infeasible:B', 'no-lattice-point-meets-the-deadline']);
    expect(hopeless.search.evaluated).toBe(1);
    // The evaluator's own deadline applies as well (here the optimizer is
    // only told a per-slot range).
    const both = optimizeStartDelays(crossing({ deadlineS: undefined, slots: { A: { maxAddedWaitS: 2 }, B: { maxAddedWaitS: 2 }, C: { maxAddedWaitS: 2 } } }),
      production({ deadlineS: 7.4 }));
    expect(both.status).toBe('no-solution');
    expect(both.search.evaluated).toBe(729);
  });

  it('respects the total-wait cap and per-slot ranges', () => {
    const capped = optimizeStartDelays(crossing({ maxTotalWaitS: 1.25 }), production());
    expect(capped.status).toBe('no-solution');
    expect(capped.search).toMatchObject({ levelCap: 5, evaluated: 56 });
    const enough = optimizeStartDelays(crossing({ maxTotalWaitS: 1.5 }), production());
    expectDelaysEqual(delaysOf(enough.solutions), [[0, 1.5, 0]]);
    // B may wait at most 1.0 s: A has to take the wait.
    const ranged = optimizeStartDelays(crossing({ slots: { B: { maxAddedWaitS: 1 } } }), production());
    expectDelaysEqual(delaysOf(ranged.solutions), [[1.5, 0, 0]]);
    // Absolute bound, off the lattice: 2.6 s allows floor(2.6 / 0.25) = 10 steps.
    const absolute = optimizeStartDelays(crossing({ slots: { B: { maxDelayS: 2.6 } } }), production());
    expect(absolute.search.stepsPerSlot![1]).toEqual({ slotId: 'B', maxSteps: 10 });
    // Neither car may wait enough: no solution.
    const tight = optimizeStartDelays(crossing({ slots: { A: { maxAddedWaitS: 1 }, B: { maxAddedWaitS: 1 } } }), production());
    expect(tight.status).toBe('no-solution');
    expect(tight.search.gridPoints).toBe(5 * 5 * 45);
  });

  it('works from arbitrary current starts, on the lattice anchored there', () => {
    const picks = [pick('A', A1, 0.37), pick('B', B1), pick('C', C1)];
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, production());
    // The bumpers touch at |Δstart| = 1.35 s. A needs +0.98 s → 4 steps
    // (1.37, 0.02 s of paper clearance); B would need +1.88 s → 8 steps.
    expectDelaysEqual(delaysOf(result.solutions), [[1.37, 0, 0]]);
    expect(result.solutions[0]).toMatchObject({ totalAddedWaitS: 1, maxAddedWaitS: 1, levelSteps: 4, finishS: 7.37 });
    expect(result.solutions[0]!.starts[0]!.addedWaitS).toBeCloseTo(1, 9);
    expect(result.search.evaluated).toBe(35); // levels 0..4
  });

  it('a parked composition blocks the lane, and the cheapest fix is to let it arrive later', () => {
    // P drives (2,4)→(6,4) in 2 s, waits 3 s parked at (6,4), then drives on.
    // Q crosses x = 6 at (6,4) at t = 1.5 s and meets P arriving there.
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const options = [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }, { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 }];
    const parked = robot(leg1, 0, {
      routeOptions: options,
      sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 0 }, { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 }] },
    });
    const picks = [{ slotId: 'P', routeId: 'legs', robot: parked }, pick('Q', line('Q', [6, 1], [6, 7], 3))];
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, production());
    expect(result.baseline.assessment.status).toBe('conflict');
    expectDelaysEqual(delaysOf(result.solutions), [[0.5, 0]]);
    expect(result.search.evaluated).toBe(6);
    const rebuilt = result.solutions[0]!;
    expect(rebuilt.finishS).toBe(7); // 0.5 + 2 + 3 + 1.5
    // The later wait, the playS cut and the route references ride along.
    const again = withStartDelay(parked, 0.5);
    expect(again.startDelayS).toBe(0.5);
    expect(again.sequence!.segments).toEqual([
      { id: 'p1', routeId: 'leg1', waitBeforeS: 0.5 },
      { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 },
    ]);
    expect(activeEndT(again)).toBe(7);
  });

  it('treats an obstacle hit as hard, and follows the construction variant', () => {
    const field = fieldById('reefscape-2025');
    const parkedAtCoral = route('parked', [[0, 1.201, 1.08, Math.PI / 2], [3, 1.201, 1.08, Math.PI / 2]]);
    const picks = [pick('A', parkedAtCoral)];
    const welded = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, createCandidateEvaluator({ field, fieldVariant: 'welded', toleranceS: 0, deadlineS: 15 }));
    expect(welded.baseline.assessment).toMatchObject({ status: 'conflict', obstacleHits: 1 });
    // A stationary robot hits the hull at every start delay.
    expect(welded.status).toBe('no-solution');
    expect(welded.exhaustive).toBe(true);
    expect(welded.search.evaluated).toBe(49); // 3 s route in a 15 s stage: 48 steps + the current start
    const andymark = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, createCandidateEvaluator({ field, fieldVariant: 'andymark', toleranceS: 0, deadlineS: 15 }));
    expect(andymark.stopReason).toBe('baseline-kept');
  });

  it('only delays the alliance asked for; opponents stay where they are', () => {
    const picks = [pick('A', A1), pick('B', B1), pick('X', C2, 0, { teamAlliance: 'red' })];
    const ambiguous = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, production());
    expect(ambiguous.status).toBe('invalid-input');
    expect(ambiguous.issues).toEqual(['alliance-ambiguous']);
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, alliance: 'blue' }, production());
    expectDelaysEqual(delaysOf(result.solutions), [[0, 1.5, 0]]);
    expect(result.search.opponentSlotIds).toEqual(['X']);
    expect(result.search.stepsPerSlot![2]).toEqual({ slotId: 'X', maxSteps: 0 });
    // Asking for the opponents' delays instead leaves the blue cars alone —
    // and cannot resolve a blue-on-blue crossing.
    const red = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, alliance: 'red' }, production());
    expect(red.solutions).toEqual([]);
    expect(red.stopReason).toBe('no-solution');
    expect(red.search.opponentSlotIds).toEqual(['A', 'B']);
    expect(red.search.stepsPerSlot!.map((entry) => entry.maxSteps)).toEqual([0, 0, 44]);
  });
});

/* ------------------------------------------------------------------ */
/* No solution, ties, truncation, cancellation                         */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: stopping honestly', () => {
  it('proves no-solution only after exploring the whole lattice', () => {
    const picks = [pick('A', A1), pick('B', B1)];
    const result = optimizeStartDelays({ picks, stepS: 0.25, slots: { A: { maxAddedWaitS: 1 }, B: { maxAddedWaitS: 1 } } }, production());
    expect(result.status).toBe('no-solution');
    expect(result.stopReason).toBe('no-solution');
    expect(result.exhaustive).toBe(true);
    expect(result.solutions).toEqual([]);
    expect(result.search).toMatchObject({ gridPoints: 25, visited: 25, evaluated: 25, levelsCompleted: 8 });
    expect(result.search.assessments).toEqual({ clear: 0, conflict: 25, unknown: 0, invalid: 0 });
    const naive = naiveSearch(picks, { stepS: 0.25, maxAddedWaitS: 2, maxCount: 1 }, production());
    expect(naive).toEqual([[0, 1.5]]);
  });

  it('resolves a tie between equal-cost plans by the stable slot order', () => {
    const two = [pick('A', A1), pick('B', B1)];
    const single = optimizeStartDelays({ picks: two, stepS: 0.25, deadlineS: 15 }, production());
    expectDelaysEqual(delaysOf(single.solutions), [[0, 1.5]]);
    const both = optimizeStartDelays({ picks: two, stepS: 0.25, deadlineS: 15, maxCount: 2 }, production());
    expectDelaysEqual(delaysOf(both.solutions), [[0, 1.5], [1.5, 0]]);
    expect(both.solutions.map((solution) => [solution.totalAddedWaitS, solution.maxAddedWaitS, solution.finishS])).toEqual([[1.5, 1.5, 7.5], [1.5, 1.5, 7.5]]);
    // Swapping the slot order swaps the winner — the tie-break is positional
    // (the later slot waits). Starts are listed in pick order [B, A].
    const swapped = optimizeStartDelays({ picks: [two[1]!, two[0]!], stepS: 0.25, deadlineS: 15 }, production());
    expectDelaysEqual(delaysOf(swapped.solutions), [[0, 1.5]]);
    expect(swapped.solutions[0]!.delays).toEqual({ B: 0, A: 1.5 });
  });

  it('reports a budget cut for what it is and never calls a partial result optimal', () => {
    // 10 evaluations reach the end of level 2; level 3 is cut at its first vector.
    const early = optimizeStartDelays(crossing({ budget: { maxEvaluations: 10 } }), production());
    expect(early.status).toBe('truncated');
    expect(early.stopReason).toBe('budget-exhausted');
    expect(early.exhaustive).toBe(false);
    expect(early.solutions).toEqual([]);
    // The 11th vector is visited and then refused an evaluation.
    expect(early.search).toMatchObject({ evaluated: 10, visited: 11, levelsCompleted: 2 });
    // 63 evaluations reach (0,6,0) inside level 6: one solution, level incomplete.
    const partial = optimizeStartDelays(crossing({ budget: { maxEvaluations: 63 } }), production());
    expect(partial.status).toBe('truncated');
    expect(partial.exhaustive).toBe(false);
    expectDelaysEqual(delaysOf(partial.solutions), [[0, 1.5, 0]]);
    expect(partial.solutions[0]!.optimal).toBe(false);
    expect(partial.search).toMatchObject({ evaluated: 63, levelsCompleted: 5 });
    // The visited budget truncates the same way, deterministically.
    const visited = optimizeStartDelays(crossing({ budget: { maxVisited: 20 } }), production());
    expect(visited).toMatchObject({ status: 'truncated', stopReason: 'budget-exhausted', exhaustive: false });
    expect(visited.search).toMatchObject({ visited: 20, evaluated: 20, levelsCompleted: 3 });
    // A solution from a COMPLETED level stays optimal even if a later level
    // (searched for more alternatives) is cut.
    const two = [pick('A', A1), pick('B', B2)];
    const mixed = optimizeStartDelays({ picks: two, stepS: 0.25, deadlineS: 15, maxCount: 2, budget: { maxEvaluations: 7 } },
      fakeEvaluate(two, 0.25, (k) => k[0] === 1 && k[1] === 0));
    expect(mixed.status).toBe('truncated');
    expectDelaysEqual(delaysOf(mixed.solutions), [[0.25, 0]]);
    expect(mixed.solutions[0]!.optimal).toBe(true);
  });

  it('stops on cancellation and reports it, keeping what it had', () => {
    const signal = { aborted: false };
    let calls = 0;
    const evaluate = production();
    const cancelling: DelayEvaluate = (candidates) => {
      const assessment = evaluate(candidates);
      calls += 1;
      if (calls === 5) signal.aborted = true;
      return assessment;
    };
    const result = optimizeStartDelays(crossing({ signal }), cancelling);
    expect(result.status).toBe('cancelled');
    expect(result.stopReason).toBe('cancelled');
    expect(result.exhaustive).toBe(false);
    expect(result.solutions).toEqual([]);
    expect(result.search).toMatchObject({ evaluated: 5, visited: 5, levelsCompleted: 1 });
    // Already aborted before the search: nothing but the baseline.
    const pre = optimizeStartDelays(crossing({ signal: { aborted: true } }), production());
    expect(pre.status).toBe('cancelled');
    expect(pre.search.evaluated).toBe(1);
    expect(pre.baseline.assessment.status).toBe('conflict');
  });

  it('refuses an oversized lattice before searching', () => {
    const result = optimizeStartDelays({
      picks: CROSSING, stepS: 0.01,
      slots: { A: { maxAddedWaitS: 30 }, B: { maxAddedWaitS: 30 }, C: { maxAddedWaitS: 30 } },
    }, production());
    expect(result.search.stepsPerSlot!.every((entry) => entry.maxSteps === 3000)).toBe(true);
    expect(result.status).toBe('invalid-input');
    expect(result.stopReason).toBe('grid-too-large');
    expect(result.exhaustive).toBe(false);
    expect(result.issues).toEqual(['grid-too-large:9000']);
    expect(result.search.gridPoints).toBe(Number.POSITIVE_INFINITY);
    // The same lattice under the default cap of one million is fine.
    const fine = optimizeStartDelays({
      picks: CROSSING, stepS: 0.25,
      slots: { A: { maxAddedWaitS: 3 }, B: { maxAddedWaitS: 3 }, C: { maxAddedWaitS: 3 } },
    }, production());
    expect(fine.search.gridPoints).toBe(13 ** 3);
    // Saturating arithmetic: the product never wraps to a small number.
    const huge = optimizeStartDelays({
      picks: CROSSING, stepS: 0.001,
      slots: { A: { maxAddedWaitS: 1000 }, B: { maxAddedWaitS: 1000 }, C: { maxAddedWaitS: 1000 } },
    }, production());
    expect(huge.stopReason).toBe('grid-too-large');
    expect(Number.isFinite(huge.search.gridPoints)).toBe(false);
  });

  it('refuses invalid input with a reason', () => {
    const evaluate = production();
    const run = (over: Partial<OptimizeStartDelaysInput> & { picks?: unknown }) =>
      optimizeStartDelays({ picks: CROSSING, stepS: 0.25, ...over } as OptimizeStartDelaysInput, evaluate);
    expect(run({}).issues).toEqual(['unbounded-range:A', 'unbounded-range:B', 'unbounded-range:C']);
    const refused = (over: Partial<OptimizeStartDelaysInput> & { picks?: unknown }, issue: string): void => {
      const result = run(over);
      expect(result.status, issue).toBe('invalid-input');
      expect(result.stopReason, issue).toBe('invalid-input');
      expect(result.exhaustive, issue).toBe(false);
      expect(result.issues, issue).toContain(issue);
      expect(result.solutions, issue).toEqual([]);
    };
    refused({ picks: [] }, 'picks-missing');
    refused({ picks: [CROSSING[0]!, CROSSING[0]!] }, 'duplicate-slot:A');
    refused({ picks: [CROSSING[0]!, {} as DelayPickedRoute] }, 'invalid-pick:1');
    refused({ stepS: 0 }, 'step-invalid');
    refused({ stepS: Number.NaN }, 'step-invalid');
    refused({ stepS: -0.25 }, 'step-invalid');
    refused({ stepS: 1e-9 }, 'step-too-small');
    refused({ slots: { Z: { locked: true } } }, 'unknown-slot-rule:Z');
    refused({ slots: { A: { maxDelayS: -1 } } }, 'slot-rules-invalid:A');
    refused({ picks: [pick('A', A1, 1), CROSSING[1]!, CROSSING[2]!], slots: { A: { maxDelayS: 0.5 } } }, 'max-below-current:A');
    refused({ prioritySlotIds: ['Z'] }, 'unknown-priority-slot:Z');
    refused({ startNoLaterThan: [['A', 'Z']] }, 'bad-order-constraint:0');
    refused({ startNoLaterThan: [['A', 'A']] }, 'bad-order-constraint:0');
    refused({ deadlineS: Number.NaN }, 'deadline-invalid');
    refused({ maxTotalWaitS: -1 }, 'max-total-wait-invalid');
    refused({ maxCount: 0 }, 'max-count-invalid');
    refused({ maxCount: 1.5 }, 'max-count-invalid');
    refused({ budget: { maxEvaluations: 0 } as DelaySearchBudget }, 'budget-invalid');
    refused({ maxGridPoints: 0 }, 'max-grid-points-invalid');
    refused({ signal: {} as unknown as { aborted: boolean } }, 'signal-invalid');
    refused({ signal: { aborted: 'no' } as unknown as { aborted: boolean } }, 'signal-invalid');
    // Nothing bounds the lattice.
    refused({}, 'unbounded-range:A');
    // The evaluator is missing.
    const missing = optimizeStartDelays({ picks: CROSSING, stepS: 0.25, deadlineS: 15 }, undefined as unknown as DelayEvaluate);
    expect(missing.issues).toContain('evaluate-missing');
  });

  it('hands back an unevaluable baseline instead of searching it', () => {
    const invalid = optimizeStartDelays({ picks: [pick('A', A1), pick('B', { ...B1, samples: [{ ...B1.samples[0]!, y: Number.NaN }, B1.samples[1]!] })], stepS: 0.25, deadlineS: 15 }, production());
    expect(invalid.status).toBe('invalid-input');
    expect(invalid.issues[0]).toBe('baseline-invalid');
    expect(invalid.issues).toContain('non-finite-sample:B');
    expect(invalid.search.evaluated).toBe(1);
    const unknown = optimizeStartDelays({ picks: [pick('A', A1), pick('B', B1), pick('C', C1, 0, { visible: false })], stepS: 0.25, deadlineS: 15 }, production());
    expect(unknown.status).toBe('invalid-input');
    expect(unknown.issues[0]).toBe('baseline-unknown');
    expect(unknown.issues).toContain('invisible-slot:C');
  });
});

/* ------------------------------------------------------------------ */
/* Purity and determinism                                              */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: purity', () => {
  it('never modifies its input, and repeats identically', () => {
    const picks = [pick('A', A1, 0.37), pick('B', B1), pick('C', C1, 0.1)];
    const snapshot = structuredClone(picks);
    const evaluate = production({ toleranceS: 0.2 });
    const first = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, maxCount: 2 }, evaluate);
    const second = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15, maxCount: 2 }, evaluate);
    expect(second).toEqual(first);
    expect(picks).toEqual(snapshot);
    // Solutions are fresh objects over the untouched input.
    const rebuilt = withStartDelay(picks[0]!.robot, 2);
    expect(rebuilt).not.toBe(picks[0]!.robot);
    expect(picks[0]!.robot.startDelayS).toBe(0.37);
    // No wall-clock anywhere in the result.
    expect(JSON.stringify(first)).not.toMatch(/Date|elapsed|ms"/);
  });

  it('spends evaluations in a deterministic order regardless of the evaluator', () => {
    const seen: string[] = [];
    const two = [pick('A', A1), pick('B', B1)];
    optimizeStartDelays({ picks: two, stepS: 0.25, deadlineS: 15, budget: { maxEvaluations: 8 } }, fakeEvaluate(two, 0.25, () => false, (k) => seen.push(k.join(','))));
    // Levels deepen by total wait; inside a level the vectors come in
    // lexicographic order (the first slot varies slowest).
    expect(seen).toEqual(['0,0', '0,1', '1,0', '0,2', '1,1', '2,0', '0,3', '1,2']);
  });
});

/* ------------------------------------------------------------------ */
/* Integration example for task 13: a route search over the joint sample */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: use with a route search (task 13 contract)', () => {
  it('a minimal enumerator over A × B × C routes takes the same Evaluate', () => {
    const library: Record<string, Trajectory[]> = { A: [A1, A2, A3, A4], B: [B1, B2, B3, B4, B5], C: [C1, C2, C3] };
    const evaluate = production({ toleranceS: 0.1, expectedSlotIds: ['A', 'B', 'C'] });
    let evaluations = 0;
    const clear: Array<{ routeIds: string[]; assessment: DelayAssessment }> = [];
    for (const a of library.A!) for (const b of library.B!) for (const c of library.C!) {
      const picks = [pick('A', a), pick('B', b), pick('C', c)];
      const assessment = evaluate(picks);
      evaluations += 1;
      if (assessment.status === 'clear') clear.push({ routeIds: [a.id, b.id, c.id], assessment });
    }
    expect(evaluations).toBe(4 * 5 * 3);
    expect(evaluate([pick('A', A1), pick('B', B1), pick('C', C1)])).toMatchObject({ status: 'conflict', plannedPairs: 1 });
    // The known-disjoint trio is among the clear combinations.
    expect(clear.map((entry) => entry.routeIds.join('/'))).toContain('A2/B3/C2');
    // Every clear combination stays clear when its (zero) delays are replayed.
    for (const entry of clear) {
      const picks = entry.routeIds.map((routeId, index) => pick(['A', 'B', 'C'][index]!, library[['A', 'B', 'C'][index]!]!.find((candidate) => candidate.id === routeId)!));
      expect(evaluate(picks).status, entry.routeIds.join('/')).toBe('clear');
    }
    // The expected-slot guard: a two-car enumeration is never "clear".
    expect(evaluate([pick('A', A2), pick('B', B3)])).toMatchObject({ status: 'unknown', reasons: ['missing-slot:C'] });
  });

  it('combines: the route search picks the routes, the delay search times them', () => {
    // Nothing in the library is disjoint from everything else at zero delay
    // for this slot; the delay optimiser makes the chosen trio work.
    const evaluate = production({ toleranceS: 0.1 });
    const result = optimizeStartDelays(crossing({ maxCount: 2 }), evaluate);
    expect(result.status).toBe('solved');
    expect(result.solutions.length).toBeGreaterThan(0);
    expect(result.solutions[0]!.assessment).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0 });
    // …and the recommended delays replay to the same clear assessment.
    const replay = evaluate(result.solutions[0]!.starts.map((start) => ({
      slotId: start.slotId, routeId: start.routeId,
      robot: withStartDelay(CROSSING.find((entry) => entry.slotId === start.slotId)!.robot, start.delayS),
    })));
    expect(replay.status).toBe('clear');
  });
});

/* ------------------------------------------------------------------ */
/* Cost of a three-car search (logged, not asserted)                   */
/* ------------------------------------------------------------------ */

describe('optimizeStartDelays: three-car cost', () => {
  it('logs evaluations and wall time for the joint sample', () => {
    const cases: Array<[string, DelayEvaluatorContext, OptimizeStartDelaysInput]> = [
      ['paper, 1.5 s fix', { field: FIELD, fieldVariant: 'welded', toleranceS: 0, deadlineS: 15 }, crossing()],
      ['tolerance 0.3, 2.0 s fix', { field: FIELD, fieldVariant: 'welded', toleranceS: 0.3, deadlineS: 15 }, crossing()],
      ['no solution, 125-point grid', { field: FIELD, fieldVariant: 'welded', toleranceS: 0.3, deadlineS: 15 }, {
        picks: CROSSING, stepS: 0.25, deadlineS: 15, slots: { A: { maxAddedWaitS: 1 }, B: { maxAddedWaitS: 1 }, C: { maxAddedWaitS: 1 } },
      }],
    ];
    for (const [label, context, input] of cases) {
      const evaluate = createCandidateEvaluator(context);
      const started = performance.now();
      const result = optimizeStartDelays(input, evaluate);
      const elapsed = performance.now() - started;
      const perEvaluation = elapsed / result.search.evaluated;
      console.log(`[start-delay] ${label}: evaluated ${result.search.evaluated}, visited ${result.search.visited}, ${elapsed.toFixed(1)} ms total, ${perEvaluation.toFixed(3)} ms/evaluation, status ${result.status}`);
      expect(result.search.evaluated).toBeGreaterThan(0);
    }
  });
});
