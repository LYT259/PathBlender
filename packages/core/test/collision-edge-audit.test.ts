import { describe, expect, it } from 'vitest';
import { detectCollisions, minimumSeparation } from '../src';
import type { CollisionInterval } from '../src/collision/detect';
import type { SessionTrajectory } from '../src/session';
import type { Pose2d } from '../src/types';
import {
  makeRobot,
  makeSequenceRobot,
  makeTrajectory,
  mulberry32,
  SQUARE_09,
  staticRobot,
} from './field-risk-oracle/fixtures';
import {
  containmentClearanceM,
  convexPolygonsIntersect,
  rectangleCorners,
  referencePoseAt,
  rigidTransformRobot,
  shiftRobotTime,
} from './field-risk-oracle/reference';

function expectPoseClose(actual: Pose2d, expected: Pose2d): void {
  expect(actual.x).toBeCloseTo(expected.x, 10);
  expect(actual.y).toBeCloseTo(expected.y, 10);
  expect(Math.atan2(Math.sin(actual.heading - expected.heading), Math.cos(actual.heading - expected.heading))).toBeCloseTo(0, 10);
}

function expectValidHits(
  hits: readonly CollisionInterval[],
  robots: readonly SessionTrajectory[],
  toleranceS = 0,
): void {
  const byId = new Map(robots.map((robot) => [robot.trajectory.id, robot]));
  for (const hit of hits) {
    const a = byId.get(hit.aId);
    const b = byId.get(hit.bId);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (!a || !b) continue;
    const expectedA = referencePoseAt(a, hit.closestT);
    const expectedB = referencePoseAt(b, hit.closestT - hit.offsetS);
    expectPoseClose(hit.closestA, expectedA);
    expectPoseClose(hit.closestB, expectedB);
    expect(convexPolygonsIntersect(
      rectangleCorners(expectedA, a.trajectory.geometry),
      rectangleCorners(expectedB, b.trajectory.geometry),
    )).toBe(true);
    expect(hit.minCenterDistanceM).toBeCloseTo(Math.hypot(expectedA.x - expectedB.x, expectedA.y - expectedB.y), 10);
    expect(hit.closestT).toBeGreaterThanOrEqual(hit.startT - 1e-9);
    expect(hit.closestT).toBeLessThanOrEqual(hit.endT + 1e-9);
    expect(Math.abs(hit.offsetS)).toBeLessThanOrEqual(2 * toleranceS + 1e-9);
    expect(hit.toleranceS).toBe(toleranceS > 0 ? toleranceS : undefined);
    if (hit.kind === 'planned') {
      expect(hit.offsetS).toBe(0);
      const nominalB = referencePoseAt(b, hit.closestT);
      expect(convexPolygonsIntersect(
        rectangleCorners(expectedA, a.trajectory.geometry),
        rectangleCorners(nominalB, b.trajectory.geometry),
      )).toBe(true);
    }
  }
}

function pairHits(hits: readonly CollisionInterval[], aId: string, bId: string): CollisionInterval[] {
  return hits.filter((hit) => (hit.aId === aId && hit.bId === bId) || (hit.aId === bId && hit.bId === aId));
}

function expectSingleInterval(
  hits: readonly CollisionInterval[],
  aId: string,
  bId: string,
  startT: number,
  endT: number,
): CollisionInterval {
  const pair = pairHits(hits, aId, bId);
  expect(pair).toHaveLength(1);
  const hit = pair[0]!;
  expect(hit.startT).toBeCloseTo(startT, 10);
  expect(hit.endT).toBeCloseTo(endT, 10);
  expect(hit.kind).toBe('planned');
  expect(hit.offsetS).toBe(0);
  return hit;
}

function expectMonotoneTolerance(robots: readonly SessionTrajectory[], stepS: number): void {
  const base = detectCollisions(robots, { stepS });
  expectValidHits(base, robots);
  for (const toleranceS of [0.1, 0.5]) {
    const hits = detectCollisions(robots, { stepS, toleranceS });
    expectValidHits(hits, robots, toleranceS);
    for (const previous of base) {
      const candidates = pairHits(hits, previous.aId, previous.bId);
      expect(candidates.some((hit) => hit.startT <= previous.startT + 1e-9 && hit.endT >= previous.endT - 1e-9)).toBe(true);
    }
  }
}

function expectCommonTimeShift(robots: readonly SessionTrajectory[], stepS: number, deltaS: number): void {
  const base = detectCollisions(robots, { stepS });
  const shiftedRobots = robots.map((robot) => shiftRobotTime(robot, deltaS));
  const shifted = detectCollisions(shiftedRobots, { stepS });
  expectValidHits(shifted, shiftedRobots);
  expect(detectCollisions(shiftedRobots, { stepS })).toEqual(shifted);
  expect(shifted).toHaveLength(base.length);
  for (let i = 0; i < base.length; i++) {
    const before = base[i]!;
    const after = shifted[i]!;
    expect(after.aId).toBe(before.aId);
    expect(after.bId).toBe(before.bId);
    expect(after.startT).toBeCloseTo(before.startT + deltaS, 9);
    expect(after.endT).toBeCloseTo(before.endT + deltaS, 9);
    expect(after.offsetS).toBe(before.offsetS);
    expect(after.kind).toBe(before.kind);
    expect(after.minCenterDistanceM).toBeCloseTo(before.minCenterDistanceM, 9);
  }
}

const LONG_EDGE_CONTACT_DISTANCE = 0.75 + Math.sqrt(3) / 8;

function longEdgePair(distance: number): SessionTrajectory[] {
  const geometry = { lengthM: 2, widthM: 0.5, offsetX: 0, offsetY: 0 };
  return [
    makeRobot({ id: 'A', points: [[0, 0, 0, 0], [0.2, 0, 0, 0]], geometry }),
    makeRobot({ id: 'B', points: [[0, 0, distance, Math.PI / 6], [0.2, 0, distance, Math.PI / 6]], geometry }),
  ];
}

function gapRobots(kind: 'gap' | 'jump'): SessionTrajectory[] {
  return [
    makeRobot({
      id: 'A',
      source: 'wpilog',
      points: [[0, 1, 0], [1, 1, 0], [2, 5, 0], [3, 6, 0]],
      gaps: [{ startT: 1, endT: 2, kind }],
    }),
    staticRobot('B-hold', 1, 0),
    staticRobot('B-resume', 5, 0),
    staticRobot('B-phantom', 3, 0),
  ];
}

function sequenceRobots(): SessionTrajectory[] {
  const first = makeTrajectory({ id: 'route-first', points: [[0, 0, 0], [1, 1, 0]] });
  const second = makeTrajectory({ id: 'route-second', points: [[0, 4, 0], [1, 5, 0]] });
  return [
    makeSequenceRobot('A', [
      { id: 'first', trajectory: first, waitBeforeS: 0 },
      { id: 'second', trajectory: second, waitBeforeS: 0.5 },
    ]),
    staticRobot('B-first', 1, 0, 2.5),
    staticRobot('B-second', 4, 0, 2.5),
    staticRobot('B-phantom', 2.5, 0, 2.5),
  ];
}

describe('独立几何 Oracle 自检', () => {
  it('用边相交与包含区分接触、穿透、分离，并独立计算包含余量', () => {
    const a = rectangleCorners({ x: 0, y: 0, heading: 0 }, SQUARE_09);
    const touching = rectangleCorners({ x: 0.9, y: 0, heading: 0 }, SQUARE_09);
    const separated = rectangleCorners({ x: 0.900001, y: 0, heading: 0 }, SQUARE_09);
    const overlapping = rectangleCorners({ x: 0.899999, y: 0, heading: 0 }, SQUARE_09);
    expect(convexPolygonsIntersect(a, touching)).toBe(true);
    expect(convexPolygonsIntersect(a, separated)).toBe(false);
    expect(convexPolygonsIntersect(a, overlapping)).toBe(true);
    const hull = [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 2 }];
    const inside = rectangleCorners({ x: 1, y: 1, heading: 0 }, { lengthM: 0.2, widthM: 0.2, offsetX: 0, offsetY: 0 });
    expect(containmentClearanceM(inside, hull)).toBeCloseTo(0.9, 10);
  });
});

describe('非方形旋转擦角与近距离', () => {
  it('按解析投影验证近平行长边的精确接触及两侧', () => {
    const contactDistance = LONG_EDGE_CONTACT_DISTANCE;
    const cases = [
      { distance: contactDistance - 1e-6, expected: 1 },
      { distance: contactDistance, expected: 1 },
      { distance: contactDistance + 1e-6, expected: 0 },
    ];
    for (const testCase of cases) {
      const robots = longEdgePair(testCase.distance);
      const poseA = referencePoseAt(robots[0]!, 0);
      const poseB = referencePoseAt(robots[1]!, 0);
      expect(convexPolygonsIntersect(
        rectangleCorners(poseA, robots[0]!.trajectory.geometry),
        rectangleCorners(poseB, robots[1]!.trajectory.geometry),
      )).toBe(testCase.expected === 1);
      const hits = detectCollisions(robots, { stepS: 0.05 });
      expectValidHits(hits, robots);
      expect(hits, `distance=${testCase.distance}`).toHaveLength(testCase.expected);
      if (testCase.expected === 1) expectSingleInterval(hits, 'A', 'B', 0, 0.2);
    }
  });

  it('固定种子共同刚体变换保持已证接触和分离，交换车序保持无序结果', () => {
    const contactDistance = LONG_EDGE_CONTACT_DISTANCE;
    const random = mulberry32(20261227);
    for (const distance of [contactDistance - 1e-6, contactDistance + 1e-6]) {
      const original = longEdgePair(distance);
      const originalHits = detectCollisions(original, { stepS: 0.05 });
      const reversedHits = detectCollisions([original[1]!, original[0]!], { stepS: 0.05 });
      expect(pairHits(reversedHits, 'A', 'B')).toHaveLength(originalHits.length);
      for (let i = 0; i < 16; i++) {
        const angle = (random() - 0.5) * Math.PI * 2;
        const dx = (random() - 0.5) * 30;
        const dy = (random() - 0.5) * 20;
        const transformed = original.map((robot) => rigidTransformRobot(robot, angle, dx, dy));
        const hits = detectCollisions(transformed, { stepS: 0.05 });
        expectValidHits(hits, transformed);
        expect(hits).toHaveLength(originalHits.length);
        if (hits.length === 1) {
          expect(hits[0]!.minCenterDistanceM).toBeCloseTo(originalHits[0]!.minCenterDistanceM, 9);
          expect(hits[0]!.startT).toBeCloseTo(originalHits[0]!.startT, 10);
          expect(hits[0]!.endT).toBeCloseTo(originalHits[0]!.endT, 10);
        }
      }
    }
  });

  it('最小中心距离为 1 m、保险杠净距为 0.1 m 时不误报碰撞', () => {
    const robots = [
      makeRobot({ id: 'A', points: [[0, 0, 2], [2, 2, 2]] }),
      staticRobot('B', 3, 2, 2),
    ];
    expect(detectCollisions(robots, { stepS: 0.05 })).toEqual([]);
    const minimum = minimumSeparation(robots, { stepS: 0.05 });
    expect(minimum).toMatchObject({ aId: 'A', bId: 'B', distanceM: 1 });
    expect(minimum?.t).toBeCloseTo(2, 10);
  });
});

describe('日志缺口、跳变与分段切换', () => {
  it.each(['gap', 'jump'] as const)('%s 内保持末位姿，结束后直接恢复且不制造中点碰撞', (kind) => {
    const robots = gapRobots(kind);
    expect(referencePoseAt(robots[0]!, 1.999)).toEqual({ x: 1, y: 0, heading: 0 });
    expect(referencePoseAt(robots[0]!, 2)).toEqual({ x: 5, y: 0, heading: 0 });
    const hits = detectCollisions(robots, { stepS: 0.5 });
    expectValidHits(hits, robots);
    expect(hits).toHaveLength(2);
    expectSingleInterval(hits, 'A', 'B-hold', 0, 1.5);
    expectSingleInterval(hits, 'A', 'B-resume', 2, 2.5);
    expect(pairHits(hits, 'A', 'B-phantom')).toEqual([]);
    expectMonotoneTolerance(robots, 0.5);
  });

  it('gap 场景交换车序与共同时间平移保持见证', () => {
    const robots = gapRobots('jump');
    const forward = detectCollisions([robots[0]!, robots[1]!], { stepS: 0.5 });
    const swapped = detectCollisions([robots[1]!, robots[0]!], { stepS: 0.5 });
    expect(swapped).toHaveLength(forward.length);
    expect(swapped[0]!.aId).toBe('B-hold');
    expect(swapped[0]!.bId).toBe('A');
    expect(swapped[0]!.startT).toBeCloseTo(forward[0]!.startT, 10);
    expect(swapped[0]!.endT).toBeCloseTo(forward[0]!.endT, 10);
    expect(swapped[0]!.offsetS).toBeCloseTo(-forward[0]!.offsetS, 10);
    expectCommonTimeShift(robots, 0.5, 1.25);
  });

  it('非二进制平移在 gap 精确端点按实际局部时钟选侧，所有见证仍可独立复算', () => {
    const robots = gapRobots('jump').map((robot) => shiftRobotTime(robot, 1.3));
    expect(referencePoseAt(robots[0]!, 3.3)).toEqual({ x: 1, y: 0, heading: 0 });
    expect(referencePoseAt(robots[0]!, 3.8)).toEqual({ x: 5.5, y: 0, heading: 0 });
    const hits = detectCollisions(robots, { stepS: 0.5 });
    expectValidHits(hits, robots);
    expect(hits).toHaveLength(2);
    expectSingleInterval(hits, 'A', 'B-hold', 1.3, 3.3);
    expectSingleInterval(hits, 'A', 'B-resume', 3.8, 3.8);
    expect(pairHits(hits, 'A', 'B-phantom')).toEqual([]);
  });

  it('不连续分段在等待末态与下一段起点之间瞬时切换，不插值穿过中点', () => {
    const robots = sequenceRobots();
    expect(referencePoseAt(robots[0]!, 1.499)).toEqual({ x: 1, y: 0, heading: 0 });
    expect(referencePoseAt(robots[0]!, 1.5)).toEqual({ x: 4, y: 0, heading: 0 });
    const hits = detectCollisions(robots, { stepS: 0.25 });
    expectValidHits(hits, robots);
    expect(hits).toHaveLength(2);
    expectSingleInterval(hits, 'A', 'B-first', 0.25, 1.25);
    expectSingleInterval(hits, 'A', 'B-second', 1.5, 2.25);
    expect(pairHits(hits, 'A', 'B-phantom')).toEqual([]);
    expectMonotoneTolerance(robots, 0.25);
    expectCommonTimeShift(robots, 0.25, 1.25);
  });
});
