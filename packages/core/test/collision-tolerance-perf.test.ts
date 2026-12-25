import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  activeStartT,
  detectCollisions,
  makeSession,
  samplePoseAt,
  type CollisionInterval,
  type Pose2d,
  type RobotGeometry,
  type SessionTrajectory,
  type Trajectory,
  type TrajectorySample,
} from '../src';
import { obbOverlap, poseToObb } from '../src/collision/obb';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type RawRef = {
  startT: number;
  endT: number;
  minCenterDistanceM: number;
  closestT: number;
  closestA: Pose2d;
  closestB: Pose2d;
  offsetS: number;
  nominal: boolean;
};

/**
 * Straight, unpruned reference implementing the fixed-lattice contract (#428):
 * offsets k * 0.01 for integer |k| <= floor(2δ / 0.01 + 1e-9), times
 * origin + index * step over [origin - 2δ, endMax + 2δ], exact samplePoseAt and
 * OBB-SAT, gap-1 bridging and nominal-priority merging.
 */
function referenceDetect(robots: readonly SessionTrajectory[], stepS = 0.02, toleranceS = 0): CollisionInterval[] {
  if (!Number.isFinite(stepS) || stepS <= 0) throw new RangeError('stepS must be a positive finite number');
  if (!Number.isFinite(toleranceS) || toleranceS < 0) throw new RangeError('toleranceS must be a non-negative finite number');
  const poseCache = robots.map(() => new Map<number, Pose2d>());
  const obbCache = robots.map(() => new Map<number, ReturnType<typeof poseToObb>>());
  const memoPose = (ri: number, t: number): Pose2d => {
    const map = poseCache[ri]!;
    let p = map.get(t);
    if (!p) {
      p = samplePoseAt(robots[ri]!, t);
      map.set(t, p);
    }
    return p;
  };
  const memoObb = (ri: number, t: number): ReturnType<typeof poseToObb> => {
    const map = obbCache[ri]!;
    let o = map.get(t);
    if (!o) {
      o = poseToObb(memoPose(ri, t), robots[ri]!.trajectory.geometry);
      map.set(t, o);
    }
    return o;
  };
  const out: CollisionInterval[] = [];
  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      const a = robots[i]!;
      const b = robots[j]!;
      const origin = Math.min(activeStartT(a), activeStartT(b));
      const from = origin - (toleranceS > 0 ? 2 * toleranceS : 0);
      const to = Math.max(activeEndT(a), activeEndT(b)) + (toleranceS > 0 ? 2 * toleranceS : 0);
      const count = toleranceS > 0 ? Math.floor(2 * toleranceS / 0.01 + 1e-9) : 0;
      const firstIndex = Math.ceil((from - origin) / stepS - 1e-9);
      const lastIndex = Math.floor((to - origin) / stepS + 1e-9);
      const raw: RawRef[] = [];
      for (let ki = 0; ki < 2 * count + 1; ki++) {
        const k = ki - count;
        const offset = k === 0 ? 0 : k * 0.01;
        let open: RawRef | undefined;
        let prevIndex = 0;
        for (let index = firstIndex; index <= lastIndex; index++) {
          const t = origin + index * stepS;
          const tB = t - offset;
          if (!obbOverlap(memoObb(i, t), memoObb(j, tB))) continue;
          const pa = memoPose(i, t);
          const pb = memoPose(j, tB);
          const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
          if (!open || index - prevIndex > 2) {
            if (open) raw.push(open);
            open = {
              startT: t,
              endT: t,
              minCenterDistanceM: d,
              closestT: t,
              closestA: pa,
              closestB: pb,
              offsetS: offset,
              nominal: offset === 0,
            };
          } else {
            open.endT = t;
            if (d < open.minCenterDistanceM) {
              open.minCenterDistanceM = d;
              open.closestT = t;
              open.closestA = pa;
              open.closestB = pb;
            }
          }
          prevIndex = index;
        }
        if (open) raw.push(open);
      }
      if (raw.length === 0) continue;
      raw.sort((x, y) => x.startT - y.startT);
      const canonicalDirection = a.trajectory.id <= b.trajectory.id ? 1 : -1;
      const merged: RawRef[] = [];
      for (const interval of raw) {
        const cur = merged[merged.length - 1];
        if (cur && interval.startT <= cur.endT + 1.5 * stepS) {
          cur.endT = Math.max(cur.endT, interval.endT);
          const prefer =
            (interval.nominal && !cur.nominal) ||
            (interval.nominal === cur.nominal &&
              (interval.minCenterDistanceM < cur.minCenterDistanceM ||
                (interval.minCenterDistanceM === cur.minCenterDistanceM &&
                  (interval.closestT < cur.closestT ||
                    (interval.closestT === cur.closestT &&
                      interval.offsetS * canonicalDirection < cur.offsetS * canonicalDirection)))));
          if (prefer) {
            cur.minCenterDistanceM = interval.minCenterDistanceM;
            cur.closestT = interval.closestT;
            cur.closestA = interval.closestA;
            cur.closestB = interval.closestB;
            cur.offsetS = interval.offsetS;
          }
          cur.nominal = cur.nominal || interval.nominal;
        } else {
          merged.push({ ...interval });
        }
      }
      const aTeam = a.teamAlliance ?? 'blue';
      const bTeam = b.teamAlliance ?? 'blue';
      for (const m of merged) {
        out.push({
          aId: a.trajectory.id,
          bId: b.trajectory.id,
          startT: m.startT,
          endT: m.endT,
          minCenterDistanceM: m.minCenterDistanceM,
          closestT: m.closestT,
          closestA: m.closestA,
          closestB: m.closestB,
          kind: m.nominal ? 'planned' : 'tolerance',
          relation: aTeam === bTeam ? 'teammates' : 'opponents',
          offsetS: m.offsetS,
          toleranceS: toleranceS > 0 ? toleranceS : undefined,
        });
      }
    }
  }
  return out.sort((x, y) => x.startT - y.startT);
}

/** Independent 4-corner projection SAT oracle (does not call obb.ts). */
function independentObbOverlap(a: Pose2d, ga: RobotGeometry, b: Pose2d, gb: RobotGeometry): boolean {
  const corners = (p: Pose2d, g: RobotGeometry): Array<[number, number]> => {
    const c = Math.cos(p.heading);
    const s = Math.sin(p.heading);
    const bx = p.x + c * g.offsetX - s * g.offsetY;
    const by = p.y + s * g.offsetX + c * g.offsetY;
    const hl = g.lengthM / 2;
    const hw = g.widthM / 2;
    return [
      [bx + c * hl - s * hw, by + s * hl + c * hw],
      [bx + c * hl + s * hw, by + s * hl - c * hw],
      [bx - c * hl + s * hw, by - s * hl - c * hw],
      [bx - c * hl - s * hw, by - s * hl + c * hw],
    ];
  };
  const ca = corners(a, ga);
  const cb = corners(b, gb);
  const axes: Array<[number, number]> = [
    [Math.cos(a.heading), Math.sin(a.heading)],
    [-Math.sin(a.heading), Math.cos(a.heading)],
    [Math.cos(b.heading), Math.sin(b.heading)],
    [-Math.sin(b.heading), Math.cos(b.heading)],
  ];
  for (const [ax, ay] of axes) {
    const projA = ca.map(([x, y]) => x * ax + y * ay);
    const projB = cb.map(([x, y]) => x * ax + y * ay);
    if (Math.max(...projA) < Math.min(...projB) || Math.max(...projB) < Math.min(...projA)) return false;
  }
  return true;
}

type Point = [t: number, x: number, y: number, heading?: number];

function robotFromPoints(
  id: string,
  startDelayS: number,
  points: Point[],
  geometry: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
  gaps?: Trajectory['gaps'],
): SessionTrajectory {
  const samples: TrajectorySample[] = points.map(([t, x, y, heading = 0]) => ({
    t, x, y, heading, vx: 0, vy: 0, omega: 0,
  }));
  const trajectory: Trajectory = {
    id,
    name: id,
    teamName: id,
    teamNumber: '',
    source: 'ghostauto',
    alliance: 'blue',
    samples,
    durationS: samples.at(-1)?.t ?? 0,
    geometry,
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
    ...(gaps ? { gaps } : {}),
  };
  return { ...makeSession(trajectory), startDelayS };
}

function linear(
  id: string,
  startDelayS: number,
  from: [number, number],
  to: [number, number],
  durationS = 1.5,
): SessionTrajectory {
  return robotFromPoints(id, startDelayS, [[0, from[0], from[1]], [durationS, to[0], to[1]]]);
}

function benchRobot(
  id: string,
  startDelayS: number,
  from: [number, number],
  to: [number, number],
  teamAlliance: 'blue' | 'red' = 'blue',
): SessionTrajectory {
  const geometry: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };
  const samples: TrajectorySample[] = Array.from({ length: 301 }, (_, i) => {
    const t = i * 0.05;
    const q = t / 15;
    return {
      t,
      x: from[0] + (to[0] - from[0]) * q,
      y: from[1] + (to[1] - from[1]) * q,
      heading: q * Math.PI,
      vx: (to[0] - from[0]) / 15,
      vy: (to[1] - from[1]) / 15,
      omega: Math.PI / 15,
    };
  });
  const trajectory: Trajectory = {
    id, name: id, teamName: id, teamNumber: '', source: 'wpilog', alliance: 'blue',
    samples, durationS: 15, geometry, geometrySource: 'file', moduleLocations: [], events: [], warnings: [],
  };
  return { ...makeSession(trajectory), startDelayS, teamAlliance };
}

function sixBenchmarkRobots(): SessionTrajectory[] {
  return [
    benchRobot('A', 0, [0.75, 0.75], [11.25, 7.25], 'blue'),
    benchRobot('B', 0.5, [0.75, 7.25], [11.25, 0.75], 'blue'),
    benchRobot('C', 1, [1, 4], [11, 4], 'red'),
    benchRobot('D', 0.25, [11.25, 1.5], [0.75, 6.5], 'red'),
    benchRobot('E', 0.75, [5.5, 0.5], [6.5, 7.5], 'red'),
    benchRobot('F', 0.3, [2, 6.5], [10, 1.5], 'blue'),
  ];
}

function threeBenchmarkRobots(): SessionTrajectory[] {
  return [
    benchRobot('A', 0, [0.75, 0.75], [11.25, 7.25]),
    benchRobot('B', 0.5, [0.75, 7.25], [11.25, 0.75]),
    benchRobot('C', 1, [1, 4], [11, 4]),
  ];
}

function pairSet(hits: readonly CollisionInterval[]): Set<string> {
  return new Set(hits.map((h) => `${h.aId}/${h.bId}`));
}

function expectValidWitnesses(hits: readonly CollisionInterval[], robots: readonly SessionTrajectory[], toleranceS: number): void {
  for (const hit of hits) {
    const a = robots.find((r) => r.trajectory.id === hit.aId)!;
    const b = robots.find((r) => r.trajectory.id === hit.bId)!;
    const pa = samplePoseAt(a, hit.closestT);
    const pb = samplePoseAt(b, hit.closestT - hit.offsetS);
    expect(pa).toEqual(hit.closestA);
    expect(pb).toEqual(hit.closestB);
    expect(independentObbOverlap(pa, a.trajectory.geometry, pb, b.trajectory.geometry)).toBe(true);
    expect(hit.closestT).toBeGreaterThanOrEqual(hit.startT);
    expect(hit.closestT).toBeLessThanOrEqual(hit.endT);
    expect(Math.abs(hit.offsetS)).toBeLessThanOrEqual(2 * toleranceS + 1e-9);
    if (hit.kind === 'planned') {
      expect(hit.offsetS).toBe(0);
      const pb0 = samplePoseAt(b, hit.closestT);
      expect(independentObbOverlap(pa, a.trajectory.geometry, pb0, b.trajectory.geometry)).toBe(true);
    }
  }
}

describe('#436 public contract and exact geometry guards', () => {
  it('keeps detectCollisions signature, CollisionInterval fields and RangeError rules unchanged', () => {
    expect(detectCollisions.length).toBe(1);
    expect(detectCollisions([], { toleranceS: 1 })).toEqual([]);
    const a = linear('A', 0, [0, 0], [2, 0]);
    const b = linear('B', 0, [0, 0.5], [2, 0.5]);
    for (const toleranceS of [0, 0.5]) {
      const hits = detectCollisions([a, b], { toleranceS });
      expect(hits.length).toBeGreaterThan(0);
      for (const hit of hits) {
        expect(Object.keys(hit).sort()).toEqual([
          'aId', 'bId', 'closestA', 'closestB', 'closestT', 'endT', 'kind',
          'minCenterDistanceM', 'offsetS', 'relation', 'startT', 'toleranceS',
        ].sort());
        expect(hit.toleranceS).toBe(toleranceS > 0 ? toleranceS : undefined);
      }
    }
    for (const stepS of [0, -0, -0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => detectCollisions([a, b], { stepS })).toThrow(RangeError);
      expect(() => detectCollisions([], { stepS })).toThrow(RangeError);
    }
    for (const toleranceS of [-0.01, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => detectCollisions([a, b], { toleranceS })).toThrow(RangeError);
      expect(() => detectCollisions([], { toleranceS })).toThrow(RangeError);
    }
  });

  it('matches the independent reference on boundary contacts, offset bumpers, gaps and sequences', () => {
    const ga: RobotGeometry = { lengthM: 0.9, widthM: 0.8, offsetX: 0.15, offsetY: -0.1 };
    const touchingA = robotFromPoints('T-A', 0, [[0, 0, 0], [0.1, 0, 0]], ga);
    const touchingB = linear('T-B', 0, [0.9 + (ga.offsetX * 2), 0], [1 + ga.offsetX * 2, 0], 0.1);
    for (const opts of [
      { stepS: 0.02 },
      { stepS: 0.005 },
      { stepS: 0.03, toleranceS: 0.37 },
    ]) {
      expect(detectCollisions([touchingA, touchingB], opts)).toStrictEqual(
        referenceDetect([touchingA, touchingB], opts.stepS ?? 0.02, opts.toleranceS ?? 0),
      );
    }

    const gappedA = robotFromPoints('G-A', 0.3, [[0, 0, 0], [0.5, 3, 0], [1, 6, 0], [1.5, 8, 2]], ga, [
      { startT: 0.4, endT: 0.7, kind: 'gap' },
    ]);
    const seqB = linear('S-B', 0, [0, 0.6], [4, 0.6], 1).trajectory;
    const stB = makeSession(seqB);
    stB.routeOptions = [
      { id: 'r1', relPath: 'r1', trajectory: seqB },
      { id: 'r2', relPath: 'r2', trajectory: linear('S-B2', 0, [4, -0.5], [6, 0.5], 1).trajectory },
    ];
    stB.sequence = {
      segments: [
        { id: 's1', routeId: 'r1', waitBeforeS: 0.2 },
        { id: 's2', routeId: 'r2', waitBeforeS: 0.7 },
      ],
    };
    stB.teamAlliance = 'red';
    for (const toleranceS of [0, 0.25, 0.95]) {
      for (const stepS of [0.02, 0.03, 0.005]) {
        const actual = detectCollisions([gappedA, stB], { toleranceS, stepS });
        expect(actual).toStrictEqual(referenceDetect([gappedA, stB], stepS, toleranceS));
        expectValidWitnesses(actual, [gappedA, stB], toleranceS);
      }
    }
  });
});

describe('#436 seeded multi-robot multi-tolerance fuzz and monotonicity', () => {
  it('matches reference and preserves strict pair monotonicity, witnesses and swap behavior across seeds', () => {
    const steps = [0.02, 0.01, 0.03, 0.025, 0.005, 0.013];
    const tolerances = [0, 0.1, 0.37, 0.5, 0.95, 1, 1.3];
    type FuzzSeed = {
      seed: number;
      robots: SessionTrajectory[];
      stepS: number;
      combos: Array<{ tIdx: number; toleranceS: number; gridBudget: number }>;
    };
    const seedCases: FuzzSeed[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const rng = mulberry32(seed * 4093 + 17);
      const count = 3 + Math.floor(rng() * 4);
      const robots: SessionTrajectory[] = Array.from({ length: count }, (_, idx) => {
        const idPrefix = ['Z', 'A', 'M', 'b'][Math.floor(rng() * 4)]!;
        const id = `${idPrefix}-${idx}`;
        const x0 = 2 + rng() * 8;
        const y0 = 1 + rng() * 6;
        const pts: Point[] = Array.from({ length: 6 + Math.floor(rng() * 10) }, (_, k) => [
          k * (1.5 / 12),
          x0 + (rng() - 0.35) * 6 * (k / 12),
          y0 + (rng() - 0.5) * 6 * (k / 12),
          rng() * Math.PI * 2,
        ]);
        pts.sort((p, q) => p[0] - q[0]);
        return robotFromPoints(id, (rng() - 0.2) * 2, pts, {
          lengthM: 0.7 + rng() * 0.5,
          widthM: 0.7 + rng() * 0.5,
          offsetX: (rng() - 0.5) * 0.3,
          offsetY: (rng() - 0.5) * 0.3,
        });
      });
      const stepS = steps[seed % steps.length]!;
      const combos: FuzzSeed['combos'] = [];
      for (let tIdx = 0; tIdx < 3; tIdx++) {
        const toleranceS = tolerances[(seed + tIdx * 3) % tolerances.length]!;
        let gridBudget = 0;
        for (let i = 0; i < robots.length; i++) {
          for (let j = i + 1; j < robots.length; j++) {
            const origin = Math.min(activeStartT(robots[i]!), activeStartT(robots[j]!));
            const endMax = Math.max(activeEndT(robots[i]!), activeEndT(robots[j]!));
            const lCount = Math.floor((endMax - origin + 2 * toleranceS) / stepS) - Math.ceil((-2 * toleranceS) / stepS) + 1;
            const kCount = toleranceS > 0 ? Math.floor(2 * toleranceS * 100 + 1e-9) * 2 + 1 : 1;
            gridBudget += Math.max(0, lCount) * kCount;
          }
        }
        combos.push({ tIdx, toleranceS, gridBudget });
      }
      seedCases.push({ seed, robots, stepS, combos });
    }

    // 暴力 referenceDetect 成本随 lCount×kCount 线性增长；原 1_200_000 预算放行 87 组、正反双跑约 5780 万格点，
    // 共享 macOS runner 上拖到 36 s 撞 30 s 超时（#444）。改为确定性最小预算代表集（每档公差最小 2 例 ∪
    // 每种步长最小 1 例，覆盖全部 6 种步长与 7 档公差，合计约 398 万格点），40 种子全部公差的见证与单调阶梯不减。
    type FlatCombo = FuzzSeed['combos'][number] & { seed: number; stepS: number };
    const allCombos: FlatCombo[] = seedCases.flatMap((sc) =>
      sc.combos.map((c) => ({ ...c, seed: sc.seed, stepS: sc.stepS })),
    );
    const byBudget = (a: FlatCombo, b: FlatCombo): number => a.gridBudget - b.gridBudget || a.seed - b.seed || a.tIdx - b.tIdx;
    const forwardRef = new Map<string, FlatCombo>();
    for (const toleranceS of tolerances) {
      for (const c of allCombos.filter((item) => item.toleranceS === toleranceS).sort(byBudget).slice(0, 2)) {
        forwardRef.set(`${c.seed}:${c.tIdx}`, c);
      }
    }
    for (const stepS of steps) {
      const c = allCombos.filter((item) => item.stepS === stepS).sort(byBudget)[0]!;
      forwardRef.set(`${c.seed}:${c.tIdx}`, c);
    }
    const reverseRefKeys = new Set(
      [...forwardRef.keys()].filter((_, index) => index % 2 === 0),
    );

    for (const { seed, robots, stepS, combos } of seedCases) {
      for (const { tIdx, toleranceS } of combos) {
        const key = `${seed}:${tIdx}`;
        const actual = detectCollisions(robots, { stepS, toleranceS });
        if (forwardRef.has(key)) {
          expect(actual).toStrictEqual(referenceDetect(robots, stepS, toleranceS));
        }
        if (reverseRefKeys.has(key)) {
          expect(detectCollisions([...robots].reverse(), { stepS, toleranceS })).toStrictEqual(
            referenceDetect([...robots].reverse(), stepS, toleranceS),
          );
        }
        expectValidWitnesses(actual, robots, toleranceS);
      }

      const ladder = [0, 0.05, 0.13, 0.37, 0.5, 0.71, 1, 1.37].map((v) => Math.round(v * 1000) / 1000);
      let previous = new Set<string>();
      for (const toleranceS of ladder) {
        const hits = detectCollisions(robots, { stepS, toleranceS });
        const current = pairSet(hits);
        for (const pair of previous) expect(current.has(pair)).toBe(true);
        previous = current;
      }
    }
  }, 60000);

  it('handles non-lattice step ratios and larger tolerances via exact fallback without losing monotonicity', () => {
    const robots = [
      linear('FA', 0, [0, 0], [4, 0.5], 2),
      linear('FB', 0.3, [2, -1.5], [2, 2.5], 2),
      linear('FC', 0.7, [0.5, 2], [3.5, -1], 2),
    ];
    // 非格点步长触发精确回退，referenceDetect 对细步长+大公差需全格点逐点 samplePoseAt；
    // 交叉选取 8 组保留全部 3 种步长与 4 档公差（含非格点细步长 tol=1.2），配 30 s CI 超时避免默认 5 s 假红。
    const stepToleranceCases: Array<[number, number[]]> = [
      [0.007654321, [0, 0.5]],
      [0.0123456789, [0.23, 1.2]],
      [0.025, [0, 0.23, 0.5, 1.2]],
    ];
    for (const [stepS, tolerancesForStep] of stepToleranceCases) {
      for (const toleranceS of tolerancesForStep) {
        const actual = detectCollisions(robots, { stepS, toleranceS });
        expect(actual).toStrictEqual(referenceDetect(robots, stepS, toleranceS));
        expectValidWitnesses(actual, robots, toleranceS);
      }
    }
  }, 30000);

  it('keeps offset=0 witness priority and swap offset reversal on aligned crossings', () => {
    const a = linear('A', 0, [0, 0], [6, 0], 2);
    const b = linear('B', 0.2, [3, -3], [3, 3], 2);
    for (const toleranceS of [0, 0.5, 1]) {
      const hits = detectCollisions([a, b], { toleranceS, stepS: 0.01 });
      if (toleranceS === 0) {
        expect(hits.some((h) => h.kind === 'planned' && h.offsetS === 0)).toBe(true);
      }
      expectValidWitnesses(hits, [a, b], toleranceS);
      if (toleranceS > 0) {
        const swapped = detectCollisions([b, a], { toleranceS, stepS: 0.01 });
        expect(pairSet(hits)).toEqual(new Set(['A/B']));
        expect(pairSet(swapped)).toEqual(new Set(['B/A']));
      }
    }

    const tolOnlyA = linear('TA', 0, [5, 4], [11, 4]);
    const tolOnlyB = linear('TB', 0.5, [8, 1], [8, 7]);
    const forward = detectCollisions([tolOnlyA, tolOnlyB], { toleranceS: 1 });
    const swapped = detectCollisions([tolOnlyB, tolOnlyA], { toleranceS: 1 });
    expect(forward.length).toBeGreaterThan(0);
    expect(swapped).toHaveLength(forward.length);
    expect(Math.sign(swapped[0]!.offsetS)).toBe(-Math.sign(forward[0]!.offsetS));
    expect(forward[0]!.kind).toBe('tolerance');
    expectWitnessOBBOnly(forward, tolOnlyA, tolOnlyB);
  });
});

function expectWitnessOBBOnly(hits: readonly CollisionInterval[], a: SessionTrajectory, b: SessionTrajectory): void {
  for (const hit of hits) {
    const pa = samplePoseAt(a, hit.closestT);
    const pb = samplePoseAt(b, hit.closestT - hit.offsetS);
    expect(independentObbOverlap(pa, a.trajectory.geometry, pb, b.trajectory.geometry)).toBe(true);
  }
}

describe('#436 3-robot and 6-robot benchmarks: exact parity and interactive latency', () => {
  it('matches reference exactly on 3-robot and 6-robot 15 s (301-sample) scenes at tol = 0, 0.5, 1', () => {
    const scenes = [threeBenchmarkRobots(), sixBenchmarkRobots()];
    for (const robots of scenes) {
      for (const toleranceS of [0, 0.5, 1]) {
        const actual = detectCollisions(robots, { stepS: 0.02, toleranceS });
        const expected = referenceDetect(robots, 0.02, toleranceS);
        expect(actual).toStrictEqual(expected);
        expectValidWitnesses(actual, robots, toleranceS);
      }
    }
  }, 30000);

  it('skips well-separated robots completely at large tolerance', () => {
    const robots = Array.from({ length: 6 }, (_, i) =>
      linear(`L${i}`, i * 0.1, [i * 20, 0], [i * 20 + 5, 0], 15));
    for (const toleranceS of [0, 0.5, 1, 2]) {
      expect(detectCollisions(robots, { toleranceS })).toEqual([]);
    }
  });

  it('keeps 6-robot tol=1 scan median well inside interactive budget (< 200 ms and >5x brute-force speedup)', () => {
    const robots = sixBenchmarkRobots();
    const opts = { stepS: 0.02, toleranceS: 1 };
    for (let i = 0; i < 3; i++) detectCollisions(robots, opts);
    const runs: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      const hits = detectCollisions(robots, opts);
      runs.push(performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }
    runs.sort((a, b) => a - b);
    const median = runs[3]!;

    // referenceDetect 已在前序用例中 JIT 预热；单独取 3 次中位避免与计时循环交错造成 GC 干扰。
    const refRuns: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      referenceDetect(robots, 0.02, 1);
      refRuns.push(performance.now() - t0);
    }
    refRuns.sort((a, b) => a - b);
    const refMedian = refRuns[1]!;

    // 基线（本机空载）：优化后 6 车 tol=1 中位约 25–45 ms，暴力 referenceDetect 中位约 1000–1300 ms
    // （加速约 25–35×）；#436 未优化回退约 650–660 ms（加速比 ≈1–1.5×）。共享 CI 并行跑 37 文件会放大
    // 绝对墙钟抖动（#444 实测 50 ms 阈值被 50.165 ms 击穿），故取 200 ms（约 4.5–8× 基线裕度、明显低于
    // 660 ms 回退）加 >5× 相对加速比双重判据。若后续在 CI 抖动失败，先复测并更新本注释基线，不静默放宽。
    expect(median).toBeLessThan(200);
    expect(refMedian / median).toBeGreaterThan(5);
  }, 60000);
});
