/**
 * Log compatibility regression (task r3-log-compat-verify, 2026-12-29).
 *
 * Deterministic cases shaped after the FRC logging ecosystems a real team
 * log arrives in — WPILib DataLog / AdvantageKit, DogLog / YAGSL /
 * PathPlanner / Choreo naming, CTRE Phoenix 6 signal-logger conversions, the
 * DS-signal fallbacks, damaged containers and the `.hoot` header probe. Every
 * input is built here byte for byte from the public WPILib DataLog File
 * Format 1.0 and the product's own verified schema strings; every count,
 * time, unit and ranking below is a closed-form expectation, never a value
 * read back from the parser. Nothing is read from outside the repo except the
 * committed DogLog sample, so the default `npm test` stays fast and offline.
 *
 * What this file does NOT claim:
 *   - Entry names follow the naming habits of each framework's public
 *     examples; they pin the product's ranking heuristics, not the exact
 *     field names of any framework version.
 *   - The Pose3d / Rotation3d / Quaternion struct texts are deterministic
 *     stubs built on WPILib's public naming; they were not byte-verified
 *     against an upstream log in this task.
 *   - The protobuf descriptor is a hand-encoded FileDescriptorProto in the
 *     public descriptor wire shape, message/field names after WPILib's
 *     wpimath Pose2d protobuf.
 *   - 字节级探测已测，真实 `.hoot` 实体文件与 owlet 桌面转换未验。
 *
 * The shared verification chain (scripts/log-bench/compat.ts) is exercised
 * with the Core source modules, including its negative controls, so the
 * `compat` driver can never pass on a silent detector.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ParseError,
  deserializeSession,
  detectCollisions,
  extractWpilogTrajectory,
  inspectWpilog,
  isHootFileName,
  makeSession,
  probeHootFile,
  serializeSession,
} from '../src';
import type { Trajectory } from '../src';
import { HOOT_COMPLIANCY_OFFSET, HOOT_MIN_COMPLIANCY } from '../src/parsers/hoot';
import { getWpilogScanCount, resetWpilogScanCount } from '../src/parsers/wpilog/container';
import {
  COMPAT_FIXED_FIXTURES,
  COMPAT_MAX_INSPECT_SCANS,
  checkTrajectoryHealth,
  isHootConvertedName,
  negativeControlsAllCaught,
  runNegativeControls,
  trajectoryHealthy,
  verifyHootBytes,
  verifyWpilogBytes,
} from '../../../scripts/log-bench/compat';
import type { CompatProductApi } from '../../../scripts/log-bench/compat';
import { buildSyntheticWpilog } from '../../../scripts/log-bench/synth';

/* ------------------------------------------------------------------ */
/* Byte-exact WPILOG writer (same public format as wpilog.test.ts)      */
/* ------------------------------------------------------------------ */

const utf8 = (text: string): number[] => [...new TextEncoder().encode(text)];

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function str(value: string): number[] {
  const bytes = utf8(value);
  return [...u32(bytes.length), ...bytes];
}

function f64(...values: number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
  }
  return out;
}

function widthFor(value: number, max: number): number {
  for (let len = 1; len < max; len++) {
    if (value < 2 ** (8 * len)) return len;
  }
  return max;
}

class WpilogWriter {
  private chunks: number[];
  private nextId = 1;

  constructor(extraHeader = '') {
    const extra = utf8(extraHeader);
    this.chunks = [...[...'WPILOG'].map((c) => c.charCodeAt(0)), 0x00, 0x01, ...u32(extra.length), ...extra];
  }

  start(name: string, type: string, metadata = ''): number {
    const id = this.nextId++;
    this.record(0, 0, [0, ...u32(id), ...str(name), ...str(type), ...str(metadata)]);
    return id;
  }

  /** SetMetadata control record (type 2). */
  setMetadata(entryId: number, metadata: string): void {
    this.record(0, 0, [2, ...u32(entryId), ...str(metadata)]);
  }

  data(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    this.record(entryId, timestampUs, payload);
  }

  /** A data record whose header uses full 4/4/8-byte widths (needed for an out-of-range timestamp). */
  dataWide(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    this.chunks.push(0b1111_1111);
    this.pushVar(entryId, 4);
    this.pushVar(payload.length, 4);
    this.pushVar(timestampUs, 8);
    for (let i = 0; i < payload.length; i++) this.chunks.push(payload[i]!);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }

  private record(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    const idLen = widthFor(entryId, 4);
    const sizeLen = widthFor(payload.length, 4);
    const tsLen = widthFor(timestampUs, 8);
    this.chunks.push(((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4)) & 0x7f);
    this.pushVar(entryId, idLen);
    this.pushVar(payload.length, sizeLen);
    this.pushVar(timestampUs, tsLen);
    for (let i = 0; i < payload.length; i++) this.chunks.push(payload[i]!);
  }

  private pushVar(value: number, len: number): void {
    for (let i = 0; i < len; i++) this.chunks.push(Math.floor(value / 2 ** (8 * i)) % 256);
  }
}

/* Struct texts verified in wpilog.test.ts (wpiutil struct format, ControlWord bit layout). */
const POSE2D = 'Translation2d translation;Rotation2d rotation';
const TRANSLATION2D = 'double x;double y';
const ROTATION2D = 'double value';
const CONTROL_WORD =
  'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;';

/** ControlWord payload: robotMode @56, enabled @58, LSB-first. */
function controlWord(mode: 'auto' | 'tele', enabled: boolean): number[] {
  const whole = BigInt(mode === 'auto' ? 1 : 2) << 56n | (enabled ? 1n << 58n : 0n);
  const bytes: number[] = [];
  for (let i = 0; i < 8; i++) bytes.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return bytes;
}

const pose2d = (x: number, y: number, rotation: number): number[] => f64(x, y, rotation);
const bool = (value: boolean): number[] => [value ? 1 : 0];

interface Stamp {
  tS: number;
  x: number;
  y: number;
  headingRad?: number;
}

const us = (tS: number): number => Math.round(tS * 1e6);

function writePoses(writer: WpilogWriter, entryId: number, stamps: readonly Stamp[], encode: (s: Stamp) => number[] = (s) => pose2d(s.x, s.y, s.headingRad ?? 0)): void {
  for (const stamp of stamps) writer.data(entryId, us(stamp.tS), encode(stamp));
}

/** x = tS (so every sample moves at exactly 1 m/s along +x), y = 2, heading 0. */
const lineStamps = (count: number, stepS = 0.5, fromS = 0): Stamp[] =>
  Array.from({ length: count }, (_, i) => ({ tS: fromS + i * stepS, x: fromS + i * stepS, y: 2, headingRad: 0 }));

/** Register the Pose2d trio and ControlWord, NT-prefixed unless `bare` (AdvantageKit logs bare schema names). */
function registerSchemas(writer: WpilogWriter, { bare = false, controlWord = true, extra }: { bare?: boolean; controlWord?: boolean; extra?: Record<string, string> } = {}): void {
  const prefix = bare ? '' : 'NT:';
  const schemas: Record<string, string> = {
    Pose2d: POSE2D,
    Translation2d: TRANSLATION2D,
    Rotation2d: ROTATION2D,
    ...(controlWord ? { ControlWord: CONTROL_WORD } : {}),
    ...(extra ?? {}),
  };
  for (const [name, text] of Object.entries(schemas)) {
    const id = writer.start(`${prefix}/.schema/struct:${name}`, 'structschema');
    writer.data(id, 0, utf8(text));
  }
}

function writeControlWord(writer: WpilogWriter, name: string, samples: ReadonlyArray<{ tS: number; enabled: boolean; auto: boolean }>): void {
  const id = writer.start(name, 'struct:ControlWord');
  for (const sample of samples) writer.data(id, us(sample.tS), controlWord(sample.auto ? 'auto' : 'tele', sample.enabled));
}

function writeBoolean(writer: WpilogWriter, name: string, samples: ReadonlyArray<{ tS: number; value: boolean }>): void {
  const id = writer.start(name, 'boolean');
  for (const sample of samples) writer.data(id, us(sample.tS), bool(sample.value));
}

const AUTO_1_TO_14 = [
  { tS: 0, enabled: false, auto: false },
  { tS: 1, enabled: true, auto: true },
  { tS: 14, enabled: false, auto: false },
];

function extract(bytes: Uint8Array, inspection: ReturnType<typeof inspectWpilog>, entryId: number, options: Partial<Parameters<typeof extractWpilogTrajectory>[2]> = {}): Trajectory {
  return extractWpilogTrajectory(bytes, inspection, {
    pose: { mode: 'candidate', entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 },
    lengthUnit: 'm',
    headingUnit: 'rad',
    name: 'compat.wpilog',
    ...options,
  });
}

/** Every sample of a 1 m/s line: exact finite differences, zero lateral and angular speed. */
function expectLine(trajectory: Trajectory, firstT: number, firstX: number, count: number, stepS: number): void {
  expect(trajectory.samples).toHaveLength(count);
  trajectory.samples.forEach((sample, i) => {
    expect(sample.t).toBeCloseTo(firstT + i * stepS, 9);
    expect(sample.x).toBeCloseTo(firstX + i * stepS, 9);
    expect(sample.y).toBe(2);
    expect(sample.heading).toBe(0);
    expect(sample.vx).toBeCloseTo(1, 9);
    expect(sample.vy).toBe(0);
    expect(sample.omega).toBe(0);
  });
  expect(trajectory.durationS).toBeCloseTo(firstT + (count - 1) * stepS, 9);
  expect(trajectory.source).toBe('wpilog');
  expect(trajectory.timingSource).toBe('logged');
  expect(trajectoryHealthy(checkTrajectoryHealth(trajectory))).toBe(true);
}

/** Save → load must give back the same trajectory bit for bit. */
function expectRoundTrip(trajectory: Trajectory): void {
  const text = serializeSession([makeSession(trajectory, 0)], 'rebuilt-2026');
  const restored = deserializeSession(text).robots[0]!.trajectory;
  expect(restored.samples).toEqual(trajectory.samples);
  expect(restored.gaps).toEqual(trajectory.gaps);
  expect(restored.source).toBe('wpilog');
  expect(restored.timingSource).toBe('logged');
  expect(restored.durationS).toBe(trajectory.durationS);
  const robot = makeSession(trajectory, 0);
  expect(detectCollisions([robot])).toEqual([]);
  const pair = detectCollisions([robot, makeSession(trajectory, 1)]);
  expect(pair.length).toBeGreaterThan(0);
  expect(pair[0]!.startT).toBe(0);
  expect(pair[pair.length - 1]!.endT).toBeGreaterThanOrEqual(trajectory.durationS - 0.05);
}

/* ------------------------------------------------------------------ */
/* Protobuf helpers (public descriptor wire shape, hand-encoded)       */
/* ------------------------------------------------------------------ */

const TYPE_DOUBLE = 1;
const TYPE_MESSAGE = 11;

function pbVarint(value: number | bigint): number[] {
  let v = BigInt(value);
  const out: number[] = [];
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

const pbTag = (field: number, wire: number): number[] => pbVarint(field * 8 + wire);
const pbVarintField = (field: number, value: number): number[] => [...pbTag(field, 0), ...pbVarint(value)];
const pbLen = (field: number, payload: number[]): number[] => [...pbTag(field, 2), ...pbVarint(payload.length), ...payload];
const pbStr = (field: number, text: string): number[] => pbLen(field, utf8(text));
const pbDouble = (field: number, value: number): number[] => [...pbTag(field, 1), ...f64(value)];

function pbField(name: string, number: number, type: number, typeName?: string): number[] {
  return [...pbStr(1, name), ...pbVarintField(3, number), ...pbVarintField(4, 1), ...pbVarintField(5, type), ...(typeName ? pbStr(6, typeName) : [])];
}

const pbMessage = (name: string, fields: number[][]): number[] => [...pbStr(1, name), ...fields.flatMap((field) => pbLen(2, field))];
const pbFile = (pkg: string, messages: number[][]): number[] => [...pbStr(1, 'wpimath.proto'), ...pbStr(2, pkg), ...messages.flatMap((message) => pbLen(4, message))];

/** FileDescriptorProto for wpi.math.{Pose2d,Translation2d,Rotation2d} in WPILib's public shape. */
function pose2dFileDescriptor(): Uint8Array {
  return new Uint8Array(pbFile('wpi.math', [
    pbMessage('Pose2d', [pbField('translation', 1, TYPE_MESSAGE, '.wpi.math.Translation2d'), pbField('rotation', 2, TYPE_MESSAGE, '.wpi.math.Rotation2d')]),
    pbMessage('Translation2d', [pbField('x', 1, TYPE_DOUBLE), pbField('y', 2, TYPE_DOUBLE)]),
    pbMessage('Rotation2d', [pbField('value', 1, TYPE_DOUBLE)]),
  ]));
}

const pbPose2d = (x: number, y: number, value: number): number[] => [
  ...pbLen(1, [...pbDouble(1, x), ...pbDouble(2, y)]),
  ...pbLen(2, pbDouble(1, value)),
];

/* ------------------------------------------------------------------ */
/* Shared chain api (Core source modules)                              */
/* ------------------------------------------------------------------ */

const api: CompatProductApi = {
  inspectWpilog,
  extractWpilogTrajectory,
  makeSession,
  serializeSession,
  deserializeSession,
  detectCollisions,
  probeHootFile,
  isHootFileName,
  hootCompliancyOffset: HOOT_COMPLIANCY_OFFSET,
  hootMinCompliancy: HOOT_MIN_COMPLIANCY,
  scanCounter: { reset: resetWpilogScanCount, get: getWpilogScanCount },
};

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/* ------------------------------------------------------------------ */
/* WPILib DataLog / AdvantageKit shapes                                */
/* ------------------------------------------------------------------ */

describe('log compat · AdvantageKit / WPILib DataLog shapes', () => {
  it('recognizes the AdvantageKit extra header and ranks /Odometry and /RealOutputs poses above the target decoy', () => {
    const writer = new WpilogWriter('AdvantageKit');
    registerSchemas(writer, { bare: true, controlWord: false });
    writeBoolean(writer, 'DriverStation/Enabled', [{ tS: 0, value: false }, { tS: 1, value: true }, { tS: 14, value: false }]);
    writeBoolean(writer, 'DriverStation/Autonomous', [{ tS: 0, value: false }, { tS: 0.5, value: true }, { tS: 14.5, value: false }]);
    writePoses(writer, writer.start('/RealOutputs/Drivetrain/Pose', 'struct:Pose2d'), lineStamps(31));
    writePoses(writer, writer.start('/Odometry/RobotPose', 'struct:Pose2d'), lineStamps(31));
    writePoses(writer, writer.start('/RealOutputs/Drivetrain/TargetPose', 'struct:Pose2d'), lineStamps(31));

    const inspection = inspectWpilog(writer.bytes(), 'ak.wpilog');
    expect(inspection.advantageKit).toBe(true);
    expect(inspection.header.extraHeader).toBe('AdvantageKit');
    expect(inspection.schemas.layouts.has('Pose2d')).toBe(true);
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]).toMatchObject({ startUs: 1_000_000, endUs: 14_000_000, source: 'DriverStation signals' });

    // Both measured poses score 5 (31 records < 50, 15 s span, measured name, struct, heading)
    // and tie-break on name; the target decoy scores -1 and lands last.
    expect(inspection.candidates.map((c) => c.entryName)).toEqual([
      '/Odometry/RobotPose',
      '/RealOutputs/Drivetrain/Pose',
      '/RealOutputs/Drivetrain/TargetPose',
    ]);
    expect(inspection.candidates.map((c) => c.score)).toEqual([5, 5, -1]);
    expect(inspection.candidates.map((c) => c.likelyTarget)).toEqual([false, false, true]);

    const top = inspection.candidates[0]!;
    const trajectory = extract(writer.bytes(), inspection, top.entryId);
    expectLine(trajectory, 0, 1, 27, 0.5);
    expect(trajectory.warnings).toEqual([]);
    expectRoundTrip(trajectory);
  });

  it('decodes a protobuf Pose2d through its FileDescriptorProto schema entry', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    const schema = writer.start('NT:/.schema/proto:wpi.math.Pose2d', 'proto:wpi.math.Pose2d');
    writer.data(schema, 0, [...pose2dFileDescriptor()]);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const id = writer.start('NT:/Vision/ProtobufPose', 'proto:wpi.math.Pose2d');
    writePoses(writer, id, lineStamps(31), (s) => pbPose2d(s.x, s.y, s.headingRad ?? 0));

    const inspection = inspectWpilog(writer.bytes(), 'proto.wpilog');
    const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Vision/ProtobufPose');
    expect(candidate).toBeDefined();
    expect(candidate!.kind).toBe('proto-pose');
    expect(candidate!.hasHeading).toBe(true);
    expect(candidate!.preview[0]).toMatchObject({ tS: 0, x: 0, y: 2, headingRad: 0 });
    const trajectory = extract(writer.bytes(), inspection, candidate!.entryId);
    expectLine(trajectory, 0, 1, 27, 0.5);
    expectRoundTrip(trajectory);
  });

  it('offers struct:Pose2d[] with its element count and extracts element N from the same records', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const id = writer.start('NT:/SmartDashboard/Field2d/RobotPoses', 'struct:Pose2d[]');
    writePoses(writer, id, lineStamps(31), (s) => [...pose2d(s.x, s.y, 0), ...pose2d(10, 10, 0), ...pose2d(11, 11, 0)]);

    const inspection = inspectWpilog(writer.bytes(), 'array.wpilog');
    const candidate = inspection.candidates.find((c) => c.kind === 'struct-pose-array');
    expect(candidate).toBeDefined();
    expect(candidate!.elementCount).toBe(3);
    expect(candidate!.likelyTarget).toBe(false);
    // "RobotPoses" carries a heading on element 0; the picker defaults to the robot slot.
    // Preview = first / middle (record 16 of 31, t = 7.5 s) / last decoded pose.
    expect(candidate!.preview.map((p) => p.tS)).toEqual([0, 7.5, 15]);
    expect(candidate!.preview[1]).toMatchObject({ x: 7.5, y: 2, headingRad: 0 });

    const robot = extract(writer.bytes(), inspection, candidate!.entryId, { pose: { mode: 'candidate', entryId: candidate!.entryId, elementIndex: 0 } });
    expectLine(robot, 0, 1, 27, 0.5);
    const third = extract(writer.bytes(), inspection, candidate!.entryId, { pose: { mode: 'candidate', entryId: candidate!.entryId, elementIndex: 2 } });
    expect(third.samples.every((sample) => sample.x === 11 && sample.y === 11)).toBe(true);
    expect(third.samples).toHaveLength(27);
    expectRoundTrip(robot);
  });

  it('reads double[] poses with cm / in / ft length units and flags out-of-field previews', () => {
    const factors: Record<string, number> = { m: 1, cm: 100, in: 1 / 0.0254, ft: 1 / 0.3048 };
    for (const [unit, factor] of Object.entries(factors)) {
      const writer = new WpilogWriter();
      registerSchemas(writer);
      writeControlWord(writer, 'NT:/DriverStation/ControlWord', [{ tS: 0, enabled: true, auto: true }, { tS: 2, enabled: false, auto: false }]);
      const id = writer.start('NT:/Odometry/Pose', 'double[]', `{"unit":"${unit}"}`);
      // x(t) = 1.5 m + 1 m/s · t, y = 2.5 m, heading = π/2 rad — written in the entry's unit.
      writePoses(writer, id, lineStamps(5, 0.5), (s) => f64((1.5 + s.tS) * factor, 2.5 * factor, Math.PI / 2));

      const inspection = inspectWpilog(writer.bytes(), `${unit}.wpilog`);
      const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Odometry/Pose');
      expect(candidate, unit).toBeDefined();
      expect(candidate!.kind).toBe('numeric-array');
      expect(candidate!.unitHint).toBe(unit);
      expect(candidate!.hasHeading).toBe(true);
      // Previews stay in the entry's unit: cm and in values sit far outside a ~17 m field, m and ft do not.
      expect(candidate!.outOfFieldRange).toBe(3.5 * factor > 50 || 2.5 * factor > 50);
      expect(candidate!.preview[0]!.x).toBeCloseTo(1.5 * factor, 9);

      const trajectory = extract(writer.bytes(), inspection, candidate!.entryId, { lengthUnit: unit as 'm', headingUnit: 'rad' });
      expect(trajectory.samples).toHaveLength(5);
      for (const [i, sample] of trajectory.samples.entries()) {
        expect(sample.x).toBeCloseTo(1.5 + i * 0.5, 9);
        expect(sample.y).toBeCloseTo(2.5, 9);
        expect(sample.heading).toBeCloseTo(Math.PI / 2, 9);
        expect(sample.vx).toBeCloseTo(1, 9);
        expect(sample.vy).toBe(0);
        expect(sample.omega).toBe(0);
      }
      expect(trajectory.warnings).toEqual([]);
    }
  });

  it('converts a degree heading when the user selects deg, and keeps a heading-less array explicit', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', [{ tS: 0, enabled: true, auto: true }, { tS: 1, enabled: false, auto: false }]);
    const deg = writer.start('NT:/Odometry/Pose', 'double[]', '{"unit":"cm"}');
    writePoses(writer, deg, lineStamps(3, 0.5), (s) => f64((1.5 + s.tS) * 100, 250, 90));
    const flat = writer.start('NT:/Drive/Location', 'double[]');
    writePoses(writer, flat, lineStamps(3, 0.5), (s) => f64(s.x, s.y));

    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'deg.wpilog');
    const degCandidate = inspection.candidates.find((c) => c.entryName === 'NT:/Odometry/Pose')!;
    const inDegrees = extract(bytes, inspection, degCandidate.entryId, { lengthUnit: 'cm', headingUnit: 'deg' });
    expect(inDegrees.samples.every((sample) => Math.abs(sample.heading - Math.PI / 2) < 1e-12)).toBe(true);
    expect(inDegrees.samples[0]!.x).toBeCloseTo(1.5, 9);
    const flatCandidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drive/Location')!;
    expect(flatCandidate.hasHeading).toBe(false);
    expect(flatCandidate.elementCount).toBe(2);
    const headingless = extract(bytes, inspection, flatCandidate.entryId);
    expect(headingless.samples.every((sample) => sample.heading === 0)).toBe(true);
    expect(headingless.warnings).toContain('heading missing in some or all records — rendered as 0 until the first heading sample');

    // A four-element numeric array is never offered as a pose (only 2 / 3 element arrays qualify).
    const four = new WpilogWriter();
    const id = four.start('NT:/Odometry/Pose', 'double[]');
    writePoses(four, id, lineStamps(3, 0.5), (s) => f64(s.x, s.y, 0, 0));
    expect(inspectWpilog(four.bytes(), 'four.wpilog').candidates).toHaveLength(0);
  });

  it('recognizes x/y inside a Pose3d-shaped struct but no heading when the rotation is a quaternion (stub schema)', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer, {
      extra: {
        Translation3d: 'double x;double y;double z',
        Quaternion: 'double w;double x;double y;double z',
        Rotation3d: 'Quaternion q',
        Pose3d: 'Translation3d translation;Rotation3d rotation',
      },
    });
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const id = writer.start('NT:/Vision/EstimatedPose3d', 'struct:Pose3d');
    writePoses(writer, id, lineStamps(31), (s) => [...f64(s.x, s.y, 0.1), ...f64(1, 0, 0, 0)]);

    const inspection = inspectWpilog(writer.bytes(), 'pose3d.wpilog');
    expect(inspection.schemas.layouts.get('Pose3d')!.sizeBytes).toBe(56);
    const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Vision/EstimatedPose3d');
    expect(candidate).toBeDefined();
    expect(candidate!.kind).toBe('struct-pose');
    expect(candidate!.hasHeading).toBe(false);
    expect(candidate!.preview[0]).toMatchObject({ x: 0, y: 2 });

    const trajectory = extract(writer.bytes(), inspection, candidate!.entryId);
    expectLine(trajectory, 0, 1, 27, 0.5);
    expect(trajectory.warnings).toContain('heading missing in some or all records — rendered as 0 until the first heading sample');
    expectRoundTrip(trajectory);
  });

  it('applies SetMetadata written after the entry started (unit hint arrives late)', () => {
    const writer = new WpilogWriter();
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', [{ tS: 0, enabled: true, auto: true }, { tS: 1, enabled: false, auto: false }]);
    const id = writer.start('NT:/Odometry/Pose', 'double[]');
    writePoses(writer, id, lineStamps(3, 0.5), (s) => f64((1.5 + s.tS) * 100, 250, 0));
    writer.setMetadata(id, '{"unit":"cm"}');
    const inspection = inspectWpilog(writer.bytes(), 'late-meta.wpilog');
    expect(inspection.candidates[0]!.unitHint).toBe('cm');
  });
});

/* ------------------------------------------------------------------ */
/* Ecosystem naming and target-pose decoys                             */
/* ------------------------------------------------------------------ */

describe('log compat · ecosystem naming and target-pose decoys', () => {
  // Measured-pose names follow the habits of DogLog (flat keys), YAGSL
  // (SwerveChassis/*), PathPlanner / Choreo followers and AdvantageKit
  // (/RealOutputs/*); decoy names are the target / desired / goal family.
  const measuredNames = [
    'Drive/Pose',
    'SwerveChassis/OdometryPose',
    'PathPlanner/CurrentPose',
    'Choreo/RobotPose',
    'Odometry',
    '/RealOutputs/Drivetrain/Pose',
  ];
  const decoyNames = [
    'Drive/TargetPose',
    'SwerveChassis/DesiredPose',
    'PathPlanner/GoalPose',
    'Choreo/TargetPose',
    'Setpoint',
    'Desired',
    'Goal',
    '/RealOutputs/Drivetrain/AutoTrajectory',
  ];

  it('flags every target-family last segment and ranks every measured pose before every decoy', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    // Decoys get the long, dense series; measured poses a short sparse one —
    // the name hint must still dominate (measured minimum 4 > decoy maximum 1).
    for (const name of decoyNames) writePoses(writer, writer.start(name, 'struct:Pose2d'), lineStamps(101, 0.2));
    for (const name of measuredNames) writePoses(writer, writer.start(name, 'struct:Pose2d'), lineStamps(3, 0.1, 1));

    const inspection = inspectWpilog(writer.bytes(), 'decoys.wpilog');
    expect(inspection.candidates).toHaveLength(measuredNames.length + decoyNames.length);
    for (const candidate of inspection.candidates) {
      const lastSegment = candidate.entryName.split('/').pop()!;
      expect(candidate.likelyTarget, lastSegment).toBe(decoyNames.includes(candidate.entryName));
      expect(candidate.score).toBe(decoyNames.includes(candidate.entryName) ? 1 : 4);
    }
    const measuredRanks = measuredNames.map((name) => inspection.candidates.findIndex((c) => c.entryName === name));
    const decoyRanks = decoyNames.map((name) => inspection.candidates.findIndex((c) => c.entryName === name));
    expect(Math.max(...measuredRanks)).toBeLessThan(Math.min(...decoyRanks));
    // The dialog default is the first non-target candidate, and it is a measured path.
    const firstMeasured = inspection.candidates.find((c) => !c.likelyTarget)!;
    expect(measuredNames).toContain(firstMeasured.entryName);
    const trajectory = extract(writer.bytes(), inspection, firstMeasured.entryId);
    expectLine(trajectory, 0, 1, 3, 0.1);
  });

  it('warns when a decoy is extracted anyway, and never mistakes a decoy for the robot by count', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const robot = writer.start('Drive/Pose', 'struct:Pose2d');
    writePoses(writer, robot, lineStamps(3, 0.1, 1));
    const decoy = writer.start('Drive/TargetPose', 'struct:Pose2d');
    writePoses(writer, decoy, lineStamps(101, 0.2).map((s) => ({ ...s, x: s.x + 5 })));

    const inspection = inspectWpilog(writer.bytes(), 'two.wpilog');
    expect(inspection.candidates.map((c) => c.entryName)).toEqual(['Drive/Pose', 'Drive/TargetPose']);
    const decoyTrajectory = extract(writer.bytes(), inspection, decoy);
    expect(decoyTrajectory.warnings).toContain('entry name suggests a target/desired pose, not the measured robot pose');
    expect(decoyTrajectory.samples).toHaveLength(66);
    expect(decoyTrajectory.samples[0]!.x).toBeCloseTo(6, 9);
    const robotTrajectory = extract(writer.bytes(), inspection, robot);
    expect(robotTrajectory.warnings).toEqual(['last 12.80 s of the interval have no pose coverage']);
    expect(robotTrajectory.warnings.some((w) => w.includes('target/desired'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* CTRE Phoenix 6 signal-logger conversion shapes                      */
/* ------------------------------------------------------------------ */

const PHOENIX_DEVICES = ['TalonFX-0', 'TalonFX-1', 'TalonFX-2', 'TalonFX-3', 'Pigeon2-0', 'CANcoder-0'];
const PHOENIX_SIGNALS = ['Position', 'Velocity', 'SupplyVoltage', 'DeviceTemp', 'TorqueCurrent', 'DutyCycle', 'StatorCurrent', 'ClosedLoopReference'];
const PHOENIX_TIMES = [0, 0.02, 0.04, 0.06, 0.08, 0.1];

/** `Phoenix6/<device>/<signal>` filler at the given entry offset; types cycle through the non-pose primitives. */
function writePhoenixSignals(writer: WpilogWriter, count: number): number {
  let written = 0;
  outer: for (const device of PHOENIX_DEVICES) {
    for (const signal of PHOENIX_SIGNALS) {
      for (const suffix of ['', '/Magnitude', '/Latency']) {
        if (written >= count) break outer;
        const type = ['double', 'int64', 'boolean', 'raw', 'float', 'uint32'][written % 6]!;
        const id = writer.start(`Phoenix6/${device}/${signal}${suffix}`, type);
        for (const [i, tS] of PHOENIX_TIMES.entries()) {
          const payload = type === 'double' ? f64(i)
            : type === 'boolean' ? bool(i % 2 === 0)
              : type === 'int64' ? f64(i).slice(0, 8)
                : type === 'float' ? f64(i).slice(0, 4)
                  : utf8(`v${i}`);
          writer.data(id, us(tS), payload);
        }
        written++;
      }
    }
  }
  return written;
}

describe('log compat · CTRE Phoenix 6 conversion shapes', () => {
  it('a SysId-shaped conversion with no pose or DS signal reports 0 candidates, 0 intervals and 0 corrupt-timestamp warnings without crashing', () => {
    const writer = new WpilogWriter();
    const written = writePhoenixSignals(writer, 144);
    // A 3-element numeric array that is not a pose (orientation only) must stay a non-candidate.
    const orientation = writer.start('Phoenix6/Pigeon2-0/YawPitchRoll', 'double[]');
    for (const [i, tS] of PHOENIX_TIMES.entries()) writer.data(orientation, us(tS), f64(i, 0, 0));
    expect(written).toBe(144); // 6 devices × 8 signals × 3 suffixes: the whole grid

    const bytes = writer.bytes();
    resetWpilogScanCount();
    const inspection = inspectWpilog(bytes, 'sim_2025-02-27_16-16-47.hoot.wpilog');
    expect(inspection.candidates).toHaveLength(0);
    expect(inspection.autoIntervals).toHaveLength(0);
    expect(inspection.warnings.filter((w) => w.startsWith('corrupt timestamp'))).toEqual([]);
    expect(inspection.warnings).toEqual([]);
    expect(inspection.catalog.scan.stop).toBe('eof');
    expect(inspection.catalog.entries).toHaveLength(145); // 144 signals + the orientation array
    expect(inspection.advantageKit).toBe(false);
    expect(getWpilogScanCount()).toBeLessThanOrEqual(COMPAT_MAX_INSPECT_SCANS);
    expect(isHootConvertedName('sim_2025-02-27_16-16-47.hoot.wpilog')).toBe(true);

    const result = verifyWpilogBytes(api, bytes, 'sim_2025-02-27_16-16-47.hoot.wpilog');
    expect(result.kind).toBe('hoot-converted');
    expect(result.status).toBe('verified');
    expect(result.layers).toMatchObject({ container: 'verified', catalog: 'verified', pose: 'absent', autoIntervals: 'absent', trajectories: 'not-attempted' });
    expect(result.failures).toEqual([]);
  });

  it('Phoenix 6 signals mixed with an NT odometry pose and DS:enabled / DS:autonomous booleans still yield the robot path', () => {
    const writer = new WpilogWriter();
    writePhoenixSignals(writer, 96);
    registerSchemas(writer, { controlWord: false });
    writeBoolean(writer, 'DS:enabled', [{ tS: 0, value: false }, { tS: 1, value: true }, { tS: 14, value: false }]);
    writeBoolean(writer, 'DS:autonomous', [{ tS: 0, value: false }, { tS: 0.5, value: true }, { tS: 14.5, value: false }]);
    const pose = writer.start('NT:/Odometry/RobotPose', 'struct:Pose2d');
    writePoses(writer, pose, lineStamps(31));

    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'mixed.hoot.wpilog');
    expect(inspection.candidates.map((c) => c.entryName)).toEqual(['NT:/Odometry/RobotPose']);
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]).toMatchObject({ startUs: 1_000_000, endUs: 14_000_000, source: 'DS:enabled/DS:autonomous' });
    const trajectory = extract(bytes, inspection, pose);
    expectLine(trajectory, 0, 1, 27, 0.5);
    expectRoundTrip(trajectory);
  });
});

/* ------------------------------------------------------------------ */
/* DS-signal fallbacks, intervals, damage                              */
/* ------------------------------------------------------------------ */

describe('log compat · ControlWord fallback, intervals, damage', () => {
  const posesAndSchemas = (writer: WpilogWriter): number => {
    registerSchemas(writer, { controlWord: false });
    const pose = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    writePoses(writer, pose, lineStamps(301, 0.5)); // 0 … 150 s
    return pose;
  };

  it('falls back to the DS:enabled / DS:autonomous boolean pair and keeps two auto intervals apart', () => {
    const writer = new WpilogWriter();
    const pose = posesAndSchemas(writer);
    writeBoolean(writer, 'DS:enabled', [{ tS: 0, value: false }, { tS: 2, value: true }, { tS: 17, value: false }, { tS: 60, value: true }, { tS: 75, value: false }]);
    writeBoolean(writer, 'DS:autonomous', [{ tS: 0, value: false }, { tS: 1, value: true }, { tS: 17.5, value: false }, { tS: 59, value: true }, { tS: 75.5, value: false }]);

    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'ds-pair.wpilog');
    expect(inspection.autoIntervals.map((i) => [i.startUs / 1e6, i.endUs / 1e6, i.source])).toEqual([
      [2, 17, 'DS:enabled/DS:autonomous'],
      [60, 75, 'DS:enabled/DS:autonomous'],
    ]);
    // Each interval rebases t=0 at its own start.
    const first = extractWpilogTrajectory(bytes, inspection, { pose: { mode: 'candidate', entryId: pose, elementIndex: 0 }, interval: { mode: 'auto', index: 0 }, lengthUnit: 'm', headingUnit: 'rad', name: 'a' });
    const second = extractWpilogTrajectory(bytes, inspection, { pose: { mode: 'candidate', entryId: pose, elementIndex: 0 }, interval: { mode: 'auto', index: 1 }, lengthUnit: 'm', headingUnit: 'rad', name: 'b' });
    expectLine(first, 0, 2, 31, 0.5);
    expectLine(second, 0, 60, 31, 0.5);
    expectRoundTrip(second);
  });

  it('falls back to DriverStation/Enabled + DriverStation/Autonomous (no NT prefix), then to the DS:opMode string', () => {
    const pair = new WpilogWriter();
    posesAndSchemas(pair);
    writeBoolean(pair, 'DriverStation/Enabled', [{ tS: 0, value: true }, { tS: 10, value: false }]);
    writeBoolean(pair, 'DriverStation/Autonomous', [{ tS: 0, value: true }, { tS: 10, value: false }]);
    const pairInspection = inspectWpilog(pair.bytes(), 'ds-plain.wpilog');
    expect(pairInspection.autoIntervals.map((i) => [i.startUs / 1e6, i.endUs / 1e6, i.source])).toEqual([[0, 10, 'DriverStation signals']]);

    const opMode = new WpilogWriter();
    posesAndSchemas(opMode);
    const id = opMode.start('DS:opMode', 'string');
    // The fallback tests the mode text against /auton/i: "Autonomous" and "autonomous2" open
    // a span, the bare "Auto" spelling does not (the dialog then offers a manual range).
    for (const [tS, text] of [[0, 'Disabled'], [3, 'Auto'], [10, 'Autonomous'], [15, 'Teleop'], [40, 'autonomous2'], [55, 'Teleop']] as const) opMode.data(id, us(tS), utf8(text));
    const opInspection = inspectWpilog(opMode.bytes(), 'ds-opmode.wpilog');
    expect(opInspection.autoIntervals.map((i) => [i.startUs / 1e6, i.endUs / 1e6, i.source])).toEqual([[10, 15, 'DS:opMode string'], [40, 55, 'DS:opMode string']]);
  });

  it('no auto signal yields no interval; a manual range still extracts with honest edge warnings', () => {
    const writer = new WpilogWriter();
    const pose = posesAndSchemas(writer);
    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'no-auto.wpilog');
    expect(inspection.autoIntervals).toEqual([]);
    expect(() => extract(bytes, inspection, pose)).toThrow(ParseError);
    expect(() => extract(bytes, inspection, pose)).toThrow(/interval 0 not found/);
    const manual = extract(bytes, inspection, pose, { interval: { mode: 'manual', startS: 100, endS: 160 } });
    expectLine(manual, 0, 100, 101, 0.5);
    expect(manual.warnings).toEqual(['last 10.00 s of the interval have no pose coverage']);

    // The chain labels the same thing a manual fallback and never counts it as an auto interval.
    const result = verifyWpilogBytes(api, bytes, 'no-auto.wpilog');
    expect(result.combos).toMatchObject({ candidates: 1, intervals: 0, planned: 1, attempted: 1, manualFallback: true });
    expect(result.trajectories[0]).toMatchObject({ intervalMode: 'manual-fallback', intervalIndex: null, outcome: 'extracted', samples: 301 });
    expect(result.layers.autoIntervals).toBe('absent');
    expect(result.status).toBe('verified');
  });

  it('a log with no pose source reports no candidates and no intervals (honest absence)', () => {
    const writer = new WpilogWriter();
    writePhoenixSignals(writer, 24);
    const inspection = inspectWpilog(writer.bytes(), 'no-pose.wpilog');
    expect(inspection.candidates).toEqual([]);
    expect(inspection.autoIntervals).toEqual([]);
    const result = verifyWpilogBytes(api, writer.bytes(), 'no-pose.wpilog');
    expect(result.status).toBe('verified');
    expect(result.layers).toMatchObject({ pose: 'absent', trajectories: 'not-attempted', sessionRoundTrip: 'not-attempted' });
  });

  it('sorts late writes, keeps the last duplicate as a correction, and never leaks a non-finite sample', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', [{ tS: 0, enabled: true, auto: true }, { tS: 5, enabled: false, auto: false }]);
    const id = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    const stamps = lineStamps(6, 0.5); // 0, .5, 1, 1.5, 2, 2.5 → x = t
    writer.data(id, us(0), pose2d(stamps[0]!.x, 2, 0));
    writer.data(id, us(2), pose2d(stamps[4]!.x, 2, 0)); // written early
    writer.data(id, us(0.5), pose2d(stamps[1]!.x, 2, 0));
    writer.data(id, us(1), pose2d(stamps[2]!.x + 0.3, 2, 0)); // duplicate: first write off by +0.3
    writer.data(id, us(1), pose2d(stamps[2]!.x, 2, 0)); // correction (later write wins)
    writer.data(id, us(1.5), pose2d(stamps[3]!.x, 2, 0));
    writer.data(id, us(2.5), pose2d(Number.NaN, 2, 0)); // a struct with a non-finite x is not a pose: skipped
    writer.data(id, us(2.5), pose2d(stamps[5]!.x, 2, 0));

    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'dupes.wpilog');
    expect(inspection.candidates[0]!.recordCount).toBe(8);
    const trajectory = extract(bytes, inspection, id);
    expectLine(trajectory, 0, 0, 6, 0.5);
    expect(trajectory.warnings).toEqual([
      '1 NT:/Drivetrain/Pose records skipped (short or undecodable payload)',
      'last 2.50 s of the interval have no pose coverage',
    ]);
    expect(trajectory.samples.every((sample) => Number.isFinite(sample.x) && Number.isFinite(sample.vx))).toBe(true);
    expect(trajectoryHealthy(checkTrajectoryHealth(trajectory))).toBe(true);
  });

  it('a truncated tail and an impossible timestamp surface as container warnings while earlier data stays intact', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const id = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    writePoses(writer, id, lineStamps(31));
    const whole = writer.bytes();
    const cut = whole.subarray(0, whole.length - 5);
    const cutInspection = inspectWpilog(cut, 'cut.wpilog');
    // The last record (6-byte header + 24-byte pose = 30 bytes) loses 5 bytes and is
    // dropped whole: the scan stops at its start, 25 bytes before the end.
    expect(cutInspection.warnings).toEqual(['truncated tail: last 25 bytes ignored']);
    expectLine(extract(cut, cutInspection, id), 0, 1, 27, 0.5);

    const bad = new WpilogWriter();
    registerSchemas(bad);
    writeControlWord(bad, 'NT:/DriverStation/ControlWord', [{ tS: 0, enabled: true, auto: true }, { tS: 1, enabled: false, auto: false }]);
    const badId = bad.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    writePoses(bad, badId, lineStamps(3, 0.5));
    const before = bad.bytes().length;
    bad.dataWide(badId, Number.MAX_SAFE_INTEGER, pose2d(9, 9, 0));
    writePoses(bad, badId, lineStamps(3, 0.5, 5));
    const badInspection = inspectWpilog(bad.bytes(), 'bad-ts.wpilog');
    expect(badInspection.warnings).toEqual([`corrupt timestamp at byte ${before}: remaining records ignored`]);
    expect(badInspection.catalog.byId.get(badId)!.recordCount).toBe(3);

    const cutResult = verifyWpilogBytes(api, cut, 'cut.wpilog');
    expect(cutResult.status).toBe('failed');
    expect(cutResult.failures.map((f) => f.class)).toEqual(['container.truncated-tail']);
    expect(cutResult.layers.health).toBe('verified');
    const badResult = verifyWpilogBytes(api, bad.bytes(), 'bad-ts.wpilog');
    expect(badResult.failures.map((f) => f.class)).toEqual(['container.corrupt-timestamp']);
    expect(badResult.trajectories[0]).toMatchObject({ outcome: 'extracted', samples: 3 });
  });

  it('keeps one inspect at ≤ 3 full-file scans whatever the candidate count, and one scan per candidate extraction (#454 / #462)', () => {
    const counts = [1, 4, 16, 64];
    const scanCounts: number[] = [];
    for (const n of counts) {
      const writer = new WpilogWriter();
      registerSchemas(writer);
      writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
      const ids: number[] = [];
      for (let i = 0; i < n; i++) {
        const id = writer.start(`NT:/Team${i}/Pose`, 'struct:Pose2d');
        writePoses(writer, id, lineStamps(31));
        ids.push(id);
      }
      const bytes = writer.bytes();
      resetWpilogScanCount();
      const inspection = inspectWpilog(bytes, `n${n}.wpilog`);
      scanCounts.push(getWpilogScanCount());
      expect(inspection.candidates).toHaveLength(n);
      expect(inspection.autoIntervals).toHaveLength(1);
      resetWpilogScanCount();
      extract(bytes, inspection, ids[0]!);
      expect(getWpilogScanCount()).toBe(1);
    }
    expect(scanCounts.every((count) => count === scanCounts[0])).toBe(true);
    expect(scanCounts[0]).toBeLessThanOrEqual(COMPAT_MAX_INSPECT_SCANS);
  });

  it('a trajectory with a data gap round-trips with its gap and still samples held at the last pose', () => {
    const writer = new WpilogWriter();
    registerSchemas(writer);
    writeControlWord(writer, 'NT:/DriverStation/ControlWord', AUTO_1_TO_14);
    const id = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    writePoses(writer, id, [{ tS: 1, x: 1, y: 1 }, { tS: 1.02, x: 1.1, y: 1 }, { tS: 6.02, x: 2, y: 1 }, { tS: 6.04, x: 2.1, y: 1 }]);
    const trajectory = extract(writer.bytes(), inspectWpilog(writer.bytes(), 'gap.wpilog'), id);
    expect(trajectory.samples.map((s) => [s.t, s.x])).toEqual([[0, 1], [0.02, 1.1], [5.02, 2], [5.04, 2.1]]);
    expect(trajectory.gaps).toEqual([{ startT: 0.02, endT: 5.02, kind: 'gap' }]);
    // Every sample differentiates only against its non-gapped neighbour: 0.1 m per 0.02 s (#454 rule).
    for (const sample of trajectory.samples) expect(sample.vx).toBeCloseTo(5, 9);
    expect(trajectory.warnings).toContain('data gap 5.00 s at t=0.02 s (robot held at last known pose)');
    expect(trajectoryHealthy(checkTrajectoryHealth(trajectory))).toBe(true);
    expectRoundTrip(trajectory);
  });
});

/* ------------------------------------------------------------------ */
/* .hoot header probe boundaries                                       */
/* ------------------------------------------------------------------ */

describe('log compat · .hoot header probe (字节级探测已测，真实 .hoot 实体文件与 owlet 桌面转换未验)', () => {
  const stub = (compliancy: number, length: number): Uint8Array => {
    const bytes = new Uint8Array(length);
    if (length > HOOT_COMPLIANCY_OFFSET) bytes[HOOT_COMPLIANCY_OFFSET] = compliancy;
    return bytes;
  };

  it('pins the verified probe facts: compliancy is the unsigned byte at offset 70, minimum 6', () => {
    expect(HOOT_COMPLIANCY_OFFSET).toBe(70);
    expect(HOOT_MIN_COMPLIANCY).toBe(6);
  });

  it('routes by file name case-insensitively, including the bare dotfile, and keeps .hoot.wpilog on the WPILOG path', () => {
    expect(isHootFileName('Log.hoot')).toBe(true);
    expect(isHootFileName('LOG.HOOT')).toBe(true);
    expect(isHootFileName('event_qual1.Hoot')).toBe(true);
    expect(isHootFileName('.hoot')).toBe(true);
    expect(isHootFileName('a.hoot.bak')).toBe(false);
    expect(isHootFileName('hoot')).toBe(false);
    expect(isHootFileName('sim.hoot.wpilog')).toBe(false);
    expect(isHootConvertedName('sim.hoot.wpilog')).toBe(true);
    expect(isHootConvertedName('sim.HOOT.WPILOG')).toBe(true);
    expect(isHootConvertedName('match.wpilog')).toBe(false);
  });

  it('rejects 0-byte and 70-byte files as truncated (the compliancy byte is unreachable)', () => {
    expect(probeHootFile(new Uint8Array(0))).toEqual({ kind: 'rejected', reason: 'truncated', compliancy: null });
    expect(probeHootFile(stub(9, HOOT_COMPLIANCY_OFFSET))).toEqual({ kind: 'rejected', reason: 'truncated', compliancy: null });
  });

  it('rejects compliancy 0 and 5 as too old on a 71-byte file, and passes 6, 21 and 255', () => {
    expect(probeHootFile(stub(0, HOOT_COMPLIANCY_OFFSET + 1))).toEqual({ kind: 'rejected', reason: 'compliancy-too-old', compliancy: 0 });
    expect(probeHootFile(stub(5, HOOT_COMPLIANCY_OFFSET + 1))).toEqual({ kind: 'rejected', reason: 'compliancy-too-old', compliancy: 5 });
    expect(probeHootFile(stub(6, HOOT_COMPLIANCY_OFFSET + 1))).toEqual({ kind: 'convertible', compliancy: 6 });
    expect(probeHootFile(stub(21, HOOT_COMPLIANCY_OFFSET + 1))).toEqual({ kind: 'convertible', compliancy: 21 });
    expect(probeHootFile(stub(255, HOOT_COMPLIANCY_OFFSET + 1))).toEqual({ kind: 'convertible', compliancy: 255 });
  });

  it('reads the byte at offset 70 only — neighbouring bytes never change the verdict', () => {
    const bytes = stub(6, 128);
    bytes[69] = 255;
    bytes[71] = 255;
    bytes[0] = 0xff;
    expect(probeHootFile(bytes)).toEqual({ kind: 'convertible', compliancy: 6 });
    bytes[70] = 5;
    expect(probeHootFile(bytes)).toEqual({ kind: 'rejected', reason: 'compliancy-too-old', compliancy: 5 });
  });

  it('the chain reports a verdict and always leaves the desktop end-to-end unverified', () => {
    const convertible = verifyHootBytes(api, stub(21, 4096), 'event.hoot');
    expect(convertible).toMatchObject({ kind: 'hoot-raw', status: 'header-probed', verdict: 'convertible', desktopEndToEnd: 'unverified', compliancyOffset: 70, minCompliancy: 6, nameMatches: true, failures: [] });
    const old = verifyHootBytes(api, stub(5, 4096), 'event.hoot');
    expect(old.verdict).toBe('rejected');
    expect(old.failures).toEqual([]);
    expect(old.desktopEndToEnd).toBe('unverified');
    const cut = verifyHootBytes(api, stub(9, 70), 'event.hoot');
    expect(cut.failures.map((f) => f.class)).toEqual(['hoot.truncated']);
    expect(cut.desktopEndToEnd).toBe('unverified');
  });
});

/* ------------------------------------------------------------------ */
/* Shared chain: negative controls, fixtures, committed sample         */
/* ------------------------------------------------------------------ */

describe('log compat · verification chain (scripts/log-bench/compat.ts)', () => {
  it('every negative control is caught by the detector it targets', () => {
    const controls = runNegativeControls(api, { buildSyntheticWpilog });
    expect(controls.map((c) => c.id)).toEqual([
      'health.non-finite', 'health.non-monotonic', 'health.last-velocity-zero (#454)', 'health.clean-baseline',
      'roundtrip.mismatch', 'roundtrip.deserialize-throws', 'collision.throws', 'collision.clean-baseline',
      'container.bad-magic', 'container.truncated', 'container.bad-timestamp',
      'inspect.scan-count', 'inspect.scan-count-baseline',
      'hoot.compliancy-too-old', 'hoot.truncated', 'hoot.convertible-floor', 'hoot.name-mismatch',
    ]);
    expect(negativeControlsAllCaught(controls)).toBe(true);
    for (const item of controls) expect(item.caught, `${item.id}: ${item.observed}`).toBe(true);
  });

  it('the health detector itself rejects a NaN, a backwards clock and a frozen end velocity', () => {
    const clean: Trajectory = {
      id: 't', name: 't', teamName: 't', teamNumber: '', source: 'wpilog', alliance: 'blue',
      samples: [0, 0.1, 0.2].map((t) => ({ t, x: 1 + t, y: 0, heading: 0, vx: 1, vy: 0, omega: 0 })),
      durationS: 0.2, geometry: {} as Trajectory['geometry'], geometrySource: 'default', moduleLocations: [], events: [], warnings: [], timingSource: 'logged',
    };
    expect(trajectoryHealthy(checkTrajectoryHealth(clean))).toBe(true);
    expect(checkTrajectoryHealth({ ...clean, samples: clean.samples.map((s, i) => (i === 1 ? { ...s, y: Number.NaN } : s)) }).finite).toBe(false);
    expect(checkTrajectoryHealth({ ...clean, samples: clean.samples.map((s, i) => (i === 2 ? { ...s, t: 0.05 } : s)) }).monotonicTime).toBe(false);
    const frozen = checkTrajectoryHealth({ ...clean, samples: clean.samples.map((s, i) => (i === 2 ? { ...s, vx: 0 } : s)) });
    expect(frozen.lastVelocityConsistent).toBe(false);
    expect(trajectoryHealthy(frozen)).toBe(false);
    expect(checkTrajectoryHealth({ ...clean, gaps: [{ startT: 0.15, endT: 0.05, kind: 'gap' }] }).gapsWellFormed).toBe(false);
  });

  it('records a hash mismatch against the recorded digest and never invents one for the unpinned DS logs', () => {
    const bytes = buildSyntheticWpilog({ durationS: 3 });
    const digest = sha256(bytes);
    expect(verifyWpilogBytes(api, bytes, 'x.wpilog', { sha256: digest, expectedSha256: digest }).failures).toEqual([]);
    const mismatch = verifyWpilogBytes(api, bytes, 'x.wpilog', { sha256: digest, expectedSha256: '0'.repeat(64) });
    expect(mismatch.status).toBe('failed');
    expect(mismatch.failures.map((f) => f.class)).toEqual(['fixture.hash-mismatch']);
    const pinned = COMPAT_FIXED_FIXTURES.filter((f) => f.expectedSha256 !== null).map((f) => f.id);
    expect(pinned).toEqual(['hoot-converted-sim', 'wpilog-committed-doglog']);
    expect(COMPAT_FIXED_FIXTURES.find((f) => f.id === 'hoot-converted-sim')!.expectedSha256)
      .toBe('b830e32bb1f7a516d5303046d731e4aa6184656b359877b8b362d76462073bcf');
    // The pin is the digest samples/hoot/README.md records, and the three DS logs are the ones samples/wpilog/README.md names.
    const hootReadme = readFileSync(resolve(__dirname, '../../../samples/hoot/README.md'), 'utf8');
    expect(hootReadme).toContain('b830e32bb1f7a516d5303046d731e4aa6184656b359877b8b362d76462073bcf');
    const wpilogReadme = readFileSync(resolve(__dirname, '../../../samples/wpilog/README.md'), 'utf8');
    for (const fixture of COMPAT_FIXED_FIXTURES.filter((f) => f.location === 'WPILog_FIXTURE_DIR')) {
      expect(wpilogReadme).toContain(fixture.fileName);
      expect(fixture.expectedSha256).toBeNull();
    }
  });

  it('the committed DogLog sample verifies against its recorded digest: 73 entries, 3 schemas, no pose, no interval', () => {
    const bytes = new Uint8Array(readFileSync(resolve(__dirname, '../../../samples/wpilog/WPILIB_TBD_aba74b981a582b4b.wpilog')));
    const result = verifyWpilogBytes(api, bytes, 'WPILIB_TBD_aba74b981a582b4b.wpilog', {
      sha256: sha256(bytes),
      expectedSha256: COMPAT_FIXED_FIXTURES.find((f) => f.id === 'wpilog-committed-doglog')!.expectedSha256,
    });
    expect(result.status).toBe('verified');
    expect(result.failures).toEqual([]);
    expect(result).toMatchObject({
      kind: 'wpilog', bytes: 40295, entries: 73, schemaLayouts: 3, inspectScanCount: 3,
      header: { version: '0x100', advantageKit: false }, warnings: [], poseSources: [], autoIntervals: [],
    });
    expect(result.layers).toMatchObject({ container: 'verified', catalog: 'verified', schemas: 'verified', pose: 'absent', autoIntervals: 'absent', trajectories: 'not-attempted' });
    expect(result.scan?.stop).toBe('eof');
  });

  it('a non-WPILOG file is a parse failure with a class, never a silent skip', () => {
    const result = verifyWpilogBytes(api, new TextEncoder().encode('not a wpilog'), 'garbage.wpilog');
    expect(result.status).toBe('parse-failed');
    expect(result.layers.container).toBe('failed');
    expect(result.failures.map((f) => f.class)).toEqual(['container.parse-error']);
    expect(result.failures[0]!.detail).toMatch(/missing WPILOG magic/);
  });
});
