/**
 * 比对逻辑（纯函数，不碰浏览器）：把“环境 A 导出的东西”与“环境 B 实际打开并重新
 * 保存的东西”逐项对照，输出可读差异。run.mjs 负责跑浏览器，这里只负责判断。
 *
 * 三层对照：
 *   1. 原件层   方案包里 `原始导入文件/<队>/…` 必须与输入逐字节一致；
 *   2. 会话层   .pb 里的队伍归属、活动路线、等待、公差、场地变体、轨迹采样等；
 *   3. 风险层   用 core 从两份 .pb 各自重算碰撞/出界/障碍，对照类型与时间窗。
 *
 * 归一化只做语义允许的两处：`savedAt`（保存时间戳）与 `ui`（手动保存才带的界面状态）；
 * 随机 id 在 A→B 交接中必须原样保留（会话文件持久化 id），只有在“两次独立导入”
 * （同名 Center.ghostauto 正反序）之间才按队号映射后比较。
 */
import { createHash } from 'node:crypto';
import { deserializeSession } from '@pathblender/core';
import { restoreSessionAlliance } from '../../packages/web/src/session-alliance.ts';
import { scanRisks } from './generate-inputs.mjs';

export const IGNORED_TOP_LEVEL = new Set(['savedAt', 'ui']);

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function parseSessionText(text, label) {
  let root;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON：${error?.message ?? error}`);
  }
  const restored = deserializeSession(text);
  return { root, restored };
}

/** 队伍归属键：队号优先，其次显示名、文件名。 */
export function robotKey(robot) {
  const t = robot.trajectory;
  return t.teamNumber || t.displayName || t.name.split('/').pop() || '';
}

function nearlyEqual(a, b, eps = 1e-9) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= eps;
  return a === b;
}

function samplesEqual(a, b, eps) {
  if (a.length !== b.length) return { ok: false, detail: `采样点数 ${a.length} → ${b.length}` };
  for (let i = 0; i < a.length; i++) {
    for (const key of ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega']) {
      if (!nearlyEqual(a[i][key], b[i][key], eps)) {
        return { ok: false, detail: `第 ${i} 个采样点 ${key}: ${a[i][key]} → ${b[i][key]}` };
      }
    }
  }
  return { ok: true, detail: `${a.length} 个采样点逐值一致` };
}

function routeOptionsEqual(a = [], b = [], eps) {
  if (a.length !== b.length) return { ok: false, detail: `路线库条数 ${a.length} → ${b.length}` };
  for (let i = 0; i < a.length; i++) {
    if (a[i].relPath !== b[i].relPath) return { ok: false, detail: `路线库[${i}] relPath ${a[i].relPath} → ${b[i].relPath}` };
    const s = samplesEqual(a[i].trajectory.samples, b[i].trajectory.samples, eps);
    if (!s.ok) return { ok: false, detail: `路线库[${i}] ${a[i].relPath}：${s.detail}` };
  }
  return { ok: true, detail: a.map((o) => o.relPath.split('/').pop()).join(', ') || '（无路线库）' };
}

function profileOptionsEqual(a = [], b = []) {
  if (a.length !== b.length) return { ok: false, detail: `配置条数 ${a.length} → ${b.length}` };
  for (let i = 0; i < a.length; i++) {
    if (a[i].relPath !== b[i].relPath) return { ok: false, detail: `配置[${i}] relPath ${a[i].relPath} → ${b[i].relPath}` };
    if (JSON.stringify(a[i].profile) !== JSON.stringify(b[i].profile)) return { ok: false, detail: `配置[${i}] ${a[i].relPath} 内容不同` };
  }
  return { ok: true, detail: a.map((o) => o.relPath.split('/').pop()).join(', ') || '（无配置）' };
}

function activeRouteName(robot) {
  const current = robot.routeOptions?.find((o) => o.id === robot.routeId) ?? robot.routeOptions?.find((o) => o.trajectory === robot.trajectory);
  return current?.relPath.split('/').pop() ?? robot.trajectory.name.split('/').pop();
}

/** 把一台机器人摊平成“字段 → 值”的可读行（顺序稳定，便于逐行对照）。 */
export function robotRows(robot) {
  const t = robot.trajectory;
  const segments = robot.sequence?.segments ?? [];
  return {
    '队伍归属（队号）': t.teamNumber,
    '来源格式': t.source,
    '路线名称': t.name,
    '活动路线': activeRouteName(robot),
    '路线库': (robot.routeOptions ?? []).map((o) => o.relPath.split('/').pop()).join(', ') || '—',
    '配置库': (robot.profileOptions ?? []).map((o) => o.relPath.split('/').pop()).join(', ') || '—',
    '已选配置': robot.profileOptions?.find((o) => o.id === robot.profileId)?.relPath.split('/').pop() ?? '—',
    '起步等待 s': Number(robot.startDelayS.toFixed(6)),
    '编排段（路线, 段前等待 s）': segments.map((s) => `${(robot.routeOptions?.find((o) => o.id === s.routeId)?.relPath ?? s.routeId).split('/').pop()}, ${Number(s.waitBeforeS.toFixed(6))}`).join(' | ') || '—',
    '可见': robot.visible,
    '镜像': robot.mirrored === true,
    '队伍联盟': robot.teamAlliance ?? 'blue',
    '颜色': robot.color,
    '轨迹时长 s': Number(t.durationS.toFixed(6)),
    '几何': `${t.geometry.lengthM.toFixed(4)}×${t.geometry.widthM.toFixed(4)} (${t.geometrySource})`,
    '时序来源': t.timingSource ?? '—',
    '警告': (t.warnings ?? []).join(' | ') || '—',
    '缺口': (t.gaps ?? []).map((g) => `${g.kind} ${g.startT.toFixed(3)}–${g.endT.toFixed(3)}`).join(' | ') || '—',
    '采样': samplesEqual(t.samples, t.samples).detail,
  };
}

/**
 * 会话层逐队对照。返回差异行数组（空数组 = 一致）。
 * `normalizeIds` 为真时（两次独立导入）把随机 id 映射成队号后再比。
 */
export function diffSessions(refText, actualText, { refLabel = '参考', actualLabel = '实际', normalizeIds = false, ignoreColor = false } = {}) {
  const ref = parseSessionText(refText, refLabel);
  const actual = parseSessionText(actualText, actualLabel);
  const diffs = [];
  const note = (team, field, a, b) => diffs.push({ team, field, ref: a, actual: b });

  if (ref.root.app !== actual.root.app) note('会话', 'app', ref.root.app, actual.root.app);
  if (ref.root.version !== actual.root.version) note('会话', 'version', ref.root.version, actual.root.version);
  if (ref.restored.fieldId !== actual.restored.fieldId) note('会话', '场地', ref.restored.fieldId, actual.restored.fieldId);
  const rc = ref.restored.checks;
  const ac = actual.restored.checks;
  if (Number(rc.toleranceS) !== Number(ac.toleranceS)) note('会话', '公差 s', rc.toleranceS, ac.toleranceS);
  if (rc.fieldVariant !== ac.fieldVariant) note('会话', '场地变体', rc.fieldVariant, ac.fieldVariant);
  if (ac.issues.length > 0) note('会话', '检查条件回退', '无', ac.issues.join(','));
  if (ref.restored.robots.length !== actual.restored.robots.length) {
    note('会话', '队伍数', ref.restored.robots.length, actual.restored.robots.length);
  }
  // 按队伍归属键配对（同一队号出现多次时按先后顺序配），顺序另行核对；
  // 随机 id 只在交接中要求原样保留，不参与配对。
  const pool = actual.restored.robots.map((r, i) => ({ r, i, used: false }));
  const orderRef = ref.restored.robots.map((r) => robotKey(r)).join(' > ');
  const orderActual = actual.restored.robots.map((r) => robotKey(r)).join(' > ');
  if (orderRef !== orderActual) note('会话', '队伍顺序', orderRef, orderActual);

  for (const r of ref.restored.robots) {
    const team = robotKey(r);
    const hit = pool.find((p) => !p.used && robotKey(p.r) === team);
    if (!hit) { note(team, '存在', '在会话中', '缺失'); continue; }
    hit.used = true;
    const a = hit.r;
    if (!normalizeIds) {
      if (r.trajectory.id !== a.trajectory.id) note(team, '轨迹 id（应原样保留）', r.trajectory.id, a.trajectory.id);
      if ((r.routeId ?? null) !== (a.routeId ?? null)) note(team, '活动路线 id', r.routeId ?? '—', a.routeId ?? '—');
    }
    if (r.trajectory.alliance !== a.trajectory.alliance) {
      note(team, '会话联盟', r.trajectory.alliance, a.trajectory.alliance);
    }
    const rr = robotRows(r);
    const ar = robotRows(a);
    for (const field of Object.keys(rr)) {
      if (ignoreColor && field === '颜色') continue;
      if (rr[field] !== ar[field]) note(team, field, String(rr[field]), String(ar[field]));
    }
    // 主轨迹逐值比较（路线库里的副本另有比较；两者不能互相替代）。
    const se = samplesEqual(r.trajectory.samples, a.trajectory.samples, 1e-9);
    if (!se.ok) note(team, '轨迹采样逐值', '—', se.detail);
    const ro = routeOptionsEqual(r.routeOptions, a.routeOptions, 1e-9);
    if (!ro.ok) note(team, '路线库内容', '—', ro.detail);
    const po = profileOptionsEqual(r.profileOptions, a.profileOptions);
    if (!po.ok) note(team, '配置内容', '—', po.detail);
    // 已选配置 id：交接中应原样保留；两次独立导入之间只比“有没有选”。
    if (normalizeIds ? (r.profileId !== undefined) !== (a.profileId !== undefined) : r.profileId !== a.profileId) {
      note(team, '已选配置', r.profileId ?? '—', a.profileId ?? '—');
    }
    if ((r.sequence?.segments.length ?? 0) !== (a.sequence?.segments.length ?? 0)) note(team, '编排段数', r.sequence?.segments.length ?? 0, a.sequence?.segments.length ?? 0);
    if (JSON.stringify(r.trajectory.events) !== JSON.stringify(a.trajectory.events)) note(team, '事件', JSON.stringify(r.trajectory.events), JSON.stringify(a.trajectory.events));
    if (JSON.stringify(r.trajectory.moduleLocations) !== JSON.stringify(a.trajectory.moduleLocations)) {
      note(team, '模块位置', JSON.stringify(r.trajectory.moduleLocations), JSON.stringify(a.trajectory.moduleLocations));
    }
    if ((r.trajectory.massKG ?? null) !== (a.trajectory.massKG ?? null)) note(team, '质量', r.trajectory.massKG ?? '—', a.trajectory.massKG ?? '—');
  }
  for (const p of pool) {
    if (!p.used) note(robotKey(p.r), '存在', '不在参考中', '多出');
  }
  return diffs;
}

/** 从一份 .pb 文本重算风险（经由与 App 一致的 restoreSessionAlliance → 联盟与镜像视图派生）。 */
export function risksFromSession(text, label = 'session') {
  const { restored } = parseSessionText(text, label);
  const scene = restoreSessionAlliance(restored);
  return scanRisks(scene.robots, {
    toleranceS: restored.checks.toleranceS,
    fieldVariant: restored.checks.fieldVariant,
    fieldId: restored.fieldId,
    alliance: scene.alliance,
    field: restored.field,
  });
}

const NUM = (v) => (typeof v === 'number' ? Number(v.toFixed(3)) : v);

function riskRow(kind, r) {
  if (kind === 'pairs') return `${r.relation ?? ''} ${r.a} × ${r.b} [${NUM(r.startT)}, ${NUM(r.endT)}] s 最近 ${NUM(r.minDistanceM)} m @ ${NUM(r.closestT)} s`;
  if (kind === 'bounds') return `${r.team} 出界 [${NUM(r.startT)}, ${NUM(r.endT)}] s 深 ${NUM(r.maxPenetrationM)} m ${r.edges.join('/')}`;
  return `${r.team} 障碍 ${r.obstacle} [${NUM(r.startT)}, ${NUM(r.endT)}] s 深 ${NUM(r.maxPenetrationM)} m`;
}

/** 风险层对照：按队归属命名后逐条比较类型与时间窗（3 位小数 = 界面显示精度）。 */
export function diffRisks(refRisks, actualRisks) {
  const diffs = [];
  for (const kind of ['pairs', 'bounds', 'obstacles']) {
    const a = refRisks[kind].map((r) => riskRow(kind, r)).sort();
    const b = actualRisks[kind].map((r) => riskRow(kind, r)).sort();
    const missing = a.filter((row) => !b.includes(row));
    const extra = b.filter((row) => !a.includes(row));
    for (const row of missing) diffs.push({ team: '风险', field: kind, ref: row, actual: '（缺少）' });
    for (const row of extra) diffs.push({ team: '风险', field: kind, ref: '（无）', actual: row });
  }
  return diffs;
}

/** 把风险集合转成可读行（报告用）。 */
export function riskLines(risks) {
  return {
    pairs: risks.pairs.map((r) => riskRow('pairs', r)),
    bounds: risks.bounds.map((r) => riskRow('bounds', r)),
    obstacles: risks.obstacles.map((r) => riskRow('obstacles', r)),
  };
}

/** 原件层：方案包解包目录里的原件必须与输入逐字节一致。 */
export function diffOriginals(expected, unpackedDir, readBytes) {
  const diffs = [];
  const seen = [];
  for (const entry of expected) {
    const abs = `${unpackedDir}/${entry.zipPath}`;
    let bytes;
    try {
      bytes = readBytes(abs);
    } catch {
      diffs.push({ team: entry.team, field: entry.zipPath, ref: entry.sha256.slice(0, 12), actual: '（解包目录中缺失）' });
      continue;
    }
    const digest = sha256(bytes);
    seen.push({ team: entry.team, path: entry.zipPath, bytes: bytes.length, sha256: digest, ok: digest === entry.sha256 && bytes.length === entry.bytes });
    if (digest !== entry.sha256) diffs.push({ team: entry.team, field: entry.zipPath, ref: `${entry.bytes} B sha256=${entry.sha256.slice(0, 16)}…`, actual: `${bytes.length} B sha256=${digest.slice(0, 16)}…` });
  }
  return { diffs, seen };
}

export function formatDiff(d) {
  return `${d.team} · ${d.field}：${d.ref} → ${d.actual}`;
}
