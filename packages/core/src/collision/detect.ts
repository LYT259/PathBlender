/**
 * Multi-robot collision scan on the unified session clock.
 *
 * Samples every robot pair at a fixed step over the union of their active
 * windows, merges adjacent hits into intervals, and reports the closest
 * approach (center distance) inside each interval. Default step 0.02 s is
 * 5× finer than the 103 fork's 0.1 s (study §6.2).
 *
 * Timing tolerance (red book §6.5-①, landed 2026-10-04): with toleranceS >
 * 0 each robot's start may slip ±toleranceS seconds on the real field. Relative
 * shifts use a fixed 0.01 s lattice inside ±2δ, and global times use a fixed
 * lattice anchored at the earlier nominal start. Neither lattice moves with δ,
 * so widening the window nests every previous sampled witness. Intervals found
 * only at non-zero shift are tagged 'tolerance'.
 *
 * Performance (#436): the fixed `origin + index * step` and `k * 0.01` lattices
 * and the interval-merging rules are unchanged, so widening `toleranceS` still
 * nests every previous sampled witness. Pairs sharing `origin` share coarse
 * (`step`) and fine (`h`, covering every `t - offset` for rational `step/0.01`)
 * pre-sampled poses and bounding boxes. Disjoint expanded trajectory boxes skip
 * a pair outright. B's fine samples are indexed in time-ordered blocks of
 * `BLOCK_FINE_STEPS` with per-block 2D envelopes; each coarse sample checks only
 * blocks overlapping `[jA - K*mDen, jA + K*mDen]` whose envelopes meet its
 * bounding circle, then applies an allocation-free OBB separation margin test.
 * Candidates within `BORDER_MARGIN_M` of OBB touch, and fine samples near true
 * jump discontinuities (gaps, sequence segment bounds, ultra-dense samples),
 * run exact `samplePoseAt` and `obbOverlap`, keeping the hit set identical to
 * scanning every offset directly. Hits are grouped by offset and interval
 * witnesses are selected with exact `samplePoseAt`/`centerDistance` among
 * pre-sampled near-minimum candidates. Extreme steps/grid sizes fall back to
 * direct `scanPair`.
 */

import type { Pose2d } from '../types';
import { activeEndT, activeStartT, samplePoseAt } from '../session';
import type { SessionTrajectory } from '../session';
import { resolveSequence } from '../auto-sequence';
import { wrapAngle } from '../math';
import { centerDistance, obbOverlap, poseToObb } from './obb';

export interface CollisionInterval {
  aId: string;
  bId: string;
  /** Global-clock window of overlap, seconds. */
  startT: number;
  endT: number;
  /** Minimum center distance within the interval, meters. */
  minCenterDistanceM: number;
  /** Closest approach on the global clock, seconds. */
  closestT: number;
  closestA: Pose2d;
  closestB: Pose2d;
  /**
   * 'planned' = overlaps on the paper timeline; 'tolerance' = overlaps only
   * when a start slips within the ±δ window. Always 'planned' when the scan
   * ran without tolerance.
   */
  kind: 'planned' | 'tolerance';
  /**
   * The pair's team relationship (red book #14): same team alliance
   * (unset ≡ blue) = 'teammates' (队友相撞), different = 'opponents'
   * (与对手交叠 — the counter-defense signal). Frame/view invariant.
   */
  relation: 'teammates' | 'opponents';
  /** Relative start shift of b vs a (seconds) that produced the closest approach. */
  offsetS: number;
  /** The tolerance the scan ran with, when tolerance-aware. */
  toleranceS?: number;
}

export interface DetectOptions {
  stepS?: number;
  /** ±δ start-execution window; 0 (default) = paper timeline only. */
  toleranceS?: number;
}

const OFFSET_STEP_S = 0.01;
const GRID_EPSILON = 1e-9;
const MAX_LATTICE_DEN = 1000;
const MAX_GROUP_COARSE = 2_000_000;
const MAX_GROUP_FINE = 10_000_000;
const MAX_GRID_CELLS = 10_000_000;

const DEV_SAFE_M = 1e-6;
const QUERY_PAD_M = 2e-3;
/** Only OBBs closer than this margin to touch need exact re-evaluation (m). */
const BORDER_MARGIN_M = 2e-4;
const INITIAL_HIT_CAPACITY = 65_536;

/** Fixed, nested relative-start grid for a ±δ per-robot window. */
function toleranceOffsets(delta: number): number[] {
  const count = Math.floor(2 * delta / OFFSET_STEP_S + GRID_EPSILON);
  return Array.from({ length: 2 * count + 1 }, (_, i) => (i - count) * OFFSET_STEP_S);
}

interface RawInterval {
  startT: number;
  endT: number;
  minCenterDistanceM: number;
  closestT: number;
  closestA: Pose2d;
  closestB: Pose2d;
  offsetS: number;
  nominal: boolean;
}

function preferClosest(candidate: RawInterval, current: RawInterval, canonicalDirection: number): boolean {
  if (candidate.nominal !== current.nominal) return candidate.nominal;
  if (candidate.minCenterDistanceM !== current.minCenterDistanceM) {
    return candidate.minCenterDistanceM < current.minCenterDistanceM;
  }
  if (candidate.closestT !== current.closestT) return candidate.closestT < current.closestT;
  return candidate.offsetS * canonicalDirection < current.offsetS * canonicalDirection;
}

function scanPair(
  a: SessionTrajectory,
  b: SessionTrajectory,
  step: number,
  offset: number,
  origin: number,
  from: number,
  to: number,
): RawInterval[] {
  const results: RawInterval[] = [];
  let open: RawInterval | undefined;
  const firstIndex = Math.ceil((from - origin) / step - GRID_EPSILON);
  const lastIndex = Math.floor((to - origin) / step + GRID_EPSILON);
  const centerLimit =
    Math.hypot(a.trajectory.geometry.offsetX, a.trajectory.geometry.offsetY) +
    Math.hypot(a.trajectory.geometry.lengthM, a.trajectory.geometry.widthM) / 2 +
    Math.hypot(b.trajectory.geometry.offsetX, b.trajectory.geometry.offsetY) +
    Math.hypot(b.trajectory.geometry.lengthM, b.trajectory.geometry.widthM) / 2;
  const centerLimitSq = centerLimit * centerLimit;
  for (let index = firstIndex; index <= lastIndex; index++) {
    const t = origin + index * step;
    const pa = samplePoseAt(a, t);
    // offset > 0 = b starts later: its local clock trails by offset.
    const pb = samplePoseAt(b, t - offset);
    const dx = pa.x - pb.x;
    const dy = pa.y - pb.y;
    const hit = dx * dx + dy * dy <= centerLimitSq && obbOverlap(
      poseToObb(pa, a.trajectory.geometry),
      poseToObb(pb, b.trajectory.geometry),
    );
    if (hit) {
      const d = centerDistance(pa, pb);
      if (open) {
        open.endT = t;
        if (d < open.minCenterDistanceM) {
          open.minCenterDistanceM = d;
          open.closestT = t;
          open.closestA = pa;
          open.closestB = pb;
        }
      } else {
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
      }
    } else if (open && t - open.endT > 1.5 * step) {
      results.push(open);
      open = undefined;
    }
  }
  if (open) results.push(open);
  return results;
}

function mergePairRaw(
  raw: RawInterval[],
  step: number,
  delta: number,
  a: SessionTrajectory,
  b: SessionTrajectory,
  out: CollisionInterval[],
): void {
  raw.sort((x, y) => x.startT - y.startT);
  const canonicalDirection = a.trajectory.id <= b.trajectory.id ? 1 : -1;
  let cur: RawInterval | undefined;
  for (const interval of raw) {
    if (cur && interval.startT <= cur.endT + 1.5 * step) {
      cur.endT = Math.max(cur.endT, interval.endT);
      if (preferClosest(interval, cur, canonicalDirection)) {
        cur.minCenterDistanceM = interval.minCenterDistanceM;
        cur.closestT = interval.closestT;
        cur.closestA = interval.closestA;
        cur.closestB = interval.closestB;
        cur.offsetS = interval.offsetS;
      }
      cur.nominal = cur.nominal || interval.nominal;
    } else {
      if (cur) out.push(toCollision(cur, delta, a, b));
      cur = { ...interval };
    }
  }
  if (cur) out.push(toCollision(cur, delta, a, b));
}

function scanPairFallback(a: SessionTrajectory, b: SessionTrajectory, step: number, delta: number): CollisionInterval[] {
  const origin = Math.min(activeStartT(a), activeStartT(b));
  const from = origin - (delta > 0 ? 2 * delta : 0);
  const to = Math.max(activeEndT(a), activeEndT(b)) + (delta > 0 ? 2 * delta : 0);
  const offsets = delta > 0 ? toleranceOffsets(delta) : [0];
  const raw: RawInterval[] = [];
  for (const offset of offsets) raw.push(...scanPair(a, b, step, offset, origin, from, to));
  const merged: CollisionInterval[] = [];
  if (raw.length > 0) mergePairRaw(raw, step, delta, a, b, merged);
  return merged;
}

function lowerBound(sorted: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if ((sorted[mid] as number) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findLatticeRatio(step: number): { mNum: number; mDen: number; h: number } | undefined {
  const ratio = step / OFFSET_STEP_S;
  if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
  for (let mDen = 1; mDen <= MAX_LATTICE_DEN; mDen++) {
    const scaled = ratio * mDen;
    const mNum = Math.round(scaled);
    if (mNum < 1 || mNum > 1_000_000) continue;
    if (Math.abs(scaled - mNum) > 1e-11 * scaled) continue;
    const h = OFFSET_STEP_S / mDen;
    if (Math.abs(mNum * h - step) > 1e-14 * step) continue;
    if (Math.abs(mDen * h - OFFSET_STEP_S) > 1e-14 * OFFSET_STEP_S) continue;
    return { mNum, mDen, h };
  }
  return undefined;
}

interface SamplerAnalysis {
  /** Global times where samplePoseAt may jump discontinuously. */
  jumps: Float64Array;
  /** Lipschitz bound on x/y velocity outside tiny-dt neighborhoods (m/s). */
  maxSpeed: number;
  /** Lipschitz bound on shortest-arc heading rate outside tiny-dt neighborhoods (rad/s). */
  maxAngSpeed: number;
}

function analyzeSampler(st: SessionTrajectory): SamplerAnalysis {
  const jumps: number[] = [];
  let maxSpeed = 0;
  let maxAngSpeed = 0;
  const inspectTrajectory = (samples: readonly { t: number; x: number; y: number; heading: number }[], gaps: readonly { startT: number; endT: number }[] | undefined, shift: number) => {
    if (gaps) {
      for (const gap of gaps) jumps.push(shift + gap.startT, shift + gap.endT);
    }
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i] as { t: number; x: number; y: number; heading: number };
      if (i + 1 >= samples.length) break;
      const e = samples[i + 1] as { t: number; x: number; y: number; heading: number };
      const dt = e.t - s.t;
      if (!(dt > 0) || dt < 1e-4) {
        jumps.push(shift + s.t, shift + e.t);
        continue;
      }
      const speed = Math.hypot(e.x - s.x, e.y - s.y) / dt;
      const angSpeed = Math.abs(wrapAngle(e.heading - s.heading)) / dt;
      if (speed > maxSpeed) maxSpeed = speed;
      if (angSpeed > maxAngSpeed) maxAngSpeed = angSpeed;
    }
  };
  inspectTrajectory(st.trajectory.samples, st.trajectory.gaps, st.startDelayS);
  if (st.sequence) {
    const resolved = resolveSequence(st);
    if (resolved) {
      for (const seg of resolved) {
        jumps.push(seg.startS, seg.endS);
        inspectTrajectory(seg.trajectory.samples, seg.trajectory.gaps, seg.startS);
      }
    }
  }
  jumps.sort((x, y) => x - y);
  const unique: number[] = [];
  for (const t of jumps) {
    if (!Number.isFinite(t)) continue;
    if (unique.length === 0 || (unique[unique.length - 1] as number) !== t) unique.push(t);
  }
  return { jumps: Float64Array.from(unique), maxSpeed, maxAngSpeed };
}

function nearestBreakpointDistance(sorted: Float64Array, t: number): number {
  if (sorted.length === 0) return Number.POSITIVE_INFINITY;
  const idx = lowerBound(sorted, t);
  let best = Number.POSITIVE_INFINITY;
  if (idx < sorted.length) best = Math.min(best, (sorted[idx] as number) - t);
  if (idx > 0) best = Math.min(best, t - (sorted[idx - 1] as number));
  return best;
}

interface CoarseSamples {
  t: Float64Array;
  px: Float64Array;
  py: Float64Array;
  cx: Float64Array;
  cy: Float64Array;
  cosH: Float64Array;
  sinH: Float64Array;
  poses: Pose2d[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

interface FineSamples {
  jMin: number;
  length: number;
  x: Float64Array;
  y: Float64Array;
  cx: Float64Array;
  cy: Float64Array;
  cosH: Float64Array;
  sinH: Float64Array;
  safe: Uint8Array;
  blockMinX: Float64Array;
  blockMaxX: Float64Array;
  blockMinY: Float64Array;
  blockMaxY: Float64Array;
  blockCount: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  bboxPad: number;
  specialJs: number[];
}

interface ExactPoseEntry {
  pose: Pose2d;
}

function buildCoarseSamples(
  st: SessionTrajectory,
  origin: number,
  step: number,
  gFirstIndex: number,
  gLastIndex: number,
): CoarseSamples {
  const length = gLastIndex - gFirstIndex + 1;
  const t = new Float64Array(length);
  const px = new Float64Array(length);
  const py = new Float64Array(length);
  const cx = new Float64Array(length);
  const cy = new Float64Array(length);
  const cosH = new Float64Array(length);
  const sinH = new Float64Array(length);
  const poses: Pose2d[] = new Array(length);
  const g = st.trajectory.geometry;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let n = 0; n < length; n++) {
    const time = origin + (gFirstIndex + n) * step;
    const p = samplePoseAt(st, time);
    const c = Math.cos(p.heading);
    const s = Math.sin(p.heading);
    t[n] = time;
    px[n] = p.x;
    py[n] = p.y;
    cx[n] = p.x + c * g.offsetX - s * g.offsetY;
    cy[n] = p.y + s * g.offsetX + c * g.offsetY;
    cosH[n] = c;
    sinH[n] = s;
    poses[n] = p;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { t, px, py, cx, cy, cosH, sinH, poses, minX, maxX, minY, maxY };
}

const BLOCK_FINE_STEPS = 16;

function buildFineSamples(
  st: SessionTrajectory,
  origin: number,
  h: number,
  jMin: number,
  jMax: number,
  rB: number,
): FineSamples | undefined {
  const length = jMax - jMin + 1;
  if (!Number.isSafeInteger(jMin) || !Number.isSafeInteger(jMax) || length <= 0) return undefined;
  const x = new Float64Array(length);
  const y = new Float64Array(length);
  const cx = new Float64Array(length);
  const cy = new Float64Array(length);
  const cosH = new Float64Array(length);
  const sinH = new Float64Array(length);
  const safe = new Uint8Array(length);
  const specialJs: number[] = [];
  const { jumps, maxSpeed, maxAngSpeed } = analyzeSampler(st);
  const g = st.trajectory.geometry;
  let minBX = Number.POSITIVE_INFINITY;
  let maxBX = Number.NEGATIVE_INFINITY;
  let minBY = Number.POSITIVE_INFINITY;
  let maxBY = Number.NEGATIVE_INFINITY;
  let maxDev = 0;

  for (let n = 0; n < length; n++) {
    const j = jMin + n;
    const tLat = origin + j * h;
    const p0 = samplePoseAt(st, tLat);
    const absBound = Math.abs(tLat) + Math.abs(j * h) + 1;
    const timeMargin = 1e-13 * absBound + 1e-13;

    const c = Math.cos(p0.heading);
    const s = Math.sin(p0.heading);
    x[n] = p0.x;
    y[n] = p0.y;
    cx[n] = p0.x + c * g.offsetX - s * g.offsetY;
    cy[n] = p0.y + s * g.offsetX + c * g.offsetY;
    cosH[n] = c;
    sinH[n] = s;

    const isSafe =
      timeMargin * 4 < h &&
      nearestBreakpointDistance(jumps, tLat) > 2 * timeMargin &&
      Number.isFinite(maxSpeed) &&
      Number.isFinite(maxAngSpeed);

    if (isSafe) {
      safe[n] = 1;
      const devBound = 2 * (maxSpeed + rB * maxAngSpeed) * timeMargin + 1e-11;
      if (devBound > maxDev) maxDev = devBound;
      if (devBound > DEV_SAFE_M) {
        safe[n] = 0;
      }
    }
    if (safe[n] !== 1) {
      specialJs.push(j);
      const pM = samplePoseAt(st, tLat - 2 * timeMargin);
      const pP = samplePoseAt(st, tLat + 2 * timeMargin);
      const spread = Math.max(
        Math.hypot(pM.x - p0.x, pM.y - p0.y),
        Math.hypot(pP.x - p0.x, pP.y - p0.y),
      );
      if (spread > maxDev) maxDev = spread;
      for (const p of [pM, pP]) {
        if (p.x < minBX) minBX = p.x;
        if (p.x > maxBX) maxBX = p.x;
        if (p.y < minBY) minBY = p.y;
        if (p.y > maxBY) maxBY = p.y;
      }
    }

    if (minBX > p0.x) minBX = p0.x;
    if (maxBX < p0.x) maxBX = p0.x;
    if (minBY > p0.y) minBY = p0.y;
    if (maxBY < p0.y) maxBY = p0.y;
  }

  const blockCount = Math.ceil(length / BLOCK_FINE_STEPS);
  if (blockCount < 1 || blockCount > MAX_GRID_CELLS) return undefined;
  const blockMinX = new Float64Array(blockCount).fill(Number.POSITIVE_INFINITY);
  const blockMaxX = new Float64Array(blockCount).fill(Number.NEGATIVE_INFINITY);
  const blockMinY = new Float64Array(blockCount).fill(Number.POSITIVE_INFINITY);
  const blockMaxY = new Float64Array(blockCount).fill(Number.NEGATIVE_INFINITY);
  for (let n = 0; n < length; n++) {
    if (safe[n] !== 1) continue;
    const b = (n / BLOCK_FINE_STEPS) | 0;
    const px = x[n] as number;
    const py = y[n] as number;
    if (px < (blockMinX[b] as number)) blockMinX[b] = px;
    if (px > (blockMaxX[b] as number)) blockMaxX[b] = px;
    if (py < (blockMinY[b] as number)) blockMinY[b] = py;
    if (py > (blockMaxY[b] as number)) blockMaxY[b] = py;
  }
  return {
    jMin,
    length,
    x,
    y,
    cx,
    cy,
    cosH,
    sinH,
    safe,
    blockMinX,
    blockMaxX,
    blockMinY,
    blockMaxY,
    blockCount,
    minX: minBX,
    maxX: maxBX,
    minY: minBY,
    maxY: maxBY,
    bboxPad: Math.max(QUERY_PAD_M, maxDev),
    specialJs,
  };
}

function radiusFromPoseOrigin(st: SessionTrajectory): number {
  const g = st.trajectory.geometry;
  return Math.hypot(g.offsetX, g.offsetY) + Math.hypot(g.lengthM, g.widthM) / 2;
}

/**
 * @throws RangeError when stepS is not positive and finite, or toleranceS is
 * negative or non-finite.
 */
export function detectCollisions(
  robots: readonly SessionTrajectory[],
  opts: DetectOptions = {},
): CollisionInterval[] {
  const step = opts.stepS ?? 0.02;
  const delta = opts.toleranceS ?? 0;
  if (!Number.isFinite(step) || step <= 0) {
    throw new RangeError('stepS must be a positive finite number');
  }
  if (!Number.isFinite(delta) || delta < 0) {
    throw new RangeError('toleranceS must be a non-negative finite number');
  }
  const n = robots.length;
  if (n < 2) return [];

  const starts: number[] = new Array(n);
  const ends: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const st = robots[i] as SessionTrajectory;
    starts[i] = activeStartT(st);
    ends[i] = activeEndT(st);
  }

  interface PairJob {
    slot: number;
    aIndex: number;
    bIndex: number;
    a: SessionTrajectory;
    b: SessionTrajectory;
    origin: number;
    firstIndex: number;
    lastIndex: number;
  }

  const jobsByOrigin = new Map<number, PairJob[]>();
  const pairSlots: Array<CollisionInterval[] | undefined> = new Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = robots[i] as SessionTrajectory;
      const b = robots[j] as SessionTrajectory;
      const origin = Math.min(starts[i] as number, starts[j] as number);
      const from = origin - (delta > 0 ? 2 * delta : 0);
      const to = Math.max(ends[i] as number, ends[j] as number) + (delta > 0 ? 2 * delta : 0);
      const firstIndex = Math.ceil((from - origin) / step - GRID_EPSILON);
      const lastIndex = Math.floor((to - origin) / step + GRID_EPSILON);
      const job: PairJob = {
        slot: i * n + j,
        aIndex: i,
        bIndex: j,
        a,
        b,
        origin,
        firstIndex,
        lastIndex,
      };
      let list = jobsByOrigin.get(origin);
      if (!list) {
        list = [];
        jobsByOrigin.set(origin, list);
      }
      list.push(job);
    }
  }

  const K = delta > 0 ? Math.floor(2 * delta / OFFSET_STEP_S + GRID_EPSILON) : 0;
  const lattice = K > 0 ? findLatticeRatio(step) : { mNum: 1, mDen: 1, h: OFFSET_STEP_S };

  // Reusable flat buffers across all pairs: avoids per-hit object/array GC.
  let recCapacity = INITIAL_HIT_CAPACITY;
  let recKi = new Int32Array(recCapacity);
  let recIndex = new Int32Array(recCapacity);
  let recFi = new Int32Array(recCapacity);
  let recDSq = new Float64Array(recCapacity);
  let sortIndex = new Int32Array(recCapacity);
  let sortFi = new Int32Array(recCapacity);
  let sortDSq = new Float64Array(recCapacity);

  for (const jobs of jobsByOrigin.values()) {
    let gFirstIndex = Number.POSITIVE_INFINITY;
    let gLastIndex = Number.NEGATIVE_INFINITY;
    for (const job of jobs) {
      if (job.firstIndex < gFirstIndex) gFirstIndex = job.firstIndex;
      if (job.lastIndex > gLastIndex) gLastIndex = job.lastIndex;
    }
    const groupOrigin = (jobs[0] as PairJob).origin;
    const groupCoarseLength = gLastIndex - gFirstIndex + 1;
    const groupJMin = lattice ? gFirstIndex * lattice.mNum - K * lattice.mDen : 0;
    const groupJMax = lattice ? gLastIndex * lattice.mNum + K * lattice.mDen : 0;
    const groupFineLength = groupJMax - groupJMin + 1;
    const useFast =
      K === 0 ||
      (lattice !== undefined &&
        groupCoarseLength > 0 &&
        groupCoarseLength <= MAX_GROUP_COARSE &&
        groupFineLength > 0 &&
        groupFineLength <= MAX_GROUP_FINE &&
        Number.isSafeInteger(groupJMin) &&
        Number.isSafeInteger(groupJMax));

    if (!useFast || !lattice) {
      for (const job of jobs) {
        pairSlots[job.slot] = scanPairFallback(job.a, job.b, step, delta);
      }
      continue;
    }

    const coarseCache = new Map<number, CoarseSamples>();
    const fineCache = new Map<number, FineSamples | null>();
    const exactCache = new Map<number, Map<number, ExactPoseEntry>>();
    const getCoarse = (robotIndex: number, st: SessionTrajectory): CoarseSamples => {
      let cached = coarseCache.get(robotIndex);
      if (!cached) {
        cached = buildCoarseSamples(st, groupOrigin, step, gFirstIndex, gLastIndex);
        coarseCache.set(robotIndex, cached);
      }
      return cached;
    };
    const getFine = (robotIndex: number, st: SessionTrajectory, rB: number): FineSamples | undefined => {
      if (fineCache.has(robotIndex)) return fineCache.get(robotIndex) ?? undefined;
      const built = buildFineSamples(
        st,
        groupOrigin,
        lattice.h,
        groupJMin,
        groupJMax,
        rB,
      );
      fineCache.set(robotIndex, built ?? null);
      return built;
    };
    const getExactMap = (robotIndex: number): Map<number, ExactPoseEntry> => {
      let map = exactCache.get(robotIndex);
      if (!map) {
        map = new Map();
        exactCache.set(robotIndex, map);
      }
      return map;
    };

    const counts = new Int32Array(2 * K + 1);
    const offsets = new Int32Array(2 * K + 2);
    const cursor = new Int32Array(2 * K + 1);
    const mNum = lattice.mNum;
    const mDen = lattice.mDen;

    for (const job of jobs) {
      const { a, b, firstIndex, lastIndex } = job;
      if (firstIndex > lastIndex) {
        pairSlots[job.slot] = [];
        continue;
      }
      const ga = a.trajectory.geometry;
      const gb = b.trajectory.geometry;
      const hlA = ga.lengthM / 2;
      const hwA = ga.widthM / 2;
      const hlB = gb.lengthM / 2;
      const hwB = gb.widthM / 2;
      const centerLimit =
        Math.hypot(ga.offsetX, ga.offsetY) +
        Math.hypot(ga.lengthM, ga.widthM) / 2 +
        Math.hypot(gb.offsetX, gb.offsetY) +
        Math.hypot(gb.lengthM, gb.widthM) / 2;
      const centerLimitSq = centerLimit * centerLimit;
      const rA = radiusFromPoseOrigin(a);
      const rB = radiusFromPoseOrigin(b);

      const coarseA = getCoarse(job.aIndex, a);
      const raw: RawInterval[] = [];

      if (K === 0) {
        const coarseB = getCoarse(job.bIndex, b);
        if (
          coarseA.maxX + rA + rB < coarseB.minX ||
          coarseB.maxX + rA + rB < coarseA.minX ||
          coarseA.maxY + rA + rB < coarseB.minY ||
          coarseB.maxY + rA + rB < coarseB.minY
        ) {
          pairSlots[job.slot] = [];
          continue;
        }
        let open: RawInterval | undefined;
        for (let index = firstIndex; index <= lastIndex; index++) {
          const ci = index - gFirstIndex;
          const t = coarseA.t[ci] as number;
          const pa = coarseA.poses[ci] as Pose2d;
          const pb = coarseB.poses[ci] as Pose2d;
          const dx = pa.x - pb.x;
          const dy = pa.y - pb.y;
          const hit = dx * dx + dy * dy <= centerLimitSq && obbOverlap(
            poseToObb(pa, ga),
            poseToObb(pb, gb),
          );
          if (hit) {
            const d = centerDistance(pa, pb);
            if (open) {
              open.endT = t;
              if (d < open.minCenterDistanceM) {
                open.minCenterDistanceM = d;
                open.closestT = t;
                open.closestA = pa;
                open.closestB = pb;
              }
            } else {
              open = {
                startT: t, endT: t, minCenterDistanceM: d, closestT: t,
                closestA: pa, closestB: pb, offsetS: 0, nominal: true,
              };
            }
          } else if (open && t - open.endT > 1.5 * step) {
            raw.push(open);
            open = undefined;
          }
        }
        if (open) raw.push(open);
        const pairOut: CollisionInterval[] = [];
        if (raw.length > 0) mergePairRaw(raw, step, delta, a, b, pairOut);
        pairSlots[job.slot] = pairOut;
        continue;
      }

      const fineB = getFine(job.bIndex, b, rB);
      if (!fineB) {
        pairSlots[job.slot] = scanPairFallback(a, b, step, delta);
        continue;
      }
      const pairPad = fineB.bboxPad;
      if (
        coarseA.maxX + rA + rB + pairPad < fineB.minX ||
        fineB.maxX < coarseA.minX - rA - rB - pairPad ||
        coarseA.maxY + rA + rB + pairPad < fineB.minY ||
        fineB.maxY < coarseA.minY - rA - rB - pairPad
      ) {
        pairSlots[job.slot] = [];
        continue;
      }

      const fineX = fineB.x;
      const fineY = fineB.y;
      const fineCx = fineB.cx;
      const fineCy = fineB.cy;
      const fineCos = fineB.cosH;
      const fineSin = fineB.sinH;
      const fineSafe = fineB.safe;
      const fineLength = fineB.length;
      const fineJMin = fineB.jMin;
      const blockMinX = fineB.blockMinX;
      const blockMaxX = fineB.blockMaxX;
      const blockMinY = fineB.blockMinY;
      const blockMaxY = fineB.blockMaxY;
      const specialJs = fineB.specialJs;
      const preFilterRadius = centerLimit + QUERY_PAD_M;
      const preFilterSq = preFilterRadius * preFilterRadius;
      const mDenStep = K * mDen;

      const tArr = coarseA.t;
      const coarseAPx = coarseA.px;
      const coarseAPy = coarseA.py;
      const coarseACx = coarseA.cx;
      const coarseACy = coarseA.cy;
      const coarseACos = coarseA.cosH;
      const coarseASin = coarseA.sinH;

      let hitCount = 0;
      const ensureRoomForIndex = (): void => {
        if (hitCount + 2 * K + 1 <= recCapacity) return;
        recCapacity *= 2;
        while (hitCount + 2 * K + 1 > recCapacity) recCapacity *= 2;
        const nKi = new Int32Array(recCapacity);
        nKi.set(recKi);
        const nIndex = new Int32Array(recCapacity);
        nIndex.set(recIndex);
        const nFi = new Int32Array(recCapacity);
        nFi.set(recFi);
        const nDSq = new Float64Array(recCapacity);
        nDSq.set(recDSq);
        recKi = nKi;
        recIndex = nIndex;
        recFi = nFi;
        recDSq = nDSq;
      };

      const evalSpecial = (index: number, ci: number, k: number, ki: number): void => {
        const t = tArr[ci] as number;
        const offset = k === 0 ? 0 : k * OFFSET_STEP_S;
        const pb = samplePoseAt(b, t - offset);
        const pa = coarseA.poses[ci] as Pose2d;
        const dx = pa.x - pb.x;
        const dy = pa.y - pb.y;
        if (dx * dx + dy * dy > centerLimitSq) return;
        if (!obbOverlap(poseToObb(pa, ga), poseToObb(pb, gb))) return;
        recKi[hitCount] = ki;
        recIndex[hitCount] = index;
        recFi[hitCount] = -1;
        recDSq[hitCount] = dx * dx + dy * dy;
        hitCount++;
      };

      for (let index = firstIndex; index <= lastIndex; index++) {
        ensureRoomForIndex();
        const ci = index - gFirstIndex;
        const ax = coarseAPx[ci] as number;
        const ay = coarseAPy[ci] as number;
        const acx = coarseACx[ci] as number;
        const acy = coarseACy[ci] as number;
        const acos = coarseACos[ci] as number;
        const asin = coarseASin[ci] as number;
        const jA = index * mNum;
        const jLow = jA - mDenStep;
        const jHigh = jA + mDenStep;

        const relLo = Math.max(0, jLow - fineJMin);
        const relHi = Math.min(fineLength - 1, jHigh - fineJMin);
        if (relLo <= relHi) {
          const blkLo = (relLo / BLOCK_FINE_STEPS) | 0;
          const blkHi = (relHi / BLOCK_FINE_STEPS) | 0;
          for (let blk = blkLo; blk <= blkHi; blk++) {
            if (
              ax < (blockMinX[blk] as number) - preFilterRadius ||
              ax > (blockMaxX[blk] as number) + preFilterRadius ||
              ay < (blockMinY[blk] as number) - preFilterRadius ||
              ay > (blockMaxY[blk] as number) + preFilterRadius
            ) {
              continue;
            }
            const rStart = Math.max(relLo, blk * BLOCK_FINE_STEPS);
            const rEnd = Math.min(relHi, (blk + 1) * BLOCK_FINE_STEPS - 1);
            for (let rel = rStart; rel <= rEnd; rel++) {
              if (fineSafe[rel] !== 1) continue;
              const diff = jA - (fineJMin + rel);
              let k: number;
              let ki: number;
              if (mDen === 1) {
                k = diff;
                ki = k + K;
              } else {
                if (diff % mDen !== 0) continue;
                k = diff / mDen;
                ki = k + K;
              }
              const dx0 = (fineX[rel] as number) - ax;
              const dy0 = (fineY[rel] as number) - ay;
              const dsq0 = dx0 * dx0 + dy0 * dy0;
              if (dsq0 > preFilterSq) continue;

              const dx = (fineCx[rel] as number) - acx;
              const dy = (fineCy[rel] as number) - acy;
              const bcos = fineCos[rel] as number;
              const bsin = fineSin[rel] as number;
              const lx = dx * acos + dy * asin;
              const ly = -dx * asin + dy * acos;
              const cosRel = acos * bcos + asin * bsin;
              const sinRel = bsin * acos - bcos * asin;
              const absCosRel = Math.abs(cosRel);
              const absSinRel = Math.abs(sinRel);
              const m1 = Math.abs(lx) - (hlA + absCosRel * hlB + absSinRel * hwB);
              const m2 = Math.abs(ly) - (hwA + absSinRel * hlB + absCosRel * hwB);
              let margin = m1 > m2 ? m1 : m2;
              if (margin <= BORDER_MARGIN_M) {
                const projBx = dx * bcos + dy * bsin;
                const projBy = -dx * bsin + dy * bcos;
                const m3 = Math.abs(projBx) - (absCosRel * hlA + absSinRel * hwA + hlB);
                const m4 = Math.abs(projBy) - (absSinRel * hlA + absCosRel * hwA + hwB);
                const m34 = m3 > m4 ? m3 : m4;
                if (m34 > margin) margin = m34;
                if (margin <= BORDER_MARGIN_M) {
                  if (margin < -BORDER_MARGIN_M) {
                    recKi[hitCount] = ki;
                    recIndex[hitCount] = index;
                    recFi[hitCount] = rel;
                    recDSq[hitCount] = dsq0;
                    hitCount++;
                    continue;
                  }
                  const offset = k === 0 ? 0 : k * OFFSET_STEP_S;
                  const pb = samplePoseAt(b, (tArr[ci] as number) - offset);
                  const pa = coarseA.poses[ci] as Pose2d;
                  const ex = pa.x - pb.x;
                  const ey = pa.y - pb.y;
                  if (ex * ex + ey * ey > centerLimitSq) continue;
                  if (!obbOverlap(poseToObb(pa, ga), poseToObb(pb, gb))) continue;
                  recKi[hitCount] = ki;
                  recIndex[hitCount] = index;
                  recFi[hitCount] = -1;
                  recDSq[hitCount] = ex * ex + ey * ey;
                  hitCount++;
                }
              }
            }
          }
        }

        if (specialJs.length > 0) {
          const lo = lowerBound(specialJs, jLow);
          for (let p = lo; p < specialJs.length; p++) {
            const j = specialJs[p] as number;
            if (j > jHigh) break;
            const diff = jA - j;
            if (mDen !== 1 && diff % mDen !== 0) continue;
            const k = mDen === 1 ? diff : diff / mDen;
            evalSpecial(index, ci, k, k + K);
          }
        }
      }

      // Stable counting sort of hit records by offset bucket ki; index order
      // within each bucket stays ascending because outer scan was ascending.
      counts.fill(0);
      for (let n = 0; n < hitCount; n++) {
        const kiIdx = recKi[n] as number;
        counts[kiIdx] = (counts[kiIdx] as number) + 1;
      }
      offsets[0] = 0;
      for (let ki = 0; ki < 2 * K + 1; ki++) offsets[ki + 1] = (offsets[ki] as number) + (counts[ki] as number);
      for (let ki = 0; ki < 2 * K + 1; ki++) cursor[ki] = offsets[ki] as number;
      if (sortIndex.length < hitCount) {
        sortIndex = new Int32Array(recCapacity);
        sortFi = new Int32Array(recCapacity);
        sortDSq = new Float64Array(recCapacity);
      }
      for (let n = 0; n < hitCount; n++) {
        const ki = recKi[n] as number;
        const dest = cursor[ki] as number;
        cursor[ki] = dest + 1;
        sortIndex[dest] = recIndex[n] as number;
        sortFi[dest] = recFi[n] as number;
        sortDSq[dest] = recDSq[n] as number;
      }

      const exactMapB = getExactMap(job.bIndex);
      const candidateMarginSq = 16 * DEV_SAFE_M * Math.max(1e-3, centerLimit);
      for (let ki = 0; ki < 2 * K + 1; ki++) {
        const kStart = offsets[ki] as number;
        const kEnd = (offsets[ki + 1] as number);
        if (kStart === kEnd) continue;
        const k = ki - K;
        const offset = k === 0 ? 0 : k * OFFSET_STEP_S;
        const nominal = offset === 0;
        let n = kStart;
        while (n < kEnd) {
          const runStart = n;
          let runEnd = n + 1;
          while (runEnd < kEnd && (sortIndex[runEnd] as number) - (sortIndex[runEnd - 1] as number) <= 2) runEnd++;

          let minDSq = Number.POSITIVE_INFINITY;
          for (let q = runStart; q < runEnd; q++) {
            const dsq = sortDSq[q] as number;
            if (dsq < minDSq) minDSq = dsq;
          }
          const limitDSq = minDSq + candidateMarginSq;

          let bestD = Number.POSITIVE_INFINITY;
          let bestT = 0;
          let bestA: Pose2d | undefined;
          let bestB: Pose2d | undefined;
          for (let q = runStart; q < runEnd; q++) {
            const fi = sortFi[q] as number;
            if (fi >= 0 && (sortDSq[q] as number) > limitDSq) continue;
            const ci = (sortIndex[q] as number) - gFirstIndex;
            const t = tArr[ci] as number;
            const tB = t - offset;
            let entry = exactMapB.get(tB);
            if (!entry) {
              entry = { pose: samplePoseAt(b, tB) };
              exactMapB.set(tB, entry);
            }
            const pa = coarseA.poses[ci] as Pose2d;
            const d = centerDistance(pa, entry.pose);
            if (d < bestD) {
              bestD = d;
              bestT = t;
              bestA = pa;
              bestB = entry.pose;
            }
          }
          raw.push({
            startT: tArr[(sortIndex[runStart] as number) - gFirstIndex] as number,
            endT: tArr[(sortIndex[runEnd - 1] as number) - gFirstIndex] as number,
            minCenterDistanceM: bestD,
            closestT: bestT,
            closestA: bestA as Pose2d,
            closestB: bestB as Pose2d,
            offsetS: offset,
            nominal,
          });
          n = runEnd;
        }
      }

      const pairOut: CollisionInterval[] = [];
      if (raw.length > 0) mergePairRaw(raw, step, delta, a, b, pairOut);
      pairSlots[job.slot] = pairOut;
    }
  }

  const results: CollisionInterval[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const out = pairSlots[i * n + j];
      if (out) results.push(...out);
    }
  }
  return results.sort((x, y) => x.startT - y.startT);
}

function toCollision(
  raw: RawInterval,
  delta: number,
  a: SessionTrajectory,
  b: SessionTrajectory,
): CollisionInterval {
  const aTeam = a.teamAlliance ?? 'blue';
  const bTeam = b.teamAlliance ?? 'blue';
  return {
    aId: a.trajectory.id,
    bId: b.trajectory.id,
    startT: raw.startT,
    endT: raw.endT,
    minCenterDistanceM: raw.minCenterDistanceM,
    closestT: raw.closestT,
    closestA: raw.closestA,
    closestB: raw.closestB,
    kind: raw.nominal ? 'planned' : 'tolerance',
    relation: aTeam === bTeam ? 'teammates' : 'opponents',
    offsetS: raw.offsetS,
    toleranceS: delta > 0 ? delta : undefined,
  };
}

/** Minimum pairwise center distance over the whole timeline (early-warning metric, P1). */
export function minimumSeparation(
  robots: readonly SessionTrajectory[],
  opts: DetectOptions = {},
): { aId: string; bId: string; distanceM: number; t: number } | undefined {
  const step = opts.stepS ?? 0.05;
  let best: { aId: string; bId: string; distanceM: number; t: number } | undefined;
  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      const a = robots[i] as SessionTrajectory;
      const b = robots[j] as SessionTrajectory;
      const from = Math.min(activeStartT(a), activeStartT(b));
      const to = Math.max(activeEndT(a), activeEndT(b));
      for (let t = from; t <= to + 1e-9; t += step) {
        const d = centerDistance(samplePoseAt(a, t), samplePoseAt(b, t));
        if (!best || d < best.distanceM) {
          best = { aId: a.trajectory.id, bId: b.trajectory.id, distanceM: d, t };
        }
      }
    }
  }
  return best;
}
