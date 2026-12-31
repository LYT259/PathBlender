// verify-handoff-result.mjs 的行为测试（node:test）。
// 被测脚本本身零依赖；标了「整包联调」的用例需要先用本树 core 生成 kit，
// 缺 @pathblender/core 构建产物时这些用例跳过并说明原因，其余用例照常运行。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  diffImport,
  diffMirrorExpectations,
  diffRobot,
  diffSessions,
  importFacts,
  leafDiffs,
  listFiles,
  loadKit,
  matchOriginal,
  mirrorSamples,
  parseArgs,
  readSession,
  robotFacts,
  samplesDigest,
  sha256Bytes,
  verifyPackage,
  verifyKitFiles,
} from './verify-handoff-result.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'verify-handoff-result.mjs');
const REPO_ROOT = resolve(HERE, '..', '..');

let core = null;
let buildKit = null;
let writeKit = null;
try {
  core = await import('@pathblender/core');
  ({ buildKit, writeKit } = await import('./prepare-handoff-kit.mjs'));
} catch {
  core = null;
}
const NEEDS_CORE = { skip: core ? false : '需要先构建 @pathblender/core（npm run build -w @pathblender/core）' };

const temp = () => mkdtempSync(join(tmpdir(), 'pb-handoff-verify-'));
const cli = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const cliAt = (scriptPath, args) => {
  const r = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const put = (root, rel, data) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- 手工夹具（不依赖 core）--------------------------------------------------
const sample = (t, x, y, heading = 0) => ({ t, x, y, heading, vx: 1, vy: 0.5, omega: 0.1 });
const robot = (over = {}) => ({
  id: 'r1', name: 'Example Auto', teamName: '1261', teamNumber: '1261', alliance: 'blue',
  startDelayS: 0, color: '#1122aa', visible: true, routeId: 'k-1', geometry: { wheelbaseM: 0.6 },
  geometrySource: 'settings.json', moduleLocations: [{ x: 0.3 }], events: [{ name: 'Marker 1', t: 1 }],
  warnings: ['slow zone'], timingSource: 'generated',
  samples: [sample(0, 0, 0), sample(0.02, 1, 0.5, 0.2), sample(0.04, 2, 1, 0.4)],
  ...over,
});
const session = (robots, over = {}) => ({
  app: 'pathblender', version: 1, fieldId: 'rebuilt-2026', savedAt: '2026-01-01T00:00:00.000Z',
  checks: { toleranceS: 0.5, fieldVariant: 'andymark' }, robots, ...over,
});

test('parseArgs: 五种模式互斥，参数校验', () => {
  assert.equal(parseArgs(['--kit', 'k', '--results', 'r']).results, 'r');
  assert.equal(parseArgs(['--kit', 'k', '--package', 'p']).package, 'p');
  assert.equal(parseArgs(['--kit', 'k', '--package', 'p', '--baseline', 'b.pb']).baseline, 'b.pb');
  assert.equal(parseArgs(['--kit', 'k', '--verify-kit']).verifyKit, true);
  assert.equal(parseArgs(['--kit', 'k', '--selftest']).selftest, true);
  const pair = parseArgs(['--baseline', 'a.pb', '--result', 'b.pb', '--ignore', 'checks, originals', '--pose-tolerance', '1e-3', '--full-samples', '--relaxed-originals', '--json']);
  assert.equal(pair.kit, null);
  assert.deepEqual([...pair.ignore], ['checks', 'originals']);
  assert.equal(pair.poseTolerance, 1e-3);
  assert.equal(pair.fullSamples && pair.relaxedOriginals && pair.json, true);
  assert.equal(parseArgs(['--baseline', 'a.pb', '--result', 'b.pb', '--fields', 'handoff']).fields, 'handoff');
  assert.equal(parseArgs(['--kit', 'k', '--selftest']).fields, 'all');
  assert.throws(() => parseArgs([]), /缺少比对模式/);
  assert.throws(() => parseArgs(['--kit', 'k', '--results', 'r', '--selftest']), /一次只能用一种模式/);
  assert.throws(() => parseArgs(['--baseline', 'a.pb']), /--baseline 必须与 --result 成对出现/);
  assert.throws(() => parseArgs(['--kit', 'k', '--baseline', 'a.pb']), /--baseline 必须与 --result 成对出现/);
  assert.throws(() => parseArgs(['--result', 'b.pb']), /必须成对出现/);
  assert.throws(() => parseArgs(['--kit', 'k', '--selftest', '--baseline', 'a.pb']), /--baseline 必须与 --result 成对出现/);
  assert.throws(() => parseArgs(['--results', 'r']), /需要 --kit/);
  assert.throws(() => parseArgs(['--kit', 'k', '--results', 'r', '--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--kit', 'k', '--selftest', '--ignore', 'checks,samples']), /--ignore 只接受/);
  assert.throws(() => parseArgs(['--kit', 'k', '--selftest', '--pose-tolerance', '-1']), /非负数/);
  assert.throws(() => parseArgs(['--kit', 'k', '--results']), /需要一个参数值/);
  assert.throws(() => parseArgs(['--baseline', 'a.pb', '--result', 'b.pb', '--fields', 'some']), /--fields 只接受 all 或 handoff/);
});

test('samplesDigest: 任一采样字段变化都会改变摘要；1e-9 以内视为相同', () => {
  const a = robot().samples;
  assert.equal(samplesDigest(a), samplesDigest(clone(a)));
  assert.notEqual(samplesDigest(a), samplesDigest(a.map((s, i) => (i === 1 ? { ...s, vx: s.vx + 1e-6 } : s))));
  assert.notEqual(samplesDigest(a), samplesDigest(a.map((s, i) => (i === 1 ? { ...s, omega: s.omega + 1e-6 } : s))));
  assert.equal(samplesDigest(a), samplesDigest(a.map((s, i) => (i === 1 ? { ...s, x: s.x + 1e-10 } : s))));
  assert.notEqual(samplesDigest(a), samplesDigest([...a].reverse()));
  assert.notEqual(samplesDigest(a), samplesDigest(a.slice(0, 2)));
  assert.equal(samplesDigest(a).length, 64);
  assert.equal(samplesDigest([]).length, 64);
});

test('mirrorSamples: y→W−y，heading 取反并回绕，vy/omega 取反，x 不变；镜像两次摘要复原', () => {
  const samples = [sample(0, 1, 0.5, 3), sample(0.02, 2, 1, -3)];
  const once = mirrorSamples(samples, 8.07);
  assert.equal(once[0].x, 1);
  assert.ok(Math.abs(once[0].y - 7.57) < 1e-12);
  assert.ok(Math.abs(once[0].heading - (-3)) < 1e-12);
  assert.equal(once[0].vy, -0.5);
  assert.equal(once[0].omega, -0.1);
  assert.equal(once[0].t, 0);
  assert.equal(samples[0].y, 0.5, 'input is not mutated');
  assert.equal(samplesDigest(mirrorSamples(once, 8.07)), samplesDigest(samples));
  // 回绕：π 取反后落在区间外，回绕回 ±π
  const wrap = mirrorSamples([sample(0, 0, 0, Math.PI)], 8.07)[0];
  assert.ok(Math.abs(Math.abs(wrap.heading) - Math.PI) < 1e-12);
});

test('readSession: 严格解析（JSON、app、version、robots）', () => {
  const dir = temp();
  try {
    put(dir, 'ok.pb', JSON.stringify(session([robot()])));
    assert.equal(readSession(join(dir, 'ok.pb')).robots.length, 1);
    put(dir, 'legacy.pb', JSON.stringify({ ...session([robot()]), app: 'ghpathblender' }));
    assert.equal(readSession(join(dir, 'legacy.pb')).app, 'ghpathblender');
    put(dir, 'broken.pb', '{ not json');
    put(dir, 'array.pb', '[1,2]');
    put(dir, 'app.pb', JSON.stringify({ ...session([robot()]), app: 'other' }));
    put(dir, 'version.pb', JSON.stringify({ ...session([robot()]), version: 2 }));
    put(dir, 'robots.pb', JSON.stringify({ ...session([robot()]), robots: 'nope' }));
    assert.throws(() => readSession(join(dir, 'broken.pb')), /不是合法 JSON/);
    assert.throws(() => readSession(join(dir, 'array.pb')), /不是 PathBlender 会话文件/);
    assert.throws(() => readSession(join(dir, 'app.pb')), /不是 PathBlender 会话文件/);
    assert.throws(() => readSession(join(dir, 'version.pb')), /不是 PathBlender 会话文件/);
    assert.throws(() => readSession(join(dir, 'robots.pb')), /不是 PathBlender 会话文件/);
    assert.throws(() => readSession(join(dir, 'missing.pb')), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('robotFacts: 比较投影（缺失字段归一，颜色大小写无关）', () => {
  const f = robotFacts(robot({ color: '#1122AA', teamAlliance: undefined, mirrored: undefined }));
  assert.equal(f.color, '#1122AA');
  assert.equal(f.teamAlliance, 'blue');
  assert.equal(f.mirrored, false);
  assert.equal(f.visible, true);
  assert.equal(f.sampleCount, 3);
  assert.equal(f.durationS, 0.04);
  assert.deepEqual(f.events, ['Marker 1@1']);
  assert.deepEqual(f.warnings, ['slow zone']);
  assert.deepEqual(f.firstPose, { t: 0, x: 0, y: 0, heading: 0 });
  assert.equal(f.lastPose.y, 1);
  assert.equal(f.samplesDigest, samplesDigest(robot().samples));
  assert.equal('samplesDigestMirroredForm' in f, false);
  const g = robotFacts(robot({ mirrored: true }), { widthM: 8.07 });
  assert.equal(typeof g.samplesDigestMirroredForm, 'string');
  assert.equal(g.samplesDigestMirroredForm, samplesDigest(mirrorSamples(robot().samples, 8.07)));
  assert.notEqual(g.samplesDigestMirroredForm, g.samplesDigest);
});

test('diffSessions: savedAt / ui / 未知顶层字段不参与比较，1e-12 级浮点噪声不算差异', () => {
  const base = session([robot()]);
  const same = { ...clone(base), savedAt: '2099-01-01T00:00:00.000Z', ui: { zoom: 2 }, futureField: 1 };
  same.robots[0].samples[1].x += 1e-12;
  assert.deepEqual(diffSessions(base, same), []);
});

test('diffSessions: 每种篡改都落在精确的差分路径上', () => {
  const base = session([robot({ teamNumber: '1261', teamName: '1261' }), robot({ id: 'r2', teamNumber: '225', teamName: '225', startDelayS: 2 })]);
  const paths = (mutate, options = {}) => {
    const t = clone(base);
    mutate(t);
    return diffSessions(base, t, options).map((d) => d.path);
  };
  const cases = [
    ['startDelayS', (t) => { t.robots[1].startDelayS = 0; }, {}, ['robots[225].startDelayS']],
    ['startDelayS 1e-10 级噪声不算', (t) => { t.robots[1].startDelayS += 1e-10; }, {}, []],
    ['visible', (t) => { t.robots[0].visible = false; }, {}, ['robots[1261].visible']],
    ['mirrored', (t) => { t.robots[0].mirrored = true; }, {}, ['robots[1261].mirrored']],
    ['color 大小写无关', (t) => { t.robots[0].color = '#1122AA'; }, {}, []],
    ['color 值变', (t) => { t.robots[0].color = '#ffffff'; }, {}, ['robots[1261].color']],
    ['color 被忽略（两次独立导入之间）', (t) => { t.robots[0].color = '#ffffff'; }, { ignore: new Set(['color']) }, []],
    ['teamAlliance', (t) => { t.robots[0].teamAlliance = 'red'; }, {}, ['robots[1261].teamAlliance']],
    ['events', (t) => { t.robots[0].events[0].t = 1.5; }, {}, ['robots[1261].events']],
    ['gaps', (t) => { t.robots[0].gaps = [{ kind: 'gap', startT: 1, endT: 2 }]; }, {}, ['robots[1261].gaps']],
    ['warnings', (t) => { t.robots[0].warnings.push('x'); }, {}, ['robots[1261].warnings']],
    ['warnings 被忽略', (t) => { t.robots[0].warnings.push('x'); }, { ignore: new Set(['warnings']) }, []],
    ['sampleCount', (t) => { t.robots[0].samples.pop(); }, {}, ['robots[1261].sampleCount', 'robots[1261].durationS', 'robots[1261].lastPose', 'robots[1261].samplesDigest']],
    ['samplesDigest', (t) => { t.robots[0].samples[1].x += 1e-3; }, {}, ['robots[1261].samplesDigest']],
    ['firstPose 容差内（只报摘要）', (t) => { t.robots[0].samples[0].y += 1e-7; }, {}, ['robots[1261].samplesDigest']],
    ['firstPose 容差外', (t) => { t.robots[0].samples[0].y += 1e-5; }, {}, ['robots[1261].firstPose', 'robots[1261].samplesDigest']],
    ['full-samples 点名下标', (t) => { t.robots[0].samples[1].x += 1e-3; }, { fullSamples: true }, ['robots[1261].samplesDigest', 'robots[1261].samples[1].x']],
    ['fieldId', (t) => { t.fieldId = 'other'; }, {}, ['fieldId']],
    ['checks', (t) => { t.checks.toleranceS = 0; }, {}, ['checks']],
    ['checks 被忽略', (t) => { delete t.checks; }, { ignore: new Set(['checks']) }, []],
    ['checks 缺失', (t) => { delete t.checks; }, {}, ['checks']],
    ['robots.count', (t) => { t.robots.pop(); }, {}, ['robots.count', 'robots.order', 'robots[225]']],
    ['顺序调换（按队号配对，只报顺序）', (t) => { t.robots.reverse(); }, {}, ['robots.order']],
    ['队号被改', (t) => { t.robots[1].teamNumber = '999'; }, {}, ['robots.order', 'robots[225]', 'robots[999]']],
    ['多余队伍', (t) => { t.robots.push(robot({ id: 'r3', teamNumber: '3303', teamName: '3303' })); }, {}, ['robots.count', 'robots.order', 'robots[3303]']],
  ];
  for (const [name, mutate, options, expected] of cases) {
    assert.deepEqual(paths(mutate, options), expected, name);
  }
});

// ---- #484：完整比较下的模块坐标、路线库备选、配置库与 profileId -----------------------
/** A robot with a two-alternative route library and a one-entry profile library. */
const libraryRobot = (over = {}) => robot({
  moduleLocations: [{ x: 0.3, y: 0.3 }, { x: -0.3, y: -0.3 }],
  routeOptions: [
    { id: 'k-a', relPath: '1261/A.path', trajectory: { id: 't-a', samples: [sample(0, 1, 1), sample(0.02, 2, 2), sample(0.04, 3, 3)] } },
    { id: 'k-b', relPath: '1261/B.path', trajectory: { id: 't-b', samples: [sample(0, 4, 4), sample(0.02, 5, 5)] } },
  ],
  profileOptions: [{ id: 'k-p', relPath: '1261/settings.json', profile: { name: '1261', massKG: 74.088, holonomic: true, dynamics: { motor: 'kraken', currentLimitA: 60 } } }],
  profileId: 'k-p',
  ...over,
});
/** Reverse the key order of every object, recursively: what another writer's JSON looks like. */
function shuffledKeys(value) {
  if (Array.isArray(value)) return value.map(shuffledKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).reverse().map((k) => [k, shuffledKeys(value[k])]));
  return value;
}

test('robotFacts: 模块坐标、路线备选摘要、配置内容与 profileId 进入投影；缺省语义不变', () => {
  const r = libraryRobot();
  const f = robotFacts(r);
  assert.deepEqual(f.moduleLocations, [{ x: 0.3, y: 0.3 }, { x: -0.3, y: -0.3 }], '坐标整体保留，不再只是数量');
  assert.deepEqual(f.routeOptions.map((o) => [o.id, o.relPath, o.sampleCount]), [['k-a', '1261/A.path', 3], ['k-b', '1261/B.path', 2]]);
  assert.deepEqual(f.routeOptions.map((o) => o.samplesDigest), [samplesDigest(r.routeOptions[0].trajectory.samples), samplesDigest(r.routeOptions[1].trajectory.samples)]);
  assert.deepEqual(f.profileOptions, [{ id: 'k-p', relPath: '1261/settings.json', profile: r.profileOptions[0].profile }], '配置内容随条目保留');
  assert.equal(f.profileId, 'k-p');
  // 缺省语义沿用：模块列表缺失 ≡ 空（旧投影里都是 0 个）；库缺失是 null、不是空库；profileId 缺失是 null
  const bare = robotFacts(robot({ moduleLocations: undefined, routeOptions: undefined, profileOptions: undefined, profileId: undefined }));
  assert.deepEqual(bare.moduleLocations, []);
  assert.equal(bare.routeOptions, null);
  assert.equal(bare.profileOptions, null);
  assert.equal(bare.profileId, null);
  assert.deepEqual(robotFacts(robot({ moduleLocations: [] })).moduleLocations, []);
  assert.deepEqual(robotFacts(robot({ routeOptions: [] })).routeOptions, []);
  assert.deepEqual(robotFacts(robot({ profileOptions: [{ relPath: 'x.json' }] })).profileOptions, [{ id: undefined, relPath: 'x.json', profile: null }]);
  assert.deepEqual(robotFacts(robot({ routeOptions: [{ id: 'k', relPath: 'k.path' }] })).routeOptions, [{
    id: 'k', relPath: 'k.path', sampleCount: 0, samplesDigest: samplesDigest([]),
    trajectory: { geometry: null, geometrySource: null, moduleLocations: [], events: [], gaps: [], warnings: [], timingSource: null, durationS: null, massKG: null, holonomic: null },
  }]);
});

test('importFacts: 全新导入允许的差异不变——随机 id、profileId、槽位色与库内容不比；形状即 kit manifest 的 expect.import 契约', () => {
  const facts = importFacts(libraryRobot());
  // 键与顺序：旧 kit 的 manifest 带的就是这些（robotFacts 的扩展不得漏进来）
  assert.deepEqual(Object.keys(facts), ['teamNumber', 'name', 'teamName', 'startDelayS', 'visible', 'mirrored', 'teamAlliance', 'geometry', 'geometrySource', 'moduleLocations', 'events', 'gaps', 'warnings', 'timingSource', 'sequence', 'routeOptions', 'profileOptions', 'sampleCount', 'durationS', 'firstPose', 'lastPose', 'samplesDigest']);
  assert.equal(facts.moduleLocations, 2, '模块仍只比数量');
  assert.deepEqual(facts.routeOptions, [{ relPath: '1261/A.path', sampleCount: 3 }, { relPath: '1261/B.path', sampleCount: 2 }]);
  assert.deepEqual(facts.profileOptions, [{ relPath: '1261/settings.json' }]);
  assert.equal(JSON.stringify(facts.routeOptions).includes('Digest'), false);
  assert.equal(JSON.stringify(facts.profileOptions).includes('massKG'), false);
  assert.equal('profileId' in facts, false);
  // 设备重新生成全部 id、槽位色不同：导入事实不变
  const reId = clone(libraryRobot());
  reId.id = 'dev-1'; reId.routeId = 'dev-2'; reId.color = '#FFFFFF'; reId.profileId = 'dev-3';
  reId.routeOptions.forEach((o, i) => { o.id = `dev-r${i}`; o.trajectory.id = `dev-t${i}`; });
  reId.profileOptions[0].id = 'dev-4';
  assert.deepEqual(importFacts(reId), facts);
  // 库内容（#484 的四类）不在导入范围：同一批输入由设备核心解析，内容由完整比较负责
  const content = clone(reId);
  content.routeOptions[1].trajectory.samples[1].x += 0.2;
  content.profileOptions[0].profile.massKG += 10;
  content.moduleLocations[0].y += 0.1;
  assert.deepEqual(importFacts(content), facts);
  // 数量与路径仍要比
  const shrunk = clone(reId);
  shrunk.moduleLocations.pop();
  shrunk.routeOptions.pop();
  shrunk.routeOptions[0].trajectory.samples.pop();
  shrunk.routeOptions[0].relPath = 'elsewhere/A.path';
  shrunk.profileOptions = [];
  assert.equal(importFacts(shrunk).moduleLocations, 1);
  assert.deepEqual(importFacts(shrunk).routeOptions, [{ relPath: 'elsewhere/A.path', sampleCount: 2 }]);
  assert.deepEqual(importFacts(shrunk).profileOptions, []);
});

test('diffSessions: #484 四类静默变化各自落在精确字段路径；备选采样默认报摘要，--full-samples 点名下标', () => {
  const base = session([libraryRobot()]);
  const diffs = (mutate, options = {}) => { const t = clone(base); mutate(t); return diffSessions(base, t, options); };
  const paths = (mutate, options) => diffs(mutate, options).map((d) => d.path);
  // 1. 模块坐标（米，用位姿容差）
  assert.deepEqual(paths((t) => { t.robots[0].moduleLocations[0].y += 0.10; }), ['robots[1261].moduleLocations[0].y']);
  assert.deepEqual(paths((t) => { t.robots[0].moduleLocations[1].x -= 0.01; }), ['robots[1261].moduleLocations[1].x']);
  const [module] = diffs((t) => { t.robots[0].moduleLocations[0].y += 0.10; });
  assert.equal(module.path, 'robots[1261].moduleLocations[0].y');
  assert.equal(module.baseline, 0.3);
  assert.ok(Math.abs(module.result - 0.4) < 1e-12);
  // 2. 备用路线采样：默认只报该备选的摘要；--full-samples 追加采样下标（与活动轨迹同一口径）
  const alternate = (t) => { t.robots[0].routeOptions[1].trajectory.samples[0].x += 0.20; };
  assert.deepEqual(paths(alternate), ['robots[1261].routeOptions[1].trajectory.samplesDigest']);
  assert.deepEqual(paths(alternate, { fullSamples: true }), ['robots[1261].routeOptions[1].trajectory.samplesDigest', 'robots[1261].routeOptions[1].trajectory.samples[0].x']);
  const full = diffs(alternate, { fullSamples: true });
  assert.deepEqual([full[1].baseline, full[1].result], [4, 4.2]);
  assert.deepEqual(paths(alternate, { fullSamples: true, ignore: new Set(['warnings', 'color', 'checks']) }), ['robots[1261].routeOptions[1].trajectory.samplesDigest', 'robots[1261].routeOptions[1].trajectory.samples[0].x'], '显式 ignore 选项不遮蔽');
  // 3. 配置内容（身份，精确比较）
  assert.deepEqual(paths((t) => { t.robots[0].profileOptions[0].profile.massKG += 10; }), ['robots[1261].profileOptions[0].profile.massKG']);
  assert.deepEqual(paths((t) => { t.robots[0].profileOptions[0].profile.dynamics.currentLimitA = 40; }), ['robots[1261].profileOptions[0].profile.dynamics.currentLimitA']);
  assert.deepEqual(paths((t) => { delete t.robots[0].profileOptions[0].profile.holonomic; }), ['robots[1261].profileOptions[0].profile.holonomic']);
  // 4. 配置身份
  assert.deepEqual(paths((t) => { t.robots[0].profileId = 'missing'; }), ['robots[1261].profileId']);
  assert.deepEqual(diffs((t) => { t.robots[0].profileId = 'missing'; })[0], { path: 'robots[1261].profileId', baseline: 'k-p', result: 'missing' });
  assert.deepEqual(paths((t) => { delete t.robots[0].profileId; }), ['robots[1261].profileId']);
  assert.deepEqual(paths((t) => { t.robots[0].profileId = 'k-p'; }), []);
  // 四处同时改：四条路径，顺序按投影键序
  assert.deepEqual(paths((t) => {
    t.robots[0].moduleLocations[0].y += 0.10;
    alternate(t);
    t.robots[0].profileOptions[0].profile.massKG += 10;
    t.robots[0].profileId = 'missing';
  }), ['robots[1261].moduleLocations[0].y', 'robots[1261].routeOptions[1].trajectory.samplesDigest', 'robots[1261].profileOptions[0].profile.massKG', 'robots[1261].profileId']);
  // 输出有界：一条备选 60 个采样全变 → 摘要 + 20 个下标 + 省略行，不刷屏
  const many = Array.from({ length: 60 }, (_, i) => sample(i * 0.02, i, 0));
  const wide = session([robot({ routeOptions: [{ id: 'k', relPath: 'k.path', trajectory: { samples: many } }] })]);
  const moved = clone(wide);
  moved.robots[0].routeOptions[0].trajectory.samples.forEach((s) => { s.x += 1; });
  const listed = diffSessions(wide, moved, { fullSamples: true });
  assert.equal(listed.length, 22);
  assert.deepEqual(listed.slice(0, 2).map((d) => d.path), ['robots[1261].routeOptions[0].trajectory.samplesDigest', 'robots[1261].routeOptions[0].trajectory.samples[0].x']);
  assert.deepEqual(listed[20], { path: 'robots[1261].routeOptions[0].trajectory.samples[19].x', baseline: 19, result: 20 });
  assert.deepEqual(listed[21], { path: 'robots[1261].routeOptions[0].trajectory.samples', baseline: '…', result: '（超过 20 处差异，后续省略）' });
  // 恰好 20 个变化全部列出、不加省略行；第 21 个才触发省略行
  const movedBy = (count) => { const t = clone(wide); t.robots[0].routeOptions[0].trajectory.samples.slice(0, count).forEach((s) => { s.x += 1; }); return t; };
  assert.equal(diffSessions(wide, movedBy(20), { fullSamples: true }).length, 21);
  assert.equal(diffSessions(wide, movedBy(21), { fullSamples: true }).length, 22);
  assert.equal(diffSessions(wide, movedBy(19), { fullSamples: true }).at(-1).path, 'robots[1261].routeOptions[0].trajectory.samples[18].x');
  // #486：活动轨迹同一口径——恰好 20 个变化采样不再多打一行不实的省略提示（首末位姿里 firstPose 随之变化）
  const activeBase = session([robot({ samples: many })]);
  const activeMovedBy = (count) => { const t = clone(activeBase); t.robots[0].samples.slice(0, count).forEach((s) => { s.x += 1; }); return t; };
  for (const [count, length] of [[19, 21], [20, 22], [21, 23]]) {
    const d = diffSessions(activeBase, activeMovedBy(count), { fullSamples: true });
    assert.equal(d.length, length, `${count} changed samples`);
    assert.equal(d.filter((x) => /后续省略/.test(String(x.result))).length, count > 20 ? 1 : 0, `${count} changed samples: omitted line only when something is really left out`);
  }
});

test('diffSessions: 同一会话另存不误报——键顺序、重建的 id、savedAt、容差内噪声、模块缺失≡空；结构变化报在集合上', () => {
  const base = session([libraryRobot()]);
  const same = (mutate, options) => { const t = clone(base); mutate(t); return diffSessions(base, t, options); };
  const pathList = (mutate, options) => same(mutate, options).map((d) => d.path);
  assert.deepEqual(same((t) => { t.robots[0] = shuffledKeys(t.robots[0]); }), [], '键顺序（模块、配置、路线库、机器人各层）');
  assert.deepEqual(same((t) => { const r = t.robots[0]; r.id = 'minted-on-load'; r.routeOptions[0].trajectory.id = 'minted'; t.savedAt = '2099-01-01T00:00:00.000Z'; t.ui = { x: 1 }; }), [], '旧文件缺 id 时加载层补发、savedAt / ui 变化');
  assert.deepEqual(same((t) => { t.robots[0].moduleLocations[0].y += 1e-9; }), [], '模块坐标 1e-9 噪声在位姿容差内');
  assert.deepEqual(pathList((t) => { t.robots[0].moduleLocations[0].y += 1e-9; }, { poseTolerance: 0 }), ['robots[1261].moduleLocations[0].y'], '--pose-tolerance 0 时如实报出');
  assert.deepEqual(same((t) => { delete t.robots[0].moduleLocations; }), [{ path: 'robots[1261].moduleLocations', baseline: 2, result: 0 }], '模块坐标整表丢失仍报在集合上');
  assert.deepEqual(same((t) => { t.robots[0].moduleLocations = []; }), [{ path: 'robots[1261].moduleLocations', baseline: 2, result: 0 }]);
  // 没有模块的机器人：字段缺失与空列表是同一回事（沿用旧投影“都是 0 个”的语义）
  const none = session([libraryRobot({ moduleLocations: undefined })]);
  const empty = clone(none);
  empty.robots[0].moduleLocations = [];
  assert.deepEqual(diffSessions(none, empty), [], '模块列表缺失 ≡ 空');
  assert.deepEqual(diffSessions(empty, none), []);
  assert.deepEqual(pathList((t) => { t.robots[0].mirrored = true; }), ['robots[1261].mirrored'], '镜像只翻标志：存储的模块坐标与路线库是源数据，不产生别的差异');
  // 多出或少掉成员：报在集合上并给出数量 / 条目，不逐项罗列
  assert.deepEqual(same((t) => { t.robots[0].moduleLocations.pop(); t.robots[0].routeOptions.pop(); t.robots[0].profileOptions.push({ id: 'k-q', relPath: 'q.json', profile: { name: 'q' } }); }), [
    { path: 'robots[1261].moduleLocations', baseline: 2, result: 1 },
    { path: 'robots[1261].routeOptions', baseline: ['k-a', 'k-b'], result: ['k-a'] },
    { path: 'robots[1261].profileOptions', baseline: ['k-p'], result: ['k-p', 'k-q'] },
  ]);
  assert.deepEqual(same((t) => { delete t.robots[0].routeOptions; }), [{ path: 'robots[1261].routeOptions', baseline: ['k-a', 'k-b'], result: null }], '路线库丢了');
  assert.deepEqual(same((t) => { t.robots[0].routeOptions = []; }), [{ path: 'robots[1261].routeOptions', baseline: ['k-a', 'k-b'], result: [] }], '空库 ≠ 丢库');
  assert.deepEqual(same((t) => { delete t.robots[0].profileOptions; }), [{ path: 'robots[1261].profileOptions', baseline: ['k-p'], result: null }], '配置库丢了');
  // 身份字段
  assert.deepEqual(pathList((t) => { t.robots[0].routeOptions[1].id = 'rebound'; }), ['robots[1261].routeOptions[1].id']);
  assert.deepEqual(pathList((t) => { t.robots[0].routeOptions[1].relPath = 'elsewhere/B.path'; }), ['robots[1261].routeOptions[1].relPath']);
  assert.deepEqual(pathList((t) => { t.robots[0].routeOptions[1].trajectory.samples.pop(); }), ['robots[1261].routeOptions[1].sampleCount', 'robots[1261].routeOptions[1].trajectory.samplesDigest']);
  assert.deepEqual(pathList((t) => { t.robots[0].profileOptions[0].id = 'rebound'; }), ['robots[1261].profileOptions[0].id']);
  assert.deepEqual(pathList((t) => { t.robots[0].profileOptions[0].relPath = 'elsewhere/settings.json'; }), ['robots[1261].profileOptions[0].relPath']);
});

test('diffSessions: #455 提示只认“仅采样表示变化”——镜像队同时改了模块坐标或备选路线时不再给提示', () => {
  const widthM = 8.07;
  const mirrored = libraryRobot({ teamNumber: '0001', mirrored: true });
  const base = session([mirrored]);
  const bake = (t) => { t.robots[0].samples = mirrorSamples(t.robots[0].samples, widthM); };
  const only = clone(base); bake(only);
  const d1 = diffSessions(base, only);
  assert.deepEqual(d1.map((d) => d.path), ['robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
  assert.ok(d1.every((d) => d.hint && /#455/.test(d.hint)));
  const plusModule = clone(only); plusModule.robots[0].moduleLocations[0].y += 0.1;
  const d2 = diffSessions(base, plusModule);
  assert.deepEqual(d2.map((d) => d.path), ['robots[0001].moduleLocations[0].y', 'robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
  assert.ok(d2.every((d) => d.hint === undefined), '夹带模块坐标变化：不是“其余字段一致”');
  const plusRoute = clone(only); plusRoute.robots[0].routeOptions[1].trajectory.samples[0].x += 0.2;
  const d3 = diffSessions(base, plusRoute);
  assert.deepEqual(d3.map((d) => d.path), ['robots[0001].routeOptions[1].trajectory.samplesDigest', 'robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
  assert.ok(d3.every((d) => d.hint === undefined), '夹带备选路线变化：同样不给提示');
});

test('leafDiffs: 逐叶差分——数组按下标、对象按键（与键顺序无关）、数值容差、长度变化报在集合上、超过 20 处省略', () => {
  assert.deepEqual(leafDiffs([{ x: 1, y: 2 }], [{ y: 2, x: 1 }], 'p'), []);
  assert.deepEqual(leafDiffs({ a: 1, b: { c: 1 } }, { b: { c: 1 }, a: 1 }, 'p'), []);
  assert.deepEqual(leafDiffs([{ x: 1 }], [{ x: 1.000000001 }], 'p', { tol: 1e-6 }), []);
  assert.deepEqual(leafDiffs([{ x: 1 }], [{ x: 1.000000001 }], 'p'), [{ path: 'p[0].x', baseline: 1, result: 1.000000001 }], '默认精确');
  assert.deepEqual(leafDiffs([1, 2], [1, 2, 3], 'p'), [{ path: 'p', baseline: 2, result: 3 }]);
  assert.deepEqual(leafDiffs({ a: 1 }, { a: 1, b: 2 }, 'p'), [{ path: 'p.b', baseline: null, result: 2 }], '多出的键');
  assert.deepEqual(leafDiffs({ a: 1, b: 'x' }, { a: 1 }, 'p'), [{ path: 'p.b', baseline: 'x', result: null }], '丢掉的键');
  assert.deepEqual(leafDiffs({ a: { c: 1 } }, { a: null }, 'p'), [{ path: 'p.a', baseline: { c: 1 }, result: null }], '一侧为空：整体报一次');
  assert.deepEqual(leafDiffs(null, null, 'p'), []);
  assert.deepEqual(leafDiffs(null, undefined, 'p'), []);
  assert.deepEqual(leafDiffs('k-p', 'missing', 'p'), [{ path: 'p', baseline: 'k-p', result: 'missing' }]);
  const many = leafDiffs(Array.from({ length: 30 }, (_, i) => ({ v: i })), Array.from({ length: 30 }, (_, i) => ({ v: i + 1 })), 'p');
  assert.equal(many.length, 21);
  assert.deepEqual(many[19], { path: 'p[19].v', baseline: 19, result: 20 });
  assert.equal(many[20].path, 'p');
  assert.equal(many[20].result, '（超过 20 处差异，后续省略）');
  // 恰好 20 处：全部列出，不加省略行
  assert.equal(leafDiffs(Array.from({ length: 20 }, () => 0), Array.from({ length: 20 }, (_, i) => i + 1), 'p').length, 20);
  assert.deepEqual(leafDiffs(Array.from({ length: 30 }, () => 0), Array.from({ length: 30 }, (_, i) => i + 1), 'p', { limit: 3 }).at(-1), { path: 'p', baseline: '…', result: '（超过 3 处差异，后续省略）' });
});

test('CLI --baseline+--result: #484 四类变化默认完整模式与 --full-samples 都退出 1；--fields handoff 与显式 --ignore 的边界', () => {
  const dir = temp();
  try {
    const base = session([libraryRobot()]);
    const t = clone(base);
    const r = t.robots[0];
    r.moduleLocations[0].y += 0.10;
    r.routeOptions[1].trajectory.samples[0].x += 0.20;
    r.profileOptions[0].profile.massKG += 10;
    r.profileId = 'missing';
    put(dir, 'a.pb', JSON.stringify(base));
    put(dir, 'b.pb', JSON.stringify(t));
    const FOUR = ['robots[1261].moduleLocations[0].y', 'robots[1261].routeOptions[1].trajectory.samplesDigest', 'robots[1261].profileOptions[0].profile.massKG', 'robots[1261].profileId'];
    // 默认完整模式（不带 --full-samples）
    const full = cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'b.pb'), '--json');
    assert.equal(full.code, 1, full.out);
    assert.deepEqual(JSON.parse(full.out).differences.map((d) => d.path), FOUR);
    assert.equal(JSON.parse(full.out).summary.differences, 4);
    // 显式 ignore 选项都不遮蔽这四类
    const ignored = cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'b.pb'), '--ignore', 'checks,warnings,originals,color', '--json');
    assert.equal(ignored.code, 1);
    assert.deepEqual(JSON.parse(ignored.out).differences.map((d) => d.path), FOUR);
    // --full-samples：备选采样点名下标；文本模式逐字段给出基线与结果
    const text = cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'b.pb'), '--full-samples');
    assert.equal(text.code, 1);
    assert.deepEqual(JSON.parse(cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'b.pb'), '--full-samples', '--json').out).differences.map((d) => d.path), [FOUR[0], FOUR[1], 'robots[1261].routeOptions[1].trajectory.samples[0].x', FOUR[2], FOUR[3]]);
    assert.match(text.out, /^差异  \[session\] .*b\.pb\n        robots\[1261\]\.moduleLocations\[0\]\.y\n          基线：0\.3\n          结果：0\.4\n/m);
    assert.match(text.out, /robots\[1261\]\.routeOptions\[1\]\.trajectory\.samples\[0\]\.x\n          基线：4\n          结果：4\.2\n/);
    assert.match(text.out, /robots\[1261\]\.profileOptions\[0\]\.profile\.massKG\n          基线：74\.088\n          结果：84\.088\n/);
    assert.match(text.out, /robots\[1261\]\.profileId\n          基线："k-p"\n          结果："missing"\n/);
    assert.match(text.out, /存在差异：核对 1 项，差异 5 处/);
    // --fields handoff：旧版本另存可能丢掉或重建的库、坐标与 profileId 不比
    const handoff = cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'b.pb'), '--fields', 'handoff', '--json');
    assert.equal(handoff.code, 0, handoff.out);
    assert.deepEqual(JSON.parse(handoff.out).differences, []);
    const t2 = clone(t);
    t2.robots[0].startDelayS = 1;
    put(dir, 'c.pb', JSON.stringify(t2));
    const still = cli('--baseline', join(dir, 'a.pb'), '--result', join(dir, 'c.pb'), '--fields', 'handoff');
    assert.equal(still.code, 1);
    assert.deepEqual([...still.out.matchAll(/^        (robots\[\S+)/gm)].map((m) => m[1]), ['robots[1261].startDelayS']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('diffRobot: #455 特征（仅镜像队采样表示变化）给出提示；夹带其他字段变化则不给', () => {
  const mirrored = robot({ teamNumber: '0001', mirrored: true, samples: [sample(0, 1, 0.5, 3), sample(0.02, 2, 1, -3)] });
  const baked = { ...clone(mirrored), samples: mirrorSamples(mirrored.samples, 8.07) };
  const d1 = diffRobot(robotFacts(mirrored), robotFacts(baked), 'robots[0001]');
  assert.deepEqual(d1.map((d) => d.path), ['robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
  assert.ok(d1.every((d) => d.hint && /#455/.test(d.hint)));
  const bakedPlus = { ...clone(baked), visible: false };
  const d2 = diffRobot(robotFacts(mirrored), robotFacts(bakedPlus), 'robots[0001]');
  assert.deepEqual(d2.map((d) => d.path), ['robots[0001].visible', 'robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
  assert.ok(d2.every((d) => d.hint === undefined));
  // 非镜像队只改采样：只报摘要，无提示
  const plain = robot({ teamNumber: '0002' });
  const d3 = diffRobot(robotFacts(plain), robotFacts({ ...clone(plain), samples: plain.samples.map((s) => ({ ...s, x: s.x + 1 })) }), 'robots[0002]');
  assert.deepEqual(d3.map((d) => d.path), ['robots[0002].firstPose', 'robots[0002].lastPose', 'robots[0002].samplesDigest']);
});

test('listFiles / loadKit / verifyKitFiles / matchOriginal', () => {
  const dir = temp();
  try {
    put(dir, 'kit/session/a.pb', '1');
    put(dir, 'kit/inputs/225/b.traj', '{}');
    put(dir, 'kit/inputs/1261/c.auto', '{}');
    put(dir, 'kit/README.txt', 'x');
    assert.deepEqual(listFiles(join(dir, 'kit')), ['README.txt', 'inputs/1261/c.auto', 'inputs/225/b.traj', 'session/a.pb'], 'sorted, POSIX separators');
    const file = (path, bytes) => ({ path, bytes: Buffer.byteLength(bytes), sha256: sha256Bytes(Buffer.from(bytes)) });
    const manifest = {
      kind: 'pathblender-handoff-kit', kitVersion: 1, files: [file('inputs/225/b.traj', '{}'), file('inputs/1261/c.auto', '{}'), file('session/a.pb', '1')],
      teams: [{ teamNumber: '225', files: [{ ...file('inputs/225/b.traj', '{}'), basename: 'b.traj' }] }], expect: {}, mirror: {},
    };
    put(dir, 'kit/kit-manifest.json', JSON.stringify(manifest));
    assert.equal(loadKit(join(dir, 'kit')).kind, 'pathblender-handoff-kit');
    const ok = verifyKitFiles(join(dir, 'kit'), manifest);
    assert.equal(ok.ok, true);
    assert.equal(ok.files, 3, 'README.txt and the manifest itself are not judged');
    // 篡改 → size + sha256 各一条；多余文件 → unexpected
    put(dir, 'kit/inputs/225/b.traj', '{ }');
    put(dir, 'kit/session/zz.txt', 'x');
    const bad = verifyKitFiles(join(dir, 'kit'), manifest);
    assert.equal(bad.ok, false);
    assert.equal(bad.problems.length, 3);
    assert.equal(bad.problems[0], 'size inputs/225/b.traj: disk 3, manifest 2');
    assert.match(bad.problems[1], /^sha256 inputs\/225\/b\.traj: disk [0-9a-f]{64}, manifest [0-9a-f]{64}$/);
    assert.equal(bad.problems[2], 'unexpected session/zz.txt');
    // 删除 → missing
    rmSync(join(dir, 'kit/inputs/1261/c.auto'));
    const missing = verifyKitFiles(join(dir, 'kit'), manifest);
    assert.deepEqual(missing.problems.slice(2), ['missing inputs/1261/c.auto', 'unexpected session/zz.txt']);
    // 同名同大小、内容不同 → 只有 sha256 报出
    put(dir, 'kit/inputs/1261/c.auto', '[]');
    const sameSize = verifyKitFiles(join(dir, 'kit'), manifest);
    assert.equal(sameSize.problems.length, 4, 'size + sha256 for b.traj, sha256 only for c.auto, unexpected zz.txt');
    assert.equal(sameSize.problems.filter((p) => p.startsWith('sha256 inputs/1261/c.auto')).length, 1);
    assert.equal(sameSize.problems.some((p) => p.startsWith('size inputs/1261/c.auto')), false);
    // matchOriginal：按 sha256 + 文件名匹配
    const m = manifest;
    assert.equal(matchOriginal(m, '225', 'x/b.traj', sha256Bytes(Buffer.from('{}')))?.path, 'inputs/225/b.traj');
    assert.equal(matchOriginal(m, '225', 'other.traj', sha256Bytes(Buffer.from('{}'))), null, 'same bytes, other name');
    assert.equal(matchOriginal(m, '1261', 'b.traj', sha256Bytes(Buffer.from('{}'))), null, 'other team');
    assert.equal(matchOriginal(m, '9999', 'b.traj', sha256Bytes(Buffer.from('{}'))), null, 'unknown team');
    // loadKit 的形状校验
    assert.throws(() => loadKit(join(dir, 'nope')), /kit-manifest.json 不存在/);
    put(dir, 'bad/kit-manifest.json', '{');
    assert.throws(() => loadKit(join(dir, 'bad')), /不是合法 JSON/);
    put(dir, 'empty/kit-manifest.json', '{}');
    assert.throws(() => loadKit(join(dir, 'empty')), /不是 prepare-handoff-kit\.mjs 生成/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('diffMirrorExpectations: 源坐标或已烘焙镜像两种表示都接受，标志与样本数必须精确一致', () => {
  const widthM = 8.07;
  const source = robot({ teamNumber: '0001', mirrored: true, samples: [sample(0, 1, 0.5, 0.3), sample(0.02, 2, 1, 0.4)] });
  const other = robot({ id: 'r2', teamNumber: '0002', samples: [sample(0, 3, 2), sample(0.02, 4, 2)] });
  const f = robotFacts(source, { widthM });
  const manifest = {
    field: { widthM },
    mirror: {
      expect: {
        robots: [
          { teamNumber: '0001', mirrored: true, visible: true, sampleCount: 2, firstPose: f.firstPose, lastPose: f.lastPose, samplesDigest: f.samplesDigest, samplesDigestMirroredForm: f.samplesDigestMirroredForm },
          robotFacts(other),
        ],
      },
    },
  };
  const pathsOf = (file) => diffMirrorExpectations(manifest, file).map((d) => d.path);
  assert.deepEqual(pathsOf(session([source, other])), [], 'source form');
  const baked = { ...clone(source), samples: mirrorSamples(source.samples, widthM) };
  assert.deepEqual(pathsOf(session([baked, other])), [], 'baked form');
  const flagOff = session([{ ...clone(baked), mirrored: false }, other]);
  assert.deepEqual(pathsOf(flagOff), ['robots[0001].mirrored']);
  const hidden = session([{ ...clone(source), visible: false }, other]);
  assert.deepEqual(pathsOf(hidden), ['robots[0001].visible']);
  const shortened = session([{ ...clone(source), samples: source.samples.slice(0, 1) }, other]);
  assert.deepEqual(pathsOf(shortened), ['robots[0001].sampleCount', 'robots[0001].samplesDigest']);
  const moved = session([source, { ...clone(other), samples: other.samples.map((s, i) => (i === 0 ? { ...s, x: s.x + 1 } : s)) }]);
  assert.deepEqual(pathsOf(moved), ['robots[0002].samplesDigest']);
  assert.deepEqual(pathsOf(session([source])), ['robots.count', 'robots[0002]']);
});

test('verifyPackage: 整包/各队/原始文件三层，篡改原件或缺少成员都报精确路径；--relaxed-originals 把缺件降为警告', () => {
  const dir = temp();
  try {
    const base = session([robot({ teamNumber: '1261' }), robot({ id: 'r2', teamNumber: '225', teamName: '225', startDelayS: 2 })]);
    const baselinePath = join(dir, 'baseline.pb');
    put(dir, 'baseline.pb', jsonText(base));
    const input = (path, text) => ({ path, basename: path.split('/').at(-1), sha256: sha256Bytes(Buffer.from(text)), bytes: Buffer.byteLength(text) });
    const manifest = {
      kind: 'pathblender-handoff-kit', kitVersion: 1, files: [], expect: {}, mirror: {}, field: { widthM: 8.07 },
      teams: [
        { teamNumber: '1261', files: [input('inputs/1261/deploy/pathplanner/autos/a.auto', '{}')] },
        { teamNumber: '225', files: [input('inputs/225/b.traj', '{}')] },
      ],
    };
    const pkg = join(dir, 'pkg');
    const build = () => {
      rmSync(pkg, { recursive: true, force: true });
      put(pkg, '完整方案.pb', jsonText({ ...clone(base), savedAt: '2026-12-31T00:00:00.000Z' }));
      for (const team of ['1261', '225']) {
        put(pkg, `各队方案/${team}.pb`, jsonText({ ...clone(base), savedAt: '2026-12-31T00:00:00.000Z', robots: base.robots.filter((r) => r.teamNumber === team) }));
      }
      put(pkg, '原始导入文件/1261/deploy/pathplanner/autos/a.auto', '{}');
      put(pkg, '原始导入文件/225/b.traj', '{}');
    };
    const failing = (out) => out.checks.filter((c) => !c.ok).map((c) => [c.id, c.differences.map((d) => d.path)]);
    build();
    const good = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(good), []);
    assert.deepEqual(good.checks.map((c) => c.id), ['完整方案.pb', '各队方案/1261.pb', '各队方案/225.pb', '原始导入文件/1261/', '原始导入文件/225/']);
    assert.deepEqual([good.checks[3].matched, good.checks[3].expected], [1, 1]);
    assert.deepEqual(good.members, [{ name: 'README.md', bytes: null }, { name: '路线总览.png', bytes: null }]);
    assert.deepEqual(good.video, []);
    put(pkg, 'README.md', '# 方案包\n');
    put(pkg, '回放.webm', Buffer.alloc(2048, 1));
    const withMembers = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(withMembers.members[0], { name: 'README.md', bytes: Buffer.byteLength('# 方案包\n') });
    assert.deepEqual(withMembers.video, [{ name: '回放.webm', bytes: 2048 }]);
    assert.equal(withMembers.checks.every((c) => c.ok), true, 'non-.pb members are recorded, never judged');

    // 原件字节被改：只报一次（不会再报“未包含”）
    put(pkg, '原始导入文件/225/b.traj', '{ "x": 1 }');
    let out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['原始导入文件/225/', ['原始导入文件/225/b.traj']]]);
    assert.equal(out.checks.at(-1).differences[0].result, `sha256 ${sha256Bytes(Buffer.from('{ "x": 1 }')).slice(0, 16)}… matches no kit input`);
    // --relaxed-originals 不放过字节变化
    out = verifyPackage(manifest, pkg, baselinePath, { relaxedOriginals: true });
    assert.deepEqual(failing(out), [['原始导入文件/225/', ['原始导入文件/225/b.traj']]]);

    // 原件缺失：失败；--relaxed-originals 降为警告；--ignore originals 不核对
    build();
    rmSync(join(pkg, '原始导入文件/225/b.traj'));
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['原始导入文件/225/', ['原始导入文件/225/…/b.traj']]]);
    out = verifyPackage(manifest, pkg, baselinePath, { relaxedOriginals: true });
    assert.deepEqual(failing(out), []);
    assert.equal(out.checks.at(-1).warnings.length, 1);
    out = verifyPackage(manifest, pkg, baselinePath, { ignore: new Set(['originals']) });
    assert.deepEqual(out.checks.map((c) => c.id), ['完整方案.pb', '各队方案/1261.pb', '各队方案/225.pb']);

    // 多出来的文件也按路径报出
    build();
    put(pkg, '原始导入文件/225/extra.txt', 'x');
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['原始导入文件/225/', ['原始导入文件/225/extra.txt']]]);

    // 各队文件缺失 / 不是单队 / 整包读不出来
    build();
    rmSync(join(pkg, '各队方案/225.pb'));
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['各队方案/225.pb', ['各队方案/225.pb']]]);
    assert.equal(out.checks[2].differences[0].result, 'missing');
    build();
    put(pkg, '各队方案/225.pb', jsonText({ ...clone(base), robots: base.robots }));
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out).map(([id]) => id), ['各队方案/225.pb']);
    assert.equal(out.checks[2].differences[0].path, '各队方案/225.pb.robots.count');
    assert.ok(out.checks[2].differences.some((d) => d.path === '各队方案/225.pb.robots[0].teamNumber'), 'the single team file must hold that team');
    build();
    put(pkg, '各队方案/225.pb', jsonText({ ...clone(base), checks: { toleranceS: 9, fieldVariant: 'andymark' }, robots: [base.robots[1]] }));
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['各队方案/225.pb', ['各队方案/225.pb.checks']]]);
    build();
    put(pkg, '完整方案.pb', 'not a session');
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.deepEqual(failing(out), [['完整方案.pb', ['完整方案.pb']]]);
    build();
    rmSync(join(pkg, '完整方案.pb'));
    out = verifyPackage(manifest, pkg, baselinePath);
    assert.equal(out.checks[0].differences[0].result, 'missing');
    assert.equal(out.checks[1].ok, true, 'the per-team files are still compared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 整包联调（需要 core 生成 kit）---------------------------------------------
let kitPromise = null;
const kitDir = () => {
  kitPromise ??= (async () => {
    const dir = temp();
    const built = await buildKit(core, (rel) => readFileSync(resolve(REPO_ROOT, rel)), REPO_ROOT);
    writeKit(built, dir);
    return dir;
  })();
  return kitPromise;
};
const RESAVED = '2026-12-31T10:00:00.000Z';
const LENIENT = 'mirror/mirrored.pb ↔ kit 期望（镜像标志、队伍、样本数）';
const STRICT = 'mirror/mirrored.pb ↔ kit 参考 session/mirror-reference.pb（交接字段）';

/** What a device does to ids and slot colors on a fresh import: new random ids, colors by import order. */
function deviceIds(file) {
  let n = 0;
  const id = () => `dev-${Math.floor(Math.random() * 1e9)}-${(n += 1)}`;
  for (const r of file.robots) {
    r.id = id();
    const routeMap = new Map();
    for (const o of r.routeOptions ?? []) {
      const next = id();
      if (o.id) routeMap.set(o.id, next);
      o.id = next;
      if (o.trajectory?.id) o.trajectory.id = next;
    }
    if (r.routeId) r.routeId = routeMap.get(r.routeId) ?? id();
    if (Array.isArray(r.sequence?.segments)) {
      for (const s of r.sequence.segments) {
        if (s.id) s.id = id();
        if (s.routeId) s.routeId = routeMap.get(s.routeId) ?? id();
      }
    }
    const profileMap = new Map();
    for (const o of r.profileOptions ?? []) {
      const next = id();
      if (o.id) profileMap.set(o.id, next);
      o.id = next;
    }
    if (r.profileId) r.profileId = profileMap.get(r.profileId) ?? id();
  }
  return file;
}

/** A results directory as a real run would leave it: reopened sessions re-saved, the on-device
 *  import re-saved, the mirrored pair, and an unpacked package exported from the fresh import. */
function simulateResults(kit) {
  const res = temp();
  const load = (src) => JSON.parse(readFileSync(join(kit, 'session', src), 'utf8'));
  const resave = (src, mutate) => {
    const f = load(src);
    f.savedAt = RESAVED;
    if (mutate) mutate(f);
    return jsonText(f);
  };
  put(res, 'session/legacy-no-checks.pb', resave('legacy-no-checks.pb', (f) => { f.checks = { toleranceS: 0, fieldVariant: 'welded' }; }));
  put(res, 'session/current-with-checks.pb', resave('current-with-checks.pb'));
  put(res, 'mirror/mirrored.pb', resave('mirror-reference.pb'));
  // fresh import: same facts, but the app minted its own ids (slot colors equal here: same order)
  const fresh = deviceIds(load('current-with-checks.pb'));
  fresh.savedAt = RESAVED;
  put(res, 'session/fresh-import.pb', jsonText(fresh));
  put(res, 'package/完整方案.pb', jsonText({ ...clone(fresh), savedAt: '2026-12-31T10:05:00.000Z' }));
  for (const team of ['1261', '225', '3303']) {
    put(res, `package/各队方案/${team}.pb`, jsonText({ ...clone(fresh), savedAt: RESAVED, robots: fresh.robots.filter((r) => r.teamNumber === team) }));
  }
  cpSync(join(kit, 'inputs/1261'), join(res, 'package/原始导入文件/1261'), { recursive: true });
  cpSync(join(kit, 'inputs/225'), join(res, 'package/原始导入文件/225'), { recursive: true });
  put(res, 'package/原始导入文件/3303/3303.wpilog', readFileSync(join(kit, 'inputs/3303.wpilog')));
  put(res, 'package/README.md', '# 方案包\n');
  return res;
}
const editJson = (root, rel, mutate) => {
  const f = JSON.parse(readFileSync(join(root, rel), 'utf8'));
  mutate(f);
  put(root, rel, jsonText(f));
};
const failingIds = (out) => out.checks.filter((c) => !c.ok).map((c) => c.id);
const pathsOf = (out, id) => out.checks.find((c) => c.id === id)?.differences.map((d) => d.path);

test('整包联调 --verify-kit: 退出 0；篡改/删除 kit 文件退出 2 并点名文件', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const ok = cli('--kit', kit, '--verify-kit');
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /kit 自检：20 个文件与 kit-manifest\.json 一致/);
  const asJson = JSON.parse(cli('--kit', kit, '--verify-kit', '--json').out);
  assert.equal(asJson.ok, true);
  assert.equal(asJson.kit.files, 20);
  assert.deepEqual(asJson.differences, []);
  const copy = temp();
  try {
    cpSync(kit, join(copy, 'kit'), { recursive: true });
    const k = join(copy, 'kit');
    const traj = join(k, 'inputs/225/TwoPiece.traj');
    const bytes = readFileSync(traj);
    bytes[bytes.length - 2] = bytes[bytes.length - 2] === 0x0a ? 0x20 : 0x0a;
    put(copy, 'kit/inputs/225/TwoPiece.traj', bytes);
    rmSync(join(k, 'negative/damaged.pb'));
    put(k, 'extra.txt', 'x');
    const bad = cli('--kit', k, '--verify-kit');
    assert.equal(bad.code, 2);
    assert.match(bad.out, /^问题  sha256 inputs\/225\/TwoPiece\.traj/m);
    assert.match(bad.out, /^问题  missing negative\/damaged\.pb/m);
    assert.match(bad.out, /^问题  unexpected extra\.txt/m);
    assert.match(bad.out, /kit 自检：未通过/);
    const asJsonBad = JSON.parse(cli('--kit', k, '--verify-kit', '--json').out);
    assert.equal(asJsonBad.ok, false);
    assert.equal(asJsonBad.kit.problems.length, 3);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  assert.equal(cli('--kit', temp(), '--verify-kit').code, 2, 'not a kit');
});

test('整包联调 --selftest: 七个篡改负对照全部检出并点名路径，对照不误报；退出 0', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const text = cli('--kit', kit, '--selftest');
  assert.equal(text.code, 0, text.err);
  assert.equal((text.out.match(/^符合预期  /gm) ?? []).length, 7);
  assert.equal((text.out.match(/^不符合预期/m) ?? []).length, 0);
  assert.match(text.out, /全部一致：核对 7 项，差异 0 处/);
  const out = JSON.parse(cli('--kit', kit, '--selftest', '--json').out);
  assert.equal(out.mode, 'selftest');
  assert.equal(out.ok, true);
  assert.deepEqual(out.selftest.cases.map((c) => c.control), [false, false, false, false, false, false, true]);
  const byName = Object.fromEntries(out.selftest.cases.map((c) => [c.name, c.paths]));
  assert.deepEqual(byName['起步延迟被改（225：2 s → 0）'], ['robots[225].startDelayS']);
  assert.deepEqual(byName['镜像标志被改（mirror-reference：0001 mirrored → false）'], ['robots[0001].mirrored']);
  assert.deepEqual(byName['公差被改（toleranceS 0.5 → 0）'], ['checks']);
  assert.deepEqual(byName['缺队（删掉 3303）'], ['robots.count', 'robots.order', 'robots[3303]']);
  assert.deepEqual(byName['中段采样被改（3303 第 100 个样本 x +0.2）'], ['robots[3303].samplesDigest', 'robots[3303].samples[100].x']);
  assert.deepEqual(byName['原件字节被改（inputs/225/TwoPiece.traj 改 1 字节）'], ['原始导入文件/225/TwoPiece.traj']);
  assert.deepEqual(byName['对照：原样重开重存（savedAt 变化）→ 不应报差异'], []);
  // --ignore checks 会让公差篡改漏检：负对照如实报告，退出 3
  const blinded = cli('--kit', kit, '--selftest', '--ignore', 'checks', '--json');
  assert.equal(blinded.code, 3);
  const b = JSON.parse(blinded.out);
  assert.equal(b.ok, false);
  assert.deepEqual(b.differences.map((d) => [d.path, d.result]), [['公差被改（toleranceS 0.5 → 0）', 'NOT detected']]);
});

test('整包联调 --results: 正常重开重存 + 现场导入 + 方案包 → 退出 0', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const res = simulateResults(kit);
  try {
    const text = cli('--kit', kit, '--results', res);
    assert.equal(text.code, 0, text.out + text.err);
    assert.equal((text.out.match(/^通过  \[/gm) ?? []).length, 12);
    assert.match(text.out, /全部一致：核对 12 项，差异 0 处/);
    assert.match(text.out, /重新保存后的 checks：\{"toleranceS":0,"fieldVariant":"welded"\}（按默认值恢复，属预期）/);
    assert.match(text.out, /逐字节匹配 4\/4 个 kit 输入/);
    assert.match(text.out, /逐字节匹配 2\/2 个 kit 输入/);
    assert.match(text.out, /逐字节匹配 1\/1 个 kit 输入/);
    assert.match(text.out, /^信息  方案包基线：session\/fresh-import\.pb（设备上现场导入后另存）/m);
    const out = JSON.parse(cli('--kit', kit, '--results', res, '--json').out);
    assert.equal(out.ok, true);
    assert.deepEqual(out.summary, { checks: 12, differences: 0, warnings: 0 });
    assert.deepEqual(out.checks.map((c) => c.id), [
      'session/legacy-no-checks.pb',
      'session/current-with-checks.pb',
      'session/fresh-import.pb',
      LENIENT,
      STRICT,
      'package/完整方案.pb',
      'package/各队方案/1261.pb',
      'package/各队方案/225.pb',
      'package/各队方案/3303.pb',
      'package/原始导入文件/1261/',
      'package/原始导入文件/225/',
      'package/原始导入文件/3303/',
    ]);
    assert.deepEqual([...new Set(out.checks.map((c) => c.layer))], ['session', 'originals']);
    assert.equal(out.package.baseline, join(res, 'session', 'fresh-import.pb'));
    assert.deepEqual(out.package.members.map((m) => [m.name, m.bytes]), [['README.md', Buffer.byteLength('# 方案包\n')], ['路线总览.png', null]]);
    assert.deepEqual(out.package.video, []);
    assert.equal(out.kit, undefined);
    // 没给 fresh-import.pb 时，方案包退回 kit 基线（此时包必须出自 kit 的会话文件）
    const res2 = simulateResults(kit);
    try {
      rmSync(join(res2, 'session', 'fresh-import.pb'));
      kitDerivedPackage(kit, join(res2, 'package'));
      const fallback = JSON.parse(cli('--kit', kit, '--results', res2, '--json').out);
      assert.equal(fallback.ok, true);
      assert.equal(fallback.summary.checks, 11);
      assert.equal(fallback.package.baseline, join(kit, 'session', 'current-with-checks.pb'));
      assert.match(fallback.package.baselineSource, /没有 session\/fresh-import\.pb/);
    } finally {
      rmSync(res2, { recursive: true, force: true });
    }
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
});

test('整包联调 --results: 每种篡改 → 退出 1，精确差分路径', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const CURRENT = 'session/current-with-checks.pb';
  const FRESH = 'session/fresh-import.pb';
  const FULL = 'package/完整方案.pb';
  // Pickup 与 Example Auto 起点相同：firstPose 不变，其余采样事实都变
  const routeChange = ['events', 'sampleCount', 'durationS', 'lastPose', 'samplesDigest', 'warnings'];
  /** [name, mutate, {failing check id: sorted difference paths}] — an empty map means "must pass". */
  const cases = [
    ['旧版结果里的起步延迟被改', (r) => editJson(r, 'session/legacy-no-checks.pb', (f) => { f.robots.find((x) => x.teamNumber === '225').startDelayS = 0; }), { 'session/legacy-no-checks.pb': ['robots[225].startDelayS'] }],
    ['当前结果丢了 checks', (r) => editJson(r, CURRENT, (f) => { delete f.checks; }), { [CURRENT]: ['checks'] }],
    ['当前结果公差被改', (r) => editJson(r, CURRENT, (f) => { f.checks.toleranceS = 0; }), { [CURRENT]: ['checks'] }],
    ['当前结果缺队', (r) => editJson(r, CURRENT, (f) => { f.robots = f.robots.filter((x) => x.teamNumber !== '3303'); }), { [CURRENT]: ['robots[3303]', 'robots.count', 'robots.order'] }],
    ['当前结果路线库丢了', (r) => editJson(r, CURRENT, (f) => { delete f.robots[0].routeOptions; }), { [CURRENT]: ['robots[1261].routeOptions'] }],
    ['当前结果中段采样被改（默认只报摘要）', (r) => editJson(r, CURRENT, (f) => { f.robots.find((x) => x.teamNumber === '3303').samples[100].x += 0.2; }), { [CURRENT]: ['robots[3303].samplesDigest'] }],
    // #484：此前完整比较（含 --full-samples）对这四类静默变化一律报“全部一致”
    ['当前结果模块坐标被改（1261 moduleLocations[0].y +0.10 m）', (r) => editJson(r, CURRENT, (f) => { f.robots[0].moduleLocations[0].y += 0.10; }), { [CURRENT]: ['robots[1261].moduleLocations[0].y'] }],
    ['当前结果备用路线采样被改（默认只报该备选的摘要）', (r) => editJson(r, CURRENT, (f) => { f.robots[0].routeOptions[1].trajectory.samples[10].x += 0.20; }), { [CURRENT]: ['robots[1261].routeOptions[1].trajectory.samplesDigest'] }],
    ['当前结果配置质量被改（profileOptions[0].profile.massKG +10 kg）', (r) => editJson(r, CURRENT, (f) => { f.robots[0].profileOptions[0].profile.massKG += 10; }), { [CURRENT]: ['robots[1261].profileOptions[0].profile.massKG'] }],
    ['当前结果 profileId 指向不存在的配置', (r) => editJson(r, CURRENT, (f) => { f.robots[0].profileId = 'missing'; }), { [CURRENT]: ['robots[1261].profileId'] }],
    ['方案包单队文件里 1261 的备用路线采样被改', (r) => editJson(r, 'package/各队方案/1261.pb', (f) => { f.robots[0].routeOptions[1].trajectory.samples[10].x += 0.20; }), { 'package/各队方案/1261.pb': ['各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samplesDigest'] }],
    ['现场导入忘了给 225 加起步延迟（方案包跟着对不上）', (r) => editJson(r, FRESH, (f) => { f.robots.find((x) => x.teamNumber === '225').startDelayS = 0; }), {
      [FRESH]: ['robots[225].startDelayS'],
      [FULL]: ['robots[225].startDelayS'],
      'package/各队方案/225.pb': ['各队方案/225.pb.robots[0].startDelayS'],
    }],
    ['现场导入忘了选 AndyMark 场地变体', (r) => editJson(r, FRESH, (f) => { f.checks.fieldVariant = 'welded'; }), {
      [FRESH]: ['checks'],
      [FULL]: ['checks'],
      'package/各队方案/1261.pb': ['各队方案/1261.pb.checks'],
      'package/各队方案/225.pb': ['各队方案/225.pb.checks'],
      'package/各队方案/3303.pb': ['各队方案/3303.pb.checks'],
    }],
    ['现场导入的 1261 换了活动路线', (r) => editJson(r, FRESH, (f) => { const r0 = f.robots[0]; const pick = r0.routeOptions[1]; f.robots[0] = { ...r0, routeId: pick.id, samples: pick.trajectory.samples, events: [], warnings: [] }; }), {
      [FRESH]: routeChange.map((k) => `robots[1261].${k}`),
      [FULL]: ['routeId', ...routeChange].map((k) => `robots[1261].${k}`),
      'package/各队方案/1261.pb': ['routeId', ...routeChange].map((k) => `各队方案/1261.pb.robots[0].${k}`),
    }],
    ['现场导入少了一队', (r) => editJson(r, FRESH, (f) => { f.robots = f.robots.filter((x) => x.teamNumber !== '225'); }), {
      [FRESH]: ['robots[225]', 'robots.count', 'robots.order'],
      [FULL]: ['robots[225]', 'robots.count', 'robots.order'],
    }],
    ['现场导入换了导入顺序（槽位色变，kit 与方案包保持一致）→ 不算差异', (r) => {
      for (const rel of [FRESH, FULL, 'package/各队方案/1261.pb', 'package/各队方案/225.pb', 'package/各队方案/3303.pb']) editJson(r, rel, (f) => { for (const x of f.robots) x.color = '#FFFFFF'; });
    }, {}],
    ['镜像标志丢失', (r) => editJson(r, 'mirror/mirrored.pb', (f) => { delete f.robots.find((x) => x.teamNumber === '0001').mirrored; }), { [LENIENT]: ['robots[0001].mirrored'], [STRICT]: ['robots[0001].mirrored'] }],
    ['镜像结果里 0002 被隐藏', (r) => editJson(r, 'mirror/mirrored.pb', (f) => { f.robots.find((x) => x.teamNumber === '0002').visible = false; }), { [LENIENT]: ['robots[0002].visible'], [STRICT]: ['robots[0002].visible'] }],
    ['镜像结果是全新导入（id、路线库簿记不同）→ 交接字段一致即通过', (r) => editJson(r, 'mirror/mirrored.pb', (f) => deviceIds(f)), {}],
    ['方案包原件字节被改', (r) => { const p = join(r, 'package/原始导入文件/225/TwoPiece.traj'); const b = readFileSync(p); b[b.length - 2] = b[b.length - 2] === 0x0a ? 0x20 : 0x0a; writeFileSync(p, b); }, { 'package/原始导入文件/225/': ['原始导入文件/225/TwoPiece.traj'] }],
    ['方案包缺单队文件', (r) => rmSync(join(r, 'package/各队方案/3303.pb')), { 'package/各队方案/3303.pb': ['各队方案/3303.pb'] }],
    ['方案包整包少了 225 的延迟', (r) => editJson(r, FULL, (f) => { f.robots.find((x) => x.teamNumber === '225').startDelayS = 0; }), { [FULL]: ['robots[225].startDelayS'] }],
  ];
  const sorted = (paths) => [...paths].sort();
  for (const [name, mutate, expected] of cases) {
    const res = simulateResults(kit);
    try {
      mutate(res);
      const out = JSON.parse(cli('--kit', kit, '--results', res, '--json').out);
      assert.equal(out.ok, Object.keys(expected).length === 0, `${name}\n${JSON.stringify(out.differences.map((d) => [d.file, d.path]), null, 1)}`);
      assert.deepEqual(failingIds(out).sort(), Object.keys(expected).sort(), name);
      for (const [id, paths] of Object.entries(expected)) {
        assert.deepEqual(sorted(pathsOf(out, id)), sorted(paths), `${name} / ${id}`);
      }
    } finally {
      rmSync(res, { recursive: true, force: true });
    }
  }
  // 文本模式下同样退出 1 并点名
  const res = simulateResults(kit);
  try {
    editJson(res, 'session/current-with-checks.pb', (f) => { f.checks.toleranceS = 0; });
    const text = cli('--kit', kit, '--results', res);
    assert.equal(text.code, 1);
    assert.match(text.out, /^差异  \[session\] session\/current-with-checks\.pb\n        checks\n          基线：\{"toleranceS":0\.5,"fieldVariant":"andymark"\}\n          结果：\{"toleranceS":0,"fieldVariant":"andymark"\}/m);
    assert.match(text.out, /存在差异：核对 12 项，差异 1 处/);
    // --full-samples 点名下标
    const res2 = simulateResults(kit);
    try {
      editJson(res2, 'session/current-with-checks.pb', (f) => { f.robots.find((x) => x.teamNumber === '3303').samples[100].x += 0.2; });
      const full = JSON.parse(cli('--kit', kit, '--results', res2, '--json', '--full-samples').out);
      assert.deepEqual(pathsOf(full, 'session/current-with-checks.pb'), ['robots[3303].samplesDigest', 'robots[3303].samples[100].x']);
    } finally {
      rmSync(res2, { recursive: true, force: true });
    }
    // --full-samples 对备用路线同样点名下标（#484）
    const res3 = simulateResults(kit);
    try {
      editJson(res3, 'session/current-with-checks.pb', (f) => { f.robots[0].routeOptions[1].trajectory.samples[10].x += 0.20; });
      const full = JSON.parse(cli('--kit', kit, '--results', res3, '--json', '--full-samples').out);
      assert.deepEqual(pathsOf(full, 'session/current-with-checks.pb'), ['robots[1261].routeOptions[1].trajectory.samplesDigest', 'robots[1261].routeOptions[1].trajectory.samples[10].x']);
      assert.equal(failingIds(full).length, 1, 'only the re-saved current session differs');
    } finally {
      rmSync(res3, { recursive: true, force: true });
    }
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
});

test('整包联调 --results: #455 特征（镜像队采样被烘焙）→ 宽松检查通过、严格检查失败，提示只打印一次', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const res = simulateResults(kit);
  try {
    const widthM = JSON.parse(readFileSync(join(kit, 'kit-manifest.json'), 'utf8')).field.widthM;
    editJson(res, 'mirror/mirrored.pb', (f) => {
      const m = f.robots.find((x) => x.mirrored);
      for (const s of m.samples) { s.y = widthM - s.y; s.heading = -s.heading; s.vy = -s.vy; s.omega = -s.omega; }
    });
    const out = JSON.parse(cli('--kit', kit, '--results', res, '--json').out);
    assert.equal(out.checks.find((c) => c.id === LENIENT).ok, true, 'baked form is a legal representation');
    assert.deepEqual(failingIds(out), [STRICT]);
    assert.deepEqual(pathsOf(out, STRICT), ['robots[0001].firstPose', 'robots[0001].lastPose', 'robots[0001].samplesDigest']);
    assert.match(out.checks.find((c) => c.id === STRICT).hint, /#455/);
    assert.ok(out.differences.every((d) => d.hint), 'flattened differences carry the hint');
    const text = cli('--kit', kit, '--results', res);
    assert.equal(text.code, 1);
    assert.equal((text.out.match(/#455/g) ?? []).length, 1, 'hint printed once');
    assert.match(text.out, /存在差异：核对 12 项，差异 3 处/);
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
});

test('整包联调 --results: --relaxed-originals / --ignore；空目录或非 kit 退出 2', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const res = simulateResults(kit);
  try {
    rmSync(join(res, 'package/原始导入文件/225/TwoPiece.traj'));
    let out = JSON.parse(cli('--kit', kit, '--results', res, '--json').out);
    assert.deepEqual(failingIds(out), ['package/原始导入文件/225/']);
    assert.deepEqual(pathsOf(out, 'package/原始导入文件/225/'), ['原始导入文件/225/…/TwoPiece.traj']);
    out = JSON.parse(cli('--kit', kit, '--results', res, '--json', '--relaxed-originals').out);
    assert.equal(out.ok, true);
    assert.deepEqual(out.summary, { checks: 12, differences: 0, warnings: 1 });
    assert.equal(cli('--kit', kit, '--results', res, '--relaxed-originals').code, 0);
    out = JSON.parse(cli('--kit', kit, '--results', res, '--json', '--ignore', 'originals').out);
    assert.equal(out.ok, true);
    assert.equal(out.checks.some((c) => c.layer === 'originals'), false);
    assert.equal(out.summary.checks, 9);
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
  const empty = temp();
  try {
    const r = cli('--kit', kit, '--results', empty);
    assert.equal(r.code, 2);
    assert.match(r.err, /没有可比对的内容/);
    assert.equal(cli('--kit', empty, '--results', empty).code, 2);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

/** A package exported from a session reopened from the kit's own .pb (kit ids, no fresh import). */
function kitDerivedPackage(kit, dir) {
  const full = JSON.parse(readFileSync(join(kit, 'session', 'current-with-checks.pb'), 'utf8'));
  put(dir, '完整方案.pb', jsonText({ ...clone(full), savedAt: RESAVED }));
  for (const team of ['1261', '225', '3303']) put(dir, `各队方案/${team}.pb`, jsonText({ ...clone(full), savedAt: RESAVED, robots: full.robots.filter((r) => r.teamNumber === team) }));
  return dir;
}

test('整包联调 --package / --baseline+--result: 退出码与基线选择', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const res = simulateResults(kit);
  try {
    const pkg = join(res, 'package');
    const own = join(res, 'session', 'fresh-import.pb');
    // 默认基线是 kit 的 current-with-checks.pb：出自现场导入的包带着设备自己生成的 id，逐条报出
    //（每个路线库备选、每个配置条目各一条，外加选中的 profileId——#484 起不再是整库一条）
    const kitBaseline = cli('--kit', kit, '--package', pkg, '--json');
    assert.equal(kitBaseline.code, 1);
    assert.deepEqual(pathsOf(JSON.parse(kitBaseline.out), '完整方案.pb'), [
      'robots[1261].routeId', 'robots[1261].routeOptions[0].id', 'robots[1261].routeOptions[1].id', 'robots[1261].routeOptions[2].id', 'robots[1261].profileOptions[0].id', 'robots[1261].profileId',
      'robots[225].routeId', 'robots[225].sequence', 'robots[225].routeOptions[0].id', 'robots[225].profileOptions[0].id', 'robots[225].profileId',
      'robots[3303].routeId', 'robots[3303].routeOptions[0].id',
    ]);
    // 以导出它的那份会话为基线 → 一致
    assert.equal(cli('--kit', kit, '--package', pkg, '--baseline', own).code, 0);
    const out = JSON.parse(cli('--kit', kit, '--package', pkg, '--baseline', own, '--json').out);
    assert.equal(out.mode, 'package');
    assert.deepEqual(out.summary, { checks: 7, differences: 0, warnings: 0 });
    assert.equal(out.baseline, own);
    assert.equal(out.baselineSource, undefined, 'standalone --package states no source line');
    editJson(res, 'package/各队方案/3303.pb', (f) => { f.robots[0].samples[50].x += 0.2; });
    const bad = cli('--kit', kit, '--package', pkg, '--baseline', own);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /^差异  \[session\] 各队方案\/3303\.pb\n        各队方案\/3303\.pb\.robots\[0\]\.samplesDigest/m);
    // 出自 kit 会话文件的包（从 .pb 重开的会话没有原件可导出，所以这里不核对原件）：
    // 默认基线即 kit；以旧版文件为基线时 checks 缺失属预期差异，除非 --ignore checks
    const res2 = temp();
    try {
      const pkg2 = kitDerivedPackage(kit, join(res2, 'package'));
      const NO_ORIGINALS = ['--ignore', 'originals'];
      assert.equal(cli('--kit', kit, '--package', pkg2, ...NO_ORIGINALS).code, 0);
      assert.equal(cli('--kit', kit, '--package', pkg2).code, 1, 'without --ignore originals the missing originals fail');
      assert.equal(JSON.parse(cli('--kit', kit, '--package', pkg2, ...NO_ORIGINALS, '--json').out).baseline, join(kit, 'session', 'current-with-checks.pb'));
      const legacy = join(kit, 'session', 'legacy-no-checks.pb');
      assert.equal(cli('--kit', kit, '--package', pkg2, '--baseline', legacy, ...NO_ORIGINALS).code, 1);
      assert.equal(cli('--kit', kit, '--package', pkg2, '--baseline', legacy, '--ignore', 'checks,originals').code, 0);
    } finally {
      rmSync(res2, { recursive: true, force: true });
    }
    // 直接比对两个会话文件
    const a = join(kit, 'session', 'current-with-checks.pb');
    const same = temp();
    try {
      cpSync(a, join(same, 'same.pb'));
      editJson(same, 'same.pb', (f) => { f.savedAt = RESAVED; f.ui = { x: 1 }; });
      assert.equal(cli('--baseline', a, '--result', join(same, 'same.pb')).code, 0);
      editJson(same, 'same.pb', (f) => { f.robots[2].visible = false; });
      const pair = cli('--baseline', a, '--result', join(same, 'same.pb'));
      assert.equal(pair.code, 1);
      assert.match(pair.out, /robots\[3303\]\.visible/);
    } finally {
      rmSync(same, { recursive: true, force: true });
    }
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
});

test('整包联调 --fields handoff: 旧版本另存丢了它不认识的字段时，只比交接字段', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const a = join(kit, 'session', 'current-with-checks.pb');
  const old = temp();
  try {
    // 模拟旧版本另存：checks、路线/配置库、事件、警告、缺口被丢弃（v0.1.9 不认识这些字段）
    cpSync(a, join(old, 'old.pb'));
    editJson(old, 'old.pb', (f) => {
      delete f.checks;
      for (const r of f.robots) {
        delete r.routeOptions;
        delete r.profileOptions;
        delete r.profileId;
        r.events = [];
        r.warnings = [];
        delete r.gaps;
      }
    });
    const strict = cli('--baseline', a, '--result', join(old, 'old.pb'), '--json');
    assert.equal(strict.code, 1);
    assert.ok(pathsOf(JSON.parse(strict.out), join(old, 'old.pb')).length > 10);
    const handoff = cli('--baseline', a, '--result', join(old, 'old.pb'), '--ignore', 'checks', '--fields', 'handoff', '--json');
    assert.equal(handoff.code, 0, handoff.out);
    assert.equal(JSON.parse(handoff.out).fields, 'handoff');
    const text = cli('--baseline', a, '--result', join(old, 'old.pb'), '--ignore', 'checks', '--fields', 'handoff');
    assert.equal(text.code, 0);
    assert.match(text.out, /^字段范围：只比交接字段/m);
    // 交接字段本身变了仍然报出
    editJson(old, 'old.pb', (f) => { f.robots[1].startDelayS = 0; });
    const bad = cli('--baseline', a, '--result', join(old, 'old.pb'), '--ignore', 'checks', '--fields', 'handoff');
    assert.equal(bad.code, 1);
    assert.match(bad.out, /robots\[225\]\.startDelayS/);
    // #484 的四类不在交接字段里：模块坐标、路线库备选、配置内容、profileId 被改也不报（交给完整模式）
    editJson(old, 'old.pb', (f) => {
      f.robots[1].startDelayS = 2;
      f.robots[0].moduleLocations[0].y += 0.10;
      f.robots[0].profileId = 'missing';
    });
    assert.equal(cli('--baseline', a, '--result', join(old, 'old.pb'), '--ignore', 'checks', '--fields', 'handoff').code, 0);
    const strictNow = JSON.parse(cli('--baseline', a, '--result', join(old, 'old.pb'), '--json').out);
    assert.ok(pathsOf(strictNow, join(old, 'old.pb')).includes('robots[1261].moduleLocations[0].y'));
    assert.ok(pathsOf(strictNow, join(old, 'old.pb')).includes('robots[1261].profileId'));
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
});

test('整包联调 --baseline+--result: #484 四类静默变化在完整比较下退出 1 并点名队伍与字段；--full-samples 点名备用路线采样下标；对照不误报', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const a = join(kit, 'session', 'current-with-checks.pb');
  const originalText = readFileSync(a, 'utf8');
  const original = JSON.parse(originalText);
  const r0 = original.robots[0];
  assert.equal(r0.teamNumber, '1261');
  const dir = temp();
  try {
    /** [name, change on robots[0], paths in the default full mode, extra paths under --full-samples, read-back of the loaded robot, value the change must produce] */
    const cases = [
      ['模块坐标 moduleLocations[0].y +0.10 m', (r) => { r.moduleLocations[0].y += 0.10; }, ['robots[1261].moduleLocations[0].y'], [],
        (robot) => robot.trajectory.moduleLocations[0].y, r0.moduleLocations[0].y + 0.10],
      ['备用路线 routeOptions[1] 采样 [10].x +0.20 m', (r) => { r.routeOptions[1].trajectory.samples[10].x += 0.20; }, ['robots[1261].routeOptions[1].trajectory.samplesDigest'], ['robots[1261].routeOptions[1].trajectory.samples[10].x'],
        (robot) => robot.routeOptions[1].trajectory.samples[10].x, r0.routeOptions[1].trajectory.samples[10].x + 0.20],
      ['配置 profileOptions[0].profile.massKG +10 kg', (r) => { r.profileOptions[0].profile.massKG += 10; }, ['robots[1261].profileOptions[0].profile.massKG'], [],
        (robot) => robot.profileOptions[0].profile.massKG, r0.profileOptions[0].profile.massKG + 10],
      ['profileId 指向不存在的配置', (r) => { r.profileId = 'missing'; }, ['robots[1261].profileId'], [],
        (robot) => robot.profileId, 'missing'],
    ];
    for (const [name, change, expected, extra, readBack, want] of cases) {
      const f = JSON.parse(originalText); // a fresh copy of the original every time; the original itself is never written
      change(f.robots[0]);
      // The change is real: the session loader keeps it (so "no difference" would be a false pass, not a no-op edit).
      assert.equal(readBack(core.deserializeSession(JSON.stringify(f)).robots[0]), want, `${name}: deserializeSession keeps the change`);
      const target = join(dir, 'case.pb');
      put(dir, 'case.pb', jsonText(f));
      for (const [flags, paths] of [[[], expected], [['--full-samples'], [...expected, ...extra]]]) {
        const text = cli('--baseline', a, '--result', target, ...flags);
        assert.equal(text.code, 1, `${name} ${flags.join(' ')}\n${text.out}`);
        const out = JSON.parse(cli('--baseline', a, '--result', target, ...flags, '--json').out);
        assert.deepEqual(out.differences.map((d) => d.path), paths, `${name} ${flags.join(' ')}`);
        assert.deepEqual([out.ok, out.summary.differences], [false, paths.length]);
        assert.equal(out.differences[0].file, target);
        for (const p of paths) assert.ok(text.out.includes(`        ${p}\n`), `${name}: the text report names ${p}`);
      }
      assert.equal(readFileSync(a, 'utf8'), originalText, 'the baseline file is never modified');
    }
    // The JSON values are the changed numbers themselves, not a blob of the library
    const moduleCase = JSON.parse(originalText);
    moduleCase.robots[0].moduleLocations[0].y += 0.10;
    put(dir, 'module.pb', jsonText(moduleCase));
    const [d] = JSON.parse(cli('--baseline', a, '--result', join(dir, 'module.pb'), '--json').out).differences;
    assert.deepEqual([d.path, d.baseline, Math.abs(d.result - (r0.moduleLocations[0].y + 0.10)) < 1e-12], ['robots[1261].moduleLocations[0].y', r0.moduleLocations[0].y, true]);
    // Controls: an untouched copy and a copy with only savedAt changed pass in both modes
    for (const [name, touch] of [['原样副本', () => {}], ['只改 savedAt', (f) => { f.savedAt = RESAVED; }]]) {
      const f = JSON.parse(originalText);
      touch(f);
      put(dir, 'control.pb', jsonText(f));
      for (const flags of [[], ['--full-samples']]) {
        const r = cli('--baseline', a, '--result', join(dir, 'control.pb'), ...flags);
        assert.equal(r.code, 0, `${name} ${flags.join(' ')}`);
        assert.match(r.out, /全部一致：核对 1 项，差异 0 处/);
      }
    }
    // The two tamper kinds that were already detected keep their paths
    const delay = JSON.parse(originalText);
    delay.robots[0].startDelayS += 1;
    put(dir, 'delay.pb', jsonText(delay));
    for (const flags of [[], ['--full-samples']]) {
      const out = JSON.parse(cli('--baseline', a, '--result', join(dir, 'delay.pb'), ...flags, '--json').out);
      assert.deepEqual(out.differences.map((d) => d.path), ['robots[1261].startDelayS']);
    }
    const active = JSON.parse(originalText);
    active.robots[0].samples[1].x += 0.2;
    put(dir, 'active.pb', jsonText(active));
    assert.deepEqual(JSON.parse(cli('--baseline', a, '--result', join(dir, 'active.pb'), '--json').out).differences.map((d) => d.path), ['robots[1261].samplesDigest']);
    assert.deepEqual(JSON.parse(cli('--baseline', a, '--result', join(dir, 'active.pb'), '--full-samples', '--json').out).differences.map((d) => d.path), ['robots[1261].samplesDigest', 'robots[1261].samples[1].x']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('整包联调 importFacts / diffImport: 与任务 40 写入 kit manifest 的 expect.import 形状一致，旧 manifest 不受 #484 投影扩展影响', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const manifest = JSON.parse(readFileSync(join(kit, 'kit-manifest.json'), 'utf8'));
  const current = JSON.parse(readFileSync(join(kit, 'session', 'current-with-checks.pb'), 'utf8'));
  // 形状即旧 manifest 的形状：没有 profileId、没有摘要、没有配置内容；模块只比数量
  for (const r of manifest.expect.import) {
    assert.equal('profileId' in r, false);
    assert.equal(typeof r.moduleLocations, 'number');
    assert.ok(r.routeOptions.every((o) => Object.keys(o).join() === 'relPath,sampleCount'), 'route options: path and sample count only');
    assert.ok(r.profileOptions.every((o) => Object.keys(o).join() === 'relPath'), 'profile options: path only');
    assert.equal(JSON.stringify(r).split('"samplesDigest"').length - 1, 1, 'exactly one digest: the robot\'s own samples');
  }
  // 设备重新生成全部 id 的现场导入按旧 manifest 核对通过
  const fresh = deviceIds(clone(current));
  assert.deepEqual(diffImport(manifest, fresh), []);
  // 现场导入范围对 #484 的四类内容变化不报（内容由完整比较负责），对数量与路径仍报
  const content = clone(current);
  content.robots[0].moduleLocations[0].y += 0.1;
  content.robots[0].routeOptions[1].trajectory.samples[10].x += 0.2;
  content.robots[0].profileOptions[0].profile.massKG += 10;
  content.robots[0].profileId = 'missing';
  assert.deepEqual(diffImport(manifest, content), []);
  const shrunk = clone(current);
  shrunk.robots[0].moduleLocations.pop();
  shrunk.robots[0].routeOptions.pop();
  shrunk.robots[0].profileOptions = [];
  assert.deepEqual(diffImport(manifest, shrunk).map((d) => d.path), ['robots[1261].moduleLocations', 'robots[1261].routeOptions', 'robots[1261].profileOptions']);
});

test('CLI 用法错误 → 退出 2，不产生标准输出', NEEDS_CORE, async () => {
  const kit = await kitDir();
  for (const args of [[], ['--kit', kit], ['--kit', kit, '--selftest', '--verify-kit'], ['--kit', kit, '--selftest', '--nope'], ['--kit', kit, '--results', kit, '--package', kit], ['--baseline', 'a.pb']]) {
    const r = cli(...args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /^错误：/);
    assert.equal(r.out, '');
  }
  // 可读性错误：不是会话文件 / 文件不存在 / 不是 kit
  assert.equal(cli('--kit', kit, '--package', join(kit, 'inputs')).code, 1, 'a directory with no package members is reported as differences, not a crash');
  assert.equal(cli('--baseline', join(kit, 'README.txt'), '--result', join(kit, 'session/current-with-checks.pb')).code, 2);
  assert.equal(cli('--baseline', join(kit, 'nope.pb'), '--result', join(kit, 'session/current-with-checks.pb')).code, 2);
  assert.equal(cli('--kit', join(kit, 'session'), '--selftest').code, 2);
});

// ---- 第五批 46：#484 残余字段、#488 单队场地、#489 单队 --full-samples ------------------

const richRouteTrajectory = (over = {}) => ({
  id: 't-b', name: 'B', teamName: '1261', teamNumber: '1261', source: 'pathplanner-path', alliance: 'blue',
  geometry: { lengthM: 0.9, widthM: 0.85, offsetX: 0.01, offsetY: -0.02 },
  geometrySource: 'file',
  moduleLocations: [{ x: 0.31, y: 0.31 }, { x: -0.31, y: -0.31 }],
  events: [{ name: 'route-marker', t: 1.25 }],
  gaps: [{ kind: 'gap', startT: 0.4, endT: 0.6 }],
  warnings: ['route cfg regenerated'],
  timingSource: 'full-config',
  durationS: 3.2,
  massKG: 74.088,
  holonomic: true,
  samples: Array.from({ length: 30 }, (_, i) => sample(i * 0.02, 4 + i * 0.1, 4 + i * 0.05)),
  ...over,
});
const richRobot = (over = {}) => robot({
  displayName: 'Rage 1261',
  edited: false,
  source: 'pathplanner-path',
  massKG: 74.088,
  holonomic: true,
  samples: Array.from({ length: 30 }, (_, i) => sample(i * 0.02, i * 0.2, 0.5, 0.1)),
  routeOptions: [
    { id: 'k-a', relPath: '1261/A.path', trajectory: richRouteTrajectory({ id: 't-a', name: 'A', durationS: 2.8, events: [{ name: 'a-start', t: 0.5 }] }) },
    { id: 'k-b', relPath: '1261/B.path', trajectory: richRouteTrajectory() },
  ],
  ...over,
});
const IMPORT_EXPECT_KEYS = ['teamNumber', 'name', 'teamName', 'startDelayS', 'visible', 'mirrored', 'teamAlliance', 'geometry', 'geometrySource', 'moduleLocations', 'events', 'gaps', 'warnings', 'timingSource', 'sequence', 'routeOptions', 'profileOptions', 'sampleCount', 'durationS', 'firstPose', 'lastPose', 'samplesDigest'];

/** Windows 无软链权限时显式记录原因并只跳过软链子项（真实路径断言不跳过）；其余平台失败即抛错。 */
function dirSymlinkOrExplain(t, target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (e) {
    const code = e?.code ?? '';
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'UNKNOWN'].includes(code)) {
      t.diagnostic(`Windows 当前环境不允许创建目录符号链接（${code}），跳过软链入口子项（真实路径已全部验证）：${e.message}`);
      return false;
    }
    throw e;
  }
}

test('robotFacts / importFacts: #484 残余字段进入 robotFacts，importFacts 键集合、顺序与值完全不变', () => {
  const r = richRobot();
  const f = robotFacts(r);
  assert.equal(f.massKG, 74.088);
  assert.equal(f.holonomic, true);
  assert.equal(f.displayName, 'Rage 1261');
  assert.equal(f.edited, false);
  assert.equal(f.source, 'pathplanner-path');
  assert.equal(f.alliance, 'blue');
  assert.deepEqual(f.routeOptions[1].trajectory, {
    geometry: r.routeOptions[1].trajectory.geometry,
    geometrySource: 'file',
    moduleLocations: r.routeOptions[1].trajectory.moduleLocations,
    events: ['route-marker@1.25'],
    gaps: ['gap:0.4-0.6'],
    warnings: ['route cfg regenerated'],
    timingSource: 'full-config',
    durationS: 3.2,
    massKG: 74.088,
    holonomic: true,
  });
  // 缺失归一：缺省/null 同义、模块缺失 ≡ 空、warnings/gaps/events 缺失为空表
  const bare = robotFacts(robot({ massKG: undefined, holonomic: undefined, displayName: undefined, edited: undefined, source: undefined, alliance: undefined, routeOptions: [{ id: 'k', relPath: 'k', trajectory: { moduleLocations: undefined, durationS: 'bad', massKG: NaN } }] }));
  assert.deepEqual([bare.massKG, bare.holonomic, bare.displayName, bare.edited, bare.source, bare.alliance], [null, null, null, null, null, null]);
  assert.deepEqual(bare.routeOptions[0].trajectory, { geometry: null, geometrySource: null, moduleLocations: [], events: [], gaps: [], warnings: [], timingSource: null, durationS: null, massKG: null, holonomic: null });

  // importFacts 契约：即使新字段齐全且被改，输出键与顺序、值都与旧 manifest expect.import 完全相同
  const imp = importFacts(r);
  assert.deepEqual(Object.keys(imp), IMPORT_EXPECT_KEYS);
  const changed = clone(r);
  changed.massKG += 10; changed.holonomic = false; changed.displayName = 'other'; changed.edited = true; changed.source = 'choreo-traj'; changed.alliance = 'red';
  Object.assign(changed.routeOptions[1].trajectory, {
    events: [{ name: 'other', t: 9 }], geometry: { lengthM: 2, widthM: 2 }, geometrySource: 'default',
    moduleLocations: [{ x: 9, y: 9 }], durationS: 99, warnings: ['other warning'], gaps: [], timingSource: 'logged', massKG: 1, holonomic: false,
  });
  assert.deepEqual(importFacts(changed), imp, '新增顶层与备用路线 trajectory 元数据均不进 importFacts');
});

test('diffSessions: #484 残余字段（7 项 + 同类持久字段）各自落在精确路径，默认与 --full-samples 一致', () => {
  const base = session([richRobot()]);
  const cases = [
    ['活动 massKG', (r) => { r.massKG += 10; }, 'robots[1261].massKG'],
    ['活动 holonomic', (r) => { r.holonomic = !r.holonomic; }, 'robots[1261].holonomic'],
    ['备用 events', (r) => { r.routeOptions[1].trajectory.events[0].t += 0.5; }, 'robots[1261].routeOptions[1].trajectory.events'],
    ['备用 geometry.lengthM', (r) => { r.routeOptions[1].trajectory.geometry.lengthM += 0.25; }, 'robots[1261].routeOptions[1].trajectory.geometry.lengthM'],
    ['备用 geometry.widthM', (r) => { r.routeOptions[1].trajectory.geometry.widthM -= 0.1; }, 'robots[1261].routeOptions[1].trajectory.geometry.widthM'],
    ['备用 moduleLocations[0].x', (r) => { r.routeOptions[1].trajectory.moduleLocations[0].x += 0.3; }, 'robots[1261].routeOptions[1].trajectory.moduleLocations[0].x'],
    ['备用 durationS', (r) => { r.routeOptions[1].trajectory.durationS += 1; }, 'robots[1261].routeOptions[1].trajectory.durationS'],
    ['备用 warnings', (r) => { r.routeOptions[1].trajectory.warnings.push('tampered'); }, 'robots[1261].routeOptions[1].trajectory.warnings'],
    ['displayName', (r) => { r.displayName = 'renamed'; }, 'robots[1261].displayName'],
    ['edited', (r) => { r.edited = true; }, 'robots[1261].edited'],
    ['备用 geometrySource', (r) => { r.routeOptions[1].trajectory.geometrySource = 'default'; }, 'robots[1261].routeOptions[1].trajectory.geometrySource'],
    ['备用 gaps', (r) => { r.routeOptions[1].trajectory.gaps[0].endT = 0.9; }, 'robots[1261].routeOptions[1].trajectory.gaps'],
    ['备用 timingSource', (r) => { r.routeOptions[1].trajectory.timingSource = 'partial-config'; }, 'robots[1261].routeOptions[1].trajectory.timingSource'],
    ['备用 massKG', (r) => { r.routeOptions[1].trajectory.massKG += 5; }, 'robots[1261].routeOptions[1].trajectory.massKG'],
    ['备用 holonomic', (r) => { r.routeOptions[1].trajectory.holonomic = false; }, 'robots[1261].routeOptions[1].trajectory.holonomic'],
  ];
  for (const [name, mutate, wantPath] of cases) {
    const t = clone(base);
    mutate(t.robots[0]);
    assert.deepEqual(diffSessions(base, t).map((d) => d.path), [wantPath], `${name} 默认模式`);
    assert.deepEqual(diffSessions(base, t, { fullSamples: true }).map((d) => d.path), [wantPath], `${name} --full-samples`);
  }
  // massKG 口径与 profileOptions.profile.massKG、geometry 一致：精确比较（JSON 数值往返无损，0.1 kg 级或更小偏移都能发现）
  const mTiny = clone(base);
  mTiny.robots[0].massKG += 1e-4;
  assert.deepEqual(diffSessions(base, mTiny).map((d) => d.path), ['robots[1261].massKG']);
});

test('diffSessions: 新字段的容差、--ignore warnings（活动+备用）、--fields handoff、不误报对照与 #455 提示边界', () => {
  const base = session([richRobot()]);
  const run = (mutate, options = {}) => { const t = clone(base); mutate(t); return diffSessions(base, t, options); };
  const paths = (mutate, options) => run(mutate, options).map((d) => d.path);

  // 容差：备用模块坐标沿用 --pose-tolerance，durationS 沿用 1e-9，savedAt/ui/键序不误报
  assert.deepEqual(run((t) => { t.robots[0].routeOptions[1].trajectory.moduleLocations[0].x += 5e-7; }), []);
  assert.deepEqual(paths((t) => { t.robots[0].routeOptions[1].trajectory.moduleLocations[0].x += 5e-7; }, { poseTolerance: 0 }), ['robots[1261].routeOptions[1].trajectory.moduleLocations[0].x']);
  assert.deepEqual(run((t) => { t.robots[0].routeOptions[1].trajectory.durationS += 5e-10; }), []);
  assert.deepEqual(run((t) => {
    t.savedAt = '2099-12-31T00:00:00Z';
    t.ui = { panel: 'open' };
    t.robots[0] = shuffledKeys(t.robots[0]);
    t.robots[0].routeOptions[1].trajectory.geometry = shuffledKeys(t.robots[0].routeOptions[1].trajectory.geometry);
  }), [], 'savedAt / ui / 递归键序重排不误报');
  // 缺失 ≡ 默认
  const noMass = clone(base);
  delete noMass.robots[0].massKG;
  delete noMass.robots[0].holonomic;
  delete noMass.robots[0].displayName;
  delete noMass.robots[0].edited;
  delete noMass.robots[0].routeOptions[1].trajectory.moduleLocations;
  const nullMass = clone(base);
  nullMass.robots[0].massKG = null;
  nullMass.robots[0].holonomic = null;
  nullMass.robots[0].displayName = null;
  nullMass.robots[0].edited = null;
  nullMass.robots[0].routeOptions[1].trajectory.moduleLocations = [];
  assert.deepEqual(diffSessions(noMass, nullMass), [], '缺失与 null 同义、备用模块缺失 ≡ 空');
  assert.deepEqual(diffSessions(nullMass, noMass), []);

  // --ignore warnings 同时控制活动与备用路线警告，不遮蔽其他字段
  const bothWarn = (t) => { t.robots[0].warnings.push('w-active'); t.robots[0].routeOptions[1].trajectory.warnings.push('w-route'); };
  assert.deepEqual(paths(bothWarn), ['robots[1261].routeOptions[1].trajectory.warnings', 'robots[1261].warnings']);
  assert.deepEqual(run(bothWarn, { ignore: new Set(['warnings']) }), [], '--ignore warnings 同时忽略两层警告');
  assert.deepEqual(paths((t) => { bothWarn(t); t.robots[0].routeOptions[1].trajectory.durationS += 1; }, { ignore: new Set(['warnings']) }), ['robots[1261].routeOptions[1].trajectory.durationS'], '--ignore warnings 不遮蔽 durationS');

  // --fields handoff（经 diffSessions keys 与 CLI 两层验证见下方联调用例）
  const handoffKeys = ['teamNumber', 'startDelayS', 'visible', 'mirrored', 'teamAlliance', 'sampleCount', 'durationS'];
  assert.deepEqual(run((t) => {
    const r = t.robots[0];
    r.massKG += 10; r.holonomic = false; r.displayName = 'x'; r.edited = true; r.source = 'choreo-traj'; r.alliance = 'red';
    r.routeOptions[1].trajectory.geometry.lengthM += 0.5;
    r.routeOptions[1].trajectory.events[0].t += 1;
    r.routeOptions[1].trajectory.moduleLocations[0].x += 1;
    r.routeOptions[1].trajectory.warnings.push('x');
  }, { keys: handoffKeys }), [], '--fields handoff 范围不含新增字段');

  // #455 提示只认“仅采样表示变化”：夹带新字段或备用 trajectory 字段变化时不得给提示
  const mirrored = session([richRobot({ teamNumber: '0001', mirrored: true })]);
  const bakedPlusMass = clone(mirrored);
  bakedPlusMass.robots[0].samples = mirrorSamples(bakedPlusMass.robots[0].samples, 8.07);
  bakedPlusMass.robots[0].massKG += 10;
  assert.ok(diffSessions(mirrored, bakedPlusMass).every((d) => d.hint === undefined), '镜像 + massKG 变化不给 #455 提示');
  const bakedPlusRouteEvent = clone(mirrored);
  bakedPlusRouteEvent.robots[0].samples = mirrorSamples(bakedPlusRouteEvent.robots[0].samples, 8.07);
  bakedPlusRouteEvent.robots[0].routeOptions[1].trajectory.events[0].t += 0.5;
  assert.ok(diffSessions(mirrored, bakedPlusRouteEvent).every((d) => d.hint === undefined), '镜像 + 备用 events 变化不给 #455 提示');
});

test('diffRobot: #484 新字段在 #455 仅采样提示、20/21 省略边界（活动与备用）下行为正确', () => {
  const base = session([richRobot()]);
  for (const scope of ['active', 'route']) {
    for (const count of [19, 20, 21]) {
      const t = clone(base);
      const arr = scope === 'active' ? t.robots[0].samples : t.robots[0].routeOptions[1].trajectory.samples;
      arr.slice(1, count + 1).forEach((s) => { s.vx += 1; });
      const d = diffSessions(base, t, { fullSamples: true });
      const prefix = scope === 'active' ? 'robots[1261].samples[' : 'robots[1261].routeOptions[1].trajectory.samples[';
      const idxPaths = d.filter((x) => x.path.startsWith(prefix)).map((x) => x.path);
      assert.equal(idxPaths.length, Math.min(count, 20), `${scope} ${count}：20 条下标上限`);
      assert.equal(idxPaths.at(-1), `${prefix}${Math.min(count, 20)}].vx`, '下标连续从 1 到 20');
      assert.equal(d.filter((x) => /后续省略/.test(String(x.result))).length, count > 20 ? 1 : 0, `${scope} ${count}：省略行边界`);
    }
  }
});

test('verifyPackage: #488 核对单队 fieldId 与自定义场地 field（路径带单队文件名，1e-9 容差）', () => {
  const dir = temp();
  try {
    const base = session([richRobot({ teamNumber: '1261' }), richRobot({ id: 'r2', teamNumber: '225', teamName: '225' })]);
    const baselinePath = join(dir, 'baseline.pb');
    put(dir, 'baseline.pb', jsonText(base));
    const input = (path, text) => ({ path, basename: path.split('/').at(-1), sha256: sha256Bytes(Buffer.from(text)), bytes: Buffer.byteLength(text) });
    const manifest = {
      kind: 'pathblender-handoff-kit', kitVersion: 1, files: [], expect: {}, mirror: {}, field: { widthM: 8.07 },
      teams: [
        { teamNumber: '1261', files: [input('inputs/1261/a.path', '{}')] },
        { teamNumber: '225', files: [input('inputs/225/b.traj', '{}')] },
      ],
    };
    const pkg = join(dir, 'pkg');
    const build = (b = base) => {
      rmSync(pkg, { recursive: true, force: true });
      put(pkg, '完整方案.pb', jsonText({ ...clone(b), savedAt: '2026-12-31T00:00:00.000Z' }));
      for (const team of ['1261', '225']) put(pkg, `各队方案/${team}.pb`, jsonText({ ...clone(b), savedAt: '2026-12-31T00:00:00.000Z', robots: b.robots.filter((r) => r.teamNumber === team) }));
      put(pkg, '原始导入文件/1261/a.path', '{}');
      put(pkg, '原始导入文件/225/b.traj', '{}');
    };
    const failing = (out) => out.checks.filter((c) => !c.ok).map((c) => [c.id, c.differences.map((d) => d.path)]);

    build();
    assert.deepEqual(failing(verifyPackage(manifest, pkg, baselinePath, { fullSamples: true })), [], '未改动对照一致');

    build();
    put(pkg, '各队方案/1261.pb', jsonText({ ...clone(base), fieldId: 'reefscape-2025', robots: [base.robots[0]] }));
    assert.deepEqual(failing(verifyPackage(manifest, pkg, baselinePath, { fullSamples: true })), [['各队方案/1261.pb', ['各队方案/1261.pb.fieldId']]], '单队 fieldId 改到有效 2025 场地即报出');

    // 自定义场地：单队多出 field；或两侧都有自定义场地时仅尺寸变化；1e-9 容差内不报
    build();
    put(pkg, '各队方案/1261.pb', jsonText({ ...clone(base), field: { name: 'P', lengthM: 16.4, widthM: 8.2, ppm: 100, marginM: 0, pixelWidth: 1640, pixelHeight: 820 }, robots: [base.robots[0]] }));
    assert.deepEqual(failing(verifyPackage(manifest, pkg, baselinePath)), [['各队方案/1261.pb', ['各队方案/1261.pb.field']]], '单队自定义场地缺失/多出报在 .field');

    const withField = { ...clone(base), field: { name: 'P', lengthM: 16.4, widthM: 8.2, ppm: 100, marginM: 0, pixelWidth: 1640, pixelHeight: 820 } };
    const baseWithFieldPath = join(dir, 'baseline-custom.pb');
    put(dir, 'baseline-custom.pb', jsonText(withField));
    build(withField);
    put(pkg, '各队方案/1261.pb', jsonText({ ...withField, field: { ...withField.field, widthM: withField.field.widthM + 0.5 }, robots: [withField.robots[0]] }));
    assert.deepEqual(failing(verifyPackage(manifest, pkg, baseWithFieldPath)), [['各队方案/1261.pb', ['各队方案/1261.pb.field']]], '自定义场地 widthM 尺寸变化报在 .field');
    put(pkg, '各队方案/1261.pb', jsonText({ ...withField, field: { ...withField.field, lengthM: withField.field.lengthM + 5e-10 }, robots: [withField.robots[0]] }));
    assert.deepEqual(failing(verifyPackage(manifest, pkg, baseWithFieldPath)), [], '自定义场地尺寸 1e-9 内不误报');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyPackage: #489 fullSamples 透传原始样本与路线库（默认只报摘要、--full-samples 点名下标与 20/21 边界、缺字段防御）', () => {
  const dir = temp();
  try {
    const base = session([richRobot({ teamNumber: '1261' }), richRobot({ id: 'r2', teamNumber: '225', teamName: '225' })]);
    const baselinePath = join(dir, 'baseline.pb');
    put(dir, 'baseline.pb', jsonText(base));
    const manifest = {
      kind: 'pathblender-handoff-kit', kitVersion: 1, files: [], expect: {}, mirror: {}, field: { widthM: 8.07 },
      teams: [
        { teamNumber: '1261', files: [{ path: 'inputs/1261/a.path', basename: 'a.path', sha256: sha256Bytes(Buffer.from('{}')), bytes: 2 }] },
      ].map((t) => ({ teamNumber: t.teamNumber, files: t.files })),
    };
    const pkg = join(dir, 'pkg');
    const build = () => {
      rmSync(pkg, { recursive: true, force: true });
      put(pkg, '完整方案.pb', jsonText(base));
      put(pkg, '各队方案/1261.pb', jsonText({ ...clone(base), robots: [clone(base.robots[0])] }));
      put(pkg, '原始导入文件/1261/a.path', '{}');
    };
    const singleDiffs = (options = {}) => verifyPackage(manifest, pkg, baselinePath, options).checks.find((c) => c.id === '各队方案/1261.pb').differences;
    const singlePaths = (options = {}) => singleDiffs(options).map((d) => d.path);

    build();
    put(pkg, '各队方案/1261.pb', jsonText({ ...clone(base), robots: [{ ...clone(base.robots[0]), samples: base.robots[0].samples.map((s, i) => i === 10 ? { ...s, x: s.x + 0.2 } : s) }] }));
    assert.deepEqual(singlePaths(), ['各队方案/1261.pb.robots[0].samplesDigest'], '活动采样默认只报摘要');
    assert.deepEqual(singlePaths({ fullSamples: true }), ['各队方案/1261.pb.robots[0].samplesDigest', '各队方案/1261.pb.robots[0].samples[10].x'], '活动采样 --full-samples 点名 [10].x');

    build();
    put(pkg, '各队方案/1261.pb', jsonText({ ...clone(base), robots: [{ ...clone(base.robots[0]), routeOptions: base.robots[0].routeOptions.map((o, i) => i === 1 ? { ...o, trajectory: { ...o.trajectory, samples: o.trajectory.samples.map((s, j) => j === 10 ? { ...s, x: s.x + 0.2 } : s) } } : o) }] }));
    assert.deepEqual(singlePaths(), ['各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samplesDigest'], '备用采样默认只报摘要');
    assert.deepEqual(singlePaths({ fullSamples: true }), ['各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samplesDigest', '各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samples[10].x'], '备用采样 --full-samples 点名 [10].x');

    // 20/21 省略边界（活动与备用）
    for (const scope of ['active', 'route']) {
      for (const count of [20, 21]) {
        build();
        const f = clone(base);
        const arr = scope === 'active' ? f.robots[0].samples : f.robots[0].routeOptions[1].trajectory.samples;
        arr.slice(1, count + 1).forEach((s) => { s.vx += 1; });
        put(pkg, '各队方案/1261.pb', jsonText({ ...f, robots: [f.robots[0]] }));
        const d = singleDiffs({ fullSamples: true });
        const idx = d.filter((x) => /\.samples\[\d+\]\.vx$/.test(x.path));
        assert.equal(idx.length, 20, `${scope} ${count}：恰好 20 条采样下标`);
        assert.equal(d.filter((x) => /后续省略/.test(String(x.result))).length, count > 20 ? 1 : 0, `${scope} ${count}：省略行`);
      }
    }

    // 防御：robots 为空数组、robot 缺 samples / routeOptions 字段时 fullSamples 不抛异常
    build();
    put(pkg, '各队方案/1261.pb', jsonText({ ...base, robots: [] }));
    assert.ok(singlePaths({ fullSamples: true }).includes('各队方案/1261.pb.robots.count'));
    put(pkg, '各队方案/1261.pb', jsonText({ ...base, robots: [{ teamNumber: '1261' }] }));
    assert.ok(singlePaths({ fullSamples: true }).length > 0);
    // routeOptions 非数组（防御）也不抛
    put(pkg, '各队方案/1261.pb', jsonText({ ...base, robots: [{ ...clone(base.robots[0]), routeOptions: 'bad' }] }));
    assert.ok(Array.isArray(singlePaths({ fullSamples: true })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('整包联调 #484 残余：真 kit 上 14 项改动经 deserializeSession 保留，真实路径与软链路径 CLI 均退出 1 且路径精确；importFacts 与旧 manifest 一致', NEEDS_CORE, async (t) => {
  const kit = await kitDir();
  const manifest = loadKit(kit);
  const a = join(kit, 'session', 'current-with-checks.pb');
  const original = readFileSync(a, 'utf8');
  const baseObj = JSON.parse(original);
  const currentRobots = baseObj.robots;
  // importFacts 对旧 manifest 逐键逐值吻合（顺序也一致）
  currentRobots.forEach((r, i) => {
    assert.deepEqual(Object.keys(importFacts(r)), Object.keys(manifest.expect.import[i]), `manifest expect.import[${i}] 键集合与顺序`);
    assert.deepEqual(importFacts(r), manifest.expect.import[i], `manifest expect.import[${i}] 值完全一致`);
  });

  const cases = [
    ['活动 massKG +10', (r) => { r.massKG = (typeof r.massKG === 'number' ? r.massKG : 50) + 10; }, ['robots[1261].massKG'], (l) => l.trajectory.massKG === (typeof baseObj.robots[0].massKG === 'number' ? baseObj.robots[0].massKG : 50) + 10],
    ['活动 holonomic 取反', (r) => { r.holonomic = r.holonomic !== true; }, ['robots[1261].holonomic'], (l) => l.trajectory.holonomic === !(baseObj.robots[0].holonomic === true)],
    ['备用 events[0].t +0.5', (r) => { r.routeOptions[1].trajectory.events[0].t += 0.5; }, ['robots[1261].routeOptions[1].trajectory.events'], (l) => Math.abs(l.routeOptions[1].trajectory.events[0].t - (baseObj.robots[0].routeOptions[1].trajectory.events[0].t + 0.5)) < 1e-9],
    ['备用 geometry.lengthM +0.25', (r) => { r.routeOptions[1].trajectory.geometry.lengthM += 0.25; }, ['robots[1261].routeOptions[1].trajectory.geometry.lengthM'], (l) => Math.abs(l.routeOptions[1].trajectory.geometry.lengthM - (baseObj.robots[0].routeOptions[1].trajectory.geometry.lengthM + 0.25)) < 1e-12],
    ['备用 moduleLocations[0].x +0.30', (r) => { r.routeOptions[1].trajectory.moduleLocations[0].x += 0.30; }, ['robots[1261].routeOptions[1].trajectory.moduleLocations[0].x'], (l) => Math.abs(l.routeOptions[1].trajectory.moduleLocations[0].x - (baseObj.robots[0].routeOptions[1].trajectory.moduleLocations[0].x + 0.3)) < 1e-12],
    ['备用 durationS +1', (r) => { r.routeOptions[1].trajectory.durationS += 1; }, ['robots[1261].routeOptions[1].trajectory.durationS'], (l) => Math.abs(l.routeOptions[1].trajectory.durationS - (baseObj.robots[0].routeOptions[1].trajectory.durationS + 1)) < 1e-12],
    ['备用 warnings 追加', (r) => { r.routeOptions[1].trajectory.warnings.push('tampered route warning'); }, ['robots[1261].routeOptions[1].trajectory.warnings'], (l) => l.routeOptions[1].trajectory.warnings.includes('tampered route warning')],
    ['displayName', (r) => { r.displayName = 'Field Crew 1261'; }, ['robots[1261].displayName'], (l) => l.trajectory.displayName === 'Field Crew 1261'],
    ['edited', (r) => { r.edited = r.edited !== true; }, ['robots[1261].edited'], (l) => l.trajectory.edited === (baseObj.robots[0].edited !== true)],
    ['备用 geometrySource', (r) => { r.routeOptions[1].trajectory.geometrySource = r.routeOptions[1].trajectory.geometrySource === 'file' ? 'default' : 'file'; }, ['robots[1261].routeOptions[1].trajectory.geometrySource'], (l) => l.routeOptions[1].trajectory.geometrySource !== baseObj.robots[0].routeOptions[1].trajectory.geometrySource],
    ['备用 gaps', (r) => { r.routeOptions[1].trajectory.gaps = [{ kind: 'gap', startT: 0.5, endT: 1.0 }]; }, ['robots[1261].routeOptions[1].trajectory.gaps'], (l) => l.routeOptions[1].trajectory.gaps?.[0]?.endT === 1.0],
    ['备用 timingSource', (r) => { r.routeOptions[1].trajectory.timingSource = r.routeOptions[1].trajectory.timingSource === 'partial-config' ? 'full-config' : 'partial-config'; }, ['robots[1261].routeOptions[1].trajectory.timingSource'], (l) => l.routeOptions[1].trajectory.timingSource !== baseObj.robots[0].routeOptions[1].trajectory.timingSource],
    ['备用 massKG +10', (r) => { r.routeOptions[1].trajectory.massKG = (r.routeOptions[1].trajectory.massKG ?? 50) + 10; }, ['robots[1261].routeOptions[1].trajectory.massKG'], (l) => Math.abs(l.routeOptions[1].trajectory.massKG - (baseObj.robots[0].routeOptions[1].trajectory.massKG + 10)) < 1e-12],
    ['备用 holonomic', (r) => { r.routeOptions[1].trajectory.holonomic = r.routeOptions[1].trajectory.holonomic !== true; }, ['robots[1261].routeOptions[1].trajectory.holonomic'], (l) => l.routeOptions[1].trajectory.holonomic === !(baseObj.robots[0].routeOptions[1].trajectory.holonomic === true)],
  ];
  const dir = temp();
  try {
    const scriptsLink = join(dir, 'linked-scripts');
    const hasLink = dirSymlinkOrExplain(t, resolve(REPO_ROOT, 'scripts'), scriptsLink);
    const scriptPaths = [SCRIPT];
    if (hasLink) scriptPaths.push(join(scriptsLink, 'release-readiness', 'verify-handoff-result.mjs'));

    for (const [name, mutate, expectedPaths, kept] of cases) {
      const f = clone(baseObj);
      mutate(f.robots[0]);
      assert.ok(kept(core.deserializeSession(JSON.stringify(f)).robots[0]), `${name}：deserializeSession 保留改动`);
      const target = join(dir, 'case.pb');
      put(dir, 'case.pb', jsonText(f));
      for (const sp of scriptPaths) {
        for (const flags of [[], ['--full-samples']]) {
          for (const jsonFlag of [false, true]) {
            const r = cliAt(sp, ['--baseline', a, '--result', target, ...flags, ...(jsonFlag ? ['--json'] : [])]);
            const label = `${name} ${sp === SCRIPT ? '真实路径' : '软链路径'} ${flags.join(' ') || '默认'} ${jsonFlag ? 'json' : 'text'}`;
            assert.equal(r.code, 1, `${label} 必须退出 1（修前退出 0）：${r.out}`);
            if (jsonFlag) assert.deepEqual(JSON.parse(r.out).differences.map((d) => d.path), expectedPaths, label);
            else for (const p of expectedPaths) assert.ok(r.out.includes(`        ${p}\n`), `${label} 文本点名 ${p}`);
          }
        }
        // --fields handoff 不报告新增字段
        const handoff = cliAt(sp, ['--baseline', a, '--result', target, '--fields', 'handoff', '--full-samples', '--json']);
        assert.equal(handoff.code, 0, `${name} --fields handoff 退出 0`);
        assert.deepEqual(JSON.parse(handoff.out).differences, []);
      }
    }

    // --ignore warnings 同时控制活动与备用路线警告（真实与软链路径）
    const w = clone(baseObj);
    w.robots[0].warnings.push('active warning tamper');
    w.robots[0].routeOptions[1].trajectory.warnings.push('route warning tamper');
    put(dir, 'warnings.pb', jsonText(w));
    for (const sp of scriptPaths) {
      assert.equal(cliAt(sp, ['--baseline', a, '--result', join(dir, 'warnings.pb'), '--ignore', 'warnings', '--json']).code, 0, '--ignore warnings 两层都忽略');
      const both = JSON.parse(cliAt(sp, ['--baseline', a, '--result', join(dir, 'warnings.pb'), '--json']).out);
      assert.deepEqual(both.differences.map((d) => d.path).sort(), ['robots[1261].routeOptions[1].trajectory.warnings', 'robots[1261].warnings'].sort());
    }

    // 对照：只改 savedAt/ui + 键序重排 + 备用模块容差内微移 → 退出 0
    const ctrl = clone(baseObj);
    ctrl.savedAt = '2099-01-01T00:00:00.000Z';
    ctrl.ui = { x: 1 };
    ctrl.robots[0].routeOptions[1].trajectory.moduleLocations[0].x += 5e-7;
    ctrl.robots[0].routeOptions[1].trajectory.durationS += 5e-10;
    put(dir, 'ctrl.pb', jsonText(shuffledKeys(ctrl)));
    for (const sp of scriptPaths) {
      for (const flags of [[], ['--full-samples']]) {
        assert.equal(cliAt(sp, ['--baseline', a, '--result', join(dir, 'ctrl.pb'), ...flags]).code, 0, `对照 ${sp === SCRIPT ? '真实' : '软链'} ${flags.join(' ')}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 由 kit 的 current-with-checks.pb 构造含原件与 README、可通过全部 7 项检查的方案包目录。 */
function fullKitPackage(kit, dir) {
  rmSync(dir, { recursive: true, force: true });
  kitDerivedPackage(kit, dir);
  cpSync(join(kit, 'inputs/1261'), join(dir, '原始导入文件/1261'), { recursive: true });
  cpSync(join(kit, 'inputs/225'), join(dir, '原始导入文件/225'), { recursive: true });
  mkdirSync(join(dir, '原始导入文件/3303'), { recursive: true });
  cpSync(join(kit, 'inputs/3303.wpilog'), join(dir, '原始导入文件/3303/3303.wpilog'));
  writeFileSync(join(dir, 'README.md'), '# 方案包\n');
  return dir;
}

test('整包联调 #488：方案包单队 fieldId 改为 reefscape-2025 与自定义场地变化，在 --package 与 --results 下均退出 1 并定位文件与字段', NEEDS_CORE, async (t) => {
  const kit = await kitDir();
  const dir = temp();
  try {
    const scriptsLink = join(dir, 'linked-rr');
    const hasLink = dirSymlinkOrExplain(t, join(REPO_ROOT, 'scripts', 'release-readiness'), scriptsLink);
    const scriptPaths = [SCRIPT];
    if (hasLink) scriptPaths.push(join(scriptsLink, 'verify-handoff-result.mjs'));

    for (const mode of ['--package', '--results']) {
      const baseDir = join(dir, mode === '--package' ? 'pkg' : 'res');
      const pkgDir = mode === '--package' ? baseDir : join(baseDir, 'package');
      const singleFile = join(pkgDir, '各队方案/1261.pb');
      const reset = () => {
        if (mode === '--package') fullKitPackage(kit, pkgDir);
        else {
          rmSync(baseDir, { recursive: true, force: true });
          fullKitPackage(kit, join(baseDir, 'package'));
        }
      };
      const argsFor = (extra = []) => mode === '--package' ? ['--kit', kit, '--package', pkgDir, ...extra] : ['--kit', kit, '--results', baseDir, ...extra];
      const expectedId = mode === '--package' ? '各队方案/1261.pb' : 'package/各队方案/1261.pb';

      reset();
      for (const sp of scriptPaths) {
        assert.equal(cliAt(sp, argsFor([])).code, 0, `${mode} 未改动对照退出 0`);
      }

      // 1) fieldId: rebuilt-2026 → reefscape-2025（真实不同场地，deserializeSession 正常读回）
      reset();
      editJson(pkgDir, '各队方案/1261.pb', (f) => { f.fieldId = 'reefscape-2025'; });
      assert.equal(core.deserializeSession(readFileSync(singleFile, 'utf8')).fieldId, 'reefscape-2025');
      for (const sp of scriptPaths) {
        for (const flags of [[], ['--full-samples']]) {
          const text = cliAt(sp, argsFor(flags));
          assert.equal(text.code, 1, `${mode} fieldId 篡改 ${flags.join(' ')} 退出 1（修前为 0）`);
          assert.ok(text.out.includes(expectedId) && text.out.includes('各队方案/1261.pb.fieldId') && text.out.includes('reefscape-2025'), text.out);
          const j = JSON.parse(cliAt(sp, argsFor([...flags, '--json'])).out);
          assert.equal(j.ok, false);
          assert.deepEqual(failingIds(j), [expectedId], '只有被改的单队文件失败');
          assert.deepEqual(pathsOf(j, expectedId), ['各队方案/1261.pb.fieldId']);
        }
      }

      // 2) 自定义场地 field（单队加入/改变自定义场地）
      reset();
      editJson(pkgDir, '各队方案/1261.pb', (f) => { f.field = { name: 'Custom Practice', lengthM: 15.5, widthM: 8.1, ppm: 100, marginM: 0, pixelWidth: 1550, pixelHeight: 810 }; });
      for (const sp of scriptPaths) {
        const text = cliAt(sp, argsFor(['--full-samples']));
        assert.equal(text.code, 1);
        assert.ok(text.out.includes('各队方案/1261.pb.field'), text.out);
        const j = JSON.parse(cliAt(sp, argsFor(['--full-samples', '--json'])).out);
        assert.deepEqual(failingIds(j), [expectedId]);
        assert.deepEqual(pathsOf(j, expectedId), ['各队方案/1261.pb.field']);
      }
      // 单队自定义场地与基线自定义场地尺寸不同：以 --baseline 给 --package 传自定义场地基线核对 widthM/lengthM
      if (mode === '--package') {
        const customBase = JSON.parse(readFileSync(join(kit, 'session', 'current-with-checks.pb'), 'utf8'));
        customBase.field = { name: 'Custom Practice', lengthM: 15.5, widthM: 8.1, ppm: 100, marginM: 0, pixelWidth: 1550, pixelHeight: 810 };
        const cbPath = join(dir, 'custom-baseline.pb');
        put(dir, 'custom-baseline.pb', jsonText(customBase));
        reset();
        put(pkgDir, '完整方案.pb', jsonText(customBase));
        editJson(pkgDir, '各队方案/1261.pb', (f) => { Object.assign(f, clone(customBase), { field: { ...customBase.field, lengthM: 15.9 }, robots: [clone(customBase.robots[0])] }); });
        const r = JSON.parse(cliAt(SCRIPT, argsFor(['--baseline', cbPath, '--json'])).out);
        assert.equal(cliAt(SCRIPT, argsFor(['--baseline', cbPath])).code, 1);
        assert.deepEqual(pathsOf(r, expectedId), ['各队方案/1261.pb.field']);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('整包联调 #489：方案包单队 --full-samples 在 --package 与 --results（含 package/）、文本与 --json 下点名活动与备用采样下标', NEEDS_CORE, async (t) => {
  const kit = await kitDir();
  const dir = temp();
  try {
    const scriptsLink = join(dir, 'linked-scripts');
    const hasLink = dirSymlinkOrExplain(t, resolve(REPO_ROOT, 'scripts'), scriptsLink);
    const scriptPaths = [SCRIPT];
    if (hasLink) scriptPaths.push(join(scriptsLink, 'release-readiness', 'verify-handoff-result.mjs'));

    for (const mode of ['--package', '--results']) {
      const baseDir = join(dir, mode === '--package' ? 'pkg' : 'res');
      const pkgDir = mode === '--package' ? baseDir : join(baseDir, 'package');
      const reset = () => {
        if (mode === '--package') fullKitPackage(kit, pkgDir);
        else { rmSync(baseDir, { recursive: true, force: true }); fullKitPackage(kit, join(baseDir, 'package')); }
      };
      const argsFor = (extra = []) => mode === '--package' ? ['--kit', kit, '--package', pkgDir, ...extra] : ['--kit', kit, '--results', baseDir, ...extra];
      const expectedId = mode === '--package' ? '各队方案/1261.pb' : 'package/各队方案/1261.pb';
      const ACTIVE_D = '各队方案/1261.pb.robots[0].samplesDigest';
      const ACTIVE_I = '各队方案/1261.pb.robots[0].samples[10].x';
      const ROUTE_D = '各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samplesDigest';
      const ROUTE_I = '各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samples[10].x';

      const scenarios = [
        ['活动 samples[10].x +0.2', (f) => { f.robots[0].samples[10].x += 0.2; }, [ACTIVE_D], [ACTIVE_D, ACTIVE_I]],
        ['备用 routeOptions[1].trajectory.samples[10].x +0.2', (f) => { f.robots[0].routeOptions[1].trajectory.samples[10].x += 0.2; }, [ROUTE_D], [ROUTE_D, ROUTE_I]],
        ['活动与备用同时改', (f) => { f.robots[0].samples[10].x += 0.2; f.robots[0].routeOptions[1].trajectory.samples[10].x += 0.2; }, [ACTIVE_D, ROUTE_D], [ACTIVE_D, ROUTE_D, ACTIVE_I, ROUTE_I]],
      ];
      for (const [name, mutate, defPaths, fullPaths] of scenarios) {
        reset();
        editJson(pkgDir, '各队方案/1261.pb', mutate);
        for (const sp of scriptPaths) {
          for (const [flags, wantPaths] of [[[], defPaths], [['--full-samples'], fullPaths]]) {
            for (const jsonFlag of [true, false]) {
              const r = cliAt(sp, argsFor([...flags, ...(jsonFlag ? ['--json'] : [])]));
              const label = `${mode} ${name} ${sp === SCRIPT ? '真实' : '软链'} ${flags.join(' ') || '默认'} ${jsonFlag ? 'json' : 'text'}`;
              assert.equal(r.code, 1, `${label} 退出 1`);
              if (jsonFlag) {
                const j = JSON.parse(r.out);
                assert.deepEqual(failingIds(j), [expectedId], `${label} 只有该单队文件失败`);
                const got = pathsOf(j, expectedId);
                assert.deepEqual([...got].sort(), [...wantPaths].sort(), label);
              } else {
                for (const p of wantPaths) assert.ok(r.out.includes(`        ${p}\n`), `${label} 文本含 ${p}\n${r.out}`);
                if (!flags.length) assert.ok(!/samples\[10\]\.x/.test(r.out), `${label} 默认模式不泛滥打印采样下标`);
              }
            }
          }
        }
      }

      // 20/21 省略行边界（活动与备用、--package 与 --results、文本与 JSON）
      for (const scope of ['active', 'route']) {
        for (const count of [20, 21]) {
          reset();
          editJson(pkgDir, '各队方案/1261.pb', (f) => {
            const arr = scope === 'active' ? f.robots[0].samples : f.robots[0].routeOptions[1].trajectory.samples;
            arr.slice(1, count + 1).forEach((s) => { s.vx += 1; });
          });
          for (const sp of scriptPaths) {
            const j = JSON.parse(cliAt(sp, argsFor(['--full-samples', '--json'])).out);
            const d = j.checks.find((c) => c.id === expectedId).differences;
            const prefix = scope === 'active' ? '各队方案/1261.pb.robots[0].samples[' : '各队方案/1261.pb.robots[0].routeOptions[1].trajectory.samples[';
            assert.equal(d.filter((x) => x.path.startsWith(prefix)).length, 20, `${mode} ${scope} ${count} 列出 20 个下标`);
            assert.equal(d.filter((x) => /后续省略/.test(String(x.result))).length, count > 20 ? 1 : 0, `${mode} ${scope} ${count} JSON 省略行`);
            const text = cliAt(sp, argsFor(['--full-samples']));
            assert.equal(text.code, 1);
            assert.equal((text.out.match(/后续省略/g) ?? []).length, count > 20 ? 1 : 0, `${mode} ${scope} ${count} 文本省略行`);
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- #504：importFacts sequence 归一化、旧 manifest 兼容与 6 类篡改负对照 --------------

test('importFacts (#504): sequence[].routeId 归一化为稳定 routeRelPath；悬空 routeId 保留 unresolved 哨兵且键序不变', () => {
  const base = libraryRobot({
    routeId: 'k-a',
    startDelayS: 2,
    sequence: { segments: [{ id: 'seg-1', routeId: 'k-a', waitBeforeS: 2 }] },
  });
  const f1 = importFacts(base);
  assert.deepEqual(Object.keys(f1), IMPORT_EXPECT_KEYS, 'importFacts 键集合与顺序不变');
  assert.deepEqual(f1.sequence, [{ routeRelPath: '1261/A.path', waitBeforeS: 2, playS: null }]);

  // 随机重写所有 id 后，importFacts 保持完全一致
  const reId = clone(base);
  reId.routeId = 'uuid-route-a';
  reId.routeOptions[0].id = 'uuid-route-a';
  reId.routeOptions[1].id = 'uuid-route-b';
  reId.sequence.segments[0].id = 'uuid-seg-0';
  reId.sequence.segments[0].routeId = 'uuid-route-a';
  assert.deepEqual(importFacts(reId), f1);

  // 悬空 routeId 不可静默匹配合法路线
  const dangling = clone(reId);
  dangling.sequence.segments[0].routeId = 'ghost-route';
  assert.deepEqual(importFacts(dangling).sequence, [{ routeRelPath: 'unresolved:ghost-route', waitBeforeS: 2, playS: null }]);

  // 显式空编排（停车）保留为 []，与缺失 sequence（null）严格区分
  const parked = clone(reId);
  parked.sequence = { segments: [] };
  assert.deepEqual(importFacts(parked).sequence, []);
});

test('整包联调 diffImport (#504): 真实随机 UUID 编排正对照（新/旧 manifest 均通过）与 6 类篡改负对照全检出', NEEDS_CORE, async () => {
  const kit = await kitDir();
  const newManifest = JSON.parse(readFileSync(join(kit, 'kit-manifest.json'), 'utf8'));
  const current = JSON.parse(readFileSync(join(kit, 'session', 'current-with-checks.pb'), 'utf8'));

  // 模拟 <= beta.33 旧版 kit manifest（expect.import[1].sequence 为 null，startDelayS 为 2）
  const legacyManifest = clone(newManifest);
  legacyManifest.expect.import[1].sequence = null;

  // 正对照 1：新设备随机 UUID（225 经编排时间轴设 +2 s），新旧 manifest 均 0 差异
  const fresh = deviceIds(clone(current));
  assert.deepEqual(diffImport(newManifest, fresh), [], '新 manifest 0 差异');
  assert.deepEqual(diffImport(legacyManifest, fresh), [], '旧 <= beta.33 manifest 向后兼容 0 差异');

  // 正对照 2：用户顺手点开 1261 编排时间轴未改任何参数直接确定（单段活动路线、waitBeforeS=0、无 playS）
  const untouched1261 = clone(fresh);
  untouched1261.robots[0].sequence = { segments: [{ id: 'ui-noop', routeId: untouched1261.robots[0].routeId, waitBeforeS: 0 }] };
  assert.deepEqual(diffImport(newManifest, untouched1261), [], '未改参数的单段活动路线编排不误报');

  // 6 类篡改负对照：新旧 manifest 下全部检出
  const tamperCases = [
    ['225 起步延迟改 0 s', (f) => { f.robots[1].startDelayS = 0; f.robots[1].sequence.segments[0].waitBeforeS = 0; }, ['robots[225].startDelayS', 'robots[225].sequence']],
    ['225 起步延迟改 3 s（仅改编排段）', (f) => { f.robots[1].sequence.segments[0].waitBeforeS = 3; }, ['robots[225].sequence']],
    ['225 裁剪 playS = 1.5 s', (f) => { f.robots[1].sequence.segments[0].playS = 1.5; }, ['robots[225].sequence']],
    ['225 显式空编排（停车 []）', (f) => { f.robots[1].sequence.segments = []; }, ['robots[225].sequence']],
    ['1261 显式空编排（停车 []）', (f) => { f.robots[0].sequence = { segments: [] }; }, ['robots[1261].sequence']],
    ['225 增至两段编排', (f) => { f.robots[1].sequence.segments.push({ id: 'extra', routeId: f.robots[1].routeId, waitBeforeS: 0 }); }, ['robots[225].sequence']],
    ['1261 编排指向非活动路线（Pickup.path）', (f) => {
      const pickup = f.robots[0].routeOptions.find((o) => o.relPath.endsWith('/Pickup.path'));
      f.robots[0].sequence = { segments: [{ id: 'wrong-route', routeId: pickup.id, waitBeforeS: 0 }] };
    }, ['robots[1261].sequence']],
    ['225 编排含悬空 routeId', (f) => { f.robots[1].sequence.segments[0].routeId = 'dangling-uuid'; }, ['robots[225].sequence']],
  ];
  for (const [mLabel, manifest] of [['新 manifest', newManifest], ['旧 manifest', legacyManifest]]) {
    for (const [name, mutate, wantPaths] of tamperCases) {
      const mutant = clone(fresh);
      mutate(mutant);
      const gotPaths = diffImport(manifest, mutant).map((d) => d.path);
      for (const p of wantPaths) {
        assert.ok(gotPaths.includes(p), `${mLabel} · ${name} 应报 ${p}，实际：${JSON.stringify(gotPaths)}`);
      }
    }
  }
});
