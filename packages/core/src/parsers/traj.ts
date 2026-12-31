/**
 * Choreo `.traj` parser.
 *
 * Format facts confirmed against real samples (docs/formats/format-facts.md):
 * top level { name, version, snapshot, params, trajectory, events };
 * trajectory { config?, sampleType?, waypoints, samples, splits }.
 * samples carry full time-parameterized state — parse & replay, no
 * generation needed. Known schema versions: 0, 1, 2, 3, "v2025.0.0".
 *
 * Untrusted input rule (#446/#447): a sample row is never sorted away,
 * dropped or zero-filled. The time base (strictly increasing `t`), the pose
 * (`x`, `y`, `heading`) and the recorded velocity state must all be finite
 * numbers — one malformed sample rejects the whole file, naming the sample
 * index and field. Only genuinely optional structure takes defaults (no
 * config → default geometry + warning; no events/snapshot → none), and every
 * inference made about the file (unknown or missing version, drive type read
 * from the sample fields instead of a declared `sampleType`) is exactly one
 * bounded warning — never one per row.
 *
 * Events follow the same rule at their own weight: an event whose time the
 * file does not state outright is skipped with one warning naming `events[i]`
 * and the field (#472) — the samples stay load-bearing and unaffected.
 *
 * A differential export of the legacy schemas (`0`, `"v2025.0.0"`) that never
 * wrote ω is a third case (#478): its rows are exactly
 * `t/x/y/heading/vl/vr/al/ar/fl/fr`, and no track width exists in the file to
 * derive ω from, so the file is refused with that reason — never imported
 * with ω assumed 0 or guessed. Only the whole file in that historical shape
 * qualifies; any other gap is still reported as the damaged row it is.
 */

import type {
  ModuleLocation,
  RobotGeometry,
  Trajectory,
  TrajectoryEvent,
  TrajectorySample,
} from '../types';
import { DEFAULT_GEOMETRY, teamNumberFromName, trajectoryDuration } from '../types';
import { asArray, asRecord, num, parseJson, str } from './json';
import { geometryFromConfig } from './robot-profile';
import { parseChoreoWaypoints } from './traj-editable';
import { ParseError } from './parse-error';

const KNOWN_VERSIONS = new Set<string | number>([0, 1, 2, 3, 'v2025.0.0']);

/**
 * Schema versions whose real exports carry no `trajectory.sampleType` at all
 * (`samples/traj/v0_swerve.traj`, `samples/traj/v2025.0.0_swerve.traj`).
 * Upstream ships differential files for the same versions, so for them the
 * drive type is implied by the sample field names and "missing" must never
 * be read as "Swerve".
 */
const IMPLICIT_SAMPLE_TYPE_VERSIONS = new Set<string | number>([0, 'v2025.0.0']);

const SWERVE = 'Swerve';
const DIFFERENTIAL = 'Differential';
type DriveKind = typeof SWERVE | typeof DIFFERENTIAL;

/** Linear-velocity fields each drive kind records (wheel speeds for a diff drive). */
const LINEAR_FIELDS: { [K in DriveKind]: readonly [string, string] } = {
  [SWERVE]: ['vx', 'vy'],
  [DIFFERENTIAL]: ['vl', 'vr'],
};

const MAX_DESCRIBED_STRING = 40;

/** `samples[2] (sample #3)` — unambiguous for both 0-based tooling and 1-based humans. */
function sampleRef(index: number): string {
  return `samples[${index}] (sample #${index + 1})`;
}

/** Render an unexpected value for an error message ("expected …, got <this>"). */
function describeValue(value: unknown): string {
  if (value === undefined) return 'nothing (field missing)';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const shown = JSON.stringify(value.length > MAX_DESCRIBED_STRING ? `${value.slice(0, MAX_DESCRIBED_STRING)}…` : value);
    return `string ${shown}`;
  }
  if (typeof value === 'number') return `${Number.isFinite(value) ? '' : 'non-finite '}number ${String(value)}`;
  if (typeof value === 'boolean') return `boolean ${String(value)}`;
  if (Array.isArray(value)) return `an array (length ${value.length})`;
  return 'an object';
}

/** Render a field that should have been a scalar but is absent or of another type. */
function describeAbsent(value: unknown, expected: string): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array, not ${expected}`;
  if (typeof value === 'object') return `an object, not ${expected}`;
  return `${typeof value} ${String(value)}, not ${expected}`;
}

function hasPair(rec: Record<string, unknown>, [a, b]: readonly [string, string]): boolean {
  return a in rec && b in rec;
}

/**
 * Which drive's velocity fields a row carries, judged by key presence alone —
 * whether the values are usable is checked afterwards, per drive kind.
 */
function rowShape(rec: Record<string, unknown>): DriveKind | 'both' | 'neither' {
  const swerve = hasPair(rec, LINEAR_FIELDS[SWERVE]);
  const differential = hasPair(rec, LINEAR_FIELDS[DIFFERENTIAL]);
  if (swerve && differential) return 'both';
  if (swerve) return SWERVE;
  if (differential) return DIFFERENTIAL;
  return 'neither';
}

function invalidSample(fileName: string, detail: string): ParseError {
  return new ParseError('unrecognized-format', fileName, detail);
}

/**
 * Resolve the drive kind from `trajectory.sampleType`, or — when it is not
 * a usable declaration — from the velocity fields the samples carry. Returns
 * the kind and whether it was inferred (the caller emits the warning).
 */
function resolveDriveKind(
  trajObj: Record<string, unknown>,
  records: readonly Record<string, unknown>[],
  fileName: string,
): { kind: DriveKind; inferred: boolean } {
  const declared: unknown = trajObj.sampleType;
  if (declared === SWERVE || declared === DIFFERENTIAL) return { kind: declared, inferred: false };
  if (typeof declared === 'string') {
    throw new ParseError(
      'not-yet-supported',
      fileName,
      `trajectory.sampleType "${declared}" is not supported — expected "${SWERVE}" or "${DIFFERENTIAL}"`,
    );
  }

  const cannotDetermine = (detail: string): ParseError =>
    invalidSample(fileName, `cannot determine the drive type: trajectory.sampleType is ${describeAbsent(declared, 'a string')} and ${detail}`);
  const pairNames = (shape: DriveKind | 'both' | 'neither'): string =>
    shape === 'both' ? 'both vx/vy and vl/vr' : shape === 'neither' ? 'neither vx/vy nor vl/vr' : `${LINEAR_FIELDS[shape].join('/')}`;

  let inferred: DriveKind | undefined;
  let firstIndex = 0;
  for (const [index, rec] of records.entries()) {
    const shape = rowShape(rec);
    if (shape !== SWERVE && shape !== DIFFERENTIAL) {
      throw cannotDetermine(`${sampleRef(index)} carries ${pairNames(shape)}`);
    }
    if (inferred === undefined) {
      inferred = shape;
      firstIndex = index;
    } else if (inferred !== shape) {
      throw cannotDetermine(
        `${sampleRef(index)} carries ${pairNames(shape)} while ${sampleRef(firstIndex)} carries ${pairNames(inferred)}`,
      );
    }
  }
  // records is non-empty (checked by the caller), so the kind is always set here.
  return { kind: inferred as DriveKind, inferred: true };
}

/**
 * The differential export of a legacy schema as Choreo really wrote it
 * (#478): version `0` or `"v2025.0.0"`, no `sampleType`, every row carrying
 * vl/vr — and not one row carrying `omega`. Upstream's
 * `test-jsons/trajectory/{0,beta-6}/differential.traj` are this shape (both
 * with the string version), and Choreo's own upgrader discards such samples
 * rather than derive ω. The wheel speeds alone cannot give ω — the file
 * states no track width — so such a file is refused, not read.
 *
 * Whole-file shape only: a `sampleType`, a row with ω, or any other version
 * disqualifies it, and whatever else is wrong with a row is reported as the
 * damaged row it is (the caller checks every field the rows do state first).
 */
function isLegacyDifferentialWithoutOmega(
  version: unknown,
  trajObj: Record<string, unknown>,
  records: readonly Record<string, unknown>[],
  drive: DriveKind,
): boolean {
  return (
    drive === DIFFERENTIAL &&
    trajObj.sampleType === undefined &&
    IMPLICIT_SAMPLE_TYPE_VERSIONS.has(version as string | number) &&
    records.every((rec) => !('omega' in rec))
  );
}

export function parseTraj(text: string, fileName: string): Trajectory {
  const root = asRecord(parseJson(text, fileName));
  if (!root) throw new ParseError('unrecognized-format', fileName, 'not a JSON object');

  const trajObj = asRecord(root.trajectory);
  if (!trajObj || !asArray(trajObj.samples)) {
    throw new ParseError(
      'missing-trajectory',
      fileName,
      'no trajectory.samples — generate the trajectory in Choreo before exporting',
    );
  }

  const warnings: string[] = [];
  const version: unknown = root.version;
  if (typeof version === 'string' || typeof version === 'number') {
    if (!KNOWN_VERSIONS.has(version)) {
      warnings.push(`unknown .traj schema version ${String(version)}; parsed best-effort`);
    }
  } else {
    warnings.push(
      `.traj schema version is ${describeAbsent(version, 'a number or string')} — parsed with the current schema rules`,
    );
  }

  const rawSamples = asArray(trajObj.samples) ?? [];
  if (rawSamples.length === 0) {
    throw new ParseError('empty-trajectory', fileName);
  }
  const records = rawSamples.map((raw, index) => {
    const rec = asRecord(raw);
    if (!rec) {
      throw invalidSample(fileName, `invalid sample: ${sampleRef(index)} — expected an object, got ${describeValue(raw)}`);
    }
    return rec;
  });

  // Drive type: declared by the file, else read from the sample field names
  // (never a blanket "Swerve"). A legacy version whose real exports carry no
  // sampleType is the documented shape and stays silent for swerve rows.
  const { kind: drive, inferred } = resolveDriveKind(trajObj, records, fileName);
  const linearFields = LINEAR_FIELDS[drive];
  const legacyImplicit =
    trajObj.sampleType === undefined &&
    (typeof version === 'string' || typeof version === 'number') &&
    IMPLICIT_SAMPLE_TYPE_VERSIONS.has(version);
  if (inferred && !(legacyImplicit && drive === SWERVE)) {
    warnings.push(
      (legacyImplicit
        ? `trajectory.sampleType is absent in schema version ${String(version)} exports`
        : `trajectory.sampleType is ${describeAbsent(trajObj.sampleType, 'a string')}`) +
        ` — drive type read as ${drive} from the ${linearFields.join('/')} sample fields`,
    );
  }

  // Samples: every consumed field must be a finite number, and `t` must
  // strictly increase. Nothing is dropped, reordered or zero-filled — the
  // first offending sample (with its index and field) rejects the file.
  const otherPair = LINEAR_FIELDS[drive === SWERVE ? DIFFERENTIAL : SWERVE];
  // The legacy differential export that never wrote ω (#478) has every
  // other field checked like anyone else's — a bad vl or a broken time base
  // is reported as such, never excused as "legacy" — and is refused with its
  // reason once the last row has passed (below).
  const legacyWithoutOmega = isLegacyDifferentialWithoutOmega(version, trajObj, records, drive);
  const samples: TrajectorySample[] = [];
  let previous: { index: number; t: number } | undefined;
  for (const [index, rec] of records.entries()) {
    // A missing velocity field on a row that carries the other drive's
    // fields means the declaration and the data disagree — say so.
    const disagreement = hasPair(rec, otherPair)
      ? ` (the row carries ${otherPair.join('/')} — trajectory.sampleType "${drive}" and the sample fields disagree)`
      : '';
    const finite = (field: string, hintOnMissing = ''): number => {
      const value = rec[field];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      const missingHint = value === undefined ? hintOnMissing : '';
      throw invalidSample(
        fileName,
        `invalid sample: ${sampleRef(index)} field "${field}" — expected a finite number, got ${describeValue(value)}${missingHint}`,
      );
    };
    const t = finite('t');
    const x = finite('x');
    const y = finite('y');
    const heading = finite('heading');
    const linearA = finite(linearFields[0], disagreement);
    const linearB = finite(linearFields[1], disagreement);
    // ω is required of every row, except the legacy export that never wrote it.
    const omega: number | undefined = legacyWithoutOmega ? undefined : finite('omega');

    if (previous && t <= previous.t) {
      throw invalidSample(
        fileName,
        t === previous.t
          ? `invalid time base: ${sampleRef(index)} has t = ${t}, the same timestamp as ${sampleRef(previous.index)} — timestamps must strictly increase`
          : `invalid time base: ${sampleRef(index)} has t = ${t}, earlier than ${sampleRef(previous.index)} at t = ${previous.t} — timestamps must strictly increase`,
      );
    }
    previous = { index, t };

    if (omega === undefined) continue;

    // vl/vr are wheel linear velocities (m/s); a differential drive moves
    // along its heading at their mean, so its field-frame velocity is
    // v·(cosθ, sinθ) (#485), matching types.ts and pathplanner's robotToField.
    // Normalize −0 to 0 so heading 0 stays bit-exactly (v, 0).
    const meanWheelSpeed = (linearA + linearB) / 2;
    const fieldVx = meanWheelSpeed * Math.cos(heading);
    const fieldVy = meanWheelSpeed * Math.sin(heading);
    samples.push({
      t,
      x,
      y,
      heading,
      vx: drive === DIFFERENTIAL ? (fieldVx === 0 ? 0 : fieldVx) : linearA,
      vy: drive === DIFFERENTIAL ? (fieldVy === 0 ? 0 : fieldVy) : linearB,
      omega,
    });
  }
  if (legacyWithoutOmega) {
    // Not a damaged file and not importable either: that Choreo version
    // wrote no angular velocity for a differential trajectory, and nothing
    // in the file can stand in for it. Said as its own diagnosis so the
    // user is sent to Choreo, not hunting a "corrupt" row.
    throw new ParseError(
      'not-yet-supported',
      fileName,
      `legacy differential export (schema version ${String(version)}): all ${records.length} sample rows carry vl/vr but no "omega" — ` +
        'that Choreo version wrote no angular velocity, and it cannot be derived from the file; regenerate the trajectory in Choreo and export it again',
    );
  }

  // v3 config → geometry mapping lives in robot-profile.ts (geometryFromConfig):
  // the embedded config and the `.chor` project config are the same fields, so
  // one mapper serves both consumers (red book v1.15).
  const { geometry, modules, fromFile } = (() => {
    const cfg = asRecord(trajObj.config);
    return cfg
      ? geometryFromConfig(cfg)
      : { geometry: DEFAULT_GEOMETRY, modules: [] as ModuleLocation[], fromFile: false };
  })();
  if (!fromFile) {
    warnings.push('no robot geometry carried — attach a Choreo .chor or PathPlanner settings.json profile for real dimensions');
  }

  // Traction headroom (red book §6.6 远期可选, landed 2026-10-04): fx/fy
  // are per-module wheel forces; the per-module friction limit is
  // COF·mass·g/n. A sustained stretch above 90% of that limit warns the
  // real run may slip — the path was planned for ideal grip. Judges only
  // when the config carries cof+mass; otherwise no honest verdict.
  {
    const cfgRec = asRecord(trajObj.config);
    const cof = cfgRec ? num(cfgRec.cof, Number.NaN) : Number.NaN;
    const mass = cfgRec ? num(cfgRec.mass, Number.NaN) : Number.NaN;
    if (Number.isFinite(cof) && Number.isFinite(mass) && cof > 0 && mass > 0) {
      let stretchStart: number | undefined;
      let stretchEnd: number | undefined;
      for (const raw of asArray(trajObj.samples) ?? []) {
        const rec = asRecord(raw);
        const t = rec ? num(rec.t, Number.NaN) : Number.NaN;
        const fx = rec ? asArray(rec.fx) : undefined;
        const fy = rec ? asArray(rec.fy) : undefined;
        const limit = (cof * mass * 9.8) / Math.max(fx?.length ?? 1, 1);
        let maxF = 0;
        for (let m = 0; fx && m < fx.length; m++) {
          const f = Math.hypot(num(fx[m], 0), num(fy?.[m], 0));
          if (f > maxF) maxF = f;
        }
        const near = Number.isFinite(t) && fx && maxF > 0.9 * limit;
        if (near) {
          if (stretchStart === undefined) stretchStart = t;
          stretchEnd = t;
        }
      }
      if (stretchStart !== undefined && stretchEnd !== undefined) {
        warnings.push(`wheel forces near the traction limit at t≈${stretchStart.toFixed(1)}–${stretchEnd.toFixed(1)} s — the real run may slip (path planned for ideal grip)`);
      }
    }
  }

  // Events: { name, from: { targetTimestamp, offset: { val } } }. An event is
  // kept only when the file states its time outright: `from` is an object
  // with a finite `targetTimestamp`, and an `offset` that is present is an
  // object with a finite `val` (no offset → the target timestamp). Anything
  // else is damage (#472): that one event is skipped with a warning naming
  // `events[i]` and the field — never dropped silently, never moved to
  // another time (a bad offset read as 0).
  const events: TrajectoryEvent[] = [];
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  if (root.events !== undefined && root.events !== null && !Array.isArray(root.events)) {
    warnings.push(`events is ${describeAbsent(root.events, 'an array')} — no events read`);
  }
  for (const [index, raw] of (asArray(root.events) ?? []).entries()) {
    const skip = (detail: string): void => {
      warnings.push(`events[${index}] skipped: ${detail}`);
    };
    const ev = asRecord(raw);
    if (!ev) {
      skip(`expected an object, got ${describeValue(raw)}`);
      continue;
    }
    const from = asRecord(ev.from);
    if (!from) {
      skip(`field "from" is ${describeAbsent(ev.from, 'an object')}`);
      continue;
    }
    if (!finite(from.targetTimestamp)) {
      skip(`field "from.targetTimestamp" — expected a finite number, got ${describeValue(from.targetTimestamp)}`);
      continue;
    }
    let t = from.targetTimestamp;
    if (from.offset !== undefined && from.offset !== null) {
      const offset = asRecord(from.offset);
      if (!offset) {
        skip(`field "from.offset" is ${describeAbsent(from.offset, 'an object')}`);
        continue;
      }
      if (!finite(offset.val)) {
        skip(`field "from.offset.val" — expected a finite number, got ${describeValue(offset.val)}`);
        continue;
      }
      t += offset.val;
    }
    if (!Number.isFinite(t)) {
      skip(`time ${from.targetTimestamp} + offset is not a finite number`);
      continue;
    }
    events.push({ name: str(ev.name, 'event'), t });
  }

  // Editable data for mediation edits (§6.3): snapshot waypoints when the
  // export carries them; splits are the trajectory.waypoints time array.
  const editable = (() => {
    const snap = asRecord(root.snapshot);
    const waypoints = snap ? parseChoreoWaypoints(snap.waypoints) : undefined;
    if (!waypoints) return undefined;
    const splits = (asArray(trajObj?.waypoints) ?? [])
      .map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null))
      .filter((v): v is number => v != null);
    return {
      kind: 'choreo' as const,
      version: str(root.version, ''),
      waypoints,
      splits,
      raw: root as unknown,
    };
  })();

  return {
    id: crypto.randomUUID(),
    name: str(root.name, fileName.replace(/\.traj$/i, '')),
    teamName: '',
    teamNumber: teamNumberFromName(fileName),
    source: 'choreo-traj',
    alliance: 'blue',
    samples,
    durationS: trajectoryDuration(samples),
    geometry,
    geometrySource: fromFile ? 'file' : 'default',
    moduleLocations: modules,
    events,
    warnings,
    editable,
    // Differential drive identity is stated explicitly (#480) so it survives
    // even when snapshot.waypoints is absent or has < 2 points (no `editable`)
    // and through a session save/reopen; exportGhostAuto then never falls back
    // to holonomic. Swerve .traj leaves `holonomic` omitted as before (a .chor
    // or settings.json profile supplies its own flag when applied).
    ...(drive === DIFFERENTIAL ? { holonomic: false } : {}),
  };
}
