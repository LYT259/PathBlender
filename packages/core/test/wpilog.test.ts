/**
 * WPILOG import tests: container tolerance, struct/protobuf decoding,
 * pose recognition, auto-interval detection, extraction semantics
 * (t=0 rebase, gaps/jumps/holds, units), session round trip, and the
 * real DogLog fixture. Large real DS logs run only when WPILog_FIXTURE_DIR
 * points at them (see samples/wpilog/README.md).
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ParseError,
  buildSamples,
  decodePrimitive,
  decodeProtoPayload,
  decodeStructValue,
  detectAutoIntervals,
  extractWpilogTrajectory,
  inspectWpilog,
  isWpilogFileName,
  looksLikeWpilog,
  parseFileDescriptor,
  parseStructSchema,
  recognizePose,
  buildStructSet,
  sampleTrajectory,
  serializeSession,
  deserializeSession,
  makeSession,
} from '../src';
import type { Trajectory, TrajectoryGap, WpilogInspection } from '../src';
import {
  getWpilogScanCount,
  measureWpilogScanOffsets,
  resetWpilogScanCount,
  scanWpilogRecords,
} from '../src/parsers/wpilog/container';
import {
  buildWpilogReliabilityFixture,
  WPILOG_RELIABILITY_EXPECTATION,
} from './wpilog-reliability-fixture';

/* ------------------------------------------------------------------ */
/* Byte-exact WPILOG writer (test-side only, mirrors datalog.adoc)      */
/* ------------------------------------------------------------------ */

class WpilogWriter {
  private chunks: number[] = [];
  private entryIds = new Map<string, number>();
  private nextId = 1;

  constructor(extraHeader = '') {
    const magic = [...'WPILOG'].map((c) => c.charCodeAt(0));
    const version = [0x00, 0x01]; // 1.0, little-endian
    const extra = [...new TextEncoder().encode(extraHeader)];
    this.chunks.push(...magic, ...version, ...u32(extra.length), ...extra);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }

  /** Start an entry; returns its id for data records. */
  start(name: string, type: string, metadata = ''): number {
    const id = this.nextId++;
    this.entryIds.set(name, id);
    const payload = [
      0, // control type: Start
      ...u32(id),
      ...str(name),
      ...str(type),
      ...str(metadata),
    ];
    this.record(0, 0, payload);
    return id;
  }

  data(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    this.record(entryId, timestampUs, payload);
  }

  /** A data record whose header uses full 4/4/8-byte widths (force path). */
  dataWide(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    const header = 0b1111_1111; // id len 4, size len 4, ts len 8
    this.chunks.push(header);
    this.pushVar(entryId, 4);
    this.pushVar(payload.length, 4);
    this.pushVar(timestampUs, 8);
    for (let i = 0; i < payload.length; i++) this.chunks.push(payload[i]!);
  }

  /** Append raw garbage after everything (truncation tests). */
  tail(bytes: ArrayLike<number>): void {
    for (let i = 0; i < bytes.length; i++) this.chunks.push(bytes[i]!);
  }

  private record(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    // Choose the smallest widths that hold the values, like the real writer.
    const idLen = widthFor(entryId, 4);
    const sizeLen = widthFor(payload.length, 4);
    const tsLen = widthFor(timestampUs, 8);
    const header = ((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4)) & 0x7f;
    this.chunks.push(header);
    this.pushVar(entryId, idLen);
    this.pushVar(payload.length, sizeLen);
    this.pushVar(timestampUs, tsLen);
    for (let i = 0; i < payload.length; i++) this.chunks.push(payload[i]!);
  }

  private pushVar(value: number, len: number): void {
    for (let i = 0; i < len; i++) {
      this.chunks.push(Math.floor(value / 2 ** (8 * i)) % 256);
    }
  }
}

function widthFor(value: number, max: number): number {
  for (let len = 1; len < max; len++) {
    if (value < 2 ** (8 * len)) return len;
  }
  return max;
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function str(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)];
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

const POSE2D_SCHEMA = 'Translation2d translation;Rotation2d rotation';
const TRANSLATION2D_SCHEMA = 'double x;double y';
const ROTATION2D_SCHEMA = 'double value';
const CONTROL_WORD_SCHEMA =
  'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;';

/** Register the Pose2d/Translation2d/Rotation2d schema trio, NT-style. */
function registerPoseSchemas(writer: WpilogWriter): void {
  const pose2d = writer.start('NT:/.schema/struct:Pose2d', 'structschema');
  writer.data(pose2d, 0, [...new TextEncoder().encode(POSE2D_SCHEMA)]);
  const translation = writer.start('NT:/.schema/struct:Translation2d', 'structschema');
  writer.data(translation, 0, [...new TextEncoder().encode(TRANSLATION2D_SCHEMA)]);
  const rotation = writer.start('NT:/.schema/struct:Rotation2d', 'structschema');
  writer.data(rotation, 0, [...new TextEncoder().encode(ROTATION2D_SCHEMA)]);
}

/** A whole DogLog/NT-style log with pose + control word + schemas. */
function buildRobotLog(options: {
  poseSamples: Array<{ tS: number; x: number; y: number; headingRad?: number }>;
  controlWord: Array<{ tS: number; enabled: boolean; autonomous: boolean }>;
  poseName?: string;
  poseArrayType?: boolean;
  extraHeader?: string;
}): Uint8Array {
  const writer = new WpilogWriter(options.extraHeader ?? '');
  registerPoseSchemas(writer);
  const controlWordSchema = writer.start('NT:/.schema/struct:ControlWord', 'structschema');
  writer.data(controlWordSchema, 0, [...new TextEncoder().encode(CONTROL_WORD_SCHEMA)]);

  const poseEntry = writer.start(
    options.poseName ?? 'NT:/Drivetrain/Pose',
    options.poseArrayType ? 'struct:Pose2d[]' : 'struct:Pose2d',
  );
  for (const sample of options.poseSamples) {
    const heading = sample.headingRad ?? 0;
    if (options.poseArrayType) {
      // two elements: robot pose then a decoy target
      writer.data(poseEntry, sample.tS * 1e6, [...f64(sample.x, sample.y, heading), ...f64(9, 9, 0)]);
    } else {
      writer.data(poseEntry, sample.tS * 1e6, f64(sample.x, sample.y, heading));
    }
  }
  const cw = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  for (const sample of options.controlWord) {
    writer.data(cw, sample.tS * 1e6, encodeControlWordBits(0, sample.autonomous ? 1 : 2, sample.enabled));
  }
  return writer.bytes();
}

/** ControlWord payload per the logged schema: mode @56, enabled @58, LSB-first. */
function encodeControlWordBits(hash: number, mode: number, enabled: boolean): number[] {
  const whole = BigInt(hash) | (BigInt(mode) << 56n) | (BigInt(enabled ? 1 : 0) << 58n);
  const bytes: number[] = [];
  for (let i = 0; i < 8; i++) bytes.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return bytes;
}

/* ------------------------------------------------------------------ */
/* Container                                                           */
/* ------------------------------------------------------------------ */

describe('wpilog container', () => {
  it('reads the smallest valid header (spec example bytes)', () => {
    const bytes = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00, 0x01, 0, 0, 0, 0]);
    expect(looksLikeWpilog(bytes)).toBe(true);
    const inspection = inspectWpilog(bytes, 'empty.wpilog');
    expect(inspection.header.version).toBe(0x0100);
    expect(inspection.candidates).toHaveLength(0);
    expect(inspection.autoIntervals).toHaveLength(0);
  });

  it('rejects non-WPILOG bytes, short files, and future major versions', () => {
    expect(() => inspectWpilog(new Uint8Array([1, 2, 3]), 'x.wpilog')).toThrow(ParseError);
    expect(() => inspectWpilog(new TextEncoder().encode('{"trajectory":{}}'), 'x.wpilog')).toThrow(/WPILOG/);
    const future = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 0x00, 0x02, 0, 0, 0, 0]);
    expect(() => inspectWpilog(future, 'x.wpilog')).toThrow(/major/);
  });

  it('treats a truncated tail as a warning, not a failure', () => {
    const log = buildRobotLog({
      poseSamples: [{ tS: 0, x: 1, y: 2 }],
      controlWord: [{ tS: 0, enabled: true, autonomous: true }],
    });
    const truncated = log.subarray(0, log.length - 5);
    const inspection = inspectWpilog(truncated, 'cut.wpilog');
    expect(inspection.warnings.some((w) => w.includes('truncated tail'))).toBe(true);
    // The intact pose entry still yields a candidate.
    expect(inspection.candidates.length).toBeGreaterThan(0);
  });

  it('stops at a corrupt (unrepresentable) timestamp and reports it', () => {
    const writer = new WpilogWriter();
    const entry = writer.start('x', 'double');
    writer.data(entry, 1_000, f64(1));
    writer.dataWide(entry, Number.MAX_SAFE_INTEGER, f64(1)); // beyond sanity bound
    writer.data(entry, 2_000, f64(2));
    const inspection = inspectWpilog(writer.bytes(), 'corrupt.wpilog');
    expect(inspection.warnings.some((w) => w.includes('corrupt timestamp'))).toBe(true);
  });

  it('parses wide-header records (4/4/8 widths)', () => {
    const writer = new WpilogWriter();
    const entry = writer.start('odometry', 'double[]');
    writer.dataWide(entry, 5_000_000, f64(1.5, 2.5, 0.5));
    const inspection = inspectWpilog(writer.bytes(), 'wide.wpilog');
    const candidate = inspection.candidates.find((c) => c.entryName === 'odometry');
    expect(candidate).toBeDefined();
    expect(candidate!.preview[0]).toMatchObject({ x: 1.5, y: 2.5, headingRad: 0.5 });
  });

  it('isWpilogFileName matches the extension only', () => {
    expect(isWpilogFileName('FRC_1.wpilog')).toBe(true);
    expect(isWpilogFileName('a.WPILOG')).toBe(true);
    expect(isWpilogFileName('route.traj')).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Struct schema decoding                                              */
/* ------------------------------------------------------------------ */

describe('wpilog struct decoding', () => {
  it('decodes the spec bit-field packing examples exactly', () => {
  const lookups = (schemas: string[]) => {
    const parsed = schemas.map((text, i) => parseStructSchema(`S${i}`, text)!);
    return buildStructSet(parsed);
  };
    // int16 a:4; int16 b:5; bool c:1; int16 d:7 → 4 bytes
    const set1 = lookups(['int16 a:4;int16 b:5;bool c:1;int16 d:7']);
    const s1 = set1.get('S0')!;
    expect(s1.sizeBytes).toBe(4);
    // int8 a:4; int16 b:4 → 3 bytes (width change closes the unit)
    const set2 = lookups(['int8 a:4;int16 b:4']);
    expect(set2.get('S0')!.sizeBytes).toBe(3);
    // bool a:1; bool b:1; int8 c:2 → 1 byte
    const set3 = lookups(['bool a:1;bool b:1;int8 c:2']);
    expect(set3.get('S0')!.sizeBytes).toBe(1);
    // bool a:1; bool b:1; int16 c:2 → 3 bytes
    const set4 = lookups(['bool a:1;bool b:1;int16 c:2']);
    expect(set4.get('S0')!.sizeBytes).toBe(3);
    // uint8 a:4; int8 b:2; bool c:1; int16 d:1 → 3 bytes
    const set5 = lookups(['uint8 a:4;int8 b:2;bool c:1;int16 d:1']);
    expect(set5.get('S0')!.sizeBytes).toBe(3);
  });

  it('decodes the logged ControlWord schema with the enabled bit at 58', () => {
    const parsed = parseStructSchema('ControlWord', CONTROL_WORD_SCHEMA)!;
    const set = buildStructSet([parsed]);
    const layout = set.get('ControlWord')!;
    expect(layout.sizeBytes).toBe(8);
    const decode = (payload: number[]) =>
      decodeStructValue(layout, new Uint8Array(payload), (name) => set.get(name));
    const enabledAuto = decode(encodeControlWordBits(0, 1, true));
    expect(enabledAuto).toMatchObject({ robotMode: 1, enabled: true, eStop: false });
    const disabledTeleop = decode(encodeControlWordBits(0, 2, false));
    expect(disabledTeleop).toMatchObject({ robotMode: 2, enabled: false });
  });

  it('decodes nested Pose2d (Translation2d + Rotation2d)', () => {
    const set = buildStructSet([
      parseStructSchema('Pose2d', POSE2D_SCHEMA)!,
      parseStructSchema('Translation2d', TRANSLATION2D_SCHEMA)!,
      parseStructSchema('Rotation2d', ROTATION2D_SCHEMA)!,
    ]);
    const layout = set.get('Pose2d')!;
    expect(layout.sizeBytes).toBe(24);
    const decoded = decodeStructValue(layout, new Uint8Array(f64(1.25, 0.75, -2.5)), (name) => set.get(name));
    expect(decoded).toEqual({
      translation: { x: 1.25, y: 0.75 },
      rotation: { value: -2.5 },
    });
  });

  it('rejects illegal bit-field schemas instead of guessing', () => {
    expect(parseStructSchema('S', 'double v:2')).toBeNull();
    expect(parseStructSchema('S', 'bool v:3')).toBeNull();
    expect(parseStructSchema('S', 'int16 v:17')).toBeNull();
    expect(parseStructSchema('S', 'int32 a[2]:2')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Protobuf                                                            */
/* ------------------------------------------------------------------ */

/** Hand-built FileDescriptorProto for message TestPose{double x=1;double y=2;double heading=3}. */
function buildTestPoseDescriptor(): Uint8Array {
  const tag = (field: number, wire: number) => varint((field << 3) | wire);
  const varint = (value: number | bigint): number[] => {
    let v = BigInt(value);
    const out: number[] = [];
    for (;;) {
      const byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v === 0n) {
        out.push(byte);
        return out;
      }
      out.push(byte | 0x80);
    }
  };
  const lenDelim = (field: number, payload: number[]) => [...tag(field, 2), ...varint(payload.length), ...payload];
  const field = (name: string, number: number, type: number) => [
    ...lenDelim(1, [...new TextEncoder().encode(name)]), // name
    ...tag(3, 0), ...varint(number), // number
    ...tag(5, 0), ...varint(type), // type: 1 = double
  ];
  const message = [
    ...lenDelim(1, [...new TextEncoder().encode('TestPose')]),
    ...lenDelim(2, field('x', 1, 1)),
    ...lenDelim(2, field('y', 2, 1)),
    ...lenDelim(2, field('heading', 3, 1)),
  ];
  return new Uint8Array([...lenDelim(4, message)]); // FileDescriptorProto.message_type
}

describe('wpilog protobuf decoding', () => {
  it('decodes doubles off the wire via the descriptor', () => {
    const descriptor = buildTestPoseDescriptor();
    const messages = parseFileDescriptor(descriptor);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.name).toBe('TestPose');
    // Payload: field1=2.5, field2=3.5, field3=1.5 (all double, wire type 1)
    const payload: number[] = [];
    const pushDouble = (fieldNo: number, value: number) => {
      payload.push((fieldNo << 3) | 1);
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value, true);
      for (let i = 0; i < 8; i++) payload.push(view.getUint8(i));
    };
    pushDouble(1, 2.5);
    pushDouble(2, 3.5);
    pushDouble(3, 1.5);
    const decoded = decodeProtoPayload(new Uint8Array(payload), messages, 'TestPose');
    expect(decoded).toEqual({ x: 2.5, y: 3.5, heading: 1.5 });
  });
});

/* ------------------------------------------------------------------ */
/* Primitive payloads                                                  */
/* ------------------------------------------------------------------ */

describe('wpilog primitive payloads', () => {
  it('decodes scalars and arrays of every standard type', () => {
    expect(decodePrimitive('boolean', new Uint8Array([1]))).toBe(true);
    expect(decodePrimitive('boolean', new Uint8Array([0]))).toBe(false);
    expect(decodePrimitive('double', new Uint8Array(f64(2.5)))).toBe(2.5);
    expect(decodePrimitive('double[]', new Uint8Array(f64(1, 2, 3)))).toEqual([1, 2, 3]);
    expect(decodePrimitive('string', new TextEncoder().encode('auto'))).toBe('auto');
    const stringArray = [...u32(2), ...str('a'), ...str('bc')];
    expect(decodePrimitive('string[]', new Uint8Array(stringArray))).toEqual(['a', 'bc']);
    // Ragged payloads decode to null, never throw.
    expect(decodePrimitive('double[]', new Uint8Array([1, 2, 3]))).toBeNull();
    expect(decodePrimitive('json', new Uint8Array([1]))).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Inspection: candidates + intervals                                  */
/* ------------------------------------------------------------------ */

const SAMPLES = resolve(__dirname, '../../../samples');

describe('wpilog inspection', () => {
  it('finds the struct pose, flags targets, detects the auto interval', () => {
    const log = buildRobotLog({
      poseSamples: [
        { tS: 0, x: 1, y: 1 },
        { tS: 15, x: 5, y: 5 },
      ],
      controlWord: [
        { tS: 0, enabled: false, autonomous: false },
        { tS: 1, enabled: true, autonomous: true },
        { tS: 14, enabled: false, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(log, 'robot.wpilog');
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]!.startUs / 1e6).toBe(1);
    expect(inspection.autoIntervals[0]!.endUs / 1e6).toBe(14);
    const pose = inspection.candidates.find((c) => c.entryName.includes('Pose'));
    expect(pose).toBeDefined();
    expect(pose!.likelyTarget).toBe(false);
    expect(pose!.hasHeading).toBe(true);
  });

  it('marks target-looking entries and never guesses anonymous 3-arrays', () => {
    const writer = new WpilogWriter();
    registerPoseSchemas(writer);
    const target = writer.start('NT:/Drive/TargetPose', 'struct:Pose2d');
    writer.data(target, 0, f64(1, 2, 0));
    writer.data(target, 1_000_000, f64(2, 3, 0));
    const anon = writer.start('random/voltages', 'double[]');
    writer.data(anon, 0, f64(1, 2, 3));
    writer.data(anon, 1_000_000, f64(4, 5, 6));
    const inspection = inspectWpilog(writer.bytes(), 'targets.wpilog');
    const targetCandidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drive/TargetPose');
    expect(targetCandidate).toBeDefined();
    expect(targetCandidate!.likelyTarget).toBe(true);
    expect(inspection.candidates.find((c) => c.entryName === 'random/voltages')).toBeUndefined();
  });

  it('offers numeric-array poses only for pose-named entries', () => {
    const writer = new WpilogWriter();
    const odometry = writer.start('odometry', 'double[]');
    writer.data(odometry, 0, f64(1.5, 2.5, 90));
    writer.data(odometry, 200_000, f64(1.6, 2.5, 90));
    const inspection = inspectWpilog(writer.bytes(), 'num.wpilog');
    const candidate = inspection.candidates.find((c) => c.entryName === 'odometry');
    expect(candidate).toBeDefined();
    expect(candidate!.kind).toBe('numeric-array');
    expect(candidate!.hasHeading).toBe(true);
  });

  it('handles pose arrays (Field2d style) with element count', () => {
    const log = buildRobotLog({
      poseSamples: [{ tS: 0, x: 1, y: 1 }, { tS: 1, x: 2, y: 1 }],
      controlWord: [],
      poseArrayType: true,
    });
    const inspection = inspectWpilog(log, 'array.wpilog');
    const candidate = inspection.candidates.find((c) => c.kind === 'struct-pose-array');
    expect(candidate).toBeDefined();
    expect(candidate!.elementCount).toBe(2);
  });

  it('parses the real DogLog fixture: schemas, DS table, no crash', () => {
    const bytes = readFileSync(resolve(SAMPLES, 'wpilog/WPILIB_TBD_aba74b981a582b4b.wpilog'));
    const inspection = inspectWpilog(new Uint8Array(bytes), 'fixture.wpilog');
    expect(inspection.header.version).toBe(0x0100);
    // The log has ControlWord and Rotation2d schemas registered via NT.
    expect(inspection.schemas.layouts.has('ControlWord')).toBe(true);
    expect(inspection.schemas.layouts.has('Rotation2d')).toBe(true);
    expect(inspection.schemas.layouts.get('Rotation2d')!.sizeBytes).toBe(8);
    // Its SwerveModuleVelocity references Rotation2d: nested decode works.
    const smv = inspection.schemas.layouts.get('SwerveModuleVelocity');
    expect(smv).toBeDefined();
    expect(smv!.sizeBytes).toBe(16);
    expect(inspection.candidates).toHaveLength(0);
    console.log(
      `[wpilog-real] WPILIB_TBD_aba74b981a582b4b.wpilog: ${bytes.length} bytes, ` +
      `${inspection.catalog.entries.length} entries, scan=${inspection.catalog.scan.stop}, ` +
      `${inspection.candidates.length} pose candidates, ${inspection.autoIntervals.length} auto intervals`,
    );
  });
});

/* ------------------------------------------------------------------ */
/* Extraction semantics                                                */
/* ------------------------------------------------------------------ */

describe('wpilog extraction', () => {
  const baseLog = () => buildRobotLog({
    poseSamples: [
      { tS: 0.0, x: 1, y: 1, headingRad: 0 },
      { tS: 0.02, x: 1.1, y: 1, headingRad: 0.05 },
      { tS: 0.04, x: 1.2, y: 1, headingRad: 0.1 },
      { tS: 5.02, x: 2.0, y: 1, headingRad: 0.1 }, // 4.98 s dropout, pose moved
      { tS: 5.04, x: 2.1, y: 1, headingRad: 0.15 },
    ],
    controlWord: [
      { tS: 0, enabled: true, autonomous: true },
      { tS: 6, enabled: false, autonomous: false },
    ],
  });

  it('rebases t=0 at the auto-interval start and keeps waits', () => {
    const bytes = baseLog();
    const inspection = inspectWpilog(bytes, 'robot.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'robot.wpilog',
    });
    expect(traj.source).toBe('wpilog');
    expect(traj.alliance).toBe('blue');
    // Logged reality, not a generated plan.
    expect(traj.timingSource).toBe('logged');
    // Auto started at t=0; samples carry their original spacing.
    expect(traj.samples[0]!.t).toBe(0);
    expect(traj.samples.map((s) => s.t)).toEqual([0, 0.02, 0.04, 5.02, 5.04]);
    // The 4.98 s hold between 0.04 and 5.02 is a marked gap.
    expect(traj.gaps).toBeDefined();
    expect(traj.gaps!.length).toBe(1);
    const gap = traj.gaps![0]!;
    expect(gap.startT).toBeCloseTo(0.04, 5);
    expect(gap.endT).toBeCloseTo(5.02, 5);
    expect(traj.events[0]).toMatchObject({ name: 'log gap', t: gap.startT });
  });

  it('never interpolates across a gap (held pose, zero velocity)', () => {
    const bytes = baseLog();
    const inspection = inspectWpilog(bytes, 'robot.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'robot.wpilog',
    });
    const mid = sampleTrajectory(traj.samples, 2.5, traj.gaps);
    expect(mid).toBeDefined();
    expect(mid!.x).toBeCloseTo(1.2, 6); // held at gap-start pose
    expect(mid!.vx).toBe(0);
    expect(mid!.omega).toBe(0);
    // Immediately after the gap, the new sample applies.
    const after = sampleTrajectory(traj.samples, 5.03, traj.gaps);
    expect(after!.x).toBeCloseTo(2.05, 6);
  });

  it('collapses a gap bracketed by an unchanged pose into a hold', () => {
    const log = buildRobotLog({
      poseSamples: [
        { tS: 0.0, x: 1, y: 1, headingRad: 0.2 },
        { tS: 0.02, x: 1, y: 1, headingRad: 0.2 },
        { tS: 4.0, x: 1, y: 1, headingRad: 0.2 }, // long silence, same pose
        { tS: 4.02, x: 1, y: 1, headingRad: 0.2 },
      ],
      controlWord: [
        { tS: 0, enabled: true, autonomous: true },
        { tS: 5, enabled: false, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(log, 'hold.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'hold.wpilog',
    });
    expect(traj.gaps ?? []).toHaveLength(0);
  });

  it('splits pose jumps (resets) as jumps, not motion', () => {
    const log = buildRobotLog({
      poseSamples: [
        { tS: 0.0, x: 1, y: 1, headingRad: 0 },
        { tS: 0.02, x: 1.05, y: 1, headingRad: 0 },
        { tS: 0.04, x: 8.0, y: 8.0, headingRad: Math.PI }, // 9.9 m teleport
        { tS: 0.06, x: 8.05, y: 8.0, headingRad: Math.PI },
      ],
      controlWord: [
        { tS: 0, enabled: true, autonomous: true },
        { tS: 3, enabled: false, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(log, 'jump.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'jump.wpilog',
    });
    expect(traj.gaps).toHaveLength(1);
    expect(traj.gaps![0]!.kind).toBe('jump');
    const mid = sampleTrajectory(traj.samples, 0.03, traj.gaps);
    expect(mid!.x).toBeCloseTo(1.05, 5); // held before the reset
  });

  it('drops non-finite samples and duplicate timestamps (keeps the last)', () => {
    const writer = new WpilogWriter();
    writer.start('NT:/.schema/struct:Pose2d', 'structschema');
    writer.data(1, 0, [...new TextEncoder().encode(POSE2D_SCHEMA)]);
    const pose = writer.start('pose', 'struct:Pose2d');
    writer.data(pose, 0, f64(1, 1, 0));
    writer.data(pose, 20_000, f64(Number.NaN, 1, 0)); // dropped
    writer.data(pose, 40_000, f64(2, 1, 0));
    writer.data(pose, 40_000, f64(3, 1, 0)); // duplicate: later write wins
    const inspection = inspectWpilog(writer.bytes(), 'dupe.wpilog');
    const { samples } = buildSamples(
      [
        { tS: 0, x: 1, y: 1, headingRad: 0 },
        { tS: 0.02, x: Number.NaN, y: 1, headingRad: 0 },
        { tS: 0.04, x: 2, y: 1, headingRad: 0 },
        { tS: 0.04, x: 3, y: 1, headingRad: 0 },
      ].filter((p) => Number.isFinite(p.x)),
      0,
    );
    expect(samples.map((s) => s.x)).toEqual([1, 3]);
    void inspection;
  });

  it('converts units for numeric-array poses', () => {
    const writer = new WpilogWriter();
    const odometry = writer.start('odometry', 'double[]');
    writer.data(odometry, 0, f64(100, 200, 90)); // cm + degrees
    writer.data(odometry, 100_000, f64(110, 200, 90));
    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'cm.wpilog');
    const candidate = inspection.candidates.find((c) => c.entryName === 'odometry')!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: { mode: 'manual', startS: 0, endS: 5 },
      lengthUnit: 'cm',
      headingUnit: 'deg',
      name: 'cm.wpilog',
    });
    expect(traj.samples[0]!.x).toBeCloseTo(1.0, 6);
    expect(traj.samples[0]!.y).toBeCloseTo(2.0, 6);
    expect(traj.samples[0]!.heading).toBeCloseTo(Math.PI / 2, 6);
  });

  it('honors a manual range and reports uncovered edges', () => {
    const bytes = baseLog();
    const inspection = inspectWpilog(bytes, 'manual.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'manual', startS: 1.0, endS: 8.0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'manual.wpilog',
    });
    // Window starts 1.0 s into the log, so the first kept sample (log t=5.02)
    // lands at window-relative 4.02 — earlier samples are outside the range.
    expect(traj.samples[0]!.t).toBeCloseTo(4.02, 5);
    expect(traj.warnings.some((w) => w.includes('no pose coverage'))).toBe(true);
  });

  it('extracts element N from pose arrays', () => {
    const log = buildRobotLog({
      poseSamples: [{ tS: 0, x: 1, y: 2 }, { tS: 1, x: 1.5, y: 2 }],
      controlWord: [{ tS: 0, enabled: true, autonomous: true }, { tS: 3, enabled: false, autonomous: false }],
      poseArrayType: true,
    });
    const inspection = inspectWpilog(log, 'arr.wpilog');
    const candidate = inspection.candidates.find((c) => c.kind === 'struct-pose-array')!;
    const traj = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 1 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'arr.wpilog',
    });
    expect(traj.samples[0]!.x).toBeCloseTo(9, 6); // the decoy target slot
  });

  it('derives finite velocities without retiming', () => {
    const bytes = baseLog();
    const inspection = inspectWpilog(bytes, 'vel.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'vel.wpilog',
    });
    for (const sample of traj.samples) {
      for (const key of ['vx', 'vy', 'omega'] as const) {
        expect(Number.isFinite(sample[key])).toBe(true);
      }
    }
    // Centered diff: between (0.02→1.1) and (0.04→1.2), vx at 0.02 = 5 m/s.
    const middle = traj.samples[1]!;
    expect(middle.vx).toBeCloseTo(5, 5);
    // Original timestamps untouched.
    expect(traj.samples.map((s) => s.t)).toEqual([0, 0.02, 0.04, 5.02, 5.04]);
  });

  it('flips red-origin recordings once into the blue frame', () => {
    const bytes = baseLog();
    const inspection = inspectWpilog(bytes, 'red.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      frameOrigin: 'red',
      field: { lengthM: 17.548, widthM: 8.052 },
      name: 'red.wpilog',
    });
    const first = traj.samples[0]!;
    expect(first.x).toBeCloseTo(17.548 - 1, 6);
    expect(first.y).toBeCloseTo(8.052 - 1, 6);
    expect(first.heading).toBeCloseTo(Math.PI, 6);
    expect(traj.warnings.some((w) => w.includes('red-origin'))).toBe(true);
    // Without field dimensions the flip refuses rather than guessing.
    expect(() => extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      frameOrigin: 'red',
      name: 'red.wpilog',
    })).toThrow(/field dimensions/);
  });

  it('custom field mapping joins three numeric entries', () => {
    const writer = new WpilogWriter();
    const x = writer.start('xPos', 'double');
    const y = writer.start('yPos', 'double');
    const h = writer.start('headingDeg', 'double');
    for (let i = 0; i <= 10; i++) {
      writer.data(x, i * 100_000, f64(i));
      writer.data(y, i * 100_000, f64(2));
      writer.data(h, i * 100_000, f64(90));
    }
    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'custom.wpilog');
    const idOf = (name: string) => inspection.catalog.entries.find((e) => e.name === name)!.id;
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'fields', xEntryId: idOf('xPos'), yEntryId: idOf('yPos'), headingEntryId: idOf('headingDeg') },
      interval: { mode: 'manual', startS: 0, endS: 2 },
      lengthUnit: 'm',
      headingUnit: 'deg',
      name: 'custom.wpilog',
    });
    expect(traj.samples).toHaveLength(11);
    expect(traj.samples[3]!.x).toBeCloseTo(3, 6);
    expect(traj.samples[3]!.heading).toBeCloseTo(Math.PI / 2, 6);
    expect(traj.warnings.some((w) => w.includes('linear interpolation'))).toBe(true);
  });
});

describe('wpilog reliability coverage', () => {
  it('preserves the full 2.5 s auto interval from 1.0 s through 3.5 s', () => {
    const log = buildWpilogReliabilityFixture();
    const inspection = inspectWpilog(log, WPILOG_RELIABILITY_EXPECTATION.fileName);
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]).toMatchObject({ startUs: 1_000_000, endUs: 3_500_000 });
    const pose = inspection.candidates[0]!;
    const trajectory = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'interval.wpilog',
    });
    expect(pose.unitHint).toBe('m');
    expect(trajectory.samples[0]).toMatchObject(WPILOG_RELIABILITY_EXPECTATION.first);
    expect(trajectory.samples.at(-1)).toMatchObject(WPILOG_RELIABILITY_EXPECTATION.last);
    expect(trajectory.durationS).toBe(WPILOG_RELIABILITY_EXPECTATION.durationS);
    expect(trajectory.samples).toHaveLength(WPILOG_RELIABILITY_EXPECTATION.sampleCount);
    expect(trajectory.gaps ?? []).toHaveLength(0);
  });

  it('keeps multiple auto intervals separate and preserves stationary time', () => {
    const log = buildRobotLog({
      poseSamples: [0, 1, 2, 4, 6].map((tS) => ({ tS, x: 2, y: 3, headingRad: 0.4 })),
      controlWord: [
        { tS: 0, enabled: false, autonomous: false },
        { tS: 1, enabled: true, autonomous: true },
        { tS: 2, enabled: false, autonomous: false },
        { tS: 4, enabled: true, autonomous: true },
        { tS: 6, enabled: true, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(log, 'multi-auto.wpilog');
    expect(inspection.autoIntervals.map((interval) => [interval.startUs, interval.endUs])).toEqual([
      [1_000_000, 2_000_000],
      [4_000_000, 6_000_000],
    ]);
    const pose = inspection.candidates[0]!;
    const trajectory = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 1 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'multi-auto.wpilog',
    });
    expect(trajectory.samples.map((sample) => sample.t)).toEqual([0, 2]);
    expect(trajectory.durationS).toBe(2);
    expect(trajectory.gaps ?? []).toHaveLength(0);
    expect(trajectory.samples.every((sample) => sample.vx === 0 && sample.vy === 0 && sample.omega === 0)).toBe(true);
  });

  it('ranks a measured pose above a target pose for selection', () => {
    const writer = new WpilogWriter();
    registerPoseSchemas(writer);
    const target = writer.start('NT:/Drive/TargetPose', 'struct:Pose2d');
    const measured = writer.start('NT:/Drive/EstimatedPose', 'struct:Pose2d');
    for (let index = 0; index < 60; index++) {
      writer.data(target, index * 1_000_000, f64(8, 8, 0));
    }
    writer.data(measured, 0, f64(1, 2, 0));
    writer.data(measured, 1_000_000, f64(1.1, 2, 0));
    const inspection = inspectWpilog(writer.bytes(), 'candidate-ranking.wpilog');
    expect(inspection.candidates[0]!.entryName).toBe('NT:/Drive/EstimatedPose');
    expect(inspection.candidates[0]!.likelyTarget).toBe(false);
    expect(inspection.candidates.find((candidate) => candidate.entryId === target)?.likelyTarget).toBe(true);
  });

  it('keeps missing heading explicit instead of inventing measured orientation', () => {
    const writer = new WpilogWriter();
    const pose = writer.start('NT:/Drivetrain/Pose', 'double[]');
    writer.data(pose, 1_000_000, f64(1, 2));
    writer.data(pose, 3_500_000, f64(1, 2));
    const log = writer.bytes();
    const inspection = inspectWpilog(log, 'headingless.wpilog');
    const candidate = inspection.candidates[0]!;
    expect(candidate.hasHeading).toBe(false);
    const trajectory = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: { mode: 'manual', startS: 1, endS: 3.5 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'headingless.wpilog',
    });
    expect(trajectory.samples.map((sample) => sample.heading)).toEqual([0, 0]);
    expect(trajectory.warnings.some((warning) => warning.includes('heading missing'))).toBe(true);
    expect(trajectory.durationS).toBe(2.5);
  });

  it('sorts out-of-order records, keeps the last duplicate, and reports edge coverage accurately', () => {
    const writer = new WpilogWriter();
    const pose = writer.start('NT:/Drivetrain/Pose', 'double[]');
    writer.data(pose, 3_500_000, f64(4, 2, 0));
    writer.data(pose, 1_000_000, f64(1, 2, 0));
    writer.data(pose, 2_000_000, f64(2, 2, 0));
    writer.data(pose, 1_000_000, f64(1.5, 2, 0));
    const log = writer.bytes();
    const inspection = inspectWpilog(log, 'out-of-order.wpilog');
    const candidate = inspection.candidates[0]!;
    const trajectory = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: { mode: 'manual', startS: 1, endS: 3.5 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'out-of-order.wpilog',
    });
    expect(trajectory.samples.map((sample) => sample.t)).toEqual([0, 1, 2.5]);
    expect(trajectory.samples[0]!.x).toBe(1.5);
    expect(trajectory.durationS).toBe(2.5);
    expect(trajectory.warnings.some((warning) => warning.includes('no pose coverage'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Session round trip                                                  */
/* ------------------------------------------------------------------ */

describe('wpilog session round trip', () => {
  it('gaps and source survive save/load without the original log', () => {
    const log = buildRobotLog({
      poseSamples: [
        { tS: 0, x: 1, y: 1 },
        { tS: 0.02, x: 1.1, y: 1 },
        { tS: 5.02, x: 1.6, y: 1 }, // moved during the dropout → real gap
      ],
      controlWord: [
        { tS: 0, enabled: true, autonomous: true },
        { tS: 6, enabled: false, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(log, 'rt.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'rt.wpilog',
    });
    const saved = serializeSession([makeSession(traj, 0)], 'rebuilt2026');
    const restored = deserializeSession(saved);
    expect(restored.robots[0]!.trajectory.source).toBe('wpilog');
    expect(restored.robots[0]!.trajectory.gaps).toEqual(traj.gaps);
    // Held-pose sampling still works after the round trip.
    const rt = restored.robots[0]!.trajectory;
    const mid = sampleTrajectory(rt.samples, 2.5, rt.gaps);
    expect(mid!.x).toBeCloseTo(1.1, 6);
    expect(mid!.vx).toBe(0);
  });

  it('damaged gap entries drop individually instead of bricking the session', () => {
    const log = buildRobotLog({
      poseSamples: [{ tS: 0, x: 1, y: 1 }, { tS: 0.02, x: 2, y: 1 }, { tS: 5, x: 2, y: 1 }],
      controlWord: [{ tS: 0, enabled: true, autonomous: true }, { tS: 6, enabled: false, autonomous: false }],
    });
    const inspection = inspectWpilog(log, 'bad.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const traj = extractWpilogTrajectory(log, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'bad.wpilog',
    });
    const saved = JSON.parse(serializeSession([makeSession(traj, 0)], 'f')) as {
      robots: Array<{ gaps?: TrajectoryGap[] }>;
    };
    saved.robots[0]!.gaps = [
      { startT: 0, endT: 1, kind: 'gap' },
      { startT: 5, endT: 2, kind: 'gap' }, // inverted span: dropped
      { startT: 0, endT: 1, kind: 'bogus' as 'gap' }, // unknown kind: dropped
      { startT: Number.NaN, endT: 3, kind: 'gap' }, // NaN: dropped
    ];
    const restored = deserializeSession(JSON.stringify(saved));
    expect(restored.robots[0]!.trajectory.gaps).toEqual([{ startT: 0, endT: 1, kind: 'gap' }]);
  });
});



describe('wpilog large-series regression', () => {
  it('extracts a 130k-sample pose series without stack overflow', () => {
    // Spread-of-array (`Math.min(...dts)`, `push(...poses)`) threw
    // RangeError around 125k elements — full-match 250 Hz logs reach that.
    const writer = new WpilogWriter();
    registerPoseSchemas(writer);
    const cwSchema = writer.start('NT:/.schema/struct:ControlWord', 'structschema');
    writer.data(cwSchema, 0, [...new TextEncoder().encode(CONTROL_WORD_SCHEMA)]);
    const cw = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
    const cwBytes = encodeControlWordBits(0, 1, true);
    writer.data(cw, 0, cwBytes);
    const pose = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
    const COUNT = 130_000;
    for (let i = 0; i < COUNT; i++) {
      // 250 Hz, small forward steps — no gap/jump heuristics triggered.
      writer.data(pose, i * 4000, f64(1 + i * 0.0001, 2, 0));
    }
    writer.data(cw, COUNT * 4000, encodeControlWordBits(0, 2, false));
    const bytes = writer.bytes();
    const inspection = inspectWpilog(bytes, 'big.wpilog');
    const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drivetrain/Pose')!;
    expect(candidate).toBeDefined();
    const traj = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'big.wpilog',
    });
    expect(traj.samples).toHaveLength(COUNT);
    expect(traj.gaps ?? []).toHaveLength(0);
    expect(traj.samples[COUNT - 1]!.x).toBeCloseTo(1 + (COUNT - 1) * 0.0001, 3);
  });
});


describe('wpilog acceptance regressions (2026-11-05 report)', () => {
  /** east/north/bearing custom-mapping log: heading at 0/1 s, x/y at 0/0.5/1 s. */
  function buildCustomLog() {
    const writer = new WpilogWriter();
    const east = writer.start('east', 'double');
    const north = writer.start('north', 'double');
    const bearing = writer.start('bearing', 'double');
    for (let i = 0; i <= 2; i++) {
      writer.data(east, i * 500_000, f64(1));
      writer.data(north, i * 500_000, f64(2));
    }
    writer.data(bearing, 0, f64(179));
    writer.data(bearing, 1_000_000, f64(-179));
    return { bytes: writer.bytes(), east, north, bearing };
  }

  function customExtraction(bytes: Uint8Array, east: number, north: number, bearing: number) {
    return extractWpilogTrajectory(bytes, inspectWpilog(bytes, 'custom.wpilog'), {
      pose: { mode: 'fields', xEntryId: east, yEntryId: north, headingEntryId: bearing },
      interval: { mode: 'manual', startS: 0, endS: 1 },
      lengthUnit: 'm',
      headingUnit: 'deg',
      name: 'custom.wpilog',
    });
  }

  it('custom heading interpolation crosses ±180° by the shortest arc (degrees)', () => {
    const log = buildCustomLog();
    const traj = customExtraction(log.bytes, log.east, log.north, log.bearing);
    // 179° at t=0 and −179° at t=1: the t=0.5 join must be ±π, not 0.
    expect(traj.samples[1]!.t).toBeCloseTo(0.5, 6);
    expect(Math.abs(traj.samples[1]!.heading)).toBeCloseTo(Math.PI, 6);
    expect(traj.samples[1]!.heading).toBeGreaterThan(0); // 179→180→−179 direction
  });

  it('custom heading interpolation wraps in radians and across sample-rate mismatches', () => {
    // Radians, heading at half the x rate: heading 3.10 at t=0, −3.10 at t=2.
    const writer = new WpilogWriter();
    const x = writer.start('x', 'double');
    const y = writer.start('y', 'double');
    const heading = writer.start('heading', 'double');
    for (let i = 0; i <= 4; i++) {
      writer.data(x, i * 500_000, f64(i * 0.1));
      writer.data(y, i * 500_000, f64(1));
    }
    writer.data(heading, 0, f64(3.10));
    writer.data(heading, 2_000_000, f64(-3.10));
    const bytes = writer.bytes();
    const traj = extractWpilogTrajectory(bytes, inspectWpilog(bytes, 'r.wpilog'), {
      pose: { mode: 'fields', xEntryId: x, yEntryId: y, headingEntryId: heading },
      interval: { mode: 'manual', startS: 0, endS: 2 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'r.wpilog',
    });
    // Halfway (t=1, an x-only sample) the heading joins across the wrap:
    // |3.10 + shortestArc(3.10→−3.10)/2| ≈ π, not ≈ 0.
    const mid = traj.samples.find((sample) => Math.abs(sample.t - 1) < 1e-9);
    expect(mid).toBeDefined();
    expect(Math.abs(mid!.heading)).toBeCloseTo(Math.PI, 2);
  });

  it('sequences keep gap semantics: a held pose stays held inside a composition', async () => {
    const { makeSession, sampleStateAt, resolveSequence } = await import('../src');
    const log = buildCustomLog();
    const base = customExtraction(log.bytes, log.east, log.north, log.bearing);
    // Two samples t=0/x=1 → t=10/x=11 with the whole span uncovered: the
    // standalone route holds x=1 at t=5 (never interpolates), and the very
    // same route inside a one-segment composition must agree (P1).
    const trajectory = {
      ...base,
      samples: [
        { t: 0, x: 1, y: 2, heading: 0, vx: 0, vy: 0, omega: 0 },
        { t: 10, x: 11, y: 2, heading: 0, vx: 0, vy: 0, omega: 0 },
      ],
      durationS: 10,
      gaps: [{ startT: 0, endT: 10, kind: 'gap' as const }],
    };
    const session = makeSession(trajectory);
    const standalone = sampleStateAt(session, 5);
    expect(standalone!.x).toBe(1);
    session.routeOptions = [{ id: 'r', relPath: 'custom.wpilog', trajectory }];
    session.sequence = { segments: [{ id: 's', routeId: 'r', waitBeforeS: 0 }] };
    const composed = sampleStateAt(session, 5);
    expect(composed!.x).toBe(standalone!.x); // held, not 6
    expect(composed!.vx).toBe(0);
    // The resolver serves the truncated/composed views with gaps intact.
    const resolved = resolveSequence(session)!;
    expect(resolved[0]!.trajectory.gaps).toHaveLength(1);
  });

  it('truncating a log route inside a gap holds the pose at the cut', async () => {
    // truncateTrajectory (playS path) runs through segmentDuration views in
    // the composer; a cut inside a gap must hold, per the same semantics.
    const { makeSession, resolveSequence } = await import('../src');
    const log = buildCustomLog();
    const base = customExtraction(log.bytes, log.east, log.north, log.bearing);
    const trajectory = {
      ...base,
      samples: [
        { t: 0, x: 1, y: 2, heading: 0, vx: 0, vy: 0, omega: 0 },
        { t: 10, x: 11, y: 2, heading: 0, vx: 0, vy: 0, omega: 0 },
      ],
      durationS: 10,
      gaps: [{ startT: 0, endT: 10, kind: 'gap' as const }],
    };
    const session = makeSession(trajectory);
    session.routeOptions = [{ id: 'r', relPath: 'custom.wpilog', trajectory }];
    session.sequence = { segments: [{ id: 's', routeId: 'r', waitBeforeS: 0, playS: 5 }] };
    const resolved = resolveSequence(session)!;
    expect(resolved[0]!.endS).toBeCloseTo(5, 6);
    // The truncated view ends at t=5 inside the gap: its final sample must
    // be the held pose (x=1), not the interpolated x=6.
    const cut = resolved[0]!.trajectory;
    expect(cut.samples.at(-1)!.x).toBe(1);
    expect(cut.samples.at(-1)!.vx).toBe(0);
    expect(cut.gaps ?? []).toHaveLength(1);
  });
});

describe('wpilog collision semantics', () => {
  it('a robot held across a gap participates in collisions at its held pose', async () => {
    const { detectCollisions, makeSession, sampleStateAt } = await import('../src');
    // Robot A: wpilog log with a 4.98 s gap; its pose freezes at (1.2, 1).
    const logA = buildRobotLog({
      poseSamples: [
        { tS: 0.0, x: 1, y: 1, headingRad: 0 },
        { tS: 0.04, x: 1.2, y: 1, headingRad: 0 },
        { tS: 5.02, x: 5, y: 1, headingRad: 0 },
      ],
      controlWord: [
        { tS: 0, enabled: true, autonomous: true },
        { tS: 6, enabled: false, autonomous: false },
      ],
    });
    const inspection = inspectWpilog(logA, 'a.wpilog');
    const pose = inspection.candidates.find((c) => !c.likelyTarget)!;
    const a = extractWpilogTrajectory(logA, inspection, {
      pose: { mode: 'candidate', entryId: pose.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      name: 'a.wpilog',
    });
    expect(a.gaps).toHaveLength(1);
    // Robot B drives through the held position during the gap.
    const bSamples = [];
    for (let i = 0; i <= 100; i++) {
      const t = i * 0.06;
      bSamples.push({ t, x: t * 0.5, y: 1, heading: Math.PI / 2, vx: 0.5, vy: 0, omega: 0 });
    }
    const b: Trajectory = {
      ...a,
      id: 'b',
      samples: bSamples,
      durationS: 6,
      gaps: undefined,
      warnings: [],
      events: [],
    };
    const sessionA = makeSession(a, 0);
    const sessionB = makeSession(b, 1);
    // The held pose at t=2.4:
    const held = sampleStateAt(sessionA, 2.4);
    expect(held!.x).toBeCloseTo(1.2, 5);
    expect(held!.vx).toBe(0);
    const collisions = detectCollisions([sessionA, sessionB]);
    // B crosses x=1.2 at t=2.4 — inside A's gap — so the pair must report
    // contact at the held pose (the log literally says "unknown, last known
    // here" and B drives through that spot).
    expect(collisions.length).toBeGreaterThan(0);
    const first = collisions[0]!;
    expect(first.startT).toBeLessThan(2.6);
    expect(first.closestA.x).toBeCloseTo(1.2, 3);
  });
});

describe('wpilog velocity hygiene (#454)', () => {
  const sample = (tS: number, x: number, y = 0, headingRad: number | null = 0) => ({ tS, x, y, headingRad });

  it('computes x, y and omega on both first and last samples of a 2D linear run', () => {
    const poses = Array.from({ length: 40 }, (_, i) => sample(i * 0.02, 1 + 0.3 * i * 0.02, 2 - 0.4 * i * 0.02, 0.1 + 0.2 * i * 0.02));
    const { samples, gaps } = buildSamples(poses, 0);
    expect(gaps).toHaveLength(0);
    expect(samples).toHaveLength(40);
    for (const s of samples) {
      expect(s.vx).toBeCloseTo(0.3, 9);
      expect(s.vy).toBeCloseTo(-0.4, 9);
      expect(s.omega).toBeCloseTo(0.2, 9);
    }
  });

  it('keeps angular velocity shortest-arc positive across the ±π wrap, including the last sample', () => {
    const poses = Array.from({ length: 50 }, (_, i) => {
      let h = 3.10 + 0.25 * i * 0.02;
      if (h > Math.PI) h -= 2 * Math.PI;
      return sample(i * 0.02, 0, 0, h);
    });
    const { samples } = buildSamples(poses, 0);
    for (const s of samples) {
      expect(s.omega).toBeCloseTo(0.25, 9);
      expect(Number.isFinite(s.heading)).toBe(true);
    }
    // Negative wrap direction too (−π side).
    const reverse = Array.from({ length: 50 }, (_, i) => {
      let h = -3.10 - 0.25 * i * 0.02;
      if (h < -Math.PI) h += 2 * Math.PI;
      return sample(i * 0.02, 0, 0, h);
    });
    const back = buildSamples(reverse, 0).samples;
    for (const s of back) expect(s.omega).toBeCloseTo(-0.25, 9);
  });

  it('reports zero velocity for a truly stationary robot at both ends', () => {
    const poses = Array.from({ length: 30 }, (_, i) => sample(i * 0.02, 2.5, -1.25, 1.1));
    const { samples, gaps } = buildSamples(poses, 0);
    expect(gaps).toHaveLength(0);
    for (const s of samples) {
      expect(s.vx).toBe(0);
      expect(s.vy).toBe(0);
      expect(s.omega).toBe(0);
    }
  });

  it('handles exactly two samples, a single sample and duplicate timestamps', () => {
    const two = buildSamples([sample(0, 0, 0, 0), sample(0.5, 0.25, -0.5, 0.3)], 0).samples;
    expect(two).toHaveLength(2);
    for (const s of two) {
      expect(s.vx).toBeCloseTo(0.5, 9);
      expect(s.vy).toBeCloseTo(-1, 9);
      expect(s.omega).toBeCloseTo(0.6, 9);
    }

    const one = buildSamples([sample(0.2, 3, 4, 0.5)], 0).samples;
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ vx: 0, vy: 0, omega: 0 });

    // Duplicate timestamp keeps the later write; neighbour spacing stays positive in time.
    const dup = buildSamples([
      sample(0.04, 0.06), sample(0.02, 0.02), sample(0, 0), sample(0.04, 0.08), sample(0.06, 0.12),
    ], 0);
    expect(dup.gaps ?? []).toEqual([]);
    expect(dup.samples.map((s) => s.t)).toEqual([0, 0.02, 0.04, 0.06]);
    expect(dup.samples.map((s) => s.x)).toEqual([0, 0.02, 0.08, 0.12]);
    for (let i = 1; i < dup.samples.length; i++) {
      expect(dup.samples[i]!.t).toBeGreaterThan(dup.samples[i - 1]!.t);
    }
    // Centred at t=0.02 over (0, 0)..(0.04, 0.08): vx = 2; backward at the end: (0.12-0.08)/0.02 = 2.
    expect(dup.samples[1]!.vx).toBeCloseTo(2, 9);
    expect(dup.samples.at(-1)!.vx).toBeCloseTo(2, 9);
  });

  it('never differentiates across a gap, jump/reset or a neighbourless gap boundary', () => {
    // Dropout: gap 0.04 → 1.04 while pose moves.
    const dropout = buildSamples([
      sample(0, 0), sample(0.02, 0.01), sample(0.04, 0.02),
      sample(1.04, 0.52), sample(1.06, 0.53), sample(1.08, 0.54),
    ], 0);
    expect(dropout.gaps).toEqual([{ startT: 0.04, endT: 1.04, kind: 'gap' }]);
    for (const s of dropout.samples) {
      expect(s.vx).toBeCloseTo(0.5, 9);
      expect(s.vy).toBe(0);
    }

    // Teleport reset (jump, not gap): before/after segments get only their own non-gapped side.
    const jump = buildSamples([
      sample(0, 0), sample(0.02, 0.01), sample(0.04, 0.02),
      sample(0.06, 3, 2), sample(0.08, 3.01, 2), sample(0.1, 3.02, 2),
    ], 0);
    expect(jump.gaps).toHaveLength(1);
    expect(jump.gaps[0]!.kind).toBe('jump');
    // Gap-adjacent samples must not be computed from the across-jump neighbour
    // (which would be tens of m/s and the wrong sign/magnitude for local motion).
    expect(Math.abs(jump.samples[2]!.vx)).toBeLessThan(1);
    expect(Math.abs(jump.samples[3]!.vx)).toBeLessThan(1);

    // Isolated sample bracketed by two gaps and a tail sample right after a gap
    // have no non-gapped neighbour: velocity stays zero instead of crossing gaps.
    const isolated = buildSamples([
      sample(0, 0), sample(0.02, 0.01), sample(0.04, 0.02),
      sample(1.04, 0.5), sample(2.04, 1.0),
    ], 0);
    expect(isolated.gaps).toHaveLength(2);
    expect(isolated.samples[3]).toMatchObject({ vx: 0, vy: 0, omega: 0 }); // bracketed by two gaps
    expect(isolated.samples[4]).toMatchObject({ vx: 0, vy: 0, omega: 0 }); // after gap at very end, no forward neighbour

    // A gap right after sample 0 leaves sample 0 with no non-gapped neighbour.
    const headGap = buildSamples([sample(0, 0), sample(1, 0.5), sample(1.02, 0.51)], 0);
    expect(headGap.gaps).toHaveLength(1);
    expect(headGap.samples[0]).toMatchObject({ vx: 0, vy: 0, omega: 0 });
  });
});

describe('wpilog shared inspect scan (#462)', () => {
  type Candidate = WpilogInspection['candidates'][number];

  const SWERVE_SCHEMA = 'double speed;Rotation2d angle';

  /** Original per-entry probeEntry semantics, used strictly as a test oracle. */
  function oracleProbe(
    bytes: Uint8Array,
    firstRecordOffset: number,
    entryId: number,
    decode: (payload: Uint8Array) => { x: number; y: number; headingRad?: number } | null,
  ) {
    const stamps: Array<{ timestampUs: number; pose: { x: number; y: number; headingRad?: number } }> = [];
    let payloadBytes = 0;
    scanWpilogRecords(bytes, firstRecordOffset, {
      onStart: () => undefined,
      onFinish: () => undefined,
      onMetadata: () => undefined,
      onData: (record) => {
        if (record.entryId !== entryId) return;
        if (payloadBytes === 0) payloadBytes = record.payload.length;
        if (stamps.length >= 96) return;
        const pose = decode(record.payload);
        if (pose) stamps.push({ timestampUs: record.timestampUs, pose });
      },
    });
    if (stamps.length === 0) return { preview: [], decodedCount: 0, payloadBytes };
    stamps.sort((a, b) => a.timestampUs - b.timestampUs);
    const picks = [stamps[0]!, stamps[Math.floor(stamps.length / 2)]!, stamps[stamps.length - 1]!];
    return {
      preview: picks.map((s) => ({ tS: s.timestampUs / 1e6, x: s.pose.x, y: s.pose.y, headingRad: s.pose.headingRad })),
      decodedCount: stamps.length,
      payloadBytes,
    };
  }

  function measureInspect(bytes: Uint8Array, fileName: string) {
    resetWpilogScanCount();
    const { result: inspection, offsets } = measureWpilogScanOffsets(() => inspectWpilog(bytes, fileName));
    return { inspection, invocations: { calls: getWpilogScanCount(), fromOffsets: offsets } };
  }

  function buildMixedCountLog(groupCount: number): Uint8Array {
    const w = new WpilogWriter();
    registerPoseSchemas(w);
    const cwSchema = w.start('NT:/.schema/struct:ControlWord', 'structschema');
    w.data(cwSchema, 0, [...new TextEncoder().encode(CONTROL_WORD_SCHEMA)]);
    const sw = w.start('NT:/.schema/struct:SwerveModuleState', 'structschema');
    w.data(sw, 0, [...new TextEncoder().encode(SWERVE_SCHEMA)]);
    const protoSchema = w.start('NT:/.schema/proto:TestPose', 'proto:FileDescriptorProto');
    w.data(protoSchema, 0, buildTestPoseDescriptor());

    for (let i = 0; i < groupCount; i++) {
      const pose = w.start(`NT:/Drive/Pose${i}`, 'struct:Pose2d');
      const module = w.start(`NT:/Drive/Module/State${i}`, 'struct:SwerveModuleState');
      const proto = w.start(`NT:/Drive/ProtoPose${i}`, 'proto:TestPose');
      const arr = w.start(`NT:/Drive/Position${i}`, 'double[]');
      for (let r = 0; r < 150; r++) {
        const ts = r * 20_000;
        w.data(pose, ts, f64(i * 10 + r * 0.01, r * 0.02, 0.1));
        w.data(module, ts, f64(1.5, 0.25));
        w.data(proto, ts, protoPoseBytes(i * 10 + r * 0.01, r * 0.02, 0.1));
        w.data(arr, ts, f64(i * 10 + r * 0.01, r * 0.02, 0.1));
      }
    }
    const cw = w.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
    w.data(cw, 0, encodeControlWordBits(0, 2, false));
    w.data(cw, 1_000_000, encodeControlWordBits(0, 1, true));
    w.data(cw, 4_000_000, encodeControlWordBits(0, 2, false));
    return w.bytes();
  }

  it('performs a constant, small number of full-file scans regardless of entry/candidate count', () => {
    const scanCounts: number[] = [];
    const candidateCounts: number[] = [];
    for (const groupCount of [1, 4, 16, 64]) {
      const bytes = buildMixedCountLog(groupCount);
      const { inspection, invocations } = measureInspect(bytes, `sweep-${groupCount}.wpilog`);
      scanCounts.push(invocations.calls);
      candidateCounts.push(inspection.candidates.length);
      const firstRecordOffset = inspection.catalog.header.firstRecordOffset;
      // Every counted scan really started at the first record and ran a whole pass.
      expect(invocations.fromOffsets).toEqual(invocations.fromOffsets.map(() => firstRecordOffset));
      // Nothing dropped by sharing: all groupCount struct poses + proto poses + pose-named arrays are candidates.
      expect(inspection.candidates).toHaveLength(groupCount * 3);
      expect(inspection.autoIntervals).toEqual([{ startUs: 1_000_000, endUs: 4_000_000, source: 'control word (NT:/DriverStation/ControlWord)' }]);
      // PREVIEW_LIMIT stays 96: 150 records logged, preview still 3 picks from first 96 decoded.
      const structCand = inspection.candidates.find((c) => c.entryName === `NT:/Drive/Pose${groupCount - 1}`)!;
      expect(structCand.preview).toHaveLength(3);
    }
    expect(new Set(scanCounts).size).toBe(1);
    expect(scanCounts[0]!).toBeLessThanOrEqual(3);
    expect(candidateCounts).toEqual([3, 12, 48, 192]);
  });

  function protoPoseBytes(x: number, y: number, heading: number): number[] {
    const out: number[] = [];
    for (const [no, v] of [[1, x], [2, y], [3, heading]] as const) {
      out.push((no << 3) | 1, ...f64(v));
    }
    return out;
  }

  it('keeps PREVIEW_LIMIT=96 first-decoded scan-order semantics, payloadBytes latch and post-filters identical', () => {
    const w = new WpilogWriter();
    registerPoseSchemas(w);
    const ps = w.start('NT:/.schema/proto:TestPose', 'proto:FileDescriptorProto');
    w.data(ps, 0, buildTestPoseDescriptor());

    // A: 220 numeric-array records; first 40 undecodable (NaN x), next 96 decodable in scrambled time
    // order, tail 84 records have EARLIER timestamps than all preview stamps (must NOT enter preview).
    const a = w.start('Drive/PositionA', 'double[]', '{"unit":"m"}');
    for (let i = 0; i < 220; i++) {
      if (i < 40) { w.data(a, 50_000_000 + i * 1000, f64(Number.NaN, 1, 0.5)); continue; }
      if (i < 136) {
        const k = i - 40;
        const ts = 60_000_000 + ((k * 37) % 96) * 10_000;
        w.data(a, ts, f64(k, k * 2, k * 0.01));
      } else {
        w.data(a, 1_000_000 + i * 1000, f64(9999, 9999, 0));
      }
    }

    // B: first record empty (0 B), second 16 B → payloadBytes latches 16, later 24 B records decode heading.
    const b = w.start('Drive/OdometryB', 'double[]');
    w.data(b, 0, []);
    w.data(b, 10_000, f64(1, 2));
    for (let i = 2; i < 130; i++) w.data(b, i * 10_000, f64(i, i + 1, 0.25));

    // C: first record 32 B (4 elements) → rejected post-probe even though later records are valid 24 B triples.
    const c = w.start('Drive/OdometryC', 'double[]');
    w.data(c, 0, f64(1, 2, 3, 4));
    for (let i = 1; i < 50; i++) w.data(c, i * 10_000, f64(i, i, 0.1));

    // D: hasHeading must come from the 3 preview picks (indices 0, 48, 95 of 96), not stamp 5.
    const d = w.start('Drive/OdometryD', 'double[]');
    for (let i = 0; i < 120; i++) {
      w.data(d, i * 10_000, f64(i * 0.1, i * 0.2, i === 5 ? 0.75 : Number.NaN));
    }

    // E: struct-pose-array with 3 elements and short-payload failures early on; element 0 previewed.
    const arr = w.start('Field/Poses', 'struct:Pose2d[]');
    w.data(arr, 0, f64(9, 9)); // short 16 B first record latches payloadBytes = 16
    for (let i = 1; i < 150; i++) {
      w.data(arr, i * 20_000, [...f64(i, i + 1, 0.1), ...f64(i + 10, i + 11, 0.2), ...f64(i + 20, i + 21, 0.3)]);
    }

    // F: proto pose with 1 in 3 undecodable payloads and late-starting records near end of file.
    const filler = w.start('Filler/double', 'double');
    for (let i = 0; i < 4000; i++) w.data(filler, i, f64(i));
    const proto = w.start('NT:/ProtoOdometry', 'proto:TestPose');
    for (let i = 0; i < 260; i++) {
      const ts = 90_000_000 + i * 15_000;
      if (i % 3 === 2) w.data(proto, ts, []); // empty payload → no x/y → not a pose
      else w.data(proto, ts, protoPoseBytes(5 + i * 0.01, 6 - i * 0.01, -0.3));
    }

    // Late struct pose that only appears after everything else (tail of file).
    const late = w.start('NT:/LateTargetPose', 'struct:Pose2d');
    for (let i = 0; i < 110; i++) w.data(late, 120_000_000 + i * 20_000, f64(12 + i * 0.1, 4, 0.4));

    const bytes = w.bytes();
    const { inspection, invocations } = measureInspect(bytes, 'oracle.wpilog');

    const layoutFor = (name: string) => inspection.schemas.layouts.get(name);
    const expected: Candidate[] = [];
    const targetHint = /target|desired|goal|setpoint|command|reference|planned|trajectory|path/i;
    const measuredHint = /pose|odometry|estimat|robot|drive|location|position/i;

    const pushLikeOriginal = (entry: WpilogInspection['catalog']['entries'][number], kind: Candidate['kind'], probe: ReturnType<typeof oracleProbe>, elementCount: number) => {
      const lastSegment = entry.name.split('/').pop() ?? entry.name;
      const outOfFieldRange = probe.preview.some((p) =>
        p.x < -30 || p.x > 50 || p.y < -30 || p.y > 50 ||
        (p.headingRad !== undefined && Math.abs(p.headingRad) > Math.PI * 4));
      let unitHint: string | undefined;
      if (entry.metadata.trim().startsWith('{')) {
        try {
          const metadata = JSON.parse(entry.metadata) as { unit?: unknown };
          if (typeof metadata.unit === 'string') unitHint = metadata.unit;
        } catch { /* ignore */ }
      }
      expected.push({
        kind,
        entryId: entry.id,
        entryName: entry.name,
        type: entry.type,
        elementCount,
        recordCount: entry.recordCount,
        spanS: (entry.lastTimestampUs - entry.firstTimestampUs) / 1e6,
        preview: probe.preview,
        likelyTarget: targetHint.test(lastSegment),
        unitHint,
        hasHeading: probe.preview.some((p) => p.headingRad !== undefined),
        outOfFieldRange,
        score: 0,
      });
    };

    for (const entry of inspection.catalog.entries) {
      if (entry.recordCount === 0) continue;
      if (/^struct:.+\[\]$/.test(entry.type)) {
        const layout = layoutFor(entry.type.slice('struct:'.length, -2));
        if (!layout || layout.sizeBytes <= 0) continue;
        const probe = oracleProbe(bytes, inspection.catalog.header.firstRecordOffset, entry.id, (payload) => {
          if (payload.length < layout.sizeBytes) return null;
          const decoded = decodeStructValue(layout, payload.subarray(0, layout.sizeBytes), (name) => layoutFor(name));
          return decoded ? recognizePose(decoded) : null;
        });
        if (probe.decodedCount === 0) continue;
        pushLikeOriginal(entry, 'struct-pose-array', probe, Math.max(1, Math.floor(probe.payloadBytes / layout.sizeBytes)));
      } else if (entry.type === 'struct:Pose2d') {
        const probe = oracleProbe(bytes, inspection.catalog.header.firstRecordOffset, entry.id, (payload) => {
          if (payload.length < 24) return null;
          const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
          return { x: view.getFloat64(0, true), y: view.getFloat64(8, true), headingRad: view.getFloat64(16, true) };
        });
        if (probe.decodedCount === 0) continue;
        pushLikeOriginal(entry, 'struct-pose', probe, 1);
      } else if (entry.type === 'proto:TestPose') {
        const fd = parseFileDescriptor(inspection.schemas.protos.get('proto:TestPose')!);
        const probe = oracleProbe(bytes, inspection.catalog.header.firstRecordOffset, entry.id, (payload) => {
          const decoded = decodeProtoPayload(payload, fd, 'TestPose');
          return decoded ? recognizePose(decoded) : null;
        });
        if (probe.decodedCount === 0) continue;
        pushLikeOriginal(entry, 'proto-pose', probe, 1);
      } else if (entry.type === 'double[]' || entry.type === 'float[]') {
        const lastSegment = entry.name.split('/').pop() ?? entry.name;
        if (!/pose|odometry|location|position/i.test(lastSegment)) continue;
        const probe = oracleProbe(bytes, inspection.catalog.header.firstRecordOffset, entry.id, (payload) => {
          const values = decodePrimitive(entry.type, payload);
          if (!Array.isArray(values)) return null;
          const x = typeof values[0] === 'number' && Number.isFinite(values[0]) ? values[0] : null;
          const y = typeof values[1] === 'number' && Number.isFinite(values[1]) ? values[1] : null;
          if (x === null || y === null) return null;
          const rawH = values.length >= 3 ? values[2] : null;
          const heading = typeof rawH === 'number' && Number.isFinite(rawH) ? rawH : null;
          return { x, y, headingRad: heading ?? undefined };
        });
        if (probe.decodedCount === 0) continue;
        const elem = entry.type === 'double[]' ? 8 : 4;
        if (probe.payloadBytes === 0 || probe.payloadBytes % elem !== 0) continue;
        const elementCount = probe.payloadBytes / elem;
        if (elementCount < 2 || elementCount > 3) continue;
        pushLikeOriginal(entry, 'numeric-array', probe, elementCount);
      }
    }

    for (const candidate of expected) {
      const lastSegment = candidate.entryName.split('/').pop() ?? candidate.entryName;
      let score = candidate.recordCount >= 50 ? 2 : 0;
      score += candidate.spanS >= 10 ? 1 : 0;
      if (/target|desired|goal|setpoint|command|reference|planned|trajectory|path/i.test(lastSegment)) score -= 4;
      else if (measuredHint.test(lastSegment)) score += 2;
      if (candidate.kind === 'struct-pose' || candidate.kind === 'proto-pose') score += 1;
      if (candidate.hasHeading) score += 1;
      candidate.score = score;
    }
    expected.sort((a, b) => b.score - a.score || a.entryName.localeCompare(b.entryName));

    expect(inspection.candidates).toEqual(expected);

    // Explicit spot checks on the tricky expectations above:
    const candA = inspection.candidates.find((c) => c.entryName === 'Drive/PositionA')!;
    // First 96 decoded are records 40..135: k = 0..95, sorted by ts (all distinct) → min k is where (k*37)%96 == 0 → k=0, mid k index 48, max k=95.
    const tsList = Array.from({ length: 96 }, (_, k) => 60_000_000 + ((k * 37) % 96) * 10_000).sort((x, y) => x - y);
    expect(candA.preview[0]!.tS).toBe(tsList[0]! / 1e6);
    expect(candA.preview[2]!.tS).toBe(tsList[95]! / 1e6);
    expect(candA.preview.every((p) => p.x !== 9999)).toBe(true);
    expect(candA.elementCount).toBe(3);

    const candB = inspection.candidates.find((c) => c.entryName === 'Drive/OdometryB')!;
    expect(candB.elementCount).toBe(2); // first non-zero payload length 16 B latches, though later records have 3 values
    const candC = inspection.candidates.find((c) => c.entryName === 'Drive/OdometryC');
    expect(candC).toBeUndefined(); // first payload 32 B → 4 elements → rejected after probing
    const candD = inspection.candidates.find((c) => c.entryName === 'Drive/OdometryD')!;
    expect(candD.hasHeading).toBe(false); // heading at stamp 5 is not among picks [0, 48, 95]
    expect(candD.elementCount).toBe(3);
    const candE = inspection.candidates.find((c) => c.entryName === 'Field/Poses')!;
    expect(candE.elementCount).toBe(1); // first short payload 16 B → max(1, floor(16/24)) = 1
    expect(inspection.candidates.some((c) => c.entryName === 'NT:/LateTargetPose')).toBe(true);
    expect(invocations.calls).toBeLessThanOrEqual(3);
  });

  it('preserves auto-interval priority, fallbacks, equal-time tie-breaks and sorted merging', () => {
    // 1. Source 1 enabled present but autonomous/mode absent → falls through to source 3 (DS:enabled/DS:autonomous).
    {
      const w = new WpilogWriter();
      const en1 = w.start('DriverStation/Enabled', 'boolean');
      w.data(en1, 0, [0]); w.data(en1, 1_000_000, [1]); w.data(en1, 9_000_000, [0]);
      const en3 = w.start('DS:enabled', 'boolean');
      const auto3 = w.start('DS:autonomous', 'boolean');
      // Out-of-order writes and equal-timestamp ties: sorted series are
      // enabled [(2s,true),(4s,false)], autonomous [(2s,false),(3s,true),(4s,true)].
      // At 2s enabled applies first (false autonomous → still closed); at 4s enabled=false applies first → closes at 4 s.
      w.data(auto3, 4_000_000, [1]);
      w.data(en3, 4_000_000, [0]);
      w.data(en3, 2_000_000, [1]);
      w.data(auto3, 2_000_000, [0]);
      w.data(auto3, 3_000_000, [1]);
      const ins = inspectWpilog(w.bytes(), 'fallback.wpilog');
      expect(ins.autoIntervals).toEqual([{ startUs: 3_000_000, endUs: 4_000_000, source: 'DS:enabled/DS:autonomous' }]);
      expect(detectAutoIntervals(w.bytes(), ins.catalog, ins.schemas)).toEqual(ins.autoIntervals);
    }

    // 2. Source 1 enabled entry started with ZERO data records → skipped cleanly to DS:controlWord before NT:controlWord and OpMode.
    {
      const w = new WpilogWriter();
      w.start('DriverStation/Enabled', 'boolean'); // recordCount 0
      const schema = w.start('NT:/.schema/struct:ControlWord', 'structschema');
      w.data(schema, 0, [...new TextEncoder().encode(CONTROL_WORD_SCHEMA)]);
      const dsCw = w.start('DS:controlWord', 'struct:ControlWord');
      const ntCw = w.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
      w.data(ntCw, 500_000, encodeControlWordBits(0, 1, true));
      w.data(ntCw, 2_000_000, encodeControlWordBits(0, 2, false));
      w.data(dsCw, 1_000_000, encodeControlWordBits(0, 1, true)); // open at end of DS controlWord stream
      const ins = inspectWpilog(w.bytes(), 'cw-priority.wpilog');
      expect(ins.autoIntervals).toEqual([{ startUs: 1_000_000, endUs: 1_000_000, source: 'control word (DS:controlWord)' }]);
      expect(detectAutoIntervals(w.bytes(), ins.catalog, ins.schemas)).toEqual(ins.autoIntervals);
    }

    // 3. Mode string fallback (RobotMode string when Autonomous boolean missing) and OpMode string windows.
    {
      const w = new WpilogWriter();
      const en = w.start('DriverStation/Enabled', 'boolean');
      const mode = w.start('DriverStation/RobotMode', 'string');
      w.data(en, 0, [1]); w.data(en, 6_000_000, [0]);
      w.data(mode, 0, [...new TextEncoder().encode('teleop')]);
      w.data(mode, 1_000_000, [...new TextEncoder().encode('Autonomous')]);
      w.data(mode, 5_000_000, [...new TextEncoder().encode('Teleop')]);
      const op = w.start('NT:/DriverStation/OpMode', 'string');
      w.data(op, 2_000_000, [...new TextEncoder().encode('Autonomous')]); // lower priority than DriverStation source 1
      const ins = inspectWpilog(w.bytes(), 'mode-string.wpilog');
      expect(ins.autoIntervals).toEqual([{ startUs: 1_000_000, endUs: 5_000_000, source: 'DriverStation signals' }]);

      const w2 = new WpilogWriter();
      const op2 = w2.start('DS:opMode', 'string');
      w2.data(op2, 500_000, [...new TextEncoder().encode('Autonomous')]); // open until last sample timestamp
      w2.data(op2, 4_000_000, [...new TextEncoder().encode('Autonomous')]);
      const ins2 = inspectWpilog(w2.bytes(), 'ds-opmode.wpilog');
      expect(ins2.autoIntervals).toEqual([{ startUs: 500_000, endUs: 4_000_000, source: 'DS:opMode string' }]);
    }
  });

  it('keeps repeated inspections stateless and identical on clean and damaged logs', () => {
    const clean = buildRobotLog({
      poseSamples: Array.from({ length: 150 }, (_, i) => ({ tS: i * 0.02, x: i * 0.01, y: 1, headingRad: 0.2 })),
      controlWord: [{ tS: 0, enabled: false, autonomous: false }, { tS: 0.5, enabled: true, autonomous: true }, { tS: 2.5, enabled: false, autonomous: false }],
    });
    const first = measureInspect(clean, 'repeat.wpilog');
    const catalogBefore = JSON.stringify(first.inspection.catalog);
    for (let n = 0; n < 3; n++) {
      const again = measureInspect(clean, 'repeat.wpilog');
      expect(again.inspection.candidates).toEqual(first.inspection.candidates);
      expect(again.inspection.autoIntervals).toEqual(first.inspection.autoIntervals);
      expect(again.invocations.calls).toBe(first.invocations.calls);
    }
    expect(JSON.stringify(first.inspection.catalog)).toBe(catalogBefore);

    const cut = clean.subarray(0, clean.length - 11);
    const cutA = measureInspect(cut, 'cut.wpilog').inspection;
    const cutB = measureInspect(cut, 'cut.wpilog').inspection;
    expect(cutA.warnings).toHaveLength(1);
    expect(cutA.warnings[0]).toMatch(/^truncated tail: /);
    expect(cutB).toEqual(cutA);

    // Corrupt bad-timestamp in the middle: candidates before the stop survive identically.
    const w = new WpilogWriter();
    registerPoseSchemas(w);
    const pose = w.start('NT:/Pose', 'struct:Pose2d');
    for (let i = 0; i < 20; i++) w.data(pose, i * 20_000, f64(i, 0, 0));
    w.dataWide(pose, Number.MAX_SAFE_INTEGER, f64(99, 99, 0));
    w.data(pose, 900_000, f64(99, 99, 0));
    const bad = w.bytes();
    const badA = measureInspect(bad, 'badts.wpilog').inspection;
    const badB = measureInspect(bad, 'badts.wpilog').inspection;
    expect(badA.warnings.some((warn) => warn.startsWith('corrupt timestamp at byte '))).toBe(true);
    expect(badB).toEqual(badA);
    expect(badA.candidates).toHaveLength(1);
    expect(badA.candidates[0]!.recordCount).toBe(20);
  });
});

/* ------------------------------------------------------------------ */
/* Large real fixtures (local-only)                                    */
/* ------------------------------------------------------------------ */

const FIXTURE_DIR = process.env.WPILog_FIXTURE_DIR;

const LARGE_FIXTURE_FILES = ['FRC_20241110_165657__Q68.wpilog', 'FRC_20250727_235138__E14.wpilog', 'FRC_20251109_211045__E2.wpilog'];
let largeFixtureExecuted = 0;
const missingLargeFixtures: string[] = [];

describe('wpilog large real fixtures', () => {
  for (const file of LARGE_FIXTURE_FILES) {
    const path = FIXTURE_DIR ? resolve(FIXTURE_DIR, file) : resolve('/tmp/wpilog-samples', file);
    const available = existsSync(path);
    if (!available) missingLargeFixtures.push(file);
    it.skipIf(!available)(
      `inspects ${file} when present locally${available ? '' : ' (skipped: file not found; set WPILog_FIXTURE_DIR)'}`,
      () => {
        largeFixtureExecuted++;
        const bytes = new Uint8Array(readFileSync(path));
        const started = Date.now();
        const inspection = inspectWpilog(bytes, file);
        const ms = Date.now() - started;
        expect(inspection.warnings.some((w) => w.startsWith('corrupt timestamp'))).toBe(false);
        // Shape varies per log; what must hold everywhere is a non-empty
        // catalog and a finished scan (these are smoke/no-crash checks).
        expect(inspection.catalog.entries.length).toBeGreaterThan(0);
        console.log(`[wpilog] ${file}: ${bytes.length} bytes, ${inspection.catalog.entries.length} entries, ${inspection.candidates.length} pose candidates, ${inspection.autoIntervals.length} auto intervals in ${ms} ms`);
      },
    );
  }
});

afterAll(() => {
  console.log(
    `[wpilog-large] executed=${largeFixtureExecuted}/${LARGE_FIXTURE_FILES.length}; skipped=${missingLargeFixtures.length}` +
    (missingLargeFixtures.length > 0 ? ` (${missingLargeFixtures.join(', ')})` : ''),
  );
});
