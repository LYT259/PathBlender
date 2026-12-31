import { applyAllianceChange, fieldById, mirrorAcrossLongAxis, type Alliance, type FieldPackage, type SessionRouteOption, type SessionTrajectory, type Trajectory } from '@pathblender/core';

/**
 * Derive one alliance view without modifying the imported route library.
 * The route library must land in the view's frame too: composed robots
 * sample their segments through `routeOptions` (core resolves by route id),
 * so options left in the blue frame would render/simulate in the wrong
 * place under the red view. The flip is a derived copy; the source robots
 * (and what the composer replaces routes in) stay blue.
 *
 * The per-team mirror (2026-10-05) rides the same derivation, applied after
 * the alliance flip so one left/right definition serves both alliances and
 * the imported samples are never mutated. Mirroring the whole slot — its
 * current trajectory AND every route option — keeps compositions, joins and
 * the library consistent; new routes inherit the flag because it lives on
 * the slot, not on any route.
 */
export function robotsForAlliance(robots: SessionTrajectory[], alliance: Alliance, field: FieldPackage, options?: { ignoreMirror?: boolean }): SessionTrajectory[] {
  return robots.map((robot) => {
    const mirrored = !options?.ignoreMirror && robot.mirrored === true;
    const trajectory = viewTrajectory(robot.trajectory, alliance, field, mirrored);
    const routeOptions = flipRouteOptions(robot.routeOptions, alliance, field, mirrored);
    if (trajectory === robot.trajectory && routeOptions === robot.routeOptions) return robot;
    const patch: Partial<SessionTrajectory> = { trajectory };
    if (routeOptions !== robot.routeOptions) patch.routeOptions = routeOptions;
    return { ...robot, ...patch };
  });
}

/**
 * Derive the session-persistence frame from blue-side source robots.
 *
 * Session files encode the active alliance via each robot's `alliance` field
 * and world samples (so `restoreSessionAlliance` can recover `alliance` and
 * flip samples back to the blue source frame). By contrast, per-team `mirrored`
 * is a slot flag applied in the display/analysis derivation — baking the
 * reflection into persisted samples while also writing `mirrored: true` caused
 * restore to apply the involution a second time (#455).
 *
 * Manual saves, autosaves and solution-package `.pb` entries all serialize
 * this array so mirroring is applied exactly once after restore, while live
 * rendering, checks and package previews keep consuming `robotsForAlliance`.
 */
export function robotsForSession(
  robots: SessionTrajectory[],
  alliance: Alliance,
  field: FieldPackage,
): SessionTrajectory[] {
  return robotsForAlliance(robots, alliance, field, { ignoreMirror: true });
}

function viewTrajectory(trajectory: Trajectory, alliance: Alliance, field: FieldPackage, mirrored: boolean): Trajectory {
  const flipped = applyAllianceChange(trajectory, alliance, field);
  return mirrored ? mirrorAcrossLongAxis(flipped, field) : flipped;
}

function flipRouteOptions(
  options: SessionRouteOption[] | undefined,
  alliance: Alliance,
  field: FieldPackage,
  mirrored: boolean,
): SessionRouteOption[] | undefined {
  if (!options) return options;
  let changed = false;
  const flipped = options.map((option) => {
    const trajectory = viewTrajectory(option.trajectory, alliance, field, mirrored);
    if (trajectory === option.trajectory) return option;
    changed = true;
    return { ...option, trajectory };
  });
  return changed ? flipped : options;
}

/**
 * Session files already persist each robot's alliance and world samples.
 * Recover the common selection, then retain blue-side source samples so
 * future field changes and repeated toggles always derive from one source.
 * Legacy mixed sessions adopt their first robot's alliance as the group.
 * The per-team mirror stays a slot flag: the blue source keeps the original
 * samples because the display derivation applies the flag again — baking
 * the reflection in here would reflect twice (2026-10-05).
 *
 * Legacy compatibility note (#455): v1 session files have no separate field
 * distinguishing pre-fix files that wrote already-mirrored samples alongside
 * `mirrored: true` from valid source-frame files with `mirrored: true`. Never
 * guess-flip samples or silently drop `mirrored` here; keep the contract pure
 * so valid files always round-trip cleanly and legacy ambiguity is explicit.
 */
export function restoreSessionAlliance(session: { robots: SessionTrajectory[]; fieldId: string; field?: FieldPackage }) {
  const alliance: Alliance = session.robots[0]?.trajectory.alliance === 'red' ? 'red' : 'blue';
  return {
    alliance,
    robots: robotsForAlliance(session.robots, 'blue', session.field ?? fieldById(session.fieldId), { ignoreMirror: true }),
  };
}
