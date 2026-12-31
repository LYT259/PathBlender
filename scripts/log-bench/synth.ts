/**
 * Deterministic synthetic WPILOG generator shared by the log-scale tests
 * (packages/{core,web}/test/log-scale*.test.ts) and the bench driver
 * (scripts/log-bench/run.mjs).
 *
 * Writes the WPILib DataLog File Format 1.0 byte for byte, using the same
 * public format as packages/core/test/wpilog.test.ts and
 * wpilog-reliability-fixture.ts: the NT struct-schema strings, the
 * ControlWord bit layout and the minimal-width record header are identical.
 * The same options always produce the same bytes (no clock, no Math.random,
 * no environment input), so tests pin a SHA-256 and bench re-runs compare
 * like for like. Zero imports, erasable TypeScript only: it loads under
 * Node's type stripping, vitest (node and jsdom) and a browser worker.
 *
 * Shape (all times are seconds on the LOG clock — the product rebases t=0
 * to the selected auto window, this generator never does):
 *
 *   t=0            control word disabled (unless the first auto span starts at 0)
 *   autoSpans      enabled+autonomous windows on NT:/DriverStation/ControlWord
 *   telemetry      filler entries cycling struct / double / double[] / boolean
 *   decoyTarget    NT:/Drive/TargetPose struct:Pose2d at 20 Hz — a candidate
 *                  whose name says "target", so the ranking must put it below
 *                  the robot pose
 *   pose           one entry at poseRateHz along an analytic path, with the
 *                  requested anomalies (late writes, duplicates, dropouts,
 *                  stationary spans, silent holds, resets); written last
 */

export const SYNTH_SCHEMAS = {
  pose2d: 'Translation2d translation;Rotation2d rotation',
  translation2d: 'double x;double y',
  rotation2d: 'double value',
  controlWord:
    'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;',
  /** speed + angle: decodes, but carries no x/y — never a pose candidate. */
  swerveModuleState: 'double speed;Rotation2d angle',
} as const;

export type SynthPoseKind = 'struct' | 'numeric-array';
export type SynthLengthUnit = 'm' | 'cm' | 'in' | 'ft';
export type SynthHeadingUnit = 'rad' | 'deg';
export type SynthCorruption = 'none' | 'timestamp' | 'payload-length' | 'magic';

export interface SynthSpan {
  startS: number;
  endS: number;
}

export interface SynthOptions {
  /** Seed for the telemetry value stream; default 1. */
  seed?: number;
  /** Log length on the log clock; default 15. */
  durationS?: number;
  /** Pose sampling rate; default 100. */
  poseRateHz?: number;
  /** Pose entry name; default 'NT:/Drivetrain/Pose'. */
  poseName?: string;
  /** Pose encoding; default 'struct' (struct:Pose2d is always m/rad). */
  poseKind?: SynthPoseKind;
  /** Units of a 'numeric-array' pose; also written to the entry metadata {"unit"}. Default m/rad. */
  lengthUnit?: SynthLengthUnit;
  headingUnit?: SynthHeadingUnit;
  /** false: x/y only, no heading anywhere (numeric-array only); default true. */
  withHeading?: boolean;
  /** Enabled+autonomous windows; default [{ startS: 1, endS: durationS }]. */
  autoSpans?: SynthSpan[];
  /** 'line': x = 1 + 0.5·τ, y = 2, heading 0 (closed form; drifts off a long field).
   *  'curve': bounded Lissajous inside the field, heading from the tangent. */
  motion?: 'line' | 'curve';
  /** Filler telemetry entries; default 0. */
  telemetryEntries?: number;
  /** Filler sampling rate; default 20. */
  telemetryRateHz?: number;
  /** Pose stamps written twice: the first write is off by +0.3 m in x, the later is the correction. */
  duplicateCount?: number;
  /** Pose records written three positions late (record i is emitted after record i+3). */
  outOfOrderCount?: number;
  /** Spans with NO pose records while the robot keeps moving: real data gaps. */
  dropouts?: SynthSpan[];
  /** Spans where the robot stands still and keeps logging the same pose: no gap, zero velocity. */
  stationary?: SynthSpan[];
  /** Spans where the robot stands still and the logger goes silent: must collapse into a hold, not a gap. */
  silentHolds?: SynthSpan[];
  /** Log-clock instants at which the pose teleports by the SYNTH_RESET_STEP. */
  resets?: number[];
  /** Add NT:/Drive/TargetPose (struct:Pose2d, 20 Hz) as a decoy candidate. */
  decoyTarget?: boolean;
  /** Bytes cut from the tail of the finished file. */
  truncateBytes?: number;
  /** 'timestamp': an impossible timestamp mid-stream (later records ignored).
   *  'payload-length': the last pose record claims more payload than the file holds.
   *  'magic': the container signature is destroyed (must throw a clear ParseError). */
  corrupt?: SynthCorruption;
  /** Free text in the container header (AdvantageKit writes its name here). */
  extraHeader?: string;
}

export type ResolvedSynthOptions = Required<SynthOptions>;

export const SYNTH_LENGTH_TO_M: Record<SynthLengthUnit, number> = { m: 1, cm: 0.01, in: 0.0254, ft: 0.3048 };
export const SYNTH_HEADING_TO_RAD: Record<SynthHeadingUnit, number> = { rad: 1, deg: Math.PI / 180 };
/** The pose teleport a `resets` entry applies (metres and radians in the pose's own units). */
export const SYNTH_RESET_STEP = { dxM: 3, dyM: -1.5, dHeadingRad: Math.PI / 2 } as const;
/** x offset of the FIRST write of a duplicated stamp (metres). */
export const SYNTH_DUPLICATE_OFFSET_M = 0.3;
export const SYNTH_DEFAULT_POSE_NAME = 'NT:/Drivetrain/Pose';
export const SYNTH_DECOY_NAME = 'NT:/Drive/TargetPose';
export const SYNTH_DECOY_RATE_HZ = 20;

export function resolveSynthOptions(options: SynthOptions = {}): ResolvedSynthOptions {
  const durationS = options.durationS ?? 15;
  return {
    seed: options.seed ?? 1,
    durationS,
    poseRateHz: options.poseRateHz ?? 100,
    poseName: options.poseName ?? SYNTH_DEFAULT_POSE_NAME,
    poseKind: options.poseKind ?? 'struct',
    lengthUnit: options.lengthUnit ?? 'm',
    headingUnit: options.headingUnit ?? 'rad',
    withHeading: options.withHeading ?? true,
    autoSpans: (options.autoSpans ?? [{ startS: 1, endS: durationS }]).map((span) => ({
      startS: clamp(span.startS, 0, durationS),
      endS: clamp(span.endS, 0, durationS),
    })),
    motion: options.motion ?? 'line',
    telemetryEntries: nonNegativeInt(options.telemetryEntries, 0),
    telemetryRateHz: options.telemetryRateHz ?? 20,
    duplicateCount: nonNegativeInt(options.duplicateCount, 0),
    outOfOrderCount: nonNegativeInt(options.outOfOrderCount, 0),
    dropouts: (options.dropouts ?? []).map((span) => ({ ...span })),
    stationary: (options.stationary ?? []).map((span) => ({ ...span })),
    silentHolds: (options.silentHolds ?? []).map((span) => ({ ...span })),
    resets: [...(options.resets ?? [])].sort((a, b) => a - b),
    decoyTarget: options.decoyTarget ?? false,
    truncateBytes: nonNegativeInt(options.truncateBytes, 0),
    corrupt: options.corrupt ?? 'none',
    extraHeader: options.extraHeader ?? '',
  };
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/* ------------------------------------------------------------------ */
/* Analytic motion                                                     */
/* ------------------------------------------------------------------ */

export interface SynthPose {
  x: number;
  y: number;
  headingRad: number;
}

function inSpans(tS: number, spans: ReadonlyArray<SynthSpan>): boolean {
  for (const span of spans) {
    if (tS >= span.startS && tS < span.endS) return true;
  }
  return false;
}

/** Motion time: the log clock minus the time spent standing still (frozen inside still spans). */
function motionTime(tS: number, still: ReadonlyArray<SynthSpan>): number {
  let tau = tS;
  for (const span of still) {
    if (tS <= span.startS) break;
    tau -= Math.min(span.endS, tS) - span.startS;
  }
  return tau;
}

function basePose(tau: number, motion: 'line' | 'curve'): SynthPose {
  if (motion === 'curve') {
    // Bounded inside a ~16.5 m × 8.2 m field, |v| ≤ ~1.6 m/s: no step of a
    // 50–250 Hz log can approach the 0.75 m jump threshold.
    const x = 8.2 + 4 * Math.sin(0.35 * tau);
    const y = 4.05 + 2.5 * Math.sin(0.23 * tau + 1);
    const dx = 1.4 * Math.cos(0.35 * tau);
    const dy = 0.575 * Math.cos(0.23 * tau + 1);
    return { x, y, headingRad: Math.atan2(dy, dx) };
  }
  return { x: 1 + 0.5 * tau, y: 2, headingRad: 0 };
}

/** What freezes the motion clock, sorted: the stationary spans, plus every
 *  silent hold widened by one pose period — the robot has already stopped
 *  when the logger falls silent, exactly like a logger that skips unchanged
 *  values, so the last logged pose and the first one after are identical. */
export function synthStillSpans(resolved: ResolvedSynthOptions): SynthSpan[] {
  const period = 1 / resolved.poseRateHz;
  return [
    ...resolved.stationary.map((span) => ({ ...span })),
    ...resolved.silentHolds.map((span) => ({ startS: Math.max(0, span.startS - period), endS: span.endS })),
  ].sort((a, b) => a.startS - b.startS);
}

/** The robot pose at log-clock t in metres and radians, before unit conversion.
 *  Inside a still span (stationary or silent hold) the pose is the pose at
 *  the span start; motion resumes from there, so nothing jumps. */
export function synthPoseAt(tS: number, resolved: ResolvedSynthOptions, still?: ReadonlyArray<SynthSpan>): SynthPose {
  const pose = basePose(motionTime(tS, still ?? synthStillSpans(resolved)), resolved.motion);
  let { x, y, headingRad } = pose;
  for (const resetAt of resolved.resets) {
    if (tS >= resetAt) {
      x += SYNTH_RESET_STEP.dxM;
      y += SYNTH_RESET_STEP.dyM;
      headingRad += SYNTH_RESET_STEP.dHeadingRad;
    }
  }
  return { x, y, headingRad };
}

/* ------------------------------------------------------------------ */
/* Byte-exact writer                                                   */
/* ------------------------------------------------------------------ */

const ENCODER = new TextEncoder();

/** Where a record starts, for corrupting it after the fact. */
export interface SynthWriteMark {
  offset: number;
  headerByte: number;
}

class ByteWriter {
  private buffer: ArrayBuffer;
  private view: DataView;
  private length = 0;

  constructor(capacity: number) {
    this.buffer = new ArrayBuffer(Math.max(4096, capacity));
    this.view = new DataView(this.buffer);
  }

  u8(value: number): void {
    this.reserve(1);
    this.view.setUint8(this.length, value & 0xff);
    this.length += 1;
  }

  u32(value: number): void {
    this.reserve(4);
    this.view.setUint32(this.length, value >>> 0, true);
    this.length += 4;
  }

  text(value: string): void {
    const bytes = ENCODER.encode(value);
    this.u32(bytes.length);
    this.raw(bytes);
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    new Uint8Array(this.buffer, this.length, bytes.length).set(bytes);
    this.length += bytes.length;
  }

  /** Data record with minimal field widths, like the reference writer. */
  record(entryId: number, timestampUs: number, values: readonly number[]): SynthWriteMark {
    const payloadLength = values.length * 8;
    const idLength = widthFor(entryId, 4);
    const sizeLength = widthFor(payloadLength, 4);
    const timestampLength = widthFor(timestampUs, 8);
    const headerLength = 1 + idLength + sizeLength + timestampLength;
    this.reserve(headerLength + payloadLength);
    const offset = this.length;
    const headerByte = ((idLength - 1) | ((sizeLength - 1) << 2) | ((timestampLength - 1) << 4)) & 0x7f;
    this.view.setUint8(offset, headerByte);
    writeVar(this.view, offset + 1, entryId, idLength);
    writeVar(this.view, offset + 1 + idLength, payloadLength, sizeLength);
    writeVar(this.view, offset + 1 + idLength + sizeLength, timestampUs, timestampLength);
    let cursor = offset + headerLength;
    for (const value of values) {
      this.view.setFloat64(cursor, value, true);
      cursor += 8;
    }
    this.length = cursor;
    return { offset, headerByte };
  }

  /** Data record with a raw payload (control records, schemas, booleans). */
  recordRaw(entryId: number, timestampUs: number, payload: Uint8Array): void {
    const idLength = widthFor(entryId, 4);
    const sizeLength = widthFor(payload.length, 4);
    const timestampLength = widthFor(timestampUs, 8);
    const headerLength = 1 + idLength + sizeLength + timestampLength;
    this.reserve(headerLength + payload.length);
    const offset = this.length;
    const headerByte = ((idLength - 1) | ((sizeLength - 1) << 2) | ((timestampLength - 1) << 4)) & 0x7f;
    this.view.setUint8(offset, headerByte);
    writeVar(this.view, offset + 1, entryId, idLength);
    writeVar(this.view, offset + 1 + idLength, payload.length, sizeLength);
    writeVar(this.view, offset + 1 + idLength + sizeLength, timestampUs, timestampLength);
    this.length = offset + headerLength;
    this.raw(payload);
  }

  /** Data record with full 4/4/8-byte widths: a 17-byte header (as the
   *  reference reader's wide path), then the double payload. */
  recordWide(entryId: number, timestampUs: number, values: readonly number[]): void {
    this.reserve(17 + values.length * 8);
    const offset = this.length;
    this.view.setUint8(offset, 0b1111_1111);
    writeVar(this.view, offset + 1, entryId, 4);
    writeVar(this.view, offset + 5, values.length * 8, 4);
    writeVar(this.view, offset + 9, timestampUs, 8);
    let cursor = offset + 17;
    for (const value of values) {
      this.view.setFloat64(cursor, value, true);
      cursor += 8;
    }
    this.length = cursor;
  }

  /** Overwrite a record's payload-length field with the largest value its width holds. */
  corruptPayloadLength(mark: SynthWriteMark): void {
    const idLength = (mark.headerByte & 0x03) + 1;
    const sizeLength = ((mark.headerByte >> 2) & 0x03) + 1;
    for (let i = 0; i < sizeLength; i++) this.view.setUint8(mark.offset + 1 + idLength + i, 0xff);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buffer, 0, this.length).slice();
  }

  private reserve(extra: number): void {
    if (this.length + extra <= this.buffer.byteLength) return;
    let capacity = this.buffer.byteLength * 2;
    while (capacity < this.length + extra) capacity *= 2;
    const next = new ArrayBuffer(capacity);
    new Uint8Array(next).set(new Uint8Array(this.buffer, 0, this.length));
    this.buffer = next;
    this.view = new DataView(next);
  }
}

function widthFor(value: number, maximum: number): number {
  for (let length = 1; length < maximum; length++) {
    if (value < 2 ** (8 * length)) return length;
  }
  return maximum;
}

/** Little-endian base-256 integer; floor division keeps 2^53 − 1 exact without BigInt. */
function writeVar(view: DataView, offset: number, value: number, length: number): void {
  let rest = value;
  for (let i = 0; i < length; i++) {
    view.setUint8(offset + i, rest % 256);
    rest = Math.floor(rest / 256);
  }
}

function u32Bytes(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function lengthPrefixed(text: string | Uint8Array): number[] {
  const bytes = typeof text === 'string' ? ENCODER.encode(text) : text;
  return [...u32Bytes(bytes.length), ...bytes];
}

/** ControlWord payload per the logged schema: mode @56, enabled @58, LSB-first. */
function controlWordBytes(autonomous: boolean, enabled: boolean): Uint8Array {
  let whole = BigInt(autonomous ? 1 : 2) << 56n;
  if (enabled) whole |= 1n << 58n;
  const bytes: number[] = [];
  for (let i = 0; i < 8; i++) bytes.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return new Uint8Array(bytes);
}

/** mulberry32: tiny, seedable, identical on every platform. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function microseconds(tS: number): number {
  return Math.round(tS * 1e6);
}

/** `count` distinct indices in [0, limit), evenly spread, at least `spacing` apart, ascending. */
function spreadIndices(count: number, limit: number, spacing: number): number[] {
  const out: number[] = [];
  const usable = Math.max(0, Math.min(count, Math.floor(limit / spacing)));
  for (let k = 0; k < usable; k++) {
    const index = Math.floor(((k + 0.5) * limit) / usable);
    if (out.length === 0 || index - out[out.length - 1]! >= spacing) out.push(index);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Generator                                                           */
/* ------------------------------------------------------------------ */

/** One pose record exactly as the writer emits it (source units, file order). */
export interface SynthPlannedRecord {
  timestampUs: number;
  /** [x, y, heading] or [x, y] in the pose's source units. */
  values: number[];
  /** The first write of a duplicated stamp: off in x, superseded by the record right after it. */
  stale: boolean;
}

/**
 * The pose stream of a log in file order: samples on the pose clock minus
 * dropouts and silent holds, late writes swapped three positions forward,
 * duplicated stamps inserted. Tests use it as the oracle for "what the
 * writer wrote" — what the reader must keep is the last write per stamp.
 */
export function planPoseRecords(resolved: ResolvedSynthOptions): SynthPlannedRecord[] {
  const poseCount = Math.floor(resolved.durationS * resolved.poseRateHz + 1e-9) + 1;
  const withHeading = resolved.poseKind === 'struct' || resolved.withHeading;
  const sourcePerM = 1 / SYNTH_LENGTH_TO_M[resolved.lengthUnit];
  const sourcePerRad = 1 / SYNTH_HEADING_TO_RAD[resolved.headingUnit];
  const still = synthStillSpans(resolved);
  const records: SynthPlannedRecord[] = [];
  for (let index = 0; index < poseCount; index++) {
    const tS = index / resolved.poseRateHz;
    if (inSpans(tS, resolved.dropouts) || inSpans(tS, resolved.silentHolds)) continue;
    const pose = synthPoseAt(tS, resolved, still);
    const values = [pose.x * sourcePerM, pose.y * sourcePerM];
    if (withHeading) values.push(pose.headingRad * sourcePerRad);
    records.push({ timestampUs: microseconds(tS), values, stale: false });
  }

  // Late writes: record i is emitted three positions later. Selected indices
  // are spread and never within 3 of each other, so swaps do not cancel.
  for (const index of spreadIndices(resolved.outOfOrderCount, records.length - 3, 4)) {
    const current = records[index]!;
    records[index] = records[index + 3]!;
    records[index + 3] = current;
  }
  // Duplicates: the same stamp twice, the first write off in x. Applied from
  // the end so earlier indices keep pointing at their record.
  const duplicateIndices = spreadIndices(resolved.duplicateCount, records.length, 4);
  for (let k = duplicateIndices.length - 1; k >= 0; k--) {
    const index = duplicateIndices[k]!;
    const original = records[index]!;
    const first: SynthPlannedRecord = { timestampUs: original.timestampUs, values: [...original.values], stale: true };
    first.values[0] = first.values[0]! + SYNTH_DUPLICATE_OFFSET_M * sourcePerM;
    records.splice(index, 1, first, { ...original, stale: false });
  }
  return records;
}

/** One pose a reader must produce, in metres and radians on the window clock. */
export interface SynthExpectedSample {
  t: number;
  x: number;
  y: number;
  heading: number;
}

/**
 * The pose stream inside a log-clock window as a correct reader must return
 * it: per stamp the LAST write (a correction supersedes the stale one), in
 * metres and radians, t=0 at the window start. Tests and the bench compare
 * product output against this; it encodes the format's promise, not the
 * parser's implementation.
 */
export function synthExpectedSamples(resolved: ResolvedSynthOptions, startS: number, endS: number): SynthExpectedSample[] {
  const lengthFactor = SYNTH_LENGTH_TO_M[resolved.lengthUnit];
  const headingFactor = SYNTH_HEADING_TO_RAD[resolved.headingUnit];
  const startUs = Math.round(startS * 1e6);
  const endUs = Math.round(endS * 1e6);
  const perStamp = new Map<number, SynthPlannedRecord>();
  for (const record of planPoseRecords(resolved)) {
    if (record.timestampUs >= startUs && record.timestampUs <= endUs) perStamp.set(record.timestampUs, record);
  }
  return [...perStamp.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([timestampUs, record]) => ({
      t: (timestampUs - startUs) / 1e6,
      x: record.values[0]! * lengthFactor,
      y: record.values[1]! * lengthFactor,
      heading: (record.values[2] ?? 0) * headingFactor,
    }));
}

/**
 * Build one synthetic log. Throws RangeError for options no log can express
 * (a non-positive rate, an auto span that is not a real window, units on a
 * struct pose) — a generator that silently ignored a parameter would let a
 * test pass for the wrong reason.
 */
export function buildSyntheticWpilog(options: SynthOptions = {}): Uint8Array {
  const resolved = resolveSynthOptions(options);
  if (!(resolved.durationS > 0)) throw new RangeError('durationS must be positive');
  if (resolved.poseRateHz < 1 || resolved.telemetryRateHz < 1) throw new RangeError('rates must be at least 1 Hz');
  for (const span of resolved.autoSpans) {
    if (!(span.endS > span.startS)) throw new RangeError(`auto span must be a real window: ${span.startS}..${span.endS}`);
  }
  if (resolved.poseKind === 'struct' && (resolved.lengthUnit !== 'm' || resolved.headingUnit !== 'rad')) {
    throw new RangeError('struct:Pose2d is metres and radians — units apply to the numeric-array pose only');
  }

  const telemetryCount = Math.floor(resolved.durationS * resolved.telemetryRateHz + 1e-9) + 1;
  const decoyCount = Math.floor(resolved.durationS * SYNTH_DECOY_RATE_HZ + 1e-9) + 1;
  const records = planPoseRecords(resolved);

  const writer = new ByteWriter(
    4096 +
      records.length * (records[0]?.values.length ?? 3) * 8 * 2 +
      resolved.telemetryEntries * (telemetryCount * 32 + 96) +
      (resolved.decoyTarget ? decoyCount * 40 : 0),
  );

  // Container header: magic, version 1.0, extra header.
  writer.raw(ENCODER.encode('WPILOG'));
  writer.u8(0);
  writer.u8(1);
  const extra = ENCODER.encode(resolved.extraHeader);
  writer.u32(extra.length);
  writer.raw(extra);

  const startEntry = (name: string, type: string, metadata = ''): number => {
    const id = nextEntryId++;
    writer.recordRaw(0, 0, new Uint8Array([0, ...u32Bytes(id), ...lengthPrefixed(name), ...lengthPrefixed(type), ...lengthPrefixed(metadata)]));
    return id;
  };
  let nextEntryId = 1;

  const schema = (name: string, text: string): void => {
    const id = startEntry(`NT:/.schema/struct:${name}`, 'structschema');
    writer.recordRaw(id, 0, ENCODER.encode(text));
  };
  schema('Pose2d', SYNTH_SCHEMAS.pose2d);
  schema('Translation2d', SYNTH_SCHEMAS.translation2d);
  schema('Rotation2d', SYNTH_SCHEMAS.rotation2d);
  schema('ControlWord', SYNTH_SCHEMAS.controlWord);

  // Telemetry filler. Kinds cycle so a bench log has the mix a real
  // driver-station log has; only the struct kind is probed by the inspector.
  const random = prng(resolved.seed);
  const telemetryKinds = ['struct', 'double', 'double[]', 'boolean'] as const;
  for (let index = 0; index < resolved.telemetryEntries; index++) {
    const kind = telemetryKinds[index % telemetryKinds.length]!;
    let id: number;
    if (kind === 'struct') {
      if (index === 0) schema('SwerveModuleState', SYNTH_SCHEMAS.swerveModuleState);
      id = startEntry(`NT:/Drive/Module${index % 4}/State${index}`, 'struct:SwerveModuleState');
    } else if (kind === 'double') {
      id = startEntry(`NT:/Telemetry/Voltage${index}`, 'double');
    } else if (kind === 'double[]') {
      id = startEntry(`NT:/Telemetry/Accel${index}`, 'double[]');
    } else {
      id = startEntry(`NT:/Telemetry/Flag${index}`, 'boolean');
    }
    for (let sample = 0; sample < telemetryCount; sample++) {
      const value = random();
      const tS = sample / resolved.telemetryRateHz;
      if (kind === 'struct') writer.record(id, microseconds(tS), [value * 5, (value - 0.5) * Math.PI]);
      else if (kind === 'double') writer.record(id, microseconds(tS), [value * 13]);
      else if (kind === 'double[]') writer.record(id, microseconds(tS), [value, value - 0.5, value - 0.25]);
      else writer.recordRaw(id, microseconds(tS), new Uint8Array([value < 0.5 ? 0 : 1]));
    }
  }

  // Control word: disabled before the first window, autonomous+enabled inside, disabled after.
  const control = startEntry('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  let controlCursor = 0;
  for (const span of resolved.autoSpans) {
    if (span.startS > controlCursor) writer.recordRaw(control, microseconds(controlCursor), controlWordBytes(false, false));
    writer.recordRaw(control, microseconds(span.startS), controlWordBytes(true, true));
    writer.recordRaw(control, microseconds(span.endS), controlWordBytes(false, false));
    controlCursor = span.endS;
  }

  if (resolved.decoyTarget) {
    const decoy = startEntry(SYNTH_DECOY_NAME, 'struct:Pose2d');
    for (let sample = 0; sample < decoyCount; sample++) {
      writer.record(decoy, microseconds(sample / SYNTH_DECOY_RATE_HZ), [8, 8, 0]);
    }
  }

  const poseEntry = startEntry(
    resolved.poseName,
    resolved.poseKind === 'struct' ? 'struct:Pose2d' : 'double[]',
    JSON.stringify({ unit: resolved.lengthUnit, source: 'synthetic' }),
  );
  // 'timestamp': a record with an impossible timestamp lands in the middle of
  // the pose stream, so every later record is lost. 'payload-length': the
  // LAST pose record claims more payload than the file holds.
  const corruptAt = Math.floor(records.length / 2);
  let lastMark: SynthWriteMark | null = null;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (resolved.corrupt === 'timestamp' && index === corruptAt) {
      writer.recordWide(poseEntry, Number.MAX_SAFE_INTEGER, record.values);
    }
    lastMark = writer.record(poseEntry, record.timestampUs, record.values);
  }
  if (resolved.corrupt === 'payload-length' && lastMark) writer.corruptPayloadLength(lastMark);

  let bytes = writer.bytes();
  if (resolved.truncateBytes > 0) bytes = bytes.subarray(0, Math.max(0, bytes.length - resolved.truncateBytes));
  if (resolved.corrupt === 'magic') {
    bytes = bytes.slice();
    bytes.set(ENCODER.encode('NOTLOG'), 0);
  }
  return bytes;
}
