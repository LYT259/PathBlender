/**
 * Build a USB-portable, de-identified handoff verification kit for real-device
 * tests of PathBlender: three teams' import material, an upgrade/rollback
 * baseline in both the old (no `checks`) and the current session shape, a
 * mirror/non-mirror pair, and deliberately damaged inputs — plus
 * `kit-manifest.json` with the SHA-256 and expected facts that
 * verify-handoff-result.mjs checks results against.
 *
 * Usage:
 *   node scripts/release-readiness/prepare-handoff-kit.mjs --out <目录> [--force]
 *
 *   --out     destination directory (must be empty or not exist; --force reuses it)
 *   --force   overwrite files inside --out
 *
 * Needs `@pathblender/core` built in this checkout (`npm run build -w
 * @pathblender/core`) because the kit's expectations are computed with the same
 * parsers and collision detector the app uses. Build the kit from the
 * candidate's own tree so the expectations match that candidate.
 *
 * Sources — nothing leaves the machine, nothing is downloaded:
 *   samples/pathplanner/reference/  PathPlanner official reference fixtures (v2025.2.7, MIT)
 *   samples/traj/                    Choreo trajectory
 *   samples/choreo/                  Choreo project
 *   samples/ghostauto/               103 fork .ghostauto samples
 *   samples/invalid/                 malformed inputs (negative controls)
 *   synthetic .wpilog                written here by a minimal WPILOG 1.0 writer
 *                                    (WPILib Data Log File Format Specification 1.0:
 *                                    6-byte magic, u16 version, u32 extra-header length,
 *                                    then records whose 1-byte header packs the entry-id,
 *                                    payload-length and timestamp widths; little-endian)
 *
 * Determinism: fixed robot / route / profile ids, a fixed `savedAt` stamp, no wall clock,
 * no randomness — two runs against the same core build write byte-identical files,
 * so kit-manifest.json SHA-256 values are reproducible. The only inputs are
 * repository samples and synthetic data; team numbers (1261 / 225 / 3303 /
 * 0001 / 0002) are scenario labels, not any user's team.
 *
 * Session baselines are not hand-assembled: the three teams go through a replay of
 * the app's own import (App.tsx import loop + route-library.ts robotsFromImport +
 * setTeamAlliance 'blue', see "The app's import, replayed" below), so they carry the
 * route/profile libraries, events, warnings and profile-derived geometry the app
 * would save — and an upgrade/rollback round trip is checked on all of them.
 * `expect.import` in the manifest is the per-robot projection an on-device import
 * must reproduce (verify-handoff-result.mjs, results member session/fresh-import.pb).
 *
 * Exit codes: 0 kit written and self-consistent; 2 usage error, missing core
 * build, unreadable sample, or a design assertion that did not hold (in which
 * case nothing is written).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importFacts, samplesDigest, mirrorSamples } from './verify-handoff-result.mjs';

const USAGE = 'usage: prepare-handoff-kit.mjs --out <目录> [--force]';
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
/** Fixed stamp so repeated runs write identical bytes (ignored by the verifier). */
const SAVED_AT = '2026-01-01T00:00:00.000Z';
const FIELD_ID = 'rebuilt-2026';
const DESIGN = { toleranceS: 0.5, fieldVariant: 'andymark', startDelayS: { 225: 2 }, mirrorTeam: '0001' };

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { out: null, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v === '') throw new Error(`--out 需要一个目录\n${USAGE}`);
      out.out = v;
      i += 1;
    } else if (a === '--force') out.force = true;
    else throw new Error(`未知参数：${a}\n${USAGE}`);
  }
  if (!out.out) throw new Error(`缺少 --out\n${USAGE}`);
  return out;
}

const u32 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
const utf8 = (s) => [...new TextEncoder().encode(s)];
const lenPrefixed = (s) => { const b = utf8(s); return [...u32(b.length), ...b]; };
const f64le = (...values) => {
  const out = [];
  for (const v of values) {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v, 0);
    out.push(...b);
  }
  return out;
};
const widthFor = (value, max) => {
  for (let len = 1; len < max; len += 1) if (value < 2 ** (8 * len)) return len;
  return max;
};

/** Minimal WPILOG 1.0 writer: control records and data records with the smallest widths. */
export class WpilogWriter {
  constructor(extraHeader = '') {
    this.extraHeader = extraHeader;
    this.chunks = [];
    this.nextId = 1;
  }
  /** Start an entry and return its id. */
  start(name, type, metadata = '') {
    const id = this.nextId++;
    this.record(0, 0, [0, ...u32(id), ...lenPrefixed(name), ...lenPrefixed(type), ...lenPrefixed(metadata)]);
    return id;
  }
  /** Append a data record for `entryId` at `timestampUs`. */
  data(entryId, timestampUs, payload) {
    this.record(entryId, timestampUs, payload);
  }
  record(entryId, timestampUs, payload) {
    const idLen = widthFor(entryId, 4);
    const sizeLen = widthFor(payload.length, 4);
    const tsLen = widthFor(timestampUs, 8);
    this.chunks.push(((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4)) & 0x7f);
    for (const [value, len] of [[entryId, idLen], [payload.length, sizeLen], [timestampUs, tsLen]]) {
      for (let i = 0; i < len; i += 1) this.chunks.push(Math.floor(value / 2 ** (8 * i)) % 256);
    }
    for (const b of payload) this.chunks.push(b);
  }
  bytes() {
    const header = Buffer.alloc(12);
    header.write('WPILOG', 0, 'latin1');
    header.writeUInt16LE(0x0100, 6);
    const extra = Buffer.from(utf8(this.extraHeader));
    header.writeUInt32LE(extra.length, 8);
    return Buffer.concat([header, extra, Buffer.from(this.chunks)]);
  }
}

export const WPILOG_SCHEMAS = {
  'struct:Pose2d': 'Translation2d translation;Rotation2d rotation',
  'struct:Translation2d': 'double x;double y',
  'struct:Rotation2d': 'double value',
  'struct:ControlWord': 'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;',
};
const controlWordBits = (robotMode, enabled) => {
  const whole = (BigInt(robotMode) << 56n) | (BigInt(enabled ? 1 : 0) << 58n) | (1n << 60n);
  const out = [];
  for (let i = 0; i < 8; i += 1) out.push(Number((whole >> BigInt(8 * i)) & 0xffn));
  return out;
};

/** Scenario for the synthetic log (log clock, seconds). */
export const LOG_SCENARIO = {
  autoStartS: 1,
  autoEndS: 9,
  hz: 50,
  /** hold at (9.5, 0.81) until local 2.2 s, then drive west at 1 m/s */
  holdUntilS: 2.2,
  startX: 9.5,
  y: 0.81,
  heading: Math.PI,
  speedMps: 1,
  /** no pose records during local [gapStart, gapEnd) */
  gapStartS: 4.0,
  gapEndS: 4.8,
  /** last pose record at local lastPoseS (the interval ends at 8.0 → coverage warning) */
  lastPoseS: 7.7,
};

/**
 * Deterministic DogLog/NT-style log: schema trio, a measured robot pose at
 * LOG_SCENARIO.hz, and a ControlWord whose autonomous+enabled span is the auto interval.
 * @returns {Buffer}
 */
export function buildSyntheticLog(scenario = LOG_SCENARIO) {
  const w = new WpilogWriter('pathblender-handoff-kit');
  for (const [type, schema] of Object.entries(WPILOG_SCHEMAS)) {
    const id = w.start(`NT:/.schema/${type}`, 'structschema');
    w.data(id, 0, utf8(schema));
  }
  const pose = w.start('NT:/Drivetrain/Pose', 'struct:Pose2d');
  const { autoStartS: start, autoEndS: end, hz } = scenario;
  for (let k = 0; ; k += 1) {
    const local = k / hz;
    if (local > scenario.lastPoseS + 1e-9) break;
    if (local >= scenario.gapStartS - 1e-9 && local < scenario.gapEndS) continue;
    const x = local < scenario.holdUntilS ? scenario.startX : scenario.startX - (local - scenario.holdUntilS) * scenario.speedMps;
    w.data(pose, Math.round((start + local) * 1e6), f64le(x, scenario.y, scenario.heading));
  }
  const cw = w.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  w.data(cw, 0, controlWordBits(2, false));
  w.data(cw, Math.round(start * 1e6), controlWordBits(1, true));
  w.data(cw, Math.round(end * 1e6), controlWordBits(2, true));
  w.data(cw, Math.round((end + 5) * 1e6), controlWordBits(2, false));
  return w.bytes();
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const round = (v, d = 1e-6) => (typeof v === 'number' && Number.isFinite(v) ? Number((Math.round(v / d) * d).toPrecision(15)) : v);
const poseOf = (s) => ({ t: round(s.t), x: round(s.x), y: round(s.y), heading: round(s.heading) });

function fail(message) {
  throw new Error(message);
}

async function loadCore() {
  try {
    return await import('@pathblender/core');
  } catch (e) {
    return fail(`无法加载 @pathblender/core（先在本树执行 npm run build -w @pathblender/core）：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** [team folder (or file) name, path inside it, repository sample] — the kit's import material. */
const INPUT_SPEC = [
  ['1261', 'deploy/pathplanner/autos/Example Auto.auto', 'samples/pathplanner/reference/Example Auto.auto'],
  ['1261', 'deploy/pathplanner/paths/Pickup.path', 'samples/pathplanner/reference/Pickup.path'],
  ['1261', 'deploy/pathplanner/paths/Score.path', 'samples/pathplanner/reference/Score.path'],
  ['1261', 'deploy/pathplanner/settings.json', 'samples/pathplanner/reference/settings.json'],
  ['225', 'TwoPiece.traj', 'samples/traj/v2025.0.0_swerve.traj'],
  ['225', 'choreo.chor', 'samples/choreo/choreo.chor'],
];
/** [robot id, file name, repository sample] — the mirror pair, imported one file at a time. */
const MIRROR_SPEC = [
  ['kit-mirror-0001', 'straight_run.ghostauto', 'samples/ghostauto/straight_run.ghostauto'],
  ['kit-mirror-0002', 'stop_and_score.ghostauto', 'samples/ghostauto/stop_and_score.ghostauto'],
];

// ---- The app's import, replayed with core entry points ------------------------
// Mirrors packages/web/src/App.tsx (the import loop: profile parser first, then
// parsePathFile with the folder-scoped .path resolver) and packages/web/src/route-library.ts
// (robotFromRoute / sortRoutes / robotsFromImport: one robot per top-level folder, the
// team number from that folder's name, the single profile applied to the whole slot), then
// setTeamAlliance 'blue' for folder imports (App.tsx commitTeamAllianceImport). Only the
// random ids are replaced by pinned ones. Checked against the real robotsFromImport on
// 2026-12-29 (see the engineering log): same samples, libraries, events and warnings.

const routeNameOf = (route) => route.relPath.split('/').at(-1).replace(/\.(traj|ghostauto|path|auto|wpilog)$/i, '');
const sortRoutes = (routes) => [...routes].sort((a, b) => routeNameOf(a).localeCompare(routeNameOf(b), 'en', { numeric: true, sensitivity: 'base' }) || a.relPath.localeCompare(b.relPath, 'en', { numeric: true }));

/** route-library.ts robotsFromImport with pinned robot ids; `robotId` applies to the single group. */
export function robotsFromImportLikeApp(core, routes, profiles, fromFolder, colorOffset = 0, robotId) {
  const groups = new Map();
  for (const route of routes) {
    const root = fromFolder && route.relPath.includes('/') ? route.relPath.split('/')[0] : route.id;
    groups.set(root, [...(groups.get(root) ?? []), route]);
  }
  return [...groups.entries()].map(([root, values], index) => {
    // The parsers mint a random trajectory id per route; the kit pins each option's
    // trajectory id to the option id so repeated builds write identical bytes.
    const options = sortRoutes(values).map((option) => ({ ...option, trajectory: { ...option.trajectory, id: option.id } }));
    const first = options[0];
    const name = first.trajectory.name.slice(first.trajectory.name.lastIndexOf('/') + 1);
    const robot = { ...core.makeSession({ ...first.trajectory, id: robotId ?? `kit-${root}`, name }, colorOffset + index), routeId: first.id, routeOptions: [first] };
    const ownProfiles = fromFolder ? profiles.filter((p) => p.relPath.split('/')[0] === root) : profiles;
    const folderNumber = fromFolder ? core.teamNumberFromName(root) : '';
    const numbers = new Set(options.map((o) => o.trajectory.teamNumber).filter(Boolean));
    const teamNumber = folderNumber || (numbers.size === 1 ? [...numbers][0] : '');
    robot.trajectory = { ...robot.trajectory, teamNumber };
    robot.routeOptions = options;
    robot.profileOptions = ownProfiles;
    const entry = ownProfiles.length === 1 ? ownProfiles[0] : undefined;
    const geometryLocked = options.some((o) => o.trajectory.geometrySource === 'file');
    if (entry?.profile && !geometryLocked) {
      const applied = core.applyProfileToRobot(robot, entry.profile);
      robot.trajectory = applied.trajectory;
      robot.routeOptions = applied.routeOptions;
      robot.profileId = entry.id;
    }
    return robot;
  });
}

/**
 * Import one team's files the way the app does.
 * @param {core} core
 * @param {Array<{relPath:string,text:string}>} files  relPath is relative to the selected folder's parent (a folder picker's webkitRelativePath starts with the selected folder's own name)
 * @param {{fromFolder:boolean,colorIndex?:number,robotId:string,field:object}} options
 */
export function importLikeApp(core, files, { fromFolder, colorIndex = 0, robotId, field }) {
  const batch = new Map(files.filter((f) => /\.path$/i.test(f.relPath)).map((f) => [f.relPath, f.text]));
  const routes = [];
  const profiles = [];
  for (const f of files) {
    let profile = null;
    try { profile = core.parseRobotProfile(f.text, f.relPath); } catch { /* not a profile */ }
    if (profile) { profiles.push({ id: `kit-profile-${f.relPath}`, relPath: f.relPath, profile }); continue; }
    const traj = core.parsePathFile(f.text, f.relPath, (name) => {
      if (!fromFolder) return batch.get(name);
      const root = f.relPath.split('/')[0];
      const matches = [...batch].filter(([path]) => path.split('/')[0] === root && path.split('/').at(-1) === `${name}.path`);
      return matches.length === 1 ? matches[0][1] : undefined;
    });
    routes.push({ id: `kit-route-${f.relPath}`, relPath: f.relPath, trajectory: traj });
  }
  return robotsFromImportLikeApp(core, routes, profiles, fromFolder, colorIndex, robotId)
    .map((robot) => (fromFolder ? core.setTeamAlliance(robot, 'blue', field) : robot));
}

/** The three teams, imported as the runbook asks the operator to (folder 1261, folder 225, file 3303.wpilog). */
export function parseTeams(core, read) {
  const field = core.fieldById(FIELD_ID);
  const filesOf = (team) => INPUT_SPEC.filter(([t]) => t === team).map(([t, rel, sample]) => ({ relPath: `${t}/${rel}`, text: read(sample).toString('utf8') }));
  const r1261 = importLikeApp(core, filesOf('1261'), { fromFolder: true, colorIndex: 0, robotId: 'kit-1261', field });
  const r225 = importLikeApp(core, filesOf('225'), { fromFolder: true, colorIndex: 1, robotId: 'kit-225', field });
  if (r1261.length !== 1 || r225.length !== 1) fail(`设计不成立：1261 / 225 文件夹应各导入成一队，实际 ${r1261.length} / ${r225.length}`);
  const log = buildSyntheticLog();
  const inspection = core.inspectWpilog(new Uint8Array(log), '3303.wpilog');
  const candidate = inspection.candidates.find((c) => c.entryName === 'NT:/Drivetrain/Pose');
  if (!candidate) fail('合成 WPILOG 里没有识别出位姿条目 NT:/Drivetrain/Pose');
  // The app's WPILOG dialog names the extracted route after the file (WpilogImportDialog.tsx `name: slot.relPath`).
  const t3303 = core.extractWpilogTrajectory(new Uint8Array(log), inspection, {
    pose: { mode: 'candidate', entryId: candidate.entryId, elementIndex: 0 },
    interval: { mode: 'auto', index: 0 },
    lengthUnit: 'm', headingUnit: 'rad', name: '3303.wpilog',
  });
  const r3303 = robotsFromImportLikeApp(core, [{ id: 'kit-route-3303.wpilog', relPath: '3303.wpilog', trajectory: t3303 }], [], false, 2, 'kit-3303');
  return {
    teams: [
      { teamNumber: '1261', source: 'pathplanner-auto', robot: r1261[0] },
      { teamNumber: '225', source: 'choreo-traj', robot: r225[0] },
      { teamNumber: '3303', source: 'wpilog', robot: r3303[0] },
    ],
    log,
    inspection,
  };
}

const teamOf = (robots, id) => robots.find((r) => r.trajectory.id === id)?.trajectory.teamNumber;
const windows = (core, robots, toleranceS) => core.detectCollisions(robots, { toleranceS })
  .map((c) => ({ teams: [teamOf(robots, c.aId), teamOf(robots, c.bId)].sort(), startT: round(c.startT, 1e-3), endT: round(c.endT, 1e-3), closestT: round(c.closestT, 1e-3), minCenterDistanceM: round(c.minCenterDistanceM, 1e-4), kind: c.kind }))
  .sort((a, b) => a.startT - b.startT || a.teams.join().localeCompare(b.teams.join()));

/** Assert the scenario holds; returns the facts recorded in the manifest. */
export function assertDesign(core, parsed) {
  const robots = parsed.teams.map((t) => t.robot);
  // Match the real app's Arrange timeline flow (packages/web/src/auto-sequence-state.ts
  // applySequenceSegments): setting team 225's start delay writes both a single-segment
  // sequence targeting the active route and the mirrored startDelayS (#504).
  const delay225 = DESIGN.startDelayS['225'];
  robots[1].startDelayS = delay225;
  robots[1].sequence = {
    segments: [{ id: 'kit-seq-225-0', routeId: robots[1].routeId, waitBeforeS: delay225 }],
  };
  const facts = {};
  for (const [team, number] of [['1261', '1261'], ['225', '225'], ['3303', '3303']]) {
    if (teamOf(robots, `kit-${team}`) !== number) fail(`设计不成立：kit-${team} 的队号应为 ${number}，实际 ${teamOf(robots, `kit-${team}`)}`);
  }
  if (robots.some((r) => !r.trajectory.samples.length)) fail('有队伍解析出 0 个样本');
  facts.collisionsT0 = windows(core, robots, 0);
  facts.collisionsTolerance = windows(core, robots, DESIGN.toleranceS);
  const key = (w) => w.teams.join('×');
  const planned = facts.collisionsT0.find((w) => key(w) === '1261×3303');
  if (!planned) fail('设计不成立：公差 0 时 1261 与 3303 应有一处碰撞');
  if (!(planned.startT <= 3.98 && planned.endT >= 3.98)) fail(`设计不成立：1261×3303 的最近点应在 3.98 s 附近，实际窗口 ${planned.startT}–${planned.endT}`);
  const delayed = robots.map((r) => (r === robots[2] ? { ...r, startDelayS: 4 } : r));
  if (windows(core, delayed, DESIGN.toleranceS).some((w) => key(w) === '1261×3303')) fail('设计不成立：3303 延迟 +4 s 后 1261×3303 碰撞应消失');
  facts.collisionsWith3303Delay4 = windows(core, delayed, DESIGN.toleranceS);
  const log = parsed.inspection;
  if (log.autoIntervals.length !== 1) fail(`设计不成立：合成日志应恰好有一个自动时段，实际 ${log.autoIntervals.length}`);
  const [interval] = log.autoIntervals;
  const t3303 = robots[2].trajectory;
  facts.log = {
    autoIntervalS: { start: round(interval.startUs / 1e6), end: round(interval.endUs / 1e6), source: interval.source },
    warnings: t3303.warnings,
    gaps: t3303.gaps ?? [],
  };
  return { robots, facts };
}

/** Import the mirror pair one file at a time, as two single-file imports, and assert the
 *  documented collision window and its disappearance. */
export function assertMirror(core, read) {
  const robots = MIRROR_SPEC.map(([robotId, name, sample], index) => robotsFromImportLikeApp(core, [
    { id: `kit-route-${name}`, relPath: name, trajectory: core.parsePathFile(read(sample).toString('utf8'), name, () => undefined) },
  ], [], false, index, robotId)[0]);
  if (robots.some((r) => !r)) fail('设计不成立：镜像对照的两份文件应各导入成一队');
  const before = windows(core, robots, 0);
  if (before.length !== 1) fail(`设计不成立：镜像对照应恰好一处碰撞，实际 ${before.length}`);
  const field = core.fieldById(FIELD_ID);
  const mirrored = { ...robots[0], trajectory: core.mirrorAcrossLongAxis(robots[0].trajectory, field) };
  const after = windows(core, [mirrored, robots[1]], 0);
  if (after.length !== 0) fail('设计不成立：镜像 0001 后碰撞应消失');
  return { robots, before, after, widthM: field.widthM };
}

/** What core does with each damaged input — recorded as the expected on-device outcome. */
export function negativeExpectations(core, read, damagedPbText, truncatedLog) {
  const out = [];
  for (const name of ['truncated.traj', 'not_json.traj', 'unknown.json', 'no_trajectory.traj', 'garbage_states.ghostauto', 'dangling_ref.auto']) {
    let expected;
    try {
      core.parsePathFile(read(`samples/invalid/${name}`), name, () => undefined);
      fail(`设计不成立：samples/invalid/${name} 被解析器接受了`);
    } catch (e) {
      if (!e || !e.kind) throw e;
      expected = { outcome: 'reject', kind: e.kind, message: e.message };
    }
    out.push({ name, source: `samples/invalid/${name}`, ...expected });
  }
  try {
    core.deserializeSession(damagedPbText);
    fail('设计不成立：截断的 .pb 被 deserializeSession 接受了');
  } catch (e) {
    out.push({ name: 'damaged.pb', source: 'session/current-with-checks.pb 截断至前 40%', outcome: 'reject', kind: 'invalid-session', message: e instanceof Error ? e.message : String(e) });
  }
  const inspection = core.inspectWpilog(new Uint8Array(truncatedLog), 'truncated.wpilog');
  const stop = inspection.catalog.scan.stop;
  if (stop === 'eof') fail('设计不成立：截断的 .wpilog 没有被报告为 truncated');
  out.push({ name: 'truncated.wpilog', source: 'inputs/3303.wpilog 截断至前 60%', outcome: 'inspect-reports-truncation', kind: stop, wastedBytes: inspection.catalog.scan.wastedBytes, message: inspection.warnings.join(' | '), note: '容器扫描在截断处停止并报告；是否仍可导入由界面决定，记录实际表现' });
  return out;
}

const withFixedStamp = (text) => {
  const file = JSON.parse(text);
  file.savedAt = SAVED_AT;
  return `${JSON.stringify(file, null, 2)}\n`;
};

const robotExpectation = (slot) => {
  const r = slot.trajectory;
  const s = r.samples;
  return {
    teamNumber: r.teamNumber, order: 0, startDelayS: slot.startDelayS, visible: slot.visible, mirrored: slot.mirrored === true,
    color: slot.color, source: r.source, sampleCount: s.length, durationS: round(s[s.length - 1].t),
    firstPose: poseOf(s[0]), lastPose: poseOf(s[s.length - 1]), samplesDigest: samplesDigest(s),
  };
};

export async function buildKit(core, read, repoRoot) {
  const text = (rel) => read(rel).toString('utf8');
  const parsed = parseTeams(core, text);
  const { robots, facts } = assertDesign(core, parsed);
  const mirror = assertMirror(core, text);
  const currentText = withFixedStamp(core.serializeSession(robots, FIELD_ID, undefined, { checkConditions: { toleranceS: DESIGN.toleranceS, fieldVariant: DESIGN.fieldVariant } }));
  const legacyFile = JSON.parse(currentText);
  delete legacyFile.checks;
  const legacyText = `${JSON.stringify(legacyFile, null, 2)}\n`;
  const mirrorRobots = [{ ...mirror.robots[0], mirrored: true }, mirror.robots[1]];
  const mirrorText = withFixedStamp(core.serializeSession(mirrorRobots, FIELD_ID, undefined, { checkConditions: { toleranceS: 0, fieldVariant: 'welded' } }));
  // The written baselines must read back identically (a broken baseline would make every later comparison meaningless).
  const back = core.deserializeSession(currentText);
  if (back.robots.length !== robots.length || back.checks.toleranceS !== DESIGN.toleranceS || back.checks.fieldVariant !== DESIGN.fieldVariant) fail('current-with-checks.pb 回读不一致');
  if (core.deserializeSession(legacyText).checks.issues.length === 0) fail('legacy-no-checks.pb 回读后没有 checks-missing');
  const log = parsed.log;
  const files = new Map(); // path → Buffer
  const add = (path, bytes, role, extra = {}) => files.set(path, { bytes: Buffer.from(bytes), role, ...extra });
  // inputs: byte copies of the repository samples + the synthetic log
  const teams = [
    { teamNumber: '1261', order: 1, source: 'pathplanner-auto', importDir: 'inputs/1261', importHow: 'folder', files: [] },
    { teamNumber: '225', order: 2, source: 'choreo-traj', importDir: 'inputs/225', importHow: 'folder', files: [] },
    { teamNumber: '3303', order: 3, source: 'wpilog', importDir: 'inputs', importHow: 'file', files: [] },
  ];
  for (const [team, rel, samplePath] of INPUT_SPEC) {
    const path = `inputs/${team}/${rel}`;
    add(path, read(samplePath), 'input');
    teams.find((t) => t.teamNumber === team).files.push({ path, basename: basename(path), source: samplePath });
  }
  add('inputs/3303.wpilog', log, 'input', { synthetic: true });
  teams.find((t) => t.teamNumber === '3303').files.push({ path: 'inputs/3303.wpilog', basename: '3303.wpilog', source: 'synthetic (buildSyntheticLog)' });
  // session baselines: what the app itself saves after importing the kit inputs and
  // applying the design adjustments (route/profile libraries, events and warnings included)
  add('session/legacy-no-checks.pb', legacyText, 'session-baseline', { note: '模拟 v0.1.9 旧格式：只去掉 checks 对象，其余可选字段保留——不是真实的 v0.1.9 导出文件' });
  add('session/current-with-checks.pb', currentText, 'session-baseline', { note: '当前格式：三队按应用导入逻辑得到的会话，带 checks（公差 ±0.5 s、AndyMark 场地变体），225 起步延迟 2 s' });
  add('session/mirror-reference.pb', mirrorText, 'session-baseline', { note: '镜像对照参考：0001 mirrored=true，采样保持源坐标' });
  // mirror pair
  for (const [, name, sample] of MIRROR_SPEC) add(`mirror/${name}`, read(sample), 'mirror-input');
  // negative controls
  const negatives = negativeExpectations(core, text, currentText.slice(0, Math.floor(currentText.length * 0.4)), log.subarray(0, Math.floor(log.length * 0.6)));
  for (const n of negatives) {
    if (n.name === 'damaged.pb') add(`negative/${n.name}`, currentText.slice(0, Math.floor(currentText.length * 0.4)), 'negative', { synthetic: true });
    else if (n.name === 'truncated.wpilog') add(`negative/${n.name}`, log.subarray(0, Math.floor(log.length * 0.6)), 'negative', { synthetic: true });
    else add(`negative/${n.name}`, read(n.source), 'negative');
  }
  // manifest
  const coreVersion = JSON.parse(text('packages/core/package.json')).version;
  const fileEntries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([path, f]) => ({ path, sha256: sha256(f.bytes), bytes: f.bytes.length, role: f.role, ...(f.note ? { note: f.note } : {}) }));
  const byPath = Object.fromEntries(fileEntries.map((f) => [f.path, f]));
  for (const t of teams) t.files = t.files.map((f) => ({ path: f.path, basename: f.basename, source: f.source, sha256: byPath[f.path].sha256, bytes: byPath[f.path].bytes }));
  const expectRobots = robots.map((slot, i) => ({ ...robotExpectation(slot), order: i + 1 }));
  const mirrorExpect = {
    fieldId: FIELD_ID,
    collisionBefore: mirror.before,
    collisionsAfterMirror: mirror.after.length,
    robots: mirrorRobots.map((slot) => {
      const base = robotExpectation(slot);
      return { ...base, samplesDigestMirroredForm: samplesDigest(mirrorSamples(slot.trajectory.samples, mirror.widthM)) };
    }),
  };
  const manifest = {
    kind: 'pathblender-handoff-kit',
    kitVersion: 1,
    generatedBy: 'scripts/release-readiness/prepare-handoff-kit.mjs',
    coreVersion,
    savedAtStamp: SAVED_AT,
    field: { id: FIELD_ID, widthM: mirror.widthM },
    design: { toleranceS: DESIGN.toleranceS, fieldVariant: DESIGN.fieldVariant, startDelayS: DESIGN.startDelayS, mirrorTeam: DESIGN.mirrorTeam },
    teams,
    sessions: {
      'legacy-no-checks.pb': { path: 'session/legacy-no-checks.pb', checks: null, ...byPath['session/legacy-no-checks.pb'] },
      'current-with-checks.pb': { path: 'session/current-with-checks.pb', checks: { toleranceS: DESIGN.toleranceS, fieldVariant: DESIGN.fieldVariant }, ...byPath['session/current-with-checks.pb'] },
      'mirror-reference.pb': { path: 'session/mirror-reference.pb', checks: { toleranceS: 0, fieldVariant: 'welded' }, ...byPath['session/mirror-reference.pb'] },
    },
    expect: { robots: expectRobots, import: JSON.parse(currentText).robots.map(importFacts), ...facts },
    mirror: { teams: mirrorExpect.robots.map((r) => r.teamNumber), expect: mirrorExpect },
    negative: negatives.map((n) => ({ ...n, path: `negative/${n.name}`, sha256: byPath[`negative/${n.name}`].sha256, bytes: byPath[`negative/${n.name}`].bytes })),
    files: fileEntries,
  };
  const readme = readmeText(manifest);
  return { files, manifest, readme: { path: 'README.txt', bytes: Buffer.from(readme, 'utf8') } };
}

function readmeText(m) {
  return [
    'PathBlender 跨机交接验证包（脱敏，可拷进 U 盘）',
    '',
    `生成器：${m.generatedBy}；core 版本：${m.coreVersion}；场地：${m.field.id}`,
    '团队编号 1261 / 225 / 3303 / 0001 / 0002 只是场景标签；全部材料来自仓库样本与合成日志，不含任何真实队伍或个人数据。',
    '',
    '目录：',
    '  inputs/     三队导入材料：1261 PathPlanner 文件夹（.auto + .path + settings.json）、225 Choreo（.traj + .chor）、3303.wpilog（合成）',
    '  session/    升级/回退基线：legacy-no-checks.pb（模拟 v0.1.9，无 checks）、current-with-checks.pb（当前格式）、mirror-reference.pb',
    '  mirror/     镜像对照输入：straight_run.ghostauto（0001）+ stop_and_score.ghostauto（0002）',
    '  negative/   故意损坏的输入：导入时应被拒绝，且不改动现有会话',
    '',
    `导入方法：把 inputs/1261 整个文件夹作为「文件夹导入」（队号取自文件夹名，联盟选蓝），inputs/225 同理；`,
    '  inputs/3303.wpilog 作为单个文件导入（位姿条目 NT:/Drivetrain/Pose，时段选自动时段 1.0–9.0 s）。',
    `设计预期：公差 ±${m.design.toleranceS} s、场地变体 ${m.design.fieldVariant}、225 起步延迟 ${m.design.startDelayS['225']} s；`,
    `  1261×3303 碰撞窗（公差 ${m.design.toleranceS} s）${fmtWindow(m.expect.collisionsTolerance.find((w) => w.teams.join('×') === '1261×3303'))}；`,
    `  镜像对照碰撞窗 ${fmtWindow(m.mirror.expect.collisionBefore[0])}，镜像 0001 后应为 0 处。`,
    '完整预期与逐文件 SHA-256 见 kit-manifest.json。',
    '',
    '回验（只需 Node，无需仓库）：',
    '  node verify-handoff-result.mjs --kit <本目录> --verify-kit',
    '  node verify-handoff-result.mjs --kit <本目录> --selftest',
    '  node verify-handoff-result.mjs --kit <本目录> --results <结果目录>',
    '结果目录（成员都可省略）：session/legacy-no-checks.pb、session/current-with-checks.pb（打开 kit 的同名文件后另存）、',
    '  session/fresh-import.pb（现场导入本包输入、调好条件后另存；有它时也是 package/ 的基线）、',
    '  mirror/mirrored.pb（导入 mirror/ 两份文件后镜像 0001、另存）、package/（导出的方案包解包）。',
    '退出码：0 一致；1 有差异；2 用法/环境错误；3 仅 --selftest：篡改未被检出。',
    '操作步骤见仓库 docs/release-readiness/cross-platform-verification-runbook.md。',
    '',
  ].join('\n');
}
const fmtWindow = (w) => (w ? `${w.startT}–${w.endT} s（最近点 ${w.closestT} s）` : '（无）');

/**
 * Write the kit. A non-empty destination is refused without --force, and even
 * with --force only when every existing top-level name belongs to the kit
 * layout (so a typo in --out can never spray files into an unrelated folder).
 */
export function writeKit(kit, outDir, force = false) {
  const dest = resolve(outDir);
  const own = new Set(['README.txt', 'kit-manifest.json', ...[...kit.files.keys()].map((p) => p.split('/')[0])]);
  if (existsSync(dest)) {
    const existing = readdirSync(dest);
    if (existing.length > 0) {
      const foreign = existing.filter((n) => !own.has(n));
      if (foreign.length) fail(`目标目录含非本套件的内容，拒绝写入：${dest}（${foreign.slice(0, 5).join('，')}）`);
      if (!force) fail(`目标目录非空：${dest}（加 --force 覆盖）`);
    }
  }
  for (const [path, f] of kit.files) {
    mkdirSync(dirname(join(dest, path)), { recursive: true });
    writeFileSync(join(dest, path), f.bytes);
  }
  writeFileSync(join(dest, kit.readme.path), kit.readme.bytes);
  writeFileSync(join(dest, 'kit-manifest.json'), `${JSON.stringify(kit.manifest, null, 2)}\n`);
  return dest;
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  try {
    const core = await loadCore();
    const read = (rel) => {
      const p = resolve(REPO_ROOT, rel);
      if (!existsSync(p)) fail(`缺少文件：${rel}`);
      return readFileSync(p);
    };
    const kit = await buildKit(core, read, REPO_ROOT);
    const dest = writeKit(kit, args.out, args.force);
    process.stdout.write(`交接验证包已写入 ${dest}：${kit.files.size} 个文件 + README.txt + kit-manifest.json（core ${kit.manifest.coreVersion}）\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isCliEntry) {
  process.exitCode = await main();
}
