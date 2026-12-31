/**
 * 赛场交接回归的输入生成器：用仓库内样本 + 可重建的合成 WPILOG 构造三支队伍，
 * 外加“两个不同原件同名 Center.ghostauto”的正反序对照材料、一份只用于对照的
 * 参考日志和两个错误输入。所有产物写进调用方给的临时目录，不入库。
 *
 *   node scripts/field-handoff/generate-inputs.mjs [--out <目录>]
 *
 * 三队设计（坐标单位米，蓝方原点，WPILib 约定）：
 *   A 队 1261  PathPlanner  文件夹 1261/deploy/pathplanner/{autos,paths,settings.json}
 *              Example Auto.auto 引用 Pickup.path / Score.path；沿 y≈0.8–1.9 从
 *              x=1.4 驶到 x=7.7（t≈3 s），在 (7.73, 0.81) 等到 t≈5 s 再绕回。
 *   B 队 225   Choreo       文件夹 225/{TwoPiece.traj, choreo.chor}
 *              (1,1)→(3,3)；交接场景里加 2 s 起步延迟（只改分析视图）。
 *   C 队 3303  WPILOG       合成 3303.wpilog：先等 2.2 s，再沿 y=0.81 从 x=9.5 西行，
 *              穿过 A 的等待位——形成一处已知碰撞；日志在 t=4.0–4.8 s 留有数据缺口，
 *              位姿在时段结束前 0.3 s 停止，用来检查“日志缺口”提示。
 *
 * 生成器会用 core 的纯函数把三队的轨迹和检查结果离线算一遍，写进 manifest 的
 * “预期”，并断言设计成立（恰好一处 1261×3303 的碰撞、C 队起步延迟 4 s 后消失）；
 * 设计不成立就直接失败，不生成半套输入。
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyProfileToRobot,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  extractWpilogTrajectory,
  fieldById,
  inspectWpilog,
  makeSession,
  obstaclesForField,
  parsePathFile,
  parseRobotProfile,
  sampleTrajectory,
  withSeasonGeometry,
} from '@pathblender/core';
import { robotsForAlliance } from '../../packages/web/src/session-alliance.ts';
import { buildRobotLog } from './wpilog-writer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const TEAMS = Object.freeze({
  pathplanner: { number: '1261', folder: '1261' },
  choreo: { number: '225', folder: '225' },
  wpilog: { number: '3303', file: '3303.wpilog' },
});

/** C 队日志的时间设计（自动时段起点为 0 的相对秒）。 */
export const LOG_DESIGN = Object.freeze({
  /** 日志时钟：自动时段从第几秒开始、第几秒结束。 */
  autoStartS: 1.0,
  autoEndS: 8.0,
  /** C 队先在起点停留的时间。 */
  holdS: 2.2,
  laneY: 0.81,
  startX: 9.5,
  speedMps: 1.0,
  /** 位姿记录断开的一段（数据缺口）。 */
  gap: Object.freeze({ startS: 4.0, endS: 4.8 }),
  /** 缺口之后的行驶速度与最后一条位姿记录的时刻。 */
  afterGapSpeedMps: 0.6,
  lastPoseS: 7.7,
  sampleStepS: 0.02,
});

/** 交接场景里在应用内做的 what-if 调整（分析视图，不改原件）。 */
export const ADJUSTMENTS = Object.freeze({
  /** B 队起步延迟，用来核对“等待”能否随方案交接。 */
  choreoDelayS: 2.0,
  /** 消除已知碰撞所需的 C 队起步延迟（公差 ±0.5 s 下也必须干净：3 s 仍会留下
   *  一处公差类风险，4 s 起为空，见自检）。 */
  resolveWpilogDelayS: 4.0,
  /** 导出时采用的检查条件。 */
  toleranceS: 0.5,
  fieldVariant: 'andymark',
});

export const SAMPLE_SOURCES = Object.freeze({
  pathplanner: 'samples/pathplanner/reference',
  choreoTraj: 'samples/traj/v2025.0.0_swerve.traj',
  choreoProfile: 'samples/choreo/choreo.chor',
  ghostCenterA: 'samples/ghostauto/straight_run.ghostauto',
  ghostCenterB: 'samples/ghostauto/stop_and_score.ghostauto',
});

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function describePose(sample) {
  return { t: Number(sample.t.toFixed(3)), x: Number(sample.x.toFixed(3)), y: Number(sample.y.toFixed(3)), heading: Number(sample.heading.toFixed(3)) };
}

function posesAt(samples, times) {
  return times.map((t) => describePose(sampleTrajectory(samples, t)));
}

/** 按设计生成 C 队的位姿序列。 */
export function logPoses(design = LOG_DESIGN) {
  const poses = [];
  const push = (t, x, y, heading) => poses.push({ t: Number(t.toFixed(4)), x: Number(x.toFixed(4)), y, heading });
  for (let t = 0; t <= design.holdS + 1e-9; t += design.sampleStepS) push(t, design.startX, design.laneY, Math.PI);
  for (let t = design.holdS + design.sampleStepS; t <= design.gap.startS + 1e-9; t += design.sampleStepS) {
    push(t, design.startX - design.speedMps * (t - design.holdS), design.laneY, Math.PI);
  }
  // 缺口期间机器人其实仍在走：缺口后从“真实”位置继续记录。
  const xAtGapEnd = design.startX - design.speedMps * (design.gap.endS - design.holdS);
  for (let t = design.gap.endS; t <= design.lastPoseS + 1e-9; t += design.sampleStepS) {
    push(t, xAtGapEnd - design.afterGapSpeedMps * (t - design.gap.endS), design.laneY, Math.PI);
  }
  return poses;
}

function roundInterval(interval, keys) {
  const out = {};
  for (const key of keys) out[key] = typeof interval[key] === 'number' ? Number(interval[key].toFixed(4)) : interval[key];
  return out;
}

/**
 * 离线复算一支队伍集合的检查结果（可见集合、同一公差与场地变体）。
 * 与 App 的检测链一致：联盟视图派生 → 赛季几何 → 碰撞/出界/障碍。
 */
export function scanRisks(robots, { toleranceS, fieldVariant, fieldId = 'rebuilt-2026', alliance = 'blue', field: customField } = {}) {
  const field = customField ?? fieldById(fieldId);
  const view = robotsForAlliance(robots, alliance, field).map((r) => withSeasonGeometry(r, field.year));
  const visible = view.filter((r) => r.visible);
  const nameOf = (id) => robots.find((r) => r.trajectory.id === id)?.trajectory.teamNumber ?? id;
  return {
    pairs: detectCollisions(visible, { toleranceS: toleranceS > 0 ? toleranceS : undefined }).map((c) => ({
      a: nameOf(c.aId),
      b: nameOf(c.bId),
      kind: c.kind,
      relation: c.relation ?? null,
      startT: Number(c.startT.toFixed(3)),
      endT: Number(c.endT.toFixed(3)),
      closestT: Number(c.closestT.toFixed(3)),
      minDistanceM: Number(c.minCenterDistanceM.toFixed(4)),
    })),
    bounds: detectFieldBounds(visible, field).map((b) => ({
      team: nameOf(b.robotId), startT: Number(b.startT.toFixed(3)), endT: Number(b.endT.toFixed(3)),
      maxPenetrationM: Number(b.maxPenetrationM.toFixed(4)), edges: [...b.edges].sort(),
    })),
    obstacles: detectObstacleCollisions(visible, obstaclesForField(field, fieldVariant)).map((h) => ({
      team: nameOf(h.robotId), obstacle: h.obstacleId, startT: Number(h.startT.toFixed(3)), endT: Number(h.endT.toFixed(3)),
      maxPenetrationM: Number(h.maxPenetrationM.toFixed(4)),
    })),
  };
}

/** 像应用的文件夹导入那样构造三队的会话机器人（不含用户调整）。 */
export function buildBaseRobots(inputs) {
  const readText = (rel) => inputs.textOf(rel);
  const pp = '1261/deploy/pathplanner';
  const autoRel = `${pp}/autos/Example Auto.auto`;
  const aTraj = parsePathFile(readText(autoRel), autoRel, (name) => {
    const hit = name === 'Pickup' ? `${pp}/paths/Pickup.path` : name === 'Score' ? `${pp}/paths/Score.path` : undefined;
    return hit ? readText(hit) : undefined;
  });
  const aProfile = parseRobotProfile(readText(`${pp}/settings.json`), `${pp}/settings.json`);
  const a = applyProfileToRobot(makeSession({ ...aTraj, id: '1261', name: 'Example Auto' }, 0), aProfile);
  a.trajectory = { ...a.trajectory, teamNumber: TEAMS.pathplanner.number };
  const bTraj = parsePathFile(readText('225/TwoPiece.traj'), '225/TwoPiece.traj');
  const bProfile = parseRobotProfile(readText('225/choreo.chor'), '225/choreo.chor');
  const b = makeSession({ ...bTraj, id: '225', name: 'TwoPiece' }, 1);
  if (bTraj.geometrySource !== 'file') {
    const applied = applyProfileToRobot(b, bProfile);
    b.trajectory = applied.trajectory;
  }
  b.trajectory = { ...b.trajectory, teamNumber: TEAMS.choreo.number };
  const logBytes = inputs.bytesOf('3303.wpilog');
  const inspection = inspectWpilog(logBytes, '3303.wpilog');
  const longest = inspection.autoIntervals.reduce((best, interval, index, all) =>
    (interval.endUs - interval.startUs) > (all[best].endUs - all[best].startUs) ? index : best, 0);
  const cTraj = extractWpilogTrajectory(logBytes, inspection, {
    pose: { mode: 'candidate', entryId: inspection.candidates[0].entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: longest },
    lengthUnit: 'm', headingUnit: 'rad', frameOrigin: 'blue', name: '3303.wpilog',
  });
  const c = makeSession(cTraj, 2);
  return { a, b, c, inspection };
}

/**
 * 交接场景里用户在分析视图做的调整（与 E2E 的操作一一对应）。
 * 只给 B 队加起步等待；不做左右镜像——镜像经保存后重开目前不复现
 * （Issue #455），由 run.mjs 里单独的“镜像交接”场景承接。
 */
export function applyHandoffAdjustments({ a, b, c }, adjustments = ADJUSTMENTS) {
  return [a, { ...b, startDelayS: adjustments.choreoDelayS }, c];
}

/**
 * 生成全部输入并返回 manifest。目录结构：
 *   1261/…  225/…  3303.wpilog           三队材料
 *   reference/1261_practice.wpilog        只用于“规划 vs 日志”对照的参考日志
 *   bad/{truncated.traj,settings-broken.json}   错误输入
 *   samename/{first,second}/Center.ghostauto    同名不同原件（正反序对照）
 */
export function generateInputs({ outDir, repoRoot = resolve(HERE, '../..') }) {
  const inputsDir = join(outDir, 'inputs');
  mkdirSync(inputsDir, { recursive: true });
  const samples = (rel) => resolve(repoRoot, rel);
  const files = [];
  const put = (rel, bytes, role) => {
    const abs = join(inputsDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
    files.push({ path: rel, role, bytes: bytes.length, sha256: sha256(bytes) });
    return abs;
  };
  const copy = (rel, source, role) => put(rel, readFileSync(samples(source)), role);

  // A 队：PathPlanner deploy 布局，逐字节取自仓库样本（官方参考夹具）。
  const pp = SAMPLE_SOURCES.pathplanner;
  copy('1261/deploy/pathplanner/autos/Example Auto.auto', `${pp}/Example Auto.auto`, 'A 队 PathPlanner 自动程序（引用 Pickup/Score）');
  copy('1261/deploy/pathplanner/paths/Pickup.path', `${pp}/Pickup.path`, 'A 队 PathPlanner 路线');
  copy('1261/deploy/pathplanner/paths/Score.path', `${pp}/Score.path`, 'A 队 PathPlanner 路线');
  copy('1261/deploy/pathplanner/settings.json', `${pp}/settings.json`, 'A 队 PathPlanner 机器人配置');
  // B 队：Choreo 轨迹 + 项目文件。
  copy('225/TwoPiece.traj', SAMPLE_SOURCES.choreoTraj, 'B 队 Choreo 轨迹');
  copy('225/choreo.chor', SAMPLE_SOURCES.choreoProfile, 'B 队 Choreo 机器人配置');
  // C 队：合成日志（队号取自文件名里的数字）。
  const logBytes = buildRobotLog({
    autoStartS: LOG_DESIGN.autoStartS,
    autoEndS: LOG_DESIGN.autoEndS,
    poses: logPoses(),
  });
  put('3303.wpilog', logBytes, 'C 队机器人日志（合成，含自动时段、位姿与一处数据缺口）');
  // 错误输入：截断的 Choreo 轨迹、不是 JSON 的配置。
  const trajText = readFileSync(samples(SAMPLE_SOURCES.choreoTraj), 'utf8');
  put('bad/truncated.traj', trajText.slice(0, Math.floor(trajText.length * 0.6)), '错误输入：被截断的 .traj');
  put('bad/settings-broken.json', '{ "robotWidth": 0.9,', '错误输入：不完整的 settings.json');

  const inputs = {
    dir: inputsDir,
    files,
    abs: (rel) => join(inputsDir, rel),
    textOf: (rel) => readFileSync(join(inputsDir, rel), 'utf8'),
    bytesOf: (rel) => readFileSync(join(inputsDir, rel)),
  };

  const { a, b, c, inspection } = buildBaseRobots(inputs);
  // 参考日志：用 A 队规划轨迹生成一份“实跑”日志（t=1.5 s 处横向偏 0.45 m），
  // 只进“规划 vs 日志”对照，不应成为会话里的另一台车。
  const refPoses = [];
  for (let t = 0; t <= a.trajectory.durationS + 1e-9; t += 0.05) {
    const s = sampleTrajectory(a.trajectory.samples, Math.min(t, a.trajectory.durationS));
    const dt = t - 1.5;
    refPoses.push({ t: Number(t.toFixed(4)), x: s.x, y: s.y + 0.45 * Math.exp(-(dt * dt) / (2 * 0.12 * 0.12)), heading: s.heading });
  }
  put('reference/1261_practice.wpilog', buildRobotLog({ autoStartS: 1.0, autoEndS: a.trajectory.durationS + 0.5, poses: refPoses }),
    '对照用参考日志（由 A 队规划轨迹合成，只用于对照，不是另一台车）');
  // 同名不同原件：两队都叫 Center.ghostauto。
  copy('samename/first/Center.ghostauto', SAMPLE_SOURCES.ghostCenterA, '同名对照：第一队的 Center.ghostauto（straight_run 字节，队号 0001）');
  copy('samename/second/Center.ghostauto', SAMPLE_SOURCES.ghostCenterB, '同名对照：第二队的 Center.ghostauto（stop_and_score 字节，队号 0002）');

  const base = applyHandoffAdjustments({ a, b, c });
  const scanBase = scanRisks(base, ADJUSTMENTS);
  const scanResolved = scanRisks([base[0], base[1], { ...base[2], startDelayS: ADJUSTMENTS.resolveWpilogDelayS }], ADJUSTMENTS);
  const known = scanBase.pairs.filter((p) => [p.a, p.b].includes(TEAMS.pathplanner.number) && [p.a, p.b].includes(TEAMS.wpilog.number));
  const others = scanBase.pairs.filter((p) => !known.includes(p));
  const designHolds =
    known.length === 1
    && scanResolved.pairs.every((p) => ![known[0].a, known[0].b].every((t) => [p.a, p.b].includes(t)))
    && scanResolved.pairs.length === others.length
    && c.trajectory.gaps?.length === 1
    && c.trajectory.warnings.some((w) => w.startsWith('data gap'));
  if (!designHolds) {
    throw new Error([
      '合成输入不满足设计前提，拒绝生成：',
      `  基础场景碰撞=${JSON.stringify(scanBase.pairs)}（应恰好一处 1261×3303，其余为 1261×225）`,
      `  C 队延迟 ${ADJUSTMENTS.resolveWpilogDelayS} s 后碰撞=${JSON.stringify(scanResolved.pairs)}（应只剩 1261×225）`,
      `  C 队缺口=${JSON.stringify(c.trajectory.gaps)} 警告=${JSON.stringify(c.trajectory.warnings)}`,
    ].join('\n'));
  }

  const describe = (robot) => {
    const traj = robot.trajectory;
    const s0 = traj.samples[0];
    const s1 = traj.samples[traj.samples.length - 1];
    return {
      teamNumber: traj.teamNumber,
      source: traj.source,
      name: traj.name,
      samples: traj.samples.length,
      durationS: Number(traj.durationS.toFixed(3)),
      geometry: traj.geometry,
      geometrySource: traj.geometrySource,
      timingSource: traj.timingSource ?? null,
      start: describePose(s0),
      end: describePose(s1),
      startDelayS: robot.startDelayS,
      mirrored: robot.mirrored === true,
      warnings: traj.warnings,
      gaps: traj.gaps ?? [],
    };
  };
  const aPark = posesAt(a.trajectory.samples, [0, 1, 2, 3, 4, 5, 6, 7, 8, a.trajectory.durationS]);
  const manifest = {
    generatedAt: new Date().toISOString(),
    design: { LOG_DESIGN, ADJUSTMENTS },
    files,
    teams: {
      pathplanner: { ...describe(base[0]), waypoints: aPark, libraryRoutes: ['Example Auto', 'Pickup', 'Score'], profile: 'settings.json' },
      choreo: { ...describe(base[1]), waypoints: posesAt(b.trajectory.samples, [0, 1, 2, b.trajectory.durationS]) },
      wpilog: { ...describe(base[2]), inspection: { candidates: inspection.candidates.map((cnd) => ({ entry: cnd.entryName, kind: cnd.kind, records: cnd.recordCount })), autoIntervals: inspection.autoIntervals.map((iv) => roundInterval(iv, ['startUs', 'endUs', 'source'])) } },
    },
    expected: {
      risks: scanBase,
      knownCollision: known[0],
      otherPairs: others,
      afterResolveDelay: { team: TEAMS.wpilog.number, delayS: ADJUSTMENTS.resolveWpilogDelayS, pairs: scanResolved.pairs },
      samename: {
        fileName: 'Center.ghostauto',
        teams: [
          { teamNumber: '0001', path: 'samename/first/Center.ghostauto' },
          { teamNumber: '0002', path: 'samename/second/Center.ghostauto' },
        ],
      },
    },
  };
  writeFileSync(join(inputsDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

const cli = async () => {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--out');
  if (flag === -1 || !args[flag + 1]) {
    console.error('用法：node scripts/field-handoff/generate-inputs.mjs --out <目录>');
    process.exit(2);
  }
  const manifest = generateInputs({ outDir: args[flag + 1] });
  console.log(JSON.stringify({
    inputs: manifest.files.map((f) => `${f.path}  ${f.bytes} B  sha256=${f.sha256.slice(0, 12)}…`),
    knownCollision: manifest.expected.knownCollision,
    afterResolveDelay: manifest.expected.afterResolveDelay,
    risks: manifest.expected.risks,
  }, null, 2));
};

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isCliEntry) cli();
