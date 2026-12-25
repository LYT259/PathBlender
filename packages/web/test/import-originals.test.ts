/**
 * Import original-file ownership store (issue #432, non-UI module).
 *
 * Behavior contract for Phase 04 wiring into App.tsx and solution-package.ts:
 * real File instances stay bound to the team slot (robotId) and route/profile
 * ids through batches — never keyed globally by relPath — and ZIP paths inside
 * each team's directory are sanitized, deduplicated and collision-free.
 */
import { readFileSync } from 'node:fs';
import { posix as pathPosix, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deserializeSession, makeSession, parsePathFile, serializeSession } from '@pathblender/core';
import type { RobotProfile, SessionTrajectory, Trajectory } from '@pathblender/core';
import { toIncoming } from '../src/dropped-files';
import { robotsFromImport } from '../src/route-library';
import {
  ImportOriginalsStore,
  allocateUniqueZipPath,
  createImportOriginalsStore,
  originalKindForPath,
  sanitizeZipRelativePath,
  type ImportOriginalInput,
  type TeamOriginalFile,
} from '../src/import-originals';

function makeFile(name: string, content: string | Uint8Array, relPath?: string): File {
  const file = new File([content as BlobPart], name);
  if (relPath !== undefined) Object.defineProperty(file, 'webkitRelativePath', { value: relPath });
  return file;
}

function routeOption(id: string, relPath: string, traj: Trajectory) {
  return { id, relPath, trajectory: { ...traj, id: `${id}-traj` } };
}

function makeRobot(id: string, teamNumber = ''): SessionTrajectory {
  const base = makeSession(
    {
      id: `${id}-traj`,
      name: `${id}.ghostauto`,
      teamName: '',
      teamNumber,
      source: 'ghostauto',
      alliance: 'blue',
      samples: [{ t: 0, x: 0, y: 0, heading: 0, vx: 0, vy: 0, omega: 0 }],
      durationS: 1,
      geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
      geometrySource: 'default',
      moduleLocations: [],
      events: [],
      warnings: [],
    },
    0,
  );
  return { ...base, trajectory: { ...base.trajectory, id } };
}

function fakeProfile(name = 'test-profile'): RobotProfile {
  return {
    name,
    geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
    moduleLocations: [],
  };
}

async function fileBytes(file: File): Promise<number[]> {
  return Array.from(new Uint8Array(await file.arrayBuffer()));
}

function expectSafeRelativePath(p: string): void {
  expect(p.length).toBeGreaterThan(0);
  expect(p.startsWith('/')).toBe(false);
  expect(p.endsWith('/')).toBe(false);
  expect(p.includes('\\')).toBe(false);
  // eslint-disable-next-line no-control-regex
  expect(/[\u0000-\u001f\u007f-\u009f]/.test(p)).toBe(false);
  for (const seg of p.split('/')) {
    expect(seg.length).toBeGreaterThan(0);
    expect(seg).not.toBe('.');
    expect(seg).not.toBe('..');
  }
  // Even when placed under 原始导入文件/<dir>/, the resolved path must not escape it.
  const root = `/pkg/原始导入文件/8814`;
  const resolved = pathPosix.normalize(pathPosix.join(root, p));
  const rel = pathPosix.relative(root, resolved);
  expect(rel.length).toBeGreaterThan(0);
  expect(rel === '..' || rel.startsWith(`..${pathPosix.sep}`) || pathPosix.isAbsolute(rel)).toBe(false);
}

function expectSameFiles(actual: readonly TeamOriginalFile[], expected: readonly File[]): void {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((file, i) => {
    expect(actual[i]!.file).toBe(file);
  });
}

function expectUniquePaths(list: TeamOriginalFile[]): void {
  const lower = list.map((f) => f.relPath.toLowerCase());
  expect(new Set(lower).size).toBe(lower.length);
  for (const f of list) expectSafeRelativePath(f.relPath);
}

describe('#432 同名原件归属隔离（正序 / 逆序逐字节）', () => {
  const bytesA = new Uint8Array([1, 2, 3, 0, 255, 10, 13, 77]);
  const bytesB = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);

  it('复现根因对照：旧式全局 relPath→File Map 会让后导入覆盖先导入，新存储不会', async () => {
    const fileA = makeFile('Center.ghostauto', bytesA);
    const fileB = makeFile('Center.ghostauto', bytesB);

    // 旧机制（App.tsx:508 + solution-package.ts:156）：仅按 relPath 为 key。
    const legacyRawFiles = new Map<string, File>();
    legacyRawFiles.set(fileA.name, fileA);
    legacyRawFiles.set(fileB.name, fileB);
    expect(legacyRawFiles.get(fileA.name)).toBe(fileB); // 确认旧机制确实串件

    // 新机制：正序 A → B。
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    store.bindFilesToRobot('robot-A', [{ file: fileA, relPath: fileA.name, routeId: 'ra' }]);
    store.bindFilesToRobot('robot-B', [{ file: fileB, relPath: fileB.name, routeId: 'rb' }]);

    const listA = store.getOriginals('robot-A');
    const listB = store.getOriginals('robot-B');
    expect(listA).toHaveLength(1);
    expect(listB).toHaveLength(1);
    expect(listA[0]!.file).toBe(fileA);
    expect(listB[0]!.file).toBe(fileB);
    expect(await fileBytes(listA[0]!.file)).toEqual(Array.from(bytesA));
    expect(await fileBytes(listB[0]!.file)).toEqual(Array.from(bytesB));
  });

  it('逆序导入（B → A）两份同名 Center.ghostauto：两队仍各自拿到自己的逐字节原件', async () => {
    const fileA = makeFile('Center.ghostauto', bytesA);
    const fileB = makeFile('Center.ghostauto', bytesB);
    const store = new ImportOriginalsStore({ nextId: sequenceIds() });

    store.bindFilesToRobot('robot-B', [{ file: fileB, relPath: 'Center.ghostauto' }]);
    store.bindFilesToRobot('robot-A', [{ file: fileA, relPath: 'Center.ghostauto' }]);

    // 逆序查询也不影响结果与顺序稳定性。
    const firstB = store.getOriginals('robot-B');
    const firstA = store.getOriginals('robot-A');
    expect(firstA[0]!.file).toBe(fileA);
    expect(firstB[0]!.file).toBe(fileB);
    expect(await fileBytes(firstA[0]!.file)).toEqual(Array.from(bytesA));
    expect(await fileBytes(firstB[0]!.file)).toEqual(Array.from(bytesB));
    expect(store.getOriginals('robot-A')).toEqual(firstA);
  });

  it('两次先后导入同名文件夹（webkitRelativePath 完全相同）：批次隔离，relPath 相同也不互借', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });

    // 第一次导入文件夹 deploy（来自目录甲）。
    const files1: ImportOriginalInput[] = toIncoming([
      makeFile('Center.ghostauto', 'team-one-center', 'deploy/Center.ghostauto'),
      makeFile('Alt.traj', 'team-one-alt', 'deploy/sub/Alt.traj'),
      makeFile('settings.json', 'team-one-settings', 'deploy/settings.json'),
    ]);
    const batch1 = store.createBatch('folder', files1);
    const routes1 = files1.slice(0, 2).map((f, i) => ({
      id: `r1-${i}`,
      relPath: f.relPath,
      trajectory: makeRobot('tmp').trajectory,
    }));
    const profiles1 = [{ id: 'p1-0', relPath: 'deploy/settings.json', profile: fakeProfile('one') }];
    const robots1 = robotsFromImport(routes1, profiles1, true, 0);
    expect(robots1).toHaveLength(1);
    store.bindBatchToImportResults(batch1, robots1);

    // 第二次导入另一个同名文件夹 deploy（来自目录乙，relPath 与第一次逐字相同）。
    const files2: ImportOriginalInput[] = toIncoming([
      makeFile('Center.ghostauto', 'team-two-center', 'deploy/Center.ghostauto'),
      makeFile('Alt.traj', 'team-two-alt', 'deploy/sub/Alt.traj'),
      makeFile('settings.json', 'team-two-settings', 'deploy/settings.json'),
    ]);
    const batch2 = store.createBatch('folder', files2);
    const routes2 = files2.slice(0, 2).map((f, i) => ({
      id: `r2-${i}`,
      relPath: f.relPath,
      trajectory: makeRobot('tmp2').trajectory,
    }));
    const profiles2 = [{ id: 'p2-0', relPath: 'deploy/settings.json', profile: fakeProfile('two') }];
    const robots2 = robotsFromImport(routes2, profiles2, true, 1);
    expect(robots2).toHaveLength(1);
    store.bindBatchToImportResults(batch2, robots2);

    const robot1 = robots1[0]!;
    const robot2 = robots2[0]!;
    expect(robot1.trajectory.id).not.toBe(robot2.trajectory.id);
    // 两队的 routeOptions relPath 完全一样（这正是旧实现串件的原因）。
    expect(robot1.routeOptions!.map((r) => r.relPath)).toEqual(robot2.routeOptions!.map((r) => r.relPath));

    const out1 = store.getOriginals(robot1);
    const out2 = store.getOriginals(robot2);
    expectSameFiles(out1, files1.map((f) => f.file));
    expectSameFiles(out2, files2.map((f) => f.file));
    expect(await out1[0]!.file.text()).toBe('team-one-center');
    expect(await out2[0]!.file.text()).toBe('team-two-center');
    expect(await out1[2]!.file.text()).toBe('team-one-settings');
    expect(await out2[2]!.file.text()).toBe('team-two-settings');
    expect(out1.map((f) => f.relPath)).toEqual([
      'deploy/Center.ghostauto',
      'deploy/sub/Alt.traj',
      'deploy/settings.json',
    ]);
    expectUniquePaths(out1);
    expectUniquePaths(out2);
  });

  it('同名同大小同 lastModified 但内容不同的两个 File 实例不会被去重合并', async () => {
    const f1 = new File(['abc'], 'same.traj', { lastModified: 1000 });
    const f2 = new File(['xyz'], 'same.traj', { lastModified: 1000 });
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    store.bindFilesToRobot('r', [
      { file: f1, relPath: 'same.traj' },
      { file: f2, relPath: 'same.traj' },
    ]);
    const out = store.getOriginals('r');
    expect(out).toHaveLength(2);
    expectSameFiles(out, [f1, f2]);
    expect(await out[0]!.file.text()).toBe('abc');
    expect(await out[1]!.file.text()).toBe('xyz');
    expectUniquePaths(out);
  });

  it('同一个 File 实例重复绑定到同一队时按实例去重，只出现一次', () => {
    const f = makeFile('a.ghostauto', 'same');
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const batch = store.createBatch('files', [{ file: f, relPath: 'a.ghostauto' }]);
    const ids = store.entryIdsForBatch(batch);
    store.bindEntriesToRobot(ids, 'r1');
    store.bindEntriesToRobot(ids, 'r1');
    store.bindFilesToRobot('r1', [{ file: f, relPath: 'a.ghostauto' }]);
    expect(store.getOriginals('r1')).toHaveLength(1);
  });
});

describe('批次与实例绑定（散文件 / 文件夹多路线 / routeId / profileId / 未匹配隔离）', () => {
  it('每次导入分配独立 batchId，即使传入完全相同的 File 实例列表', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const files = [makeFile('a.traj', 'x')];
    const b1 = store.createBatch('files', files);
    const b2 = store.createBatch('files', files);
    expect(b1).toBeTruthy();
    expect(b2).toBeTruthy();
    expect(b1).not.toBe(b2);
  });

  it('散文件导入：按 routeId / profileId 精确绑定到各队，routeId 优先于 relPath 巧合', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fA = makeFile('run.ghostauto', 'A-route');
    const pA = makeFile('settings.json', 'A-profile');
    const fB = makeFile('run.ghostauto', 'B-route');
    const batchA = store.createBatch('files');
    store.addToBatch(batchA, [
      { file: fA, relPath: 'run.ghostauto', routeId: 'route-A' },
      { file: pA, relPath: 'settings.json', profileId: 'profile-A' },
    ]);
    const batchB = store.createBatch('files');
    store.addToBatch(batchB, [{ file: fB, relPath: 'run.ghostauto', routeId: 'route-B' }]);

    const robotA = makeRobot('robot-A');
    robotA.routeOptions = [routeOption('route-A', 'run.ghostauto', robotA.trajectory)];
    robotA.profileOptions = [{ id: 'profile-A', relPath: 'settings.json', profile: fakeProfile() }];
    const robotB = makeRobot('robot-B');
    robotB.routeOptions = [routeOption('route-B', 'run.ghostauto', robotB.trajectory)];

    store.bindBatchToImportResults(batchB, [robotB]);
    store.bindBatchToImportResults(batchA, [robotA, robotB]);

    expectSameFiles(store.getOriginals(robotA), [fA, pA]);
    expectSameFiles(store.getOriginals(robotB), [fB]);
    expect(store.getOriginals(robotA)[1]!.profileId).toBe('profile-A');
    expect(store.getOriginals(robotA)[0]!.routeId).toBe('route-A');
  });

  it('文件夹多路线 + 子目录结构：一队多路线全部保留且顺序稳定，bystander 不归属任何队', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const inputs: ImportOriginalInput[] = [
      { file: makeFile('L10.traj', 'ten', '11019/L10.traj'), relPath: '11019/L10.traj' },
      { file: makeFile('L2.traj', 'two', '11019/sub/L2.traj'), relPath: '11019/sub/L2.traj' },
      { file: makeFile('image.png', 'png-bytes', '11019/image.png'), relPath: '11019/image.png' },
      { file: makeFile('broken.traj', 'broken', '11019/broken.traj'), relPath: '11019/broken.traj' },
    ];
    const batch = store.createBatch('folder', inputs);
    const robot = makeRobot('robot-folder');
    robot.routeOptions = [
      routeOption('opt-10', '11019/L10.traj', robot.trajectory),
      routeOption('opt-2', '11019/sub/L2.traj', robot.trajectory),
    ];
    store.bindBatchToImportResults(batch, [robot]);

    const out = store.getOriginals(robot);
    expect(out.map((o) => o.file.name)).toEqual(['L10.traj', 'L2.traj']);
    expect(out.map((o) => o.relPath)).toEqual(['11019/L10.traj', '11019/sub/L2.traj']);
    expect(await out[1]!.file.text()).toBe('two');
    // 再次查询顺序不变（不受 routeOptions 排序或选择当前 routeId 影响）。
    robot.routeId = 'opt-2';
    expect(store.getOriginals(robot).map((o) => o.file.name)).toEqual(['L10.traj', 'L2.traj']);
  });

  it('bindRouteIdsToRobot / bindProfileIdsToRobot / bindEntriesToRobot 支持按已解析 id 绑定（含暂存 profile 后补绑定）', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fR = makeFile('r.ghostauto', 'route');
    const fP1 = makeFile('settings.json', 'p1');
    const fP2 = makeFile('other.json', 'p2');
    const batch = store.createBatch('profiles');
    const [eR, eP1] = store.addToBatch(batch, [
      { file: fR, relPath: 'r.ghostauto', routeId: 'rt-1' },
      { file: fP1, relPath: 'settings.json', profileId: 'pf-1' },
    ]);
    const [eP2] = store.addToBatch(batch, [{ file: fP2, relPath: 'other.json', profileId: 'pf-2' }]);

    expect(store.bindRouteIdsToRobot('robot-1', ['rt-1'])).toBe(1);
    expect(store.bindProfileIdsToRobot('robot-1', ['pf-1'])).toBe(1);
    store.bindEntriesToRobot([eP2!], 'robot-2');
    expectSameFiles(store.getOriginals('robot-1'), [fR, fP1]);
    expectSameFiles(store.getOriginals('robot-2'), [fP2]);
    expect(eR).toBeTruthy();
    expect(eP1).toBeTruthy();
  });

  it('routeId 属于另一队的选项时不会跨批误借（relPath 兜底仅限本批次内）', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const oldFile = makeFile('Center.ghostauto', 'OLD');
    const newFile = makeFile('Center.ghostauto', 'NEW');

    const batchOld = store.createBatch('files');
    store.addToBatch(batchOld, [{ file: oldFile, relPath: 'Center.ghostauto' }]);
    const batchNew = store.createBatch('files');
    store.addToBatch(batchNew, [{ file: newFile, relPath: 'Center.ghostauto' }]);

    const robotOld = makeRobot('robot-old');
    robotOld.routeOptions = [routeOption('opt-old', 'Center.ghostauto', robotOld.trajectory)];
    const robotNew = makeRobot('robot-new');
    robotNew.routeOptions = [routeOption('opt-new', 'Center.ghostauto', robotNew.trajectory)];

    store.bindBatchToImportResults(batchOld, [robotOld]);
    store.bindBatchToImportResults(batchNew, [robotNew]);

    expectSameFiles(store.getOriginals(robotOld), [oldFile]);
    expectSameFiles(store.getOriginals(robotNew), [newFile]);
  });
});

describe('WPILOG / HOOT 导入原件归属', () => {
  it('WPILOG：确认提取后原始 .wpilog File 绑定到对应队伍；同名 .wpilog 两队各自独立', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const logA = makeFile('match.wpilog', new Uint8Array([80, 75, 1, 2]));
    const logB = makeFile('match.wpilog', new Uint8Array([80, 75, 9, 9]));

    const bA = store.createBatch('wpilog', [{ file: logA, relPath: 'logs/match.wpilog' }]);
    const bB = store.createBatch('wpilog', [{ file: logB, relPath: 'logs/match.wpilog' }]);

    const robotA = makeRobot('wpilog-A');
    robotA.routeOptions = [routeOption('wr-A', 'logs/match.wpilog', robotA.trajectory)];
    const robotB = makeRobot('wpilog-B');
    robotB.routeOptions = [routeOption('wr-B', 'logs/match.wpilog', robotB.trajectory)];

    store.bindBatchToImportResults(bA, [robotA]);
    store.bindBatchToImportResults(bB, [robotB]);

    const outA = store.getOriginals(robotA);
    const outB = store.getOriginals(robotB);
    expect(outA).toHaveLength(1);
    expect(outB).toHaveLength(1);
    expect(outA[0]!.kind).toBe('log');
    expect(outA[0]!.file).toBe(logA);
    expect(outB[0]!.file).toBe(logB);
    expect(await fileBytes(outA[0]!.file)).toEqual([80, 75, 1, 2]);
    expect(await fileBytes(outB[0]!.file)).toEqual([80, 75, 9, 9]);
  });

  it('WPILOG：未确认 / 提取失败的日志未绑定到队伍时，任何队都查不到', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const failed = makeFile('bad.wpilog', 'bad');
    const batch = store.createBatch('wpilog', [{ file: failed, relPath: 'bad.wpilog' }]);
    const other = makeRobot('other-team');
    other.routeOptions = [routeOption('or', 'other.wpilog', other.trajectory)];
    store.bindBatchToImportResults(batch, [other]);
    expect(store.getOriginals(other)).toEqual([]);
    expect(store.getOriginals('anyone')).toEqual([]);
    store.releaseBatch(batch);
    expect(store.entryIdsForBatch(batch)).toEqual([]);
  });

  it('HOOT：原始 .hoot 通过转换后的 .wpilog relPath 关联绑定到对应队伍，字节逐字为原始 .hoot', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const hoot1 = makeFile('auto.hoot', new Uint8Array([0x48, 0x4f, 0x4f, 0x54, 1]), 'deploy/auto.hoot');
    const hoot2 = makeFile('auto.hoot', new Uint8Array([0x48, 0x4f, 0x4f, 0x54, 2]), 'deploy/auto.hoot');

    const hb1 = store.createBatch('hoot', [{ file: hoot1, relPath: 'deploy/auto.hoot' }]);
    const hb2 = store.createBatch('hoot', [{ file: hoot2, relPath: 'deploy/auto.hoot' }]);

    const conv1 = makeFile('auto.wpilog', 'converted-1', 'deploy/auto.wpilog');
    const conv2 = makeFile('auto.wpilog', 'converted-2', 'deploy/auto.wpilog');
    store.addHootConversions(hb1, [{ file: conv1, relPath: 'deploy/auto.wpilog' }]);
    store.addHootConversions(hb2, [{ file: conv2, relPath: 'deploy/auto.wpilog' }]);

    const r1 = makeRobot('hoot-r1');
    r1.routeOptions = [routeOption('hr1', 'deploy/auto.wpilog', r1.trajectory)];
    const r2 = makeRobot('hoot-r2');
    r2.routeOptions = [routeOption('hr2', 'deploy/auto.wpilog', r2.trajectory)];

    store.bindBatchToImportResults(hb2, [r2]);
    store.bindBatchToImportResults(hb1, [r1]);

    const out1 = store.getOriginals(r1);
    const out2 = store.getOriginals(r2);
    expectSameFiles(out1, [hoot1]);
    expectSameFiles(out2, [hoot2]);
    expect(await fileBytes(out1[0]!.file)).toEqual([0x48, 0x4f, 0x4f, 0x54, 1]);
    expect(await fileBytes(out2[0]!.file)).toEqual([0x48, 0x4f, 0x4f, 0x54, 2]);
  });

  it('HOOT：可选 includeConverted=true 同时收录原始 .hoot 与转换 .wpilog 且不产生重名路径', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const hoot = makeFile('auto.hoot', 'hoot-bytes', 'auto.hoot');
    const batch = store.createBatch('hoot', [{ file: hoot, relPath: 'auto.hoot' }]);
    const conv = makeFile('auto.wpilog', 'wpilog-bytes', 'auto.wpilog');
    store.addHootConversions(batch, [{ file: conv, relPath: 'auto.wpilog' }], { includeConverted: true });
    const r = makeRobot('hc');
    r.routeOptions = [routeOption('hcr', 'auto.wpilog', r.trajectory)];
    store.bindBatchToImportResults(batch, [r]);
    const out = store.getOriginals(r);
    expectSameFiles(out, [hoot, conv]);
    expectUniquePaths(out);
  });

  it('真实 core 解析样本 + robotsFromImport 全链路：两队同名 Center.ghostauto 不同样本内容不串件', async () => {
    const dir = resolve(__dirname, '../../../samples/ghostauto');
    const sampleA = readFileSync(resolve(dir, 'straight_run.ghostauto'), 'utf8');
    const sampleB = readFileSync(resolve(dir, 'side_lane.ghostauto'), 'utf8');
    const fA = makeFile('Center.ghostauto', sampleA);
    const fB = makeFile('Center.ghostauto', sampleB);
    const tA = parsePathFile(sampleA, 'Center.ghostauto');
    const tB = parsePathFile(sampleB, 'Center.ghostauto');
    const store = createImportOriginalsStore({ nextId: sequenceIds() });

    const routesA = [{ id: 'ra-real', relPath: 'Center.ghostauto', trajectory: tA }];
    const bA = store.createBatch('files');
    store.addToBatch(bA, [{ file: fA, relPath: 'Center.ghostauto', routeId: routesA[0]!.id }]);
    const robotsA = robotsFromImport(routesA, [], false, 0);
    store.bindBatchToImportResults(bA, robotsA);

    const routesB = [{ id: 'rb-real', relPath: 'Center.ghostauto', trajectory: tB }];
    const bB = store.createBatch('files');
    store.addToBatch(bB, [{ file: fB, relPath: 'Center.ghostauto', routeId: routesB[0]!.id }]);
    const robotsB = robotsFromImport(routesB, [], false, 1);
    store.bindBatchToImportResults(bB, robotsB);

    expectSameFiles(store.getOriginals(robotsA[0]!), [fA]);
    expectSameFiles(store.getOriginals(robotsB[0]!), [fB]);
    const gotA = store.getOriginals(robotsA[0]!)[0]!.file;
    const gotB = store.getOriginals(robotsB[0]!)[0]!.file;
    expect(await gotA.text()).toBe(sampleA);
    expect(await gotB.text()).toBe(sampleB);
  });
});

describe('安全 ZIP 路径规范化与队内重名冲突', () => {
  it('sanitizeZipRelativePath 清洗 ../、前导 /、反斜杠、控制字符、空段与 Windows 保留字符', () => {
    expect(sanitizeZipRelativePath('../Center.ghostauto')).toBe('Center.ghostauto');
    expect(sanitizeZipRelativePath('../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipRelativePath('/abs/dir/Center.ghostauto')).toBe('abs/dir/Center.ghostauto');
    expect(sanitizeZipRelativePath('a\\b\\Center.ghostauto')).toBe('a/b/Center.ghostauto');
    expect(sanitizeZipRelativePath('a//b///Center.ghostauto')).toBe('a/b/Center.ghostauto');
    expect(sanitizeZipRelativePath('./a/./b/')).toBe('a/b');
    expect(sanitizeZipRelativePath('C:\\Users\\team\\auto.traj')).not.toMatch(/^[A-Za-z]:/);

    const cleaned = sanitizeZipRelativePath('bad\u0000name\u001f/\u007fweird<>:"|?*.traj');
    expectSafeRelativePath(cleaned);
    expect(cleaned.split('/').includes('..')).toBe(false);
    expect(cleaned).not.toContain('<');

    expect(sanitizeZipRelativePath('', 'fallback.ghostauto')).toBe('fallback.ghostauto');
    expect(sanitizeZipRelativePath('../../', 'fallback.ghostauto')).toBe('fallback.ghostauto');
    expect(sanitizeZipRelativePath('///')).toBe('original');
    expect(sanitizeZipRelativePath('..' + '/..', '../')).toBe('original');

    const longSeg = 'x'.repeat(500) + '.ghostauto';
    const longOut = sanitizeZipRelativePath(`${longSeg}/${longSeg}/${longSeg}`);
    expect(longOut.length).toBeLessThanOrEqual(240);
    expectSafeRelativePath(longOut);
  });

it('Windows 保留设备名（CON/NUL/COM1 等）清洗后可安全解压，中文/Unicode 路径段保留', () => {
    expect(sanitizeZipRelativePath('CON.traj')).toBe('CON_.traj');
    expect(sanitizeZipRelativePath('COM1/path/NUL')).toBe('COM1_/path/NUL_');
    expectSafeRelativePath(sanitizeZipRelativePath('COM1/path/NUL'));
    expect(sanitizeZipRelativePath('254/自动路线/Center.ghostauto')).toBe('254/自动路线/Center.ghostauto');
    expect(sanitizeZipRelativePath('.../a.traj')).toBe('a.traj');
  });

  it('originalKindForPath 按扩展名识别路线、profile 与日志', () => {
    expect(originalKindForPath('a/b.traj')).toBe('route');
    expect(originalKindForPath('Center.GHOSTAUTO')).toBe('route');
    expect(originalKindForPath('x.path')).toBe('route');
    expect(originalKindForPath('x.auto')).toBe('route');
    expect(originalKindForPath('settings.json')).toBe('profile');
    expect(originalKindForPath('choreo/robot.chor')).toBe('profile');
    expect(originalKindForPath('run.wpilog')).toBe('log');
    expect(originalKindForPath('run.hoot')).toBe('log');
    expect(originalKindForPath('readme.txt')).toBe('other');
  });

  it('allocateUniqueZipPath 生成 -2/-3 后缀且大小写不敏感去重', () => {
    const used = new Set<string>();
    expect(allocateUniqueZipPath('sub/Center.ghostauto', used)).toBe('sub/Center.ghostauto');
    expect(allocateUniqueZipPath('sub/Center.ghostauto', used)).toBe('sub/Center-2.ghostauto');
    expect(allocateUniqueZipPath('SUB/center.GHOSTAUTO', used)).toBe('SUB/center-3.GHOSTAUTO');
    expect(allocateUniqueZipPath('settings.json', used)).toBe('settings.json');
    expect(allocateUniqueZipPath('settings.json', used)).toBe('settings-2.json');
  });

  it('同一队内重名冲突：不同内容的多份同名文件以安全 -2/-3 路径共存且字节各自正确', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const f1 = makeFile('Center.ghostauto', 'version-1', '../Center.ghostauto');
    const f2 = makeFile('Center.ghostauto', 'version-2');
    const f3 = makeFile('Center.ghostauto', 'version-3', '/abs/Center.ghostauto');
    const f4 = makeFile('evil.traj', 'traversal', '../../escape.traj');
    const batch = store.createBatch('files', [
      { file: f1, relPath: '../Center.ghostauto' },
      { file: f2, relPath: 'Center.ghostauto' },
      { file: f3, relPath: '/abs/Center.ghostauto' },
      { file: f4, relPath: '../../escape.traj' },
    ]);
    store.bindBatchToRobot(batch, 'teamX');

    const out = store.getOriginals('teamX');
    expect(out).toHaveLength(4);
    expectUniquePaths(out);
    expectSameFiles(out, [f1, f2, f3, f4]);
    expect(out.map((o) => o.relPath)).toEqual([
      'Center.ghostauto',
      'Center-2.ghostauto',
      'abs/Center.ghostauto',
      'escape.traj',
    ]);
    expect(await out[0]!.file.text()).toBe('version-1');
    expect(await out[1]!.file.text()).toBe('version-2');
    expect(await out[2]!.file.text()).toBe('version-3');
    expect(await out[3]!.file.text()).toBe('traversal');
  });
});

describe('后补 settings.json / .chor 替换与保留', () => {
  it('后补新 settings.json 替换该队先前 settings，同时保留路线原件、库内 profile 和其他队的 settings', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const routeA = makeFile('Center.ghostauto', 'route-A-bytes', 'Center.ghostauto');
    const folderProfileA = makeFile('settings.json', 'folder-profile-A', '254/settings.json');
    store.bindFilesToRobot('robot-A', [
      { file: routeA, relPath: 'Center.ghostauto', routeId: 'ra' },
      { file: folderProfileA, relPath: '254/settings.json', kind: 'profile', profileId: 'pa-folder' },
    ]);

    const s1 = makeFile('settings.json', 'uploaded-settings-1');
    const s2 = makeFile('settings.json', 'uploaded-settings-2');
    store.setRobotSettings('robot-A', s1, { profileId: 'pf-upload-1' });
    store.setRobotSettings('robot-B', makeFile('settings.json', 'team-B-settings'));
    expect(store.getOriginals('robot-A').some((o) => o.file === s1)).toBe(true);

    const newProfileId = 'pf-upload-2';
    store.setRobotSettings('robot-A', s2, { profileId: newProfileId });

    const outA = store.getOriginals('robot-A');
    const filesA = outA.map((o) => o.file);
    expect(filesA.includes(routeA)).toBe(true);
    expect(filesA.includes(folderProfileA)).toBe(true);
    expect(filesA.includes(s2)).toBe(true);
    expect(filesA.includes(s1)).toBe(false);
    expect(outA.find((o) => o.file === s2)!.profileId).toBe(newProfileId);
    expect(outA.find((o) => o.file === routeA)!.kind).toBe('route');
    expectUniquePaths(outA);

    const outB = store.getOriginals('robot-B');
    expect(outB).toHaveLength(1);
    expect(await outB[0]!.file.text()).toBe('team-B-settings');
  });

  it('后补 .chor 走同样的替换/保留契约；replace:false 时累加且不产生重名路径', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const route = makeFile('Auto.traj', 'traj-bytes', 'Auto.traj');
    store.bindFilesToRobot('r-chor', [{ file: route, relPath: 'Auto.traj' }]);
    const c1 = makeFile('robot.chor', 'chor-1');
    const c2 = makeFile('robot.chor', 'chor-2');
    store.setRobotSettings('r-chor', c1);
    store.setRobotSettings('r-chor', c2);
    let files = store.getOriginals('r-chor').map((o) => o.file);
    expect(files.includes(route)).toBe(true);
    expect(files.includes(c2)).toBe(true);
    expect(files.includes(c1)).toBe(false);

    const c3 = makeFile('robot.chor', 'chor-3');
    store.setRobotSettings('r-chor', c3, { replace: false });
    const out = store.getOriginals('r-chor');
    files = out.map((o) => o.file);
    expect(files.includes(route)).toBe(true);
    expect(files.includes(c2)).toBe(true);
    expect(files.includes(c3)).toBe(true);
    expectUniquePaths(out);
  });
});

describe('生命周期清理、异步迟到安全与 .pb / 自动保存会话恢复', () => {
  it('releaseRobot 只释放指定 robotId，其他队不受影响，已删除条目不可再被绑定复活', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fA = makeFile('A.ghostauto', 'A');
    const fB = makeFile('B.ghostauto', 'B');
    const idsA = store.bindFilesToRobot('A', [{ file: fA, relPath: 'A.ghostauto' }]);
    store.bindFilesToRobot('B', [{ file: fB, relPath: 'B.ghostauto' }]);

    store.releaseRobot('A');
    expect(store.getOriginals('A')).toEqual([]);
    expectSameFiles(store.getOriginals('B'), [fB]);

    // 再尝试绑定已释放的旧 entryId：无效且不会复活。
    store.bindEntriesToRobot(idsA, 'A');
    expect(store.getOriginals('A')).toEqual([]);
  });

  it('pruneRobots 按当前存活 robotIds 裁剪，只保留存活队伍', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    store.bindFilesToRobot('r1', [{ file: makeFile('1.traj', '1'), relPath: '1.traj' }]);
    store.bindFilesToRobot('r2', [{ file: makeFile('2.traj', '2'), relPath: '2.traj' }]);
    store.bindFilesToRobot('r3', [{ file: makeFile('3.traj', '3'), relPath: '3.traj' }]);

    store.pruneRobots(new Set(['r2', 'r3']));
    expect(store.getOriginals('r1')).toEqual([]);
    expect(store.getOriginals('r2')).toHaveLength(1);
    expect(store.getOriginals('r3')).toHaveLength(1);

    store.pruneRobots([]);
    expect(store.getOriginals('r2')).toEqual([]);
    expect(store.getOriginals('r3')).toEqual([]);
  });

  it('clear() 全量释放（清空 / 切示例 / 打开旧 .pb），且异步迟到的批次写入不会复活已清空绑定', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const batch = store.createBatch('folder', [
      { file: makeFile('L1.traj', 'L1', 'team/L1.traj'), relPath: 'team/L1.traj' },
    ]);
    const inFlightEntryIds = store.addToBatch(batch, [
      { file: makeFile('L2.traj', 'L2', 'team/L2.traj'), relPath: 'team/L2.traj' },
    ]);
    expect(inFlightEntryIds).toHaveLength(1);

    // 模拟用户在 importFiles 仍在 await file.text() 时点击清空 / 打开 .pb。
    store.clear();
    expect(store.getOriginals('team')).toEqual([]);

    // 迟到的异步续体继续调用绑定方法：全部安全 no-op。
    expect(store.addToBatch(batch, [{ file: makeFile('L3.traj', 'L3'), relPath: 'team/L3.traj' }])).toEqual([]);
    store.bindBatchToRobot(batch, 'late-robot');
    const lateRobot = makeRobot('late-robot');
    store.bindBatchToImportResults(batch, [lateRobot]);
    expect(store.getOriginals('late-robot')).toEqual([]);
    expect(store.getOriginals('team')).toEqual([]);
  });

  it('releaseBatch 用于取消联盟确认 / WPILOG / HOOT 对话框：批内已绑定与未绑定条目一并释放', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fKeep = makeFile('keep.traj', 'keep');
    store.bindFilesToRobot('survivor', [{ file: fKeep, relPath: 'keep.traj' }]);

    const batch = store.createBatch('folder', [{ file: makeFile('cancel.traj', 'c', 't/cancel.traj'), relPath: 't/cancel.traj' }]);
    store.bindBatchToRobot(batch, 'partial');
    expect(store.getOriginals('partial')).toHaveLength(1);

    store.releaseBatch(batch);
    expect(store.getOriginals('partial')).toEqual([]);
    expectSameFiles(store.getOriginals('survivor'), [fKeep]);
  });

  it('discardUnassigned 只清除未绑定原件，已绑定队伍的原件保留', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const bound = makeFile('bound.traj', 'b', 'd/bound.traj');
    const loose = makeFile('junk.json', 'j', 'd/junk.json');
    const batch = store.createBatch('folder', [
      { file: bound, relPath: 'd/bound.traj' },
      { file: loose, relPath: 'd/junk.json' },
    ]);
    const r = makeRobot('bound-r');
    r.routeOptions = [routeOption('rb1', 'd/bound.traj', r.trajectory)];
    store.bindBatchToImportResults(batch, [r]);
    store.discardUnassigned(batch);
    expectSameFiles(store.getOriginals(r), [bound]);
  });

  it('真实 .pb（serializeSession→deserializeSession）往返：保留 routeOptions relPath，但 clear() 后即使同 robotId 也返回空列表', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fA = makeFile('Center.ghostauto', 'team-A-original-bytes');
    const inMemoryA = makeRobot('persisted-A');
    inMemoryA.routeOptions = [routeOption('pa1', 'Center.ghostauto', inMemoryA.trajectory)];
    inMemoryA.profileOptions = [{ id: 'ppA', relPath: 'settings.json', profile: fakeProfile() }];
    store.bindFilesToRobot(inMemoryA.trajectory.id, [
      { file: fA, relPath: 'Center.ghostauto', routeId: 'pa1' },
    ], { source: 'files' });

    const pbText = serializeSession([inMemoryA], 'rebuilt-2026');
    const restored = deserializeSession(pbText);
    expect(restored.robots.length).toBeGreaterThan(0);
    const restoredSlot = restored.robots[0]!;
    expect(restoredSlot.trajectory.id).toBe('persisted-A');
    expect(restoredSlot.routeOptions!.map((o) => o.relPath)).toContain('Center.ghostauto');

    // 打开 .pb 时 04 调 clear()（对应 App.tsx:550）：恢复出的槽位即使保留原 robotId 与 relPath 也返回空。
    store.clear();
    expect(store.getOriginals(restoredSlot)).toEqual([]);

    // 再导入另一队同名文件后，恢复槽位（未重新绑定）依然不误借新队的原件。
    const fB = makeFile('Center.ghostauto', 'other-team-new-bytes');
    const other = makeRobot('other-after-restore');
    other.routeOptions = [routeOption('po1', 'Center.ghostauto', other.trajectory)];
    store.bindFilesToRobot(other.trajectory.id, [{ file: fB, relPath: 'Center.ghostauto' }]);
    expect(store.getOriginals(restoredSlot)).toEqual([]);
    expectSameFiles(store.getOriginals(other), [fB]);
  });

  it('恢复队伍只有在重新导入并绑定后才拥有原件；clear() 后同 robotId 也返回空列表', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const oldFile = makeFile('Center.ghostauto', 'old');
    const r = makeRobot('slot-1');
    r.routeOptions = [routeOption('opt-1', 'Center.ghostauto', r.trajectory)];
    store.bindFilesToRobot('slot-1', [{ file: oldFile, relPath: 'Center.ghostauto' }]);
    expect(store.getOriginals(r)).toHaveLength(1);

    // 打开 .pb / 自动保存恢复：全量释放后，旧 robotId 也查不到任何原件。
    store.clear();
    expect(store.getOriginals(r)).toEqual([]);
    expect(store.getOriginals('slot-1')).toEqual([]);

    // 恢复后重新导入新文件：只返回新文件。
    const newFile = makeFile('Center.ghostauto', 're-imported');
    store.bindFilesToRobot('slot-1', [{ file: newFile, relPath: 'Center.ghostauto' }]);
    expectSameFiles(store.getOriginals(r), [newFile]);
  });

  it('未绑定的 .pb 恢复槽位与内存有同名 relPath 的队伍并存时，恢复槽位绝不按 relPath 借件', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fLive = makeFile('Center.ghostauto', 'live-bytes');
    const liveRobot = makeRobot('live-robot');
    liveRobot.routeOptions = [routeOption('live-opt', 'Center.ghostauto', liveRobot.trajectory)];
    store.bindFilesToRobot('live-robot', [{ file: fLive, relPath: 'Center.ghostauto' }]);

    // 从 .pb 打开后加入的另一支队伍（或自动保存恢复的槽位），routeOptions 恰好同名同 relPath。
    const restoredRobot = makeRobot('restored-slot');
    restoredRobot.routeOptions = [routeOption('restored-opt', 'Center.ghostauto', restoredRobot.trajectory)];
    restoredRobot.profileOptions = [{ id: 'rp', relPath: 'settings.json', profile: fakeProfile() }];

    expect(store.getOriginals(restoredRobot)).toEqual([]);
    expectSameFiles(store.getOriginals(liveRobot), [fLive]);
    // 返回副本：调用方修改返回数组不污染后续查询。
    const arr = store.getOriginals(liveRobot);
    arr.length = 0;
    expect(store.getOriginals(liveRobot)).toHaveLength(1);
  });
});

function sequenceIds(): () => string {
  let n = 0;
  return () => `test-id-${++n}`;
}

describe('Phase 04 真实接线形态补充契约', () => {
  it('在解析前先 addToBatch（保留 incoming 顺序）后由 bindBatchToImportResults 回填 routeId / profileId', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const fRoute = makeFile('Center.ghostauto', 'route-bytes', 'team/Center.ghostauto');
    const fProf = makeFile('settings.json', 'profile-bytes', 'team/settings.json');
    // 对应 App.tsx:508 位置：解析完成前先把 incoming 全量按原顺序登记进批次。
    const batch = store.createBatch('folder');
    store.addToBatch(batch, toIncoming([fRoute, fProf]));

    const robot = makeRobot('pre-registered');
    robot.routeOptions = [routeOption('route-late', 'team/Center.ghostauto', robot.trajectory)];
    robot.profileOptions = [{ id: 'prof-late', relPath: 'team/settings.json', profile: fakeProfile() }];
    store.bindBatchToImportResults(batch, [robot]);

    const out = store.getOriginals(robot);
    expectSameFiles(out, [fRoute, fProf]);
    expect(out[0]!.routeId).toBe('route-late');
    expect(out[1]!.profileId).toBe('prof-late');
  });

  it('跨批次暂存 profile（pendingProfilesRef）后并入新队伍时，按 profileId 精确归属而不按 relPath', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const oldProfFile = makeFile('settings.json', 'pending-prof-1');
    const b1 = store.createBatch('profiles');
    store.addToBatch(b1, [{ file: oldProfFile, relPath: 'settings.json', profileId: 'pending-p1' }]);
    // 批次 1 还没有任何队伍，暂时不归属任何队。
    expect(store.getOriginals('any').length).toBe(0);

    const newRouteFile = makeFile('Center.ghostauto', 'new-route');
    const b2 = store.createBatch('files');
    store.addToBatch(b2, [{ file: newRouteFile, relPath: 'Center.ghostauto', routeId: 'new-r1' }]);
    const newRobot = makeRobot('merged-team');
    newRobot.routeOptions = [routeOption('new-r1', 'Center.ghostauto', newRobot.trajectory)];
    newRobot.profileOptions = [
      { id: 'pending-p1', relPath: 'settings.json', profile: fakeProfile('pending') },
      { id: 'new-p2', relPath: 'settings.json', profile: fakeProfile('new') },
    ];
    store.bindBatchToImportResults(b2, [newRobot]);
    // 批次 2 中同名 settings.json（若有）不会被借到；这里用全局 profileId 精确绑定暂存的 pending-p1。
    store.bindProfileIdsToRobot(newRobot.trajectory.id, ['pending-p1']);

    const files = store.getOriginals(newRobot).map((o) => o.file);
    expect(files.includes(oldProfFile)).toBe(true);
    expect(files.includes(newRouteFile)).toBe(true);
    expectUniquePaths(store.getOriginals(newRobot));
  });

  it('跨队查询先后顺序与重复查询不改变任何队的返回内容与路径', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const f1 = makeFile('same.traj', 'one');
    const f2 = makeFile('same.traj', 'two');
    store.bindFilesToRobot('t1', [{ file: f1, relPath: 'sub/same.traj' }]);
    store.bindFilesToRobot('t2', [{ file: f2, relPath: 'sub/same.traj' }]);

    const a1 = store.getOriginals('t1');
    const b1 = store.getOriginals('t2');
    const b2 = store.getOriginals('t2');
    const a2 = store.getOriginals('t1');
    expect(a1).toEqual(a2);
    expect(b1).toEqual(b2);
    expectSameFiles(a1, [f1]);
    expectSameFiles(b1, [f2]);
  });
});

describe('04 推荐接线全链路（与 App.tsx 真实顺序一致）', () => {
  it('散文件 2 条同名路线 + 1 个共享 settings.json：先登记再 tagEntries 回填 id，两个新队各拿各路线并共享配置原件', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const route1 = makeFile('Center.ghostauto', 'route-one');
    const route2 = makeFile('Center.ghostauto', 'route-two');
    const settings = makeFile('settings.json', 'shared-settings');
    const incoming = [
      { file: route1, relPath: 'Center.ghostauto' },
      { file: route2, relPath: 'Center.ghostauto' },
      { file: settings, relPath: 'settings.json' },
    ];

    const batchId = store.createBatch('files', incoming);
    const entryIds = store.entryIdsForBatch(batchId);

    const traj1 = parsePathFile(readFileSync(resolve(__dirname, '../../../samples/ghostauto/straight_run.ghostauto'), 'utf8'), 'Center.ghostauto');
    const traj2 = parsePathFile(readFileSync(resolve(__dirname, '../../../samples/ghostauto/side_lane.ghostauto'), 'utf8'), 'Center.ghostauto');
    const addedRoutes = [
      { id: 'uuid-r1', relPath: 'Center.ghostauto', trajectory: traj1 },
      { id: 'uuid-r2', relPath: 'Center.ghostauto', trajectory: traj2 },
    ];
    const profile = parseRobotProfileForTest();
    const addedProfiles = [{ id: 'uuid-p1', relPath: 'settings.json', profile }];
    store.tagEntries([
      { entryId: entryIds[0]!, routeId: addedRoutes[0]!.id },
      { entryId: entryIds[1]!, routeId: addedRoutes[1]!.id },
      { entryId: entryIds[2]!, profileId: addedProfiles[0]!.id },
    ]);

    const additions = robotsFromImport(addedRoutes, addedProfiles, false, 0);
    expect(additions).toHaveLength(2);
    store.bindBatchToImportResults(batchId, additions);
    // 与 App 对 profileOptions 的共享一致：显式把各队 profileOptions 的 profileId 绑到该队。
    for (const robot of additions) {
      store.bindProfileIdsToRobot(robot.trajectory.id, (robot.profileOptions ?? []).map((p) => p.id));
    }

    const [slot1, slot2] = additions as [SessionTrajectory, SessionTrajectory];
    const out1 = store.getOriginals(slot1);
    const out2 = store.getOriginals(slot2);
    expect(out1.some((o) => o.file === route1)).toBe(true);
    expect(out1.some((o) => o.file === route2)).toBe(false);
    expect(out2.some((o) => o.file === route2)).toBe(true);
    expect(out2.some((o) => o.file === route1)).toBe(false);
    expect(out1.some((o) => o.file === settings)).toBe(true);
    expect(out2.some((o) => o.file === settings)).toBe(true);
    expectUniquePaths(out1);
    expectUniquePaths(out2);
  });
});

function parseRobotProfileForTest(): RobotProfile {
  return fakeProfile('shared');
}

describe('共享原件引用生命周期', () => {
  it('两个槽位共享同一 profile File 时，releaseRobot 一队不影响另一队，全部释放后回收原件', () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const shared = makeFile('settings.json', 'shared-settings-bytes');
    const batch = store.createBatch('profiles', [{ file: shared, relPath: 'settings.json', profileId: 'p-shared' }]);
    store.bindBatchToRobot(batch, 'slot-1');
    store.bindBatchToRobot(batch, 'slot-2');
    expectSameFiles(store.getOriginals('slot-1'), [shared]);
    expectSameFiles(store.getOriginals('slot-2'), [shared]);

    store.releaseRobot('slot-1');
    expect(store.getOriginals('slot-1')).toEqual([]);
    expectSameFiles(store.getOriginals('slot-2'), [shared]);

    store.pruneRobots([]);
    expect(store.getOriginals('slot-2')).toEqual([]);
    // 已全部回收：entryIdsForBatch 也为空。
    expect(store.entryIdsForBatch(batch)).toEqual([]);
  });
});

describe('WPILOG + HOOT 同一确认队列批量绑定', () => {
  it('bindBatchToImportResults 接收 batchId 数组时把 WPILOG 批次与 HOOT 批次的日志原件分别绑到各自路线所属队', async () => {
    const store = createImportOriginalsStore({ nextId: sequenceIds() });
    const wpilogFile = makeFile('match.wpilog', 'wpilog-raw-bytes', 'logs/match.wpilog');
    const hootFile = makeFile('hoot_run.hoot', 'hoot-only-bytes', 'folder/hoot_run.hoot');
    const wBatch = store.createBatch('wpilog', [{ file: wpilogFile, relPath: 'logs/match.wpilog' }]);
    const hBatch = store.createBatch('hoot', [{ file: hootFile, relPath: 'folder/hoot_run.hoot' }]);
    store.addHootConversions(hBatch, [
      { file: makeFile('hoot_run.wpilog', 'converted', 'folder/hoot_run.wpilog'), relPath: 'folder/hoot_run.wpilog' },
    ]);

    const r1 = makeRobot('log-slot-1');
    r1.routeOptions = [routeOption('lr1', 'logs/match.wpilog', r1.trajectory)];
    const r2 = makeRobot('log-slot-2');
    r2.routeOptions = [routeOption('lr2', 'folder/hoot_run.wpilog', r2.trajectory)];

    store.bindBatchToImportResults([wBatch, hBatch], [r1, r2]);
    expectSameFiles(store.getOriginals(r1), [wpilogFile]);
    expectSameFiles(store.getOriginals(r2), [hootFile]);
    expect(await store.getOriginals(r1)[0]!.file.text()).toBe('wpilog-raw-bytes');
    expect(await store.getOriginals(r2)[0]!.file.text()).toBe('hoot-only-bytes');
  });
});
