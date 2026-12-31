/**
 * Candidate state checks and descriptions for the route search.
 *
 * The search only ever evaluates states that are honest about what they
 * play. Core's own consumers self-heal damaged states on purpose
 * (`resolveSequence` falls back to the slot's current trajectory when a
 * segment's route id no longer resolves; waits clamp; a non-positive
 * `playS` is ignored). For playback that fallback is the right call, but a
 * search that silently scored a different route than the one it reports
 * would mislead the review, so here every such state is refused with an
 * explicit reason instead of falling back.
 */

import { activeEndT, activeStartT } from '../session';
import type { SessionTrajectory } from '../session';
import { resolveSequence } from '../auto-sequence';
import type { Alliance, RobotGeometry, TrajectorySample } from '../types';
import type {
  RouteCaveatCode,
  RouteOptionIssueCode,
  RoutePickRecord,
  RouteSegmentPlayback,
  RouteSearchEligibility,
} from './route-search-types';

const SAMPLE_KEYS: readonly (keyof TrajectorySample)[] = ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validGeometry(value: unknown): value is RobotGeometry {
  if (!isRecord(value)) return false;
  return isFiniteNumber(value.lengthM) && value.lengthM > 0 &&
    isFiniteNumber(value.widthM) && value.widthM > 0 &&
    isFiniteNumber(value.offsetX) && isFiniteNumber(value.offsetY);
}

function pushUnique(issues: RouteOptionIssueCode[], code: RouteOptionIssueCode): void {
  if (!issues.includes(code)) issues.push(code);
}

/**
 * Load-bearing data of one trajectory: samples, duration, bumper geometry
 * and gaps — everything the samplers and detectors read.
 */
export function trajectoryStateIssues(traj: unknown): RouteOptionIssueCode[] {
  const issues: RouteOptionIssueCode[] = [];
  if (!isRecord(traj)) return ['malformed-robot'];
  const samples = traj.samples;
  if (!Array.isArray(samples) || samples.length === 0) return ['empty-trajectory'];
  let previousT = -Infinity;
  let sampleOk = true;
  for (const sample of samples) {
    if (!isRecord(sample) || !SAMPLE_KEYS.every((key) => isFiniteNumber(sample[key]))) {
      sampleOk = false;
      break;
    }
    const t = sample.t as number;
    if (t < 0 || t < previousT) {
      sampleOk = false;
      break;
    }
    previousT = t;
  }
  if (!sampleOk) issues.push('invalid-sample');
  if (!isFiniteNumber(traj.durationS) || traj.durationS < 0) issues.push('invalid-duration');
  if (!validGeometry(traj.geometry)) issues.push('invalid-geometry');
  if (traj.gaps !== undefined) {
    const gaps = traj.gaps;
    const gapsOk = Array.isArray(gaps) && gaps.every((gap) =>
      isRecord(gap) && (gap.kind === 'gap' || gap.kind === 'jump') &&
      isFiniteNumber(gap.startT) && isFiniteNumber(gap.endT) && gap.endT > gap.startT);
    if (!gapsOk) issues.push('invalid-gap');
  }
  return issues;
}

/**
 * Why a composed robot is not a usable plan. The one designed fallback of
 * `resolveSequence` that stays valid is the editor's pseudo route
 * `current:<trajectory id>`, which names the slot's own current trajectory.
 */
function sequenceIssues(robot: Record<string, unknown>): RouteOptionIssueCode[] {
  const sequence = robot.sequence;
  if (!isRecord(sequence) || !Array.isArray(sequence.segments)) return ['malformed-sequence'];
  const segments = sequence.segments;
  if (segments.length === 0) return ['empty-arrangement'];
  const issues: RouteOptionIssueCode[] = [];
  const options = Array.isArray(robot.routeOptions) ? robot.routeOptions : [];
  const trajectory = robot.trajectory;
  const pseudoRouteId = isRecord(trajectory) && typeof trajectory.id === 'string'
    ? `current:${trajectory.id}`
    : null;
  for (const segment of segments) {
    if (!isRecord(segment) || typeof segment.id !== 'string' || typeof segment.routeId !== 'string' || !segment.routeId) {
      pushUnique(issues, 'malformed-sequence');
      continue;
    }
    if (!isFiniteNumber(segment.waitBeforeS) || segment.waitBeforeS < 0) pushUnique(issues, 'invalid-segment-wait');
    if (segment.playS !== undefined && !(isFiniteNumber(segment.playS) && segment.playS > 0)) {
      pushUnique(issues, 'invalid-segment-play');
    }
    if (segment.routeId === pseudoRouteId) continue;
    const option = options.find((candidate) => isRecord(candidate) && candidate.id === segment.routeId);
    if (!isRecord(option)) {
      pushUnique(issues, 'dangling-segment-route');
    } else if (trajectoryStateIssues(option.trajectory).length > 0) {
      pushUnique(issues, 'invalid-segment-route');
    }
  }
  // A composed robot the editor produced carries the first segment's route
  // as its selected route. A relabelled robot whose first leg still resolves
  // through the route library therefore plays its old composition while
  // claiming another route — the alternative trajectory was stuffed onto it
  // without dropping the composition. A pseudo first leg is exempt: it plays
  // the robot's own trajectory, so what was stuffed is what gets evaluated.
  const first = segments[0];
  if (isRecord(first) && first.routeId !== pseudoRouteId &&
    typeof robot.routeId === 'string' && robot.routeId && robot.routeId !== first.routeId) {
    pushUnique(issues, 'sequence-route-mismatch');
  }
  return issues;
}

/** Structural problems of one robot state; empty when it is a usable plan. */
export function robotStateIssues(robot: unknown): RouteOptionIssueCode[] {
  if (!isRecord(robot)) return ['malformed-robot'];
  const issues = trajectoryStateIssues(robot.trajectory);
  if (!isFiniteNumber(robot.startDelayS) || robot.startDelayS < 0) pushUnique(issues, 'invalid-delay');
  if (robot.sequence !== undefined) {
    for (const code of sequenceIssues(robot)) pushUnique(issues, code);
  }
  return issues;
}

/** Structural problems plus the default eligibility filters (hidden, logged). */
export function routeOptionIssues(
  robot: SessionTrajectory,
  eligibility: RouteSearchEligibility,
): RouteOptionIssueCode[] {
  const issues = robotStateIssues(robot);
  if (robot && robot.visible === false && !eligibility.allowHidden) pushUnique(issues, 'hidden');
  if (robot && isLoggedRoute(robot) && !eligibility.allowLogged) pushUnique(issues, 'logged-reference');
  return issues;
}

/** A recorded run rather than a plan. */
export function isLoggedRoute(robot: SessionTrajectory): boolean {
  const traj = robot?.trajectory;
  return !!traj && (traj.source === 'wpilog' || traj.timingSource === 'logged');
}

/** The alliance a robot is played with; unset counts as blue, as everywhere else in core. */
export function routeAlliance(robot: SessionTrajectory): Alliance {
  const alliance = robot?.teamAlliance ?? robot?.trajectory?.alliance;
  return alliance === 'red' ? 'red' : 'blue';
}

const ISSUE_MESSAGES: Record<RouteOptionIssueCode, string> = {
  'malformed-robot': 'robot state is not an object with a trajectory',
  'empty-trajectory': 'trajectory has no samples',
  'invalid-sample': 'trajectory samples contain non-finite values or non-monotonic times',
  'invalid-duration': 'trajectory duration is not a finite non-negative number',
  'invalid-delay': 'start delay is not a finite non-negative number',
  'invalid-geometry': 'bumper geometry is not finite and positive',
  'invalid-gap': 'trajectory gaps are malformed',
  'malformed-sequence': 'composition segments are malformed',
  'empty-arrangement': 'composition is empty — the robot runs nothing',
  'invalid-segment-wait': 'a composition segment has a negative or non-finite wait',
  'invalid-segment-play': 'a composition segment has a non-positive or non-finite play time',
  'dangling-segment-route': 'a composition segment references a route that is not in this slot\u2019s route options',
  'invalid-segment-route': 'a composition segment references a route with unusable trajectory data',
  'sequence-route-mismatch': 'the robot still carries a composition whose first route differs from its selected route',
  'hidden': 'robot is hidden and would be left out of the checks',
  'logged-reference': 'trajectory is a recorded run, not a plan',
};

export function routeOptionIssueMessage(code: RouteOptionIssueCode): string {
  return ISSUE_MESSAGES[code];
}

function pickCaveats(robot: SessionTrajectory, playback: RoutePickRecord['playback']): RouteCaveatCode[] {
  const caveats: RouteCaveatCode[] = [];
  const traj = robot.trajectory;
  if (robot.visible === false) caveats.push('hidden');
  if (isLoggedRoute(robot)) caveats.push('logged-reference');
  if (traj.timingSource === 'default-config' || traj.timingSource === 'partial-config') caveats.push('timing-estimated');
  else if (traj.timingSource === undefined) caveats.push('timing-source-unknown');
  if (traj.geometrySource === 'default') caveats.push('default-geometry');
  if (traj.gaps && traj.gaps.length > 0) caveats.push('has-gaps');
  if (traj.warnings && traj.warnings.length > 0) caveats.push('has-warnings');
  if (playback.kind === 'sequence' && robot.sequence?.segments.some((segment) => segment.playS !== undefined)) {
    caveats.push('partial-playback');
  }
  return caveats;
}

/**
 * Review record of one usable pick: what it plays on the absolute clock and
 * which configuration it was prepared with. Only called on states that
 * passed `robotStateIssues`.
 */
export function describeRoutePick(
  slotId: string,
  routeId: string,
  robot: SessionTrajectory,
  label?: string,
): RoutePickRecord {
  const traj = robot.trajectory;
  const resolved = resolveSequence(robot);
  const playback: RoutePickRecord['playback'] = resolved
    ? {
        kind: 'sequence',
        segments: resolved.map<RouteSegmentPlayback>((segment) => ({
          routeId: segment.routeId,
          startS: segment.startS,
          endS: segment.endS,
        })),
      }
    : { kind: 'route' };
  const profile = robot.profileId
    ? robot.profileOptions?.find((option) => option.id === robot.profileId)
    : undefined;
  return {
    slotId,
    routeId,
    startS: activeStartT(robot),
    endS: activeEndT(robot),
    playback,
    provenance: {
      trajectoryId: traj.id,
      name: traj.name,
      source: traj.source,
      teamNumber: traj.teamNumber,
      teamName: traj.teamName,
      alliance: routeAlliance(robot),
      mirrored: robot.mirrored === true,
      profileId: robot.profileId ?? null,
      profileName: profile?.profile.name ?? null,
      geometrySource: traj.geometrySource,
      geometry: { ...traj.geometry },
      timingSource: traj.timingSource ?? null,
      durationS: traj.durationS,
      startDelayS: robot.startDelayS,
      label: label ?? null,
      warningCount: traj.warnings?.length ?? 0,
    },
    caveats: pickCaveats(robot, playback),
  };
}
