/**
 * 第一阶段 05：#428（起步公差放大后漏报碰撞）独立行为测试与几何 Oracle。
 *
 * 独立性约束：
 * - 被测系统只通过公共入口 `../src` 的 `detectCollisions` 等导出调用；
 *   不导入 `collision/detect.ts` 或 `collision/obb.ts` 的任何内部/实现函数。
 * - 本文件自行实现：OBB 四角点 + 凸多边形 SAT 区间投影、凸多边形最小平移深度、
 *   从采样点与 sequence 定义出发的独立位姿插值（含等待占位、起终点保持与最短弧角度）、
 *   固定 0.01 s 偏移格 × origin 锚定时间格对照模型，以及细步长连续物理见证核对。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BOUNDS_TOLERANCE_M,
  REBUILT_2026,
  activeEndT,
  activeStartT,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  makeCustomField,
  makeSession,
  obstaclesForField,
  samplePoseAt,
} from '../src';
import type {
  Alliance,
  CollisionInterval,
  FieldObstacle,
  Pose2d,
  RobotGeometry,
  SessionTrajectory,
  Trajectory,
  TrajectoryGap,
  TrajectorySample,
} from '../src';

/* ------------------------------------------------------------------ */
/* 独立几何与采样 Oracle（不依赖产品碰撞/插值实现）                     */
/* ------------------------------------------------------------------ */

interface Box2 {
  cx: number;
  cy: number;
  corners: Array<{ x: number; y: number }>;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function bumperCenter(pose: Pose2d, g: RobotGeometry): { x: number; y: number } {
  const ch = Math.cos(pose.heading);
  const sh = Math.sin(pose.heading);
  return {
    x: pose.x + ch * g.offsetX - sh * g.offsetY,
    y: pose.y + sh * g.offsetX + ch * g.offsetY,
  };
}

function independentBox(pose: Pose2d, g: RobotGeometry): Box2 {
  const c = bumperCenter(pose, g);
  const cosH = Math.cos(pose.heading);
  const sinH = Math.sin(pose.heading);
  const halfL = g.lengthM * 0.5;
  const halfW = g.widthM * 0.5;
  const localCorners: ReadonlyArray<readonly [number, number]> = [
    [halfL, halfW],
    [halfL, -halfW],
    [-halfL, -halfW],
    [-halfL, halfW],
  ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const corners = localCorners.map(([lx, ly]) => {
    const x = c.x + lx * cosH - ly * sinH;
    const y = c.y + lx * sinH + ly * cosH;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    return { x, y };
  });
  return { cx: c.x, cy: c.y, corners, minX, maxX, minY, maxY };
}

function projectRange(points: ReadonlyArray<{ x: number; y: number }>, ax: number, ay: number): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    const v = p.x * ax + p.y * ay;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

function separatedOnAxis(a: Box2, b: Box2, ax: number, ay: number): boolean {
  let aMin = Infinity;
  let aMax = -Infinity;
  for (let i = 0; i < 4; i++) {
    const p = a.corners[i]!;
    const v = p.x * ax + p.y * ay;
    if (v < aMin) aMin = v;
    if (v > aMax) aMax = v;
  }
  let bMin = Infinity;
  let bMax = -Infinity;
  for (let i = 0; i < 4; i++) {
    const p = b.corners[i]!;
    const v = p.x * ax + p.y * ay;
    if (v < bMin) bMin = v;
    if (v > bMax) bMax = v;
  }
  return aMax < bMin || bMax < aMin;
}

function boxesOverlap(A: Box2, B: Box2): boolean {
  if (A.maxX < B.minX || B.maxX < A.minX || A.maxY < B.minY || B.maxY < A.minY) return false;
  for (const box of [A, B]) {
    const p0 = box.corners[0]!;
    const p1 = box.corners[1]!;
    const p3 = box.corners[3]!;
    const e1x = p1.x - p0.x;
    const e1y = p1.y - p0.y;
    const e2x = p3.x - p0.x;
    const e2y = p3.y - p0.y;
    const n1 = Math.hypot(e1x, e1y) || 1;
    const n2 = Math.hypot(e2x, e2y) || 1;
    if (separatedOnAxis(A, B, -e1y / n1, e1x / n1)) return false;
    if (separatedOnAxis(A, B, -e2y / n2, e2x / n2)) return false;
  }
  return true;
}

/** 独立 OBB-SAT：4 个分离轴候选（两盒各自边法线）+ 闭区间投影（共边接触算重叠）。 */
function independentObbOverlap(pa: Pose2d, ga: RobotGeometry, pb: Pose2d, gb: RobotGeometry): boolean {
  return boxesOverlap(independentBox(pa, ga), independentBox(pb, gb));
}

/** 独立凸多边形最小重叠深度（SAT 最小重叠轴），用于障碍物深度交叉核对。 */
function independentPolygonMtvDepth(aPoly: ReadonlyArray<{ x: number; y: number }>, bPoly: ReadonlyArray<{ x: number; y: number }>): number {
  const axes: Array<[number, number]> = [];
  for (const poly of [aPoly, bPoly]) {
    for (let i = 0; i < poly.length; i++) {
      const p0 = poly[i]!;
      const p1 = poly[(i + 1) % poly.length]!;
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy);
      if (len > 0) axes.push([-dy / len, dx / len]);
    }
  }
  let minOverlap = Infinity;
  for (const [ax, ay] of axes) {
    const [aMin, aMax] = projectRange(aPoly, ax, ay);
    const [bMin, bMax] = projectRange(bPoly, ax, ay);
    if (aMax < bMin || bMax < aMin) return 0;
    const overlap = Math.min(aMax, bMax) - Math.max(aMin, bMin);
    if (overlap < minOverlap) minOverlap = overlap;
  }
  return Number.isFinite(minOverlap) ? minOverlap : 0;
}

function aabbOverlapOfPose(pose: Pose2d, g: RobotGeometry): { minX: number; maxX: number; minY: number; maxY: number } {
  const b = independentBox(pose, g);
  return { minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY };
}

function wrapShortestArc(delta: number): number {
  const twoPi = Math.PI * 2;
  let r = delta % twoPi;
  if (r > Math.PI) r -= twoPi;
  if (r <= -Math.PI) r += twoPi;
  return r;
}

function angleDeltaClose(a: number, b: number): number {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
}

function sampleLocalPose(samples: readonly TrajectorySample[], t: number, gaps?: readonly TrajectoryGap[]): Pose2d {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last) return { x: 0, y: 0, heading: 0 };
  if (t <= first.t) return { x: first.x, y: first.y, heading: first.heading };
  if (t >= last.t) return { x: last.x, y: last.y, heading: last.heading };
  if (gaps) {
    for (const gap of gaps) {
      if (t >= gap.startT && t < gap.endT) {
        let held = first;
        for (const s of samples) {
          if (s.t <= gap.startT) held = s;
          else break;
        }
        return { x: held.x, y: held.y, heading: held.heading };
      }
    }
  }
  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.t <= t) lo = mid;
    else hi = mid;
  }
  const s0 = samples[lo]!;
  const s1 = samples[hi]!;
  const dt = s1.t - s0.t;
  if (Math.abs(dt) < 1e-12) return { x: s1.x, y: s1.y, heading: s1.heading };
  const f = (t - s0.t) / dt;
  return {
    x: s0.x + (s1.x - s0.x) * f,
    y: s0.y + (s1.y - s0.y) * f,
    heading: s0.heading + wrapShortestArc(s1.heading - s0.heading) * f,
  };
}

/** 独立 session 位姿采样：从 sequence/routeOptions 直接解析段起止与静止占位，不调用 resolveSequence/samplePoseAt。 */
function oraclePoseAt(st: SessionTrajectory, globalT: number): Pose2d {
  if (st.sequence) {
    const options = st.routeOptions ?? [];
    let cursor = 0;
    const resolved = st.sequence.segments.map((seg) => {
      const wait = Number.isFinite(seg.waitBeforeS) ? Math.max(0, seg.waitBeforeS) : 0;
      const route = options.find((o) => o.id === seg.routeId)?.trajectory ?? st.trajectory;
      const dur = seg.playS !== undefined && Number.isFinite(seg.playS) && seg.playS > 0
        ? Math.min(seg.playS, route.durationS)
        : route.durationS;
      const startS = cursor + wait;
      const endS = startS + dur;
      cursor = endS;
      return { startS, endS, route, dur };
    });
    if (resolved.length === 0) {
      return sampleLocalPose(st.trajectory.samples, 0, st.trajectory.gaps);
    }
    const firstSeg = resolved[0]!;
    if (globalT < firstSeg.startS) return sampleLocalPose(firstSeg.route.samples, 0, firstSeg.route.gaps);
    let active = firstSeg;
    for (let i = resolved.length - 1; i >= 0; i--) {
      if (resolved[i]!.startS <= globalT) {
        active = resolved[i]!;
        break;
      }
    }
    if (globalT <= active.endS) {
      return sampleLocalPose(active.route.samples, Math.min(globalT - active.startS, active.dur), active.route.gaps);
    }
    return sampleLocalPose(active.route.samples, active.dur, active.route.gaps);
  }
  return sampleLocalPose(st.trajectory.samples, globalT - st.startDelayS, st.trajectory.gaps);
}

interface LatticeRun {
  offset: number;
  startT: number;
  endT: number;
}

interface PairLatticeScan {
  origin: number;
  firstIdx: number;
  lastIdx: number;
  runs: LatticeRun[];
  tHitIndices: Set<number>;
  overlapSamples: number;
  totalSamples: number;
}

/**
 * 固定格对照模型（依据公开模块契约：偏移固定在 0.01 s 格上位于 ±2δ 内，
 * 全局时间格锚定在较早 activeStartT 且步长 stepS，不随 δ 移动）。
 * 几何重叠全部用独立 SAT，位姿用独立 oraclePoseAt 计算。
 */
function latticeScanPair(a: SessionTrajectory, b: SessionTrajectory, stepS: number, toleranceS: number): PairLatticeScan {
  const step = stepS;
  const delta = toleranceS;
  const origin = Math.min(activeStartT(a), activeStartT(b));
  const from = origin - (delta > 0 ? 2 * delta : 0);
  const to = Math.max(activeEndT(a), activeEndT(b)) + (delta > 0 ? 2 * delta : 0);
  const firstIdx = Math.ceil((from - origin) / step - 1e-9);
  const lastIdx = Math.floor((to - origin) / step + 1e-9);
  const maxK = delta > 0 ? Math.floor((2 * delta) / 0.01 + 1e-9) : 0;

  const runs: LatticeRun[] = [];
  const tHitIndices = new Set<number>();
  let overlapSamples = 0;

  // A 侧位姿与 OBB 只取决于全局时间 t、与偏移无关：每个格点预先算一次复用
  const nT = lastIdx >= firstIdx ? lastIdx - firstIdx + 1 : 0;
  const ts: number[] = new Array<number>(nT);
  const boxesA: Box2[] = new Array<Box2>(nT);
  for (let i = 0; i < nT; i++) {
    const t = origin + (firstIdx + i) * step;
    ts[i] = t;
    boxesA[i] = independentBox(oraclePoseAt(a, t), a.trajectory.geometry);
  }

  for (let k = -maxK; k <= maxK; k++) {
    const off = k * 0.01;
    let openStart: number | undefined;
    let openEnd: number | undefined;
    for (let i = 0; i < nT; i++) {
      const t = ts[i]!;
      const pb = oraclePoseAt(b, t - off);
      const hit = boxesOverlap(boxesA[i]!, independentBox(pb, b.trajectory.geometry));
      if (hit) {
        overlapSamples++;
        tHitIndices.add(firstIdx + i);
        if (openStart === undefined) openStart = t;
        openEnd = t;
      } else if (openStart !== undefined && openEnd !== undefined && t - openEnd > 1.5 * step) {
        runs.push({ offset: off, startT: openStart, endT: openEnd });
        openStart = undefined;
        openEnd = undefined;
      }
    }
    if (openStart !== undefined && openEnd !== undefined) runs.push({ offset: off, startT: openStart, endT: openEnd });
  }

  const totalSamples = (lastIdx >= firstIdx ? lastIdx - firstIdx + 1 : 0) * (2 * maxK + 1);
  return { origin, firstIdx, lastIdx, runs, tHitIndices, overlapSamples, totalSamples };
}

/* ------------------------------------------------------------------ */
/* 测试夹具与通用断言                                                  */
/* ------------------------------------------------------------------ */

type Point = readonly [t: number, x: number, y: number, heading?: number];

interface RobotSpec {
  id: string;
  points: readonly Point[];
  delayS?: number;
  geometry?: Partial<RobotGeometry>;
  teamAlliance?: Alliance;
  gaps?: TrajectoryGap[];
}

const SQUARE_09: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };

function makeRobot(spec: RobotSpec): SessionTrajectory {
  const geometry: RobotGeometry = { ...SQUARE_09, ...spec.geometry };
  const samples: TrajectorySample[] = spec.points.map(([t, x, y, heading = 0]) => ({
    t,
    x,
    y,
    heading,
    vx: 0,
    vy: 0,
    omega: 0,
  }));
  const durationS = samples.length > 0 ? samples[samples.length - 1]!.t : 0;
  const trajectory: Trajectory = {
    id: spec.id,
    name: spec.id,
    teamName: spec.id,
    teamNumber: '',
    source: 'ghostauto',
    alliance: 'blue',
    samples,
    durationS,
    geometry,
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
    ...(spec.gaps ? { gaps: spec.gaps } : {}),
  };
  const st: SessionTrajectory = { ...makeSession(trajectory), startDelayS: spec.delayS ?? 0 };
  if (spec.teamAlliance !== undefined) st.teamAlliance = spec.teamAlliance;
  return st;
}

function linearRobot(id: string, delayS: number, from: readonly [number, number], to: readonly [number, number], durationS = 1.5, heading = 0): SessionTrajectory {
  return makeRobot({ id, delayS, points: [[0, from[0], from[1], heading], [durationS, to[0], to[1], heading]] });
}

const FIELD_12X8 = makeCustomField({
  name: '自定义 12×8 m 练习场',
  lengthM: 12,
  widthM: 8,
  ppm: 100,
  marginM: 0,
  pixelWidth: 1200,
  pixelHeight: 800,
});

/** #428 原场景：A 局部 (5+4t, 4)，B 局部 (8, 1+4t)，t∈[0,1.5]；默认 A 延迟 0、B 延迟 0.5。 */
function crossing428(delayA = 0, delayB = 0.5): [SessionTrajectory, SessionTrajectory] {
  return [
    linearRobot('A', delayA, [5, 4], [11, 4], 1.5),
    linearRobot('B', delayB, [8, 1], [8, 7], 1.5),
  ];
}

function pairKey(h: CollisionInterval): string {
  return `${h.aId}/${h.bId}`;
}

function pairSet(hits: readonly CollisionInterval[]): Set<string> {
  return new Set(hits.map(pairKey));
}

function unorderedKey(aId: string, bId: string): string {
  return aId < bId ? `${aId}/${bId}` : `${bId}/${aId}`;
}

function expectPoseClose(actual: Pose2d, expected: Pose2d, tol = 1e-9): void {
  expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(tol);
  expect(angleDeltaClose(actual.heading, expected.heading)).toBeLessThanOrEqual(tol);
}

/** 对每一个返回区间做独立几何见证与自洽性核验（不依赖 detect.ts 内部函数）。 */
function expectValidWitnesses(
  hits: readonly CollisionInterval[],
  robots: readonly SessionTrajectory[],
  opts: { stepS?: number; toleranceS?: number } = {},
): void {
  const delta = opts.toleranceS ?? 0;
  const byId = new Map(robots.map((r) => [r.trajectory.id, r]));
  for (const h of hits) {
    counters.witnessIntervalsChecked++;
    const a = byId.get(h.aId);
    const b = byId.get(h.bId);
    expect(a, `aId ${h.aId} 必须来自输入`).toBeDefined();
    expect(b, `bId ${h.bId} 必须来自输入`).toBeDefined();
    expect(h.aId).not.toBe(h.bId);
    if (!a || !b) continue;

    const pa = samplePoseAt(a, h.closestT);
    const pb = samplePoseAt(b, h.closestT - h.offsetS);
    expect(h.closestA).toEqual(pa);
    expect(h.closestB).toEqual(pb);
    expectPoseClose(h.closestA, oraclePoseAt(a, h.closestT));
    expectPoseClose(h.closestB, oraclePoseAt(b, h.closestT - h.offsetS));

    expect(independentObbOverlap(h.closestA, a.trajectory.geometry, h.closestB, b.trajectory.geometry)).toBe(true);
    expect(h.minCenterDistanceM).toBeCloseTo(Math.hypot(h.closestA.x - h.closestB.x, h.closestA.y - h.closestB.y), 10);

    expect(Number.isFinite(h.startT)).toBe(true);
    expect(Number.isFinite(h.endT)).toBe(true);
    expect(Number.isFinite(h.closestT)).toBe(true);
    expect(Number.isFinite(h.minCenterDistanceM)).toBe(true);
    expect(h.startT).toBeLessThanOrEqual(h.endT + 1e-9);
    expect(h.closestT).toBeGreaterThanOrEqual(h.startT - 1e-9);
    expect(h.closestT).toBeLessThanOrEqual(h.endT + 1e-9);

    expect(Math.abs(h.offsetS)).toBeLessThanOrEqual(2 * delta + 1e-9);
    expect(h.kind === 'planned').toBe(h.offsetS === 0);
    if (delta === 0) {
      expect(h.kind).toBe('planned');
      expect(h.offsetS).toBe(0);
      expect(h.toleranceS).toBeUndefined();
    } else {
      expect(h.toleranceS).toBe(delta);
      expect(Math.abs(h.offsetS * 100 - Math.round(h.offsetS * 100))).toBeLessThan(1e-6);
    }

    const rel = (a.teamAlliance ?? 'blue') === (b.teamAlliance ?? 'blue') ? 'teammates' : 'opponents';
    expect(h.relation).toBe(rel);
  }
}

/** 与固定格独立 Oracle 对照：风险对存在性精确一致，逐偏移重叠段全部被报告区间覆盖，端点锚定真实重叠格点。 */
function expectMatchesLatticeModel(
  robots: readonly SessionTrajectory[],
  opts: { stepS?: number; toleranceS?: number } = {},
): CollisionInterval[] {
  const stepS = opts.stepS ?? 0.02;
  const delta = opts.toleranceS ?? 0;
  const got = detectCollisions(robots, { stepS, toleranceS: delta });
  expectValidWitnesses(got, robots, { stepS, toleranceS: delta });

  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      const a = robots[i]!;
      const b = robots[j]!;
      counters.latticePairScansCompared++;
      const pairHits = got.filter((h) => h.aId === a.trajectory.id && h.bId === b.trajectory.id);
      const pairHitsAnyOrder = got.filter(
        (h) => (h.aId === a.trajectory.id && h.bId === b.trajectory.id) || (h.aId === b.trajectory.id && h.bId === a.trajectory.id),
      );
      expect(pairHits.length).toBe(pairHitsAnyOrder.length);
      const scan = latticeScanPair(a, b, stepS, delta);
      expect(pairHits.length > 0, `${a.trajectory.id}/${b.trajectory.id} 风险对存在性应与独立固定格模型一致 (δ=${delta}, step=${stepS})`).toBe(scan.runs.length > 0);

      if (pairHits.length === 0) continue;
      for (const r of scan.runs) {
        counters.latticeRunsCoverageChecked++;
        const covered = pairHits.some((h) => h.startT <= r.startT + 1e-9 && h.endT >= r.endT - 1e-9);
        expect(covered, `偏移 ${r.offset} 的重叠段 [${r.startT}, ${r.endT}] 必须被报告区间覆盖`).toBe(true);
      }
      for (const h of pairHits) {
        const si = Math.round((h.startT - scan.origin) / stepS);
        const ei = Math.round((h.endT - scan.origin) / stepS);
        expect(Math.abs(scan.origin + si * stepS - h.startT)).toBeLessThan(1e-9);
        expect(Math.abs(scan.origin + ei * stepS - h.endT)).toBeLessThan(1e-9);
        expect(scan.tHitIndices.has(si)).toBe(true);
        expect(scan.tHitIndices.has(ei)).toBe(true);
      }
    }
  }
  return got;
}

/** δ 单调阶梯核验：风险对集合只增不减，且先前报告区间的时间覆盖范围不被缩小。 */
function expectMonotoneLadder(robots: readonly SessionTrajectory[], stepS: number, deltas: readonly number[]): CollisionInterval[][] {
  for (let i = 1; i < deltas.length; i++) expect(deltas[i]!).toBeGreaterThanOrEqual(deltas[i - 1]!);
  const ladderHits: CollisionInterval[][] = [];
  for (const delta of deltas) {
    const hits = expectMatchesLatticeModel(robots, { stepS, toleranceS: delta });
    ladderHits.push(hits);
  }
  for (let i = 1; i < ladderHits.length; i++) {
    counters.monotoneAdjacentRungTransitionsChecked++;
    const prev = ladderHits[i - 1]!;
    const cur = ladderHits[i]!;
    const curPairs = pairSet(cur);
    for (const p of pairSet(prev)) {
      expect(curPairs.has(p), `δ 从 ${deltas[i - 1]} 增至 ${deltas[i]} 时风险对 ${p} 不得消失`).toBe(true);
    }
    for (const ph of prev) {
      const covers = cur.some(
        (ch) => ch.aId === ph.aId && ch.bId === ph.bId && ch.startT <= ph.startT + 1e-9 && ch.endT >= ph.endT - 1e-9,
      );
      expect(covers, `δ 从 ${deltas[i - 1]} 增至 ${deltas[i]} 时区间 [${ph.startT}, ${ph.endT}] 的覆盖不得缩小`).toBe(true);
    }
  }
  return ladderHits;
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 测试过程中实测的离散误差指标（确定性几何/计数数据，收尾写入私有附件） */
/* ------------------------------------------------------------------ */

const measured: Record<string, unknown> = {};
const counters = {
  witnessIntervalsChecked: 0,
  latticePairScansCompared: 0,
  monotoneAdjacentRungTransitionsChecked: 0,
  latticeRunsCoverageChecked: 0,
};

afterAll(() => {
  const dir = resolve(__dirname, '../../../engineering-log/attachments/p1-collision-oracle');
  mkdirSync(dir, { recursive: true });
  measured['coverageCounters'] = counters;
  writeFileSync(resolve(dir, 'oracle-measurements.json'), `${JSON.stringify(measured, null, 2)}\n`, 'utf-8');
});

/* ------------------------------------------------------------------ */
/* 1. Oracle 自检、空输入/不可变性与参数校验                           */
/* ------------------------------------------------------------------ */

describe('独立 Oracle 自检与基础输入契约', () => {
  it('独立位姿采样器与公开 samplePoseAt 在线性、跨 ±π 转向、延迟、多段等待与 gap 保持下一致', () => {
    const plain = makeRobot({
      id: 'P',
      delayS: 0.37,
      geometry: { lengthM: 1.1, widthM: 0.8, offsetX: 0.12, offsetY: -0.08 },
      points: [[0, 1, 2, 2.95], [0.8, 3, 4, -2.85], [2.1, -1, 5, 1.2]],
    });
    const r1 = linearRobot('r1', 0, [1, 2], [3, 2], 1, 0.2).trajectory;
    const r2 = linearRobot('r2', 0, [6, 5], [8, 5], 1.2, -0.4).trajectory;
    const seq = makeRobot({ id: 'SEQ', points: [[0, 1, 2], [1, 3, 2]] });
    seq.routeOptions = [
      { id: 'r1', relPath: 'r1.ghostauto', trajectory: r1 },
      { id: 'r2', relPath: 'r2.ghostauto', trajectory: r2 },
    ];
    seq.sequence = {
      segments: [
        { id: 's1', routeId: 'r1', waitBeforeS: 0.4 },
        { id: 's2', routeId: 'r2', waitBeforeS: 1.5, playS: 0.6 },
      ],
    };
    seq.startDelayS = 0.4;

    const withGap = makeRobot({
      id: 'GAP',
      points: [[0, 0, 0], [1, 1, 0], [2, 2, 0], [3, 3, 0]],
      gaps: [{ startT: 1.2, endT: 2.1, kind: 'gap' }],
    });

    for (const st of [plain, seq, withGap]) {
      for (let i = 0; i <= 400; i++) {
        const t = -0.5 + i * 0.0125;
        const expected = samplePoseAt(st, t);
        const actual = oraclePoseAt(st, t);
        expect(Math.abs(actual.x - expected.x)).toBeLessThan(1e-11);
        expect(Math.abs(actual.y - expected.y)).toBeLessThan(1e-11);
        expect(angleDeltaClose(actual.heading, expected.heading)).toBeLessThan(1e-11);
      }
    }
  });

  it('独立 SAT 自检：平移/旋转不变、交换对称，且角点包含正确', () => {
    const g1 = { lengthM: 1.4, widthM: 0.6, offsetX: 0.1, offsetY: -0.05 };
    const g2 = { lengthM: 0.8, widthM: 1.0, offsetX: 0, offsetY: 0 };
    const rand = mulberry32(20261224);
    for (let i = 0; i < 300; i++) {
      const pa = { x: rand() * 10, y: rand() * 10, heading: (rand() - 0.5) * 12 };
      const pb = { x: pa.x + (rand() - 0.5) * 2.5, y: pa.y + (rand() - 0.5) * 2.5, heading: pa.heading + (rand() - 0.5) * 2 };
      const direct = independentObbOverlap(pa, g1, pb, g2);
      expect(independentObbOverlap(pb, g2, pa, g1)).toBe(direct);
      const shift = { x: 3.7, y: -2.4 };
      // 刚体旋转加平移两组盒子（同时旋转中心与朝向）保持重叠判定
      const c = Math.cos(0.913);
      const s = Math.sin(0.913);
      const rot = (p: Pose2d): Pose2d => ({
        x: shift.x + (p.x * c - p.y * s),
        y: shift.y + (p.x * s + p.y * c),
        heading: p.heading + 0.913,
      });
      expect(independentObbOverlap(rot(pa), g1, rot(pb), g2)).toBe(direct);
    }
  });

  it('空数组返回空数组，单机器人也无碰撞对；深冻结输入不被修改', () => {
    expect(detectCollisions([])).toEqual([]);
    expect(detectCollisions([], { toleranceS: 1, stepS: 0.05 })).toEqual([]);
    const [a, b] = crossing428();
    const onlyA = deepFreeze(a);
    expect(detectCollisions([onlyA], { toleranceS: 1 })).toEqual([]);

    const pair = deepFreeze([a, b]);
    const snapshot = JSON.parse(JSON.stringify(pair)) as unknown;
    const hits = detectCollisions(pair, { toleranceS: 1, stepS: 0.02 });
    expect(hits.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(pair))).toEqual(snapshot);
    expectValidWitnesses(hits, pair, { toleranceS: 1, stepS: 0.02 });
  });

  it('非有限/负公差与非正步长一律抛 RangeError（含空数组输入）', () => {
    const robots = deepFreeze(crossing428());
    for (const stepS of [0, -0, -0.01, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => detectCollisions(robots, { stepS, toleranceS: 0.5 }), `stepS=${String(stepS)}`).toThrow(RangeError);
      expect(() => detectCollisions([], { stepS }), `空数组 stepS=${String(stepS)}`).toThrow(RangeError);
    }
    for (const toleranceS of [-1e-9, -0.01, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => detectCollisions(robots, { stepS: 0.02, toleranceS }), `toleranceS=${String(toleranceS)}`).toThrow(RangeError);
      expect(() => detectCollisions([], { toleranceS }), `空数组 toleranceS=${String(toleranceS)}`).toThrow(RangeError);
    }
  });

  it('合法边界参数：toleranceS=-0 与 0 等价于默认，极小正公差 0.004 不抛错且结果自洽', () => {
    const robots = crossing428();
    expect(detectCollisions(robots)).toEqual(detectCollisions(robots, { toleranceS: 0, stepS: 0.02 }));
    expect(detectCollisions(robots, { toleranceS: -0, stepS: 0.02 })).toEqual(detectCollisions(robots, { toleranceS: 0, stepS: 0.02 }));
    expectMatchesLatticeModel(robots, { stepS: 0.02, toleranceS: 0.004 });
  });
});

/* ------------------------------------------------------------------ */
/* 2. 公差单调性                                                       */
/* ------------------------------------------------------------------ */

describe('公差单调性（同一对/同一组机器人与同一 stepS）', () => {
  const SPEC_LADDER = [0, 0.1, 0.25, 0.5, 0.75, 1.0];

  it('指定阶梯 0→0.1→0.25→0.5→0.75→1.0：多组交叉延迟、旋转与 bumper 偏心下风险对绝不消失', () => {
    const scenarios: Array<{ name: string; robots: SessionTrajectory[]; stepS: number }> = [
      { name: '#428 原交叉', robots: crossing428(0, 0.5), stepS: 0.02 },
      { name: '#428 交换起步延迟', robots: crossing428(0.5, 0), stepS: 0.02 },
      { name: '不同起步延迟组合', robots: crossing428(0.2, 0.7), stepS: 0.05 },
      {
        name: '旋转交叉 + 非零 bumper 偏移',
        robots: [
          makeRobot({ id: 'A', delayS: 0.1, geometry: { lengthM: 1.2, widthM: 0.7, offsetX: 0.15, offsetY: -0.1 }, points: [[0, 2, 2, 0.4], [1.6, 9, 6, 0.9]] }),
          makeRobot({ id: 'B', delayS: 0.6, geometry: { lengthM: 0.8, widthM: 1.1, offsetX: -0.1, offsetY: 0.12 }, points: [[0, 3, 7, -0.5], [1.6, 10, 2, 0.3]] }),
        ],
        stepS: 0.02,
      },
      {
        name: '多折线交叉（两段速度变化）',
        robots: [
          makeRobot({ id: 'A', delayS: 0.05, points: [[0, 2, 3, 0], [0.7, 5, 3.5, 0.3], [1.5, 8, 4, 0]] }),
          makeRobot({ id: 'B', delayS: 0.43, points: [[0, 6, 1, 1.2], [0.8, 6.5, 4, 1.5], [1.5, 7, 7, 1.5]] }),
        ],
        stepS: 0.03,
      },
    ];

    for (const sc of scenarios) {
      const ladder = expectMonotoneLadder(sc.robots, sc.stepS, SPEC_LADDER);
      expect(ladder[0]!.every((h) => h.kind === 'planned')).toBe(true);
    }
  });

  it('非 0.01 整倍公差阶梯（0.004、0.0137、0.1234、0.6666、0.7777 等）同样严格保持单调', () => {
    const nonLatticeLadder = [0, 0.004, 0.0137, 0.1, 0.1234, 0.2507, 0.3333, 0.5003, 0.6666, 0.7777, 0.9999, 1.0];
    const nonMultiples = nonLatticeLadder.filter((d) => Math.abs(d * 100 - Math.round(d * 100)) > 1e-6);
    expect(nonMultiples.length).toBeGreaterThanOrEqual(8);

    const [a1, b1] = crossing428(0, 0.5);
    const [a2, b2] = crossing428(0.17, 0.61);
    const rotA = makeRobot({ id: 'A', delayS: 0.23, points: [[0, 4, 1, 0.3], [1.5, 4, 7, 2.4]] });
    const rotB = makeRobot({ id: 'B', delayS: 0.41, points: [[0, 1, 4, 0], [1.5, 7, 4, 0.8]] });

    for (const [robots, stepS] of [
      [[a1, b1], 0.02],
      [[a2, b2], 0.03],
      [[rotA, rotB], 0.025],
    ] as Array<[SessionTrajectory[], number]>) {
      expectMonotoneLadder(robots, stepS, nonLatticeLadder);
    }
  });

  it('注入固定种子的随机几何与非 0.01 整倍随机公差序列：风险对与区间覆盖单调不减且符合固定格模型', () => {
    const rand = mulberry32(42820261224);
    let totalPairsAtEnd = 0;
    for (let iter = 0; iter < 24; iter++) {
      const makePairMember = (id: string): SessionTrajectory => {
        const n = 3 + Math.floor(rand() * 3);
        const pts: Point[] = [];
        let x = 1.5 + rand() * 8;
        let y = 1.5 + rand() * 5;
        let h = (rand() - 0.5) * 3;
        for (let k = 0; k < n; k++) {
          pts.push([k * 0.65, x, y, h]);
          x += (rand() - 0.5) * 4.5;
          y += (rand() - 0.5) * 4.5;
          h += (rand() - 0.5) * 2;
        }
        return makeRobot({
          id,
          delayS: rand() * 0.8,
          geometry: { lengthM: 0.6 + rand() * 0.7, widthM: 0.6 + rand() * 0.6, offsetX: (rand() - 0.5) * 0.3, offsetY: (rand() - 0.5) * 0.3 },
          points: pts,
          teamAlliance: rand() > 0.5 ? 'red' : 'blue',
        });
      };
      const robots = [makePairMember('A'), makePairMember('B')];
      const raw = Array.from({ length: 10 }, () => rand() * 1.2);
      const deltas = [0, ...raw.sort((x, y) => x - y), 1.3];
      const stepS = [0.02, 0.03, 0.05][iter % 3]!;
      const ladder = expectMonotoneLadder(robots, stepS, deltas);
      totalPairsAtEnd += pairSet(ladder[ladder.length - 1]!).size;
    }
    expect(totalPairsAtEnd).toBeGreaterThan(0);
  }, 20000);
});

/* ------------------------------------------------------------------ */
/* 3. #428 原场景与变体（12×8 m 场地、0.9 m 方车、顺序、同延迟）        */
/* ------------------------------------------------------------------ */

describe('#428 原场景与变体', () => {
  it('原场景（12×8 m 自定义场地、0.9 m 方形交叉）：δ=0 无碰撞，δ=0.5 与 δ=1.0 均保留 0.54–0.96 s 风险窗', () => {
    expect(FIELD_12X8.lengthM).toBe(12);
    expect(FIELD_12X8.widthM).toBe(8);
    expect(obstaclesForField(FIELD_12X8, 'welded')).toEqual([]);

    const [a, b] = crossing428(0, 0.5);
    expect(a.trajectory.geometry).toEqual(SQUARE_09);
    expect(b.trajectory.geometry).toEqual(SQUARE_09);
    expect(detectFieldBounds([a, b], FIELD_12X8, { stepS: 0.02 })).toEqual([]);

    // 物理本质核对：相对偏移 u=-0.5 时，全局 t=0.75 两车同时在 (8,4) 中心重合
    const paStar = oraclePoseAt(a, 0.75);
    const pbStar = oraclePoseAt(b, 0.75 - -0.5);
    expect(Math.abs(paStar.x - 8)).toBeLessThan(1e-12);
    expect(Math.abs(paStar.y - 4)).toBeLessThan(1e-12);
    expect(Math.abs(pbStar.x - 8)).toBeLessThan(1e-12);
    expect(Math.abs(pbStar.y - 4)).toBeLessThan(1e-12);
    expect(independentObbOverlap(paStar, a.trajectory.geometry, pbStar, b.trajectory.geometry)).toBe(true);
    // 该偏移在 δ=0.5 与 δ=1.0 的 ±2δ 允许范围内
    expect(Math.abs(-0.5)).toBeLessThanOrEqual(2 * 0.5);
    expect(Math.abs(-0.5)).toBeLessThanOrEqual(2 * 1.0);

    expect(detectCollisions([a, b])).toEqual([]);
    expect(detectCollisions([a, b], { toleranceS: 0, stepS: 0.02 })).toEqual([]);

    const h05 = expectMatchesLatticeModel([a, b], { stepS: 0.02, toleranceS: 0.5 });
    expect(h05).toHaveLength(1);
    expect(h05[0]!.aId).toBe('A');
    expect(h05[0]!.bId).toBe('B');
    expect(h05[0]!.kind).toBe('tolerance');
    expect(h05[0]!.offsetS).toBeLessThan(0);
    expect(h05[0]!.startT).toBeCloseTo(0.54, 10);
    expect(h05[0]!.endT).toBeCloseTo(0.96, 10);

    const h10 = expectMatchesLatticeModel([a, b], { stepS: 0.02, toleranceS: 1 });
    expect(h10).toHaveLength(1);
    expect(h10[0]!.kind).toBe('tolerance');
    expect(h10[0]!.offsetS).toBeLessThan(0);
    expect(h10[0]!.startT).toBeCloseTo(0.54, 10);
    expect(h10[0]!.endT).toBeCloseTo(0.96, 10);
    expect(h10[0]!.startT).toBeLessThanOrEqual(h05[0]!.startT + 1e-9);
    expect(h10[0]!.endT).toBeGreaterThanOrEqual(h05[0]!.endT - 1e-9);

    // 先跑大 δ 再回到 0.5，结果与首次计算逐字节一致（纯函数、无跨调用缓存残留）
    expect(detectCollisions([a, b], { stepS: 0.02, toleranceS: 0.5 })).toEqual(h05);

    measured['original428'] = {
      fieldM: [FIELD_12X8.lengthM, FIELD_12X8.widthM],
      physicalWitnessAtOffsetMinus05: { t: 0.75, u: -0.5, poseA: paStar, poseB: pbStar },
      delta05: { startT: h05[0]!.startT, endT: h05[0]!.endT, offsetS: h05[0]!.offsetS, kind: h05[0]!.kind },
      delta10: { startT: h10[0]!.startT, endT: h10[0]!.endT, offsetS: h10[0]!.offsetS, kind: h10[0]!.kind },
    };
  });

  it('场地内交叉变体：平移交叉点/变速/不同延迟下，12×8 m 内不出界且单调性、固定格模型全部成立', () => {
    const variants: Array<[cx: number, cy: number, speed: number, da: number, db: number, stepS: number]> = [
      [6, 4, 4, 0, 0.5, 0.02],
      [7.5, 4.2, 3.2, 0.15, 0.65, 0.02],
      [5.5, 4.4, 3.5, 0.3, 0.1, 0.03],
      [8, 3.6, 2.5, 0, 0.2, 0.05],
    ];
    const ladder = [0, 0.1, 0.25, 0.5, 0.75, 1.0];
    for (const [cx, cy, speed, da, db, stepS] of variants) {
      const halfSpan = (speed * 1.5) / 2;
      const a = linearRobot('A', da, [cx - halfSpan, cy], [cx + halfSpan, cy], 1.5);
      const b = linearRobot('B', db, [cx, cy - halfSpan], [cx, cy + halfSpan], 1.5);
      expect(detectFieldBounds([a, b], FIELD_12X8, { stepS: 0.02 })).toEqual([]);
      expectMonotoneLadder([a, b], stepS, ladder);
    }
  });

  it('互换 A/B 输入顺序：无序风险对一致，单区间 offsetS 精确反号且符号对称，关系与见证有效', () => {
    const groups: Array<{ da: number; db: number; deltas: number[] }> = [
      { da: 0, db: 0.5, deltas: [0.1, 0.25, 0.5, 0.75, 1.0] },
      { da: 0.2, db: 0.7, deltas: [0.333, 0.5, 0.95] },
      { da: 0.1, db: 0.4, deltas: [0.37, 0.8] },
    ];
    for (const { da, db, deltas } of groups) {
      for (const delta of deltas) {
        const [a, b] = crossing428(da, db);
        const opts = { toleranceS: delta, stepS: 0.02 };
        const f = expectMatchesLatticeModel([a, b], opts);
        const s = expectMatchesLatticeModel([b, a], opts);
        const uF = new Set(f.map((h) => unorderedKey(h.aId, h.bId)));
        const uS = new Set(s.map((h) => unorderedKey(h.aId, h.bId)));
        expect(uS).toEqual(uF);
        expect(s.every((h) => unorderedKey(h.aId, h.bId) === 'A/B')).toBe(true);

        if (f.length === 1 && s.length === 1) {
          expect(s[0]!.aId).toBe('B');
          expect(s[0]!.bId).toBe('A');
          expect(s[0]!.offsetS).toBeCloseTo(-f[0]!.offsetS, 10);
          if (f[0]!.offsetS === 0) {
            expect(s[0]!.offsetS).toBe(0);
          } else {
            expect(Math.sign(s[0]!.offsetS)).toBe(-Math.sign(f[0]!.offsetS));
          }
          expect(s[0]!.kind).toBe(f[0]!.kind);
          expect(s[0]!.relation).toBe(f[0]!.relation);
          expect(s[0]!.minCenterDistanceM).toBeCloseTo(f[0]!.minCenterDistanceM, 10);
        }
      }
    }

    // 显式钉死 #428 原场景在 δ=0.5 与 δ=1.0 的单区间反号事实
    for (const delta of [0.5, 1.0]) {
      const [a, b] = crossing428(0, 0.5);
      const f = detectCollisions([a, b], { toleranceS: delta, stepS: 0.02 });
      const s = detectCollisions([b, a], { toleranceS: delta, stepS: 0.02 });
      expect(f).toHaveLength(1);
      expect(s).toHaveLength(1);
      expect(f[0]!.offsetS).not.toBe(0);
      expect(Math.sign(s[0]!.offsetS)).toBe(-Math.sign(f[0]!.offsetS));
      expect(Math.abs(s[0]!.offsetS)).toBeCloseTo(Math.abs(f[0]!.offsetS), 12);
    }
  });

  it('同延迟名义碰撞仍归 planned 且 offsetS=0：两车相同 startDelayS 在 δ 扩大时保持名义归属', () => {
    const deltas = [0, 0.1, 0.25, 0.3333, 0.5, 0.75, 1.0];
    for (const delay of [0, 0.3, 0.5]) {
      const robots = crossing428(delay, delay);
      const ladderHits = expectMonotoneLadder(robots, 0.02, deltas);
      const base = ladderHits[0]!;
      expect(base.length).toBeGreaterThan(0);
      for (const hits of ladderHits) {
        expect(hits.length).toBeGreaterThan(0);
        for (const h of hits) {
          expect(h.kind).toBe('planned');
          expect(h.offsetS).toBe(0);
        }
        expect(hits.some((h) => h.startT <= base[0]!.startT + 1e-9 && h.endT >= base[0]!.endT - 1e-9)).toBe(true);
      }
    }

    // 具体数值锚定：delay=0.5 时局部重叠窗 [0.525,0.975] 映到全局 [1.025,1.475]，0.02 格点给出 [1.04,1.46]
    const [a, b] = crossing428(0.5, 0.5);
    const atOne = detectCollisions([a, b], { toleranceS: 1, stepS: 0.02 });
    expect(atOne).toHaveLength(1);
    expect(atOne[0]!.kind).toBe('planned');
    expect(atOne[0]!.offsetS).toBe(0);
    expect(atOne[0]!.startT).toBeCloseTo(1.04, 10);
    expect(atOne[0]!.endT).toBeCloseTo(1.46, 10);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 几何与时序边界                                                   */
/* ------------------------------------------------------------------ */

describe('几何与时序边界', () => {
  it('旋转姿态 OBB 擦边/分离反例：平行薄矩形包围圆与 AABB 重叠但 OBB 分离，任意公差下不误报；压入 0.02 m 则检出', () => {
    const geom: RobotGeometry = { lengthM: 2.0, widthM: 0.4, offsetX: 0, offsetY: 0 };
    const heading = 0.7;
    const nx = -Math.sin(heading);
    const ny = Math.cos(heading);
    const staticPair = (perpDist: number): [SessionTrajectory, SessionTrajectory] => {
      const ax = 4;
      const ay = 4;
      const bx = ax + perpDist * nx;
      const by = ay + perpDist * ny;
      return [
        makeRobot({ id: 'A', geometry: geom, points: [[0, ax, ay, heading], [0.5, ax, ay, heading]] }),
        makeRobot({ id: 'B', geometry: geom, points: [[0, bx, by, heading], [0.5, bx, by, heading]] }),
      ];
    };

    const [sepA, sepB] = staticPair(0.42); // 半宽和 0.4 → 法向净间距 0.02 m
    const pa = oraclePoseAt(sepA, 0);
    const pb = oraclePoseAt(sepB, 0);
    const centerDist = Math.hypot(pa.x - pb.x, pa.y - pb.y);
    const circleR = Math.hypot(geom.lengthM / 2, geom.widthM / 2);
    expect(centerDist).toBeLessThan(2 * circleR); // 包围圆严重重叠
    const boxA = aabbOverlapOfPose(pa, geom);
    const boxB = aabbOverlapOfPose(pb, geom);
    expect(boxA.maxX > boxB.minX && boxB.maxX > boxA.minX && boxA.maxY > boxB.minY && boxB.maxY > boxA.minY).toBe(true); // AABB 重叠
    expect(independentObbOverlap(pa, geom, pb, geom)).toBe(false); // OBB-SAT 分离

    for (const delta of [0, 0.1, 0.5, 1, 3]) {
      expect(detectCollisions([sepA, sepB], { toleranceS: delta, stepS: 0.05 })).toEqual([]);
      expect(detectCollisions([sepB, sepA], { toleranceS: delta, stepS: 0.05 })).toEqual([]);
    }

    const [nearA, nearB] = staticPair(0.38); // 半宽和 0.4 → 重叠 0.02 m
    expect(independentObbOverlap(oraclePoseAt(nearA, 0), geom, oraclePoseAt(nearB, 0), geom)).toBe(true);
    expectMonotoneLadder([nearA, nearB], 0.05, [0, 0.1, 0.5, 1, 3]);
    expect(detectCollisions([nearA, nearB], { toleranceS: 1, stepS: 0.05 })[0]!.kind).toBe('planned');

    // 45° 旋转 0.9 方车与轴对齐 0.9 方车的对角向擦边：SAT 触及阈值外 1 mm 分离、内 1 mm 重叠
    const sq = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };
    const touchDx = 0.45 * Math.SQRT2 + 0.45;
    const rotSquarePair = (dx: number): [SessionTrajectory, SessionTrajectory] => [
      makeRobot({ id: 'A', geometry: sq, points: [[0, 3, 3, Math.PI / 4], [0.4, 3, 3, Math.PI / 4]] }),
      makeRobot({ id: 'B', geometry: sq, points: [[0, 3 + dx, 3, 0], [0.4, 3 + dx, 3, 0]] }),
    ];
    const [outA, outB] = rotSquarePair(touchDx + 1e-3);
    expect(independentObbOverlap(oraclePoseAt(outA, 0), sq, oraclePoseAt(outB, 0), sq)).toBe(false);
    for (const delta of [0, 0.5, 1]) expect(detectCollisions([outA, outB], { toleranceS: delta })).toEqual([]);

    const [inA, inB] = rotSquarePair(touchDx - 1e-3);
    expect(independentObbOverlap(oraclePoseAt(inA, 0), sq, oraclePoseAt(inB, 0), sq)).toBe(true);
    const inHits = expectMatchesLatticeModel([inA, inB], { stepS: 0.02, toleranceS: 0 });
    expect(inHits.length).toBeGreaterThan(0);
  });

  it('接触边界：二值精确共边接触算重叠、±1e-6 m 决定重叠/分离，不附加几何容差', () => {
    const halfSq = { lengthM: 0.5, widthM: 0.5, offsetX: 0, offsetY: 0 };
    const pairAtDx = (dx: number): [SessionTrajectory, SessionTrajectory] => [
      makeRobot({ id: 'A', geometry: halfSq, points: [[0, 2, 2], [0.2, 2, 2]] }),
      makeRobot({ id: 'B', geometry: halfSq, points: [[0, 2 + dx, 2], [0.2, 2 + dx, 2]] }),
    ];

    const [tA, tB] = pairAtDx(0.5); // 边 x=2.25 精确接触
    expect(independentObbOverlap(oraclePoseAt(tA, 0), halfSq, oraclePoseAt(tB, 0), halfSq)).toBe(true);
    const touchHits = expectMatchesLatticeModel([tA, tB], { stepS: 0.05, toleranceS: 0 });
    expect(touchHits).toHaveLength(1);
    expect(touchHits[0]!.startT).toBe(0);
    expect(touchHits[0]!.endT).toBeCloseTo(0.2, 10);

    const [sA, sB] = pairAtDx(0.5 + 1e-6);
    expect(independentObbOverlap(oraclePoseAt(sA, 0), halfSq, oraclePoseAt(sB, 0), halfSq)).toBe(false);
    expect(detectCollisions([sA, sB], { stepS: 0.05, toleranceS: 0 })).toEqual([]);
    expect(detectCollisions([sA, sB], { stepS: 0.05, toleranceS: 0.5 })).toEqual([]);

    const [oA, oB] = pairAtDx(0.5 - 1e-6);
    expect(independentObbOverlap(oraclePoseAt(oA, 0), halfSq, oraclePoseAt(oB, 0), halfSq)).toBe(true);
    expect(detectCollisions([oA, oB], { stepS: 0.05, toleranceS: 0 })).toHaveLength(1);
  });

  it('多段编排：段间等待静止占位参与碰撞（窗口严格落在等待内），且段间不虚构插值路线', () => {
    const r1 = linearRobot('r1', 0, [1, 2], [3, 2], 1, 0).trajectory;
    const r2 = linearRobot('r2', 0, [6, 5], [8, 5], 1, 0).trajectory;
    const a = makeRobot({ id: 'A', delayS: 0.4, points: [[0, 1, 2], [1, 3, 2]] });
    a.routeOptions = [
      { id: 'r1', relPath: 'r1.ghostauto', trajectory: r1 },
      { id: 'r2', relPath: 'r2.ghostauto', trajectory: r2 },
    ];
    a.sequence = {
      segments: [
        { id: 's1', routeId: 'r1', waitBeforeS: 0.4 },
        { id: 's2', routeId: 'r2', waitBeforeS: 1.5 },
      ],
    };

    expect(activeStartT(a)).toBeCloseTo(0.4, 10);
    expect(activeEndT(a)).toBeCloseTo(3.9, 10);
    // seg1 全局 [0.4,1.4] → 等待 [1.4,2.9] 停在 (3,2) → seg2 全局 [2.9,3.9]
    expect(oraclePoseAt(a, 2.0)).toEqual({ x: 3, y: 2, heading: 0 });
    expectPoseClose(samplePoseAt(a, 2.0), { x: 3, y: 2, heading: 0 }, 1e-12);
    expectPoseClose(oraclePoseAt(a, 0.2), { x: 1, y: 2, heading: 0 }, 1e-12);
    expectPoseClose(oraclePoseAt(a, 5.0), { x: 8, y: 5, heading: 0 }, 1e-12);

    // B 沿 x=3 运动并在全局 t=2.1 穿过 y=2（重叠时间窗 [1.875,2.325] 完全位于等待 [1.4,2.9] 内）
    const v = 4;
    const b = makeRobot({ id: 'B', delayS: 1.0, points: [[0, 3, 2 - v * 1.1], [2.2, 3, 2 + v * 1.1]] });
    expect(activeStartT(b)).toBeCloseTo(1.0, 10);
    expect(activeEndT(b)).toBeCloseTo(3.2, 10);
    expect(oraclePoseAt(b, 2.1).y).toBeCloseTo(2, 12);

    const nominalHits = expectMatchesLatticeModel([a, b], { stepS: 0.02, toleranceS: 0 });
    expect(nominalHits.length).toBeGreaterThan(0);
    for (const h of nominalHits) {
      expect(h.startT).toBeGreaterThanOrEqual(1.4 - 1e-9);
      expect(h.endT).toBeLessThanOrEqual(2.9 + 1e-9);
    }
    expect(nominalHits.some((h) => h.startT <= 2.1 && h.endT >= 2.1)).toBe(true);

    for (const delta of [0.5, 1]) {
      expectMatchesLatticeModel([a, b], { stepS: 0.05, toleranceS: delta });
    }

    // 反证不虚构段间连线：若在等待期从 (3,2) 直线插值到 (6,5)，中点 (4.5,3.5) 会被撞到；真实停车则永不撞上
    const midpointPark = makeRobot({ id: 'M', points: [[0, 4.5, 3.5], [6, 4.5, 3.5]] });
    expect(detectCollisions([a, midpointPark], { stepS: 0.02, toleranceS: 0 })).toEqual([]);
  });

  it('悬停/起终点保持：首段开始前停在起点、轨迹结束后停在终点，且保持段参与碰撞扫描', () => {
    // 起点保持：A 延迟 4 s 才从 (4,4) 驶向 (6,4)，B 在 t=2.0 穿过 (4,4)（远早于 A 起步）
    const aStart = linearRobot('A', 4, [4, 4], [6, 4], 1);
    const bEarly = makeRobot({ id: 'B', delayS: 0.5, points: [[0, 4, -2], [3, 4, 10]] }); // y_local = -2+4t_local，局部 1.5 → 全局 2.0
    expect(activeStartT(aStart)).toBe(4);
    expect(oraclePoseAt(aStart, 2.0).x).toBeCloseTo(4, 12);
    expect(oraclePoseAt(bEarly, 2.0).y).toBeCloseTo(4, 12);
    const startHoldHits = expectMatchesLatticeModel([aStart, bEarly], { stepS: 0.02, toleranceS: 0 });
    expect(startHoldHits.length).toBeGreaterThan(0);
    expect(startHoldHits.every((h) => h.endT < activeStartT(aStart))).toBe(true);
    expect(startHoldHits.some((h) => h.startT <= 2.0 && h.endT >= 2.0)).toBe(true);

    // 终点保持（悬停占位）：A 在 t=1.0 结束于 (4,4) 后保持不动，B 在 t=3.0 穿过 (4,4)
    const aEnd = linearRobot('A', 0, [7, 4], [4, 4], 1);
    const bLate = makeRobot({ id: 'B', delayS: 0, points: [[0, 4, -8], [6, 4, 16]] }); // y_local = -8+4t_local，局部 3.0 → 全局 3.0
    expect(activeEndT(aEnd)).toBe(1);
    expect(oraclePoseAt(aEnd, 3.0)).toEqual({ x: 4, y: 4, heading: 0 });
    expect(oraclePoseAt(bLate, 3.0).y).toBeCloseTo(4, 12);
    const endHoldHits = expectMatchesLatticeModel([aEnd, bLate], { stepS: 0.02, toleranceS: 0 });
    expect(endHoldHits.length).toBeGreaterThan(0);
    expect(endHoldHits.every((h) => h.startT > activeEndT(aEnd))).toBe(true);
    expect(endHoldHits.some((h) => h.startT <= 3.0 && h.endT >= 3.0)).toBe(true);

    // 纯悬停（全程零速度静止样本）且公差扩大仍保留
    const hover1 = makeRobot({ id: 'H1', points: [[0, 4, 4], [2, 4, 4]] });
    const hover2 = makeRobot({ id: 'H2', delayS: 0.3, points: [[0, 4.2, 4.1], [2, 4.2, 4.1]] });
    const hoverLadder = expectMonotoneLadder([hover1, hover2], 0.05, [0, 0.1, 0.5, 1]);
    expect(hoverLadder[0]!.length).toBeGreaterThan(0);
  });

  it('同一对的不相邻 nominal 与 tolerance 窗口各自归类：planned 恒 offsetS=0，tolerance 独立保留，±2δ 端点偏移合法', () => {
    const a = makeRobot({ id: 'A', delayS: 0, points: [[0, 2.137, 4.812], [2, 6.671, 3.594], [4, 1.954, 5.035]] });
    const b = makeRobot({ id: 'B', delayS: 0.4, points: [[0, 3.869, 2.363], [2, 3.048, 5.217], [4, 7.377, 3.479]] });
    const ladderHits = expectMonotoneLadder([a, b], 0.02, [0, 0.1, 0.25, 0.5, 0.75, 1.0]);
    expect(ladderHits[0]!.length).toBeGreaterThan(0);
    expect(ladderHits[0]!.every((h) => h.kind === 'planned' && h.offsetS === 0)).toBe(true);

    const at05 = detectCollisions([a, b], { toleranceS: 0.5, stepS: 0.02 });
    expectValidWitnesses(at05, [a, b], { toleranceS: 0.5, stepS: 0.02 });
    const planned = at05.filter((h) => h.kind === 'planned');
    const tolOnly = at05.filter((h) => h.kind === 'tolerance');
    expect(planned.length).toBeGreaterThan(0);
    expect(tolOnly.length).toBeGreaterThan(0);
    expect(planned.every((h) => h.offsetS === 0)).toBe(true);
    expect(tolOnly.every((h) => h.offsetS !== 0 && Math.abs(h.offsetS) <= 1 + 1e-9)).toBe(true);
    // 两簇在时间上分离：各自保持独立区间、不互相改写 kind
    expect(tolOnly.some((th) => planned.every((ph) => ph.startT > th.endT || th.startT > ph.endT))).toBe(true);
    // 覆盖名义 δ=0 区间的 planned 窗口仍在
    expect(planned.some((h) => h.startT <= ladderHits[0]![0]!.startT + 1e-9 && h.endT >= ladderHits[0]![0]!.endT - 1e-9)).toBe(true);

    measured['mixedPlannedAndToleranceSamePair'] = at05.map((h) => ({
      startT: h.startT,
      endT: h.endT,
      kind: h.kind,
      offsetS: h.offsetS,
    }));
  });

  it('三车组合互不遮蔽：planned 与 tolerance 风险对并存、关系标签正确、输入排列不改变无序风险对与关系', () => {
    const build = (): [SessionTrajectory, SessionTrajectory, SessionTrajectory] => [
      makeRobot({ id: 'A', delayS: 0, points: [[0, 5, 4], [1.5, 11, 4]], teamAlliance: 'blue' }),
      makeRobot({ id: 'B', delayS: 0.5, points: [[0, 8, 1], [1.5, 8, 7]], teamAlliance: 'blue' }),
      makeRobot({ id: 'C', delayS: 0.72, points: [[0, 9.826, 3.998], [1.5, 8.136, 6.53]], teamAlliance: 'red' }),
    ];

    const [a, b, c] = build();
    const ladder = expectMonotoneLadder([a, b, c], 0.02, [0, 0.1, 0.25, 0.5, 0.75, 1.0]);
    const at0 = ladder[0]!;
    const at05 = detectCollisions([a, b, c], { toleranceS: 0.5, stepS: 0.02 });
    const at10 = ladder[ladder.length - 1]!;

    const expectedAt0 = new Set([unorderedKey('A', 'C'), unorderedKey('B', 'C')]);
    expect(new Set(at0.map((h) => unorderedKey(h.aId, h.bId)))).toEqual(expectedAt0);
    expect(at0.every((h) => h.kind === 'planned')).toBe(true);

    const expectedAll = new Set([unorderedKey('A', 'B'), unorderedKey('A', 'C'), unorderedKey('B', 'C')]);
    for (const hits of [at05, at10]) {
      expect(new Set(hits.map((h) => unorderedKey(h.aId, h.bId)))).toEqual(expectedAll);
      const ab = hits.filter((h) => unorderedKey(h.aId, h.bId) === unorderedKey('A', 'B'));
      const ac = hits.filter((h) => unorderedKey(h.aId, h.bId) === unorderedKey('A', 'C'));
      const bc = hits.filter((h) => unorderedKey(h.aId, h.bId) === unorderedKey('B', 'C'));
      expect(ab.some((h) => h.kind === 'tolerance')).toBe(true);
      expect(ac.some((h) => h.kind === 'planned')).toBe(true);
      expect(bc.length).toBeGreaterThan(0);
      for (const h of ab) expect(h.relation).toBe('teammates');
      for (const h of ac) expect(h.relation).toBe('opponents');
      for (const h of bc) expect(h.relation).toBe('opponents');
    }

    const permutations: Array<[SessionTrajectory, SessionTrajectory, SessionTrajectory]> = [
      [c, a, b],
      [b, c, a],
      [c, b, a],
      [a, c, b],
    ];
    for (const perm of permutations) {
      for (const delta of [0, 0.5, 1]) {
        const orig = detectCollisions([a, b, c], { toleranceS: delta, stepS: 0.02 });
        const permHits = expectMatchesLatticeModel(perm, { stepS: 0.02, toleranceS: delta });
        const signature = (arr: CollisionInterval[]) =>
          arr.map((h) => `${unorderedKey(h.aId, h.bId)}:${h.relation}`).sort();
        expect(signature(permHits)).toEqual(signature(orig));
      }
    }
  });

  it('队伍关系分类：teamAlliance 未设置按 blue 处理（unset 与 blue 为队友、与 red 为对手、red 与 red 为队友）', () => {
    const makeAt = (id: string, x: number, alliance?: Alliance): SessionTrajectory => {
      const st = makeRobot({ id, points: [[0, x, 4], [0.5, x, 4]] });
      if (alliance !== undefined) st.teamAlliance = alliance;
      return st;
    };
    const u1 = makeAt('u1', 4);
    const b1 = makeAt('b1', 4.2, 'blue');
    const r1 = makeAt('r1', 4.1, 'red');
    const r2 = makeAt('r2', 3.9, 'red');

    const hitsUU = detectCollisions([u1, makeAt('u2', 4.1)]);
    expect(hitsUU.length).toBeGreaterThan(0);
    expect(hitsUU.every((h) => h.relation === 'teammates')).toBe(true);

    const hitsUB = detectCollisions([u1, b1]);
    expect(hitsUB.length).toBeGreaterThan(0);
    expect(hitsUB.every((h) => h.relation === 'teammates')).toBe(true);

    const hitsUR = expectMatchesLatticeModel([u1, r1], { toleranceS: 0.2 });
    expect(hitsUR.length).toBeGreaterThan(0);
    expect(hitsUR.every((h) => h.relation === 'opponents')).toBe(true);

    const hitsRR = detectCollisions([r1, r2]);
    expect(hitsRR.length).toBeGreaterThan(0);
    expect(hitsRR.every((h) => h.relation === 'teammates')).toBe(true);
  });

  it('障碍物与出界检查不回归，且与机器人间碰撞互不遮蔽', () => {
    const HUB: FieldObstacle = {
      id: 'test-hub',
      name: 'Test Hub',
      hull: [
        { x: 2, y: 2 },
        { x: 3, y: 2 },
        { x: 3, y: 3 },
        { x: 2, y: 3 },
      ],
      zMinM: 0,
      zMaxM: 1,
    };
    expect(BOUNDS_TOLERANCE_M).toBe(0.0762);

    const grazer = (overlapM: number, id: string): SessionTrajectory =>
      makeRobot({ id, points: [[0, 2 - 0.45 + overlapM, 2.5], [1, 2 - 0.45 + overlapM, 2.5]] });

    const deepGraze = grazer(0.08, 'deep-graze'); // 0.08 ≥ 0.0762 → 报警
    const obsHits = detectObstacleCollisions([deepGraze], [HUB], { stepS: 0.05 });
    expect(obsHits).toHaveLength(1);
    expect(obsHits[0]!.obstacleId).toBe('test-hub');
    expect(obsHits[0]!.maxPenetrationM).toBeCloseTo(0.08, 6);
    const boxAtWorst = independentBox(obsHits[0]!.worstPose, deepGraze.trajectory.geometry);
    expect(independentPolygonMtvDepth(boxAtWorst.corners, HUB.hull)).toBeCloseTo(obsHits[0]!.maxPenetrationM, 9);

    const shallowGraze = grazer(0.05, 'shallow-graze'); // 0.05 < 0.0762 → 宽容静音
    expect(detectObstacleCollisions([shallowGraze], [HUB], { stepS: 0.05 })).toEqual([]);

    // 内置赛季障碍物数据仍可用：选一个形心处 MTV 深度足够的真实障碍物做驻停重叠核对
    const realObstacles = obstaclesForField(REBUILT_2026, 'welded');
    expect(realObstacles.length).toBeGreaterThan(0);
    let picked: FieldObstacle | undefined;
    let centroid = { x: 0, y: 0 };
    for (const o of realObstacles) {
      if (o.hull.length < 3) continue;
      const c = o.hull.reduce((acc, p) => ({ x: acc.x + p.x / o.hull.length, y: acc.y + p.y / o.hull.length }), { x: 0, y: 0 });
      const probePose = { x: c.x, y: c.y, heading: 0 };
      const b = independentBox(probePose, SQUARE_09);
      if (independentPolygonMtvDepth(b.corners, o.hull) > BOUNDS_TOLERANCE_M + 0.05) {
        picked = o;
        centroid = c;
        break;
      }
    }
    expect(picked, '内置障碍物集中至少一个能容纳明显穿透的测试点').toBeDefined();
    if (picked) {
      const parkedInside = makeRobot({ id: 'real-obs-park', points: [[0, centroid.x, centroid.y], [1, centroid.x, centroid.y]] });
      const realHits = detectObstacleCollisions([parkedInside], realObstacles, { stepS: 0.05 });
      expect(realHits.some((h) => h.obstacleId === picked!.id)).toBe(true);
    }

    // 自定义 12×8 场地出界：0.07 m 静音、0.0762 m（精确 3 in）与 0.08 m 报警、旋转 OBB 侵深核对
    const parkedFar = (overM: number, id: string): SessionTrajectory => {
      const x = FIELD_12X8.lengthM - SQUARE_09.lengthM / 2 + overM;
      return makeRobot({ id, points: [[0, x, 4], [1, x, 4]] });
    };
    expect(detectFieldBounds([parkedFar(0.07, 'f07')], FIELD_12X8, { stepS: 0.05 })).toEqual([]);
    expect(detectFieldBounds([parkedFar(0.0762, 'f-exact')], FIELD_12X8, { stepS: 0.05 })).toHaveLength(1);
    const f08 = detectFieldBounds([parkedFar(0.08, 'f08')], FIELD_12X8, { stepS: 0.05 });
    expect(f08).toHaveLength(1);
    expect(f08[0]!.edges).toContain('far');
    expect(f08[0]!.maxPenetrationM).toBeCloseTo(0.08, 9);

    const rotOut = makeRobot({ id: 'rot-out', points: [[0, 11.8, 4, Math.PI / 4], [1, 11.8, 4, Math.PI / 4]] });
    const rotBounds = detectFieldBounds([rotOut], FIELD_12X8, { stepS: 0.05 });
    expect(rotBounds.length).toBeGreaterThan(0);
    const rb = independentBox(samplePoseAt(rotOut, 0), SQUARE_09);
    expect(rotBounds[0]!.maxPenetrationM).toBeCloseTo(rb.maxX - FIELD_12X8.lengthM, 9);

    // 互不遮蔽：两台机器人同时在场地外（或同时在障碍物上）且彼此相撞 → 三类检查各自完整报告
    const out1 = makeRobot({ id: 'out1', points: [[0, 12.3, 3], [0.5, 12.3, 3]] });
    const out2 = makeRobot({ id: 'out2', points: [[0, 12.6, 3], [0.5, 12.6, 3]] });
    const mutualOutHits = expectMatchesLatticeModel([out1, out2], { stepS: 0.02, toleranceS: 0.5 });
    expect(mutualOutHits.length).toBeGreaterThan(0);
    const boundsBoth = detectFieldBounds([out1, out2], FIELD_12X8, { stepS: 0.05 });
    expect(new Set(boundsBoth.map((b) => b.robotId))).toEqual(new Set(['out1', 'out2']));

    const onHub1 = makeRobot({ id: 'hub1', points: [[0, 2.5, 2.5], [1, 2.5, 2.5]] });
    const onHub2 = makeRobot({ id: 'hub2', points: [[0, 2.65, 2.5], [1, 2.65, 2.5]] });
    const mutualHubHits = expectMatchesLatticeModel([onHub1, onHub2], { stepS: 0.05, toleranceS: 0.2 });
    expect(mutualHubHits.length).toBeGreaterThan(0);
    const obsBoth = detectObstacleCollisions([onHub1, onHub2], [HUB], { stepS: 0.05 });
    expect(new Set(obsBoth.map((o) => o.robotId))).toEqual(new Set(['hub1', 'hub2']));
  });
});

/* ------------------------------------------------------------------ */
/* 5. 采样步长与网格离散误差边界（实测数值写入私有日志与附件）           */
/* ------------------------------------------------------------------ */

/** 在 δ=0 构造局部穿过重叠中心时刻精确已知的十字交叉：全局重叠时间窗宽度 W = 1.8 / v，中心 tc。 */
function timedCrossingAtDeltaZero(stepS: number, windowWidthS: number, phaseInCell: number): {
  a: SessionTrajectory;
  b: SessionTrajectory;
  tc: number;
  windowWidthS: number;
} {
  const v = 1.8 / windowWidthS;
  const k = 100; // 保证 tc 远离 0，从而 dB = tc - 1 > 0，origin = min(0, dB) = 0
  const tc = k * stepS + phaseInCell * stepS;
  const dB = tc - 1.0; // B 局部 1.0 s 时位于 x=5 → 全局 dB + 1.0 = tc 穿过 (5,4)
  const a = makeRobot({ id: 'A', delayS: 0, points: [[0, 5, 4], [4, 5, 4]] });
  const b = makeRobot({ id: 'B', delayS: dB, points: [[0, 5 - v, 4], [2, 5 + v, 4]] });
  return { a, b, tc, windowWidthS };
}

describe('采样步长与网格离散误差边界（实测记录）', () => {
  it('stepS 时间格边界：重叠窗宽 > stepS 全相位必检出；窗宽 0.5*stepS 居中格间漏检但连续/细步长可证实', () => {
    const guaranteed: Array<{ stepS: number; windowWidthS: number; ratio: number; phasesTested: number; detectedCount: number }> = [];
    for (const stepS of [0.02, 0.05]) {
      for (const windowWidthS of [stepS + 0.001, 2 * stepS]) {
        let detectedCount = 0;
        for (let p = 0; p < 10; p++) {
          const phase = p * 0.1;
          const { a, b, tc } = timedCrossingAtDeltaZero(stepS, windowWidthS, phase);
          expect(activeStartT(a)).toBe(0);
          expect(Math.min(activeStartT(a), activeStartT(b))).toBe(0);
          // 独立 SAT 证实重叠窗中心真实重叠、两端外侧分离
          expect(independentObbOverlap(oraclePoseAt(a, tc), a.trajectory.geometry, oraclePoseAt(b, tc), b.trajectory.geometry)).toBe(true);
          const halfW = windowWidthS / 2;
          expect(independentObbOverlap(oraclePoseAt(a, tc - halfW - 1e-4), a.trajectory.geometry, oraclePoseAt(b, tc - halfW - 1e-4), b.trajectory.geometry)).toBe(false);
          expect(independentObbOverlap(oraclePoseAt(a, tc + halfW + 1e-4), a.trajectory.geometry, oraclePoseAt(b, tc + halfW + 1e-4), b.trajectory.geometry)).toBe(false);

          const hits = detectCollisions([a, b], { stepS, toleranceS: 0 });
          if (hits.length > 0) detectedCount++;
          expect(hits.length, `窗宽 ${windowWidthS} > stepS ${stepS}、相位 ${phase} 必检出`).toBeGreaterThan(0);
          expectValidWitnesses(hits, [a, b], { stepS, toleranceS: 0 });
        }
        expect(detectedCount).toBe(10);
        guaranteed.push({ stepS, windowWidthS, ratio: windowWidthS / stepS, phasesTested: 10, detectedCount });
      }

      // 居中格间漏检：窗宽 0.5*stepS，中心在相邻格点正中间 → 距最近格点 0.25*stepS 净余量
      const { a, b, tc } = timedCrossingAtDeltaZero(stepS, 0.5 * stepS, 0.5);
      expect(independentObbOverlap(oraclePoseAt(a, tc), a.trajectory.geometry, oraclePoseAt(b, tc), b.trajectory.geometry)).toBe(true);
      const coarse = expectMatchesLatticeModel([a, b], { stepS, toleranceS: 0 });
      expect(coarse).toEqual([]);
      // 同一物理场景把步长缩小 20 倍即可检出，证明漏检仅来自 stepS 采样离散而非几何错误
      const fine = detectCollisions([a, b], { stepS: stepS / 20, toleranceS: 0 });
      expect(fine.length).toBeGreaterThan(0);
      expectValidWitnesses(fine, [a, b], { stepS: stepS / 20 });
      measured[`timeGridGuaranteed_step_${stepS}`] = guaranteed.filter((g) => g.stepS === stepS);
      measured[`timeGridSubStepMiss_step_${stepS}`] = {
        windowWidthS: 0.5 * stepS,
        overlapCenterT: tc,
        coarseStepDetected: coarse.length,
        fineStep: stepS / 20,
        fineStepDetectedIntervals: fine.length,
      };
    }
  });

  it('stepS 检出率实测矩阵：8 档窗宽比 × 20 档相位（连续重叠由独立 SAT 核实）', () => {
    const ratios = [0.25, 0.5, 0.75, 0.9, 0.99, 1.0, 1.01, 1.1];
    const phases = Array.from({ length: 20 }, (_, i) => i * 0.05);
    const matrix: Array<{
      stepS: number;
      ratio: number;
      overlapWindowS: number;
      phasesTested: number;
      detectedCount: number;
      detectedRate: number;
    }> = [];

    for (const stepS of [0.02, 0.05]) {
      for (const ratio of ratios) {
        const windowWidthS = ratio * stepS;
        let detectedCount = 0;
        for (const phase of phases) {
          const { a, b, tc } = timedCrossingAtDeltaZero(stepS, windowWidthS, phase);
          // 每格核对独立连续重叠窗中心确实重叠，确认样本确属连续风险
          expect(independentObbOverlap(oraclePoseAt(a, tc), a.trajectory.geometry, oraclePoseAt(b, tc), b.trajectory.geometry)).toBe(true);
          const hits = detectCollisions([a, b], { stepS, toleranceS: 0 });
          if (hits.length > 0) detectedCount++;
        }
        matrix.push({
          stepS,
          ratio,
          overlapWindowS: windowWidthS,
          phasesTested: phases.length,
          detectedCount,
          detectedRate: detectedCount / phases.length,
        });
      }
    }
    // 理论保证核对：窗宽严格大于 stepS + 2mm 时所有相位 100% 检出；窗宽 ≤ 0.5*stepS 不可能 100%
    for (const row of matrix) {
      if (row.overlapWindowS >= row.stepS + 0.002) expect(row.detectedCount).toBe(row.phasesTested);
      if (row.ratio <= 0.5) expect(row.detectedCount).toBeLessThan(row.phasesTested);
    }
    measured['timeGridDetectionMatrix'] = matrix;
  });

  it('非 0.01 整倍 δ 的 0.01 偏移格端点间隙：连续风险在 δ=0.3333 已存在，固定偏移格至 δ=0.335 检出且之后单调不消失', () => {
    const hw = 0.00225; // 单车重叠局部时间半宽；相对偏移重叠全宽 = 4*hw = 0.009 s，中心 u_c = 0.67 → U=[0.6655, 0.6745]
    const v = 0.9 / hw; // 400 m/s（0.00225*400 = 0.9 精确）
    const c = 0.05; // 局部穿过原点时刻
    const dA = 0.67;
    const dB = 0;
    const a = makeRobot({ id: 'A', delayS: dA, points: [[0, -c * v, 0], [2 * c, c * v, 0]] });
    const b = makeRobot({ id: 'B', delayS: dB, points: [[0, 0, -c * v], [2 * c, 0, c * v]] });
    const stepS = 0.002;

    // 连续偏移物理见证：u*=0.666 严格位于 ±2*0.3333 = ±0.6666 内，且位于重叠窗 [0.6655,0.6745] 内
    const uStar = 0.666;
    const iA = dA + c; // 0.72
    const iB = dB + uStar + c; // 0.716
    const tStar = (iA + iB) / 2; // 两局部重叠窗中点 0.718
    expect(Math.abs(uStar)).toBeLessThan(2 * 0.3333);
    const paContinuous = samplePoseAt(a, tStar);
    const pbContinuous = samplePoseAt(b, tStar - uStar);
    expect(independentObbOverlap(paContinuous, a.trajectory.geometry, pbContinuous, b.trajectory.geometry)).toBe(true);
    expect(independentObbOverlap(oraclePoseAt(a, tStar), a.trajectory.geometry, oraclePoseAt(b, tStar - uStar), b.trajectory.geometry)).toBe(true);

    // 0.01 固定偏移格在 δ=0.3333 时的最大正偏移为 0.66（不在 U 内），下一个格点 0.67 超出 2δ=0.6666
    const latticeCountSmall = Math.floor((2 * 0.3333) / 0.01 + 1e-9);
    expect(latticeCountSmall).toBe(66);
    const latticeMaxSmall = latticeCountSmall * 0.01;
    expect(Math.abs(latticeMaxSmall - 0.66)).toBeLessThan(1e-12);
    expect(latticeMaxSmall).toBeLessThan(0.6655); // 0.66 落在重叠偏移窗左侧之外
    expect(0.67).toBeGreaterThan(2 * 0.3333); // 0.67 尚未进入 ±2δ 窗口

    const ladder = [0, 0.33, 0.3333, 0.334, 0.335, 0.34, 0.5, 0.75, 1.0];
    const ladderHits = expectMonotoneLadder([a, b], stepS, ladder);
    expect(ladderHits[0]).toEqual([]); // δ=0
    expect(ladderHits[ladder.indexOf(0.3333)]).toEqual([]); // 连续风险存在但固定偏移格端点间隙内漏采
    expect(ladderHits[ladder.indexOf(0.334)]).toEqual([]); // 2δ=0.668 仍未把格点 0.67 纳入
    const foundAt335 = ladderHits[ladder.indexOf(0.335)]!;
    expect(foundAt335.length).toBeGreaterThan(0);
    expect(foundAt335.some((h) => Math.abs(h.offsetS - 0.67) < 1e-9)).toBe(true);
    for (const later of [0.335, 0.34, 0.5, 0.75, 1.0]) {
      expect(ladderHits[ladder.indexOf(later)]!.length).toBeGreaterThan(0);
    }

    measured['offsetLatticeEndpointGap'] = {
      overlapOffsetWindowU: [0.6655, 0.6745],
      continuousWitnessAtDelta03333: { t: tStar, u: uStar, allowedHalfWidth2Delta: 2 * 0.3333 },
      latticeQuantumS: 0.01,
      latticeMaxOffsetAtDelta03333: latticeMaxSmall,
      endpointGapS: +(2 * 0.3333 - latticeMaxSmall).toFixed(10),
      nextLatticePointBeyondWindowS: +(0.67 - 2 * 0.3333).toFixed(10),
      detectionCountByDelta: Object.fromEntries(ladder.map((d, i) => [String(d), ladderHits[i]!.length])),
      firstLatticeHitOffsetAtDelta0335: foundAt335[0]!.offsetS,
      note: '固定 0.01 s 偏移格为 detect.ts 头注释明示契约（保证 δ 扩大时格点嵌套、消除 #428）；本用例量化端点间隙上界 <0.01 s 的离散代价，非产品缺陷。',
    };
  });

  it('连续偏移切片对照：固定全局时刻 t 下连续 u 的重叠区间由独立 SAT 直接测得，不落在 0.01 格点假设上', () => {
    const [a, b] = crossing428(0, 0.5);
    const slices: Array<{ t: number; uMin: number; uMax: number; interiorSamplesVerified: number; outsideMarginsSeparated: boolean }> = [];
    const du = 0.0002;
    for (const t of [0.6, 0.7, 0.75, 0.8, 0.9]) {
      let uMin = Infinity;
      let uMax = -Infinity;
      let interiorCount = 0;
      for (let k = 0; k * du <= 3.0 + 1e-12; k++) {
        const u = -1.5 + k * du;
        const pa = oraclePoseAt(a, t);
        const pb = oraclePoseAt(b, t - u);
        if (independentObbOverlap(pa, a.trajectory.geometry, pb, b.trajectory.geometry)) {
          if (u < uMin) uMin = u;
          if (u > uMax) uMax = u;
          interiorCount++;
        }
      }
      expect(Number.isFinite(uMin)).toBe(true);
      expect(uMax).toBeGreaterThan(uMin);
      // 每个切片内非单点区间，抽取内部 11 个等距点复核 SAT 均为 true
      for (let s = 0; s <= 10; s++) {
        const u = uMin + ((uMax - uMin) * s) / 10;
        // 浮点边界端点向内收 1e-6 避免贴边 ULP
        const uIn = Math.min(uMax - 1e-6, Math.max(uMin + 1e-6, u));
        expect(independentObbOverlap(oraclePoseAt(a, t), a.trajectory.geometry, oraclePoseAt(b, t - uIn), b.trajectory.geometry)).toBe(true);
      }
      const outsideLo = uMin - 0.002;
      const outsideHi = uMax + 0.002;
      const loSeparated = !independentObbOverlap(oraclePoseAt(a, t), a.trajectory.geometry, oraclePoseAt(b, t - outsideLo), b.trajectory.geometry);
      const hiSeparated = !independentObbOverlap(oraclePoseAt(a, t), a.trajectory.geometry, oraclePoseAt(b, t - outsideHi), b.trajectory.geometry);
      expect(loSeparated && hiSeparated).toBe(true);

      // 这些连续重叠偏移中至少一部分在 δ=0.5 允许范围 ±1.0 内，且 detectCollisions 在 δ=0.5 全部报出该对风险
      expect(uMin).toBeGreaterThanOrEqual(-1.0);
      expect(uMax).toBeLessThanOrEqual(1.0);
      slices.push({ t, uMin: +uMin.toFixed(6), uMax: +uMax.toFixed(6), interiorSamplesVerified: interiorCount, outsideMarginsSeparated: true });
    }
    measured['continuousOffsetSlicesCrossing428'] = slices;
    expect(detectCollisions([a, b], { toleranceS: 0.5, stepS: 0.02 }).length).toBeGreaterThan(0);
  });
});
