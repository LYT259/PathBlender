/**
 * Route search cost (Phase 2 · batch 1 · task 13).
 *
 * Measures the search with two evaluators that must be told apart:
 * - a trivial test callback (cost = the search itself: enumeration, records,
 *   ranking, accounting);
 * - an adapter over the real Core detectors (collision, bounds, obstacles,
 *   minimum separation), which is what dominates in production use.
 *
 * The numbers are printed as one JSON line per case for the engineering
 * log. The assertions only guard against regressions by orders of
 * magnitude — absolute timings jitter on shared CI (#444), so the bounds
 * are deliberately loose and nothing here is a pass/fail performance gate.
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  makeSession,
  minimumSeparation,
  type FieldObstacle,
  type FieldPackage,
  type SessionTrajectory,
  type Trajectory,
} from '../src';
import { searchRouteCombinations, type Evaluate, type RouteCandidateOption, type RouteSlotCandidates } from '../src/strategy/route-search';

type XY = readonly [number, number];
interface Lane { from: XY; to: XY; speed: number; delayS: number }

const FIELD: FieldPackage = { id: 'synthetic-route-search', name: 'Synthetic route-search field', year: 2026, autoPeriodS: 15, lengthM: 16.54, widthM: 8.07 };
const OBSTACLE: FieldObstacle = {
  id: 'synthetic-block', name: 'Synthetic block',
  hull: [{ x: 5.5, y: 5.5 }, { x: 6.5, y: 5.5 }, { x: 6.5, y: 6.5 }, { x: 5.5, y: 6.5 }], zMinM: 0, zMaxM: 0.5,
};
const LANES: Record<string, Lane> = {
  A1: { from: [2.27, 4.035], to: [14.27, 4.035], speed: 2, delayS: 0 },
  A2: { from: [2.27, 1.5], to: [14.27, 1.5], speed: 2, delayS: 0 },
  A3: { from: [4, 6], to: [8, 6], speed: 1, delayS: 0 },
  A4: { from: [2.27, 4.035], to: [14.27, 4.035], speed: 2, delayS: 2 },
  B1: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 0 },
  B2: { from: [2, 7.2], to: [6, 7.2], speed: 1, delayS: 0 },
  B3: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 3 },
  B4: { from: [8.27, 1.035], to: [8.27, 7.035], speed: 1, delayS: 1 },
  B5: { from: [8.27, 1.035], to: [8.27, 8.5], speed: 1, delayS: 0 },
  C1: { from: [0.6, 0.6], to: [1.0, 0.6], speed: 0.5, delayS: 0 },
  C2: { from: [15.7, 0.5], to: [15.3, 0.5], speed: 0.5, delayS: 0 },
  C3: { from: [15.9, 2.0], to: [16.9, 2.0], speed: 0.5, delayS: 0 },
};

function laneRoute(routeId: string): Trajectory {
  const lane = LANES[routeId]!;
  const distance = Math.hypot(lane.to[0] - lane.from[0], lane.to[1] - lane.from[1]);
  const durationS = distance / lane.speed;
  const heading = Math.atan2(lane.to[1] - lane.from[1], lane.to[0] - lane.from[0]);
  return {
    id: `traj-${routeId}`, name: `${routeId}.traj`, teamName: 'Synthetic', teamNumber: '0000', source: 'choreo-traj', alliance: 'blue',
    samples: [
      { t: 0, x: lane.from[0], y: lane.from[1], heading, vx: Math.cos(heading) * lane.speed, vy: Math.sin(heading) * lane.speed, omega: 0 },
      { t: durationS, x: lane.to[0], y: lane.to[1], heading, vx: Math.cos(heading) * lane.speed, vy: Math.sin(heading) * lane.speed, omega: 0 },
    ],
    durationS, geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 }, geometrySource: 'file',
    moduleLocations: [], events: [], warnings: [],
  };
}

function laneRobot(routeId: string, delayS = LANES[routeId]!.delayS): SessionTrajectory {
  return { ...makeSession(laneRoute(routeId)), startDelayS: delayS };
}

const fixtureSlots = (): RouteSlotCandidates[] => Object.entries({ A: ['A1', 'A2', 'A3', 'A4'], B: ['B1', 'B2', 'B3', 'B4', 'B5'], C: ['C1', 'C2', 'C3'] })
  .map(([slotId, routeIds]) => ({ slotId, options: routeIds.map((routeId) => ({ routeId, robot: laneRobot(routeId) })) }));

/** 19 lanes: the 12 fixture routes plus delayed variants, so crossings conflict at different instants. */
type Variant = readonly [routeId: string, delayS: number];
const VARIANTS: Record<string, readonly Variant[]> = {
  A: [['A1', 0], ['A2', 0], ['A3', 0], ['A4', 2], ['A1', 0.7], ['A2', 1.3]],
  B: [['B1', 0], ['B2', 0], ['B3', 3], ['B4', 1], ['B5', 0], ['B1', 0.4], ['B2', 1.1], ['B4', 0.2]],
  C: [['C1', 0], ['C2', 0], ['C3', 0], ['C2', 0.3], ['C1', 0.5]],
};
const largeSlots = (): RouteSlotCandidates[] => Object.entries(VARIANTS).map(([slotId, variants]) => ({
  slotId,
  options: variants.map(([routeId, delayS]): RouteCandidateOption => ({ routeId: `${routeId}@${delayS}`, robot: laneRobot(routeId, delayS) })),
}));

/** Trivial callback: the cost measured is the search alone. */
const callback: Evaluate = () => ({
  status: 'clear', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0, finishS: 6, minCenterDistanceM: 1.5, reasons: [],
});

/** Adapter over the real Core detectors (same semantics as the behaviour tests). */
function realDetectors(toleranceS = 0): Evaluate {
  return (picks) => {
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
    return {
      status: planned.size + boundsHits + obstacleHits > 0 ? 'conflict' : toleranceOnly.length > 0 ? 'unknown' : 'clear',
      plannedPairs: planned.size,
      tolerancePairs: toleranceOnly.length,
      boundsHits,
      obstacleHits,
      finishS: Math.max(...robots.map((robot) => activeEndT(robot))),
      minCenterDistanceM: separation ? separation.distanceM : null,
      reasons: [],
    };
  };
}

function medianMs(run: () => void, runs: number): number {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

function report(caseName: string, measured: Record<string, number | string>): void {
  console.info(`[route-search-perf] ${JSON.stringify({ case: caseName, ...measured })}`);
}

describe('route search cost', () => {
  it('search overhead alone: 60 combinations with a trivial callback', () => {
    const slots = fixtureSlots();
    const median = medianMs(() => searchRouteCombinations({ slots, budget: 1000 }, callback), 9);
    const result = searchRouteCombinations({ slots, budget: 1000 }, callback);
    report('callback-60', { medianMs: +median.toFixed(3), perEvaluationUs: +((median / 60) * 1000).toFixed(2), evaluations: result.scale.evaluationsTotal });
    expect(result.scale.evaluationsTotal).toBe(60);
    expect(median).toBeLessThan(25);
  });

  it('real detectors without tolerance: 60 combinations', () => {
    const slots = fixtureSlots();
    const run = (): void => { searchRouteCombinations({ slots, budget: 1000 }, realDetectors(0)); };
    run();
    const median = medianMs(run, 3);
    const result = searchRouteCombinations({ slots, limit: 60, budget: 1000 }, realDetectors(0));
    report('real-detectors-tol0-60', { medianMs: +median.toFixed(2), perEvaluationMs: +(median / 60).toFixed(3), evaluations: result.scale.evaluationsTotal, clear: result.recommended.length, conflicts: result.conflicts.count });
    expect(result.status).toBe('completed');
    expect(median).toBeLessThan(4000);
  }, 60000);

  it('real detectors with a ±0.5 s start tolerance: 20 combinations (C locked)', () => {
    const slots = fixtureSlots();
    const input = { slots, locked: [{ slotId: 'C', routeId: 'C1' }], budget: 100 };
    const run = (): void => { searchRouteCombinations(input, realDetectors(0.5)); };
    run();
    const median = medianMs(run, 2);
    const result = searchRouteCombinations(input, realDetectors(0.5));
    report('real-detectors-tol0.5-20', { medianMs: +median.toFixed(2), perEvaluationMs: +(median / 20).toFixed(3), evaluations: result.scale.evaluationsTotal, clear: result.recommended.length, unknown: result.unknown.count, conflicts: result.conflicts.count });
    expect(result.scale.evaluationsTotal).toBe(20);
    expect(median).toBeLessThan(20000);
  }, 120000);

  it('search overhead alone: 50,000 evaluations inside a 40^5 space under a small budget', () => {
    const slots = ['P', 'Q', 'R', 'S', 'T'].map((slotId): RouteSlotCandidates => ({
      slotId,
      options: Array.from({ length: 40 }, (_, i): RouteCandidateOption => ({ routeId: `${slotId}${i}`, robot: laneRobot('C1', i / 100) })),
    }));
    const heapBefore = process.memoryUsage().heapUsed;
    const start = performance.now();
    const result = searchRouteCombinations({ slots, budget: 50_000 }, callback);
    const elapsed = performance.now() - start;
    const heapAfter = process.memoryUsage().heapUsed;
    report('callback-50000', { elapsedMs: +elapsed.toFixed(2), perEvaluationUs: +((elapsed / 50_000) * 1000).toFixed(2), space: result.scale.effectiveSpace, evaluations: result.scale.evaluationsTotal, unvisited: result.scale.unvisited, heapUsedDeltaMB: +((heapAfter - heapBefore) / 1e6).toFixed(2), heapUsedMB: +(heapAfter / 1e6).toFixed(1) });
    expect(result.status).toBe('truncated');
    expect(result.scale.evaluationsTotal).toBe(50_000);
    expect(result.recommended).toHaveLength(10);
    expect(elapsed).toBeLessThan(10000);
  }, 60000);

  it('real detectors without tolerance: 240 combinations (6 × 8 × 5)', () => {
    const slots = largeSlots();
    const start = performance.now();
    const result = searchRouteCombinations({ slots, limit: 60, budget: 1000 }, realDetectors(0));
    const elapsed = performance.now() - start;
    report('real-detectors-tol0-240', { elapsedMs: +elapsed.toFixed(2), perEvaluationMs: +(elapsed / 240).toFixed(3), evaluations: result.scale.evaluationsTotal, clear: result.recommended.length, conflicts: result.conflicts.count });
    expect(result.status).toBe('completed');
    expect(result.scale.evaluationsTotal).toBe(240);
    expect(result.conflicts.count).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(60000);
  }, 120000);
});
