/**
 * PathPlanner .auto import (Phase 2): routine = command tree referencing
 * paths by name. Sequence semantics:
 * - sequential: segments run one after another (full support)
 * - path: generate with ideal starting state, time-shift into place
 * - wait: robot holds the previous end pose for the wait time
 * - named: duration unknowable from the file → recorded as an event with a
 *   warning (strategy timelines should treat these as estimates)
 * - parallel/race/group: approximated by sequentializing with a warning
 *   (degraded-approximation policy, study §5.2)
 * - deadline: approximated by sequentializing with its own warning — the
 *   group really ends when its FIRST command finishes, so the sequential
 *   sum is an upper-bound estimate
 *
 * Split since the profile-timing work: parseAutoStructure captures the
 * routine structure (segments, resolved paths, command-tree findings) at
 * import time through the caller-supplied team-scoped lookup (same import
 * batch or previously imported paths); generateAutoTrajectory replays that
 * structure against any RobotConfig. parsePathPlannerAuto remains the
 * one-call default-config import and additionally attaches the parsed
 * structure as `editable` so profiles can re-time the routine.
 *
 * Command JSON semantics: PathPlanner CommandUtil.java at v2025.2.7 (MIT).
 * Group completion/empty-race behavior: WPILib ParallelCommandGroup,
 * ParallelRaceGroup and ParallelDeadlineGroup at v2025.3.2 (BSD-3-Clause).
 */

import type { Trajectory, TrajectoryEvent, TrajectorySample } from '../types';
import { teamNumberFromName, trajectoryDuration } from '../types';
import { makeRobotConfig, defaultConfigGeometry } from '../pathplanner/robot-config';
import type { RobotConfig } from '../pathplanner/robot-config';
import { generateTrajectory } from '../pathplanner/generation';
import { parsePathJson } from '../pathplanner/path-model';
import type { ParsedPath } from '../pathplanner/path-model';
import { asArray, asRecord, parseJson, str } from './json';
import { ParseError } from './parse-error';

export type AutoSegment =
  | { kind: 'path'; pathName: string }
  | { kind: 'wait'; seconds: number }
  | { kind: 'named'; name: string };

export type AutoCommandGroupType = 'parallel' | 'race' | 'deadline' | 'group';

/** A non-sequential group retained in the sequential preview. */
export interface AutoCommandGroupFinding {
  type: AutoCommandGroupType;
  /** Path references anywhere below this group, including nested groups. */
  pathCount: number;
  /** A descendant has a named/unsupported command or an empty race. */
  hasUnknownDuration: boolean;
  /** WPILib's empty race never finishes; other empty groups are no-ops. */
  empty: boolean;
}

/** Timing components and unresolved semantics for the generated preview. */
export interface AutoTiming {
  /** Last preview sample time; identical to Trajectory.durationS for an auto. */
  previewDurationS: number;
  /** Sum of generated path segments, including paths inside approximated groups. */
  plannedPathS: number;
  /** Sum of authored waits, including waits that a real race/deadline may interrupt. */
  declaredWaitS: number;
  unknownNamedCommands: string[];
  approximatedGroups: AutoCommandGroupFinding[];
  unsupportedCommandTypes: string[];
  /** Names survive profile regeneration even when its legacy warning is generic. */
  unlimitedPathNames: string[];
  /** Hand-built structures only; normal import throws for these references. */
  missingPathNames: string[];
  /** True only when the command tree is valid paths, non-negative waits and sequential/no-op groups with nothing truncated or unresolved. */
  isFullyResolved: boolean;
}

/** Parsed .auto structure: segments, resolved paths, command-tree findings. */
export interface ParsedAuto {
  name: string;
  segments: AutoSegment[];
  /** Parsed .path source per referenced pathName (team-scoped at import). */
  paths: Record<string, ParsedPath>;
  /** Non-fatal command-tree findings (parallel/race/group/deadline/unknown). */
  commandWarnings: string[];
  commandGroups?: AutoCommandGroupFinding[];
  unsupportedCommandTypes?: string[];
  /** Latest generated summary; parseAutoStructure itself leaves this absent. */
  timing?: AutoTiming;
}

interface ParseCtx {
  fileName: string;
  warnings: string[];
  groups: AutoCommandGroupFinding[];
  unsupportedTypes: string[];
}

const DEPTH_LIMIT_WARNING =
  'command nesting exceeds the 12-level limit — deeper commands are omitted from the preview and their duration is not represented';

function invalidWaitWarning(detail: string): string {
  return `wait command has invalid or non-numeric waitTime (${detail}) — previewed as 0 s, not a known zero-second duration`;
}

interface CommandStats {
  pathCount: number;
  hasUnknownDuration: boolean;
}

function flattenCommand(
  node: unknown,
  out: AutoSegment[],
  ctx: ParseCtx,
  depth = 0,
): CommandStats {
  if (depth > 12) {
    if (!ctx.warnings.includes(DEPTH_LIMIT_WARNING)) ctx.warnings.push(DEPTH_LIMIT_WARNING);
    return { pathCount: 0, hasUnknownDuration: true };
  }
  const rec = asRecord(node);
  if (!rec) return { pathCount: 0, hasUnknownDuration: false };
  const type = str(rec.type, '');
  const data = asRecord(rec.data) ?? {};

  switch (type) {
    case 'sequential': {
      let stats: CommandStats = { pathCount: 0, hasUnknownDuration: false };
      for (const child of asArray(data.commands) ?? []) {
        const nested = flattenCommand(child, out, ctx, depth + 1);
        stats = {
          pathCount: stats.pathCount + nested.pathCount,
          hasUnknownDuration: stats.hasUnknownDuration || nested.hasUnknownDuration,
        };
      }
      return stats;
    }
    case 'path': {
      const pathName = str(data.pathName, '');
      if (pathName) out.push({ kind: 'path', pathName });
      return { pathCount: pathName ? 1 : 0, hasUnknownDuration: false };
    }
    case 'wait': {
      const raw = data.waitTime;
      const expression = asRecord(raw);
      const value = expression ? expression.val : raw;
      if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0) {
          throw new ParseError(
            'unrecognized-format',
            ctx.fileName,
            `wait command has negative or non-finite waitTime (${String(value)}) — expected a finite number >= 0`,
          );
        }
        out.push({ kind: 'wait', seconds: value === 0 ? 0 : value });
        return { pathCount: 0, hasUnknownDuration: false };
      }
      const detail =
        raw === undefined ? 'missing'
          : raw === null ? 'null'
          : Array.isArray(raw) ? 'array'
          : expression ? 'object without numeric val'
          : typeof raw;
      const warning = invalidWaitWarning(detail);
      if (!ctx.warnings.includes(warning)) ctx.warnings.push(warning);
      out.push({ kind: 'wait', seconds: 0 });
      return { pathCount: 0, hasUnknownDuration: false };
    }
    case 'named': {
      out.push({ kind: 'named', name: str(data.name, '') });
      return { pathCount: 0, hasUnknownDuration: true };
    }
    case 'parallel':
    case 'race':
    case 'group':
    case 'deadline': {
      const children = asArray(data.commands) ?? [];
      const empty = children.length === 0;
      if (empty && type !== 'race') {
        return { pathCount: 0, hasUnknownDuration: false };
      }

      const finding: AutoCommandGroupFinding = {
        type,
        pathCount: 0,
        hasUnknownDuration: empty && type === 'race',
        empty,
      };
      const findingIndex = ctx.groups.length;
      ctx.groups.push(finding);
      if (empty) {
        ctx.warnings.push(
          '"race" command group has no commands and never finishes under WPILib; the preview cannot assign it a duration',
        );
      } else if (type === 'deadline') {
        ctx.warnings.push(
          '"deadline" command group approximated as sequential — the group ends when its first command finishes, so the summed duration is an upper-bound estimate',
        );
      } else {
        ctx.warnings.push(
          `"${type}" command group approximated as sequential — timing is an estimate`,
        );
      }

      let stats: CommandStats = { pathCount: 0, hasUnknownDuration: finding.hasUnknownDuration };
      for (const child of children) {
        const nested = flattenCommand(child, out, ctx, depth + 1);
        stats = {
          pathCount: stats.pathCount + nested.pathCount,
          hasUnknownDuration: stats.hasUnknownDuration || nested.hasUnknownDuration,
        };
      }
      ctx.groups[findingIndex] = {
        ...finding,
        pathCount: stats.pathCount,
        hasUnknownDuration: stats.hasUnknownDuration,
      };
      if (stats.pathCount > 1) {
        ctx.warnings.push(
          `"${type}" command group has ${stats.pathCount} path branches; the sequential preview cannot represent concurrent drive requirements`,
        );
      }
      return stats;
    }
    default: {
      if (!ctx.unsupportedTypes.includes(type)) ctx.unsupportedTypes.push(type);
      ctx.warnings.push(
        `unsupported command type "${type}" ignored; duration is not represented`,
      );
      return { pathCount: 0, hasUnknownDuration: true };
    }
  }
}

/**
 * Parse an .auto file into its routine structure, resolving every referenced
 * path through resolvePath (must return the raw .path JSON text for a path
 * name, or undefined when unknown; same import batch or previously imported
 * paths). Throws ParseErrors for missing command tree, no path/wait segments,
 * unresolved path, referenced-path parse failure, negative/non-finite
 * waitTime, and no motion (pathless routines cannot produce samples under
 * any config). Non-numeric waitTime previews as 0 s with a warning.
 */
export function parseAutoStructure(
  text: string,
  fileName: string,
  resolvePath: (pathName: string) => string | undefined,
): ParsedAuto {
  const root = asRecord(parseJson(text, fileName));
  if (!root || !asRecord(root.command)) {
    throw new ParseError('unrecognized-format', fileName, 'missing command tree');
  }

  const ctx: ParseCtx = { fileName, warnings: [], groups: [], unsupportedTypes: [] };
  const segments: AutoSegment[] = [];
  flattenCommand(root.command, segments, ctx);
  if (segments.length === 0) {
    throw new ParseError('empty-trajectory', fileName, 'routine has no path/wait segments');
  }
  if (!segments.some((s) => s.kind === 'path')) {
    throw new ParseError('empty-trajectory', fileName, 'routine produced no motion');
  }

  const paths: Record<string, ParsedPath> = {};
  for (const seg of segments) {
    if (seg.kind !== 'path' || paths[seg.pathName] !== undefined) continue;
    const pathText = resolvePath(seg.pathName);
    if (pathText === undefined) {
      throw new ParseError(
        'unrecognized-format',
        fileName,
        `routine references path "${seg.pathName}" — import the matching .path file too (drop it in the same batch)`,
      );
    }
    try {
      paths[seg.pathName] = parsePathJson(pathText, `${seg.pathName}.path`);
    } catch (e) {
      throw new ParseError(
        'unrecognized-format',
        fileName,
        `referenced path "${seg.pathName}" failed to parse: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  return {
    name: str(root.name, fileName.replace(/\.auto$/i, '')),
    segments,
    paths,
    commandWarnings: ctx.warnings,
    commandGroups: ctx.groups,
    unsupportedCommandTypes: ctx.unsupportedTypes,
  };
}

/**
 * Generate a unified timeline from a parsed routine against a robot config:
 * paths are regenerated and time-shifted into place, waits hold the previous
 * end pose (or the first path pose before any motion) at 10 Hz and zero speed,
 * named commands become markers at their earliest
 * planned time with explicitly unknown duration.
 * Warnings cover command-tree findings, per-path parse warnings,
 * segment-chaining discontinuities, and degenerate zero-duration motion
 * segments — this function never claims a config; the caller that chose one
 * does.
 */
export function generateAutoTrajectory(
  auto: ParsedAuto,
  config: RobotConfig,
): {
  samples: TrajectorySample[];
  events: TrajectoryEvent[];
  warnings: string[];
  timing: AutoTiming;
} {
  const samples: TrajectorySample[] = [];
  const events: TrajectoryEvent[] = [];
  const warnings = [...auto.commandWarnings];
  const unknownNamedCommands: string[] = [];
  const missingPathNames: string[] = [];
  let plannedPathS = 0;
  let declaredWaitS = 0;
  let invalidWaitSegment = false;

  let clock = 0;
  let lastPose: { x: number; y: number; heading: number } | undefined;
  let segmentIndex = 0;

  for (const seg of auto.segments) {
    if (seg.kind === 'wait') {
      const valid = Number.isFinite(seg.seconds) && seg.seconds >= 0;
      const seconds = valid ? (seg.seconds === 0 ? 0 : seg.seconds) : 0;
      if (!valid) {
        invalidWaitSegment = true;
        warnings.push(invalidWaitWarning(String(seg.seconds)));
      }
      declaredWaitS += seconds;
      // Hold the previous pose for the wait duration (sampled at 10 Hz).
      if (lastPose) {
        const steps = Math.max(1, Math.round(seconds * 10));
        for (let i = 0; i < steps; i++) {
          const t = clock + (seconds * (i + 1)) / steps;
          samples.push({ t, x: lastPose.x, y: lastPose.y, heading: lastPose.heading, vx: 0, vy: 0, omega: 0 });
        }
      }
      clock += seconds;
    } else if (seg.kind === 'named') {
      unknownNamedCommands.push(seg.name);
      if (seg.name) events.push({ name: seg.name, t: clock });
      // The marker stays at the earliest planned time; its duration is unknown.
      if (!warnings.some((w) => w.includes('named commands'))) {
        warnings.push('named commands run in unknown time — not counted in the timeline');
      }
    } else {
      // Hand-built or corrupted structures may reference paths with no
      // parsed source: skip the segment (never crash) but say which one —
      // import-time parsing throws for unresolved paths instead.
      const path = auto.paths[seg.pathName];
      if (!path) {
        if (!missingPathNames.includes(seg.pathName)) missingPathNames.push(seg.pathName);
        warnings.push(
          `segment references path "${seg.pathName}" with no parsed source — segment skipped`,
        );
        segmentIndex++;
        continue;
      }
      const gen = generateTrajectory(path, config);
      const pathDurationS = trajectoryDuration(gen.samples);
      plannedPathS += pathDurationS;
      // Upstream-identical physics can degenerate (e.g. ≤~30 A per motor
      // cancels acceleration through the torque-loss term, trajectory.dart
      // at v2025.2.7): the segment emits samples that never leave t=0. Warn
      // per motion segment — a wait elsewhere in the routine would mask a
      // total-duration check, while a legitimate wait-only pause (zero
      // velocity by design) must never read as degenerate.
      if (pathDurationS === 0) {
        warnings.push(
          `segment ${segmentIndex + 1} ("${seg.pathName}") generated zero-duration motion — the robot cannot move under this config; not a valid motion plan`,
        );
      }
      for (const w of path.parseWarnings) {
        if (!warnings.some((x) => x === w)) warnings.push(w);
      }
      const shifted = gen.samples.map((s) => ({ ...s, t: s.t + clock }));
      // Chain from the previous segment's end pose when the routine resets
      // odom at segment starts; warn on large discontinuities.
      const first = shifted[0]!;
      if (!lastPose && clock > 0 && samples.length === 0) {
        const steps = Math.max(1, Math.round(clock * 10));
        for (let i = 0; i <= steps; i++) {
          samples.push({
            t: (clock * i) / steps,
            x: first.x,
            y: first.y,
            heading: first.heading,
            vx: 0,
            vy: 0,
            omega: 0,
          });
        }
      }
      if (lastPose) {
        const gap = Math.hypot(first.x - lastPose.x, first.y - lastPose.y);
        if (gap > 0.3) {
          warnings.push(
            `segment ${segmentIndex + 1} ("${seg.pathName}") starts ${gap.toFixed(2)} m from the previous segment's end — path may include repositioning not captured in the file`,
          );
        }
      }
      samples.push(...shifted);
      for (const e of gen.events) events.push({ name: e.name, t: e.t + clock });
      clock = trajectoryDuration(shifted);
      const last = shifted[shifted.length - 1]!;
      lastPose = { x: last.x, y: last.y, heading: last.heading };
    }
    segmentIndex++;
  }

  const approximatedGroups = auto.commandGroups?.map((finding) => ({ ...finding })) ?? [];
  const unsupportedCommandTypes = [...(auto.unsupportedCommandTypes ?? [])];
  const legacyUnresolvedWarning = auto.commandWarnings.some((warning) =>
    warning.includes('command group approximated') ||
    warning.includes('unsupported command type') ||
    warning.includes('never finishes') ||
    warning.includes('invalid or non-numeric waitTime') ||
    warning.includes('command nesting exceeds'),
  );
  const timing: AutoTiming = {
    previewDurationS: trajectoryDuration(samples),
    plannedPathS,
    declaredWaitS,
    unknownNamedCommands,
    approximatedGroups,
    unsupportedCommandTypes,
    unlimitedPathNames: Object.entries(auto.paths)
      .filter(([, path]) => !Number.isFinite(path.globalConstraints.maxVelocityMPS))
      .map(([name]) => name),
    missingPathNames,
    isFullyResolved:
      unknownNamedCommands.length === 0 &&
      approximatedGroups.length === 0 &&
      unsupportedCommandTypes.length === 0 &&
      missingPathNames.length === 0 &&
      !invalidWaitSegment &&
      !legacyUnresolvedWarning,
  };
  return { samples, events, warnings: [...new Set(warnings)], timing };
}

/** One named caveat per applicable path at import. */
function autoUnlimitedWarnings(auto: ParsedAuto): string[] {
  return Object.entries(auto.paths)
    .filter(([, path]) => !Number.isFinite(path.globalConstraints.maxVelocityMPS))
    .map(([name]) => `referenced path "${name}" has unlimited global constraints; results may be unrealistic`);
}

/**
 * Parse an .auto file and generate a unified trajectory with the default
 * robot config. resolvePath must return the raw .path JSON text for a
 * referenced path name, or undefined when unknown. The parsed structure is
 * attached as `editable` so a robot profile can regenerate the timeline.
 */
export function parsePathPlannerAuto(
  text: string,
  fileName: string,
  resolvePath: (pathName: string) => string | undefined,
): Trajectory {
  const auto = parseAutoStructure(text, fileName, resolvePath);
  const config = makeRobotConfig();
  const generated = generateAutoTrajectory(auto, config);
  if (generated.samples.length < 2) {
    throw new ParseError('empty-trajectory', fileName, 'routine produced no motion');
  }
  const unlimitedCaveats = autoUnlimitedWarnings(auto);

  return {
    id: crypto.randomUUID(),
    name: auto.name,
    teamName: '',
    teamNumber: teamNumberFromName(fileName),
    source: 'pathplanner-auto',
    alliance: 'blue',
    samples: generated.samples,
    durationS: trajectoryDuration(generated.samples),
    geometry: defaultConfigGeometry(),
    geometrySource: 'default',
    moduleLocations: config.moduleLocations,
    events: generated.events,
    warnings: [
      'generated with default robot config (Kraken X60 swerve) — timing is an estimate',
      ...generated.warnings,
      ...unlimitedCaveats,
    ],
    timingSource: 'default-config',
    editable: {
      kind: 'pathplanner-auto',
      auto: { ...auto, timing: generated.timing },
    },
  };
}
