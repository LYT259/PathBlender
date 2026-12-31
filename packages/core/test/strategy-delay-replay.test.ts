/**
 * Replaying a recommendation: the rebuilt session, run through the same
 * detectors App.tsx runs, agrees with the assessment the optimiser relied
 * on — before and after a session-file round trip (phase-2 task 12).
 *
 * App.tsx checks its visible set with
 *   detectCollisions(visible, { toleranceS }) / detectFieldBounds(visible, field)
 *   / detectObstacleCollisions(visible, obstaclesForField(field, variant)),
 * on robots that already went through the alliance view and the season
 * geometry. Everything here is authored in the blue frame with file
 * geometry, so that derivation is the identity and the core detectors are
 * the app's own numbers.
 */
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  deserializeSession,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  fieldById,
  hasEmptyArrangement,
  makeCustomField,
  makeSession,
  obstaclesForField,
  resolveSequence,
  serializeSession,
} from '../src';
import type { FieldPackage, SessionTrajectory, Trajectory, TrajectorySample } from '../src';
import { optimizeStartDelays } from '../src/strategy/start-delay';
import type { DelayPickedRoute } from '../src/strategy/delay-contract';
import { createCandidateEvaluator } from '../src/strategy/candidate-evaluator';
import type { DelayEvaluatorContext } from '../src/strategy/candidate-evaluator';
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

const A1 = line('A1', [2, 4], [14, 4], 6);
const B1 = line('B1', [8, 1], [8, 7], 6);
const C1 = line('C1', [1, 7], [5, 7], 4);
const CROSSING = [pick('A', A1), pick('B', B1), pick('C', C1)];

/** The three checks App.tsx runs on its visible set, verbatim. */
function appChecks(robots: readonly SessionTrajectory[], field: FieldPackage, fieldVariant: 'welded' | 'andymark', toleranceS: number) {
  const visible = robots.filter((entry) => entry.visible && !hasEmptyArrangement(entry));
  return {
    conflicts: detectCollisions(visible, { toleranceS: toleranceS > 0 ? toleranceS : undefined }),
    bounds: detectFieldBounds(visible, field),
    obstacleHits: detectObstacleCollisions(visible, obstaclesForField(field, fieldVariant)),
  };
}

const conditions = (over: Partial<DelayEvaluatorContext> = {}): DelayEvaluatorContext =>
  ({ field: FIELD, fieldVariant: 'welded', toleranceS: 0, deadlineS: 15, ...over }) as DelayEvaluatorContext;

/* ------------------------------------------------------------------ */
/* Applying a delay                                                    */
/* ------------------------------------------------------------------ */

describe('start-delay replay: applying a delay', () => {
  it('copies a legacy robot and syncs a composition with its first wait', () => {
    const legacy = robot(A1, 0.5);
    const moved = withStartDelay(legacy, 2.25);
    expect(moved).not.toBe(legacy);
    expect(moved.startDelayS).toBe(2.25);
    expect(moved.trajectory).toBe(legacy.trajectory); // samples are shared, never copied or touched
    expect(legacy.startDelayS).toBe(0.5);

    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const options = [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }, { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 }];
    const composed = robot(leg1, 0.5, {
      routeOptions: options,
      sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 0.5 }, { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 }] },
    });
    const delayed = withStartDelay(composed, 1.75);
    // Both delay-bearing records say the same thing, as every writer in the
    // session layer does.
    expect(delayed.startDelayS).toBe(1.75);
    expect(delayed.sequence!.segments).toEqual([
      { id: 'p1', routeId: 'leg1', waitBeforeS: 1.75 },
      { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 },
    ]);
    expect(delayed.routeOptions).toBe(options);
    expect(delayed.trajectory).toBe(composed.trajectory);
    // The input is untouched.
    expect(composed.sequence!.segments[0]!.waitBeforeS).toBe(0.5);
    expect(composed.startDelayS).toBe(0.5);
    // An explicitly empty arrangement stays empty.
    const empty = withStartDelay(robot(leg1, 0, { sequence: { segments: [] } }), 1);
    expect(empty).toMatchObject({ startDelayS: 1, sequence: { segments: [] } });
    expect(hasEmptyArrangement(empty)).toBe(true);
  });

  it('refuses delays that are not finite non-negative seconds', () => {
    for (const bad of [-0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => withStartDelay(robot(A1), bad)).toThrow(RangeError);
    }
    expect(() => rebuildPicksWithDelays(CROSSING, new Map([['Z', 1]]))).toThrow(RangeError);
  });

  it('reads the start and the span the way core does', () => {
    expect(currentStartDelayS(robot(A1, 0.75))).toBe(0.75);
    expect(activeSpanS(robot(A1, 0.75))).toBe(6);
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const options = [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }, { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 }];
    const composed = robot(leg1, 0.5, {
      routeOptions: options,
      sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 0.5 }, { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 }] },
    });
    expect(currentStartDelayS(composed)).toBe(0.5); // the first wait, not startDelayS alone
    expect(activeSpanS(composed)).toBe(6.5); // 2 + 3 + 1.5
    // The span is a translation invariant: finish = start + span at any delay.
    for (const delayS of [0, 0.25, 1.75, 7.5]) {
      const moved = withStartDelay(composed, delayS);
      expect(currentStartDelayS(moved)).toBe(delayS);
      expect(activeSpanS(moved)).toBe(6.5);
      expect(activeEndT(moved)).toBe(delayS + 6.5);
      expect(resolveSequence(moved)!.map((segment) => [segment.startS, segment.endS])).toEqual([
        [delayS, delayS + 2],
        [delayS + 5, delayS + 6.5],
      ]);
    }
  });

  it('rebuilds picks and session robots in slot order, leaving the input alone', () => {
    const snapshot = structuredClone(CROSSING);
    const delays = new Map<string, number>([['B', 1.5]]);
    const picks = rebuildPicksWithDelays(CROSSING, delays);
    const robots = rebuildSessionRobots(CROSSING, delays);
    expect(picks.map((entry) => [entry.slotId, entry.routeId, entry.robot.startDelayS])).toEqual([['A', 'A1', 0], ['B', 'B1', 1.5], ['C', 'C1', 0]]);
    expect(robots.map((entry) => entry.startDelayS)).toEqual([0, 1.5, 0]);
    expect(picks[1]!.robot).not.toBe(CROSSING[1]!.robot);
    expect(robots.every((entry) => !CROSSING.some((original) => original.robot === entry))).toBe(true);
    expect(CROSSING).toEqual(snapshot);
  });
});

/* ------------------------------------------------------------------ */
/* The recommendation, replayed and re-checked                         */
/* ------------------------------------------------------------------ */

describe('start-delay replay: re-checked by the original detectors', () => {
  it.each([
    ['paper timeline', conditions()],
    ['0.3 s tolerance', conditions({ toleranceS: 0.3 })],
  ])('%s: the rebuilt session is clear for the app and the baseline is not', (_label, context) => {
    const toleranceS = context.toleranceS;
    const evaluate = createCandidateEvaluator(context);
    const result = optimizeStartDelays({ picks: CROSSING, stepS: 0.25, deadlineS: 15, maxCount: 3 }, evaluate);
    expect(result.status).toBe('solved');
    // Baseline, as the app sees it.
    const before = appChecks(CROSSING.map((entry) => entry.robot), FIELD, 'welded', toleranceS);
    expect(before.conflicts.length).toBeGreaterThan(0);
    expect(before.conflicts.some((hit) => hit.kind === 'planned')).toBe(true);
    // Every recommended plan, rebuilt into concrete robots.
    for (const solution of result.solutions) {
      const robots = rebuildSessionRobots(CROSSING, new Map(solution.starts.map((start) => [start.slotId, start.delayS])));
      const after = appChecks(robots, FIELD, 'welded', toleranceS);
      expect(after.conflicts).toEqual([]);
      expect(after.bounds).toEqual([]);
      expect(after.obstacleHits).toEqual([]);
      expect(evaluate.detail(rebuildPicksWithDelays(CROSSING, new Map(solution.starts.map((start) => [start.slotId, start.delayS])))))
        .toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: solution.finishS });
    }
  });

  it('agrees with the raw detectors on every count, conflicts included', () => {
    // Delay vectors that hit each detector at least once.
    const runaway = line('runaway', [2, 4], [17, 4], 7.5); // leaves the far wall
    const atCoral = route('parked', [[0, 1.201, 1.08, Math.PI / 2], [3, 1.201, 1.08, Math.PI / 2]]); // the 2025 variant-flip pose
    const vectors: Array<{ picks: readonly DelayPickedRoute[]; field: FieldPackage; fieldVariant: 'welded' | 'andymark' }> = [
      { picks: CROSSING, field: FIELD, fieldVariant: 'welded' },
      { picks: [pick('A', runaway), pick('B', B1)], field: FIELD, fieldVariant: 'welded' },
      { picks: [pick('A', atCoral)], field: fieldById('reefscape-2025'), fieldVariant: 'welded' },
      { picks: [pick('A', atCoral)], field: fieldById('reefscape-2025'), fieldVariant: 'andymark' },
    ];
    // Sanity: the four cases really do exercise every detector.
    expect(appChecks([pick('A', runaway).robot], FIELD, 'welded', 0).bounds.length).toBeGreaterThan(0);
    expect(appChecks([pick('A', atCoral).robot], fieldById('reefscape-2025'), 'welded', 0).obstacleHits.length).toBeGreaterThan(0);
    expect(appChecks([pick('A', atCoral).robot], fieldById('reefscape-2025'), 'andymark', 0).obstacleHits).toEqual([]);
    for (const { picks, field, fieldVariant } of vectors) {
      const evaluate = createCandidateEvaluator(conditions({ field, fieldVariant, toleranceS: 0.2 }));
      for (const added of [0, 0.25, 0.5, 1.75, 3]) {
        const moved = rebuildPicksWithDelays(picks, new Map(picks.map((entry) => [entry.slotId, currentStartDelayS(entry.robot) + added])));
        const detail = evaluate.detail(moved);
        const raw = appChecks(moved.map((entry) => entry.robot), field, fieldVariant, 0.2);
        expect(detail.conflicts, `${field.id}/${fieldVariant}/+${added}`).toEqual(raw.conflicts);
        expect(detail.bounds, `${field.id}/${fieldVariant}/+${added}`).toEqual(raw.bounds);
        expect(detail.obstacleIntervals, `${field.id}/${fieldVariant}/+${added}`).toEqual(raw.obstacleHits);
        const keyOf = (hit: { aId: string; bId: string }): string => [hit.aId, hit.bId].sort().join('|');
        const planned = new Set(raw.conflicts.filter((hit) => hit.kind === 'planned').map(keyOf));
        const toleranceOnly = new Set(raw.conflicts.filter((hit) => hit.kind === 'tolerance').map(keyOf));
        for (const key of planned) toleranceOnly.delete(key); // a planned pair is never also tolerance-only
        expect(detail.plannedPairs, `${field.id}/${fieldVariant}/+${added}`).toBe(planned.size);
        expect(detail.tolerancePairs, `${field.id}/${fieldVariant}/+${added}`).toBe(toleranceOnly.size);
        expect(detail.boundsHits).toBe(raw.bounds.length);
        expect(detail.obstacleHits).toBe(raw.obstacleHits.length);
        expect(detail.status).toBe(raw.conflicts.length + raw.bounds.length + raw.obstacleHits.length === 0 ? 'clear' : 'conflict');
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* Through a session file                                              */
/* ------------------------------------------------------------------ */

describe('start-delay replay: through a session file', () => {
  const roundTrip = (robots: readonly SessionTrajectory[], toleranceS: number) =>
    deserializeSession(serializeSession([...robots], FIELD.id, FIELD, { checkConditions: { toleranceS, fieldVariant: 'welded' } }));

  it('keeps the recommended delays and the check conditions', () => {
    const evaluate = createCandidateEvaluator(conditions({ toleranceS: 0.3 }));
    const result = optimizeStartDelays({ picks: CROSSING, stepS: 0.25, deadlineS: 15 }, evaluate);
    const robots = rebuildSessionRobots(CROSSING, new Map(result.solutions[0]!.starts.map((start) => [start.slotId, start.delayS])));
    const restored = roundTrip(robots, 0.3);
    expect(restored.checks).toEqual({ toleranceS: 0.3, fieldVariant: 'welded', issues: [] });
    expect(restored.robots.map((entry) => [entry.trajectory.id, entry.startDelayS])).toEqual(robots.map((entry) => [entry.trajectory.id, entry.startDelayS]));
    expect(restored.robots.map((entry) => entry.startDelayS)).toEqual([0, 2, 0]);
    // Same conflicts as before the round trip — none.
    const before = appChecks(robots, FIELD, 'welded', 0.3);
    const after = appChecks(restored.robots, FIELD, 'welded', 0.3);
    expect(after).toEqual(before);
    expect(after.conflicts).toEqual([]);
    // And the same assessment through the evaluator.
    const picks = restored.robots.map((entry, index) => ({ slotId: CROSSING[index]!.slotId, routeId: CROSSING[index]!.routeId, robot: entry }));
    expect(evaluate(picks)).toMatchObject({ status: 'clear', plannedPairs: 0, tolerancePairs: 0 });
  });

  it('keeps a composition consistent: first wait, later wait, playS and library', () => {
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const leg2 = line('leg2', [6, 4], [10, 4], 2);
    const options = [
      { id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 },
      { id: 'leg2', relPath: 'leg2.traj', trajectory: leg2 },
    ];
    const parked = robot(leg1, 0, {
      routeOptions: options,
      sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 0 }, { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 }] },
    });
    const picks = [{ slotId: 'P', routeId: 'legs', robot: parked }, pick('Q', line('Q', [6, 1], [6, 7], 3))];
    const evaluate = createCandidateEvaluator(conditions());
    const result = optimizeStartDelays({ picks, stepS: 0.25, deadlineS: 15 }, evaluate);
    expect(result.baseline.assessment.status).toBe('conflict');
    const robots = rebuildSessionRobots(picks, new Map(result.solutions[0]!.starts.map((start) => [start.slotId, start.delayS])));
    const restored = roundTrip(robots, 0);
    const composed = restored.robots[0]!;
    expect(composed.startDelayS).toBe(0.5);
    expect(composed.sequence!.segments).toEqual([
      { id: 'p1', routeId: 'leg1', waitBeforeS: 0.5 },
      { id: 'p2', routeId: 'leg2', waitBeforeS: 3, playS: 1.5 },
    ]);
    expect(composed.routeOptions!.map((option) => [option.id, option.relPath])).toEqual([['leg1', 'leg1.traj'], ['leg2', 'leg2.traj']]);
    expect(activeEndT(composed)).toBe(7);
    const after = appChecks(restored.robots, FIELD, 'welded', 0);
    expect(after).toEqual(appChecks(robots, FIELD, 'welded', 0));
    expect(after.conflicts).toEqual([]);
    expect(after.bounds).toEqual([]);
  });

  it('a stored composition whose startDelayS was edited away is re-synced by the loader', () => {
    // The file says startDelayS 0 while the first wait says 1.5. Loading
    // re-syncs the delay from the wait, so a session that reaches the
    // optimiser never carries the two fields out of step — that can only
    // happen to an in-memory object (see the evaluator tests).
    const leg1 = line('leg1', [2, 4], [6, 4], 2);
    const options = [{ id: 'leg1', relPath: 'leg1.traj', trajectory: leg1 }];
    const composed = robot(leg1, 1.5, { routeOptions: options, sequence: { segments: [{ id: 'p1', routeId: 'leg1', waitBeforeS: 1.5 }] } });
    const text = JSON.parse(serializeSession([composed], FIELD.id, FIELD, { checkConditions: { toleranceS: 0, fieldVariant: 'welded' } })) as {
      robots: Array<{ startDelayS: number; sequence: { segments: Array<{ waitBeforeS: number }> } }>;
    };
    expect(text.robots[0]!.startDelayS).toBe(1.5);
    text.robots[0]!.startDelayS = 0;
    const restored = deserializeSession(JSON.stringify(text));
    expect(restored.robots[0]!.startDelayS).toBe(1.5);
    expect(currentStartDelayS(restored.robots[0]!)).toBe(1.5);
    const evaluation = createCandidateEvaluator(conditions()).detail([{ slotId: 'A', routeId: 'legs', robot: restored.robots[0]! }]);
    expect(evaluation.slots[0]!.startS).toBe(1.5);
    expect(evaluation.reasons).toEqual([]);
  });
});
