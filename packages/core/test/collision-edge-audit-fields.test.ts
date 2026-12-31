import { describe, expect, it } from 'vitest';
import {
  BOUNDS_TOLERANCE_M,
  detectFieldBounds,
  detectObstacleCollisions,
  FIELD_OBSTACLE_DATA,
  FIELDS,
  makeCustomField,
  obstaclesForField,
  withFieldVariant,
} from '../src';
import type { FieldObstacle } from '../src/field-obstacles';
import type { SessionTrajectory } from '../src/session';
import {
  makeRobot,
  mulberry32,
  SQUARE_09,
  SQUARE_OBSTACLE,
  staticRobot,
  TRIANGLE_OBSTACLE,
} from './field-risk-oracle/fixtures';
import {
  containmentClearanceM,
  convexPolygonsIntersect,
  isConvexPolygon,
  rectangleCorners,
  referencePoseAt,
  rigidTransformObstacle,
  rigidTransformRobot,
  shiftRobotTime,
} from './field-risk-oracle/reference';

const FIELD_12X8 = makeCustomField({
  name: 'Audit synthetic 12 by 8 metres',
  lengthM: 12,
  widthM: 8,
  ppm: 100,
  marginM: 0,
  pixelWidth: 1200,
  pixelHeight: 800,
});

function expectWorstPose(robot: SessionTrajectory, actual: { x: number; y: number; heading: number }, t: number): void {
  const expected = referencePoseAt(robot, t);
  expect(actual.x).toBeCloseTo(expected.x, 10);
  expect(actual.y).toBeCloseTo(expected.y, 10);
  expect(actual.heading).toBeCloseTo(expected.heading, 10);
}

describe('偏心非方形车体的场边与凸障碍角点', () => {
  it('旋转后保险杠角点决定远墙侵深，0.0762 m 两侧结论可手算', () => {
    const geometry = { lengthM: 2, widthM: 0.5, offsetX: 0.2, offsetY: -0.1 };
    for (const penetration of [BOUNDS_TOLERANCE_M - 0.0001, BOUNDS_TOLERANCE_M]) {
      const x = 12 - 0.35 + penetration;
      const robot = makeRobot({ id: 'A', points: [[0, x, 4, Math.PI / 2], [0.2, x, 4, Math.PI / 2]], geometry });
      const corners = rectangleCorners(referencePoseAt(robot, 0), geometry);
      expect(Math.max(...corners.map((point) => point.x)) - 12).toBeCloseTo(penetration, 10);
      const hits = detectFieldBounds([robot], FIELD_12X8, { stepS: 0.05 });
      if (penetration < BOUNDS_TOLERANCE_M) {
        expect(hits).toEqual([]);
      } else {
        expect(hits).toHaveLength(1);
        expect(hits[0]!.edges).toEqual(['far']);
        expect(hits[0]!.maxPenetrationM).toBeCloseTo(penetration, 9);
        expectWorstPose(robot, hits[0]!.worstPose, 0);
      }
    }
  });

  it('三角形凸角点的最小平移深度等于角点进入量', () => {
    const geometry = { lengthM: 0.5, widthM: 0.5, offsetX: 0, offsetY: 0 };
    for (const penetration of [BOUNDS_TOLERANCE_M - 0.0001, BOUNDS_TOLERANCE_M]) {
      const center = 1.75 + penetration;
      const robot = makeRobot({ id: 'A', points: [[0, center, center], [0.2, center, center]], geometry });
      expect(convexPolygonsIntersect(
        rectangleCorners(referencePoseAt(robot, 0), geometry),
        TRIANGLE_OBSTACLE.hull,
      )).toBe(true);
      const hits = detectObstacleCollisions([robot], [TRIANGLE_OBSTACLE], { stepS: 0.05 });
      if (penetration < BOUNDS_TOLERANCE_M) {
        expect(hits).toEqual([]);
      } else {
        expect(hits).toHaveLength(1);
        expect(hits[0]!.obstacleId).toBe('audit-triangle');
        expect(hits[0]!.maxPenetrationM).toBeCloseTo(penetration, 9);
        expectWorstPose(robot, hits[0]!.worstPose, 0);
      }
    }
  });

  it('共同刚体变换同步作用于车体与凸障碍后保留深度和见证', () => {
    const penetration = BOUNDS_TOLERANCE_M + 0.01;
    const center = 1.75 + penetration;
    const geometry = { lengthM: 0.5, widthM: 0.5, offsetX: 0, offsetY: 0 };
    const original = makeRobot({ id: 'A', points: [[0, center, center], [0.2, center, center]], geometry });
    const baseline = detectObstacleCollisions([original], [TRIANGLE_OBSTACLE], { stepS: 0.05 });
    expect(baseline).toHaveLength(1);
    const random = mulberry32(20261227);
    for (let i = 0; i < 16; i++) {
      const angle = (random() - 0.5) * Math.PI * 2;
      const dx = (random() - 0.5) * 20;
      const dy = (random() - 0.5) * 20;
      const robot = rigidTransformRobot(original, angle, dx, dy);
      const obstacle = rigidTransformObstacle(TRIANGLE_OBSTACLE, angle, dx, dy);
      expect(isConvexPolygon(obstacle.hull)).toBe(true);
      const hits = detectObstacleCollisions([robot], [obstacle], { stepS: 0.05 });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.startT).toBeCloseTo(baseline[0]!.startT, 10);
      expect(hits[0]!.endT).toBeCloseTo(baseline[0]!.endT, 10);
      expect(hits[0]!.maxPenetrationM).toBeCloseTo(baseline[0]!.maxPenetrationM, 9);
      expectWorstPose(robot, hits[0]!.worstPose, 0);
    }
  });
});

describe('延迟原点与高速短时间边界', () => {
  it('出界和障碍物扫描都锚定 0.37 s 的起步延迟，共同平移后区间同步移动', () => {
    const outside = staticRobot('outside', 12.2, 4, 0.25);
    outside.startDelayS = 0.37;
    const onObstacle = staticRobot('on-obstacle', 2.5, 2.5, 0.25);
    onObstacle.startDelayS = 0.37;
    for (const [robot, kind] of [[outside, 'field'], [onObstacle, 'obstacle']] as const) {
      const read = (candidate: SessionTrajectory) => kind === 'field'
        ? detectFieldBounds([candidate], FIELD_12X8, { stepS: 0.05 })
        : detectObstacleCollisions([candidate], [SQUARE_OBSTACLE], { stepS: 0.05 });
      const base = read(robot);
      expect(base).toHaveLength(1);
      expect(base[0]!.startT).toBeCloseTo(0.37, 10);
      expect(base[0]!.endT).toBeCloseTo(0.62, 10);
      const shifted = read(shiftRobotTime(robot, 1.3));
      expect(shifted).toHaveLength(1);
      expect(shifted[0]!.startT).toBeCloseTo(1.67, 10);
      expect(shifted[0]!.endT).toBeCloseTo(1.92, 10);
      expect(shifted[0]!.maxPenetrationM).toBeCloseTo(base[0]!.maxPenetrationM, 10);
    }
  });

  it('100 m/s 的中心穿越落在 0.05 s 粗格之间，0.005 s 细格给出独立深重叠见证', () => {
    const robot = makeRobot({
      id: 'fast',
      points: [[0, -50, 2.5], [1.05, 55, 2.5]],
      geometry: SQUARE_09,
    });
    for (const t of [0.5, 0.55]) {
      expect(convexPolygonsIntersect(
        rectangleCorners(referencePoseAt(robot, t), SQUARE_09),
        SQUARE_OBSTACLE.hull,
      )).toBe(false);
    }
    expect(convexPolygonsIntersect(
      rectangleCorners(referencePoseAt(robot, 0.525), SQUARE_09),
      SQUARE_OBSTACLE.hull,
    )).toBe(true);
    expect(detectObstacleCollisions([robot], [SQUARE_OBSTACLE], { stepS: 0.05 })).toEqual([]);
    const fine = detectObstacleCollisions([robot], [SQUARE_OBSTACLE], { stepS: 0.005 });
    expect(fine).toHaveLength(1);
    expect(fine[0]!.startT).toBeCloseTo(0.52, 10);
    expect(fine[0]!.endT).toBeCloseTo(0.53, 10);
    expect(fine[0]!.maxPenetrationM).toBeCloseTo(0.9, 10);
    expectWorstPose(robot, fine[0]!.worstPose, 0.525);
  });
});

describe('已核实场地数据与构造变体', () => {
  it('五个赛季两种构造均返回确定、去重、有限的凸 hull，并可独立构造报警深度见证', () => {
    const variants = ['welded', 'andymark'] as const;
    for (const field of FIELDS) {
      const data = FIELD_OBSTACLE_DATA[field.id];
      expect(data).toBeDefined();
      for (const variant of variants) {
        const obstacles = obstaclesForField(field, variant);
        const resolvedField = withFieldVariant(field, variant);
        expect(resolvedField.id).toBe(field.id);
        expect(resolvedField.lengthM).toBe(field.lengthM);
        expect(resolvedField.widthM).toBe(field.widthM);
        expect(obstaclesForField(resolvedField, variant)).toBe(obstacles);
        expect(obstacles).toBe(data?.[variant] ?? data?.welded ?? []);
        expect(obstacles.length).toBeGreaterThan(0);
        expect(new Set(obstacles.map((obstacle) => obstacle.id)).size).toBe(obstacles.length);

        let witness: { obstacle: FieldObstacle; robot: SessionTrajectory; clearance: number } | undefined;
        for (const obstacle of obstacles) {
          expect(obstacle.hull.length).toBeGreaterThanOrEqual(3);
          expect(obstacle.hull.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(true);
          expect(isConvexPolygon(obstacle.hull), `${field.id}/${variant}/${obstacle.id}`).toBe(true);
          const center = obstacle.hull.reduce(
            (sum, point) => ({ x: sum.x + point.x / obstacle.hull.length, y: sum.y + point.y / obstacle.hull.length }),
            { x: 0, y: 0 },
          );
          const geometry = { lengthM: 0.2, widthM: 0.2, offsetX: 0, offsetY: 0 };
          const robot = staticRobot(`witness-${field.id}-${variant}`, center.x, center.y, 0.1, geometry);
          const clearance = containmentClearanceM(rectangleCorners(referencePoseAt(robot, 0), geometry), obstacle.hull);
          if (clearance >= BOUNDS_TOLERANCE_M) {
            witness = { obstacle, robot, clearance };
            break;
          }
        }
        expect(witness, `${field.id}/${variant} 应有可独立证明的深重叠见证`).toBeDefined();
        if (witness) {
          const hits = detectObstacleCollisions([witness.robot], [witness.obstacle], { stepS: 0.05 });
          expect(hits).toHaveLength(1);
          expect(hits[0]!.maxPenetrationM).toBeGreaterThanOrEqual(BOUNDS_TOLERANCE_M);
          expect(hits[0]!.maxPenetrationM).toBeCloseTo(0.2, 9);
          expectWorstPose(witness.robot, hits[0]!.worstPose, 0);
        }
      }
    }
  });
});
