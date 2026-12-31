/**
 * Structural half of the start-delay search: the integer lattice, the
 * constraint checks and the ranking. Nothing here evaluates a candidate —
 * every pruning rule in this file is a statement about the lattice itself,
 * which is what makes it safe to skip a vector without calling `evaluate`.
 *
 * Lattice: each slot starts at `current + k · stepS` for an integer step
 * number `k` in `[0, maxSteps]`. Absolute delays are derived from the
 * integer k, never accumulated in floating point.
 */

export interface DelayRankKey {
  /** Σk — total added wait, in whole steps. Ranks first. */
  levelSteps: number;
  /** Σk over the priority slots — added wait on the cars that should start first. */
  prioritySteps: number;
  /** max k — the largest single-car added wait. */
  maxSteps: number;
  /** Latest nominal finish, seconds; null when unknown (ranks last). */
  finishS: number | null;
  /** The k vector in slot order — the final, stable tie-break. */
  steps: readonly number[];
}

/** Total order on solutions: total wait, priority wait, worst single wait, finish, slot order. */
export function compareDelayKeys(a: DelayRankKey, b: DelayRankKey): number {
  if (a.levelSteps !== b.levelSteps) return a.levelSteps - b.levelSteps;
  if (a.prioritySteps !== b.prioritySteps) return a.prioritySteps - b.prioritySteps;
  if (a.maxSteps !== b.maxSteps) return a.maxSteps - b.maxSteps;
  const finishA = a.finishS ?? Number.POSITIVE_INFINITY;
  const finishB = b.finishS ?? Number.POSITIVE_INFINITY;
  if (finishA !== finishB) return finishA - finishB;
  const length = Math.min(a.steps.length, b.steps.length);
  for (let i = 0; i < length; i++) {
    const x = a.steps[i] as number;
    const y = b.steps[i] as number;
    if (x !== y) return x - y;
  }
  return a.steps.length - b.steps.length;
}

/**
 * Largest integer k with `current + k · stepS ≤ limit`. The 1e-9 guard lets
 * an exact multiple count (0.5 / 0.25 is 2, not 1.999…). Negative when even
 * the current start is past the limit.
 */
export function stepsWithin(currentS: number, limitS: number, stepS: number): number {
  return Math.floor((limitS - currentS) / stepS + 1e-9);
}

/** Product of the per-slot lattice sizes, or Infinity as soon as it exceeds `cap`. */
export function saturatedProduct(sizes: readonly number[], cap: number): number {
  let product = 1;
  for (const size of sizes) {
    product *= size;
    if (!(product <= cap)) return Number.POSITIVE_INFINITY;
  }
  return product;
}

/**
 * `a` starts no later than `b`, on absolute starts. The 1e-9 guard treats
 * starts that differ only by rounding as simultaneous.
 */
export function startsInOrder(startA: number, startB: number): boolean {
  return startA <= startB + 1e-9;
}

/**
 * Enumerate every vector of non-negative integers that sums to `level`
 * with `steps[i] ≤ caps[i]`, in lexicographic order. `visit` receives the
 * vector (valid only during the call) and returns false to stop; the
 * enumeration then ends immediately and returns false.
 * @returns true when the level was enumerated to the end.
 */
export function enumerateDelayLevel(
  caps: readonly number[],
  level: number,
  visit: (steps: readonly number[]) => boolean,
): boolean {
  const count = caps.length;
  if (count === 0 || level < 0) return true;
  const steps = new Array<number>(count).fill(0);
  // capsSum[i] = Σ caps[j] for j > i — what the remaining slots can absorb.
  const capsSum = new Array<number>(count + 1).fill(0);
  for (let i = count - 1; i >= 0; i--) capsSum[i] = (capsSum[i + 1] as number) + (caps[i] as number);
  let running = true;
  const walk = (index: number, remaining: number): void => {
    if (!running) return;
    if (index === count) {
      if (remaining === 0) running = visit(steps);
      return;
    }
    const low = Math.max(0, remaining - (capsSum[index + 1] as number));
    const high = Math.min(caps[index] as number, remaining);
    for (let k = low; k <= high && running; k++) {
      steps[index] = k;
      walk(index + 1, remaining - k);
    }
  };
  walk(0, level);
  return running;
}

/** Rank key of a lattice vector. */
export function rankKeyOf(
  steps: readonly number[],
  priority: readonly boolean[],
  finishOf: (index: number, step: number) => number | null,
): DelayRankKey {
  let levelSteps = 0;
  let prioritySteps = 0;
  let maxSteps = 0;
  let finishS: number | null = null;
  for (let i = 0; i < steps.length; i++) {
    const k = steps[i] as number;
    levelSteps += k;
    if (priority[i]) prioritySteps += k;
    if (k > maxSteps) maxSteps = k;
    const finish = finishOf(i, k);
    if (finish !== null && (finishS === null || finish > finishS)) finishS = finish;
  }
  return { levelSteps, prioritySteps, maxSteps, finishS, steps: [...steps] };
}
