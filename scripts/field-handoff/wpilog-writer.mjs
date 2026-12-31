/**
 * 极简 WPILOG 写入器（WPILib Data Log File Format 1.0），只用于
 * scripts/field-handoff 的合成日志——把一条设计好的路线写成真实浏览器能导入的
 * `.wpilog`。格式依据：packages/core/src/parsers/wpilog/container.ts 所实现的
 * 规范（6 字节魔数、u16 版本、u32 扩展头长度、变宽记录头）。
 *
 * 只写、不读；读取一律交给产品自己的解析器（inspect → extract），
 * 这样合成日志能否被真实产品接受，本身就是回归的一部分。
 */

const MAGIC = [...'WPILOG'].map((c) => c.charCodeAt(0));
/** 0x0100 = 主版本 1、次版本 0（小端写入为 0x00 0x01）。 */
const VERSION_1_0 = [0x00, 0x01];

function u32le(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

/** 按规范用最少的字节数写一个非负整数（宽度由记录头位域声明）。 */
function widthOf(value, max) {
  let n = 1;
  while (n < max && value >= 256 ** n) n++;
  return n;
}

function leBytes(value, len) {
  const out = [];
  for (let i = 0; i < len; i++) out.push(Math.floor(value / 256 ** i) % 256);
  return out;
}

function stringBytes(text, enc) {
  const bytes = [...enc.encode(text)];
  return [...u32le(bytes.length), ...bytes];
}

/** 小端 float64（Pose2d 等结构体的字段编码）。 */
export function f64le(...values) {
  const out = [];
  const view = new DataView(new ArrayBuffer(8));
  for (const value of values) {
    view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
  }
  return out;
}

const CONTROL_WORD_SCHEMA = 'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;';

/**
 * DriverStation ControlWord 的 8 字节载荷：
 * 位 0–55 opModeHash，位 56–57 robotMode，位 58 enabled，位 59 eStop，
 * 位 60 fmsAttached，位 61 dsAttached（小端）。
 */
export function controlWordBytes(robotMode, enabled) {
  let whole = BigInt(robotMode) << 56n;
  if (enabled) whole |= 1n << 58n;
  const out = [];
  for (let i = 0; i < 8; i++) out.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return out;
}

export class WpilogWriter {
  #chunks = [...MAGIC, ...VERSION_1_0, ...u32le(0)];
  #enc = new TextEncoder();
  #nextId = 1;

  /** 登记一个条目并返回它的 entry id（Start 控制记录）。 */
  start(name, type, metadata = '') {
    const id = this.#nextId++;
    const payload = [0, ...u32le(id), ...stringBytes(name, this.#enc), ...stringBytes(type, this.#enc), ...stringBytes(metadata, this.#enc)];
    this.#record(0, 0, payload);
    return id;
  }

  finish(entryId, timestampUs = 0) {
    this.#record(0, timestampUs, [1, ...u32le(entryId)]);
  }

  /** 向条目追加一条数据记录。 */
  data(entryId, timestampUs, payload) {
    this.#record(entryId, timestampUs, payload);
  }

  /** UTF-8 字节（写纯文本数据记录时用）。 */
  text(value) {
    return this.#enc.encode(value);
  }

  #record(entryId, timestampUs, payload) {
    const idLen = widthOf(entryId, 4);
    const sizeLen = widthOf(payload.length, 4);
    const tsLen = widthOf(timestampUs, 8);
    this.#chunks.push((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4));
    this.#chunks.push(...leBytes(entryId, idLen));
    this.#chunks.push(...leBytes(payload.length, sizeLen));
    this.#chunks.push(...leBytes(timestampUs, tsLen));
    for (const byte of payload) this.#chunks.push(byte);
  }

  bytes() {
    return new Uint8Array(this.#chunks);
  }
}

/**
 * 生成一份“带有效位姿和自动时段”的机器人日志。
 *
 * 时间线（日志时钟，秒）：
 *   0 … autoStartS                      未启用（teleop 模式、disabled）
 *   autoStartS … autoStartS+autoEndS    enabled + autonomous —— 唯一的自动时段
 *   之后                                回到 teleop、disabled
 * 位姿只在 `poses` 给出的时刻记录；`poses` 以自动时段起点为 0 的相对秒表示，
 * 刻意留出的空洞（相邻两条之间时间差过大）会被产品识别为数据缺口。
 */
export function buildRobotLog({ poseEntry = 'NT:/Drivetrain/Pose', autoStartS, autoEndS, poses, extraEntries = [] }) {
  const writer = new WpilogWriter();
  // 结构体 schema：条目类型固定为 structschema，字段文本作为该条目的数据记录写入。
  const schema = (name, fields) => {
    const id = writer.start(`NT:/.schema/struct:${name}`, 'structschema');
    writer.data(id, 0, [...writer.text(fields)]);
  };
  schema('Pose2d', 'Translation2d translation;Rotation2d rotation');
  schema('Translation2d', 'double x;double y');
  schema('Rotation2d', 'double value');
  schema('ControlWord', CONTROL_WORD_SCHEMA);

  const pose = writer.start(poseEntry, 'struct:Pose2d');
  for (const p of poses) {
    writer.data(pose, Math.round((autoStartS + p.t) * 1e6), f64le(p.x, p.y, p.heading));
  }
  for (const entry of extraEntries) {
    const id = writer.start(entry.name, entry.type, entry.metadata ?? '');
    for (const record of entry.records) writer.data(id, Math.round(record.t * 1e6), record.payload);
  }

  const controlWord = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  writer.data(controlWord, 0, controlWordBytes(2, false));
  writer.data(controlWord, Math.round(autoStartS * 1e6), controlWordBytes(1, true));
  writer.data(controlWord, Math.round((autoStartS + autoEndS) * 1e6), controlWordBytes(2, false));
  return writer.bytes();
}
