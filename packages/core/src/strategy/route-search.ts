/**
 * Multi-route combination search (Phase 2 · batch 1 · task 13): pick one
 * prepared route per robot slot, enumerate the combinations, score each
 * with the caller's evaluator and return a reproducible, explainable list.
 *
 * What this module does and does not do:
 * - It enumerates lazily and keeps only the top K plus counts, so memory
 *   stays bounded whatever the space; the odometer visits combinations in a
 *   fixed order (slot order, option order), so the same inputs give the
 *   same ordinals, the same ranking and the same accounting.
 * - It never judges risk. Status, pair counts, hits, finish time and
 *   minimum center distance all come from `evaluate` (task 12's
 *   `createCandidateEvaluator`); this module only filters what cannot be a
 *   plan at all (invalid state, empty arrangement, hidden robot, logged
 *   run, mixed alliance) and reports every exclusion with its reason.
 * - It does hold a verdict to its own evidence (#465): a `clear` that still
 *   counts a planned pair, a bounds hit or an obstacle hit is filed under
 *   `conflicts` — verdict, counts and reasons kept verbatim — and is never
 *   recommended; a `clear` whose counts cannot be read is not trusted as
 *   feasible.
 * - It never falls back silently. Core's playback self-heals a composition
 *   whose segment route no longer resolves; here that state is refused.
 * - It never claims more than it did: after a budget stop or a
 *   cancellation the list is partial, `exhaustive` is false and nothing is
 *   said about global optimality or global infeasibility.
 *
 * Each robot keeps its own start delay; no delay is optimized here.
 */

import type { SessionTrajectory } from '../session';
import type { Alliance } from '../types';
import {
  ROUTE_SEARCH_DEFAULT_BUDGET,
  ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES,
  ROUTE_SEARCH_DEFAULT_LIMIT,
  ROUTE_SEARCH_MAX_BUDGET,
  ROUTE_SEARCH_MAX_GROUP_EXAMPLES,
  ROUTE_SEARCH_MAX_LIMIT,
  ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT,
  ROUTE_SEARCH_MAX_OPTIONS_TOTAL,
  ROUTE_SEARCH_MAX_SLOTS,
} from './route-search-types';
import type {
  Assessment,
  Evaluate,
  PickedRoute,
  RouteAllianceGroupScale,
  RouteAssessmentStatus,
  RouteBaselineIssue,
  RouteBaselineMatch,
  RouteBaselineRecord,
  RouteBlockedSlot,
  RouteCombinationAlliance,
  RouteCombinationNoteCode,
  RouteCombinationRecord,
  RouteGroupSummary,
  RouteOptionIssue,
  RoutePickRecord,
  RouteRecommendation,
  RouteSearchInput,
  RouteSearchIssue,
  RouteSearchIssueCode,
  RouteSearchResult,
  RouteSearchScale,
  RouteSearchStatus,
  RouteSearchStopReason,
} from './route-search-types';
import {
  describeRoutePick,
  routeAlliance,
  routeOptionIssueMessage,
  routeOptionIssues,
  robotStateIssues,
} from './route-search-candidates';
import { compareRouteCombinations, routeCombinationKey, safeProduct, sameRouteCombination } from './route-search-order';

export {
  ROUTE_SEARCH_DEFAULT_BUDGET,
  ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES,
  ROUTE_SEARCH_DEFAULT_LIMIT,
  ROUTE_SEARCH_MAX_BUDGET,
  ROUTE_SEARCH_MAX_GROUP_EXAMPLES,
  ROUTE_SEARCH_MAX_LIMIT,
  ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT,
  ROUTE_SEARCH_MAX_OPTIONS_TOTAL,
  ROUTE_SEARCH_MAX_SLOTS,
} from './route-search-types';
export type {
  Assessment,
  Evaluate,
  PickedRoute,
  RouteAllianceGroupScale,
  RouteAssessmentStatus,
  RouteBaselineIssue,
  RouteBaselineMatch,
  RouteBaselineRecord,
  RouteBlockedSlot,
  RouteCaveatCode,
  RouteCandidateOption,
  RouteCombinationAlliance,
  RouteCombinationNoteCode,
  RouteCombinationRecord,
  RouteGroupSummary,
  RouteOptionIssue,
  RouteOptionIssueCode,
  RoutePickProvenance,
  RoutePickRecord,
  RouteRecommendation,
  RouteRef,
  RouteSearchCancelSignal,
  RouteSearchEligibility,
  RouteSearchInput,
  RouteSearchIssue,
  RouteSearchIssueCode,
  RouteSearchResult,
  RouteSearchScale,
  RouteSearchStatus,
  RouteSearchStopReason,
  RouteSegmentPlayback,
  RouteSlotCandidates,
} from './route-search-types';
export { compareRouteIds, routeCombinationKey, sameRouteCombination } from './route-search-order';
export { robotStateIssues } from './route-search-candidates';

/** Fixed group order when alliances are searched separately. */
const ALLIANCE_ORDER: readonly Alliance[] = ['blue', 'red'];
const STATUSES: readonly RouteAssessmentStatus[] = ['clear', 'conflict', 'unknown', 'invalid'];
/** Stop when every call so far threw and at least this many were made. */
const EVALUATOR_ERROR_STREAK = 5;
/** Extra records held above K before the top buffer is sorted and trimmed. */
const TOP_BUFFER_SLACK = 64;

interface RawOption {
  routeId: string;
  robot: SessionTrajectory;
  label: string | undefined;
  index: number;
}

interface EligibleOption extends RawOption {
  alliance: Alliance;
}

interface PreparedSlot {
  slotId: string;
  raw: readonly RawOption[];
  eligible: EligibleOption[];
}

interface GroupPlan {
  alliance: RouteCombinationAlliance;
  perSlot: readonly (readonly EligibleOption[])[];
  space: number;
}

interface GroupTally {
  count: number;
  reasonCounts: Map<string, number>;
  examples: RouteCombinationRecord[];
}

/** The group a record is filed under: the claimed status, unless a `clear` verdict contradicts its own counters. */
type RecordGroup = 'recommended' | 'conflict' | 'unknown' | 'invalid';

interface Sanitized {
  assessment: Assessment;
  finishS: number | null;
  minCenterDistanceM: number | null;
  notes: RouteCombinationNoteCode[];
  group: RecordGroup;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function integerOption(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function newTally(): GroupTally {
  return { count: 0, reasonCounts: new Map(), examples: [] };
}

function summarize(tally: GroupTally): RouteGroupSummary {
  return {
    count: tally.count,
    reasonCounts: [...tally.reasonCounts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([reason, count]) => ({ reason, count })),
    examples: tally.examples,
  };
}

function emptyScale(): RouteSearchScale {
  return {
    slots: 0,
    rawOptions: 0,
    rawOptionsPerSlot: [],
    rawSpace: 0,
    invalidOptions: 0,
    hiddenOptions: 0,
    loggedOptions: 0,
    excludedOptions: 0,
    lockedSlots: 0,
    effectiveOptions: 0,
    effectiveSpace: 0,
    groups: [],
    enumerated: 0,
    evaluated: 0,
    baselineEvaluations: 0,
    evaluationsTotal: 0,
    reusedBaseline: 0,
    unvisited: 0,
    evaluatorErrors: 0,
    contradictoryAssessments: 0,
  };
}

/** The substitute for an answer the search cannot read at all: explicitly unknown, never a fake `clear`. */
function unreadableAssessment(reason: string): Sanitized {
  return {
    assessment: {
      status: 'unknown', plannedPairs: 0, tolerancePairs: 0, boundsHits: 0, obstacleHits: 0,
      finishS: null, minCenterDistanceM: null, reasons: [reason],
    },
    finishS: null,
    minCenterDistanceM: null,
    notes: ['malformed-assessment'],
    group: 'unknown',
  };
}

/**
 * Normalize an evaluator answer. Unknown stays null (never a fake 0), a
 * malformed field is reported instead of trusted, and the verdict is held
 * to its own evidence (#465):
 *
 * - `clear` with a planned pair, a bounds hit or an obstacle hit contradicts
 *   itself. The counters are the evidence, so the record is filed under
 *   `conflicts` with `hits-with-clear-status`; its status, counts and
 *   reasons stay exactly as the evaluator gave them, and it is never
 *   recommended.
 * - `clear` with no confirmed hit but a count that is not a non-negative
 *   integer cannot be checked. The unreadable count is never turned into a
 *   0 that passes: the assessment becomes `unknown` (`malformed-assessment`).
 * - A worse verdict (`conflict`, `unknown`, `invalid`) is never upgraded,
 *   whatever its other fields look like.
 * - `tolerancePairs` count pairs with no nominal overlap by the shared
 *   contract, so they contradict nothing: they stay a `tolerance-pairs`
 *   note on a recommended item. A metric that is absent is simply unknown
 *   (`unknown-metrics`); one that is unreadable becomes unknown too and
 *   sorts last like any unknown.
 */
function sanitizeAssessment(raw: unknown): Sanitized {
  if (!isRecord(raw)) return unreadableAssessment('evaluator returned a non-object assessment');
  const notes: RouteCombinationNoteCode[] = [];
  let malformed = false;
  let unreadableCount = false;
  const rawStatus = raw.status;
  const claimed: RouteAssessmentStatus = (STATUSES as readonly unknown[]).includes(rawStatus)
    ? (rawStatus as RouteAssessmentStatus)
    : 'unknown';
  if (claimed !== rawStatus) malformed = true;
  // A count is the evidence a `clear` rests on.
  const counter = (value: unknown): number => {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    malformed = true;
    unreadableCount = true;
    return 0;
  };
  // A metric only ranks; unknown never earns an advantage, so that is where an unreadable one goes.
  const metric = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    malformed = true;
    return null;
  };
  let reasons: string[] = [];
  if (Array.isArray(raw.reasons)) {
    reasons = raw.reasons.filter((reason): reason is string => typeof reason === 'string');
    if (reasons.length !== raw.reasons.length) malformed = true;
  } else if (raw.reasons !== undefined) {
    malformed = true;
  }
  const plannedPairs = counter(raw.plannedPairs);
  const tolerancePairs = counter(raw.tolerancePairs);
  const boundsHits = counter(raw.boundsHits);
  const obstacleHits = counter(raw.obstacleHits);
  const finishS = metric(raw.finishS);
  const minCenterDistanceM = metric(raw.minCenterDistanceM);
  let status = claimed;
  let group: RecordGroup = claimed === 'clear' ? 'recommended' : claimed;
  if (status === 'clear') {
    if (plannedPairs > 0 || boundsHits > 0 || obstacleHits > 0) {
      group = 'conflict';
      notes.push('hits-with-clear-status');
    } else if (unreadableCount) {
      status = 'unknown';
      group = 'unknown';
    } else {
      if (finishS === null || minCenterDistanceM === null) notes.push('unknown-metrics');
      if (tolerancePairs > 0) notes.push('tolerance-pairs');
    }
  }
  if (malformed) notes.unshift('malformed-assessment');
  return {
    assessment: { status, plannedPairs, tolerancePairs, boundsHits, obstacleHits, finishS, minCenterDistanceM, reasons },
    finishS,
    minCenterDistanceM,
    notes: [...new Set(notes)],
    group,
  };
}

function describeCancelReason(reason: unknown): string | null {
  if (reason === undefined) return null;
  if (reason instanceof Error) return reason.message || reason.name;
  if (typeof reason === 'string') return reason;
  if (isRecord(reason) && typeof reason.message === 'string') return reason.message;
  return String(reason);
}

function makeRecord(
  slotIds: readonly string[],
  picks: readonly PickedRoute[],
  labels: readonly (string | undefined)[],
  ordinal: number | null,
  alliance: RouteCombinationAlliance,
  sanitized: Sanitized,
  isBaseline: boolean,
): RouteCombinationRecord {
  const details: RoutePickRecord[] = picks.map((pick, index) =>
    describeRoutePick(slotIds[index] ?? pick.slotId, pick.routeId, pick.robot, labels[index]));
  return {
    key: routeCombinationKey(picks),
    ordinal,
    alliance,
    picks,
    details,
    assessment: sanitized.assessment,
    finishS: sanitized.finishS,
    minCenterDistanceM: sanitized.minCenterDistanceM,
    isBaseline,
    notes: sanitized.notes,
  };
}

/**
 * Search every "one route per slot" combination and rank the feasible ones.
 * Pure: inputs are never modified. Returns a result for every outcome —
 * invalid input, no solution, budget truncation and cancellation are each
 * reported distinctly; it does not throw for data problems.
 *
 * Accounting: the baseline (current selection) is evaluated first when its
 * state is valid and the budget allows, and that call counts against the
 * budget. When the enumeration reaches the baseline's own combination with
 * identical robot objects, the assessment is reused instead of evaluated
 * twice, so `scale.evaluationsTotal` is exactly the number of `evaluate`
 * calls.
 */
export function searchRouteCombinations(input: RouteSearchInput, evaluate: Evaluate): RouteSearchResult {
  const issues: RouteSearchIssue[] = [];
  const optionIssues: RouteOptionIssue[] = [];
  const blockedSlots: RouteBlockedSlot[] = [];
  const scale = emptyScale();
  const addIssue = (code: RouteSearchIssueCode, message: string, slotId?: string, routeId?: string): void => {
    issues.push(slotId === undefined ? { code, message } : { code, message, slotId, routeId });
  };

  if (!isRecord(input)) {
    addIssue('malformed-input', 'search input must be an object');
    return buildResult('invalid-input', 'invalid-input', { issues, optionIssues, blockedSlots, scale, limit: ROUTE_SEARCH_DEFAULT_LIMIT, budget: 0, used: 0, baseline: emptyBaseline(), recommended: [], conflicts: newTally(), unknown: newTally(), invalid: newTally(), cancelReason: null });
  }

  /* ---- numeric options ---- */
  const limit = integerOption(input.limit, ROUTE_SEARCH_DEFAULT_LIMIT, 1, ROUTE_SEARCH_MAX_LIMIT);
  if (limit === null) addIssue('invalid-limit', `limit must be an integer from 1 to ${ROUTE_SEARCH_MAX_LIMIT}`);
  const budget = integerOption(input.budget, ROUTE_SEARCH_DEFAULT_BUDGET, 0, ROUTE_SEARCH_MAX_BUDGET);
  if (budget === null) addIssue('invalid-budget', `budget must be an integer from 0 to ${ROUTE_SEARCH_MAX_BUDGET}`);
  const groupExamples = integerOption(input.groupExamples, ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES, 0, ROUTE_SEARCH_MAX_GROUP_EXAMPLES);
  if (groupExamples === null) addIssue('invalid-group-examples', `groupExamples must be an integer from 0 to ${ROUTE_SEARCH_MAX_GROUP_EXAMPLES}`);
  const eligibility = {
    allowHidden: input.eligibility?.allowHidden === true,
    allowLogged: input.eligibility?.allowLogged === true,
    allowMixedAlliance: input.eligibility?.allowMixedAlliance === true,
  };

  /* ---- slots and options ---- */
  const slots: PreparedSlot[] = [];
  const rawSlots = input.slots;
  if (!Array.isArray(rawSlots) || rawSlots.length === 0) {
    addIssue('no-slots', 'slots must be a non-empty array');
  } else if (rawSlots.length > ROUTE_SEARCH_MAX_SLOTS) {
    addIssue('too-many-slots', `at most ${ROUTE_SEARCH_MAX_SLOTS} slots are supported`);
  } else {
    const seenSlots = new Set<string>();
    let totalOptions = 0;
    rawSlots.forEach((rawSlot, slotIndex) => {
      if (!isRecord(rawSlot)) {
        addIssue('malformed-input', `slot #${slotIndex} is not an object`);
        return;
      }
      const slotId = rawSlot.slotId;
      if (typeof slotId !== 'string' || !slotId) {
        addIssue('empty-slot-id', `slot #${slotIndex} has no id`);
        return;
      }
      if (seenSlots.has(slotId)) {
        addIssue('duplicate-slot-id', `slot id "${slotId}" appears twice`, slotId);
        return;
      }
      seenSlots.add(slotId);
      const rawOptions = rawSlot.options;
      if (!Array.isArray(rawOptions)) {
        addIssue('malformed-input', `options of slot "${slotId}" must be an array`, slotId);
        return;
      }
      if (rawOptions.length > ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT) {
        addIssue('too-many-options', `slot "${slotId}" has ${rawOptions.length} options, at most ${ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT} are supported`, slotId);
      }
      totalOptions += rawOptions.length;
      if (totalOptions > ROUTE_SEARCH_MAX_OPTIONS_TOTAL) {
        addIssue('too-many-options', `more than ${ROUTE_SEARCH_MAX_OPTIONS_TOTAL} options in total`);
      }
      const seenRoutes = new Set<string>();
      const raw: RawOption[] = [];
      rawOptions.forEach((rawOption, index) => {
        if (!isRecord(rawOption)) {
          addIssue('malformed-input', `option #${index} of slot "${slotId}" is not an object`, slotId);
          return;
        }
        const routeId = rawOption.routeId;
        if (typeof routeId !== 'string' || !routeId) {
          addIssue('empty-route-id', `option #${index} of slot "${slotId}" has no route id`, slotId);
          return;
        }
        if (seenRoutes.has(routeId)) {
          addIssue('duplicate-route-id', `route id "${routeId}" appears twice in slot "${slotId}"`, slotId, routeId);
          return;
        }
        seenRoutes.add(routeId);
        raw.push({
          routeId,
          robot: rawOption.robot as SessionTrajectory,
          label: typeof rawOption.label === 'string' ? rawOption.label : undefined,
          index,
        });
      });
      slots.push({ slotId, raw, eligible: [] });
    });
  }

  /* ---- locks and exclusions ---- */
  const lockBySlot = new Map<string, string>();
  for (const ref of input.locked ?? []) {
    if (!isRecord(ref) || typeof ref.slotId !== 'string' || typeof ref.routeId !== 'string' || !ref.routeId) {
      addIssue('malformed-input', 'locked entries must be { slotId, routeId }');
      continue;
    }
    const slot = slots.find((candidate) => candidate.slotId === ref.slotId);
    if (!slot) {
      addIssue('invalid-lock', `locked slot "${ref.slotId}" is not part of the search`, ref.slotId, ref.routeId);
    } else if (!slot.raw.some((option) => option.routeId === ref.routeId)) {
      addIssue('invalid-lock', `locked route "${ref.routeId}" is not an option of slot "${ref.slotId}"`, ref.slotId, ref.routeId);
    } else if (lockBySlot.has(ref.slotId)) {
      addIssue('duplicate-lock', `slot "${ref.slotId}" is locked twice`, ref.slotId, ref.routeId);
    } else {
      lockBySlot.set(ref.slotId, ref.routeId);
    }
  }
  const excludedKeys = new Set<string>();
  for (const ref of input.excluded ?? []) {
    if (!isRecord(ref) || typeof ref.slotId !== 'string' || typeof ref.routeId !== 'string' || !ref.routeId) {
      addIssue('malformed-input', 'excluded entries must be { slotId, routeId }');
      continue;
    }
    const slot = slots.find((candidate) => candidate.slotId === ref.slotId);
    if (!slot) {
      addIssue('invalid-exclusion', `excluded slot "${ref.slotId}" is not part of the search`, ref.slotId, ref.routeId);
    } else if (!slot.raw.some((option) => option.routeId === ref.routeId)) {
      addIssue('invalid-exclusion', `excluded route "${ref.routeId}" is not an option of slot "${ref.slotId}"`, ref.slotId, ref.routeId);
    } else if (lockBySlot.get(ref.slotId) === ref.routeId) {
      addIssue('lock-excluded-conflict', `route "${ref.routeId}" of slot "${ref.slotId}" is both locked and excluded`, ref.slotId, ref.routeId);
    } else {
      excludedKeys.add(`${ref.slotId}\u0000${ref.routeId}`);
    }
  }

  /* ---- baseline (current selection) and expected slots ---- */
  const current: PickedRoute[] = [];
  const baselineSlots = new Set<string>();
  for (const pick of input.current ?? []) {
    if (!isRecord(pick) || typeof pick.slotId !== 'string' || !pick.slotId ||
      typeof pick.routeId !== 'string' || !pick.routeId || !isRecord(pick.robot)) {
      addIssue('malformed-input', 'current picks must be { slotId, routeId, robot }');
      continue;
    }
    if (baselineSlots.has(pick.slotId)) {
      addIssue('duplicate-baseline-slot', `the current selection names slot "${pick.slotId}" twice`, pick.slotId, pick.routeId);
      continue;
    }
    baselineSlots.add(pick.slotId);
    if (!slots.some((slot) => slot.slotId === pick.slotId)) {
      addIssue('missing-slot', `the current selection has slot "${pick.slotId}" but no candidates were given for it`, pick.slotId, pick.routeId);
    }
    current.push({ slotId: pick.slotId, routeId: pick.routeId, robot: pick.robot as SessionTrajectory });
  }
  for (const expected of input.expectedSlotIds ?? []) {
    if (typeof expected !== 'string' || !expected) {
      addIssue('malformed-input', 'expectedSlotIds must be non-empty strings');
    } else if (!slots.some((slot) => slot.slotId === expected)) {
      addIssue('missing-slot', `expected slot "${expected}" has no candidates`, expected);
    }
  }

  if (issues.length > 0) {
    return buildResult('invalid-input', 'invalid-input', {
      issues, optionIssues, blockedSlots, scale,
      limit: limit ?? ROUTE_SEARCH_DEFAULT_LIMIT, budget: typeof input.budget === 'number' ? input.budget : 0, used: 0,
      baseline: { picks: current, key: current.length ? routeCombinationKey(current) : null, details: [], assessment: null, notes: [], issues: [], mixedAlliance: false, match: 'none' },
      recommended: [], conflicts: newTally(), unknown: newTally(), invalid: newTally(), cancelReason: null,
    });
  }

  /* ---- per-option validity and eligibility ---- */
  for (const slot of slots) {
    for (const option of slot.raw) {
      const codes = routeOptionIssues(option.robot, eligibility);
      if (codes.length > 0) {
        for (const code of codes) {
          optionIssues.push({ slotId: slot.slotId, routeId: option.routeId, index: option.index, code, message: routeOptionIssueMessage(code) });
        }
        if (codes.some((code) => code !== 'hidden' && code !== 'logged-reference')) scale.invalidOptions++;
        else if (codes.includes('hidden')) scale.hiddenOptions++;
        else scale.loggedOptions++;
        continue;
      }
      if (excludedKeys.has(`${slot.slotId}\u0000${option.routeId}`)) {
        scale.excludedOptions++;
        continue;
      }
      slot.eligible.push({ ...option, alliance: routeAlliance(option.robot) });
    }
    if (lockBySlot.has(slot.slotId)) scale.lockedSlots++;
  }

  /* ---- alliance groups ---- */
  const allowMixed = eligibility.allowMixedAlliance;
  const groupAlliances: RouteCombinationAlliance[] = allowMixed
    ? ['mixed']
    : ALLIANCE_ORDER.filter((alliance) => slots.some((slot) => slot.eligible.some((option) => option.alliance === alliance)));
  const groups: GroupPlan[] = [];
  for (const alliance of groupAlliances) {
    const perSlot = slots.map((slot): readonly EligibleOption[] => {
      const lockRoute = lockBySlot.get(slot.slotId);
      if (lockRoute !== undefined) {
        const locked = slot.eligible.find((option) => option.routeId === lockRoute);
        if (!locked) {
          blockedSlots.push({ slotId: slot.slotId, alliance, reason: 'lock-unavailable', message: `locked route "${lockRoute}" is not usable: invalid, hidden, logged or excluded` });
          return [];
        }
        if (!allowMixed && locked.alliance !== alliance) {
          blockedSlots.push({ slotId: slot.slotId, alliance, reason: 'lock-unavailable', message: `locked route "${lockRoute}" plays for ${locked.alliance}, not ${alliance}` });
          return [];
        }
        return [locked];
      }
      const matching = allowMixed ? slot.eligible : slot.eligible.filter((option) => option.alliance === alliance);
      if (matching.length === 0) {
        blockedSlots.push({ slotId: slot.slotId, alliance, reason: 'no-eligible-option', message: allowMixed ? 'no eligible option left' : `no eligible ${alliance} option` });
      }
      return matching;
    });
    const space = safeProduct(perSlot.map((options) => options.length));
    if (space === null) {
      addIssue('search-space-too-large', `the ${alliance} search space exceeds the safe integer range`);
      continue;
    }
    groups.push({ alliance, perSlot, space });
  }

  scale.slots = slots.length;
  scale.rawOptions = slots.reduce((sum, slot) => sum + slot.raw.length, 0);
  scale.rawOptionsPerSlot = slots.map((slot) => slot.raw.length);
  scale.rawSpace = safeProduct(scale.rawOptionsPerSlot) ?? Number.POSITIVE_INFINITY;
  scale.effectiveOptions = groups.reduce((sum, group) => sum + group.perSlot.reduce((s, options) => s + options.length, 0), 0);
  scale.effectiveSpace = groups.reduce((sum, group) => sum + group.space, 0);
  const groupScale: RouteAllianceGroupScale[] = groups.map((group) => ({
    alliance: group.alliance,
    optionsPerSlot: group.perSlot.map((options) => options.length),
    space: group.space,
  }));
  scale.groups = groupScale;
  if (issues.length > 0 || !Number.isSafeInteger(scale.effectiveSpace)) {
    if (!Number.isSafeInteger(scale.effectiveSpace)) addIssue('search-space-too-large', 'the total search space exceeds the safe integer range');
    return buildResult('invalid-input', 'invalid-input', {
      issues, optionIssues, blockedSlots, scale, limit: limit ?? 1, budget: budget ?? 0, used: 0,
      baseline: emptyBaseline(), recommended: [], conflicts: newTally(), unknown: newTally(), invalid: newTally(), cancelReason: null,
    });
  }

  /* ---- baseline record ---- */
  const baselineIssues: RouteBaselineIssue[] = current.flatMap((pick) =>
    robotStateIssues(pick.robot).map<RouteBaselineIssue>((code) => ({
      slotId: pick.slotId, routeId: pick.routeId, code, message: routeOptionIssueMessage(code),
    })));
  const baselineValid = baselineIssues.length === 0;
  const baselineAlliances = new Set(current.map((pick) => routeAlliance(pick.robot)));
  const baselineRouteBySlot = new Map(current.map((pick) => [pick.slotId, pick.routeId]));
  let baselineMatch: RouteBaselineMatch = current.length === 0 ? 'none' : 'outside-space';
  if (current.length === slots.length) {
    for (const group of groups) {
      const found = slots.map((slot, s) => group.perSlot[s]?.find((option) => option.routeId === baselineRouteBySlot.get(slot.slotId)));
      if (found.every((option) => option !== undefined)) {
        const sameObjects = current.every((pick) => found[slots.findIndex((slot) => slot.slotId === pick.slotId)]?.robot === pick.robot);
        baselineMatch = sameObjects ? 'same-object' : 'same-ids';
        break;
      }
    }
  }
  const baseline: RouteBaselineRecord = {
    picks: current,
    key: current.length ? routeCombinationKey(current) : null,
    details: baselineValid ? current.map((pick) => describeRoutePick(pick.slotId, pick.routeId, pick.robot)) : [],
    assessment: null,
    notes: [],
    issues: baselineIssues,
    mixedAlliance: baselineAlliances.size > 1,
    match: baselineMatch,
  };

  /* ---- evaluation ---- */
  const slotIds = slots.map((slot) => slot.slotId);
  const limitValue = limit ?? ROUTE_SEARCH_DEFAULT_LIMIT;
  const budgetValue = budget ?? ROUTE_SEARCH_DEFAULT_BUDGET;
  const groupExamplesValue = groupExamples ?? ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES;
  let used = 0;
  let errors = 0;
  let baselineSanitized: Sanitized | null = null;
  const callEvaluate = (picks: readonly PickedRoute[]): Sanitized => {
    used++;
    let raw: unknown;
    try {
      raw = evaluate(picks);
    } catch (error) {
      errors++;
      const message = error instanceof Error ? error.message : String(error);
      return unreadableAssessment(`evaluator threw: ${message}`);
    }
    return sanitizeAssessment(raw);
  };

  const top: RouteCombinationRecord[] = [];
  const conflicts = newTally();
  const unknown = newTally();
  const invalid = newTally();
  const tally = (group: GroupTally, record: RouteCombinationRecord): void => {
    group.count++;
    for (const reason of record.assessment.reasons) group.reasonCounts.set(reason, (group.reasonCounts.get(reason) ?? 0) + 1);
    if (group.examples.length < groupExamplesValue) group.examples.push(record);
  };
  // One record, one group. A `clear` verdict arrives here as a conflict only
  // when its own counters contradict it, so it is counted once, with its
  // evidence, and never reaches the top buffer.
  const bucket = (record: RouteCombinationRecord, group: RecordGroup): void => {
    switch (group) {
      case 'recommended':
        top.push(record);
        if (top.length > limitValue + TOP_BUFFER_SLACK) {
          top.sort((a, b) => compareRouteCombinations(a, b, slotIds));
          top.length = limitValue;
        }
        break;
      case 'conflict':
        tally(conflicts, record);
        if (record.assessment.status === 'clear') scale.contradictoryAssessments++;
        break;
      case 'unknown': tally(unknown, record); break;
      case 'invalid': tally(invalid, record); break;
    }
  };

  let stopReason: RouteSearchStopReason = 'exhausted';
  // Read through a function: the signal may flip while `evaluate` runs, which
  // control-flow narrowing of a property read cannot see.
  const isAborted = (): boolean => input.signal?.aborted === true;
  if (isAborted()) {
    stopReason = 'cancelled';
  } else {
    if (current.length > 0 && baselineValid && used < budgetValue) {
      baselineSanitized = callEvaluate(current);
      baseline.assessment = baselineSanitized.assessment;
      baseline.notes = baselineSanitized.notes;
      scale.baselineEvaluations = 1;
    }
    if (isAborted()) {
      stopReason = 'cancelled';
    } else {
      outer: for (const group of groups) {
        if (group.space === 0) continue;
        const counts = group.perSlot.map((options) => options.length);
        const index: number[] = new Array(slots.length).fill(0);
        for (let k = 0; k < group.space; k++) {
          if (isAborted()) {
            stopReason = 'cancelled';
            break outer;
          }
          if (errors >= EVALUATOR_ERROR_STREAK && errors === used) {
            stopReason = 'evaluator-error';
            addIssue('evaluator-error', `evaluate threw on every one of the first ${used} calls; search stopped`);
            break outer;
          }
          const chosen = group.perSlot.map((options, s) => options[index[s] ?? 0]);
          if (chosen.some((option) => option === undefined)) break outer;
          const picks: PickedRoute[] = chosen.map((option, s) => ({ slotId: slotIds[s] as string, routeId: (option as EligibleOption).routeId, robot: (option as EligibleOption).robot }));
          const isBaseline = baselineMatch === 'same-object' || baselineMatch === 'same-ids'
            ? sameRouteCombination(picks, current)
            : false;
          let sanitized: Sanitized;
          if (isBaseline && baselineMatch === 'same-object' && baselineSanitized !== null) {
            sanitized = baselineSanitized;
            scale.reusedBaseline++;
          } else {
            if (used >= budgetValue) {
              stopReason = 'budget';
              break outer;
            }
            sanitized = callEvaluate(picks);
            scale.evaluated++;
          }
          scale.enumerated++;
          bucket(makeRecord(slotIds, picks, chosen.map((option) => (option as EligibleOption).label), scale.enumerated - 1, group.alliance, sanitized, isBaseline), sanitized.group);
          for (let s = slots.length - 1; s >= 0; s--) {
            index[s] = (index[s] ?? 0) + 1;
            if (index[s]! < (counts[s] ?? 0)) break;
            index[s] = 0;
          }
        }
      }
    }
  }

  top.sort((a, b) => compareRouteCombinations(a, b, slotIds));
  const recommended: RouteRecommendation[] = top.slice(0, limitValue).map((record, i) => ({ ...record, rank: i + 1 }));
  scale.evaluationsTotal = used;
  scale.evaluatorErrors = errors;
  scale.unvisited = scale.effectiveSpace - scale.enumerated;

  let status: RouteSearchStatus;
  if (stopReason === 'cancelled') status = 'cancelled';
  else if (stopReason === 'exhausted') status = recommended.length > 0 ? 'completed' : 'no-solution';
  else status = 'truncated';
  return buildResult(status, stopReason, {
    issues, optionIssues, blockedSlots, scale, limit: limitValue, budget: budgetValue, used,
    baseline, recommended, conflicts, unknown, invalid,
    cancelReason: stopReason === 'cancelled' ? describeCancelReason(input.signal?.reason) : null,
  });
}

function emptyBaseline(): RouteBaselineRecord {
  return { picks: [], key: null, details: [], assessment: null, notes: [], issues: [], mixedAlliance: false, match: 'none' };
}

function buildResult(
  status: RouteSearchStatus,
  stopReason: RouteSearchStopReason,
  parts: {
    issues: RouteSearchIssue[];
    optionIssues: RouteOptionIssue[];
    blockedSlots: RouteBlockedSlot[];
    scale: RouteSearchScale;
    limit: number;
    budget: number;
    used: number;
    baseline: RouteBaselineRecord;
    recommended: readonly RouteRecommendation[];
    conflicts: GroupTally;
    unknown: GroupTally;
    invalid: GroupTally;
    cancelReason: string | null;
  },
): RouteSearchResult {
  return {
    status,
    stopReason,
    exhaustive: stopReason === 'exhausted',
    optimalGuaranteed: stopReason === 'exhausted' && status === 'completed',
    issues: parts.issues,
    optionIssues: parts.optionIssues,
    blockedSlots: parts.blockedSlots,
    baseline: parts.baseline,
    recommended: parts.recommended,
    conflicts: summarize(parts.conflicts),
    unknown: summarize(parts.unknown),
    invalid: summarize(parts.invalid),
    scale: parts.scale,
    budget: { limit: parts.budget, used: parts.used, baselineIncluded: true },
    cancelReason: parts.cancelReason,
  };
}
