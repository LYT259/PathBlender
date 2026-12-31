/**
 * Applying a start delay without touching the input, and rebuilding a
 * concrete session from a plan.
 *
 * A legacy robot plays `trajectory` after `startDelayS`. A composed robot
 * (red book v1.38) starts its first segment after that segment's
 * `waitBeforeS`, and core resolves compositions from the FIRST WAIT alone
 * (`resolveSequence` starts the clock at 0). The session layer keeps
 * `startDelayS` mirroring that first wait on every write (serializeSession,
 * deserializeSession and the web composer's applySequenceSegments all do),
 * so a delay applied here writes BOTH fields — later waits, `playS` cuts,
 * segment ids and route references ride along untouched.
 *
 * Two things these entries never do, and say so by throwing instead:
 *
 *  - apply a delay that is not a finite non-negative number (`RangeError`);
 *  - read a robot whose `sequence` is not an object of segments (`TypeError`,
 *    see `sequenceStructureIssue`). Core's replay layer throws on such an
 *    object; and a sparse hole reads as `undefined`, which an applied delay
 *    used to turn into a segment (`{ waitBeforeS: 1 }` — with neither id nor
 *    route) instead of refusing.
 *
 * And a slot left out of `delays` keeps its current start AS WRITTEN: an
 * illegal first wait or start delay is refused (`RangeError`), never rebuilt
 * with the 0 core's replay layer would have played.
 */

import type { AutoSequenceSegment } from '../auto-sequence';
import { activeEndT, activeStartT } from '../session';
import type { SessionTrajectory } from '../session';
import type { DelayPickedRoute } from './delay-contract';
import { describeSequenceDamage, sequenceStructureIssue } from './delay-contract';

/**
 * Refuse a structurally damaged composition before core's replay layer — or
 * this module's own spread — gets to read it.
 * @throws TypeError when `robot.sequence` is not an object of segments.
 */
function assertSoundSequence(robot: SessionTrajectory | undefined, where: string): void {
  const damage = sequenceStructureIssue(robot?.sequence);
  if (damage !== undefined) {
    throw new TypeError(`${where}structurally damaged robot sequence: ${describeSequenceDamage(damage)}`);
  }
}

/**
 * Effective start on the global clock: the first segment's wait for a
 * composition, `startDelayS` otherwise. This is the number the detectors
 * and the timeline actually honour.
 * @throws TypeError when the robot's `sequence` is not an object of segments.
 */
export function currentStartDelayS(robot: SessionTrajectory): number {
  assertSoundSequence(robot, '');
  return activeStartT(robot);
}

/**
 * Movement span from the effective start to the finish (`activeEndT`). A
 * start delay translates the whole arrangement, so the span — and therefore
 * `finish = start + span` — does not depend on the delay. True for a single
 * route and for a composition alike (waits and truncated legs are inside).
 * @throws TypeError when the robot's `sequence` is not an object of segments.
 */
export function activeSpanS(robot: SessionTrajectory): number {
  assertSoundSequence(robot, '');
  return activeEndT(robot) - activeStartT(robot);
}

/**
 * A copy of `robot` that starts `delayS` seconds after auto start. Never
 * mutates `robot`: the result shares the unchanged nested data (samples,
 * library, later segments) and only the two delay-bearing records are new.
 * @throws RangeError when delayS is not a finite non-negative number.
 * @throws TypeError when the robot's `sequence` is not an object of segments.
 */
export function withStartDelay(robot: SessionTrajectory, delayS: number): SessionTrajectory {
  if (!Number.isFinite(delayS) || delayS < 0) {
    throw new RangeError('start delay must be a finite non-negative number of seconds');
  }
  assertSoundSequence(robot, '');
  const sequence = robot.sequence;
  if (!sequence || sequence.segments.length === 0) {
    // Legacy robot, or an explicitly empty arrangement (which stays empty —
    // it is not running an auto and never becomes one by waiting).
    return { ...robot, startDelayS: delayS };
  }
  const first = sequence.segments[0] as AutoSequenceSegment;
  return {
    ...robot,
    startDelayS: delayS,
    sequence: {
      segments: [{ ...first, waitBeforeS: delayS }, ...sequence.segments.slice(1)],
    },
  };
}

/**
 * The start a slot keeps when no delay is given for it, read as written:
 * `startDelayS` for a legacy car, the raw first wait for a composition, 0
 * for an empty arrangement (as `activeStartT` reads it). Never the value the
 * replay layer would repair an illegal one to — that is for `withStartDelay`
 * to refuse.
 */
function currentStartAsWritten(robot: SessionTrajectory): number {
  const sequence = robot.sequence;
  if (!sequence) return robot.startDelayS;
  if (sequence.segments.length === 0) return 0;
  return (sequence.segments[0] as AutoSequenceSegment).waitBeforeS;
}

/**
 * The candidate set with `delays` (seconds, absolute, keyed by slot id)
 * applied. Slots absent from `delays` keep their current start as written.
 * Every returned robot is a fresh copy; nothing in `picks` is modified.
 * @throws RangeError when a delay — given, or the kept current start of a slot left out — is not a finite non-negative number, or names an unknown slot.
 * @throws TypeError when a pick's robot carries a `sequence` that is not an object of segments; every pick is read first, so nothing is half rebuilt.
 */
export function rebuildPicksWithDelays(
  picks: readonly DelayPickedRoute[],
  delays: ReadonlyMap<string, number>,
): DelayPickedRoute[] {
  const known = new Set(picks.map((pick) => pick.slotId));
  for (const slotId of delays.keys()) {
    if (!known.has(slotId)) throw new RangeError(`delay given for unknown slot: ${slotId}`);
  }
  picks.forEach((pick) => assertSoundSequence(pick.robot, `slot ${pick.slotId}: `));
  return picks.map((pick) => {
    const delayS = delays.get(pick.slotId) ?? currentStartAsWritten(pick.robot);
    if (!Number.isFinite(delayS) || delayS < 0) {
      throw new RangeError(`delay for slot ${pick.slotId} must be a finite non-negative number of seconds`);
    }
    return { slotId: pick.slotId, routeId: pick.routeId, robot: withStartDelay(pick.robot, delayS) };
  });
}

/**
 * Concrete session robots (in pick order) with `delays` applied — the
 * objects a session would hold, ready for the production detectors, the
 * timeline, or serializeSession.
 * @throws what `rebuildPicksWithDelays` throws.
 */
export function rebuildSessionRobots(
  picks: readonly DelayPickedRoute[],
  delays: ReadonlyMap<string, number>,
): SessionTrajectory[] {
  return rebuildPicksWithDelays(picks, delays).map((pick) => pick.robot);
}

/** The alliance a slot's car plays for (`teamAlliance`, unset ≡ blue). */
export function slotAlliance(robot: SessionTrajectory): 'blue' | 'red' {
  return robot.teamAlliance === 'red' ? 'red' : 'blue';
}
