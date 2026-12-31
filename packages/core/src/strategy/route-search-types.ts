/**
 * Multi-route combination search (Phase 2 · batch 1 · task 13): shared
 * contract types.
 *
 * `PickedRoute` / `Assessment` / `Evaluate` are the structure-compatible
 * contract the search (13) and the candidate evaluator (12) both implement
 * on their own branches. The search takes `evaluate` as an explicit
 * parameter and never re-implements risk judgement: every status, counter
 * and metric on a combination comes from that callback, and this module
 * only enumerates, filters, ranks, groups and accounts.
 *
 * Identity: a slot id stands for one robot of the alliance and never
 * changes with the file name, the team number or the route it plays; a
 * route id is unique inside its slot and may repeat across slots. Every
 * candidate is a complete `SessionTrajectory` the caller already prepared
 * (profile applied, mirror and coordinate transforms done) — the search
 * re-does no import or alignment.
 */

import type { Alliance, RobotGeometry, TimingSource, TrajectorySource } from '../types';
import type { SessionTrajectory } from '../session';

/* ------------------------------------------------------------------ */
/* 12/13 contract                                                      */
/* ------------------------------------------------------------------ */

/** One robot slot playing one prepared route state. */
export interface PickedRoute {
  slotId: string;
  routeId: string;
  robot: SessionTrajectory;
}

export type RouteAssessmentStatus = 'clear' | 'conflict' | 'unknown' | 'invalid';

/**
 * The evaluator's verdict on one combination. `clear` only means no
 * conflict was detected under the given inputs and detection conditions —
 * never a promise that the real robots are safe. Unknown values are null,
 * never a made-up 0.
 *
 * The search holds a verdict to its own evidence (#465): a `clear` that
 * still counts planned pairs, bounds hits or obstacle hits is filed as a
 * conflict and never recommended, and a `clear` with a count that is not a
 * non-negative integer is not trusted as feasible. Tolerance-only pairs
 * have no nominal overlap, so they contradict nothing.
 */
export interface Assessment {
  status: RouteAssessmentStatus;
  /** Unordered slot pairs with a nominal (planned-timeline) overlap. */
  plannedPairs: number;
  /** Unordered slot pairs that overlap only inside the start tolerance and have no nominal overlap. */
  tolerancePairs: number;
  /** Field-boundary exit intervals reported by the bounds detector. */
  boundsHits: number;
  /** Field-obstacle collision intervals reported by the obstacle detector. */
  obstacleHits: number;
  /** When the last robot of the combination finishes, seconds on the auto clock; null when unknown. */
  finishS: number | null;
  /** Minimum robot-center distance on the nominal timeline, meters (not bumper clearance); null when unknown. */
  minCenterDistanceM: number | null;
  /** Machine- or human-readable judgement basis, kept verbatim. */
  reasons: readonly string[];
}

export type Evaluate = (picks: readonly PickedRoute[]) => Assessment;

/* ------------------------------------------------------------------ */
/* Search input                                                        */
/* ------------------------------------------------------------------ */

/** One prepared choice of a slot. `label` is display-only and never part of identity. */
export interface RouteCandidateOption {
  /** Unique inside its slot (non-empty string). */
  routeId: string;
  /** Complete robot state: config, mirror and transforms already applied. */
  robot: SessionTrajectory;
  /** Optional display text (file name or relative path). */
  label?: string;
}

/** All choices of one robot slot. */
export interface RouteSlotCandidates {
  slotId: string;
  options: readonly RouteCandidateOption[];
}

/** A slot/route reference used by locks and exclusions. */
export interface RouteRef {
  slotId: string;
  routeId: string;
}

/** Structural subset of `AbortSignal`, so the core types stay free of DOM/Node globals. An `AbortSignal` satisfies it. */
export interface RouteSearchCancelSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

/** Default-recommendation filters; every default keeps mixed/hidden/logged choices out of the recommendations and reports them instead. */
export interface RouteSearchEligibility {
  /** Also enumerate hidden robots (`visible === false`). Default false. */
  allowHidden?: boolean;
  /** Also enumerate logged runs (`source === 'wpilog'` / `timingSource === 'logged'`). Default false. */
  allowLogged?: boolean;
  /** Enumerate alliances together instead of one alliance per search group. Default false. */
  allowMixedAlliance?: boolean;
}

export interface RouteSearchInput {
  /** One group per robot slot; a combination takes exactly one option from each. */
  slots: readonly RouteSlotCandidates[];
  /** The current selection — the baseline the recommendations are compared against. */
  current?: readonly PickedRoute[];
  /** Slots fixed to one route; their other options are not enumerated. */
  locked?: readonly RouteRef[];
  /** Slot/route choices left out of the search. */
  excluded?: readonly RouteRef[];
  /** How many recommended combinations to keep (top K). Default 10. */
  limit?: number;
  /** Maximum `evaluate` calls, baseline included. Default 2000. */
  budget?: number;
  /** Cooperative cancellation; checked before every evaluation. */
  signal?: RouteSearchCancelSignal;
  /** Slot ids that must have candidates; default = the slot ids of `current`. */
  expectedSlotIds?: readonly string[];
  eligibility?: RouteSearchEligibility;
  /** Example records kept per non-recommended group. Default 20. */
  groupExamples?: number;
}

/* ------------------------------------------------------------------ */
/* Reasons, caveats and notes                                          */
/* ------------------------------------------------------------------ */

/** Structural problems: nothing is enumerated. */
export type RouteSearchIssueCode =
  | 'malformed-input'
  | 'no-slots'
  | 'too-many-slots'
  | 'duplicate-slot-id'
  | 'empty-slot-id'
  | 'duplicate-route-id'
  | 'empty-route-id'
  | 'too-many-options'
  | 'invalid-lock'
  | 'duplicate-lock'
  | 'lock-excluded-conflict'
  | 'invalid-exclusion'
  | 'missing-slot'
  | 'duplicate-baseline-slot'
  | 'invalid-limit'
  | 'invalid-budget'
  | 'invalid-group-examples'
  | 'search-space-too-large'
  | 'evaluator-error';

/** Why a single option (or a baseline robot) is not a usable plan. */
export type RouteOptionIssueCode =
  | 'malformed-robot'
  | 'empty-trajectory'
  | 'invalid-sample'
  | 'invalid-duration'
  | 'invalid-delay'
  | 'invalid-geometry'
  | 'invalid-gap'
  | 'malformed-sequence'
  | 'empty-arrangement'
  | 'invalid-segment-wait'
  | 'invalid-segment-play'
  | 'dangling-segment-route'
  | 'invalid-segment-route'
  | 'sequence-route-mismatch'
  | 'hidden'
  | 'logged-reference';

/** Known limitations carried along with a usable pick; they never change the evaluator's status. */
export type RouteCaveatCode =
  | 'timing-estimated'
  | 'timing-source-unknown'
  | 'default-geometry'
  | 'has-gaps'
  | 'has-warnings'
  | 'partial-playback'
  | 'hidden'
  | 'logged-reference';

/**
 * Why a record needs a second look. `tolerance-pairs` and `unknown-metrics`
 * are known limits on a recommended item. `hits-with-clear-status` marks a
 * verdict that contradicts its own counters: that record is filed under
 * `conflicts` with everything it said and is never recommended.
 * `malformed-assessment` marks a field the search could not read.
 */
export type RouteCombinationNoteCode =
  | 'tolerance-pairs'
  | 'hits-with-clear-status'
  | 'unknown-metrics'
  | 'malformed-assessment';

export interface RouteSearchIssue {
  code: RouteSearchIssueCode;
  message: string;
  slotId?: string;
  routeId?: string;
}

export interface RouteOptionIssue {
  slotId: string;
  /** The option's route id; null when the option itself has no usable id. */
  routeId: string | null;
  /** Position in the slot's option list. */
  index: number;
  code: RouteOptionIssueCode;
  message: string;
}

/* ------------------------------------------------------------------ */
/* Search output                                                       */
/* ------------------------------------------------------------------ */

export type RouteSearchStatus = 'completed' | 'no-solution' | 'truncated' | 'cancelled' | 'invalid-input';

export type RouteSearchStopReason = 'exhausted' | 'budget' | 'cancelled' | 'evaluator-error' | 'invalid-input';

/** The alliance every pick of a combination shares; 'mixed' only with `allowMixedAlliance`. */
export type RouteCombinationAlliance = Alliance | 'mixed';

export interface RouteSegmentPlayback {
  routeId: string;
  startS: number;
  endS: number;
}

/** Everything needed to review one choice by hand: ids, original delay and config identity. */
export interface RoutePickProvenance {
  trajectoryId: string;
  name: string;
  source: TrajectorySource;
  teamNumber: string;
  teamName: string;
  alliance: Alliance;
  mirrored: boolean;
  profileId: string | null;
  profileName: string | null;
  geometrySource: 'file' | 'default';
  geometry: RobotGeometry;
  timingSource: TimingSource | null;
  durationS: number;
  /** The robot's own delay field, as given. */
  startDelayS: number;
  label: string | null;
  warningCount: number;
}

export interface RoutePickRecord {
  slotId: string;
  routeId: string;
  /** Absolute start on the auto clock (sequence-aware). */
  startS: number;
  /** Absolute end of the robot's plan. */
  endS: number;
  /** What the robot actually plays. */
  playback: { kind: 'route' } | { kind: 'sequence'; segments: readonly RouteSegmentPlayback[] };
  provenance: RoutePickProvenance;
  caveats: readonly RouteCaveatCode[];
}

export interface RouteCombinationRecord {
  /** Stable identity: `slot=route` per slot in search order, joined with `|`. */
  key: string;
  /** Position in the deterministic enumeration; null for a baseline outside the space. */
  ordinal: number | null;
  alliance: RouteCombinationAlliance;
  /** The exact objects handed to `evaluate` — replay them directly. */
  picks: readonly PickedRoute[];
  details: readonly RoutePickRecord[];
  assessment: Assessment;
  /** Sanitized `assessment.finishS` used for ranking. */
  finishS: number | null;
  /** Sanitized `assessment.minCenterDistanceM` used for ranking. */
  minCenterDistanceM: number | null;
  isBaseline: boolean;
  notes: readonly RouteCombinationNoteCode[];
}

export interface RouteRecommendation extends RouteCombinationRecord {
  /** 1-based rank inside the returned list. */
  rank: number;
}

export interface RouteGroupSummary {
  /** Evaluated combinations in this group. */
  count: number;
  /** How many combinations carried each assessment reason, sorted by reason text. */
  reasonCounts: readonly { reason: string; count: number }[];
  /** First records in enumeration order, at most `groupExamples`. */
  examples: readonly RouteCombinationRecord[];
}

export type RouteBaselineMatch = 'none' | 'outside-space' | 'same-object' | 'same-ids';

export interface RouteBaselineRecord {
  /** The current selection exactly as given. */
  picks: readonly PickedRoute[];
  key: string | null;
  details: readonly RoutePickRecord[];
  /** Null when not evaluated: invalid state, no budget, or cancelled first. */
  assessment: Assessment | null;
  /** Notes on `assessment`, as a combination record would carry them; empty when it was not evaluated. */
  notes: readonly RouteCombinationNoteCode[];
  /** Why a baseline robot is not a usable state. */
  issues: readonly RouteBaselineIssue[];
  mixedAlliance: boolean;
  /** How the baseline relates to the enumerated space. */
  match: RouteBaselineMatch;
}

export interface RouteBaselineIssue {
  slotId: string;
  routeId: string;
  code: RouteOptionIssueCode;
  message: string;
}

export interface RouteBlockedSlot {
  slotId: string;
  alliance: RouteCombinationAlliance;
  reason: 'no-eligible-option' | 'lock-unavailable';
  message: string;
}

export interface RouteAllianceGroupScale {
  alliance: RouteCombinationAlliance;
  /** Eligible option count per slot, in search order. */
  optionsPerSlot: readonly number[];
  space: number;
}

export interface RouteSearchScale {
  slots: number;
  rawOptions: number;
  rawOptionsPerSlot: readonly number[];
  /** Product of the raw option counts; `Infinity` when that exceeds the safe integer range. */
  rawSpace: number;
  invalidOptions: number;
  hiddenOptions: number;
  loggedOptions: number;
  excludedOptions: number;
  lockedSlots: number;
  /** Options that entered the enumeration, summed over slots and groups. */
  effectiveOptions: number;
  /** Combinations that exist after every filter. */
  effectiveSpace: number;
  groups: readonly RouteAllianceGroupScale[];
  /** Combinations the enumerator visited. */
  enumerated: number;
  /** `evaluate` calls for enumerated combinations. */
  evaluated: number;
  /** `evaluate` calls spent on the baseline (0 or 1). */
  baselineEvaluations: number;
  /** Every `evaluate` call, baseline included — the budget used. */
  evaluationsTotal: number;
  /** Enumerated combinations that were the baseline with identical robot objects and reused its assessment. */
  reusedBaseline: number;
  /** Combinations never visited after an early stop. */
  unvisited: number;
  /** `evaluate` calls that threw; each became an `unknown` assessment. */
  evaluatorErrors: number;
  /**
   * Records whose verdict said `clear` while counting a planned pair, a
   * bounds hit or an obstacle hit. Each is filed under `conflicts` with
   * `hits-with-clear-status` and never recommended; the count tells a
   * caller at a glance that the evaluator contradicts itself.
   */
  contradictoryAssessments: number;
}

export interface RouteSearchResult {
  status: RouteSearchStatus;
  stopReason: RouteSearchStopReason;
  /** True only when every eligible combination was visited. */
  exhaustive: boolean;
  /** True only when the whole space was visited, i.e. the list is the global top K. Never true after truncation or cancellation. */
  optimalGuaranteed: boolean;
  /** Structural problems (status `invalid-input`). */
  issues: readonly RouteSearchIssue[];
  /** Every option left out, with the reason. */
  optionIssues: readonly RouteOptionIssue[];
  blockedSlots: readonly RouteBlockedSlot[];
  baseline: RouteBaselineRecord;
  /** Feasible combinations — a `clear` verdict that its own counters do not contradict — best first. */
  recommended: readonly RouteRecommendation[];
  /** `conflict` verdicts, plus `clear` verdicts contradicted by confirmed hits (their status stays verbatim; see `notes`). */
  conflicts: RouteGroupSummary;
  /** `unknown` verdicts, plus `clear` verdicts whose counts could not be read. */
  unknown: RouteGroupSummary;
  invalid: RouteGroupSummary;
  scale: RouteSearchScale;
  budget: { limit: number; used: number; baselineIncluded: true };
  /** Cancellation reason when `signal.reason` was present. */
  cancelReason: string | null;
}

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

export const ROUTE_SEARCH_DEFAULT_LIMIT = 10;
export const ROUTE_SEARCH_DEFAULT_BUDGET = 2000;
export const ROUTE_SEARCH_DEFAULT_GROUP_EXAMPLES = 20;
export const ROUTE_SEARCH_MAX_LIMIT = 1000;
/** Hard ceiling on `evaluate` calls per search — a runaway space cannot loop without bound. */
export const ROUTE_SEARCH_MAX_BUDGET = 1_000_000;
export const ROUTE_SEARCH_MAX_GROUP_EXAMPLES = 200;
export const ROUTE_SEARCH_MAX_SLOTS = 64;
export const ROUTE_SEARCH_MAX_OPTIONS_PER_SLOT = 5000;
export const ROUTE_SEARCH_MAX_OPTIONS_TOTAL = 50_000;
