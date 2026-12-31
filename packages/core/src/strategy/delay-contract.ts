/**
 * Start-delay contract shared by the delay optimiser (this module) and the
 * route enumerator (phase-2 task 13, its own branch).
 *
 * The three shapes below are structural on purpose. Each side compiles on
 * its own branch and neither imports the other: a candidate is a stable
 * slot plus a fully normalised SessionTrajectory — configuration,
 * mirroring and coordinate transforms are already applied by the caller —
 * and an evaluation is a pure function of the candidate set. Importing and
 * aligning never happen inside a search.
 *
 * Slot identity is the slot id (a car of the alliance); a route id is unique
 * inside its slot. Same file name, same team number or a swapped route never
 * change which slot a pick belongs to.
 */

import type { AutoSequence } from '../auto-sequence';
import type { SessionTrajectory } from '../session';

/** One candidate: slot, chosen route and the already-normalised trajectory. */
export interface DelayPickedRoute {
  /** Stable slot identity — the car in the alliance, never its file name or team number. */
  slotId: string;
  /** Route id, unique inside the slot. */
  routeId: string;
  /**
   * Normalised trajectory on the session clock, with its CURRENT start
   * delay applied (startDelayS, or the first segment's waitBeforeS for a
   * composition). An evaluation never mutates it.
   */
  robot: SessionTrajectory;
}

/**
 * - 'clear'    — no conflict detected for the given inputs and detectors. It
 *                is NOT a promise of on-field safety.
 * - 'conflict' — at least one known violation: a planned or tolerance-only
 *                collision pair, an out-of-bounds or obstacle interval, or a
 *                nominal finish past the deadline.
 * - 'unknown'  — the set cannot be decided: an expected slot is missing, a
 *                slot is hidden, has an empty arrangement, an unresolvable
 *                segment, a logged reference, or (by policy) an uncertain
 *                timing basis.
 * - 'invalid'  — the input cannot be evaluated (malformed pick, non-finite
 *                sample, bad duration or geometry, an illegal start delay,
 *                a composition segment whose wait or play time is not a
 *                legal value — see rawSegmentIssues — or a `sequence` that
 *                is not an object of segments at all — see
 *                sequenceStructureIssue).
 *
 * Precedence: a known conflict outranks unknown or invalid input, so a
 * detected collision is never swallowed by an unrelated data problem; the
 * reasons still list every problem found.
 */
export type DelayAssessmentStatus = 'clear' | 'conflict' | 'unknown' | 'invalid';

export interface DelayAssessment {
  status: DelayAssessmentStatus;
  /** Distinct unordered slot pairs with at least one planned (paper-timeline) overlap. */
  plannedPairs: number;
  /** Distinct unordered slot pairs that overlap ONLY when a start slips within the tolerance window. A pair is never counted here when it is already planned. */
  tolerancePairs: number;
  /** Out-of-bounds intervals, as reported by detectFieldBounds. */
  boundsHits: number;
  /** Robot-vs-obstacle intervals, as reported by detectObstacleCollisions. */
  obstacleHits: number;
  /** Latest nominal finish (activeEndT) over the evaluated slots, seconds; null when unknown. */
  finishS: number | null;
  /** Minimum centre-to-centre distance on the NOMINAL timeline, metres — not a bumper gap, and never a collision criterion. null with fewer than two evaluated slots. */
  minCenterDistanceM: number | null;
  /** Stable reason codes (see DELAY_REASON), deduplicated, deterministic order. Empty for an unqualified clear. */
  reasons: readonly string[];
}

/** Evaluates one candidate set. Pure: same picks in, same assessment out. */
export type DelayEvaluate = (picks: readonly DelayPickedRoute[]) => DelayAssessment;

/**
 * Reason codes. A slot-specific reason is written `code:<slotId>` — the code
 * never contains ':', so `parseDelayReason` splits on the FIRST colon and
 * the rest is the slot id verbatim. A reason about ONE segment of a
 * composition (DELAY_SEGMENT_REASON_CODES) appends the 0-based segment
 * index to the slot id: `code:<slotId>#<index>`. A UI maps codes to its own
 * strings.
 */
export const DELAY_REASON = {
  // conflict drivers
  /** At least one planned collision pair. */
  plannedCollision: 'planned-collision',
  /** At least one tolerance-only collision pair. */
  toleranceCollision: 'tolerance-collision',
  /** At least one out-of-bounds interval. */
  outOfBounds: 'out-of-bounds',
  /** At least one robot-vs-obstacle interval. */
  obstacleCollision: 'obstacle-collision',
  /** The slot's nominal finish is past the deadline. */
  finishOverDeadline: 'finish-over-deadline',
  // invalid input
  /**
   * Empty pick list, malformed pick or duplicate slot id — also a
   * composition that is not an object of segments (sequenceStructureIssue):
   * damage to the object itself, which no value or reference could mend.
   */
  invalidPicks: 'invalid-picks',
  /** The played trajectory has no samples. */
  noSamples: 'no-samples',
  /** A sample carries a non-finite number. */
  nonFiniteSample: 'non-finite-sample',
  /** Sample times run backwards. */
  nonMonotonicTime: 'non-monotonic-time',
  /** durationS is non-finite, negative or disagrees with the last sample. */
  badDuration: 'bad-duration',
  /** Bumper geometry is non-finite or non-positive. */
  badGeometry: 'bad-geometry',
  /** Start delay or first wait is non-finite or negative. */
  badDelay: 'bad-delay',
  /** A later composition segment's waitBeforeS is not a finite number ≥ 0 (`#<index>` names the segment). */
  badSegmentWait: 'bad-segment-wait',
  /** A composition segment's playS is present but not a finite number > 0 — an illegal cut (`#<index>` names the segment). */
  badSegmentPlay: 'bad-segment-play',
  // unknown
  /** An expected slot is absent from the pick list. */
  missingSlot: 'missing-slot',
  /** The slot is hidden (visible === false) and therefore absent from the checks. */
  invisibleSlot: 'invisible-slot',
  /** The slot's arrangement has no segments — it is not running an auto. */
  emptyArrangement: 'empty-arrangement',
  /**
   * A composition segment's routeId does not resolve to a usable library
   * entry (unresolvedSegments). Unlike structural damage this does come out
   * of a session file — a library edited or deleted since — so it is
   * "cannot decide", not "illegal".
   */
  unresolvedSegment: 'unresolved-segment',
  /** Logged run (WPILOG source or timingSource 'logged') — a reference of one real run, not a plan. */
  loggedReference: 'logged-reference',
  /** Timing basis is not a full imported config (unknown, default or partial). */
  timingUncertain: 'timing-uncertain',
  // caveats (never change the status by themselves)
  /** finishS lands inside the configured deadline margin. */
  withinDeadlineMargin: 'within-deadline-margin',
  /** The evaluated slots do not all belong to one alliance. */
  mixedAlliance: 'mixed-alliance',
  /** A composition's startDelayS disagrees with its first segment's waitBeforeS; the wait is what plays. */
  delayFieldsOutOfSync: 'delay-fields-out-of-sync',
} as const;

export type DelayReasonCode = (typeof DELAY_REASON)[keyof typeof DELAY_REASON];

/**
 * Reason codes that make a set unevaluable for EVERY start delay: they
 * describe a slot's data, visibility or presence, never its timing. A
 * search that sees one of these in its baseline knows no delay can turn
 * the set clear and reports instead of searching.
 */
export const DELAY_DELAY_INDEPENDENT_UNKNOWN: readonly DelayReasonCode[] = [
  DELAY_REASON.missingSlot,
  DELAY_REASON.invisibleSlot,
  DELAY_REASON.emptyArrangement,
  DELAY_REASON.unresolvedSegment,
  DELAY_REASON.loggedReference,
] as const;

/** True when any reason is a delay-independent "cannot evaluate" code. */
export function hasDelayIndependentUnknown(reasons: readonly string[]): boolean {
  return reasons.some((reason) => (DELAY_DELAY_INDEPENDENT_UNKNOWN as readonly string[]).includes(parseDelayReason(reason).code));
}

/**
 * The 'invalid' family: the data cannot be evaluated, and no start delay
 * changes that — these codes describe the input, never its timing. A
 * baseline carrying one of them is refused outright, whatever its status
 * (a known collision elsewhere makes the status 'conflict', not the data
 * usable).
 */
export const DELAY_INVALID_INPUT: readonly DelayReasonCode[] = [
  DELAY_REASON.invalidPicks,
  DELAY_REASON.noSamples,
  DELAY_REASON.nonFiniteSample,
  DELAY_REASON.nonMonotonicTime,
  DELAY_REASON.badDuration,
  DELAY_REASON.badGeometry,
  DELAY_REASON.badDelay,
  DELAY_REASON.badSegmentWait,
  DELAY_REASON.badSegmentPlay,
] as const;

/** True when the code belongs to the 'invalid' family. */
function isInvalidDelayCode(code: string): boolean {
  return (DELAY_INVALID_INPUT as readonly string[]).includes(code);
}

/** True when any reason is an 'invalid'-family code. */
export function hasInvalidInput(reasons: readonly string[]): boolean {
  return reasons.some((reason) => isInvalidDelayCode(parseDelayReason(reason).code));
}

/** The codes that name one segment of a composition; written `code:<slotId>#<index>` with the 0-based index. */
export const DELAY_SEGMENT_REASON_CODES: readonly DelayReasonCode[] = [
  DELAY_REASON.badSegmentWait,
  DELAY_REASON.badSegmentPlay,
] as const;

/** One raw composition segment that cannot be played as written. */
export interface DelaySegmentIssue {
  /** 0-based position of the segment in the composition. */
  index: number;
  /** The segment's own id; '' when it is not a string. */
  segmentId: string;
  code: DelayReasonCode;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** A segment as an object: a record that is not an array. Anything else in `segments` is structural damage. */
const isSegmentObject = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && !Array.isArray(value);

/**
 * Illegal wait and play values on EVERY raw segment of a composition, read
 * before any normalisation.
 *
 * Core's replay layer repairs a damaged composition on purpose
 * (`resolveSequence` turns a non-finite or negative wait into 0 and plays
 * the whole route unless `playS` is a finite positive number), and every
 * writer in the product already keeps to that domain (session.ts
 * `readSequence`, the web composer): a wait is a finite number ≥ 0 on every
 * segment; `playS` is omitted, or a finite number > 0 — at or above the
 * route duration the whole route plays, as before. A value outside the
 * domain is damage, and a search that scored the repaired arrangement would
 * report on a plan the caller never made.
 *
 * The first segment's wait is the start delay and keeps the slot-level code
 * `bad-delay`; every other problem is a segment-level code. A `sequence` that
 * is not an object of segments, or a segment that is not an object, carries
 * no values to judge: that is damage to the object, which
 * `sequenceStructureIssue` reports and this function passes over.
 *
 * @returns the issues in segment order (a segment's wait before its play); empty for a legacy robot, an empty arrangement, a structurally damaged object or a composition without damage.
 */
export function rawSegmentIssues(sequence: AutoSequence | undefined): DelaySegmentIssue[] {
  if (!sequence || !Array.isArray(sequence.segments)) return [];
  const segments = sequence.segments as readonly unknown[];
  const issues: DelaySegmentIssue[] = [];
  for (let index = 0; index < segments.length; index++) {
    const segment: unknown = segments[index];
    if (!isSegmentObject(segment)) continue;
    const described = { index, segmentId: typeof segment.id === 'string' ? segment.id : '' };
    const wait = segment.waitBeforeS as number;
    if (!Number.isFinite(wait) || wait < 0) {
      issues.push({ ...described, code: index === 0 ? DELAY_REASON.badDelay : DELAY_REASON.badSegmentWait });
    }
    const play = segment.playS as number | undefined;
    if (play !== undefined && !(Number.isFinite(play) && play > 0)) {
      issues.push({ ...described, code: DELAY_REASON.badSegmentPlay });
    }
  }
  return issues;
}

/** How a composition fails to be an object of the declared shape (`AutoSequence | undefined`). */
export type DelaySequenceDamage = 'sequence-not-an-object' | 'segments-not-an-array' | 'segment-not-an-object';

export interface DelaySequenceStructureIssue {
  damage: DelaySequenceDamage;
  /**
   * 0-based index of every element of `segments` that is not an object (a
   * hole of a sparse array included); empty for the other two kinds.
   */
  segmentIndexes: readonly number[];
}

/**
 * Structural read of a robot's `sequence` as an object — before any value or
 * reference is judged, and before anything of core's replay layer touches it.
 *
 * The declared type is an object whose `segments` is an array of segment
 * objects, or no composition at all. Anything else is damage to the object
 * itself. A session file cannot carry such a shape into memory:
 * `deserializeSession` drops a `sequence` that is not an object of segments
 * (the robot loads as a legacy car) and rejects a file whose segment is not
 * an object with a string id and route id. So in memory it is a mutated or
 * hand-built object — and core does not survive it: `resolveSequence` throws
 * on a non-array `segments` or a hole, `hasEmptyArrangement` throws on a null
 * `sequence`, and a non-object segment is silently read as "no wait, the
 * slot's current route". Every entry of this module reads the structure
 * through this function first.
 *
 * An empty `segments` is sound: an explicitly empty arrangement is a state
 * the product writes on purpose (`empty-arrangement`), not damage.
 *
 * @returns undefined when there is nothing to object to; otherwise the damage and, for a damaged segment, where it is.
 */
export function sequenceStructureIssue(sequence: unknown): DelaySequenceStructureIssue | undefined {
  if (sequence === undefined) return undefined;
  if (!isRecord(sequence) || Array.isArray(sequence)) return { damage: 'sequence-not-an-object', segmentIndexes: [] };
  const segments: unknown = sequence.segments;
  if (!Array.isArray(segments)) return { damage: 'segments-not-an-array', segmentIndexes: [] };
  const segmentIndexes: number[] = [];
  for (let index = 0; index < segments.length; index++) {
    // A hole of a sparse array reads as undefined — not an object either.
    if (!isSegmentObject(segments[index])) segmentIndexes.push(index);
  }
  return segmentIndexes.length === 0 ? undefined : { damage: 'segment-not-an-object', segmentIndexes };
}

/** The damage in words, for an error message or a report. */
export function describeSequenceDamage(issue: DelaySequenceStructureIssue): string {
  switch (issue.damage) {
    case 'sequence-not-an-object':
      return 'sequence is not an object';
    case 'segments-not-an-array':
      return 'sequence.segments is not an array';
    case 'segment-not-an-object':
      return issue.segmentIndexes.length === 1
        ? `segment ${issue.segmentIndexes[0]} is not an object`
        : `segments ${issue.segmentIndexes.join(', ')} are not objects`;
  }
}

/**
 * The segments of a structurally sound composition whose route reference does
 * not resolve to the entry core's replay layer would play. Call
 * `sequenceStructureIssue` first: a segment that is not an object is damage,
 * not a reference, and is not listed here.
 *
 * `resolveSequence` takes the FIRST library entry whose id matches and, when
 * that entry carries no trajectory, falls back to the slot's current
 * trajectory — right for playback, wrong for an assessment, which would then
 * score a route the caller never chose. So a reference resolves only when its
 * `routeId` is a string AND the first library entry with that id carries a
 * trajectory object; a library that is not a clean array of objects resolves
 * nothing at all (the replay layer cannot read it either).
 *
 * Unlike structural damage this DOES come out of a session file: a library
 * edited or deleted after the composition was written leaves dangling ids.
 * It is therefore reported as `unresolved-segment` (unknown) rather than
 * `invalid-picks`, and nothing may substitute the slot's current trajectory
 * for the missing route.
 *
 * @returns one `unresolved-segment` issue per segment that does not resolve, in segment order; empty for a legacy robot and for a composition that resolves throughout.
 */
export function unresolvedSegments(robot: SessionTrajectory): DelaySegmentIssue[] {
  const sequence: unknown = robot.sequence;
  if (sequenceStructureIssue(sequence) !== undefined) return [];
  const segments = (sequence as AutoSequence | undefined)?.segments;
  if (!segments) return [];
  // resolveSequence plays the FIRST library entry whose id matches. That
  // very entry must really carry its trajectory.
  const rawOptions: unknown = robot.routeOptions;
  const library: unknown[] = Array.isArray(rawOptions) ? rawOptions : [];
  // A library that is there but is not a clean array of objects cannot be
  // read the way the replay layer reads it.
  const libraryBroken = (rawOptions !== undefined && !Array.isArray(rawOptions)) || library.some((option) => !isRecord(option));
  const dangling: DelaySegmentIssue[] = [];
  for (let index = 0; index < segments.length; index++) {
    const segment: unknown = segments[index];
    const routeId = isRecord(segment) ? segment.routeId : undefined;
    const entry = libraryBroken ? undefined : library.find((option) => (option as Record<string, unknown>).id === routeId);
    if (libraryBroken || !isRecord(segment) || typeof routeId !== 'string' || !isRecord(entry) || !isRecord(entry.trajectory)) {
      dangling.push({ index, segmentId: isRecord(segment) && typeof segment.id === 'string' ? segment.id : '', code: DELAY_REASON.unresolvedSegment });
    }
  }
  return dangling;
}

/**
 * The reason string of a segment issue: slot-scoped like every other
 * slot-specific reason, with the segment index appended for the
 * segment-level codes (`bad-segment-wait:C#1`); `bad-delay` stays
 * `bad-delay:C` — the first segment needs no index.
 */
export function segmentIssueReason(slotId: string, issue: DelaySegmentIssue): string {
  return (DELAY_SEGMENT_REASON_CODES as readonly string[]).includes(issue.code)
    ? `${issue.code}:${slotId}#${issue.index}`
    : delayReason(issue.code, slotId);
}

/** Build a reason string. The slot id is appended verbatim after the first colon. */
export function delayReason(code: DelayReasonCode, slotId?: string): string {
  return slotId === undefined ? code : `${code}:${slotId}`;
}

/**
 * Split a reason string into its code, slot id and — for the segment-level
 * codes only — the 0-based segment index. Slot-level reasons never carry an
 * index, so a slot id ending in `#<digits>` stays intact for them.
 */
export function parseDelayReason(reason: string): { code: string; slotId?: string; segmentIndex?: number } {
  const index = reason.indexOf(':');
  if (index < 0) return { code: reason };
  const code = reason.slice(0, index);
  const scoped = reason.slice(index + 1);
  if ((DELAY_SEGMENT_REASON_CODES as readonly string[]).includes(code)) {
    const match = /^(.*)#(\d+)$/.exec(scoped);
    if (match) return { code, slotId: match[1], segmentIndex: Number(match[2]) };
  }
  return { code, slotId: scoped };
}

/** Deduplicate while keeping first-seen order. */
export function dedupeReasons(reasons: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const reason of reasons) {
    if (!seen.has(reason)) {
      seen.add(reason);
      out.push(reason);
    }
  }
  return out;
}
