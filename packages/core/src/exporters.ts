/**
 * Mediation-copy exporters (report v1.4 §6.3).
 *
 * Exporting is an explicit user action; callers default file names to an
 * `-adjusted` suffix so derived copies never masquerade as originals.
 * Key asymmetry: export is far easier than import — `.path` only stores
 * waypoints, PathPlannerLib regenerates the trajectory on the robot.
 *
 * Sampled state (`.traj` samples, `.ghostauto` states) is written exactly as
 * held in memory — no decimal rounding (#471). A real Choreo export ends with
 * samples only 0.3 µs–20 µs apart; rounding `t` to 4 decimals merged them
 * onto shared timestamps, and the strict-increase import rule (#446) then
 * rejected PathBlender's own file. Rounding the other state fields is the
 * same loss one step later (poses that differ by micrometers come back
 * identical), so the whole row stays exact. `JSON.stringify` prints the
 * shortest form that reads back as the same double, which keeps an unedited
 * export → re-import → export byte-identical.
 *
 * A differential drive is the exception to "as held in memory" (#474): its
 * rows state the motion as left/right wheel speeds, which the unified model
 * does not keep. See `exportTraj`.
 *
 * A `.ghostauto` says which drive made it (`holonomic`, #480). The flag is
 * read from what the trajectory's source states — an explicit
 * `Trajectory.holonomic` (an applied profile, `parseTraj` for a differential
 * `.traj`, or a `.ghostauto` file), else the Choreo file's `sampleType` or row
 * shape — never from `vy === 0`, which a Swerve file driving straight has too.
 * A differential source is written as one: `holonomic: false`, no module
 * locations, and field-frame `vx`/`vy` as held. See `exportGhostAuto`.
 */

import type { EditablePath } from './editing';
import { asArray, asRecord } from './parsers/json';
import type { PathConstraints } from './pathplanner/path-model';
import type { Trajectory } from './types';

const deg = (rad: number) => (rad * 180) / Math.PI;

/** The drives a Choreo file's samples can state, named as `trajectory.sampleType` does. */
const SWERVE = 'Swerve';
const DIFFERENTIAL = 'Differential';

const MAX_DESCRIBED_STRING = 40;

/** `samples[2] (sample #3)` — the parser's form of naming a row. */
function sampleRef(index: number): string {
  return `samples[${index}] (sample #${index + 1})`;
}

/**
 * Render an unexpected value for an error message ("expected …, got <this>").
 * Same wording as the parser's, so a refusal reads like a parse error; that
 * one is private to `parsers/traj.ts`.
 */
function describeValue(value: unknown): string {
  if (value === undefined) return 'nothing (field missing)';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const shown = JSON.stringify(value.length > MAX_DESCRIBED_STRING ? `${value.slice(0, MAX_DESCRIBED_STRING)}…` : value);
    return `string ${shown}`;
  }
  if (typeof value === 'number') return `${Number.isFinite(value) ? '' : 'non-finite '}number ${String(value)}`;
  if (Array.isArray(value)) return `an array (length ${value.length})`;
  return typeof value === 'object' ? 'an object' : `${typeof value} ${String(value)}`;
}

/** Default file stem for an export: `<name>-adjusted`. */
export function adjustedName(name: string): string {
  return name.endsWith('-adjusted') ? name : `${name}-adjusted`;
}

function constraintsToJson(c: PathConstraints): Record<string, number | boolean> {
  return {
    maxVelocity: c.maxVelocityMPS,
    maxAcceleration: c.maxAccelerationMPSSq,
    maxAngularVelocity: deg(c.maxAngularVelocityRadPS),
    maxAngularAcceleration: deg(c.maxAngularAccelerationRadPSSq),
    nominalVoltage: c.nominalVoltage,
    unlimited: c.unlimited,
  };
}

function requirePp(traj: Trajectory): NonNullable<EditablePath> & { kind: 'pathplanner' } {
  const e = traj.editable;
  if (e?.kind !== 'pathplanner') {
    throw new Error(`"${traj.name}" has no editable PathPlanner waypoints`);
  }
  return e;
}

/** Export a derived `.path` (2025.0 schema; angles in degrees as on disk). */
export function exportPathPlannerPath(traj: Trajectory): string {
  const { path: p } = requirePp(traj);
  const root: Record<string, unknown> = {
    version: '2025.0',
    name: adjustedName(p.name),
    waypoints: p.waypoints.map((w) => ({
      anchor: w.anchor,
      prevControl: w.prevControl,
      nextControl: w.nextControl,
    })),
    rotationTargets: p.rotationTargets.map((t) => ({
      rotation: deg(t.rotationRad),
      waypointRelativePos: t.waypointRelativePos,
    })),
    constraintZones: p.constraintZones.map((z) => ({
      minWaypointRelativePos: z.minWaypointRelativePos,
      maxWaypointRelativePos: z.maxWaypointRelativePos,
      constraints: constraintsToJson(z.constraints),
    })),
    pointTowardsZones: p.pointTowardsZones.map((z) => ({
      minWaypointRelativePos: z.minWaypointRelativePos,
      maxWaypointRelativePos: z.maxWaypointRelativePos,
      name: z.name,
      fieldPosition: z.fieldPosition,
      rotationOffset: deg(z.rotationOffsetRad),
    })),
    eventMarkers: p.eventMarkers.map((m) => ({
      name: m.name,
      waypointRelativePos: m.waypointRelativePos,
      endWaypointRelativePos: m.endWaypointRelativePos,
    })),
    globalConstraints: constraintsToJson(p.globalConstraints),
    goalEndState: { velocity: p.goalEndState.velocityMPS, rotation: deg(p.goalEndState.rotationRad) },
    idealStartingState: { velocity: p.idealStartingState.velocityMPS, rotation: deg(p.idealStartingState.rotationRad) },
    reversed: p.reversed,
    folder: null,
    useDefaultConstraints: false,
  };
  return JSON.stringify(root, null, 2);
}

/** One `.ghostauto` state, as the fork's toJson writes it (moduleStates are never written here). */
interface GhostState {
  t: number;
  x: number;
  y: number;
  rotation: number;
  vx: number;
  vy: number;
  omega: number;
}

/** The drives a `.ghostauto`'s `holonomic` flag can state. */
type Drive = 'holonomic' | 'differential';

/** Swerve rows: every sample row is an object carrying vx and vy. */
function swerveRows(trajObj: { sampleType?: unknown; samples?: unknown }): unknown[] | undefined {
  const rows = asArray(trajObj.samples);
  if (!rows || rows.length === 0) return undefined;
  return rows.every((row) => {
    const rec = asRecord(row);
    return rec !== undefined && 'vx' in rec && 'vy' in rec;
  })
    ? rows
    : undefined;
}

/**
 * The drive a Choreo file states, read from `editable.raw` the way
 * `exportTraj` reads it: a declared `trajectory.sampleType` decides; with
 * none (the shape of version 0 and "v2025.0.0" exports) the rows do — every
 * row carrying vl/vr makes it a differential file, every row carrying vx/vy a
 * Swerve one. Undefined when the trajectory is not a Choreo file, or when its
 * rows state neither. `vy === 0` is never consulted: a Swerve file may drive
 * straight, and that is not a differential drive.
 */
function choreoDrive(traj: Trajectory): Drive | undefined {
  const e = traj.editable;
  if (e?.kind !== 'choreo' || !e.raw || typeof e.raw !== 'object') return undefined;
  const trajObj = asRecord((e.raw as { trajectory?: unknown }).trajectory);
  if (!trajObj) return undefined;
  if (trajObj.sampleType === DIFFERENTIAL) return 'differential';
  if (trajObj.sampleType === SWERVE) return 'holonomic';
  if (differentialRows(trajObj)) return 'differential';
  return swerveRows(trajObj) ? 'holonomic' : undefined;
}

/**
 * The drive the `.ghostauto` is written for (#480). An explicit
 * `Trajectory.holonomic` (an applied profile, a differential `.traj` from
 * `parseTraj`, or a `.ghostauto` that stated it) and the Choreo file it came
 * from must agree; two explicit statements that disagree are refused rather
 * than settled by preference — nothing in the exporter can say which one is
 * the robot. Undefined = unknown, which keeps the format's own default
 * (holonomic), as it always was written.
 */
function ghostAutoDrive(traj: Trajectory): Drive | undefined {
  const explicit: Drive | undefined =
    typeof traj.holonomic === 'boolean' ? (traj.holonomic ? 'holonomic' : 'differential') : undefined;
  const original = choreoDrive(traj);
  if (explicit !== undefined && original !== undefined && explicit !== original) {
    const said = (drive: Drive): string => (drive === 'holonomic' ? 'holonomic (Swerve)' : 'differential');
    throw new Error(
      `"${traj.name}" states two different drives: the applied profile says ${said(explicit)} while its Choreo file says ${said(original)}. ` +
        'The .ghostauto "holonomic" flag cannot be written truthfully for either — export the original trajectory or correct the profile first',
    );
  }
  return explicit ?? original;
}

/**
 * `.ghostauto` states of a differential Choreo file.
 *
 * The fork's states carry `fieldSpeeds` — chassis speeds in the field frame
 * (lib/auto/ghost_auto.dart), whatever `holonomic` says. Since #485 the
 * unified model's `vx`/`vy` are already field-frame velocity for differential
 * Choreo imports too, so they are written directly (`s.vx`, `s.vy`) — never
 * rotated a second time, and needing no `editable.raw` original rows (#480
 * no-snapshot / `< 2` waypoints trajectories, after session roundtrip too).
 *
 * An edited copy is refused: Choreo mediation edits (`reparameterize` →
 * `remapChoreoGeometry`) remap `x`, `y` and `heading` onto the edited
 * waypoints while keeping pre-edit `vx`/`vy` unchanged, so memory velocities
 * no longer describe the edited motion. A mirror or alliance flip transforms
 * `vx`/`vy` (and `vy`/`heading`/`omega`) consistently with the poses, so
 * non-edited transformed copies export truthfully. `exportTraj` stays
 * stricter (`assertStillOriginalRows`) because `.traj` writes `vl`/`vr` rows.
 */
function differentialGhostStates(traj: Trajectory): GhostState[] {
  if (traj.edited === true) {
    throw new Error(
      `"${traj.name}" is a differential-drive Choreo trajectory whose samples no longer match the original file rows ` +
        '(poses and headings remapped onto edited waypoints with pre-edit velocities kept). ' +
        'It was edited after import: Choreo mediation edits do not recompute chassis velocities, ' +
        'so the edited trajectory cannot be exported truthfully to .ghostauto. Reset to the original before exporting, or redo the edit in Choreo.',
    );
  }
  return traj.samples.map((s) => ({
    t: s.t,
    x: s.x,
    y: s.y,
    rotation: s.heading,
    vx: s.vx,
    vy: s.vy,
    omega: s.omega,
  }));
}

/** Export a derived `.ghostauto` (Team 103 fork schema). */
export function exportGhostAuto(traj: Trajectory): string {
  const drive = ghostAutoDrive(traj);
  const differential = drive === 'differential';
  const choreoDifferential = differential && (traj.source === 'choreo-traj' || traj.editable?.kind === 'choreo');
  const states = choreoDifferential
    ? differentialGhostStates(traj)
    : traj.samples.map((s) => ({
        t: s.t,
        x: s.x,
        y: s.y,
        rotation: s.heading,
        vx: s.vx,
        vy: s.vy,
        omega: s.omega,
      }));
  const root: Record<string, unknown> = {
    version: '1.0',
    name: adjustedName(traj.name),
    teamName: traj.teamName,
    bumperSize: { width: traj.geometry.lengthM, height: traj.geometry.widthM },
    bumperOffset: { x: traj.geometry.offsetX ?? 0, y: traj.geometry.offsetY ?? 0 },
    holonomic: !differential,
    // Module locations are Swerve modules; a differential drive has none.
    moduleLocations: differential ? [] : traj.moduleLocations.map((m) => ({ x: m.x, y: m.y })),
    states,
  };
  return JSON.stringify(root, null, 2);
}

/**
 * The sample rows of a differential Choreo file, or undefined when the file is
 * not differential.
 *
 * The drive is read the way `parsers/traj.ts` reads it: a declared
 * `trajectory.sampleType` decides; with none (the shape of version 0 and
 * "v2025.0.0" exports) the rows themselves say — every row carrying vl/vr
 * makes it a differential file. Anything else falls through to the Swerve
 * path, as it always did.
 */
function differentialRows(trajObj: { sampleType?: unknown; samples?: unknown }): unknown[] | undefined {
  if (trajObj.sampleType === DIFFERENTIAL) return asArray(trajObj.samples) ?? [];
  if (trajObj.sampleType === SWERVE) return undefined;
  const rows = asArray(trajObj.samples);
  if (!rows || rows.length === 0) return undefined;
  return rows.every((row) => {
    const rec = asRecord(row);
    return rec !== undefined && 'vl' in rec && 'vr' in rec;
  })
    ? rows
    : undefined;
}

/** The state of a differential row that the export stands behind — all the parser will read back. */
interface DifferentialSourceRow {
  t: number;
  x: number;
  y: number;
  heading: number;
  vl: number;
  vr: number;
  omega: number;
}

/**
 * The original rows, each checked to carry what the export will have to
 * stand behind. The parser vetted them on the way in, but `editable.raw` also
 * comes back from saved sessions, so the rows are read as untrusted again.
 */
function requireUsableRows(traj: Trajectory, rows: readonly unknown[]): DifferentialSourceRow[] {
  const name = `"${traj.name}" is a differential-drive Choreo trajectory`;
  const unusable = (detail: string): Error =>
    new Error(
      `${name} whose original sample row ${detail} — the true vl/vr exist only in that row, ` +
        'so nothing can be written without inventing them',
    );
  if (rows.length === 0) {
    throw new Error(
      `${name} whose original sample rows are missing — the true vl/vr exist only in those rows, ` +
        'so the export is refused instead of writing vx/vy or invented wheel speeds',
    );
  }
  return rows.map((row, index) => {
    const rec = asRecord(row);
    if (!rec) throw unusable(`${sampleRef(index)} is unusable: expected an object, got ${describeValue(row)}`);
    const field = (key: keyof DifferentialSourceRow): number => {
      const value = rec[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      throw unusable(`${sampleRef(index)} is unusable: field "${key}" — expected a finite number, got ${describeValue(value)}`);
    };
    return {
      t: field('t'),
      x: field('x'),
      y: field('y'),
      heading: field('heading'),
      vl: field('vl'),
      vr: field('vr'),
      omega: field('omega'),
    };
  });
}

/**
 * Refuse the export unless every in-memory sample still is what the parser
 * made of the corresponding original row: same time, pose and ω, and the
 * field-frame velocity derived from the row's wheel-speed mean and heading
 * (#485).
 *
 * This is the whole losslessness argument for a differential export. The
 * wheel speeds are never rebuilt — not from vx/vy/ω and differentialTrackWidth
 * (the file may state no track width, and a derived pair would be the
 * exporter's word against the file's), and not for a changed trajectory: a
 * mediation edit remaps the poses onto the edited waypoints while keeping the
 * original timing and chassis speed, so the original vl/vr no longer describe
 * the edited path, and PathBlender does not run Choreo's optimizer to find
 * the pair that would. A mirror or an alliance flip is the same problem with
 * a different cause — the copy turns the other way or sits on the other wall
 * while the rows it carries are still the originals.
 */
function assertStillOriginalRows(traj: Trajectory, rows: readonly DifferentialSourceRow[]): void {
  const name = `"${traj.name}" is a differential-drive Choreo trajectory`;
  const reason = traj.edited
    ? "It was edited after import: the geometry was remapped onto the edited waypoints with the original timing, and PathBlender does not run Choreo's optimizer, " +
      'so the original vl/vr no longer describe the edited path. Reset to the original before exporting, or redo the edit in Choreo.'
    : 'Its samples were mirrored, alliance-flipped or otherwise transformed after import, and the true vl/vr of such a copy cannot be derived from the file rows. ' +
      'Export the original trajectory instead.';
  const mismatch = (detail: string): never => {
    throw new Error(`${name} whose samples no longer match the original file rows (${detail}). ${reason}`);
  };

  if (traj.samples.length !== rows.length) {
    mismatch(`the file has ${rows.length} sample rows, the trajectory has ${traj.samples.length}`);
  }
  for (const [index, row] of rows.entries()) {
    const sample = traj.samples[index] as Trajectory['samples'][number];
    // The parser's own expression for a differential row's field velocity —
    // same operands, same operations (including −0 → 0), bit-for-bit on a
    // pristine sample.
    const meanWheelSpeed = (row.vl + row.vr) / 2;
    const fieldVx = meanWheelSpeed * Math.cos(row.heading);
    const fieldVy = meanWheelSpeed * Math.sin(row.heading);
    const differs = (field: string, same: boolean): string | undefined => (same ? undefined : field);
    const field =
      differs('t', sample.t === row.t) ??
      differs('x', sample.x === row.x) ??
      differs('y', sample.y === row.y) ??
      differs('heading', sample.heading === row.heading) ??
      differs('omega', sample.omega === row.omega) ??
      differs('vx', sample.vx === (fieldVx === 0 ? 0 : fieldVx)) ??
      differs('vy', sample.vy === (fieldVy === 0 ? 0 : fieldVy));
    if (field !== undefined) mismatch(`${sampleRef(index)}: ${field} differs`);
  }
}

/** Export a derived Choreo `.traj` — Choreo sources only (needs the original
 *  file structure to stay GUI-openable).
 *
 *  Swerve samples are written from the unified model; dynamics ax/ay/alpha
 *  are rebuilt by numerical differentiation over the real sample spacing;
 *  fx/fy are omitted (0).
 *
 *  Differential samples (#474) are the file's own rows, verbatim — wheel
 *  speeds vl/vr and wheel accelerations al/ar/alpha/forces exactly as stated,
 *  never vx/vy. They are written only while the in-memory samples still are
 *  those rows (see `assertStillOriginalRows`); an edited, mirrored or
 *  alliance-flipped trajectory is refused with the reason, because no true
 *  left/right wheel speeds exist for it here. */
export function exportTraj(traj: Trajectory): string {
  const e = traj.editable;
  if (e?.kind !== 'choreo' || !e.raw || typeof e.raw !== 'object') {
    throw new Error(`"${traj.name}" is not a Choreo trajectory; export as .path or .ghostauto`);
  }
  const root = structuredClone(e.raw) as {
    snapshot?: { waypoints?: unknown };
    trajectory?: { waypoints?: unknown; samples?: unknown; sampleType?: unknown };
    events?: unknown;
  };
  if (root.snapshot) root.snapshot.waypoints = e.waypoints;
  if (root.trajectory) {
    root.trajectory.waypoints = e.splits;
    const differential = differentialRows(root.trajectory);
    if (differential) {
      // Verbatim: the cloned rows are left exactly as the file stated them.
      assertStillOriginalRows(traj, requireUsableRows(traj, differential));
    } else {
      root.trajectory.samples = traj.samples.map((s, i, arr) => {
        const prev = arr[i - 1];
        const dt = prev && s.t > prev.t ? s.t - prev.t : 0.02;
        const ax = prev ? (s.vx - prev.vx) / dt : 0;
        const ay = prev ? (s.vy - prev.vy) / dt : 0;
        const alpha = prev ? (s.omega - prev.omega) / dt : 0;
        return { t: s.t, x: s.x, y: s.y, heading: s.heading, vx: s.vx, vy: s.vy, omega: s.omega, ax, ay, alpha };
      });
    }
  }
  return JSON.stringify(root, null, 2);
}
