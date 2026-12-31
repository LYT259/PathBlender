/**
 * PathPlanner .path model + JSON parsing.
 * Format version 2025.0 confirmed from real samples (docs/formats).
 * Angles in the file are degrees; the model converts to radians.
 */

import { asArray, asRecord, num, str } from '../parsers/json';
import { ParseError } from '../parsers/parse-error';
import type { Vec2 } from './geometry';

export interface PathConstraints {
  maxVelocityMPS: number;
  maxAccelerationMPSSq: number;
  maxAngularVelocityRadPS: number;
  maxAngularAccelerationRadPSSq: number;
  nominalVoltage: number;
  unlimited: boolean;
}

export interface Waypoint {
  prevControl: Vec2 | null;
  anchor: Vec2;
  nextControl: Vec2 | null;
}

export interface RotationTarget {
  /** Position along the path in waypoint units (i to i+1 → i…i+1). */
  waypointRelativePos: number;
  rotationRad: number;
}

export interface ConstraintZone {
  minWaypointRelativePos: number;
  maxWaypointRelativePos: number;
  constraints: PathConstraints;
}

export interface PointTowardsZone {
  minWaypointRelativePos: number;
  maxWaypointRelativePos: number;
  name: string;
  fieldPosition: Vec2;
  rotationOffsetRad: number;
}

export interface PathEventMarker {
  /** Outer trigger name (`triggerName` upstream), independent of command names. */
  name: string;
  waypointRelativePos: number;
  endWaypointRelativePos: number | null;
  /** Named command labels inside eventMarkers[].command (depth-first, unique per marker). */
  commandNames?: string[];
  /**
   * True when marker.command carries timing/execution semantics not represented
   * on the path timeline (named commands of unknown duration, unsupported types,
   * nested path motion, empty race, invalid waitTime or nesting beyond 12 levels).
   */
  commandUnresolved?: boolean;
}

/** Stable .path caveat for unknown-duration marker commands (distinct from .auto routine named commands). */
export const EVENT_MARKER_UNKNOWN_DURATION_WARNING =
  'event marker commands run in unknown time — not counted in the timeline';

const MARKER_COMMAND_DEPTH_LIMIT = 12;
const MARKER_WARNING_LIMIT = 16;

function markerText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]+/g, ' ')
    .trim();
  if (!cleaned) return '<unnamed>';
  const chars = Array.from(cleaned);
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : cleaned;
}

/**
 * Inspect a PathPlanner marker `command` tree (CommandUtil at v2025.2.7, MIT).
 * Upstream PathPlannerTrajectory.java L108-121 emits a ScheduleCommandEvent
 * for `marker.command` at `marker.position()`, and EventScheduler runs it
 * CONCURRENTLY with path following (path duration is never extended, and
 * commands still running at path end are cancelled). We therefore never
 * push marker commands/waits/nested paths into sequential driving segments
 * or invent durations: we extract traceable named command labels, flag
 * unresolved timing, and emit bounded, non-sensitive warnings.
 */
function analyzeMarkerCommandTree(
  command: unknown,
  markerName: string,
): { commandNames: string[]; unresolved: boolean; warnings: string[] } {
  const label = markerText(markerName);
  const commandNames: string[] = [];
  const warnings: string[] = [];
  let unresolved = false;

  const warn = (message: string): void => {
    if (warnings.length < MARKER_WARNING_LIMIT && !warnings.includes(message)) {
      warnings.push(message);
    }
  };
  const addNamed = (rawName: unknown): void => {
    const name = str(rawName, '');
    if (name && !commandNames.includes(name)) commandNames.push(name);
    unresolved = true;
  };

  const walk = (node: unknown, depth: number): void => {
    if (depth > MARKER_COMMAND_DEPTH_LIMIT) {
      unresolved = true;
      warn(
        `event marker "${label}" command nesting exceeds the 12-level limit — deeper commands are omitted and their duration is not represented`,
      );
      return;
    }
    const rec = asRecord(node);
    if (!rec) {
      unresolved = true;
      warn(
        `event marker "${label}" has a malformed command entry (expected an object with "type" and "data") — duration is not represented`,
      );
      return;
    }
    const type = str(rec.type, '');
    const dataInvalid = rec.data !== undefined && asRecord(rec.data) === undefined;
    const data = asRecord(rec.data) ?? {};
    if (dataInvalid) {
      unresolved = true;
      warn(
        `event marker "${label}" command type "${markerText(type)}" has malformed data (expected an object) — duration is not represented`,
      );
    }

    switch (type) {
      case 'sequential':
      case 'parallel':
      case 'race':
      case 'deadline':
      case 'group': {
        const rawCommands = data.commands;
        if (rawCommands !== undefined && asArray(rawCommands) === undefined) {
          unresolved = true;
          warn(
            `event marker "${label}" group "${type}" has malformed commands (expected an array) — duration is not represented`,
          );
          return;
        }
        const children = asArray(rawCommands) ?? [];
        if (children.length === 0 && type === 'race') {
          unresolved = true;
          warn(
            `event marker "${label}" contains an empty "race" command group which never finishes under WPILib — duration cannot be assigned`,
          );
          return;
        }
        for (const child of children) walk(child, depth + 1);
        return;
      }
      case 'named': {
        addNamed(data.name);
        return;
      }
      case 'wait': {
        const raw = data.waitTime;
        const expression = asRecord(raw);
        const value = expression ? expression.val : raw;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          unresolved = true;
          warn(
            `event marker "${label}" wait command has invalid or non-numeric waitTime — marker command timing is unresolved`,
          );
        }
        return;
      }
      case 'path': {
        unresolved = true;
        const nestedName = str(data.pathName, '');
        warn(
          `event marker "${label}" command references path "${nestedName ? markerText(nestedName) : '<missing pathName>'}" — nested path motion in an event is not added to the path timeline`,
        );
        return;
      }
      default: {
        unresolved = true;
        warn(
          `event marker "${label}" has unsupported command type "${type ? markerText(type) : '<missing type>'}" — command is not scheduled and its duration is not represented`,
        );
      }
    }
  };

  if (command !== null && command !== undefined) {
    if (!asRecord(command)) {
      unresolved = true;
      warn(`event marker "${label}" command is not an object — ignored and its duration is not represented`);
    } else {
      walk(command, 0);
    }
  }

  return { commandNames, unresolved, warnings };
}

export interface ParsedPath {
  name: string;
  version: string;
  waypoints: Waypoint[];
  rotationTargets: RotationTarget[];
  constraintZones: ConstraintZone[];
  pointTowardsZones: PointTowardsZone[];
  eventMarkers: PathEventMarker[];
  globalConstraints: PathConstraints;
  goalEndState: { velocityMPS: number; rotationRad: number };
  idealStartingState: { velocityMPS: number; rotationRad: number };
  reversed: boolean;
  /** Non-fatal format findings (legacy fields, unknown version) for UI warnings. */
  parseWarnings: string[];
}

/** Type of an untrusted JSON value for a parse error. Never echoes file content. */
function jsonTypeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'number') return Number.isFinite(v) ? 'a finite number' : 'a non-finite number';
  if (typeof v === 'string') return 'a string';
  if (typeof v === 'boolean') return 'a boolean';
  return typeof v === 'object' ? 'an object' : typeof v;
}

/** The error for a malformed coordinate: names the file, the waypoint or zone and the field (#449). */
function malformedGeometry(fileName: string, where: string, detail: string): never {
  throw new ParseError('unrecognized-format', fileName, `${fileName}: ${where}: ${detail}`);
}

/**
 * One load-bearing coordinate pair, meters. PathPlanner writes every
 * coordinate as a JSON number and its loaders reject anything else
 * (Waypoint.fromJson → Translation2d.fromJson at v2025.2.7, GUI
 * lib/path/waypoint.dart and PathPlannerLib alike): a string, null, a
 * missing axis or a non-finite number fails the file instead of moving the
 * point. Substituting 0 here used to yield a different route that still
 * imported cleanly, so the file is rejected. `where` locates the waypoint
 * or zone (1-based), `field` is the JSON key being read.
 */
function vec2(v: unknown, fileName: string, where: string, field: string): Vec2 {
  const r = asRecord(v);
  if (!r) {
    malformedGeometry(
      fileName,
      where,
      `"${field}" must be an object with numeric "x" and "y" (meters) — found ${v === undefined ? 'nothing (field is missing)' : jsonTypeName(v)}`,
    );
  }
  const x = finiteNumber(r.x);
  const y = finiteNumber(r.y);
  if (x === undefined || y === undefined) {
    const axis = x === undefined ? 'x' : 'y';
    const raw = r[axis];
    malformedGeometry(
      fileName,
      where,
      `"${field}.${axis}" must be a finite number (meters) — found ${raw === undefined ? 'nothing (field is missing)' : jsonTypeName(raw)}`,
    );
  }
  return { x, y };
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function constraintsFromJson(v: unknown): PathConstraints {
  const r = asRecord(v) ?? {};
  return {
    maxVelocityMPS: num(r.maxVelocity, Number.POSITIVE_INFINITY),
    maxAccelerationMPSSq: num(r.maxAcceleration, Number.POSITIVE_INFINITY),
    maxAngularVelocityRadPS: (num(r.maxAngularVelocity, Number.POSITIVE_INFINITY) * Math.PI) / 180,
    maxAngularAccelerationRadPSSq: (num(r.maxAngularAcceleration, Number.POSITIVE_INFINITY) * Math.PI) / 180,
    nominalVoltage: num(r.nominalVoltage, 12),
    unlimited: Boolean(r.unlimited ?? false),
  };
}

export function parsePathJson(text: string, fileName: string): ParsedPath {
  let root: Record<string, unknown> | undefined;
  try {
    root = asRecord(JSON.parse(text));
  } catch (e) {
    throw new ParseError('invalid-json', fileName, e instanceof Error ? e.message : undefined);
  }
  if (!root) throw new ParseError('unrecognized-format', fileName, 'not a JSON object');

  const waypointsJson = asArray(root.waypoints);
  if (!waypointsJson || waypointsJson.length < 2) {
    throw new ParseError('empty-trajectory', fileName, 'path needs ≥ 2 waypoints');
  }
  const waypoints: Waypoint[] = [];
  for (const [index, w] of waypointsJson.entries()) {
    const where = `waypoint ${index + 1} of ${waypointsJson.length}`;
    const r = asRecord(w);
    if (!r) {
      malformedGeometry(fileName, where, `must be an object with an "anchor" — found ${jsonTypeName(w)}`);
    }
    waypoints.push({
      anchor: vec2(r.anchor, fileName, where, 'anchor'),
      // A null (or absent) control point is the legal "empty" form upstream.
      prevControl: r.prevControl != null ? vec2(r.prevControl, fileName, where, 'prevControl') : null,
      nextControl: r.nextControl != null ? vec2(r.nextControl, fileName, where, 'nextControl') : null,
    });
  }

  const rotationTargets: RotationTarget[] = [];
  for (const t of asArray(root.rotationTargets) ?? []) {
    const r = asRecord(t);
    if (!r) continue;
    rotationTargets.push({
      waypointRelativePos: num(r.waypointRelativePos, 0),
      rotationRad: (num(r.rotation, 0) * Math.PI) / 180,
    });
  }

  const constraintZones: ConstraintZone[] = [];
  for (const z of asArray(root.constraintZones) ?? []) {
    const r = asRecord(z);
    if (!r) continue;
    constraintZones.push({
      minWaypointRelativePos: num(r.minWaypointRelativePos, 0),
      maxWaypointRelativePos: num(r.maxWaypointRelativePos, 0),
      constraints: constraintsFromJson(r.constraints),
    });
  }

  const pointTowardsZones: PointTowardsZone[] = [];
  const zonesJson = asArray(root.pointTowardsZones) ?? [];
  for (const [index, z] of zonesJson.entries()) {
    const r = asRecord(z);
    if (!r) continue;
    pointTowardsZones.push({
      minWaypointRelativePos: num(r.minWaypointRelativePos, 0),
      maxWaypointRelativePos: num(r.maxWaypointRelativePos, 0),
      name: str(r.name, ''),
      fieldPosition: vec2(
        r.fieldPosition,
        fileName,
        `point-towards zone ${index + 1} of ${zonesJson.length}`,
        'fieldPosition',
      ),
      rotationOffsetRad: (num(r.rotationOffset, 0) * Math.PI) / 180,
    });
  }

  const eventMarkers: PathEventMarker[] = [];
  const markerCommandWarnings: string[] = [];
  let hasNamedMarkerCommand = false;
  for (const m of asArray(root.eventMarkers) ?? []) {
    const r = asRecord(m);
    if (!r) continue;
    const markerName = str(r.name, '');
    const finding = analyzeMarkerCommandTree(r.command, markerName);
    if (finding.commandNames.length > 0) {
      hasNamedMarkerCommand = true;
      const namesList = finding.commandNames.map((n) => `"${markerText(n)}"`).join(', ');
      markerCommandWarnings.push(
        `event marker "${markerText(markerName)}" named command (${namesList}) runs in unknown time — event command time is not counted in the path timeline`,
      );
    }
    for (const w of finding.warnings) markerCommandWarnings.push(w);
    eventMarkers.push({
      name: markerName,
      waypointRelativePos: num(r.waypointRelativePos, 0),
      endWaypointRelativePos:
        r.endWaypointRelativePos != null ? num(r.endWaypointRelativePos, 0) : null,
      commandNames: finding.commandNames,
      commandUnresolved: finding.unresolved,
    });
  }

  const goal = asRecord(root.goalEndState) ?? {};
  const ideal = asRecord(root.idealStartingState) ?? {};

  const parseWarnings: string[] = [];
  const version = str(root.version, '');
  if (version !== '2025.0') {
    parseWarnings.push(
      `format version "${version || 'missing'}" (expected 2025.0) — parsed best-effort`,
    );
  }
  // Pre-2025 exports carried constraints as a typed list on the root object;
  // only the 2025 numeric zone/global constraints participate in generation.
  const legacyConstraints = asArray(root.constraints) ?? [];
  if (legacyConstraints.length > 0) {
    parseWarnings.push(
      `legacy "constraints" list (${legacyConstraints.length} entries) is not applied — pre-2025 constraint types are ignored`,
    );
  }
  if (root.isReversed === true) {
    parseWarnings.push('legacy "isReversed" flag applied as "reversed"');
  }
  const boundedMarkerWarnings = [...new Set(markerCommandWarnings)].slice(0, MARKER_WARNING_LIMIT);
  if (hasNamedMarkerCommand) boundedMarkerWarnings.push(EVENT_MARKER_UNKNOWN_DURATION_WARNING);
  parseWarnings.push(...new Set(boundedMarkerWarnings));

  return {
    name: str(root.name, fileName.replace(/\.path$/i, '')),
    version,
    waypoints,
    rotationTargets,
    constraintZones,
    pointTowardsZones,
    eventMarkers,
    globalConstraints: constraintsFromJson(root.globalConstraints),
    goalEndState: {
      velocityMPS: num(goal.velocity, 0),
      rotationRad: (num(goal.rotation, 0) * Math.PI) / 180,
    },
    idealStartingState: {
      velocityMPS: num(ideal.velocity, 0),
      rotationRad: (num(ideal.rotation, 0) * Math.PI) / 180,
    },
    reversed: Boolean(root.reversed ?? root.isReversed ?? false),
    parseWarnings,
  };
}
