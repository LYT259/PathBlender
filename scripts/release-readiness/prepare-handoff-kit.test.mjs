// prepare-handoff-kit.mjs 的行为测试（node:test）。
// 需要 @pathblender/core 的构建产物（npm run build -w @pathblender/core）；
// 缺产物时整组跳过并说明原因，不伪装通过。
// 1261（Example Auto）的事件与警告按含 #451 的 core 验收（任务 40 + 29 组合）：
// 不含 #451 的树（已发布 ≤ beta.29）上这些用例会失败并说明原因，不做条件跳过。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseArgs,
  WpilogWriter,
  buildSyntheticLog,
  LOG_SCENARIO,
  buildKit,
  importLikeApp,
  robotsFromImportLikeApp,
  writeKit,
} from './prepare-handoff-kit.mjs';
import { listFiles, loadKit, runSelftest, samplesDigest, sha256File, verifyKitFiles } from './verify-handoff-result.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'prepare-handoff-kit.mjs');
const REPO_ROOT = resolve(HERE, '..', '..');

let core = null;
try {
  core = await import('@pathblender/core');
} catch {
  core = null;
}
const NEEDS_CORE = { skip: core ? false : '需要先构建 @pathblender/core（npm run build -w @pathblender/core）' };

const read = (rel) => {
  const p = resolve(REPO_ROOT, rel);
  assert.ok(existsSync(p), `missing ${rel}`);
  return readFileSync(p);
};
const temp = () => mkdtempSync(join(tmpdir(), 'pb-handoff-kit-'));

/** Build a kit on disk once per process (the build is deterministic, so sharing is safe). */
async function kitOnDisk() {
  const dir = temp();
  const kit = await buildKit(core, read, REPO_ROOT);
  writeKit(kit, dir);
  return { dir, kit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---- 1261（Example Auto）的事件与警告契约（#483）----
// 源样本里有两处同名标记，各自嵌套一个命名命令：
//   Pickup.path  eventMarkers[0]「Example Marker」waypointRelativePos 0.5 → named「marker1」
//   Score.path   eventMarkers[0]「Example Marker」waypointRelativePos 0.8 → named「marker2」
//   Example Auto.auto = sequential[PathPlannerPath Pickup, wait 1 s, named「print hello」, wait 1 s, PathPlannerPath Score]
// 含 #451 的 core（任务 29 起）把嵌套的命名命令浮到时间线：与外层标记同一触发时刻（上游 EventScheduler 并发
// 调度），不占用行驶时间。已发布版本（≤ beta.29）只有外层标记：3 个事件、2 条警告。两个「Example Marker」
// 同名不是重复计数——它们来自两个不同的 .path、位置不同、嵌套命令不同；5 条警告也各管一件事。
// 时刻取自应用真实导入链（packages/web/src/route-library.ts 的 robotsFromImport，见下方对照用例）在
// 40 + 29 组合树上的实测；print hello 另与官方复合金样 golden-example-auto.json 的 namedMarkers 对齐。
// 标记时刻的取法与上游 v2025.2.7 PathPlannerTrajectory 一致：按 waypointRelativePos 取最近状态的前一个
// 状态的 timeSeconds（金样不含标记时刻，所以这两个时刻只有回归钉，没有官方数值可对）。
const EVENT_TIME_TOLERANCE_S = 1e-6;
const EXAMPLE_AUTO_EVENTS = [
  { name: 'Example Marker', t: 1.6374220450011117 },
  { name: 'marker1', t: 1.6374220450011117, nestedOf: 0 },
  { name: 'print hello', t: 4.136622553066529 },
  { name: 'Example Marker', t: 6.973563369326782 },
  { name: 'marker2', t: 6.973563369326782, nestedOf: 3 },
];
/** 顺序即实际顺序；每条注明归因。 */
const EXAMPLE_AUTO_WARNINGS = [
  'regenerated with real robot config from profile "pathplanner"', // 配置重算：文件夹里的 settings.json 重新生成了时序
  'event marker "Example Marker" named command ("marker1") runs in unknown time — event command time is not counted in the path timeline', // 事件命令：Pickup.path 的标记嵌套 marker1
  'event marker commands run in unknown time — not counted in the timeline', // 事件命令：带命令标记的 .path 各一条稳定提示，两个路径合并后只留一条
  'named commands run in unknown time — not counted in the timeline', // 命名命令：.auto 例程里的 print hello
  'event marker "Example Marker" named command ("marker2") runs in unknown time — event command time is not counted in the path timeline', // 事件命令：Score.path 的标记嵌套 marker2
];

/**
 * Assert team 1261's Example Auto carries exactly the #451 semantics: the five events in
 * order at their trigger times, each nested command at its own marker's time, the five
 * attributed warnings, and no time invented for unknown-duration commands.
 * @param {object} robot  a serialized .pb robot (events / warnings / timingSource / routeOptions at its top level)
 */
function assertExampleAutoContract(robot) {
  const where = '1261 Example Auto';
  assert.ok(Array.isArray(robot.events) && Array.isArray(robot.warnings), `${where}: events / warnings 缺失`);
  if (!robot.events.some((e) => e.name === 'marker1' || e.name === 'marker2') && !robot.warnings.some((w) => w.startsWith('event marker '))) {
    assert.fail(`${where}: 得到 ${robot.events.length} 个事件 / ${robot.warnings.length} 条警告，且没有事件标记的嵌套命名命令——这是不含 #451 的 core（已发布 ≤ beta.29）的形态；本套件按含 #451 的候选（任务 40 + 29 组合）验收，不能两种计数都接受`);
  }
  assert.equal(robot.events.length, EXAMPLE_AUTO_EVENTS.length, `${where}: 事件数`);
  robot.events.forEach((e, i) => {
    const expected = EXAMPLE_AUTO_EVENTS[i];
    assert.equal(e.name, expected.name, `${where}: 第 ${i + 1} 个事件的名称`);
    assert.ok(Math.abs(e.t - expected.t) <= EVENT_TIME_TOLERANCE_S, `${where}: 第 ${i + 1} 个事件「${expected.name}」的时刻 ${e.t} ≠ ${expected.t}`);
  });
  // 嵌套命令与它的外层标记是同一个触发时刻（赋同一个值，不是各自估的）
  for (const expected of EXAMPLE_AUTO_EVENTS) {
    if (expected.nestedOf === undefined) continue;
    assert.equal(robot.events.find((e) => e.name === expected.name).t, robot.events[expected.nestedOf].t, `${where}: 「${expected.name}」应与第 ${expected.nestedOf + 1} 个事件同一触发时刻`);
  }
  // 按时刻排序；同名同刻不重复
  assert.ok(robot.events.every((e, i) => i === 0 || robot.events[i - 1].t <= e.t), `${where}: 事件应按时刻排序`);
  assert.equal(new Set(robot.events.map((e) => `${e.name}@${e.t}`)).size, robot.events.length, `${where}: 同名同刻的事件不应重复`);
  // 路线库里的两个 .path 各自带着自己的标记与嵌套命令；例程时间线上的标记 = 所在路径段的起点 + 单独解析的标记时刻
  const option = (file) => robot.routeOptions.find((o) => o.relPath.endsWith(`/${file}`)).trajectory;
  const pickup = option('Pickup.path');
  const score = option('Score.path');
  assert.deepEqual(pickup.events.map((e) => [e.name, e.t]), [['Example Marker', pickup.events[0].t], ['marker1', pickup.events[0].t]], `${where}: 路线库 Pickup.path 的事件`);
  assert.deepEqual(score.events.map((e) => [e.name, e.t]), [['Example Marker', score.events[0].t], ['marker2', score.events[0].t]], `${where}: 路线库 Score.path 的事件`);
  const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) <= 1e-9, `${where}: ${what}：${actual} ≠ ${expected}`);
  near(robot.events[0].t, pickup.events[0].t, 'Pickup 段从 0 s 起，标记时刻应等于单独解析 Pickup.path 的标记时刻');
  near(robot.events[2].t, pickup.samples.at(-1).t + 1, 'print hello 应在 Pickup 段结束 + 声明的 1 s 等待处');
  near(robot.events[3].t, robot.events[2].t + 1 + score.events[0].t, 'Score 段的标记应随段起点（print hello + 1 s 等待）平移');
  // print hello 对官方复合金样（官方 wheel 逐段输出 + 声明的串联模型）的 namedMarkers
  const golden = JSON.parse(read('samples/pathplanner/reference/golden-example-auto.json').toString('utf8'));
  near(robot.events[2].t, golden.namedMarkers.find((m) => m.name === 'print hello').t, 'print hello 与官方复合金样 golden-example-auto.json 的时刻');
  // 耗时未知 ≠ 按 0 s 悄悄计入：预览时长 = 路径时长 + 声明等待，三组未知时长的命令逐一点名，时序未完全确定
  const timing = robot.editable?.auto?.timing;
  assert.ok(timing, `${where}: 缺 editable.auto.timing`);
  assert.deepEqual(timing.unknownEventCommands, ['marker1', 'marker2'], `${where}: 事件命令里的未知耗时命令`);
  assert.deepEqual(timing.unknownNamedCommands, ['print hello'], `${where}: 例程里的未知耗时命名命令`);
  assert.equal(timing.isFullyResolved, false, `${where}: 有未知耗时命令时时序不应标为完全确定`);
  near(timing.previewDurationS, timing.plannedPathS + timing.declaredWaitS, '预览时长应等于路径时长 + 声明等待（命令不占时间）');
  assert.equal(robot.timingSource, 'full-config', `${where}: 时序来源`);
  assert.deepEqual(robot.warnings, EXAMPLE_AUTO_WARNINGS, `${where}: 警告（顺序与归因）`);
}

test('parseArgs: --out 必填，拒绝未知参数', () => {
  assert.deepEqual(parseArgs(['--out', 'x']), { out: 'x', force: false });
  assert.deepEqual(parseArgs(['--out', 'x', '--force']), { out: 'x', force: true });
  assert.throws(() => parseArgs([]), /缺少 --out/);
  assert.throws(() => parseArgs(['--out']), /需要一个目录/);
  assert.throws(() => parseArgs(['--out', 'x', '--nope']), /未知参数/);
});

/** Test-only independent decoder for WPILOG 1.0 records (spec: bit field entry/size/timestamp widths). */
function decodeRecords(buf) {
  const extra = buf.readUInt32LE(8);
  let off = 12 + extra;
  const out = [];
  while (off < buf.length) {
    const h = buf[off];
    const widths = [(h & 0x03) + 1, ((h >> 2) & 0x03) + 1, ((h >> 4) & 0x07) + 1];
    const fields = [];
    let p = off + 1;
    for (const wlen of widths) {
      fields.push(buf.readUIntLE(p, wlen));
      p += wlen;
    }
    const [entryId, size, timestampUs] = fields;
    out.push({ entryId, size, timestampUs, payload: buf.subarray(p, p + size), widths });
    p += size;
    off = p;
  }
  return out;
}

test('WpilogWriter: 文件头与最小宽度记录头符合 WPILOG 1.0', () => {
  const w = new WpilogWriter('xy');
  const bytes = w.bytes();
  assert.equal(bytes.subarray(0, 6).toString('latin1'), 'WPILOG');
  assert.equal(bytes.readUInt16LE(6), 0x0100);
  assert.equal(bytes.readUInt32LE(8), 2);
  assert.equal(bytes.subarray(12, 14).toString('latin1'), 'xy');
  // 没有任何记录时，首记录偏移 = 12 + extra header
  assert.equal(bytes.length, 14);
  const w2 = new WpilogWriter();
  const id = w2.start('NT:/A', 'double', '');
  assert.equal(id, 1);
  w2.data(id, 5, [1, 2, 3]);
  w2.data(id, 2 ** 20, [9]);
  const w2b = w2.start('NT:/B', 'double', 'meta');
  w2.data(w2b, 300, [7]);
  const b = w2.bytes();
  const records = decodeRecords(b);
  assert.equal(records.length, 5);
  assert.deepEqual(records.map((r) => r.widths), [[1, 1, 1], [1, 1, 1], [1, 1, 3], [1, 1, 1], [1, 1, 2]]);
  // 控制记录：entry 0、类型 0（Start）、分配的 id、u32 长度前缀的名称/类型/元数据
  const control = records[0];
  assert.equal(control.entryId, 0);
  assert.equal(control.timestampUs, 0);
  const p = control.payload;
  assert.equal(p.readUInt8(0), 0, 'control type Start');
  assert.equal(p.readUInt32LE(1), 1);
  assert.equal(p.readUInt32LE(5), 5);
  assert.equal(p.subarray(9, 14).toString('latin1'), 'NT:/A');
  assert.equal(p.readUInt32LE(14), 6);
  assert.equal(p.subarray(18, 24).toString('latin1'), 'double');
  assert.equal(p.readUInt32LE(24), 0);
  assert.equal(p.length, 28);
  // 数据记录
  assert.deepEqual(
    records.slice(1, 3).map((r) => [r.entryId, r.timestampUs, [...r.payload]]),
    [[1, 5, [1, 2, 3]], [1, 2 ** 20, [9]]],
  );
  const control2 = records[3];
  assert.equal(control2.payload.readUInt32LE(1), 2, 'ids increase from 1');
  assert.equal(control2.payload.subarray(9, 14).toString('latin1'), 'NT:/B');
  assert.equal(control2.payload.readUInt32LE(24), 4);
  assert.equal(control2.payload.subarray(28, 32).toString('latin1'), 'meta');
  assert.deepEqual([records[4].entryId, records[4].timestampUs, [...records[4].payload]], [2, 300, [7]]);
});

test('buildSyntheticLog: 确定性（两次生成逐字节相同）', () => {
  const a = buildSyntheticLog();
  const b = buildSyntheticLog();
  assert.ok(Buffer.isBuffer(a));
  assert.equal(a.length, b.length);
  assert.ok(a.equals(b));
  assert.ok(a.length > 1000);
});

test('合成 WPILOG 被本树 core 识别：模式三件套、位姿条目、自动时段、数据缺口', NEEDS_CORE, () => {
  const log = buildSyntheticLog();
  const inspection = core.inspectWpilog(new Uint8Array(log), '3303.wpilog');
  const names = inspection.catalog.entries.map((e) => e.name);
  for (const n of ['NT:/.schema/struct:Pose2d', 'NT:/.schema/struct:Translation2d', 'NT:/.schema/struct:Rotation2d', 'NT:/.schema/struct:ControlWord', 'NT:/Drivetrain/Pose', 'NT:/DriverStation/ControlWord']) {
    assert.ok(names.includes(n), n);
  }
  assert.equal(inspection.header.extraHeader, 'pathblender-handoff-kit');
  assert.equal(inspection.catalog.scan.stop, 'eof');
  assert.equal(inspection.autoIntervals.length, 1);
  const [interval] = inspection.autoIntervals;
  assert.equal(interval.startUs / 1e6, LOG_SCENARIO.autoStartS);
  assert.equal(interval.endUs / 1e6, LOG_SCENARIO.autoEndS);
  const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drivetrain/Pose');
  assert.equal(candidate.kind, 'struct-pose');
  assert.equal(candidate.likelyTarget, false);
  const traj = core.extractWpilogTrajectory(new Uint8Array(log), inspection, {
    pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 }, lengthUnit: 'm', headingUnit: 'rad', name: '3303',
  });
  // 0 … 7.7 s at 50 Hz minus the 4.0–4.8 s gap
  assert.equal(traj.samples.length, 346);
  assert.equal(traj.durationS.toFixed(2), '7.70');
  assert.deepEqual(traj.samples[0], { t: 0, x: 9.5, y: 0.81, heading: Math.PI, vx: 0, vy: 0, omega: 0 });
  assert.equal(traj.samples.at(-1).x.toFixed(2), '4.00', 'hold 2.2 s at 9.5, then 1 m/s west for 5.5 s');
  assert.equal(traj.gaps.length, 1);
  assert.equal(traj.gaps[0].kind, 'gap');
  assert.ok(traj.warnings.some((w) => /data gap/.test(w)));
  assert.ok(traj.warnings.some((w) => /no pose coverage/.test(w)));
  assert.equal(traj.timingSource, 'logged');
});

test('writeKit: 非空目录拒绝；含无关内容即使 --force 也拒绝；--force 覆盖本套件布局', () => {
  const tiny = { files: new Map([['inputs/a', { bytes: Buffer.from('a') }]]), readme: { path: 'README.txt', bytes: Buffer.from('r') }, manifest: { kind: 'pathblender-handoff-kit' } };
  const dir = temp();
  try {
    const dest = writeKit(tiny, join(dir, 'k1'));
    assert.equal(dest, join(dir, 'k1'));
    assert.deepEqual(listFiles(dest).sort(), ['README.txt', 'inputs/a', 'kit-manifest.json']);
    assert.throws(() => writeKit(tiny, dest), /目标目录非空/);
    writeKit(tiny, dest, true);
    writeFileSync(join(dest, 'unrelated.txt'), 'x');
    assert.throws(() => writeKit(tiny, dest, true), /含非本套件的内容/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildKit: 20 个文件 + manifest，设计断言成立，期望值自洽', NEEDS_CORE, async () => {
  const k = await kitOnDisk();
  try {
    const { dir, kit } = k;
    assert.equal(kit.files.size, 20);
    const paths = listFiles(dir).sort();
    assert.ok(paths.includes('kit-manifest.json') && paths.includes('README.txt'));
    const m = loadKit(dir);
    assert.equal(m.kind, 'pathblender-handoff-kit');
    assert.equal(m.files.length, 20);
    assert.deepEqual(m.teams.map((t) => t.teamNumber), ['1261', '225', '3303']);
    assert.deepEqual(m.teams.map((t) => t.files.length), [4, 2, 1]);
    // 基线会话
    const current = JSON.parse(readFileSync(join(dir, 'session/current-with-checks.pb'), 'utf8'));
    const legacy = JSON.parse(readFileSync(join(dir, 'session/legacy-no-checks.pb'), 'utf8'));
    const mirrorRef = JSON.parse(readFileSync(join(dir, 'session/mirror-reference.pb'), 'utf8'));
    assert.deepEqual(current.checks, { toleranceS: 0.5, fieldVariant: 'andymark' });
    assert.equal('checks' in legacy, false, 'legacy simulation has no checks key');
    assert.equal(legacy.savedAt, m.savedAtStamp);
    assert.deepEqual(current.robots.map((r) => [r.teamNumber, r.samples.length, r.startDelayS]), [['1261', 95, 0], ['225', 55, 2], ['3303', 346, 0]]);
    assert.equal(current.robots[0].sequence, undefined);
    assert.deepEqual(current.robots[1].sequence, {
      segments: [{ id: 'kit-seq-225-0', routeId: 'kit-route-225/TwoPiece.traj', waitBeforeS: 2 }],
    }, '225 carries the same single-segment sequence that Arrange timeline writes (#504)');
    assert.equal(current.robots[2].sequence, undefined);
    assert.equal(m.expect.import[0].sequence, null);
    assert.deepEqual(m.expect.import[1].sequence, [{ routeRelPath: '225/TwoPiece.traj', waitBeforeS: 2, playS: null }], 'expect.import normalizes segment routeId to stable routeRelPath (#504)');
    assert.equal(m.expect.import[2].sequence, null);
    assert.deepEqual(current.robots.map((r) => r.id), ['kit-1261', 'kit-225', 'kit-3303'], 'ids are pinned, not random');
    assert.deepEqual(current.robots.map((r) => r.color), ['#C5A16A', '#A28CBA', '#8FA482'], 'slot colors follow import order');
    // 基线是「应用导入后会保存的会话」：带路线库、配置库、事件与警告，而不只是采样
    assert.deepEqual(current.robots.map((r) => (r.routeOptions ?? []).map((o) => [o.relPath, o.trajectory.samples.length])), [
      [['1261/deploy/pathplanner/autos/Example Auto.auto', 95], ['1261/deploy/pathplanner/paths/Pickup.path', 33], ['1261/deploy/pathplanner/paths/Score.path', 42]],
      [['225/TwoPiece.traj', 55]],
      [['3303.wpilog', 346]],
    ]);
    assert.deepEqual(current.robots.map((r) => (r.profileOptions ?? []).map((o) => o.relPath)), [['1261/deploy/pathplanner/settings.json'], ['225/choreo.chor'], []]);
    // 225、3303 的计数不变；1261（Example Auto）的 5 个事件 / 5 条警告由下面的契约逐项断言（#483）
    assert.deepEqual(current.robots.map((r) => [r.name, r.events.length, r.warnings.length, r.geometrySource]), [['Example Auto', 5, 5, 'file'], ['swerve', 2, 1, 'file'], ['3303.wpilog', 1, 2, 'default']]);
    assertExampleAutoContract(current.robots[0]);
    assert.deepEqual(m.expect.import[0].events, ['Example Marker@1.637422045', 'marker1@1.637422045', 'print hello@4.136622553', 'Example Marker@6.973563369', 'marker2@6.973563369'], '现场导入的期望（manifest）带着 5 个事件与时刻');
    assert.deepEqual(m.expect.import[0].warnings, EXAMPLE_AUTO_WARNINGS, '现场导入的期望（manifest）带着 5 条警告');
    assert.equal(current.robots[0].routeId, 'kit-route-1261/deploy/pathplanner/autos/Example Auto.auto', 'the .auto is the active route');
    assert.equal(current.robots[0].profileId, 'kit-profile-1261/deploy/pathplanner/settings.json', 'the folder profile applies to the whole slot');
    assert.equal(current.robots[1].profileId, 'kit-profile-225/choreo.chor', 'the Choreo .chor is the folder profile and applies the same way');
    assert.equal(current.robots[2].routeOptions[0].trajectory.id, 'kit-route-3303.wpilog', 'the WPILOG option carries the pinned id, not a random one');
    assert.equal(mirrorRef.robots[0].mirrored, true);
    assert.equal('mirrored' in mirrorRef.robots[1], false);
    assert.deepEqual(mirrorRef.robots.map((r) => r.teamNumber), ['0001', '0002']);
    // 设计预期
    assert.equal(m.design.toleranceS, 0.5);
    assert.equal(m.design.startDelayS['225'], 2);
    const known = m.expect.collisionsTolerance.find((w) => w.teams.join('×') === '1261×3303');
    assert.ok(known && known.startT <= 3.98 && known.endT >= 3.98, JSON.stringify(known));
    assert.equal(m.expect.collisionsWith3303Delay4.some((w) => w.teams.join('×') === '1261×3303'), false);
    assert.equal(m.mirror.expect.collisionBefore.length, 1);
    assert.equal(m.mirror.expect.collisionsAfterMirror, 0);
    assert.deepEqual(m.expect.robots.map((r) => r.teamNumber), ['1261', '225', '3303']);
    assert.equal(m.expect.robots[2].sampleCount, 346);
    assert.equal(m.expect.log.autoIntervalS.start, 1);
    assert.equal(m.expect.log.autoIntervalS.end, 9);
    // 负对照：每个都记录了 core 的拒绝方式
    const kinds = Object.fromEntries(m.negative.map((n) => [n.name, [n.outcome, n.kind]]));
    assert.deepEqual(kinds['truncated.traj'], ['reject', 'invalid-json']);
    assert.deepEqual(kinds['unknown.json'], ['reject', 'unrecognized-format']);
    assert.deepEqual(kinds['damaged.pb'], ['reject', 'invalid-session']);
    assert.deepEqual(kinds['truncated.wpilog'], ['inspect-reports-truncation', 'truncated']);
    assert.equal(m.negative.length, 8);
    // 期望摘要与基线文件一致（生成器与回验脚本共用同一个摘要函数）
    const { samplesDigest, importFacts } = await import('./verify-handoff-result.mjs');
    assert.equal(m.expect.robots[1].samplesDigest, samplesDigest(legacy.robots[1].samples));
    assert.equal(m.mirror.expect.robots[0].samplesDigest, samplesDigest(mirrorRef.robots[0].samples));
    // 现场导入的期望＝基线各队的 import 投影（不含随机 id 与槽位色）
    assert.deepEqual(m.expect.import, current.robots.map(importFacts));
    assert.equal('color' in m.expect.import[0], false);
    assert.equal('routeId' in m.expect.import[0], false);
    assert.deepEqual(m.teams.map((t) => t.importHow), ['folder', 'folder', 'file']);
    // 回验脚本侧：kit 自检与内置篡改演练
    assert.equal(verifyKitFiles(dir, m).ok, true);
    assert.equal(runSelftest(dir).ok, true);
    // 输入是仓库样本的逐字节拷贝
    assert.equal(sha256File(join(dir, 'inputs/225/TwoPiece.traj')), sha256File(resolve(REPO_ROOT, 'samples/traj/v2025.0.0_swerve.traj')));
  } finally {
    k.cleanup();
  }
});

const SAMPLE = (rel) => readFileSync(resolve(REPO_ROOT, rel), 'utf8');
/** The kit's import material as the app's import loop receives it (relPath starts with the selected folder). */
const INPUT_FILES = {
  1261: [
    ['deploy/pathplanner/autos/Example Auto.auto', 'samples/pathplanner/reference/Example Auto.auto'],
    ['deploy/pathplanner/paths/Pickup.path', 'samples/pathplanner/reference/Pickup.path'],
    ['deploy/pathplanner/paths/Score.path', 'samples/pathplanner/reference/Score.path'],
    ['deploy/pathplanner/settings.json', 'samples/pathplanner/reference/settings.json'],
  ].map(([rel, s]) => ({ relPath: `1261/${rel}`, text: SAMPLE(s) })),
  225: [['TwoPiece.traj', 'samples/traj/v2025.0.0_swerve.traj'], ['choreo.chor', 'samples/choreo/choreo.chor']]
    .map(([rel, s]) => ({ relPath: `225/${rel}`, text: SAMPLE(s) })),
};

test('importLikeApp: 复刻应用的文件夹导入（队号取自文件夹名、按名排序选首条路线、整槽套用配置、蓝方）', NEEDS_CORE, () => {
  const field = core.fieldById('rebuilt-2026');
  const [r1261] = importLikeApp(core, INPUT_FILES['1261'], { fromFolder: true, colorIndex: 0, robotId: 'kit-1261', field });
  const [r225] = importLikeApp(core, INPUT_FILES['225'], { fromFolder: true, colorIndex: 4, robotId: 'kit-225', field });
  assert.equal(r1261.trajectory.teamNumber, '1261');
  assert.equal(r225.trajectory.teamNumber, '225');
  assert.equal(r1261.trajectory.id, 'kit-1261');
  assert.equal(r1261.teamAlliance, 'blue');
  assert.equal(r1261.routeId, 'kit-route-1261/deploy/pathplanner/autos/Example Auto.auto');
  assert.deepEqual(r1261.routeOptions.map((o) => o.relPath.split('/').at(-1)), ['Example Auto.auto', 'Pickup.path', 'Score.path'], 'natural name order');
  assert.deepEqual(r1261.profileOptions.map((o) => o.relPath), ['1261/deploy/pathplanner/settings.json']);
  assert.equal(r1261.profileId, 'kit-profile-1261/deploy/pathplanner/settings.json');
  assert.equal(r1261.trajectory.geometrySource, 'file');
  assert.equal(r1261.trajectory.timingSource, 'full-config', 'the profile regenerated the timing');
  assert.equal(r225.profileId, 'kit-profile-225/choreo.chor', 'a Choreo .chor is a profile too (App.tsx tries the profile parser first)');
  assert.equal(r225.startDelayS, 0);
  // 同一份输入再导入一次：除 serializeSession 盖的时间戳外逐值相同（确定性）
  const [again] = importLikeApp(core, INPUT_FILES['1261'], { fromFolder: true, colorIndex: 0, robotId: 'kit-1261', field });
  const strip = (robot) => { const f = JSON.parse(core.serializeSession([robot], 'rebuilt-2026')); delete f.savedAt; return JSON.stringify(f); };
  assert.equal(strip(r1261), strip(again));
  assert.ok(r1261.routeOptions.every((o) => o.trajectory.id === o.id), 'library options carry pinned ids, not the parsers’ random ones');
  // 单文件导入：队号取自文件里的队号，路线库只有这一条，不经过联盟对话框
  const [g] = robotsFromImportLikeApp(core, [{ id: 'kit-route-straight_run.ghostauto', relPath: 'straight_run.ghostauto', trajectory: core.parsePathFile(SAMPLE('samples/ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto', () => undefined) }], [], false, 7, 'kit-mirror-0001');
  assert.equal(g.trajectory.teamNumber, '0001');
  assert.equal(g.trajectory.id, 'kit-mirror-0001');
  assert.equal(g.routeOptions.length, 1);
  assert.equal(g.teamAlliance, undefined);
});

test('1261 事件与警告契约的对照：丢一个嵌套命令、错时刻、少一条警告、旧版形态都必须被拒绝', NEEDS_CORE, async () => {
  const kit = await buildKit(core, read, REPO_ROOT);
  const robot = JSON.parse(kit.files.get('session/current-with-checks.pb').bytes.toString('utf8')).robots[0];
  assertExampleAutoContract(robot); // 正例：基线满足契约
  const clone = () => structuredClone(robot);
  /** [说明, 对基线的改动]——每一条都是导入或回验时可能出现的失真。 */
  const controls = [
    ['丢失嵌套命令 marker1', (r) => { r.events.splice(1, 1); }],
    ['丢失嵌套命令 marker2', (r) => { r.events.splice(4, 1); }],
    ['嵌套命令改名（marker1 → marker10）', (r) => { r.events[1].name = 'marker10'; }],
    ['嵌套命令的时刻与外层标记错开 0.01 s', (r) => { r.events[1].t += 0.01; }],
    ['外层标记的时刻错 0.5 s', (r) => { r.events[3].t += 0.5; }],
    ['print hello 的时刻错 0.1 s', (r) => { r.events[2].t += 0.1; }],
    ['嵌套命令挂到另一处标记上（marker2 提前到 Pickup 的标记时刻）', (r) => { r.events[4].t = r.events[0].t; }],
    ['事件顺序颠倒', (r) => { r.events.reverse(); }],
    ['同名同刻的事件重复出现', (r) => { r.events.splice(2, 0, { ...r.events[1] }); }],
    ['路线库 Pickup.path 丢失嵌套命令（例程里仍在）', (r) => { r.routeOptions[1].trajectory.events.splice(1, 1); }],
    ['路线库 Score.path 的标记时刻错 0.1 s（例程里未跟着平移）', (r) => { for (const e of r.routeOptions[2].trajectory.events) e.t += 0.1; }],
    ['缺少 marker2 的事件命令警告', (r) => { r.warnings.splice(4, 1); }],
    ['缺少事件命令总提示', (r) => { r.warnings.splice(2, 1); }],
    ['缺少命名命令警告', (r) => { r.warnings.splice(3, 1); }],
    ['缺少配置重算警告', (r) => { r.warnings.splice(0, 1); }],
    ['警告指向了别的命令（marker1 写成 marker2）', (r) => { r.warnings[1] = r.warnings[1].replace('"marker1"', '"marker2"'); }],
    ['多出一条不明警告', (r) => { r.warnings.push('something else'); }],
    ['把未知耗时的命令按 1 s 计入了预览时长', (r) => { r.editable.auto.timing.previewDurationS += 1; }],
    ['有时序未知的命令却标成完全确定', (r) => { r.editable.auto.timing.isFullyResolved = true; }],
    ['事件命令未列入未知耗时清单', (r) => { r.editable.auto.timing.unknownEventCommands = []; }],
    ['已发布版本的形态：3 个事件 / 2 条警告，没有嵌套命令', (r) => { r.events = r.events.filter((e) => !/^marker\d$/.test(e.name)); r.warnings = r.warnings.filter((w) => !w.startsWith('event marker ')); }],
  ];
  for (const [label, mutate] of controls) {
    const mutant = clone();
    mutate(mutant);
    assert.throws(() => assertExampleAutoContract(mutant), assert.AssertionError, `对照「${label}」应当被契约拒绝`);
  }
});

/** The app's real import helper, straight from source through Node's native type stripping (engines >= 23.6). */
const realRobotsFromImport = () => import(pathToFileURL(resolve(REPO_ROOT, 'packages/web/src/route-library.ts')).href);

test('生成器的导入复刻 = 应用真实的 robotsFromImport（三队）：事件、警告、时序来源、采样、路线库、配置库逐项一致', NEEDS_CORE, async () => {
  const { robotsFromImport } = await realRobotsFromImport();
  const field = core.fieldById('rebuilt-2026');
  /** App.tsx importFiles 的解析循环 + commitTeamAllianceImport：不经生成器的任何函数。 */
  const importTeam = (files, fromFolder, colorIndex) => {
    const batch = new Map(files.filter((f) => /\.path$/i.test(f.relPath)).map((f) => [f.relPath, f.text]));
    const routes = [];
    const profiles = [];
    for (const f of files) {
      let profile = null;
      try { profile = core.parseRobotProfile(f.text, f.relPath); } catch { /* 不是配置文件 */ }
      if (profile) { profiles.push({ id: `real-profile-${f.relPath}`, relPath: f.relPath, profile }); continue; }
      // 先试配置解析器，再 parsePathFile（文件夹导入时 .path 引用按队文件夹内的文件名解析）
      routes.push({ id: `real-route-${f.relPath}`, relPath: f.relPath, trajectory: core.parsePathFile(f.text, f.relPath, (name) => {
        if (!fromFolder) return batch.get(name);
        const root = f.relPath.split('/')[0];
        const matches = [...batch].filter(([path]) => path.split('/')[0] === root && path.split('/').at(-1) === `${name}.path`);
        return matches.length === 1 ? matches[0][1] : undefined;
      }) });
    }
    return robotsFromImport(routes, profiles, fromFolder, colorIndex).map((r) => (fromFolder ? core.setTeamAlliance(r, 'blue', field) : r))[0];
  };
  // 3303：应用把 WPILOG 抽取结果当作一条路线交给同一个 robotsFromImport（单文件导入，不经过联盟对话框）
  const log = buildSyntheticLog();
  const inspection = core.inspectWpilog(new Uint8Array(log), '3303.wpilog');
  const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drivetrain/Pose');
  const t3303 = core.extractWpilogTrajectory(new Uint8Array(log), inspection, {
    pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 }, lengthUnit: 'm', headingUnit: 'rad', name: '3303.wpilog',
  });
  const real3303 = robotsFromImport([{ id: 'real-route-3303.wpilog', relPath: '3303.wpilog', trajectory: t3303 }], [], false, 2)[0];
  // 225 起步延迟 2 s 模拟应用编排时间轴提交（packages/web/src/auto-sequence-state.ts applySequenceSegments，手册第 4 节 D4，#504）
  const imported225 = importTeam(INPUT_FILES['225'], true, 1);
  const real225 = {
    ...imported225,
    startDelayS: 2,
    sequence: { segments: [{ id: 'ui-seq-225', routeId: imported225.routeId, waitBeforeS: 2 }] },
  };
  const reals = [importTeam(INPUT_FILES['1261'], true, 0), real225, real3303];
  const realSession = JSON.parse(core.serializeSession(reals, 'rebuilt-2026', undefined, { checkConditions: { toleranceS: 0.5, fieldVariant: 'andymark' } }));
  const realPb = realSession.robots;
  const kit = await buildKit(core, read, REPO_ROOT);
  const kitPb = JSON.parse(kit.files.get('session/current-with-checks.pb').bytes.toString('utf8')).robots;
  // 逐项比对，不经生成器的任何函数：随机 id 与槽位色不在其中
  const facts = (r) => ({
    name: r.name, teamNumber: r.teamNumber, teamAlliance: r.teamAlliance, startDelayS: r.startDelayS,
    geometrySource: r.geometrySource, geometry: r.geometry, moduleLocations: r.moduleLocations, massKG: r.massKG, holonomic: r.holonomic,
    timingSource: r.timingSource, timing: r.editable?.auto?.timing,
    events: r.events, warnings: r.warnings, gaps: r.gaps, sampleCount: r.samples.length, samplesDigest: samplesDigest(r.samples),
    routeOptions: r.routeOptions.map((o) => ({ relPath: o.relPath, timingSource: o.trajectory.timingSource, events: o.trajectory.events, warnings: o.trajectory.warnings, sampleCount: o.trajectory.samples.length, samplesDigest: samplesDigest(o.trajectory.samples) })),
    profileOptions: r.profileOptions.map((o) => ({ relPath: o.relPath, profile: o.profile })),
  });
  assert.equal(realPb.length, 3);
  for (const [i, team] of ['1261', '225', '3303'].entries()) {
    assert.deepEqual(facts(realPb[i]), facts(kitPb[i]), `队伍 ${team}`);
  }
  const { diffImport } = await import('./verify-handoff-result.mjs');
  assert.deepEqual(diffImport(kit.manifest, realSession), [], '应用真实导入 + 编排时间轴设 225 +2 s 后，diffImport 必须 0 差异 (#504)');
  assertExampleAutoContract(realPb[0]); // 真实导入链本身满足同一契约
});

test('buildKit: 两次生成的每个文件逐字节相同（确定性）', NEEDS_CORE, async () => {
  const a = await buildKit(core, read, REPO_ROOT);
  const b = await buildKit(core, read, REPO_ROOT);
  assert.deepEqual([...a.files.keys()].sort(), [...b.files.keys()].sort());
  for (const [path, f] of a.files) assert.ok(f.bytes.equals(b.files.get(path).bytes), path);
  assert.ok(a.readme.bytes.equals(b.readme.bytes));
  assert.equal(JSON.stringify(a.manifest), JSON.stringify(b.manifest));
});

test('CLI: 生成退出 0；缺 --out、非空目录、未知参数退出 2', NEEDS_CORE, () => {
  const dir = temp();
  try {
    const ok = spawnSync(process.execPath, [SCRIPT, '--out', join(dir, 'kit')], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /交接验证包已写入/);
    assert.equal(
      readdirSync(join(dir, 'kit')).sort().join(','),
      'README.txt,inputs,kit-manifest.json,mirror,negative,session',
    );
    const again = spawnSync(process.execPath, [SCRIPT, '--out', join(dir, 'kit')], { encoding: 'utf8' });
    assert.equal(again.status, 2);
    assert.match(again.stderr, /目标目录非空/);
    const forced = spawnSync(process.execPath, [SCRIPT, '--out', join(dir, 'kit'), '--force'], { encoding: 'utf8' });
    assert.equal(forced.status, 0, forced.stderr);
    const noArg = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(noArg.status, 2);
    assert.match(noArg.stderr, /缺少 --out/);
    const bad = spawnSync(process.execPath, [SCRIPT, '--out', join(dir, 'k2'), '--bogus'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.equal(existsSync(join(dir, 'k2')), false, 'nothing is written on a usage error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
