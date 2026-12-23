const POSE2D_SCHEMA = 'Translation2d translation;Rotation2d rotation';
const TRANSLATION2D_SCHEMA = 'double x;double y';
const ROTATION2D_SCHEMA = 'double value';
const CONTROL_WORD_SCHEMA =
  'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;';

export const WPILOG_RELIABILITY_EXPECTATION = {
  fileName: 'synthetic-pose-control-1.0-3.5.wpilog',
  autoStartS: 1,
  autoEndS: 3.5,
  durationS: 2.5,
  sampleCount: 11,
  first: { t: 0, x: 1, y: 2, heading: 0.2 },
  last: { t: 2.5, x: 2, y: 2, heading: 0.2 },
  units: { length: 'm', heading: 'rad', timestamp: 'us' },
  frameOrigin: 'WPILib blue-origin',
} as const;

class FixtureWriter {
  private chunks: number[] = [
    ...[...'WPILOG'].map((character) => character.charCodeAt(0)),
    0,
    1,
    0,
    0,
    0,
    0,
  ];
  private nextId = 1;

  start(name: string, type: string, metadata = ''): number {
    const id = this.nextId++;
    this.record(0, 0, [
      0,
      ...u32(id),
      ...stringBytes(name),
      ...stringBytes(type),
      ...stringBytes(metadata),
    ]);
    return id;
  }

  schema(name: string, schema: string): void {
    const id = this.start(`NT:/.schema/struct:${name}`, 'structschema');
    this.record(id, 0, [...new TextEncoder().encode(schema)]);
  }

  record(entryId: number, timestampUs: number, payload: ArrayLike<number>): void {
    const idLength = byteWidth(entryId, 4);
    const sizeLength = byteWidth(payload.length, 4);
    const timestampLength = byteWidth(timestampUs, 8);
    this.chunks.push((idLength - 1) | ((sizeLength - 1) << 2) | ((timestampLength - 1) << 4));
    this.pushLittleEndian(entryId, idLength);
    this.pushLittleEndian(payload.length, sizeLength);
    this.pushLittleEndian(timestampUs, timestampLength);
    for (let index = 0; index < payload.length; index++) this.chunks.push(payload[index]!);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }

  private pushLittleEndian(value: number, length: number): void {
    for (let index = 0; index < length; index++) {
      this.chunks.push(Math.floor(value / 2 ** (8 * index)) % 256);
    }
  }
}

function byteWidth(value: number, maximum: number): number {
  for (let length = 1; length < maximum; length++) {
    if (value < 2 ** (8 * length)) return length;
  }
  return maximum;
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function stringBytes(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)];
  return [...u32(bytes.length), ...bytes];
}

function doubles(...values: number[]): number[] {
  const bytes: number[] = [];
  for (const value of values) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let index = 0; index < 8; index++) bytes.push(view.getUint8(index));
  }
  return bytes;
}

function controlWord(autonomous: boolean, enabled: boolean): number[] {
  let value = BigInt(autonomous ? 1 : 2) << 56n;
  if (enabled) value |= 1n << 58n;
  const bytes: number[] = [];
  for (let index = 0; index < 8; index++) {
    bytes.push(Number((value >> BigInt(8 * index)) & 0xffn));
  }
  return bytes;
}

export function buildWpilogReliabilityFixture(
  { poseCount = 13 }: { poseCount?: number } = {},
): Uint8Array {
  if (!Number.isInteger(poseCount) || poseCount < 2) throw new RangeError('poseCount must be an integer >= 2');
  const writer = new FixtureWriter();
  writer.schema('Pose2d', POSE2D_SCHEMA);
  writer.schema('Translation2d', TRANSLATION2D_SCHEMA);
  writer.schema('Rotation2d', ROTATION2D_SCHEMA);
  writer.schema('ControlWord', CONTROL_WORD_SCHEMA);

  const pose = writer.start('NT:/Drivetrain/Pose', 'struct:Pose2d', '{"unit":"m","source":"synthetic"}');
  for (let index = 0; index < poseCount; index++) {
    writer.record(
      pose,
      Math.round((1 + (3 * index) / (poseCount - 1)) * 1e6),
      doubles(1 + index * (1.2 / (poseCount - 1)), 2, 0.2),
    );
  }
  const control = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  writer.record(control, 0, controlWord(false, false));
  writer.record(control, 1_000_000, controlWord(true, true));
  writer.record(control, 3_500_000, controlWord(false, false));
  return writer.bytes();
}
