/**
 * Start-delay optimisation (phase-2 task 12): with every slot's route fixed,
 * find the least extra waiting that clears the plan, and say why.
 *
 * `optimizeStartDelays(input, evaluate)` is a pure function. The lattice is
 * integer: slot i may start at `current_i + k_i · stepS` for k_i in
 * `[0, maxSteps_i]` — the current start is never advanced in this version.
 * The search deepens level by level in the TOTAL added wait (Σk = 0, 1, 2, …)
 * and enumerates each level completely in lexicographic order, so the first
 * level that yields `maxCount` feasible vectors holds the global optimum
 * under the ranking (total wait → priority wait → worst single wait → finish
 * → slot order). Nothing is pruned on the evaluator's output: `evaluate` is
 * a black box and a delay does not monotonically reduce conflicts, so the
 * only skips are lattice facts — per-slot ranges, the deadline, start-order
 * constraints and the budgets. Every stop is reported for what it is: a
 * budget or a cancellation truncates the search, and a truncated search
 * never claims a global optimum or "no solution".
 *
 * A damaged plan is not searched at all. The lattice is anchored on each
 * slot's current start and applies delays by rewriting the FIRST wait, so
 * the optimiser reads every slot itself first (`readSlot`), before anything
 * of core's replay layer touches it — `resolveSequence` throws on a `sequence`
 * that is not an object of segments, repairs an illegal wait, and plays the
 * slot's current trajectory for a route id that does not resolve:
 *
 *  1. a structurally damaged composition, or a legacy car whose `startDelayS`
 *     is not a finite number ≥ 0: `bad-robot-timing:<slot>` (#469, #470).
 *     Core's replay layer takes a legacy `startDelayS` as it finds it. The
 *     session load boundary refuses such a value by name (#476), so a
 *     negative, null or string delay in memory is a mutated or hand-built
 *     robot (#482) — refused here all the same, on the optimiser's own
 *     account;
 *  2. an illegal wait or play time on a raw segment (`rawSegmentIssues`):
 *     `bad-delay` / `bad-segment-wait` / `bad-segment-play` (#464);
 *  3. a route reference that does not resolve (`unresolvedSegments`):
 *     `unresolved-segment:<slot>` — its span would otherwise come from the
 *     trajectory core falls back to.
 *
 * Each is refused on the optimiser's own account, whatever the evaluator
 * says. A refused slot yields no lattice and no deadline claim; its start
 * line in `baseline` reports only what could be read. And whatever the
 * evaluator is, a baseline that carries an 'invalid'-family reason
 * (`DELAY_INVALID_INPUT`) is handed back as invalid input even when a known
 * collision elsewhere makes its status 'conflict': the collision is still in
 * `baseline.assessment`, and no delay can mend the data.
 *
 * None of this is an exception: every one of these inputs returns a result
 * whose `baseline.assessment` is the evaluator's verdict on the raw picks.
 *
 * Hard constraints held by every returned solution: feasibility (the
 * evaluator says 'clear'), locked and opponent slots untouched, per-slot
 * ranges, start-order pairs, the deadline (nominal finish of every slot ≤
 * deadlineS, +1e-6 s as in checkSequenceTiming — built into each slot's
 * lattice) and the total-wait cap. They all hold at once or the vector is
 * not a solution.
 */

import type { Alliance } from '../types';
import type { AutoSequence } from '../auto-sequence';
import { activeEndT } from '../session';
import {
  activeSpanS,
  currentStartDelayS,
  rebuildPicksWithDelays,
  slotAlliance,
  withStartDelay,
} from './delay-replay';
import { compareDelayKeys, enumerateDelayLevel, rankKeyOf, saturatedProduct, startsInOrder, stepsWithin } from './delay-grid';
import type { DelayRankKey } from './delay-grid';
import { dedupeReasons, hasDelayIndependentUnknown, hasInvalidInput, rawSegmentIssues, segmentIssueReason, sequenceStructureIssue, unresolvedSegments } from './delay-contract';
import type { DelayAssessment, DelayAssessmentStatus, DelayEvaluate, DelayPickedRoute } from './delay-contract';

/** Per-slot freedom. Unlisted slots may be delayed up to the deadline / the guards. */
export interface DelaySlotRules {
  /** Keep the current start — a locked car. */
  locked?: boolean;
  /** Latest allowed start, seconds (absolute). Must not be below the current start. */
  maxDelayS?: number;
  /** Latest added wait for this slot, seconds. The tighter of the two bounds wins. */
  maxAddedWaitS?: number;
}

/** Deterministic compute budget — counts, never wall-clock, so a rerun stops at the same vector. */
export interface DelaySearchBudget {
  /** Maximum calls to `evaluate`, the baseline included. */
  maxEvaluations?: number;
  /** Maximum lattice vectors enumerated, evaluated or skipped by a constraint. */
  maxVisited?: number;
}

export interface OptimizeStartDelaysInput {
  /** One pick per slot: the chosen routes with their CURRENT start delays. Never modified. */
  picks: readonly DelayPickedRoute[];
  /** Lattice step in seconds. Starts are `current + k · stepS`; k is an integer. */
  stepS: number;
  slots?: Readonly<Record<string, DelaySlotRules>>;
  /**
   * Soft: these cars should start first. Added wait on them ranks right
   * after the total, before the worst single wait. For a hard rule use
   * `locked` or `startNoLaterThan`.
   */
  prioritySlotIds?: readonly string[];
  /** Hard: `[a, b]` means a starts no later than b. */
  startNoLaterThan?: readonly (readonly [string, string])[];
  /**
   * Hard: the nominal finish of every slot must be ≤ this (+1e-6 s). Also
   * bounds each slot's lattice. The evaluator may enforce its own deadline
   * independently; both apply.
   */
  deadlineS?: number;
  /** Hard: the sum of added waits must not exceed this. */
  maxTotalWaitS?: number;
  /** How many ranked solutions to return. Default 1. */
  maxCount?: number;
  budget?: DelaySearchBudget;
  /** Refuse a lattice with more points than this before searching. Default 1e6. */
  maxGridPoints?: number;
  /** Polled before every vector; a structural subset of AbortSignal. */
  signal?: { readonly aborted: boolean };
  /**
   * The alliance whose cars may be delayed; cars of the other alliance stay
   * where they are (they are still evaluated). Default: the picks' own
   * alliance — required explicitly when the picks span two alliances.
   */
  alliance?: Alliance;
}

export type DelaySearchStatus = 'solved' | 'no-solution' | 'truncated' | 'cancelled' | 'invalid-input';

export type DelayStopReason =
  /** The current plan already satisfies everything; it is kept as is. */
  | 'baseline-kept'
  /** Enough solutions found at a level that was enumerated completely (or the lattice ran out). */
  | 'optimal-found'
  /** The whole lattice within the constraints was explored; nothing is feasible. */
  | 'no-solution'
  /** A budget ran out mid-level. */
  | 'budget-exhausted'
  | 'cancelled'
  | 'invalid-input'
  | 'grid-too-large';

export interface DelaySolutionStart {
  slotId: string;
  routeId: string;
  /** Start before the change. */
  previousDelayS: number;
  /** Absolute start after the change, seconds after auto start. */
  delayS: number;
  /** delayS − previousDelayS, always ≥ 0. */
  addedWaitS: number;
  /**
   * Nominal finish (activeEndT) with delayS applied. In `baseline.starts` a
   * slot the optimiser refused reports what it could read: its start as
   * written — NaN when that is not a number — and a finish of NaN whenever
   * the start or the span was not a finite number (a real NaN in memory,
   * `refusedFinishS`; ±Infinity is never reported as a finish, #481). No
   * solution ever holds such a slot.
   */
  finishS: number;
}

export interface DelaySolution {
  /** 1-based rank under the ordering. */
  rank: number;
  /** Absolute start per slot id. */
  delays: Readonly<Record<string, number>>;
  starts: readonly DelaySolutionStart[];
  totalAddedWaitS: number;
  priorityAddedWaitS: number;
  maxAddedWaitS: number;
  finishS: number;
  /** Total added wait in whole lattice steps. */
  levelSteps: number;
  assessment: DelayAssessment;
  /**
   * True when every lattice vector with less total wait was enumerated and
   * this solution's own level was completed — i.e. it is the global optimum
   * under the ordering. False for anything found in a level a budget or a
   * cancellation cut short.
   */
  optimal: boolean;
}

export interface DelaySearchStats {
  slotCount: number;
  variableSlotCount: number;
  lockedSlotIds: readonly string[];
  opponentSlotIds: readonly string[];
  stepsPerSlot: readonly { slotId: string; maxSteps: number }[];
  /** Π(maxSteps + 1) over all slots; Infinity when it exceeded maxGridPoints. */
  gridPoints: number;
  /** Σ maxSteps — the deepest level the lattice has. */
  latticeSteps: number;
  /** Deepest level the search may visit (also capped by maxTotalWaitS). */
  levelCap: number;
  /** Deepest level enumerated completely; −1 when none was. */
  levelsCompleted: number;
  visited: number;
  /** Vectors skipped by a constraint without being evaluated. */
  skipped: number;
  /** Calls to evaluate, the baseline included. */
  evaluated: number;
  /** Evaluations that came back 'clear'. */
  feasible: number;
  /** Evaluation counts by status. */
  assessments: Readonly<Record<DelayAssessmentStatus, number>>;
  budget: { maxEvaluations: number; maxVisited: number };
}

export interface OptimizeStartDelaysResult {
  status: DelaySearchStatus;
  stopReason: DelayStopReason;
  /**
   * True when the stopping rule settles the lattice: the optimum is proven
   * (baseline-kept, optimal-found) or no point is feasible (no-solution).
   * False after a budget or a cancellation — then read `solutions[].optimal`.
   */
  exhaustive: boolean;
  /**
   * The unchanged plan and its assessment — evaluated and reported for every
   * structural outcome, refusals included: the assessment is the evaluator's
   * verdict on the raw picks, and `starts` has one line per slot.
   */
  baseline: { starts: readonly DelaySolutionStart[]; assessment: DelayAssessment; feasible: boolean };
  solutions: readonly DelaySolution[];
  search: DelaySearchStats;
  /** Why the input was refused, or why nothing can work. */
  issues: readonly string[];
  disclaimer: string;
}

/** Smallest lattice step, seconds. Smaller steps only multiply the lattice. */
export const DELAY_MIN_STEP_S = 1e-3;
export const DELAY_DEFAULT_BUDGET: Readonly<Required<DelaySearchBudget>> = { maxEvaluations: 5000, maxVisited: 200_000 };
export const DELAY_DEFAULT_MAX_GRID_POINTS = 1_000_000;
/** Same epsilon as checkSequenceTiming and the evaluator's deadline check. */
export const DELAY_OPTIMIZER_DEADLINE_EPSILON_S = 1e-6;
export const START_DELAY_DISCLAIMER =
  'A recommendation means no conflict was detected for the given inputs, detectors, tolerance and deadline. It is not a guarantee of on-field safety.';

interface SlotPlan {
  slotId: string;
  routeId: string;
  /** The start the lattice anchors on; see `readSlot`. */
  currentDelayS: number;
  spanS: number;
  maxSteps: number;
  locked: boolean;
  opponent: boolean;
  priority: boolean;
  /** True when the optimiser refused the slot on its own account: no lattice, no deadline claim. */
  refused: boolean;
}

/** What the optimiser reads of one slot before anything of core's replay layer may touch it. */
interface SlotRead {
  /** Reasons that refuse the slot on the optimiser's own account; empty when the slot can be modelled. */
  reasons: string[];
  /** The start the lattice anchors on. A refused slot keeps the value it really carries when that is a number, NaN otherwise. */
  currentDelayS: number;
  /** Movement span, seconds; NaN when the slot was refused or the span is not a finite number. */
  spanS: number;
}

const isLegalDelay = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The optimiser's own read of one slot, in the order that keeps core's replay
 * layer out of reach of anything it would throw on, repair or substitute:
 *
 *  1. structure — a `sequence` that is not an object of segments is refused
 *     outright (`bad-robot-timing`): `resolveSequence` throws on it. Nothing
 *     of it is read into a number.
 *  2. a legacy car's `startDelayS` — the one start delay core takes as it
 *     finds it. Not a finite number ≥ 0: `bad-robot-timing`. The span stays
 *     readable (it does not depend on the delay), so the baseline can still
 *     report the finish the robot implies while the start is a finite number
 *     (−1 s on a 4 s route finishes at 3 s); with a start or a span that is
 *     not finite the finish is NaN outright (`refusedFinishS`, #481) — it is
 *     never left to the addition, which yields ±Infinity there.
 *  3. a composition's raw segment values (`rawSegmentIssues`) and references
 *     (`unresolvedSegments`) — illegal values keep their segment codes, a
 *     reference that does not resolve is `unresolved-segment`.
 *
 * A refused composition yields no timing: its start is the raw first wait
 * when that is a number, and its span is NaN — the replay layer would have to
 * repair or substitute to produce one, and a lattice bound (a deadline claim
 * especially) derived from that would be a statement about a plan the caller
 * never made.
 */
function readSlot(pick: DelayPickedRoute): SlotRead {
  const { slotId, robot } = pick;
  if (sequenceStructureIssue(robot.sequence) !== undefined) {
    return { reasons: [`bad-robot-timing:${slotId}`], currentDelayS: Number.NaN, spanS: Number.NaN };
  }
  if (robot.sequence === undefined) {
    const raw: unknown = robot.startDelayS;
    const currentDelayS = typeof raw === 'number' ? raw : Number.NaN;
    const spanS = activeSpanS(robot);
    const legal = isLegalDelay(raw) && isLegalDelay(spanS);
    return { reasons: legal ? [] : [`bad-robot-timing:${slotId}`], currentDelayS, spanS };
  }
  const composition: AutoSequence = robot.sequence;
  const reasons = dedupeReasons([
    ...rawSegmentIssues(composition).map((issue) => segmentIssueReason(slotId, issue)),
    ...unresolvedSegments(robot).map((issue) => segmentIssueReason(slotId, issue)),
  ]);
  if (reasons.length > 0) {
    const first: unknown = (composition.segments[0] as { waitBeforeS?: unknown } | undefined)?.waitBeforeS;
    return { reasons, currentDelayS: typeof first === 'number' ? first : Number.NaN, spanS: Number.NaN };
  }
  // Legal and resolvable: from here on the replay layer has nothing left to repair.
  const currentDelayS = currentStartDelayS(robot);
  const spanS = activeSpanS(robot);
  const legal = isLegalDelay(currentDelayS) && isLegalDelay(spanS);
  return { reasons: legal ? [] : [`bad-robot-timing:${slotId}`], currentDelayS, spanS };
}

interface OrderRule { a: number; b: number }

interface Found { steps: number[]; assessment: DelayAssessment; key: DelayRankKey }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const NOT_EVALUATED: DelayAssessment = {
  status: 'invalid', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0,
  finishS: null, minCenterDistanceM: null, reasons: ['not-evaluated'],
};

const emptyAssessments = (): Record<DelayAssessmentStatus, number> => ({ clear: 0, conflict: 0, unknown: 0, invalid: 0 });

export function optimizeStartDelays(input: OptimizeStartDelaysInput, evaluate: DelayEvaluate): OptimizeStartDelaysResult {
  const budget: Required<DelaySearchBudget> = {
    maxEvaluations: input?.budget?.maxEvaluations ?? DELAY_DEFAULT_BUDGET.maxEvaluations,
    maxVisited: input?.budget?.maxVisited ?? DELAY_DEFAULT_BUDGET.maxVisited,
  };
  const issues: string[] = [];
  const assessments = emptyAssessments();
  const found: Found[] = [];
  let baseline: OptimizeStartDelaysResult['baseline'] = { starts: [], assessment: NOT_EVALUATED, feasible: false };
  const stats: DelaySearchStats = {
    slotCount: 0, variableSlotCount: 0, lockedSlotIds: [], opponentSlotIds: [], stepsPerSlot: [],
    gridPoints: 0, latticeSteps: 0, levelCap: 0, levelsCompleted: -1,
    visited: 0, skipped: 0, evaluated: 0, feasible: 0, assessments, budget,
  };
  const finish = (status: DelaySearchStatus, stopReason: DelayStopReason, exhaustive: boolean,
    solutions: readonly DelaySolution[] = []): OptimizeStartDelaysResult => ({
    status, stopReason, exhaustive, baseline, solutions,
    search: { ...stats, feasible: found.length + (baseline.feasible ? 1 : 0), assessments: { ...assessments } },
    issues, disclaimer: START_DELAY_DISCLAIMER,
  });

  /* ---------------- structural validation ---------------- */
  const rawPicks: unknown = input?.picks;
  const stepS: unknown = input?.stepS;
  if (!Array.isArray(rawPicks) || rawPicks.length === 0) issues.push('picks-missing');
  else {
    const seen = new Set<string>();
    rawPicks.forEach((pick, index) => {
      const robot: unknown = (pick as DelayPickedRoute | undefined)?.robot;
      const slotId = isRecord(pick) ? pick.slotId : undefined;
      if (!isRecord(pick) || typeof slotId !== 'string' || slotId === '' ||
          typeof pick.routeId !== 'string' || !isRecord(robot) || !isRecord(robot.trajectory) ||
          !Array.isArray(robot.trajectory.samples)) {
        issues.push(`invalid-pick:${index}`);
        return;
      }
      if (seen.has(slotId)) issues.push(`duplicate-slot:${slotId}`);
      seen.add(slotId);
    });
  }
  if (typeof evaluate !== 'function') issues.push('evaluate-missing');
  if (typeof stepS !== 'number' || !Number.isFinite(stepS) || stepS <= 0) issues.push('step-invalid');
  else if (stepS < DELAY_MIN_STEP_S) issues.push('step-too-small');

  const picks = (Array.isArray(rawPicks) ? rawPicks : []) as readonly DelayPickedRoute[];
  const knownIds = new Set<string>();
  for (const pick of picks) if (isRecord(pick) && typeof pick.slotId === 'string') knownIds.add(pick.slotId);
  const indexOf = (slotId: string): number => picks.findIndex((pick) => pick?.slotId === slotId);

  const slotsRules: unknown = input?.slots;
  if (slotsRules !== undefined) {
    if (!isRecord(slotsRules)) issues.push('slot-rules-invalid');
    else {
      for (const [slotId, rule] of Object.entries(slotsRules)) {
        if (!knownIds.has(slotId)) issues.push(`unknown-slot-rule:${slotId}`);
        if (!isRecord(rule) ||
            (rule.locked !== undefined && typeof rule.locked !== 'boolean') ||
            (rule.maxDelayS !== undefined && (!Number.isFinite(rule.maxDelayS) || (rule.maxDelayS as number) < 0)) ||
            (rule.maxAddedWaitS !== undefined && (!Number.isFinite(rule.maxAddedWaitS) || (rule.maxAddedWaitS as number) < 0))) {
          issues.push(`slot-rules-invalid:${slotId}`);
        }
      }
    }
  }
  const priorityIds: unknown = input?.prioritySlotIds;
  if (priorityIds !== undefined) {
    if (!Array.isArray(priorityIds)) issues.push('priority-invalid');
    else for (const id of priorityIds as readonly unknown[]) {
      if (typeof id !== 'string' || !knownIds.has(id)) issues.push(`unknown-priority-slot:${String(id)}`);
    }
  }
  const orderRules: OrderRule[] = [];
  const rawOrder: unknown = input?.startNoLaterThan;
  if (rawOrder !== undefined) {
    if (!Array.isArray(rawOrder)) issues.push('order-invalid');
    else rawOrder.forEach((pair, index) => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' ||
          !knownIds.has(pair[0]) || !knownIds.has(pair[1]) || pair[0] === pair[1]) {
        issues.push(`bad-order-constraint:${index}`);
        return;
      }
      orderRules.push({ a: indexOf(pair[0]), b: indexOf(pair[1]) });
    });
  }
  const deadlineS: unknown = input?.deadlineS;
  if (deadlineS !== undefined && (typeof deadlineS !== 'number' || !Number.isFinite(deadlineS) || deadlineS <= 0)) {
    issues.push('deadline-invalid');
  }
  const maxTotalWaitS: unknown = input?.maxTotalWaitS;
  if (maxTotalWaitS !== undefined && (typeof maxTotalWaitS !== 'number' || !Number.isFinite(maxTotalWaitS) || maxTotalWaitS < 0)) {
    issues.push('max-total-wait-invalid');
  }
  const maxCount: unknown = input?.maxCount ?? 1;
  if (!Number.isInteger(maxCount) || (maxCount as number) < 1) issues.push('max-count-invalid');
  if (!Number.isInteger(budget.maxEvaluations) || budget.maxEvaluations < 1 ||
      !Number.isInteger(budget.maxVisited) || budget.maxVisited < 1) issues.push('budget-invalid');
  const maxGridPoints: unknown = input?.maxGridPoints ?? DELAY_DEFAULT_MAX_GRID_POINTS;
  if (!Number.isInteger(maxGridPoints) || (maxGridPoints as number) < 1) issues.push('max-grid-points-invalid');
  const signal: unknown = input?.signal;
  if (signal !== undefined && (!isRecord(signal) || typeof signal.aborted !== 'boolean')) issues.push('signal-invalid');
  if (issues.length > 0) return finish('invalid-input', 'invalid-input', false);

  const step = stepS as number;
  const deadline = deadlineS as number | undefined;
  const count = maxCount as number;
  const totalWaitCap = maxTotalWaitS as number | undefined;
  const abortSignal = signal as { readonly aborted: boolean } | undefined;
  const gridCap = maxGridPoints as number;
  const slotCount = picks.length;
  stats.slotCount = slotCount;

  /* ---------------- slot plans ---------------- */
  const alliances = new Set(picks.map((pick) => slotAlliance(pick.robot)));
  const ownAlliance: Alliance | undefined = input.alliance ?? (alliances.size === 1 ? slotAlliance(picks[0]!.robot) : undefined);
  if (ownAlliance === undefined) issues.push('alliance-ambiguous');

  const plans: SlotPlan[] = picks.map((pick) => {
    // The optimiser's own read of the slot, before any normalisation tells
    // it where the lattice starts. A refused slot is inert: no bound, no
    // range and no deadline claim is derived from it.
    const read = readSlot(pick);
    issues.push(...read.reasons);
    const refused = read.reasons.length > 0;
    const opponent = ownAlliance !== undefined && slotAlliance(pick.robot) !== ownAlliance;
    const rule: DelaySlotRules = isRecord(slotsRules) ? ((slotsRules[pick.slotId] as DelaySlotRules | undefined) ?? {}) : {};
    const locked = rule.locked === true;
    let maxSteps = 0;
    if (!refused) {
      let cap = Number.POSITIVE_INFINITY;
      if (rule.maxDelayS !== undefined) {
        const within = stepsWithin(read.currentDelayS, rule.maxDelayS, step);
        if (within < 0) issues.push(`max-below-current:${pick.slotId}`);
        cap = Math.min(cap, Math.max(0, within));
      }
      if (rule.maxAddedWaitS !== undefined) cap = Math.min(cap, Math.max(0, stepsWithin(0, rule.maxAddedWaitS, step)));
      if (deadline !== undefined) {
        const within = stepsWithin(read.currentDelayS + read.spanS, deadline + DELAY_OPTIMIZER_DEADLINE_EPSILON_S, step);
        if (within < 0) issues.push(`deadline-infeasible:${pick.slotId}`);
        cap = Math.min(cap, Math.max(0, within));
      }
      const variable = !locked && !opponent;
      if (variable && cap === Number.POSITIVE_INFINITY) issues.push(`unbounded-range:${pick.slotId}`);
      maxSteps = variable ? cap : 0;
    }
    return {
      slotId: pick.slotId,
      routeId: pick.routeId,
      currentDelayS: read.currentDelayS,
      spanS: read.spanS,
      maxSteps,
      locked,
      opponent,
      priority: Array.isArray(priorityIds) && (priorityIds as readonly unknown[]).includes(pick.slotId),
      refused,
    };
  });
  stats.lockedSlotIds = plans.filter((plan) => plan.locked).map((plan) => plan.slotId);
  stats.opponentSlotIds = plans.filter((plan) => plan.opponent).map((plan) => plan.slotId);
  stats.stepsPerSlot = plans.map((plan) => ({ slotId: plan.slotId, maxSteps: plan.maxSteps }));
  stats.variableSlotCount = plans.filter((plan) => plan.maxSteps > 0).length;
  stats.latticeSteps = plans.reduce((sum, plan) => sum + plan.maxSteps, 0);
  const levelCapByWait = totalWaitCap === undefined ? Number.POSITIVE_INFINITY : Math.max(0, stepsWithin(0, totalWaitCap, step));
  stats.levelCap = Math.min(stats.latticeSteps, levelCapByWait);

  /* ---------------- the lattice ---------------- */
  const startOf = (index: number, k: number): number => (plans[index] as SlotPlan).currentDelayS + k * step;
  const finishOf = (index: number, k: number): number | null => startOf(index, k) + (plans[index] as SlotPlan).spanS;
  /**
   * The finish a refused slot's start line reports: its start plus its span,
   * both as read. NaN whenever either is not a finite number — said outright,
   * never left to the addition. Core's replay layer contains an illegal
   * legacy delay rather than putting it on the clock (#476: it plays as 0),
   * so `activeSpanS` keeps the finite span of a car started at ±Infinity, and
   * `start + span` alone yields ±Infinity there — a finish of ±Infinity reads
   * like a time (#481). The start line keeps the raw numbers for the
   * diagnosis; only the finish is withheld.
   */
  const refusedFinishS = (plan: SlotPlan): number =>
    Number.isFinite(plan.currentDelayS) && Number.isFinite(plan.spanS) ? plan.currentDelayS + plan.spanS : Number.NaN;
  const constraintsHold = (steps: readonly number[]): boolean => {
    // The deadline and the per-slot ranges are built into maxSteps; what is
    // left to check per vector is the start-order rules.
    for (const rule of orderRules) {
      if (!startsInOrder(startOf(rule.a, steps[rule.a] as number), startOf(rule.b, steps[rule.b] as number))) return false;
    }
    return true;
  };
  const describeStarts = (steps: readonly number[]): DelaySolutionStart[] => plans.map((plan, index) => {
    const k = steps[index] as number;
    const delayS = startOf(index, k);
    return {
      slotId: plan.slotId,
      routeId: plan.routeId,
      previousDelayS: plan.currentDelayS,
      delayS,
      addedWaitS: k * step,
      // The finish comes from the existing activeEndT on the rebuilt robot,
      // not from the lattice arithmetic — except for a refused slot, which is
      // never rebuilt (withStartDelay would throw on it, and core would have
      // to repair or substitute to rebuild it): it reports what it could
      // read (`refusedFinishS`).
      finishS: plan.refused ? refusedFinishS(plan) : activeEndT(withStartDelay(picks[index]!.robot, delayS)),
    };
  });
  const describeSolution = (entry: Found, rank: number, optimal: boolean): DelaySolution => {
    const starts = describeStarts(entry.steps);
    return {
      rank,
      delays: Object.fromEntries(starts.map((start) => [start.slotId, start.delayS])) as Record<string, number>,
      starts,
      totalAddedWaitS: entry.key.levelSteps * step,
      priorityAddedWaitS: entry.key.prioritySteps * step,
      maxAddedWaitS: entry.key.maxSteps * step,
      finishS: Math.max(...starts.map((start) => start.finishS)),
      levelSteps: entry.key.levelSteps,
      assessment: entry.assessment,
      optimal,
    };
  };

  /* ---------------- baseline ---------------- */
  const baselineAssessment = evaluate(picks);
  assessments[baselineAssessment.status] += 1;
  stats.visited = 1;
  stats.evaluated = 1;
  const zeros = new Array<number>(slotCount).fill(0);
  // A slot the optimiser itself refused can never make a feasible plan,
  // whatever the evaluator makes of the raw picks.
  const baselineFeasible = !plans.some((plan) => plan.refused) &&
    baselineAssessment.status === 'clear' && constraintsHold(zeros);
  baseline = { starts: describeStarts(zeros), assessment: baselineAssessment, feasible: baselineFeasible };

  if (issues.length > 0) {
    if (issues.every((issue) => issue.startsWith('deadline-infeasible:'))) {
      // No lattice point can finish in time: the current start already
      // overshoots, and every other point starts later.
      issues.push('no-lattice-point-meets-the-deadline');
      return finish('no-solution', 'no-solution', true);
    }
    return finish('invalid-input', 'invalid-input', false);
  }
  // Invalid data is not something a delay can mend. The status alone is not
  // enough: a known collision elsewhere makes it 'conflict', and the lattice
  // would then be anchored on — and the first wait rewritten over — a plan
  // core repairs silently. The collision stays in `baseline.assessment`.
  if (baselineAssessment.status === 'invalid' || hasInvalidInput(baselineAssessment.reasons)) {
    issues.push('baseline-invalid', ...baselineAssessment.reasons);
    return finish('invalid-input', 'invalid-input', false);
  }
  if (baselineAssessment.status === 'unknown' || hasDelayIndependentUnknown(baselineAssessment.reasons)) {
    // A slot that is missing, hidden, empty, unresolvable or logged keeps
    // the set unevaluable at every delay — even when a conflict is also
    // known (conflict outranks unknown in the status). Say so now instead
    // of spending the budget on a lattice that can never come back clear.
    issues.push('baseline-unknown', ...baselineAssessment.reasons);
    return finish('invalid-input', 'invalid-input', false);
  }
  if (baselineFeasible) {
    stats.levelsCompleted = 0; // level 0 is the baseline, and it is the whole answer
    const key = rankKeyOf(zeros, plans.map((plan) => plan.priority), finishOf);
    return finish('solved', 'baseline-kept', true, [describeSolution({ steps: zeros, assessment: baselineAssessment, key }, 1, true)]);
  }
  stats.gridPoints = saturatedProduct(plans.map((plan) => plan.maxSteps + 1), gridCap);
  if (!Number.isFinite(stats.gridPoints)) {
    issues.push(`grid-too-large:${stats.latticeSteps}`);
    return finish('invalid-input', 'grid-too-large', false);
  }
  if (abortSignal?.aborted === true) return finish('cancelled', 'cancelled', false);

  /* ---------------- search: deepen by total added wait ---------------- */
  const priorityFlags = plans.map((plan) => plan.priority);
  const variableIndexes = plans.map((plan, index) => (plan.maxSteps > 0 ? index : -1)).filter((index) => index >= 0);
  const variableCaps = variableIndexes.map((index) => (plans[index] as SlotPlan).maxSteps);
  let stopReason: DelayStopReason = 'no-solution';
  let exhaustive = true;

  for (let level = 0; level <= stats.levelCap; level++) {
    // Level 0 is the baseline, already evaluated and found not feasible.
    if (level > 0) {
      const complete = enumerateDelayLevel(variableCaps, level, (variableSteps) => {
        if (abortSignal?.aborted === true) { stopReason = 'cancelled'; exhaustive = false; return false; }
        if (stats.visited + 1 > budget.maxVisited) { stopReason = 'budget-exhausted'; exhaustive = false; return false; }
        stats.visited += 1;
        const steps = new Array<number>(slotCount).fill(0);
        variableIndexes.forEach((slotIndex, position) => { steps[slotIndex] = variableSteps[position] as number; });
        if (!constraintsHold(steps)) { stats.skipped += 1; return true; }
        if (stats.evaluated >= budget.maxEvaluations) { stopReason = 'budget-exhausted'; exhaustive = false; return false; }
        const delays = new Map<string, number>();
        plans.forEach((plan, index) => delays.set(plan.slotId, startOf(index, steps[index] as number)));
        const assessment = evaluate(rebuildPicksWithDelays(picks, delays));
        assessments[assessment.status] += 1;
        stats.evaluated += 1;
        if (assessment.status === 'clear') {
          found.push({ steps, assessment, key: rankKeyOf(steps, priorityFlags, finishOf) });
        }
        return true;
      });
      if (!complete) break;
    }
    stats.levelsCompleted = level;
    if (found.length >= count) { stopReason = 'optimal-found'; break; }
  }
  if (stopReason === 'no-solution' && found.length > 0) stopReason = 'optimal-found';

  found.sort((x, y) => compareDelayKeys(x.key, y.key));
  const solutions = found.slice(0, count).map((entry, index) => describeSolution(entry, index + 1,
    stopReason === 'optimal-found' || entry.key.levelSteps <= stats.levelsCompleted));
  const status: DelaySearchStatus = stopReason === 'optimal-found' ? 'solved'
    : stopReason === 'no-solution' ? 'no-solution'
    : stopReason === 'cancelled' ? 'cancelled' : 'truncated';
  return finish(status, stopReason, exhaustive, solutions);
}
