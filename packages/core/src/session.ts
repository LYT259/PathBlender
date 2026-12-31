/**
 * Session layer: trajectories on the unified autonomous clock.
 * Global t=0 is the start of the autonomous period; each robot may carry a
 * start delay (what-if adjustment that never mutates the parsed file).
 */

import type { Alliance, Pose2d, RobotGeometry, Trajectory, TrajectorySample } from './types';
import { sampleTrajectory } from './math';
import { TIMING_SOURCE_VALUES } from './types';
import { FIELDS, makeCustomField } from './field';
import type { RobotProfile } from './parsers/robot-profile';
import { resolveSequence, sampleSequenceState, type AutoSequence } from './auto-sequence';

export interface SessionRouteOption {
  id: string;
  relPath: string;
  trajectory: Trajectory;
}

export interface SessionProfileOption {
  id: string;
  relPath: string;
  profile: RobotProfile;
}

export interface SessionTrajectory {
  trajectory: Trajectory;
  /** Seconds after auto start when this robot begins moving. */
  startDelayS: number;
  /** UI display color; persisted in session files. */
  color: string;
  visible: boolean;
  /** Selected route inside this team's alternatives; older sessions may lack them. */
  routeId?: string;
  /**
   * This team's route/sequence is mirrored between the left/right trench
   * sides (user-approved per-team mirror, 2026-10-05). Stored on the slot,
   * applied in the alliance view derivation — the imported samples stay
   * untouched and the flag is an involution. New routes added to the team
   * inherit it because every view path reads the slot flag.
   */
  mirrored?: boolean;
  /**
   * The team's own alliance (red book #14/§6.1): `red` marks an opponent
   * team whose file was authored from the red wall — the import layer
   * normalized its geometry into the blue world frame, and this flag drives
   * teammates/opponents classification, display color and start-zone
   * judging. Undefined = unset ≡ blue (legacy sessions; display then
   * follows the session view exactly as before). Orthogonal to the global
   * view switch: never read by the frame derivation.
   */
  teamAlliance?: Alliance;
  /** Alternatives belong to this team slot, including after save/restore. */
  routeOptions?: SessionRouteOption[];
  profileOptions?: SessionProfileOption[];
  /** Explicitly applied configuration, retained when switching routes. */
  profileId?: string;
  /**
   * Multi-segment composition (red book v1.38): the robot plays these routes
   * in order, with the first segment's wait acting as the start delay.
   * Absent = legacy single-route behavior with `startDelayS`. When present,
   * `startDelayS` mirrors the first segment's wait (kept in sync on write,
   * re-synced on session load) so consumers can keep reading either field.
   */
  sequence?: AutoSequence;
}

/** Muted gold, violet, and sage for the first three team slots; later slots retain the legacy ghost palette. */
export const SESSION_COLORS = [
  '#C5A16A', '#A28CBA', '#8FA482', '#FF9100', '#E040FB',
  '#00E676', '#FF5252', '#40C4FF', '#FFD740', '#7C4DFF',
];

/**
 * First three defaults before the muted palette (2026-10-05), remapped on
 * session read: restored sessions then match freshly assigned colors, and
 * the colorblind remap recognizes them again (the old values left the
 * default palette, so it passed them through untouched). Matching is by
 * value, not slot — a robot that joined as slot 3 keeps its slot-3 hue. A
 * custom color that happened to equal a former default is remapped too:
 * session files cannot distinguish the two (the same limitation the
 * colorblind remap already documents). Matching tolerates case — the
 * serializer always writes uppercase, hand-edited files may not.
 */
const LEGACY_DEFAULT_COLORS: Record<string, string> = {
  '#FF6EC7': '#C5A16A',
  '#00E5FF': '#A28CBA',
  '#AAFF00': '#8FA482',
};

/**
 * Colorblind-safe palette (Okabe-Ito, the canonical CVD-safe set) for the
 * settings toggle (§7.3-3 trigger track, landed 2026-10-04). Eight colors;
 * palette indices ≥8 wrap onto 0–1, so a 9–10 robot session shares two
 * colors while enabled — toggling back restores the wrapped slots to the
 * slot they wrapped onto (documented lossy round trip, harmless in the
 * 6-robot match case the toggle targets). Remap only touches default-
 * palette colors: custom/user colors pass through untouched.
 */
export const COLORBLIND_COLORS = [
  '#0072B2', '#E69F00', '#009E73', '#CC79A7',
  '#56B4E9', '#D55E00', '#F0E442', '#882255',
];

export function remapColorblind(color: string, enabled: boolean): string {
  const from = enabled ? SESSION_COLORS : COLORBLIND_COLORS;
  const to = enabled ? COLORBLIND_COLORS : SESSION_COLORS;
  const i = from.indexOf(color);
  return i >= 0 ? (to[i % to.length] as string) : color;
}

export function makeSession(traj: Trajectory, colorIndex = 0): SessionTrajectory {
  return {
    trajectory: traj,
    startDelayS: 0,
    color: SESSION_COLORS[colorIndex % SESSION_COLORS.length] as string,
    visible: true,
  };
}

/**
 * The start delay a legacy robot (no composition) replays with. The load
 * boundary refuses an illegal file value (#476), so this only guards an
 * abnormal in-memory robot — the same defensive read `resolveSequence`
 * applies to segment waits: the illegal value never reaches the clock as
 * NaN, a string or an early start. The object itself is not rewritten.
 */
function legacyStartDelayS(st: SessionTrajectory): number {
  const delay: unknown = st.startDelayS;
  return typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : 0;
}

/**
 * Robot pose on the global clock: parked at the first state before its
 * start delay, clamped to the last state after the trajectory ends. A
 * composed robot samples through its sequence — parked (zero velocity) at
 * the previous segment's end during waits, never interpolated across a
 * gap between segments.
 */
export function samplePoseAt(st: SessionTrajectory, globalT: number): Pose2d {
  if (st.sequence) {
    const s = sampleSequenceState(st, globalT);
    if (s) return { x: s.x, y: s.y, heading: s.heading };
  }
  const s = sampleTrajectory(st.trajectory.samples, globalT - legacyStartDelayS(st), st.trajectory.gaps);
  if (!s) return { x: 0, y: 0, heading: 0 };
  return { x: s.x, y: s.y, heading: s.heading };
}

/**
 * Full interpolated state (pose + velocities) on the global clock —
 * same clamping semantics as samplePoseAt. The MK5i wheel-steering
 * rendering needs each robot's vx/vy/ω, not just the pose. Returns
 * undefined for legacy trajectories with no samples. Waiting/parked states of a composed
 * robot report zero velocity.
 */
export function sampleStateAt(st: SessionTrajectory, globalT: number): TrajectorySample | undefined {
  if (st.sequence) {
    return sampleSequenceState(st, globalT)
      ?? sampleTrajectory(st.trajectory.samples, globalT - legacyStartDelayS(st), st.trajectory.gaps);
  }
  return sampleTrajectory(st.trajectory.samples, globalT - legacyStartDelayS(st), st.trajectory.gaps);
}

export function activeStartT(st: SessionTrajectory): number {
  const resolved = resolveSequence(st);
  if (resolved) return resolved[0]?.startS ?? 0;
  return legacyStartDelayS(st);
}

export function activeEndT(st: SessionTrajectory): number {
  const resolved = resolveSequence(st);
  if (resolved) return resolved[resolved.length - 1]?.endS ?? 0;
  return legacyStartDelayS(st) + st.trajectory.durationS;
}

export function sessionDuration(sts: readonly SessionTrajectory[]): number {
  return sts.reduce((m, st) => Math.max(m, activeEndT(st)), 0);
}

/**
 * An explicitly EMPTY arrangement — the user removed every leg (or opened
 * the composer and committed nothing). Such a robot has nothing to show and
 * no honest position on the field: it is not "parked at its route's start",
 * it is not running an auto at all. Renderers and the collision check skip
 * it; the robot list keeps the row so the arrangement stays editable.
 * A legacy robot (no `sequence`) is NOT empty — it plays its own route.
 */
export function hasEmptyArrangement(st: SessionTrajectory): boolean {
  return st.sequence !== undefined && st.sequence.segments.length === 0;
}

export function sessionGeometry(st: SessionTrajectory): RobotGeometry {
  return st.trajectory.geometry;
}

/* ------------------------------------------------------------------ */
/* Session file (v1): self-contained — stores unified samples so the   */
/* file restores without the original path files.                      */
/* ------------------------------------------------------------------ */

/** Marker written into every new session file. */
const APP_MARKER = 'pathblender';
/**
 * Marker of sessions saved before the 2026-10-03 rename; still accepted on
 * read so files already on disk keep opening (naming-is-contract).
 */
const LEGACY_APP_MARKER = 'ghpathblender';

export const SESSION_TOLERANCE_MAX_S = 1;

export type SessionFieldVariant = 'welded' | 'andymark';

export interface SessionCheckConditions {
  /** Finite start tolerance in seconds, from 0 through SESSION_TOLERANCE_MAX_S. */
  toleranceS: number;
  /** AndyMark is restored only when the session field carries that variant. */
  fieldVariant: SessionFieldVariant;
}

export type SessionCheckIssue =
  | 'checks-missing'
  | 'checks-invalid'
  | 'tolerance-missing'
  | 'tolerance-invalid'
  | 'field-variant-missing'
  | 'field-variant-invalid'
  | 'field-variant-not-applicable';

export interface SessionCheckState extends SessionCheckConditions {
  /** Machine-readable missing/invalid/fallback signals for the restore UI. */
  issues: SessionCheckIssue[];
}

export interface SessionFileV1 {
  app: typeof APP_MARKER;
  version: 1;
  fieldId: string;
  /** Custom-field calibration, present only for user-imported fields. */
  field?: {
    name?: string;
    lengthM: number;
    widthM: number;
    ppm: number;
    marginM: number;
    pixelWidth: number;
    pixelHeight: number;
    aprilTags?: import('./april-tags').AprilTag[];
  };
  savedAt: string;
  checks?: SessionCheckConditions;
  robots: Array<{
    /** Stable trajectory id, kept across save/load (v1.6+); older files lack it. */
    id?: string;
    name: string;
    teamName: string;
    /** Optional since v1.4; older session files simply lack it. */
    teamNumber?: string;
    displayName?: string;
    source: Trajectory['source'];
    alliance: Trajectory['alliance'];
    /**
     * Seconds after auto start when the robot begins moving. A composed
     * robot's value mirrors its first wait (re-synced on load); a legacy
     * robot's value is validated on read — explicitly illegal refuses the
     * load by name, missing (pre-field files) means no delay.
     */
    startDelayS: number;
    color: string;
    visible: boolean;
    /** Route-library id when the robot's current route came from the library. */
    routeId?: string;
    /** Per-team left/right mirror (optional since 2026-10-05; absent = off). */
    mirrored?: boolean;
    /** Team's own alliance (red book #14; absent = unset ≡ blue). */
    teamAlliance?: Alliance;
    routeOptions?: SessionRouteOption[];
    profileOptions?: SessionProfileOption[];
    profileId?: string;
    geometry: RobotGeometry;
    geometrySource: Trajectory['geometrySource'];
    moduleLocations: Trajectory['moduleLocations'];
    events: Trajectory['events'];
    /** Non-fatal warnings; absent on sessions saved before #431. */
    warnings?: Trajectory['warnings'];
    /** Uncovered spans (wpilog imports; absent on older files). */
    gaps?: Trajectory['gaps'];
    samples: Trajectory['samples'];
    /** Robot mass when known from a profile/file; optional since v1.7 files. */
    massKG?: Trajectory['massKG'];
    /** Drive mode when known from a profile; optional since v1.7 files. */
    holonomic?: Trajectory['holonomic'];
    /**
     * Timing provenance (added 2026-11-07, still v1: optional so every
     * session file saved before it keeps opening unchanged).
     */
    timingSource?: Trajectory['timingSource'];
    /** Editable source data (v1.4 §6.3); absent when not editable. */
    editable?: Trajectory['editable'];
    edited?: boolean;
    original?: Trajectory['original'];
    /**
     * Multi-segment composition (added 2026-10-04, still v1: optional so
     * every session file saved before it keeps opening unchanged).
     */
    sequence?: AutoSequence;
  }>;
}

/**
 * Output shaping for `serializeSession`. Both options default to what the
 * shareable `.pb` file has always been, so existing callers are unchanged.
 */
export interface SessionSerializeOptions {
  /** Two-space indent (the shipped-file shape) or compact text. */
  pretty?: boolean;
  /** Check conditions shared by manual saves, autosaves and package entries. */
  checkConditions?: SessionCheckConditions;
  /** Leave a robot's route library out — the autosave slot uses this for
   * libraries the restore path regenerates anyway, and as a quota fallback. */
  omitRouteOptions?: (st: SessionTrajectory) => boolean;
}

export function serializeSession(
  sts: readonly SessionTrajectory[],
  fieldId: string,
  field?: import('./field').FieldPackage,
  options: SessionSerializeOptions = {},
): string {
  const pretty = options.pretty !== false;
  const file: SessionFileV1 = {
    app: APP_MARKER,
    version: 1,
    fieldId,
    field:
      field && field.image
        ? {
            name: field.name,
            lengthM: field.lengthM,
            widthM: field.widthM,
            ppm: field.image.ppm,
            marginM: field.image.marginM,
            pixelWidth: field.image.pixelWidth,
            pixelHeight: field.image.pixelHeight,
            aprilTags: field.aprilTags,
          }
        : undefined,
    savedAt: new Date().toISOString(),
    checks: options.checkConditions
      ? {
          toleranceS: options.checkConditions.toleranceS,
          fieldVariant: options.checkConditions.fieldVariant,
        }
      : undefined,
    robots: sts.map((st) => ({
      id: st.trajectory.id,
      name: st.trajectory.name,
      teamName: st.trajectory.teamName,
      teamNumber: st.trajectory.teamNumber,
      displayName: st.trajectory.displayName,
      source: st.trajectory.source,
      alliance: st.trajectory.alliance,
      // The sequence's first wait is the start delay; write both so files
      // stay self-consistent even if a consumer only ever reads one field.
      startDelayS: st.sequence && st.sequence.segments.length > 0
        ? Math.max(0, st.sequence.segments[0]!.waitBeforeS)
        : st.startDelayS,
      color: st.color,
      visible: st.visible,
      routeId: st.routeId,
      mirrored: st.mirrored === true ? true : undefined,
      teamAlliance: st.teamAlliance,
      // `undefined` drops the key from the JSON entirely.
      routeOptions: options.omitRouteOptions?.(st) ? undefined : st.routeOptions,
      profileOptions: st.profileOptions,
      profileId: st.profileId,
      sequence: st.sequence,
      geometry: st.trajectory.geometry,
      geometrySource: st.trajectory.geometrySource,
      moduleLocations: st.trajectory.moduleLocations,
      events: st.trajectory.events,
      warnings: st.trajectory.warnings,
      gaps: st.trajectory.gaps,
      samples: st.trajectory.samples,
      massKG: st.trajectory.massKG,
      holonomic: st.trajectory.holonomic,
      timingSource: st.trajectory.timingSource,
      editable: st.trajectory.editable,
      edited: st.trajectory.edited,
      original: st.trajectory.original,
    })),
  };
  return JSON.stringify(file, null, pretty ? 2 : 0);
}

export function deserializeSession(text: string): {
  fieldId: string;
  field?: import('./field').FieldPackage;
  robots: SessionTrajectory[];
  checks: SessionCheckState;
} {
  const root = JSON.parse(text) as Record<string, unknown>;
  if ((root.app !== APP_MARKER && root.app !== LEGACY_APP_MARKER) || root.version !== 1) {
    throw new Error('not a PathBlender session file');
  }
  const v = root as unknown as SessionFileV1;
  const customField = v.field
    ? makeCustomField({
        name: v.field.name,
        lengthM: v.field.lengthM,
        widthM: v.field.widthM,
        ppm: v.field.ppm,
        marginM: v.field.marginM,
        pixelWidth: v.field.pixelWidth,
        pixelHeight: v.field.pixelHeight,
        aprilTags: v.field.aprilTags,
      })
    : undefined;
  const robots = v.robots.map((r, index) => {
    const sequence = readSequence(r.sequence);
    const traj: Trajectory = {
      id: r.id ?? crypto.randomUUID(),
      name: r.name,
      teamName: r.teamName,
      teamNumber: r.teamNumber ?? '',
      displayName: typeof r.displayName === 'string' ? r.displayName : undefined,
      source: r.source,
      alliance: r.alliance,
      samples: r.samples,
      durationS:
        r.samples.length === 0
          ? 0
          : (r.samples[r.samples.length - 1] as Trajectory['samples'][number]).t,
      geometry: r.geometry,
      geometrySource: r.geometrySource,
      moduleLocations: r.moduleLocations,
      events: r.events,
      gaps: readGaps(r.gaps),
      warnings: readWarnings(r.warnings),
      massKG: typeof r.massKG === 'number' && Number.isFinite(r.massKG) ? r.massKG : undefined,
      holonomic: typeof r.holonomic === 'boolean' ? r.holonomic : undefined,
      timingSource: readTimingSource(r.timingSource),
      editable: readEditable(r.editable),
      edited: r.edited,
      original: readOriginal(r.original),
    };
    return {
      trajectory: traj,
      // A composition owns the start delay (its first wait, re-synced here);
      // a legacy robot's delay is the file's own value, validated on read.
      startDelayS: sequence ? Math.max(0, sequence.segments[0]?.waitBeforeS ?? 0) : readStartDelayS(r.startDelayS, index),
      color: typeof r.color === 'string' ? (LEGACY_DEFAULT_COLORS[r.color.toUpperCase()] ?? r.color) : r.color,
      visible: r.visible,
      routeId: r.routeId,
      mirrored: r.mirrored === true ? true : undefined,
      teamAlliance: r.teamAlliance === 'red' || r.teamAlliance === 'blue' ? r.teamAlliance : undefined,
      routeOptions: readRouteOptions(r.routeOptions),
      profileOptions: readProfileOptions(r.profileOptions),
      profileId: typeof r.profileId === 'string' ? r.profileId : undefined,
      sequence,
    } satisfies SessionTrajectory;
  });
  return { fieldId: v.fieldId, field: customField, robots, checks: readCheckConditions(v.checks, v.fieldId) };
}

function readCheckConditions(value: unknown, fieldId: string): SessionCheckState {
  if (value === undefined) {
    return { toleranceS: 0, fieldVariant: 'welded', issues: ['checks-missing'] };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { toleranceS: 0, fieldVariant: 'welded', issues: ['checks-invalid'] };
  }

  const raw = value as Record<string, unknown>;
  const issues: SessionCheckIssue[] = [];
  let toleranceS = 0;
  let fieldVariant: SessionFieldVariant = 'welded';

  if (raw.toleranceS === undefined) {
    issues.push('tolerance-missing');
  } else if (typeof raw.toleranceS === 'number' && Number.isFinite(raw.toleranceS) &&
    raw.toleranceS >= 0 && raw.toleranceS <= SESSION_TOLERANCE_MAX_S) {
    toleranceS = raw.toleranceS;
  } else {
    issues.push('tolerance-invalid');
  }

  if (raw.fieldVariant === undefined) {
    issues.push('field-variant-missing');
  } else if (raw.fieldVariant !== 'welded' && raw.fieldVariant !== 'andymark') {
    issues.push('field-variant-invalid');
  } else if (raw.fieldVariant === 'andymark' &&
    !FIELDS.find((field) => field.id === fieldId)?.aprilTagsAndyMark) {
    issues.push('field-variant-not-applicable');
  } else {
    fieldVariant = raw.fieldVariant;
  }

  return { toleranceS, fieldVariant, issues };
}

function validGeometry(value: RobotGeometry | undefined): boolean {
  return !!value && Number.isFinite(value.lengthM) && value.lengthM > 0 &&
    Number.isFinite(value.widthM) && value.widthM > 0 &&
    Number.isFinite(value.offsetX) && Number.isFinite(value.offsetY);
}

const SESSION_WARNING_LIMIT = 64;
const SESSION_WARNING_TEXT_LIMIT = 500;

function readWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const warnings: string[] = [];
  for (const candidate of value) {
    if (typeof candidate !== 'string') continue;
    const text = candidate
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
      .trim();
    if (!text) continue;
    const bounded = Array.from(text).slice(0, SESSION_WARNING_TEXT_LIMIT).join('');
    if (!warnings.includes(bounded)) warnings.push(bounded);
    if (warnings.length === SESSION_WARNING_LIMIT) break;
  }
  return warnings;
}

function readParsedPath<T extends { parseWarnings: string[] }>(path: T): T {
  return { ...path, parseWarnings: readWarnings(path.parseWarnings) };
}

function readEditable(value: Trajectory['editable']): Trajectory['editable'] {
  if (!value || typeof value !== 'object') return undefined;
  if (value.kind === 'pathplanner' && value.path && typeof value.path === 'object') {
    return { ...value, path: readParsedPath(value.path) };
  }
  if (value.kind === 'pathplanner-auto' && value.auto && typeof value.auto === 'object' &&
    value.auto.paths && typeof value.auto.paths === 'object') {
    return {
      ...value,
      auto: {
        ...value.auto,
        commandWarnings: readWarnings(value.auto.commandWarnings),
        paths: Object.fromEntries(Object.entries(value.auto.paths).map(([name, path]) => [
          name,
          readParsedPath(path),
        ])),
      },
    };
  }
  return value;
}

function readOriginal(value: Trajectory['original']): Trajectory['original'] {
  if (!value || typeof value !== 'object') return undefined;
  return {
    ...value,
    editable: readEditable(value.editable) ?? value.editable,
    warnings: readWarnings(value.warnings),
    timingSource: readTimingSource(value.timingSource),
  };
}

function readStoredTrajectory(trajectory: Trajectory): Trajectory {
  return {
    ...trajectory,
    warnings: readWarnings(trajectory.warnings),
    timingSource: readTimingSource(trajectory.timingSource),
    editable: readEditable(trajectory.editable),
    original: readOriginal(trajectory.original),
    regenFrom: trajectory.regenFrom
      ? { ...trajectory.regenFrom, path: readParsedPath(trajectory.regenFrom.path) }
      : undefined,
  };
}

/**
 * Session files are external input: a timingSource outside the four-state
 * vocabulary drops to undefined (unknown) rather than crashing the load or
 * reaching the UI as an invented state — same self-healing stance as gaps.
 */
function readTimingSource(value: Trajectory['timingSource']): Trajectory['timingSource'] {
  return typeof value === 'string' && (TIMING_SOURCE_VALUES as readonly string[]).includes(value)
    ? (value as Trajectory['timingSource'])
    : undefined;
}

/**
 * Gaps are optional and self-heal: entries that are not finite, positively
 * spanned (endT > startT) or of a known kind are dropped individually
 * rather than bricking the session — a missing gap only re-enables
 * interpolation for that one span. Span-position/ordering is deliberately
 * not re-validated: an out-of-span gap degrades sampling to a hold, which
 * is the same self-healing behavior, so the check would add nothing.
 */
function readGaps(value: Trajectory['gaps']): Trajectory['gaps'] {
  if (value === undefined || !Array.isArray(value)) return undefined;
  const gaps = value.filter((gap): gap is NonNullable<typeof gap> =>
    !!gap && (gap.kind === 'gap' || gap.kind === 'jump') &&
    Number.isFinite(gap.startT) && Number.isFinite(gap.endT) && gap.endT > gap.startT);
  return gaps.length > 0 ? gaps : undefined;
}

function readSequence(value: AutoSequence | undefined): AutoSequence | undefined {
  if (value === undefined) return undefined;
  const segments = value?.segments;
  if (!Array.isArray(segments)) return undefined;
  if (segments.some((segment) => !segment || typeof segment.id !== 'string' || typeof segment.routeId !== 'string')) {
    throw new Error('invalid auto sequence');
  }
  // Numeric damage self-heals: non-finite or negative waits clamp to zero
  // instead of bricking the whole session file. A damaged playS (partial
  // execution, 2026-10-08) drops back to playing the route whole.
  return {
    segments: segments.map((segment) => ({
      ...segment,
      waitBeforeS: Number.isFinite(segment.waitBeforeS) ? Math.max(0, segment.waitBeforeS) : 0,
      playS: segment.playS !== undefined && Number.isFinite(segment.playS) && segment.playS > 0
        ? segment.playS
        : undefined,
    })),
  };
}

/**
 * Start delay of a robot without a composition, read straight from the
 * session file — external input like any other field (red line 3). An
 * explicitly illegal value (a non-number such as `"abc"`, null, NaN or
 * ±Infinity, a boolean, an object or an array, or a negative number)
 * refuses the whole load by name: it used to pass through and reach the
 * clock as-is, so `"abc"` made the session duration and every pose NaN,
 * `-1` started the robot early and `null` was kept (#476). Unlike a
 * segment wait this value is not clamped silently — the file says
 * something definite and wrong, and the user gets to know which field.
 * Only a missing key stays compatible: the pre-field file format simply
 * has no delay, which is "no delay", not damage.
 */
function readStartDelayS(value: unknown, index: number): number {
  if (value === undefined) return 0;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  throw new Error(
    `invalid start delay: robots[${index}].startDelayS must be a finite number of seconds >= 0, got ${describeRefusedValue(value)}`,
  );
}

/** The refused value for an error message: bounded and typed, never a dump. */
function describeRefusedValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return `${value} (number)`;
  if (typeof value === 'string') {
    const chars = Array.from(value);
    return `${JSON.stringify(chars.slice(0, 32).join(''))}${chars.length > 32 ? '…' : ''} (string)`;
  }
  if (typeof value === 'boolean') return `${value} (boolean)`;
  if (Array.isArray(value)) return 'an array';
  return 'an object';
}

function readRouteOptions(value: SessionRouteOption[] | undefined): SessionRouteOption[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((option) => {
    const t = option?.trajectory;
    return typeof option?.id !== 'string' || typeof option.relPath !== 'string' ||
      !t || !['id', 'name', 'teamName', 'teamNumber'].every((key) => typeof t[key as keyof Trajectory] === 'string') ||
      !['choreo-traj', 'ghostauto', 'pathplanner-path', 'pathplanner-auto', 'wpilog'].includes(t.source) ||
      !['blue', 'red'].includes(t.alliance) || !['file', 'default'].includes(t.geometrySource) ||
      !validGeometry(t.geometry) || !Array.isArray(t.moduleLocations) || t.moduleLocations.some((m) =>
        !m || !Number.isFinite(m.x) || !Number.isFinite(m.y)) ||
      !Array.isArray(t.events) || t.events.some((e) => !e || typeof e.name !== 'string' || !Number.isFinite(e.t)) ||
      !Array.isArray(t.warnings) ||
      !Number.isFinite(t.durationS) || t.durationS < 0 || !Array.isArray(t.samples) ||
      t.samples.length === 0 || t.samples.some((sample, index) => !sample ||
        !['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'].every((key) => Number.isFinite(sample[key as keyof typeof sample])) ||
        (index > 0 && sample.t < t.samples[index - 1]!.t));
  })) throw new Error('invalid team route options');
  // Route-option trajectories ride through the same timing-state and warning
  // hygiene checks as top-level robots.
  return value.map((option) => ({
    ...option,
    trajectory: readStoredTrajectory(option.trajectory),
  }));
}

function readProfileOptions(value: SessionProfileOption[] | undefined): SessionProfileOption[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((option) => typeof option?.id !== 'string' ||
    typeof option.relPath !== 'string' || !option.profile || typeof option.profile.name !== 'string' || !validGeometry(option.profile.geometry) ||
    !Array.isArray(option.profile.moduleLocations) || option.profile.moduleLocations.some((m) =>
      !m || !Number.isFinite(m.x) || !Number.isFinite(m.y)))) throw new Error('invalid team profile options');
  return value;
}
