/**
 * scripts/field-handoff 的纯函数层回归（不启动浏览器）：
 * - WPILOG 写入器产出的合成日志能被产品自己的解析器读成“位姿 + 自动时段 + 数据缺口”；
 * - 输入生成器的设计前提成立，PathPlanner 输入与官方参考夹具逐字节一致；
 * - 三层比对（会话层 / 重算风险层 / 原件层）对每一种篡改都能给出可读差异，
 *   对语义允许的差异（保存时间、界面状态、两次独立导入的随机 id）不误报。
 *
 * 浏览器端到端（真实构建、真实 Chrome、断网、换环境重开）见
 * `node scripts/field-handoff/run.mjs`，这里只守比对逻辑本身。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  REBUILT_2026,
  extractWpilogTrajectory,
  inspectWpilog,
  makeSession,
  parsePathFile,
  serializeSession,
} from '@pathblender/core';
import { robotsForSession } from '../src/session-alliance';
import { buildRobotLog, controlWordBytes } from '../../../scripts/field-handoff/wpilog-writer.mjs';
import {
  ADJUSTMENTS,
  LOG_DESIGN,
  TEAMS,
  generateInputs,
  logPoses,
  sha256,
} from '../../../scripts/field-handoff/generate-inputs.mjs';
import {
  diffOriginals,
  diffRisks,
  diffSessions,
  risksFromSession,
  robotRows,
} from '../../../scripts/field-handoff/compare.mjs';

const samples = resolve(__dirname, '../../../samples');
const ghost = (name: string) => parsePathFile(readFileSync(resolve(samples, 'ghostauto', name), 'utf8'), name);

/** 两队会话：0001 带 2 s 起步等待，检查条件非默认值。 */
function buildSessionText() {
  const a = makeSession(ghost('straight_run.ghostauto'), 0);
  a.startDelayS = 2;
  const b = makeSession(ghost('stop_and_score.ghostauto'), 1);
  return serializeSession([a, b], 'rebuilt-2026', undefined, {
    checkConditions: { toleranceS: 0.5, fieldVariant: 'andymark' },
  });
}

/**
 * 同一次导出的派生副本：解析器每次导入都会生成新的随机 id，所以比对用的两份文本
 * 必须来自同一份基础会话（对应“环境 A 导出 → 环境 B 重存”的 id 保留语义）。
 */
const baseText = buildSessionText();
function sessionText(mutate: (obj: Record<string, any>) => void = () => {}) {
  const obj = JSON.parse(baseText);
  mutate(obj);
  return JSON.stringify(obj, null, 2);
}

describe('field-handoff · WPILOG 写入器', () => {
  it('ControlWord 位域：autonomous + enabled 只置位 56 与 58', () => {
    expect(controlWordBytes(1, true)).toEqual([0, 0, 0, 0, 0, 0, 0, 5]);
    expect(controlWordBytes(2, false)).toEqual([0, 0, 0, 0, 0, 0, 0, 2]);
  });

  it('合成日志被产品解析为：位姿条目 + ControlWord 自动时段 + 一处数据缺口', () => {
    const bytes = buildRobotLog({
      autoStartS: LOG_DESIGN.autoStartS,
      autoEndS: LOG_DESIGN.autoEndS,
      poses: logPoses(),
    });
    const inspection = inspectWpilog(bytes, '3303.wpilog');
    expect(inspection.candidates.map((c) => [c.entryName, c.kind])).toEqual([['NT:/Drivetrain/Pose', 'struct-pose']]);
    expect(inspection.autoIntervals).toHaveLength(1);
    expect(inspection.autoIntervals[0]!.startUs).toBe(1_000_000);
    expect(inspection.autoIntervals[0]!.endUs).toBe(9_000_000);
    expect(inspection.autoIntervals[0]!.source).toMatch(/ControlWord/);

    const trajectory = extractWpilogTrajectory(bytes, inspection, {
      pose: { mode: 'candidate', entryId: inspection.candidates[0]!.entryId, elementIndex: 0 },
      interval: { mode: 'auto', index: 0 },
      lengthUnit: 'm',
      headingUnit: 'rad',
      frameOrigin: 'blue',
      name: '3303.wpilog',
    });
    expect(trajectory.teamNumber).toBe(TEAMS.wpilog.number);
    expect(trajectory.gaps).toEqual([{ startT: LOG_DESIGN.gap.startS, endT: LOG_DESIGN.gap.endS, kind: 'gap' }]);
    expect(trajectory.warnings).toContainEqual(expect.stringMatching(/^data gap 0\.80 s at t=4\.00 s/));
    expect(trajectory.warnings).toContainEqual(expect.stringMatching(/^last 0\.30 s of the interval have no pose coverage/));
  });
});

describe('field-handoff · 输入生成器', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-field-handoff-test-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = generateInputs({ outDir: dir });

  it('PathPlanner 输入与仓库记录的官方参考夹具 SHA-256 一致', () => {
    // samples/pathplanner/reference/README.md 记录的上游哈希（v2025.2.7，仓库 LF blob）。
    // Windows runner 检出时默认 core.autocrlf 会将文本夹具转为 CRLF：先核对写出文件及 manifest
    // 与本机检出原件逐字节一致，再按 LF 归一化核对仓库固定 SHA-256（与 pathplanner-reference.test.ts 同口径，#495）。
    const expected: Array<[string, string, string]> = [
      ['1261/deploy/pathplanner/autos/Example Auto.auto', 'Example Auto.auto', 'fa5a1e34ba44e20637ff1f0a0d4c58879550abccb84acedbe897bbc6a4e3fdb1'],
      ['1261/deploy/pathplanner/paths/Pickup.path', 'Pickup.path', 'cd8d84c892f581703c9a3fd590c5153015a31da1d4e32877430de347d5393b46'],
      ['1261/deploy/pathplanner/paths/Score.path', 'Score.path', '2c9677bf72408e2d4228e45ffae505b97faaef292fd72d0aa5e18f83fd86f145'],
      ['1261/deploy/pathplanner/settings.json', 'settings.json', 'ded3e52d3c063e3eaf65096eabcabfced4fbd20f8a56433e3ee3dc9fc15bb3d1'],
    ];
    for (const [path, refName, lfDigest] of expected) {
      const entry = manifest.files.find((f) => f.path === path)!;
      expect(entry, path).toBeDefined();
      const writtenBytes = readFileSync(join(dir, 'inputs', path));
      const sourceBytes = readFileSync(resolve(samples, 'pathplanner/reference', refName));
      expect(sha256(writtenBytes), `${path} (written vs checkout bytes)`).toBe(sha256(sourceBytes));
      expect(entry.sha256, `${path} (manifest vs written bytes)`).toBe(sha256(writtenBytes));
      const normalized = Buffer.from(writtenBytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
      expect(sha256(normalized), `${path} (LF-normalized vs repo pin)`).toBe(lfDigest);
    }
  });

  it('设计前提：恰好一处已知碰撞 1261×3303，延迟后消失，另有 1261×225 两处', () => {
    const pairs = manifest.expected.risks.pairs.map((p) => `${p.a}×${p.b}`);
    expect(pairs).toEqual(['1261×225', '1261×3303', '1261×225']);
    expect(manifest.expected.knownCollision).toMatchObject({ a: '1261', b: '3303', relation: 'teammates' });
    const after = manifest.expected.afterResolveDelay.pairs.map((p) => `${p.a}×${p.b}`);
    expect(after).toEqual(['1261×225', '1261×225']);
    expect(manifest.expected.afterResolveDelay.delayS).toBe(ADJUSTMENTS.resolveWpilogDelayS);
  });

  it('两队的 Center.ghostauto 同名不同字节', () => {
    const [first, second] = manifest.expected.samename.teams;
    const a = manifest.files.find((f) => f.path === first!.path)!;
    const b = manifest.files.find((f) => f.path === second!.path)!;
    expect(a.path.split('/').pop()).toBe('Center.ghostauto');
    expect(b.path.split('/').pop()).toBe('Center.ghostauto');
    expect(a.sha256).not.toBe(b.sha256);
  });
});

describe('field-handoff · 会话层比对', () => {
  it('完全一致 / 只差保存时间与界面状态 → 无差异', () => {
    expect(diffSessions(sessionText(), sessionText())).toEqual([]);
    const later = sessionText((obj) => { obj.savedAt = '2099-01-01T00:00:00.000Z'; obj.ui = { selectedId: 'x', t: 3, playbackRange: 'full' }; });
    expect(diffSessions(sessionText(), later)).toEqual([]);
  });

  it('起步等待被改 → 报出队伍与前后值', () => {
    const diffs = diffSessions(sessionText(), sessionText((obj) => { obj.robots[0].startDelayS = 0; }));
    expect(diffs.map((d) => [d.team, d.field])).toEqual([['0001', '起步等待 s']]);
    expect(diffs[0]).toMatchObject({ ref: '2', actual: '0' });
  });

  it('公差 / 场地变体被改 → 各报一条', () => {
    const tolerance = diffSessions(sessionText(), sessionText((obj) => { obj.checks.toleranceS = 0; }));
    expect(tolerance.map((d) => d.field)).toEqual(['公差 s']);
    const variant = diffSessions(sessionText(), sessionText((obj) => { obj.checks.fieldVariant = 'welded'; }));
    expect(variant.map((d) => d.field)).toEqual(['场地变体']);
  });

  it('主轨迹单个采样点被改 → 逐值比较报出位置', () => {
    const diffs = diffSessions(sessionText(), sessionText((obj) => { obj.robots[1].samples[10].y += 0.01; }));
    expect(diffs.map((d) => [d.team, d.field])).toEqual([['0002', '轨迹采样逐值']]);
    expect(diffs[0]!.actual).toMatch(/^第 10 个采样点 y: /);
  });

  it('队伍被删 / 多出 → 报队伍数与缺失', () => {
    const dropped = diffSessions(sessionText(), sessionText((obj) => { obj.robots.pop(); }));
    // 队伍数、队伍顺序、缺失的队，三方面都应报出。
    expect(dropped.map((d) => d.field)).toEqual(['队伍数', '队伍顺序', '存在']);
    expect(dropped[2]).toMatchObject({ team: '0002', ref: '在会话中', actual: '缺失' });
    const extra = diffSessions(sessionText((obj) => { obj.robots.pop(); }), sessionText());
    expect(extra.some((d) => d.field === '存在' && d.actual === '多出')).toBe(true);
  });

  it('轨迹 id 在交接中被改 → 报出（id 应原样保留）', () => {
    const diffs = diffSessions(sessionText(), sessionText((obj) => { obj.robots[0].id = 'another-id'; }));
    expect(diffs.map((d) => d.field)).toEqual(['轨迹 id（应原样保留）']);
  });

  it('两次独立导入：随机 id 不同，按队号归一化后一致；不归一化则报差异', () => {
    // 模拟“同一批文件在另一台机器上独立导入”：只有 id / 槽位色不同。
    const a = sessionText();
    const b = sessionText((obj) => {
      for (const robot of obj.robots) {
        robot.id = `fresh-${robot.teamNumber}`;
        robot.routeId = `fresh-route-${robot.teamNumber}`;
        robot.routeOptions = robot.routeOptions?.map((o: Record<string, unknown>) => ({ ...o, id: `fresh-route-${robot.teamNumber}` }));
        robot.color = '#FFFFFF';
      }
    });
    expect(diffSessions(a, b, { normalizeIds: true, ignoreColor: true })).toEqual([]);
    expect(diffSessions(a, b).length).toBeGreaterThan(0);
  });

  it('robotRows 给出可读的逐队字段（含等待、警告、缺口）', () => {
    const rows = robotRows(makeSession(ghost('straight_run.ghostauto'), 0));
    expect(rows['队伍归属（队号）']).toBe('0001');
    expect(rows['起步等待 s']).toBe(0);
    expect(rows['来源格式']).toBe('ghostauto');
  });
});

describe('field-handoff · 重算风险层比对', () => {
  it('同一份 .pb 重算 → 无差异；公差被改 → 碰撞时间窗差异被报出', () => {
    const base = sessionText();
    expect(diffRisks(risksFromSession(base), risksFromSession(base))).toEqual([]);
    const loosened = sessionText((obj) => { obj.checks.toleranceS = 0; });
    const diffs = diffRisks(risksFromSession(base), risksFromSession(loosened));
    expect(diffs.every((d) => d.field === 'pairs')).toBe(true);
    expect(diffs.length).toBeGreaterThan(0);
    expect(diffs[0]!.ref).toMatch(/0001 × 0002 \[/);
  });

  it('镜像会话（蓝方与红方）重算风险精确消除 0001 × 0002 碰撞，取消镜像后恢复', () => {
    const a = { ...makeSession(ghost('straight_run.ghostauto'), 0), mirrored: true };
    const b = makeSession(ghost('stop_and_score.ghostauto'), 1);
    for (const alliance of ['blue', 'red'] as const) {
      const mirroredText = serializeSession(
        robotsForSession([a, b], alliance, REBUILT_2026),
        REBUILT_2026.id,
        undefined,
        { checkConditions: { toleranceS: 0, fieldVariant: 'welded' } },
      );
      expect(risksFromSession(mirroredText).pairs).toHaveLength(0);

      const unmirroredText = serializeSession(
        robotsForSession([{ ...a, mirrored: undefined }, b], alliance, REBUILT_2026),
        REBUILT_2026.id,
        undefined,
        { checkConditions: { toleranceS: 0, fieldVariant: 'welded' } },
      );
      const pairs = risksFromSession(unmirroredText).pairs;
      expect(pairs).toHaveLength(1);
      expect(pairs[0]!.startT).toBeCloseTo(3.84, 2);
      expect(pairs[0]!.endT).toBeCloseTo(5.32, 2);
      expect(diffSessions(mirroredText, unmirroredText).some((d) => d.field === '镜像')).toBe(true);
    }
  });
});

describe('field-handoff · 原件层比对', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-field-handoff-orig-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = readFileSync(resolve(samples, 'ghostauto', 'straight_run.ghostauto'));
  writeFileSync(join(dir, 'Center.ghostauto'), bytes);
  const entry = { team: '0001', zipPath: 'Center.ghostauto', sha256: sha256(bytes), bytes: bytes.length };

  it('逐字节一致 → 通过；一个字节被改 → 报出前后摘要；缺失 → 报出', () => {
    const ok = diffOriginals([entry], dir, (p) => readFileSync(p));
    expect(ok.diffs).toEqual([]);
    expect(ok.seen[0]).toMatchObject({ ok: true, bytes: bytes.length });

    writeFileSync(join(dir, 'Center.ghostauto'), Buffer.from(bytes).map((v, i) => (i === 40 ? v ^ 0x01 : v)));
    const tampered = diffOriginals([entry], dir, (p) => readFileSync(p));
    expect(tampered.diffs).toHaveLength(1);
    expect(tampered.diffs[0]).toMatchObject({ team: '0001', field: 'Center.ghostauto' });
    expect(tampered.diffs[0]!.ref).toContain(`${bytes.length} B`);
    expect(tampered.diffs[0]!.actual).not.toContain(`sha256=${entry.sha256.slice(0, 16)}`);

    const missing = diffOriginals([{ ...entry, zipPath: 'elsewhere/Center.ghostauto' }], dir, (p) => readFileSync(p));
    expect(missing.diffs[0]!.actual).toBe('（解包目录中缺失）');
  });
});
