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
 */

import type { Pose2d } from '../types';
import { activeEndT, activeStartT, samplePoseAt } from '../session';
import type { SessionTrajectory } from '../session';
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
  const results: CollisionInterval[] = [];

  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      const a = robots[i] as SessionTrajectory;
      const b = robots[j] as SessionTrajectory;
      const origin = Math.min(activeStartT(a), activeStartT(b));
      const from = origin - (delta > 0 ? 2 * delta : 0);
      const to = Math.max(activeEndT(a), activeEndT(b)) + (delta > 0 ? 2 * delta : 0);
      const offsets = delta > 0 ? toleranceOffsets(delta) : [0];

      const raw: RawInterval[] = [];
      for (const offset of offsets) raw.push(...scanPair(a, b, step, offset, origin, from, to));
      if (raw.length === 0) continue;

      // Merge windows that touch across shifts. A planned interval jumps to
      // its closest nominal witness; a tolerance-only interval uses its closest
      // non-zero witness. Stable-id tie-breaking is deterministic when the
      // caller swaps robot order (offsetS reverses with b vs a).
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
          if (cur) results.push(toCollision(cur, delta, a, b));
          cur = { ...interval };
        }
      }
      if (cur) results.push(toCollision(cur, delta, a, b));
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
