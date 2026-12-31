/**
 * Solution package (File ▸ Export Solution Package…): the archive layout,
 * per-team session fidelity, byte-identical original files and the honest
 * video fallback. Canvas/MediaRecorder producers are injected — jsdom has
 * neither — so the tests exercise orchestration, naming and packaging.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REBUILT_2026,
  deserializeSession,
  detectCollisions,
  makeSession,
  parsePathFile,
  type Alliance,
  type SessionTrajectory,
  type Trajectory,
} from '@pathblender/core';
import { robotsForAlliance, robotsForSession, restoreSessionAlliance } from '../src/session-alliance';
import {
  buildSolutionPackage,
  listVideoMimes,
  pickVideoMime,
  recordVideoWithProbe,
  teamArtifacts,
} from '../src/solution-package';
import { createImportOriginalsStore } from '../src/import-originals';
import { readZipDirectory, inflateEntry } from '../src/zip';

const SAMPLE = 30; // samples per second of trajectory

function makeRobot(overrides: {
  name: string;
  teamNumber?: string;
  teamName?: string;
  displayName?: string;
  startDelayS?: number;
  color?: string;
  mirrored?: boolean;
  relPath?: string;
  id?: string;
}): SessionTrajectory {
  const samples: Trajectory['samples'] = [];
  for (let i = 0; i <= 2 * SAMPLE; i++) {
    const t = i / SAMPLE;
    samples.push({ t, x: t, y: t * 0.2, heading: 0, vx: 1, vy: 0, omega: 0 });
  }
  const trajectory: Trajectory = {
    id: overrides.id ?? `traj-${overrides.name}`,
    name: overrides.name,
    teamName: overrides.teamName ?? overrides.name,
    teamNumber: overrides.teamNumber ?? '',
    displayName: overrides.displayName,
    source: 'ghostauto',
    alliance: 'blue',
    samples,
    durationS: 2,
    geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
  };
  return {
    trajectory,
    startDelayS: overrides.startDelayS ?? 0,
    color: overrides.color ?? '#C5A16A',
    visible: true,
    mirrored: overrides.mirrored,
  };
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MP4_BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const TRAJ_BYTES = new TextEncoder().encode('{"original":"ghostauto-bytes"}');

function baseOptions() {
  const teamA = makeRobot({ name: 'runA', teamNumber: '8814', startDelayS: 1.5, color: '#C5A16A', mirrored: true });
  teamA.routeOptions = [{ id: 'r1', relPath: 'blue/runA.ghostauto', trajectory: teamA.trajectory }];
  const teamB = makeRobot({ name: 'runB', teamNumber: '11019', startDelayS: 0, color: '#A28CBA' });
  teamB.routeOptions = [{ id: 'r1', relPath: 'blue/runB.ghostauto', trajectory: teamB.trajectory }];
  const rawA = new File([TRAJ_BYTES], 'runA.ghostauto');
  const rawB = new File([TRAJ_BYTES], 'runB.ghostauto');
  const settings = new File([new TextEncoder().encode('{}')], 'settings.json');
  return {
    robots: [teamA, teamB],
    visibleRobots: [teamA, teamB],
    field: { id: 'rebuilt-2026', name: 'Rebuilt', year: 2026, lengthM: 17.548, widthM: 8.052, autoPeriodS: 20 } as Parameters<typeof buildSolutionPackage>[0]['field'],
    fieldId: 'rebuilt-2026',
    customFieldForSession: undefined,
    rawFiles: new Map([['blue/runA.ghostauto', rawA], ['blue/runB.ghostauto', rawB]]),
    settingsFiles: new Map([['traj-runA', settings]]),
    conflicts: [],
    bounds: [],
    appVersion: '0.0.0-test',
    capture: {
      renderPng: async () => PNG_BYTES,
      recordVideo: async () => ({ bytes: MP4_BYTES, mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' }),
    },
  } as const;
}

describe('team artifacts', () => {
  it('prefers the team number, dedupes collisions, falls back to 队伍A/B', () => {
    const robots = [
      makeRobot({ name: 'a', teamNumber: '8814' }),
      makeRobot({ name: 'b', teamNumber: '8814' }),
      makeRobot({ name: 'c', teamName: '', displayName: 'Alpha' }),
      makeRobot({ name: '', teamName: '' }),
    ];
    const teams = teamArtifacts(robots, new Map(), new Map());
    expect(teams.map((t) => t.dirName)).toEqual(['8814', '8814-2', 'Alpha', '队伍D']);
  });

  it('collects this team\'s raw files by relPath plus the applied settings file', () => {
    const robot = makeRobot({ name: 'runA', teamNumber: '8814' });
    robot.routeOptions = [
      { id: 'r1', relPath: 'blue/runA.ghostauto', trajectory: robot.trajectory },
      { id: 'r2', relPath: 'blue/alt.ghostauto', trajectory: robot.trajectory },
    ];
    robot.profileOptions = [{ id: 'p1', relPath: 'blue/settings.json', profile: { name: 'MK5i', geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 }, moduleLocations: [] } }];
    const rawA = new File([TRAJ_BYTES], 'runA.ghostauto');
    const rawAlt = new File([TRAJ_BYTES], 'alt.ghostauto');
    const rawSettings = new File([TRAJ_BYTES], 'settings.json');
    const rawUnrelated = new File([TRAJ_BYTES], 'other.ghostauto');
    const teams = teamArtifacts(
      [robot],
      new Map([
        ['blue/runA.ghostauto', rawA],
        ['blue/alt.ghostauto', rawAlt],
        ['other/other.ghostauto', rawUnrelated],
      ]),
      new Map([[robot.trajectory.id, rawSettings]]),
    );
    // The profile option's file was never imported into the raw store, so
    // it cannot be included — only what this session actually holds.
    expect(teams[0]!.originalFiles.map((f) => f.relPath)).toEqual([
      'blue/runA.ghostauto',
      'blue/alt.ghostauto',
      'settings.json',
    ]);
  });
});

describe('pickVideoMime', () => {
  it('prefers H.264 mp4, then webm, then nothing', () => {
    expect(pickVideoMime((m) => m.startsWith('video/mp4'))).toMatchObject({ ext: 'mp4' });
    expect(pickVideoMime((m) => m.startsWith('video/webm'))).toMatchObject({ ext: 'webm' });
    expect(pickVideoMime(() => false)).toBeNull();
  });
});

describe('listVideoMimes', () => {
  it('lists every claiming candidate in preference order', () => {
    expect(listVideoMimes((m) => m.startsWith('video/mp4') || m === 'video/webm').map((c) => c.ext))
      .toEqual(['mp4', 'mp4', 'mp4', 'webm']);
    expect(listVideoMimes(() => false)).toEqual([]);
  });
});

describe('recordVideoWithProbe', () => {
  const MP4 = { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' };
  const WEBM = { mime: 'video/webm;codecs=vp9', ext: 'webm' };
  const take = (n: number) => new Uint8Array(n);

  it('probes with a short take before spending the full one', async () => {
    const calls: Array<[string, number]> = [];
    const video = await recordVideoWithProbe(
      async (mime, seconds) => {
        calls.push([mime, seconds]);
        return take(7);
      },
      [MP4, WEBM],
      20,
      1,
    );
    expect(video).toMatchObject({ mime: MP4.mime, ext: 'mp4' });
    expect(calls).toEqual([[MP4.mime, 1], [MP4.mime, 20]]);
  });

  it('skips a codec that claims support yet writes nothing', async () => {
    const video = await recordVideoWithProbe(
      async (mime) => (mime === MP4.mime ? take(0) : take(7)),
      [MP4, WEBM],
      20,
      1,
    );
    expect(video).toMatchObject({ mime: WEBM.mime, ext: 'webm' });
  });

  it('drops a codec whose probe passed but whose full take came back empty', async () => {
    const video = await recordVideoWithProbe(
      async (mime, seconds) => (mime === MP4.mime && seconds > 1 ? take(0) : take(7)),
      [MP4, WEBM],
      20,
      1,
    );
    expect(video).toMatchObject({ mime: WEBM.mime, ext: 'webm' });
  });

  it('records nothing rather than shipping an empty replay', async () => {
    expect(await recordVideoWithProbe(async () => take(0), [MP4, WEBM], 20, 1)).toBeNull();
  });
});

describe('buildSolutionPackage', () => {
  it('packs README, full session, video, overview, per-team sessions and byte-identical originals', async () => {
    const o = baseOptions();
    const result = await buildSolutionPackage({ ...o, capture: { ...o.capture } });
    const dir = readZipDirectory(result.zip);
    const names = dir.map((e) => e.name);
    expect(names).toEqual([
      'README.md',
      '完整方案.pb',
      '回放.mp4',
      '路线总览.png',
      '各队方案/8814.pb',
      '原始导入文件/8814/blue/runA.ghostauto',
      '原始导入文件/8814/settings.json',
      '各队方案/11019.pb',
      '原始导入文件/11019/blue/runB.ghostauto',
    ]);

    // The full session restores with both robots and preserves the delay.
    const full = JSON.parse(new TextDecoder().decode(await inflateEntry(dir[1]!)));
    expect(full.app).toBe('pathblender');
    expect(full.robots).toHaveLength(2);
    expect(full.robots[0].startDelayS).toBeCloseTo(1.5, 9);
    expect(full.robots[0].mirrored).toBe(true);
    const restored = deserializeSession(new TextDecoder().decode(await inflateEntry(dir[1]!)));
    expect(restored.robots).toHaveLength(2);

    // Per-team sessions contain exactly one robot, with delay + color kept.
    const teamA = deserializeSession(new TextDecoder().decode(await inflateEntry(dir[4]!)));
    expect(teamA.robots).toHaveLength(1);
    expect(teamA.robots[0]!.trajectory.teamNumber).toBe('8814');
    expect(teamA.robots[0]!.startDelayS).toBeCloseTo(1.5, 9);
    expect(teamA.robots[0]!.color).toBe('#C5A16A');
    const teamB = deserializeSession(new TextDecoder().decode(await inflateEntry(dir[7]!)));
    expect(teamB.robots[0]!.trajectory.teamNumber).toBe('11019');

    // Original file bytes survive verbatim; video/png ride through as-is.
    expect(Array.from(await inflateEntry(dir[5]!))).toEqual(Array.from(TRAJ_BYTES));
    expect(Array.from(dir[2]!.data)).toEqual(Array.from(MP4_BYTES));
    expect(Array.from(dir[3]!.data)).toEqual(Array.from(PNG_BYTES));

    // The README is bilingual and documents the actual codec.
    const readme = new TextDecoder().decode(await inflateEntry(dir[0]!));
    expect(readme).toContain('Solution Package 方案包');
    expect(readme).toContain('视频');
    expect(readme).toContain('avc1');
    expect(result.suggestedName).toMatch(/^pathblender-solution-\d{4}-\d{2}-\d{2}\.zip$/);
  });

  it('never ships an empty video take (encoder claimed support but produced nothing)', async () => {
    const o = baseOptions();
    const result = await buildSolutionPackage({
      ...o,
      capture: {
        renderPng: async () => PNG_BYTES,
        recordVideo: async () => ({ bytes: new Uint8Array(), mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' }),
      },
    });
    expect(result.entries.every((n) => !n.startsWith('回放.'))).toBe(true);
    expect(result.videoMime).toBeNull();
  });

  it('omits the video honestly when the engine cannot record', async () => {
    const o = baseOptions();
    const result = await buildSolutionPackage({ ...o, capture: { renderPng: async () => PNG_BYTES } });
    expect(result.entries.every((n) => !n.startsWith('回放.'))).toBe(true);
    expect(result.videoMime).toBeNull();
    const dir = readZipDirectory(result.zip);
    const readme = new TextDecoder().decode(await inflateEntry(dir[0]!));
    expect(readme).toContain('未包含');
  });

  it('omits 原始导入文件 folders for teams with no recoverable originals', async () => {
    const o = baseOptions();
    const result = await buildSolutionPackage({
      ...o,
      rawFiles: new Map(),
      settingsFiles: new Map(),
    });
    expect(result.entries.every((n) => !n.startsWith('原始导入文件/'))).toBe(true);
  });

  it('reports progress through the stages', async () => {
    const o = baseOptions();
    const stages: string[] = [];
    await buildSolutionPackage({ ...o, capture: { renderPng: async () => PNG_BYTES } , onProgress: (s) => stages.push(s) });
    expect(stages).toContain('rendering');
    expect(stages).toContain('saving');
  });

  it('hands the UI-language card strings to both the still and the video scene', async () => {
    // The workspace shows "秒" and "还有 n 项"; the package must not quietly
    // revert to "s" / "+n" (the renderer's fallbacks) just because it draws
    // off-screen.
    const o = baseOptions();
    const seen: { secondsLabel?: string; more?: string }[] = [];
    const moreLabel = (n: number) => `还有 ${n} 项`;
    await buildSolutionPackage({
      ...o,
      secondsLabel: '秒',
      moreLabel,
      capture: {
        renderPng: async (scene) => { seen.push({ secondsLabel: scene.secondsLabel, more: scene.moreLabel?.(2) }); return PNG_BYTES; },
        recordVideo: async (scene) => {
          seen.push({ secondsLabel: scene.secondsLabel, more: scene.moreLabel?.(2) });
          return { bytes: MP4_BYTES, mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' };
        },
      },
    });
    expect(seen).toEqual([{ secondsLabel: '秒', more: '还有 2 项' }, { secondsLabel: '秒', more: '还有 2 项' }]);
  });

  it('README keeps the official English field name — exports are data, never localized', async () => {
    const o = baseOptions();
    const result = await buildSolutionPackage({ ...o, capture: { ...o.capture } });
    const dir = readZipDirectory(result.zip);
    const readme = new TextDecoder().decode(await inflateEntry(dir[0]!));
    expect(readme).toContain('Field 场地: Rebuilt 2026'); // raw o.field.name + year
  });

  it('uses originalStore strictly for per-team originals and embeds checkConditions in both full and per-team .pb entries', async () => {
    const o = baseOptions();
    const teamA = o.robots[0]!;
    const teamB = o.robots[1]!;
    const bytesA = new TextEncoder().encode('team-A-Center-bytes');
    const bytesB = new TextEncoder().encode('team-B-Center-bytes-longer');
    const fileA = new File([bytesA], 'Center.ghostauto');
    const fileB = new File([bytesB], 'Center.ghostauto');
    const store = createImportOriginalsStore();
    store.bindFilesToRobot(teamA.trajectory.id, [{ file: fileA, relPath: 'Center.ghostauto' }]);
    // Intentionally leave teamB unbound in store (simulating a .pb-restored team)
    // while giving rawFiles a conflicting relPath entry to verify originalStore never falls back to rawFiles.
    const conflictingRaw = new Map([['blue/runB.ghostauto', fileB]]);
    const artifacts = teamArtifacts(o.robots, conflictingRaw, new Map(), store);
    expect(artifacts[0]!.originalFiles.map((f) => f.relPath)).toEqual(['Center.ghostauto']);
    expect(artifacts[1]!.originalFiles).toEqual([]);

    store.bindFilesToRobot(teamB.trajectory.id, [{ file: fileB, relPath: 'Center.ghostauto' }]);
    const result = await buildSolutionPackage({
      ...o,
      rawFiles: new Map(),
      settingsFiles: new Map(),
      originalStore: store,
      checkConditions: { toleranceS: 0.5, fieldVariant: 'andymark' },
      capture: { ...o.capture },
    });
    const dir = readZipDirectory(result.zip);

    const fullPb = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '完整方案.pb')!)));
    expect(fullPb.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });
    const pbA = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '各队方案/8814.pb')!)));
    const pbB = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '各队方案/11019.pb')!)));
    expect(pbA.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });
    expect(pbB.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });

    const origA = dir.find((e) => e.name === '原始导入文件/8814/Center.ghostauto')!;
    const origB = dir.find((e) => e.name === '原始导入文件/11019/Center.ghostauto')!;
    expect(origA).toBeDefined();
    expect(origB).toBeDefined();
    expect(Array.from(await inflateEntry(origA))).toEqual(Array.from(bytesA));
    expect(Array.from(await inflateEntry(origB))).toEqual(Array.from(bytesB));
  });

  it('keeps mirrored .pb entries un-baked while preview and summary use the mirrored analysis view (#455)', async () => {
    const rawA = readFileSync(resolve(__dirname, '../../../samples/ghostauto/straight_run.ghostauto'));
    const rawB = readFileSync(resolve(__dirname, '../../../samples/ghostauto/stop_and_score.ghostauto'));
    const trajA = parsePathFile(rawA.toString('utf8'), 'straight_run.ghostauto');
    const trajB = parsePathFile(rawB.toString('utf8'), 'stop_and_score.ghostauto');
    const sourceA: SessionTrajectory = {
      ...makeSession(trajA, 0),
      mirrored: true,
      routeId: 'r-0001',
      routeOptions: [{ id: 'r-0001', relPath: '0001/straight_run.ghostauto', trajectory: trajA }],
      profileId: 'p-0001',
      profileOptions: [{
        id: 'p-0001',
        relPath: '0001/settings.json',
        profile: { name: 'Comp', geometry: trajA.geometry, moduleLocations: trajA.moduleLocations },
      }],
      sequence: { segments: [{ id: 's-1', routeId: 'r-0001', waitBeforeS: 0 }] },
    };
    const sourceB: SessionTrajectory = {
      ...makeSession(trajB, 1),
      visible: true,
    };
    const sources = [sourceA, sourceB];
    const store = createImportOriginalsStore();
    store.bindFilesToRobot(sourceA.trajectory.id, [{ file: new File([rawA], 'straight_run.ghostauto'), relPath: 'straight_run.ghostauto' }]);
    store.bindFilesToRobot(sourceB.trajectory.id, [{ file: new File([rawB], 'stop_and_score.ghostauto'), relPath: 'stop_and_score.ghostauto' }]);

    for (const alliance of ['blue', 'red'] as Alliance[]) {
      const displayView = robotsForAlliance(sources, alliance, REBUILT_2026);
      const sessionFrame = robotsForSession(sources, alliance, REBUILT_2026);
      const conflicts = detectCollisions(displayView, { toleranceS: 0.2 });
      expect(conflicts).toHaveLength(0);

      let capturedSceneRobots: SessionTrajectory[] = [];
      const result = await buildSolutionPackage({
        robots: sessionFrame,
        visibleRobots: displayView,
        field: REBUILT_2026,
        fieldId: REBUILT_2026.id,
        customFieldForSession: undefined,
        originalStore: store,
        checkConditions: { toleranceS: 0.2, fieldVariant: 'andymark' },
        conflicts,
        bounds: [],
        obstacleHits: [],
        appVersion: '0.0.0-test',
        capture: {
          renderPng: async (scene) => {
            capturedSceneRobots = scene.robots;
            return PNG_BYTES;
          },
          recordVideo: async () => ({ bytes: MP4_BYTES, mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' }),
        },
      });

      // Preview uses the actual mirrored analysis view.
      expect(capturedSceneRobots[0]!.trajectory.samples[0]!.y)
        .toBeCloseTo(displayView[0]!.trajectory.samples[0]!.y, 10);

      const dir = readZipDirectory(result.zip);
      const readme = new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === 'README.md')!));
      expect(readme).toContain('Collision intervals 碰撞区间: 0');

      // 完整方案.pb restores with exact mirrored poses and 0 collisions.
      const fullPb = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '完整方案.pb')!)));
      const fullScene = restoreSessionAlliance(fullPb);
      expect(fullScene.alliance).toBe(alliance);
      const fullView = robotsForAlliance(fullScene.robots, fullScene.alliance, REBUILT_2026);
      expect(fullView[0]!.mirrored).toBe(true);
      expect(fullView[1]!.mirrored).toBeUndefined();
      expect(fullView[0]!.trajectory.samples[0]!.y).toBeCloseTo(displayView[0]!.trajectory.samples[0]!.y, 10);
      expect(fullView[1]!.trajectory.samples[0]!.y).toBeCloseTo(displayView[1]!.trajectory.samples[0]!.y, 10);
      expect(detectCollisions(fullView, { toleranceS: fullPb.checks.toleranceS })).toHaveLength(0);

      // 各队方案/0001.pb restores solo mirrored geometry, poses, sequence & profile.
      const team1Pb = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '各队方案/0001.pb')!)));
      const team1Scene = restoreSessionAlliance(team1Pb);
      expect(team1Scene.alliance).toBe(alliance);
      const team1View = robotsForAlliance(team1Scene.robots, team1Scene.alliance, REBUILT_2026);
      expect(team1View).toHaveLength(1);
      expect(team1View[0]!.mirrored).toBe(true);
      expect(team1View[0]!.profileId).toBe('p-0001');
      expect(team1View[0]!.sequence).toEqual(sourceA.sequence);
      expect(team1View[0]!.trajectory.geometry).toEqual(trajA.geometry);
      expect(team1View[0]!.trajectory.samples[0]!.y).toBeCloseTo(displayView[0]!.trajectory.samples[0]!.y, 10);
      expect(team1View[0]!.routeOptions![0]!.trajectory.samples[0]!.y).toBeCloseTo(displayView[0]!.routeOptions![0]!.trajectory.samples[0]!.y, 10);

      // 各队方案/0002.pb restores solo un-mirrored geometry & poses.
      const team2Pb = deserializeSession(new TextDecoder().decode(await inflateEntry(dir.find((e) => e.name === '各队方案/0002.pb')!)));
      const team2Scene = restoreSessionAlliance(team2Pb);
      expect(team2Scene.alliance).toBe(alliance);
      const team2View = robotsForAlliance(team2Scene.robots, team2Scene.alliance, REBUILT_2026);
      expect(team2View[0]!.mirrored).toBeUndefined();
      expect(team2View[0]!.trajectory.samples[0]!.y).toBeCloseTo(displayView[1]!.trajectory.samples[0]!.y, 10);

      // Byte-identical original files.
      expect(Array.from(await inflateEntry(dir.find((e) => e.name === '原始导入文件/0001/straight_run.ghostauto')!)))
        .toEqual(Array.from(rawA));
      expect(Array.from(await inflateEntry(dir.find((e) => e.name === '原始导入文件/0002/stop_and_score.ghostauto')!)))
        .toEqual(Array.from(rawB));
    }
  });
});
