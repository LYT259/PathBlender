/**
 * Candidate evaluation on the production detectors (phase-2 task 12).
 *
 * `createCandidateEvaluator(context)` closes over the effective field, the
 * construction variant, the start tolerance, the stage deadline and the
 * check policies, and returns the `Evaluate` function that the start-delay
 * optimiser and the route enumerator (task 13) share. Every evaluation runs
 * exactly the checks App.tsx runs on its visible set:
 *
 *   detectCollisions(visible, { toleranceS })      — nominal + tolerance
 *   detectFieldBounds(visible, field)
 *   detectObstacleCollisions(visible, obstaclesForField(field, variant))
 *
 * so an assessment here and the Conflict Panel there cannot disagree for the
 * same robots. `minimumSeparation` is used for what it is — the minimum
 * centre distance on the nominal timeline — never as a collision criterion.
 *
 * The tolerance is bound at creation. It is the detector's PER-ROBOT ±δ start
 * window (the detector scans relative starts on a lattice inside ±2δ); the
 * optimiser never sees it and can never lower it.
 *
 * Nothing is ever dropped silently. A slot that cannot take part in the
 * checks — hidden, an empty arrangement, an unresolvable segment, a logged
 * reference, non-finite data — or an expected slot that is absent is named
 * in `reasons`, and a set with any such slot is never 'clear'.
 *
 * A composition is judged on the segments as written, BEFORE the replay
 * layer normalises them. `resolveSequence` repairs a damaged composition on
 * purpose (a non-finite or negative wait becomes 0, a `playS` that is not a
 * finite positive number plays the whole route, an unresolved route id falls
 * back to the slot's current trajectory) — right for playback, wrong for an
 * assessment, which would then score an arrangement the caller never made.
 * So the structure is read first (`sequenceStructureIssue`): a `sequence`
 * that is not an object of segments is damage to the object, `invalid`,
 * named by slot — and by segment where a segment is missing — before
 * anything dereferences it. Then every raw segment is read
 * (`rawSegmentIssues`): an illegal wait or play time makes the slot
 * 'invalid'; and the reference is checked against the very library entry the
 * replay layer would use (`unresolvedSegments`).
 *
 * Damage to the object and a dangling reference are told apart by where they
 * come from. A hole, a null `sequence` or a non-array `segments` cannot come
 * out of a session file (the loader drops or rejects those), so in memory it
 * is a damaged object: 'invalid'. A route id that no longer resolves does
 * come out of a file — the library was edited since — so it is 'unknown',
 * and the slot's current trajectory is never scored in its place.
 */

import type { FieldPackage } from '../field';
import { obstaclesForField } from '../field-obstacles';
import type { FieldObstacle } from '../field-obstacles';
import { resolveSequence } from '../auto-sequence';
import type { AutoSequence } from '../auto-sequence';
import {
  SESSION_TOLERANCE_MAX_S,
  activeEndT,
  activeStartT,
  hasEmptyArrangement,
} from '../session';
import type { SessionFieldVariant, SessionTrajectory } from '../session';
import type { Trajectory } from '../types';
import { detectCollisions, minimumSeparation } from '../collision/detect';
import type { CollisionInterval } from '../collision/detect';
import { detectFieldBounds } from '../collision/field-bounds';
import type { OutOfBoundsInterval } from '../collision/field-bounds';
import { detectObstacleCollisions } from '../collision/obstacles';
import type { ObstacleCollisionInterval } from '../collision/obstacles';
import { DELAY_REASON, dedupeReasons, delayReason, rawSegmentIssues, segmentIssueReason, sequenceStructureIssue, unresolvedSegments } from './delay-contract';
import type { DelayAssessment, DelayAssessmentStatus, DelaySegmentIssue } from './delay-contract';
import type { DelayEvaluate, DelayPickedRoute, DelayReasonCode } from './delay-contract';

/** Detector step lengths, seconds. */
export interface DelayEvaluatorSteps {
  collisionS: number;
  boundsS: number;
  obstaclesS: number;
  separationS: number;
}

/** The production values App.tsx runs with (each detector's own default). */
export const DELAY_EVALUATOR_DEFAULT_STEPS: Readonly<DelayEvaluatorSteps> = {
  collisionS: 0.02,
  boundsS: 0.05,
  obstaclesS: 0.05,
  separationS: 0.05,
} as const;

/**
 * What an uncertain timing basis does to the status. 'caveat' (default): the
 * reason `timing-uncertain` is listed and the status follows the detectors.
 * 'unknown': the status becomes 'unknown' unless a conflict is already known.
 */
export type DelayTimingUncertaintyPolicy = 'caveat' | 'unknown';

export interface DelayEvaluatorContext {
  /** Effective field package (variant and style already applied, as App.tsx's `field`). */
  field: FieldPackage;
  /** Construction variant — selects the obstacle hull set (and AndyMark layouts where they exist). */
  fieldVariant: SessionFieldVariant;
  /**
   * Per-robot ±δ start window in seconds, 0 through SESSION_TOLERANCE_MAX_S.
   * 0 = paper timeline only. Fixed here; a search cannot change it.
   */
  toleranceS: number;
  /**
   * Stage deadline in seconds on the session clock (the season's
   * `autoPeriodS`, or whatever the caller needs). A nominal finish past it —
   * `finishS > deadlineS + 1e-6`, the same epsilon as `checkSequenceTiming`
   * — is a conflict.
   */
  deadlineS: number;
  /**
   * Reported as the caveat `within-deadline-margin` when the finish lands
   * within this many seconds before the deadline. Default 0 (no caveat).
   */
  deadlineMarginS?: number;
  /**
   * Slots that must be present in every evaluated set (e.g. the alliance's
   * full roster). An absent one is the reason `missing-slot` and makes the
   * status 'unknown'. Default: none — the assessment is about the picks given.
   */
  expectedSlotIds?: readonly string[];
  /** See DelayTimingUncertaintyPolicy. Default 'caveat'. */
  timingUncertainty?: DelayTimingUncertaintyPolicy;
  /** Detector step overrides. Default: DELAY_EVALUATOR_DEFAULT_STEPS. */
  steps?: Partial<DelayEvaluatorSteps>;
}

/** The conditions an evaluation ran under, for display and audit. */
export interface DelayCheckConditions {
  readonly toleranceS: number;
  readonly deadlineS: number;
  readonly deadlineMarginS: number;
  readonly fieldVariant: SessionFieldVariant;
  readonly obstacleCount: number;
  readonly steps: Readonly<DelayEvaluatorSteps>;
  readonly timingUncertainty: DelayTimingUncertaintyPolicy;
}

/** Why a slot did or did not take part in the checks. */
export type DelaySlotState = 'evaluated' | 'invalid' | 'invisible' | 'empty' | 'unresolved' | 'logged';

export interface DelaySlotReport {
  slotId: string;
  routeId: string;
  state: DelaySlotState;
  /**
   * The problems of a composition's individual segments, in segment order:
   * segments that are not objects at all (structural damage), illegal wait /
   * play values and references that do not resolve. Present only when there
   * are any; the matching reasons are in the assessment.
   */
  segmentIssues?: readonly DelaySegmentIssue[];
  /** Nominal start and finish on the session clock; undefined unless evaluated. */
  startS?: number;
  endS?: number;
  /** Timing bases of the played trajectories ('unknown' or a TimingSource); undefined unless evaluated. */
  timingBasis?: readonly string[];
  /** True when the nominal finish is past the deadline. */
  finishOverDeadline?: boolean;
}

export interface DelayPairVerdict {
  aSlotId: string;
  bSlotId: string;
  relation: 'teammates' | 'opponents';
  /** Overlap intervals on the paper timeline. */
  plannedIntervals: number;
  /** Overlap intervals that exist only under a start slip. */
  toleranceIntervals: number;
  /** Overall kind: a pair with any planned interval is 'planned'. */
  kind: 'planned' | 'tolerance';
  earliestT: number;
  latestT: number;
  /** Smallest centre distance inside the reported intervals, metres. */
  minCenterDistanceM: number;
}

/** Everything the detectors reported, with the assessment on top. */
export interface DelayAssessmentDetail extends DelayAssessment {
  conditions: DelayCheckConditions;
  evaluatedSlotIds: readonly string[];
  slots: readonly DelaySlotReport[];
  pairs: readonly DelayPairVerdict[];
  /** Raw detector output; robot ids are the trajectories' own ids. */
  conflicts: readonly CollisionInterval[];
  bounds: readonly OutOfBoundsInterval[];
  obstacleIntervals: readonly ObstacleCollisionInterval[];
}

/** The evaluator: callable as `Evaluate`, plus the full report and the conditions. */
export interface DelayCandidateEvaluator extends DelayEvaluate {
  /** Assessment plus raw detector output and per-slot / per-pair verdicts. */
  detail(picks: readonly DelayPickedRoute[]): DelayAssessmentDetail;
  readonly conditions: DelayCheckConditions;
}

/** Same epsilon as checkSequenceTiming (auto-sequence.ts). */
export const DELAY_DEADLINE_EPSILON_S = 1e-6;
/** durationS must match the last sample time to this tolerance. */
const DURATION_MATCH_EPSILON_S = 1e-6;
/** startDelayS and the first wait are "in sync" to this tolerance. */
const SYNC_EPSILON_S = 1e-9;

const SAMPLE_KEYS = ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Context problems as human-readable strings; empty when the context is
 * usable. `createCandidateEvaluator` throws on a non-empty list.
 */
export function validateEvaluatorContext(context: DelayEvaluatorContext): string[] {
  const issues: string[] = [];
  const field: unknown = context?.field;
  if (!isRecord(field) || typeof field.id !== 'string' ||
      !Number.isFinite(field.lengthM) || (field.lengthM as number) <= 0 ||
      !Number.isFinite(field.widthM) || (field.widthM as number) <= 0) {
    issues.push('field must be a FieldPackage with a string id and positive finite lengthM/widthM');
  }
  if (context.fieldVariant !== 'welded' && context.fieldVariant !== 'andymark') {
    issues.push('fieldVariant must be \'welded\' or \'andymark\'');
  }
  if (!Number.isFinite(context.toleranceS) || context.toleranceS < 0 || context.toleranceS > SESSION_TOLERANCE_MAX_S) {
    issues.push(`toleranceS must be a finite number in [0, ${SESSION_TOLERANCE_MAX_S}]`);
  }
  if (!Number.isFinite(context.deadlineS) || context.deadlineS <= 0) {
    issues.push('deadlineS must be a finite positive number of seconds');
  }
  const margin = context.deadlineMarginS ?? 0;
  const deadlineUsable = Number.isFinite(context.deadlineS) && context.deadlineS > 0;
  if (!Number.isFinite(margin) || margin < 0 || (deadlineUsable && margin >= context.deadlineS)) {
    issues.push('deadlineMarginS must be a finite number in [0, deadlineS)');
  }
  const expected: unknown = context.expectedSlotIds;
  if (expected !== undefined) {
    if (!Array.isArray(expected) || expected.some((id) => typeof id !== 'string' || id === '')) {
      issues.push('expectedSlotIds must be an array of non-empty strings');
    } else if (new Set(expected).size !== expected.length) {
      issues.push('expectedSlotIds must not repeat a slot');
    }
  }
  if (context.timingUncertainty !== undefined &&
      context.timingUncertainty !== 'caveat' && context.timingUncertainty !== 'unknown') {
    issues.push('timingUncertainty must be \'caveat\' or \'unknown\'');
  }
  const steps = context.steps ?? {};
  for (const key of ['collisionS', 'boundsS', 'obstaclesS', 'separationS'] as const) {
    const value = steps[key];
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      issues.push(`steps.${key} must be a finite positive number of seconds`);
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ */
/* Per-slot integrity                                                  */
/* ------------------------------------------------------------------ */

/** Integrity problems of one played trajectory, as reason codes. */
function trajectoryIssues(trajectory: Trajectory | undefined): DelayReasonCode[] {
  const issues: DelayReasonCode[] = [];
  if (!isRecord(trajectory)) {
    issues.push(DELAY_REASON.noSamples);
    return issues;
  }
  const samples: unknown = trajectory.samples;
  if (!Array.isArray(samples) || samples.length === 0) {
    issues.push(DELAY_REASON.noSamples);
    return issues;
  }
  let previousT = Number.NEGATIVE_INFINITY;
  for (const sample of samples) {
    if (!isRecord(sample) || !SAMPLE_KEYS.every((key) => Number.isFinite(sample[key]))) {
      issues.push(DELAY_REASON.nonFiniteSample);
      break;
    }
    const t = sample.t as number;
    if (t < previousT) {
      issues.push(DELAY_REASON.nonMonotonicTime);
      break;
    }
    previousT = t;
  }
  const last = samples[samples.length - 1];
  const lastT = isRecord(last) ? (last.t as number) : Number.NaN;
  const duration: unknown = trajectory.durationS;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 ||
      Math.abs(duration - lastT) > DURATION_MATCH_EPSILON_S) {
    issues.push(DELAY_REASON.badDuration);
  }
  const geometry: unknown = trajectory.geometry;
  if (!isRecord(geometry) ||
      !Number.isFinite(geometry.lengthM) || (geometry.lengthM as number) <= 0 ||
      !Number.isFinite(geometry.widthM) || (geometry.widthM as number) <= 0 ||
      !Number.isFinite(geometry.offsetX) || !Number.isFinite(geometry.offsetY)) {
    issues.push(DELAY_REASON.badGeometry);
  }
  return issues;
}

function isLogged(trajectory: Trajectory | undefined): boolean {
  return !!trajectory && (trajectory.source === 'wpilog' || trajectory.timingSource === 'logged');
}

interface SlotInspection {
  state: DelaySlotState;
  /** Slot-level reason codes (start delay, played trajectories, structural damage), unscoped (the caller adds the slot id). */
  codes: DelayReasonCode[];
  /** Per-segment problems in segment order: segments that are not objects, illegal wait / play values, and references that do not resolve. */
  segmentIssues: readonly DelaySegmentIssue[];
  /** True when a segment's route id does not resolve to a usable library entry. */
  unresolved: boolean;
  /** The trajectories that actually play, in order (empty unless the slot was evaluated). */
  played: Trajectory[];
  /** False when the composition's startDelayS and first wait disagree. */
  inSync: boolean;
}

const NO_SEGMENT_ISSUES: readonly DelaySegmentIssue[] = Object.freeze([]);

/**
 * Classify one slot. Broken data is reported as 'invalid'; a slot that is
 * set aside (hidden, empty, unresolvable, logged) never reaches the
 * detectors — in particular a composition with a segment that no longer
 * resolves is set aside instead of being scanned on the trajectory core
 * would silently fall back to.
 *
 * The structure comes first: a `sequence` that is not an object of segments
 * is refused before `hasEmptyArrangement` or `resolveSequence` dereference
 * it (both throw on it). Then the composition's raw segments are read. Only
 * a slot whose every segment is legal and resolves goes through
 * `resolveSequence`; by then its normalisation has nothing left to repair, so
 * what the detectors scan is the arrangement as written.
 */
function inspectSlot(robot: SessionTrajectory): SlotInspection {
  const sequence: unknown = robot.sequence;
  const damage = sequenceStructureIssue(sequence);
  if (damage !== undefined) {
    // Not a composition at all — a null, a number, a non-array `segments`, or
    // an array with a hole or a non-object in it. Nothing to read, and
    // nothing it may be repaired into.
    return {
      state: 'invalid',
      codes: [DELAY_REASON.invalidPicks],
      segmentIssues: damage.segmentIndexes.map((index) => ({ index, segmentId: '', code: DELAY_REASON.invalidPicks })),
      unresolved: false,
      played: [],
      inSync: true,
    };
  }
  if (hasEmptyArrangement(robot)) {
    return { state: 'empty', codes: [], segmentIssues: NO_SEGMENT_ISSUES, unresolved: false, played: [], inSync: true };
  }
  const codes: DelayReasonCode[] = [];
  const startDelay = robot.startDelayS;
  if (!Number.isFinite(startDelay) || startDelay < 0) codes.push(DELAY_REASON.badDelay);

  let played: Trajectory[];
  let inSync = true;
  const composition = sequence as AutoSequence | undefined;
  if (composition) {
    const illegal = rawSegmentIssues(composition);
    // The reference is checked against the library entry the replay layer
    // would play; a segment that is not an object never gets this far.
    const dangling = unresolvedSegments(robot);
    const unresolved = dangling.length > 0;
    // Stable sort: within one segment the reference comes before its values.
    const segmentIssues = [...dangling, ...illegal].sort((a, b) => a.index - b.index);
    if (illegal.length > 0) return { state: 'invalid', codes, segmentIssues, unresolved, played: [], inSync: true };
    if (unresolved) return { state: 'unresolved', codes, segmentIssues, unresolved, played: [], inSync: true };
    played = (resolveSequence(robot) ?? []).map((segment) => segment.trajectory);
    // The first wait has just been proven a finite non-negative number —
    // it is the start the detectors actually honour.
    const firstWait = (composition.segments[0] as { waitBeforeS: number }).waitBeforeS;
    inSync = Math.abs(startDelay - firstWait) <= SYNC_EPSILON_S;
  } else {
    played = [robot.trajectory];
  }
  for (const trajectory of played) codes.push(...trajectoryIssues(trajectory));
  // Past this point every segment is legal and resolves.
  const sound = { segmentIssues: NO_SEGMENT_ISSUES, unresolved: false };
  if (codes.length > 0) return { state: 'invalid', codes, ...sound, played, inSync };
  if (played.some(isLogged)) return { state: 'logged', codes, ...sound, played, inSync };
  return { state: 'evaluated', codes, ...sound, played, inSync };
}

/* ------------------------------------------------------------------ */
/* Factory                                                             */
/* ------------------------------------------------------------------ */

const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

const toAssessment = (detail: DelayAssessmentDetail): DelayAssessment => ({
  status: detail.status,
  plannedPairs: detail.plannedPairs,
  tolerancePairs: detail.tolerancePairs,
  boundsHits: detail.boundsHits,
  obstacleHits: detail.obstacleHits,
  finishS: detail.finishS,
  minCenterDistanceM: detail.minCenterDistanceM,
  reasons: detail.reasons,
});

/**
 * Build the evaluator.
 * @throws TypeError when the context is not usable (see validateEvaluatorContext).
 */
export function createCandidateEvaluator(context: DelayEvaluatorContext): DelayCandidateEvaluator {
  const issues = validateEvaluatorContext(context);
  if (issues.length > 0) {
    throw new TypeError(`invalid start-delay evaluator context: ${issues.join('; ')}`);
  }
  const field = context.field;
  const toleranceS = context.toleranceS;
  const deadlineS = context.deadlineS;
  const deadlineMarginS = context.deadlineMarginS ?? 0;
  const expectedSlotIds = context.expectedSlotIds ?? [];
  const timingUncertainty: DelayTimingUncertaintyPolicy = context.timingUncertainty ?? 'caveat';
  const steps: DelayEvaluatorSteps = { ...DELAY_EVALUATOR_DEFAULT_STEPS, ...context.steps };
  const obstacles: readonly FieldObstacle[] = obstaclesForField(field, context.fieldVariant);
  const conditions: DelayCheckConditions = Object.freeze({
    toleranceS,
    deadlineS,
    deadlineMarginS,
    fieldVariant: context.fieldVariant,
    obstacleCount: obstacles.length,
    steps: Object.freeze(steps),
    timingUncertainty,
  });
  const collisionOptions = { stepS: steps.collisionS, toleranceS: toleranceS > 0 ? toleranceS : undefined };
  const boundsOptions = { stepS: steps.boundsS };
  const obstacleOptions = { stepS: steps.obstaclesS };
  const separationOptions = { stepS: steps.separationS };

  const detail = (picks: readonly DelayPickedRoute[]): DelayAssessmentDetail => {
    const conflictReasons: string[] = [];
    const invalidReasons: string[] = [];
    const unknownReasons: string[] = [];
    const caveatReasons: string[] = [];
    const slots: DelaySlotReport[] = [];
    const evaluated: Array<{ slotId: string; robot: SessionTrajectory }> = [];
    let timingUnknown = false;

    const list: readonly unknown[] = Array.isArray(picks) ? picks : [];
    if (list.length === 0) invalidReasons.push(delayReason(DELAY_REASON.invalidPicks));
    const seenSlotIds = new Set<string>();
    list.forEach((raw: unknown, index: number) => {
      const pick = raw as Partial<DelayPickedRoute> | null | undefined;
      const slotId = pick && typeof pick.slotId === 'string' && pick.slotId !== '' ? pick.slotId : `#${index}`;
      const routeId = pick && typeof pick.routeId === 'string' ? pick.routeId : '';
      const robot: unknown = pick?.robot;
      const scoped = (code: DelayReasonCode): string => delayReason(code, slotId);
      const malformed = !isRecord(pick) || typeof pick.slotId !== 'string' || pick.slotId === '' ||
        typeof pick.routeId !== 'string' || !isRecord(robot) || !isRecord(robot.trajectory);
      if (malformed || seenSlotIds.has(slotId)) {
        invalidReasons.push(scoped(DELAY_REASON.invalidPicks));
        slots.push({ slotId, routeId, state: 'invalid' });
        return;
      }
      seenSlotIds.add(slotId);
      const sessionRobot = robot as unknown as SessionTrajectory;
      if (sessionRobot.visible === false) {
        unknownReasons.push(scoped(DELAY_REASON.invisibleSlot));
        slots.push({ slotId, routeId, state: 'invisible' });
        return;
      }
      const inspection = inspectSlot(sessionRobot);
      switch (inspection.state) {
        case 'invalid':
          invalidReasons.push(...inspection.codes.map(scoped),
            ...inspection.segmentIssues
              .filter((issue) => issue.code !== DELAY_REASON.unresolvedSegment)
              .map((issue) => segmentIssueReason(slotId, issue)));
          // Illegal values outrank an unresolvable reference; both are listed.
          if (inspection.unresolved) unknownReasons.push(scoped(DELAY_REASON.unresolvedSegment));
          break;
        case 'empty':
          unknownReasons.push(scoped(DELAY_REASON.emptyArrangement), ...inspection.codes.map(scoped));
          break;
        case 'unresolved':
          unknownReasons.push(scoped(DELAY_REASON.unresolvedSegment));
          break;
        case 'logged':
          unknownReasons.push(scoped(DELAY_REASON.loggedReference));
          break;
        case 'evaluated': {
          const startS = activeStartT(sessionRobot);
          const endS = activeEndT(sessionRobot);
          const bases = [...new Set(inspection.played.map((trajectory) => trajectory.timingSource ?? 'unknown'))].sort();
          const uncertain = bases.some((basis) => basis !== 'full-config');
          if (uncertain) {
            (timingUncertainty === 'unknown' ? unknownReasons : caveatReasons).push(scoped(DELAY_REASON.timingUncertain));
            timingUnknown = timingUnknown || timingUncertainty === 'unknown';
          }
          if (!inspection.inSync) caveatReasons.push(scoped(DELAY_REASON.delayFieldsOutOfSync));
          const finishOverDeadline = endS > deadlineS + DELAY_DEADLINE_EPSILON_S;
          if (finishOverDeadline) conflictReasons.push(scoped(DELAY_REASON.finishOverDeadline));
          evaluated.push({ slotId, robot: sessionRobot });
          slots.push({ slotId, routeId, state: 'evaluated', startS, endS, timingBasis: bases, finishOverDeadline });
          return;
        }
        case 'invisible':
          return;
      }
      slots.push({
        slotId, routeId, state: inspection.state,
        ...(inspection.segmentIssues.length > 0 ? { segmentIssues: inspection.segmentIssues } : {}),
      });
    });

    for (const expected of expectedSlotIds) {
      if (!seenSlotIds.has(expected)) unknownReasons.push(delayReason(DELAY_REASON.missingSlot, expected));
    }

    // Detectors run on the evaluated slots only. Their output is keyed by
    // trajectory id; when two slots share one (the same object picked
    // twice) the ids are made unique for the scan, pairs are resolved
    // through that mapping, and the reported ids are restored afterwards.
    const robots = evaluated.map((entry) => entry.robot);
    const idCounts = new Map<string, number>();
    for (const robot of robots) idCounts.set(robot.trajectory.id, (idCounts.get(robot.trajectory.id) ?? 0) + 1);
    const duplicateIds = [...idCounts.values()].some((count) => count > 1);
    const slotByScanId = new Map<string, string>();
    const originalIdByScanId = new Map<string, string>();
    const scanned: SessionTrajectory[] = robots.map((robot, index) => {
      if (!duplicateIds) {
        slotByScanId.set(robot.trajectory.id, evaluated[index]!.slotId);
        return robot;
      }
      const scanId = `\u0000delay-slot-${index}`;
      slotByScanId.set(scanId, evaluated[index]!.slotId);
      originalIdByScanId.set(scanId, robot.trajectory.id);
      return { ...robot, trajectory: { ...robot.trajectory, id: scanId } };
    });
    const scannedHits = detectCollisions(scanned, collisionOptions);
    const conflicts: CollisionInterval[] = duplicateIds
      ? scannedHits.map((hit) => ({
          ...hit,
          aId: originalIdByScanId.get(hit.aId) ?? hit.aId,
          bId: originalIdByScanId.get(hit.bId) ?? hit.bId,
        }))
      : scannedHits;
    const bounds = detectFieldBounds(scanned, field, boundsOptions);
    const obstacleIntervals = detectObstacleCollisions(scanned, obstacles, obstacleOptions);
    const separation = scanned.length >= 2 ? minimumSeparation(scanned, separationOptions) : undefined;

    // Pair verdicts keyed by unordered slot pair; a planned overlap wins.
    const acc = new Map<string, {
      a: string; b: string; planned: number; tolerance: number;
      earliestT: number; latestT: number; minD: number; relation: 'teammates' | 'opponents';
    }>();
    for (const hit of scannedHits) {
      const a = slotByScanId.get(hit.aId);
      const b = slotByScanId.get(hit.bId);
      if (a === undefined || b === undefined || a === b) continue;
      const key = pairKey(a, b);
      let entry = acc.get(key);
      if (!entry) {
        entry = { a, b, planned: 0, tolerance: 0, earliestT: hit.startT, latestT: hit.endT,
          minD: hit.minCenterDistanceM, relation: hit.relation };
        acc.set(key, entry);
      }
      if (hit.kind === 'planned') entry.planned += 1;
      else entry.tolerance += 1;
      entry.earliestT = Math.min(entry.earliestT, hit.startT);
      entry.latestT = Math.max(entry.latestT, hit.endT);
      entry.minD = Math.min(entry.minD, hit.minCenterDistanceM);
    }
    const pairs: DelayPairVerdict[] = [...acc.values()]
      .map((entry) => ({
        aSlotId: entry.a,
        bSlotId: entry.b,
        relation: entry.relation,
        plannedIntervals: entry.planned,
        toleranceIntervals: entry.tolerance,
        kind: entry.planned > 0 ? ('planned' as const) : ('tolerance' as const),
        earliestT: entry.earliestT,
        latestT: entry.latestT,
        minCenterDistanceM: entry.minD,
      }))
      .sort((x, y) => pairKey(x.aSlotId, x.bSlotId) < pairKey(y.aSlotId, y.bSlotId) ? -1
        : pairKey(x.aSlotId, x.bSlotId) > pairKey(y.aSlotId, y.bSlotId) ? 1 : 0);
    const plannedPairs = pairs.filter((pair) => pair.kind === 'planned').length;
    const tolerancePairs = pairs.length - plannedPairs;

    if (plannedPairs > 0) conflictReasons.push(delayReason(DELAY_REASON.plannedCollision));
    if (tolerancePairs > 0) conflictReasons.push(delayReason(DELAY_REASON.toleranceCollision));
    const boundsHits = bounds.length;
    const obstacleHits = obstacleIntervals.length;
    if (boundsHits > 0) conflictReasons.push(delayReason(DELAY_REASON.outOfBounds));
    if (obstacleHits > 0) conflictReasons.push(delayReason(DELAY_REASON.obstacleCollision));

    const finishS = evaluated.length > 0
      ? Math.max(...evaluated.map((entry) => activeEndT(entry.robot)))
      : null;
    // Inside the margin counts, boundary included (a finish exactly one
    // margin before the deadline leaves exactly the margin the caller asked for).
    if (finishS !== null && deadlineMarginS > 0 && finishS >= deadlineS - deadlineMarginS - 1e-9 &&
        !conflictReasons.some((reason) => reason.startsWith(DELAY_REASON.finishOverDeadline))) {
      caveatReasons.push(delayReason(DELAY_REASON.withinDeadlineMargin));
    }
    const separationM = separation?.distanceM;
    const minCenterDistanceM = typeof separationM === 'number' && Number.isFinite(separationM) ? separationM : null;

    if (new Set(robots.map((robot) => robot.teamAlliance ?? 'blue')).size > 1) {
      caveatReasons.push(delayReason(DELAY_REASON.mixedAlliance));
    }

    const status: DelayAssessmentStatus = conflictReasons.length > 0 ? 'conflict'
      : invalidReasons.length > 0 ? 'invalid'
      : unknownReasons.length > 0 || timingUnknown ? 'unknown'
      : 'clear';

    return {
      status,
      plannedPairs,
      tolerancePairs,
      boundsHits,
      obstacleHits,
      finishS,
      minCenterDistanceM,
      reasons: dedupeReasons([...conflictReasons, ...invalidReasons, ...unknownReasons, ...caveatReasons]),
      conditions,
      evaluatedSlotIds: evaluated.map((entry) => entry.slotId),
      slots,
      pairs,
      conflicts,
      bounds,
      obstacleIntervals,
    };
  };

  const evaluate = ((picks: readonly DelayPickedRoute[]): DelayAssessment => toAssessment(detail(picks))) as DelayCandidateEvaluator;
  evaluate.detail = detail;
  Object.defineProperty(evaluate, 'conditions', { value: conditions, enumerable: true });
  return evaluate;
}
