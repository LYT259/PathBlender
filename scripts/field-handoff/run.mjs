/**
 * 赛场离线交接回归入口：把“陌生 FRC 策略手拿到三队材料 → 离线检查与调整 → 把方案
 * 交给另一台电脑”做成一条可反复运行的命令。驱动的是真实构建产物 + 真实无头 Chrome，
 * 走用户真实的指针路径（文件菜单、文件夹选择器、编排时间轴、拖放导入）。
 *
 *   node scripts/field-handoff/run.mjs [--work <目录>] [--dist <完整构建目录>]
 *                                      [--viewer-dist <viewer 构建目录>]
 *                                      [--tamper original-bytes|start-delay|tolerance|trajectory|drop-team]
 *                                      [--skip-build]
 *
 * 不给 --dist / --viewer-dist 时，会用 vite 在工作目录里各构建一份隔离产物（不改
 * 仓库内任何受控文件；等价于 `npm run build -w @pathblender/web` 的 vite 步骤，只是
 * 跳过会改写受控 sw.js 的 set-sw-version 与发布用的法律文件复制）。
 *
 * 退出码：0 = 全部检查通过；1 = 有检查项失败（负对照 `--tamper` 的“预期失败”也是 1，
 * 报告首行会写明是故意篡改）；2 = 环境/用法错误（缺依赖、构建失败、输入设计不成立）；
 * 3 = 仅负对照：篡改没有被检出（比对逻辑有漏洞）。
 *
 * “换机”说明：环境 B 是同一台机器上的独立 Chrome 配置 + 独立应用副本 + 独立端口，
 * 只**模拟**换机；只有第二台实体电脑跑过才能写“跨机通过”，本脚本不会这样宣称。
 * 已安装的桌面应用不在本脚本自动化范围内（见 README 人工清单）。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloneDirectory, fileSizes, openEnvironment } from './browser-env.mjs';
import { diffRisks, diffSessions, parseSessionText, risksFromSession, riskLines, robotRows, sha256 } from './compare.mjs';
import { ADJUSTMENTS, TEAMS, generateInputs } from './generate-inputs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');

/* ------------------------------------------------------------------ */
/* 参数与报告                                                          */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const has = (name) => argv.includes(name);
const TAMPER_MODES = ['original-bytes', 'start-delay', 'tolerance', 'trajectory', 'drop-team'];
const tamper = flag('--tamper');
if (tamper !== undefined && !TAMPER_MODES.includes(tamper)) {
  console.error(`--tamper 只支持：${TAMPER_MODES.join(' | ')}`);
  process.exit(2);
}
if (has('--help') || has('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const results = [];
const notes = [];
let group = '';
// 编排脚本自身若有漏 await 的 Promise，记录下来并以退出码 2 收尾，不让它伪装成检查结果。
let orchestrationError = null;
process.on('unhandledRejection', (error) => {
  orchestrationError = error;
  console.error(`[编排脚本异常：未处理的 Promise 拒绝] ${error?.stack ?? error}`);
});
const section = (name) => { group = name; console.log(`\n== ${name} ==`); };
const info = (title, detail = '') => { notes.push({ group, title, detail }); console.log(`[INFO] ${title}${detail ? ` — ${detail}` : ''}`); };
/** `known` 只给**已登记 Issue 的已知缺陷**标注：仍是 FAIL、仍计失败、退出码仍为 1，只是说明来源。 */
const check = (id, title, ok, detail = '', { known = null } = {}) => {
  results.push({ group, id, title, ok: ok === true, detail: String(detail), known });
  console.log(`${ok ? '[PASS]' : `[FAIL${known ? `·已知缺陷 ${known}` : ''}]`} ${id} ${title}${detail ? ` — ${detail}` : ''}`);
  return ok === true;
};
/** 未执行的项目单独记录，永远不计入通过。 */
const notRun = (id, title, why) => { notes.push({ group, id, title, notRun: true, why }); console.log(`[未执行] ${id} ${title} — ${why}`); };
const expect = (id, title, actual, expected) => check(id, title, JSON.stringify(actual) === JSON.stringify(expected), `实际=${JSON.stringify(actual)} 预期=${JSON.stringify(expected)}`);

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const short = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const within = (a, b, eps) => Math.abs(a - b) <= eps;
const firstNumber = (s) => Number((s.match(/-?\d+(?:\.\d+)?/) ?? [NaN])[0]);
const windowOf = (s) => {
  const m = /(-?\d+(?:\.\d+)?)–(-?\d+(?:\.\d+)?) s/.exec(s ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
};
const pkgVersion = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const gitHead = (() => {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
})();
const gitBranch = (() => {
  try { return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
})();

function run(cmd, args, { cwd = REPO, env } = {}) {
  const out = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
  if (out.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败（${out.status}）：\n${out.stderr || out.stdout}`);
  return out.stdout;
}

/* ------------------------------------------------------------------ */
/* 页面操作（全部走用户可见的真实控件）                                */
/* ------------------------------------------------------------------ */

const rowCount = (page) => page.locator('.robot-library-row').count();
const waitRows = (page, n) => page.waitForFunction((c) => document.querySelectorAll('.robot-library-row').length === c, n, { timeout: 30_000 });

async function rowsInfo(page) {
  return page.locator('.robot-library-row').evaluateAll((els) => els.map((e) => ({
    text: e.textContent.replace(/\s+/g, ' ').trim(),
    hidden: e.classList.contains('is-hidden'),
    selected: e.classList.contains('is-selected'),
  })));
}

async function ensureChecksTab(page) {
  const tab = page.getByRole('button', { name: /^Checks/ });
  if ((await tab.getAttribute('aria-pressed')) !== 'true') await tab.click();
  await page.locator('.conflict-panel').waitFor({ state: 'visible', timeout: 15_000 });
}

async function panelItems(page) {
  await ensureChecksTab(page);
  return page.locator('.conflict-panel .conflict-item').evaluateAll((els) => els.map((e) => {
    const jump = e.querySelector('.conflict-jump');
    const kind = jump.classList.contains('bounds') ? 'bounds' : jump.classList.contains('obstacles') ? 'obstacles' : 'pair';
    return {
      kind,
      pair: e.querySelector('.conflict-pair').textContent.replace(/\s+/g, ' ').trim(),
      when: e.querySelector('.conflict-when').textContent.replace(/\s+/g, ' ').trim(),
      tolerance: e.classList.contains('is-tolerance'),
    };
  }));
}

/** 界面层的场景快照：场地、变体、公差、队伍行、风险条目。 */
async function sceneSnapshot(page) {
  const items = await panelItems(page);
  return {
    field: short(await page.locator('.field-select').first().innerText()),
    variant: short(await page.locator('.field-variant-toggle button[aria-pressed=true]').first().innerText()),
    // 公差滑块只在有两台及以上机器人时渲染；单队会话从 .pb 的 checks 读取。
    tolerance: (await page.locator('.tolerance-value').count()) ? short(await page.locator('.tolerance-value').first().innerText()) : '（单队不显示滑块）',
    summary: short(await page.locator('.conflict-panel .check-summary').innerText()),
    robots: await rowsInfo(page),
    items,
  };
}

async function gotoWelcome(page, origin) {
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.workspace-empty', { timeout: 30_000 });
}

/** 断网对照 + 网络审计：先证明外网确实关着，再要求之后没有任何非本机请求。 */
async function auditNetwork(env, label) {
  const probe = await env.probeOffline();
  const probeRequests = env.network.blocked.length;
  env.errors.length = 0;
  check('net', `${label}：页面内主动访问外部主机失败（断网确实生效）`, probe.startsWith('blocked'), probe);
  env.network.blocked.length = 0;
  env.network.log.length = 0;
  return probeRequests;
}

function networkClean(env, label) {
  check('net', `${label}：全程没有任何请求离开本机`, env.network.blocked.length === 0, env.network.blocked.slice(0, 3).join(' | ') || '0 个');
  check('net', `${label}：无页面错误`, env.errors.length === 0, env.errors.slice(0, 2).join(' | ') || '0 条');
}

async function folderImport(page, dir, expectedRows) {
  await page.locator('input[webkitdirectory]').setInputFiles(dir);
  const dialog = page.locator('.team-alliance-dialog');
  await dialog.waitFor({ state: 'visible', timeout: 20_000 });
  const teams = await dialog.locator('.team-alliance-team').allTextContents();
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  await waitRows(page, expectedRows);
  return teams.map(short);
}

async function looseImport(page, files) {
  await page.locator('input[type="file"][multiple]:not([webkitdirectory])').first().setInputFiles(files);
}

/** 等导入对话框（WPILOG）出现并确认。返回对话框文本供断言。 */
async function confirmWpilogDialog(page) {
  const dialog = page.locator('.wpilog-dialog');
  await dialog.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(() => {
    const button = document.querySelector('.wpilog-actions button.accent');
    return button && !button.disabled;
  }, undefined, { timeout: 60_000 });
  const text = short(await dialog.innerText());
  await dialog.locator('.wpilog-actions button.accent').click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  return text;
}

function row(page, team) {
  return page.locator('.robot-library-row').filter({ hasText: team });
}

async function selectRobot(page, team) {
  await row(page, team).locator('.robot-library-select').click();
}

async function inspectorText(page) {
  await page.getByRole('button', { name: /^Robot$/ }).click();
  await page.locator('.robot-inspector').waitFor({ state: 'visible', timeout: 10_000 });
  return short(await page.locator('.robot-inspector').innerText());
}

/** 在编排时间轴里把某队首段起点设为 seconds（= 起步等待）。 */
async function setStartDelay(page, team, seconds) {
  await row(page, team).locator('.robot-arrange-button').click();
  await page.waitForSelector('.sequence-composer', { timeout: 15_000 });
  const lane = page.locator('.sequence-track.is-editing .sequence-track-lane');
  await lane.waitFor();
  const label = (await lane.getAttribute('aria-label')) ?? '';
  if (!label.startsWith(team)) throw new Error(`编排器打开的不是 ${team}：${label}`);
  const clip = page.locator('.sequence-track.is-editing .sequence-clip').first();
  await clip.click();
  const input = page.getByRole('spinbutton', { name: 'Start', exact: true });
  await input.fill(String(seconds));
  await input.press('Enter');
  await page.waitForFunction(([teamLabel, want]) => {
    const editing = document.querySelector('.sequence-track.is-editing');
    if (!editing || !(editing.querySelector('.sequence-track-lane')?.getAttribute('aria-label') ?? '').startsWith(teamLabel)) return false;
    const clipLabel = editing.querySelector('.sequence-clip')?.getAttribute('aria-label') ?? '';
    const start = Number(/,\s*(-?[\d.]+)–/.exec(clipLabel)?.[1]);
    return Math.abs(start - want) < 0.01;
  }, [team, seconds], { timeout: 15_000 });
  const clipLabel = await clip.getAttribute('aria-label');
  const waits = await page.locator('.sequence-track.is-editing .sequence-wait').allTextContents();
  await page.getByRole('button', { name: 'Back to playback' }).click();
  await page.waitForSelector('.sequence-composer', { state: 'detached', timeout: 10_000 });
  return { clipLabel, waits };
}

async function countRouteLibrary(page, team) {
  await row(page, team).locator('.robot-arrange-button').click();
  await page.waitForSelector('.sequence-composer', { timeout: 15_000 });
  const sources = await page.locator('.sequence-route-source').evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').split(':')[0].trim()));
  await page.getByRole('button', { name: 'Back to playback' }).click();
  await page.waitForSelector('.sequence-composer', { state: 'detached', timeout: 10_000 });
  return sources;
}

async function menuClick(page, itemName) {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.locator('.menu-panel').getByRole('menuitem', { name: itemName, exact: true }).click();
}

async function saveSessionAs(page, target) {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20_000 }),
    page.locator('.menu-panel').getByRole('menuitem', { name: 'Save session', exact: true }).click(),
  ]);
  await download.saveAs(target);
  return { name: download.suggestedFilename(), bytes: statSync(target).size };
}

async function openSessionFile(page, file) {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15_000 }),
    page.locator('.menu-panel').getByRole('menuitem', { name: 'Open saved session', exact: true }).click(),
  ]);
  await chooser.setFiles(file);
  await page.locator('.robot-library-row').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(600);
}

/** 系统工具解包（macOS 用归档实用工具引擎 ditto；其他平台 unzip）。 */
function unpack(zipPath, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  if (process.platform === 'darwin') run('ditto', ['-x', '-k', zipPath, targetDir]);
  else run('unzip', ['-q', '-o', zipPath, '-d', targetDir]);
  return process.platform === 'darwin' ? 'ditto -x -k' : 'unzip';
}

function walk(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(abs).isDirectory()) out.push(...walk(abs, rel));
    else out.push(rel);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

const work = flag('--work') ?? mkdtempSync(join(tmpdir(), 'pb-field-handoff-'));
mkdirSync(work, { recursive: true });
const report = {
  tool: 'scripts/field-handoff/run.mjs',
  startedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  appVersion: pkgVersion,
  git: { branch: gitBranch, head: gitHead },
  tamper: tamper ?? null,
  workDir: work,
};

try {
  section('0. 准备');
  info('工作目录', work);
  info('代码基线', `${gitBranch} @ ${gitHead}（应用版本 ${pkgVersion}）`);
  if (tamper) info('负对照', `已故意篡改环境 B 收到的导出副本：${tamper} —— 本轮预期失败、退出码 1`);

  // core 产物：比对/重算直接 import @pathblender/core 的构建产物。
  if (!existsSync(join(REPO, 'packages/core/dist/index.js'))) {
    info('构建 core 产物', 'packages/core/dist 缺失，执行 npm run build -w @pathblender/core');
    run('npm', ['run', 'build', '-w', '@pathblender/core']);
  }
  const core = await import('@pathblender/core');
  check('prep', 'core 产物可加载（deserializeSession 等导出存在）', typeof core.deserializeSession === 'function');

  let fullDist = flag('--dist');
  let viewerDist = flag('--viewer-dist');
  const webDir = join(REPO, 'packages/web');
  const npx = (args, env) => run(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, { cwd: webDir, env });
  if (!fullDist) {
    if (has('--skip-build')) throw new Error('未提供 --dist 且指定了 --skip-build');
    info('构建完整前端（允许导出）', 'vite build → 工作目录');
    fullDist = join(work, 'dist-full');
    npx(['vite', 'build', '--outDir', fullDist, '--emptyOutDir']);
  }
  if (!viewerDist) {
    if (has('--skip-build')) throw new Error('未提供 --viewer-dist 且指定了 --skip-build');
    info('构建受限 viewer（VITE_VIEWER_ONLY=1）', 'vite build → 工作目录');
    viewerDist = join(work, 'dist-viewer');
    npx(['vite', 'build', '--outDir', viewerDist, '--emptyOutDir'], { VITE_VIEWER_ONLY: '1' });
  }
  report.dist = { full: fullDist, viewer: viewerDist };
  check('prep', '完整构建与 viewer 构建都有 index.html', existsSync(join(fullDist, 'index.html')) && existsSync(join(viewerDist, 'index.html')));

  section('1. 生成三队输入（临时目录，不入库）');
  const manifest = generateInputs({ outDir: work });
  const inputs = join(work, 'inputs');
  report.manifest = manifest;
  for (const f of manifest.files) info(`输入 ${f.path}`, `${f.bytes} B  sha256=${f.sha256.slice(0, 16)}…  ${f.role}`);
  const known = manifest.expected.knownCollision;
  info('已知碰撞（离线复算的预期）', `${known.a} × ${known.b}（${known.relation}）窗口 ${known.startT}–${known.endT} s，最近点 t=${known.closestT} s、中心距 ${known.minDistanceM} m`);
  info('消除碰撞的调整', `${manifest.expected.afterResolveDelay.team} 起步延迟 +${manifest.expected.afterResolveDelay.delayS} s → 已知碰撞消失，其余碰撞 ${manifest.expected.afterResolveDelay.pairs.length} 处不变`);
  info('其余已知风险（数据使然）', manifest.expected.otherPairs.map((p) => `${p.a} × ${p.b} [${p.startT}, ${p.endT}] s`).join(' ｜ '));
  const resolveKeeps = manifest.expected.afterResolveDelay.pairs.map((p) => `${p.a}×${p.b}`);
  check('inputs', '输入设计成立：恰好一处已知碰撞（另有 1261 × 225 两处），延迟后已知碰撞消失', manifest.expected.risks.pairs.length === 3 && manifest.expected.otherPairs.length === 2 && !resolveKeeps.includes(`${known.a}×${known.b}`) && !resolveKeeps.includes(`${known.b}×${known.a}`), `全部=${manifest.expected.risks.pairs.map((p) => `${p.a}×${p.b}`).join(' ')} 延迟后=${resolveKeeps.join(' ')}`);

  /* ---------------- 环境 A：三队实操与导出 ---------------- */
  section('2. 环境 A：打开三队材料、检查、调整、导出');
  const envADir = join(work, 'envA');
  mkdirSync(envADir, { recursive: true });
  await cloneDirectory(fullDist, join(envADir, 'app'));
  const envA = await openEnvironment({ appDir: join(envADir, 'app'), profileDir: join(envADir, 'profile') });
  info('环境 A', `Chrome=${envA.chrome}  源=${envA.origin}  配置目录=envA/profile（与 B 不共享站点存储）`);
  report.envA = { origin: envA.origin, chrome: envA.chrome, appCopy: 'envA/app' };
  let sceneAFinal;
  let sessionAText;
  let zipPath;
  let zipName;
  const handoffA = join(work, 'handoff');
  try {
    await gotoWelcome(envA.page, envA.origin);
    auditNetwork(envA, '环境 A');

    // A 队 PathPlanner：整个 deploy 文件夹（联盟对话框 → Import）。
    await envA.page.locator('.welcome-folder-import').click();
    const teamsA = await folderImport(envA.page, join(inputs, TEAMS.pathplanner.folder), 1);
    check('A-import', 'PathPlanner 文件夹导入：联盟对话框列出队伍 1261（默认蓝方）', teamsA.length === 1 && /1261/.test(teamsA[0]), teamsA.join(' | '));
    const rowA = (await rowsInfo(envA.page))[0].text;
    check('A-import', 'A 队以 1261（PP Auto）落场', /1261/.test(rowA) && /PP Auto/.test(rowA), rowA);
    const libraryA = await countRouteLibrary(envA.page, '1261');
    expect('A-import', 'A 队路线库带入三条路线（Example Auto / Pickup / Score）', libraryA.sort(), ['Example Auto', 'Pickup', 'Score']);

    // B 队 Choreo。
    await envA.page.locator('.import-folder-action').click();
    const teamsB = await folderImport(envA.page, join(inputs, TEAMS.choreo.folder), 2);
    check('A-import', 'Choreo 文件夹导入：联盟对话框列出队伍 225（默认蓝方）', teamsB.length === 1 && /225/.test(teamsB[0]), teamsB.join(' | '));
    const rowB = (await rowsInfo(envA.page))[1].text;
    check('A-import', 'B 队以 225（Choreo）落场', /225/.test(rowB) && /Choreo/.test(rowB), rowB);

    // C 队 WPILOG：单文件 → 选择对话框 → Import。
    await envA.page.locator('.robot-library-add').click();
    await looseImport(envA.page, [join(inputs, TEAMS.wpilog.file)]);
    const wdlgText = await confirmWpilogDialog(envA.page);
    await waitRows(envA.page, 3);
    check('A-import', '日志对话框识别位姿条目与自动时段', /NT:\/Drivetrain\/Pose/.test(wdlgText) && /1\.0 s → 9\.0 s \(8\.0 s\)/.test(wdlgText) && /ControlWord/.test(wdlgText), wdlgText.slice(0, 160));
    const rowC = (await rowsInfo(envA.page))[2].text;
    check('A-import', 'C 队以 3303（WPILOG 日志）落场，队号取自文件名', /3303/.test(rowC) && /WPILOG log/.test(rowC), rowC);
    await ensureChecksTab(envA.page);
    const sceneA0 = await sceneSnapshot(envA.page);
    report.sceneA = { initial: sceneA0 };
    info('初始风险清单（公差 ±0.0、Welded）', sceneA0.items.map((i) => `${i.pair} ${i.when}`).join(' ｜ '));

    // 规划警告 / 日志缺口。
    await selectRobot(envA.page, '1261');
    const inspector1261 = await inspectorText(envA.page);
    check('A-warn', 'PathPlanner 规划警告如实显示（命名命令时长未知）+ 真实配置时序', /named commands run in unknown time/.test(inspector1261) && /Real-config timing/.test(inspector1261), inspector1261.slice(0, 200));
    const warnings1261 = await envA.page.locator('.robot-inspector-warnings li').allTextContents();
    check('A-warn', '规划警告说明已用 settings.json 的真实机器人配置重算', warnings1261.some((w) => /regenerated with real robot config/.test(w)), warnings1261.join(' | '));
    await selectRobot(envA.page, '3303');
    const inspector3303 = await inspectorText(envA.page);
    const warnings3303 = await envA.page.locator('.robot-inspector-warnings li').allTextContents();
    check('A-warn', '日志缺口被标出（机器人停在最后已知位姿）', warnings3303.some((w) => /data gap 0\.80 s at t=4\.00 s/.test(w)), warnings3303.join(' | '));
    check('A-warn', '时段末尾位姿覆盖不足被标出', warnings3303.some((w) => /last 0\.30 s of the interval have no pose coverage/.test(w)), warnings3303.join(' | '));
    check('A-warn', '日志机器人未导入几何，如实显示为默认值', /Not imported/.test(inspector3303), inspector3303.slice(0, 160));
    report.sceneA.warnings = { '1261': warnings1261, '3303': warnings3303 };

    // 检查条件：公差与场地变体（滑块只在 Checks 页签渲染）。
    await ensureChecksTab(envA.page);
    await envA.page.getByRole('slider', { name: /Tolerance check/i }).fill(String(ADJUSTMENTS.toleranceS));
    await envA.page.locator('.field-variant-toggle button', { hasText: 'AndyMark' }).click();
    await envA.page.waitForTimeout(400);
    await ensureChecksTab(envA.page);
    const sceneA1 = await sceneSnapshot(envA.page);
    report.sceneA.afterConditions = sceneA1;
    check('A-cond', `公差设为 ±${ADJUSTMENTS.toleranceS} s、场地变体 AndyMark`, sceneA1.tolerance === `±${ADJUSTMENTS.toleranceS} s` && sceneA1.variant === 'AndyMark', `${sceneA1.tolerance} / ${sceneA1.variant}`);

    // 调整 B 队：加 2 s 起步等待（随方案交接的 what-if；只改分析视图，不改原件）。
    // 单队左右镜像交接（手动保存、自动恢复、方案包完整/单队 .pb 与取消镜像）
    // 由第 6 节专门场景承接，便于用 0001 × 0002 碰撞显式断言镜像前后差异。
    const delayB = await setStartDelay(envA.page, '225', ADJUSTMENTS.choreoDelayS);
    await envA.page.waitForTimeout(400);
    check('A-adjust', `225 起步等待 ${ADJUSTMENTS.choreoDelayS} s 已录入`, delayB.waits.some((w) => w.trim() === `${ADJUSTMENTS.choreoDelayS.toFixed(2)}s`), `${delayB.clipLabel} 等待=${delayB.waits.join(',')}`);
    const sceneA2 = await sceneSnapshot(envA.page);
    report.sceneA.afterAdjust = sceneA2;
    // 与离线预期逐条一致（风险类型与时间窗）。1261 × 225 的两处碰撞来自两条样本
    // 路线本身的起终点，是数据使然的“已知”风险，一并列入预期。
    const expectedPairs = manifest.expected.risks.pairs.map((p) => `${p.a} × ${p.b}${p.relation ?? ''}`);
    check('A-adjust', '调整后的队伍间碰撞集合与顺序 = 预期（含 1261 × 225 的两处）', JSON.stringify(sceneA2.items.filter((i) => i.kind === 'pair').map((i) => i.pair)) === JSON.stringify(expectedPairs), sceneA2.items.filter((i) => i.kind === 'pair').map((i) => `${i.pair} ${i.when}`).join(' | '));
    const expectedWindows = manifest.expected.risks.pairs.map((p) => [Number(p.startT.toFixed(2)), Number(p.endT.toFixed(2))]);
    const actualWindows = sceneA2.items.filter((i) => i.kind === 'pair').map((i) => windowOf(i.when));
    check('A-adjust', '每处队伍碰撞的时间窗都与预期一致', JSON.stringify(actualWindows) === JSON.stringify(expectedWindows), `界面 ${JSON.stringify(actualWindows)} vs 预期 ${JSON.stringify(expectedWindows)}`);
    const expectedObstacles = manifest.expected.risks.obstacles.map((o) => o.team);
    check('A-adjust', '场地障碍风险与预期一致（按队）', JSON.stringify(sceneA2.items.filter((i) => i.kind === 'obstacles').map((i) => i.pair)) === JSON.stringify(expectedObstacles), sceneA2.items.filter((i) => i.kind === 'obstacles').map((i) => `${i.pair} ${i.when}`).join(' | '));
    const obstacleWindow = windowOf(sceneA2.items.find((i) => i.kind === 'obstacles')?.when);
    const expectedObstacle = manifest.expected.risks.obstacles[0];
    check('A-adjust', '场地障碍时间窗与预期一致', !!obstacleWindow && expectedObstacle && within(obstacleWindow[0], expectedObstacle.startT, 0.01) && within(obstacleWindow[1], expectedObstacle.endT, 0.01), `界面 ${obstacleWindow} vs 预期 [${expectedObstacle?.startT}, ${expectedObstacle?.endT}]`);
    check('A-adjust', '调整后没有出界风险（与预期一致）', sceneA2.items.filter((i) => i.kind === 'bounds').length === manifest.expected.risks.bounds.length, `${sceneA2.items.filter((i) => i.kind === 'bounds').length} 处`);

    // 已知碰撞：出现、定位、调整、复算。
    const knownItem = () => panelItems(envA.page).then((items) => items.find((i) => i.kind === 'pair' && i.pair.startsWith(`${known.a} × ${known.b}`)));
    const item1 = await knownItem();
    check('A-known', `已知碰撞 ${known.a} × ${known.b} 出现在检查面板`, !!item1, item1 ? `${item1.pair} ${item1.when}` : '未出现');
    const win1 = windowOf(item1?.when);
    check('A-known', '碰撞时间窗与离线预期一致', !!win1 && within(win1[0], known.startT, 0.01) && within(win1[1], known.endT, 0.01), `界面 ${win1} s vs 预期 [${known.startT}, ${known.endT}] s`);
    await envA.page.locator('.conflict-panel .conflict-item').filter({ hasText: `${known.a} × ${known.b}` }).locator('.conflict-jump').click();
    await envA.page.waitForTimeout(300);
    const clock = firstNumber(await envA.page.locator('.clock').innerText());
    check('A-known', '点击条目跳到最近时刻（定位）', within(clock, known.closestT, 0.05), `时钟 ${clock} s vs 最近点 ${known.closestT} s`);
    report.sceneA.located = { item: item1, clockS: clock };

    // 调整：C 队起步延迟 → 复算。
    const delaySet = await setStartDelay(envA.page, TEAMS.wpilog.number, ADJUSTMENTS.resolveWpilogDelayS);
    await envA.page.waitForTimeout(400);
    const itemsResolved = await panelItems(envA.page);
    check('A-known', `3303 起步延迟 +${ADJUSTMENTS.resolveWpilogDelayS} s 后不再有 ${known.a} × ${known.b}`, !itemsResolved.some((i) => i.kind === 'pair' && i.pair.startsWith(`${known.a} × ${known.b}`)), delaySet.clipLabel);
    const remainingExpected = manifest.expected.afterResolveDelay.pairs.map((p) => `${p.a} × ${p.b}${p.relation ?? ''}`);
    check('A-known', '复算：其余碰撞原样保留，与离线预期一致', JSON.stringify(itemsResolved.filter((i) => i.kind === 'pair').map((i) => i.pair)) === JSON.stringify(remainingExpected), itemsResolved.filter((i) => i.kind === 'pair').map((i) => i.pair).join(' | ') || '0 处');
    check('A-known', '复算：其余风险条目的时间窗不变', JSON.stringify(itemsResolved.filter((i) => !(i.kind === 'pair' && i.pair.startsWith(`${known.a} × ${known.b}`)))) === JSON.stringify(sceneA2.items.filter((i) => !(i.kind === 'pair' && i.pair.startsWith(`${known.a} × ${known.b}`)))), itemsResolved.map((i) => `${i.pair} ${i.when}`).join(' | '));
    report.sceneA.afterResolve = itemsResolved;
    // 调回，让交接的方案里保留这处已知碰撞。
    await setStartDelay(envA.page, TEAMS.wpilog.number, 0);
    await envA.page.waitForTimeout(400);
    const itemBack = await knownItem();
    check('A-known', '延迟改回 0 后碰撞原样复现', !!itemBack && itemBack.when === item1.when, itemBack ? `${itemBack.pair} ${itemBack.when}` : '未复现');

    // 隐藏与恢复。
    const visB = row(envA.page, '225').locator('.robot-library-visibility');
    await visB.click();
    await envA.page.waitForTimeout(400);
    const hiddenRow = (await rowsInfo(envA.page)).find((r) => /225/.test(r.text));
    const sceneHidden = await sceneSnapshot(envA.page);
    check('A-hide', '隐藏 225：行标记为隐藏、检查只看可见车', hiddenRow.hidden === true && /1 hidden excluded/.test(sceneHidden.summary), sceneHidden.summary);
    check('A-hide', '隐藏后 225 不再出现在任何风险条目里', !sceneHidden.items.some((i) => /225/.test(i.pair)), sceneHidden.items.map((i) => i.pair).join(' | '));
    check('A-hide', '隐藏 225 不影响 1261 × 3303 的已知碰撞', sceneHidden.items.some((i) => i.kind === 'pair' && i.pair.startsWith(`${known.a} × ${known.b}`) && i.when === item1.when));
    await visB.click();
    await envA.page.waitForTimeout(400);
    const sceneRestored = await sceneSnapshot(envA.page);
    check('A-hide', '恢复显示后风险清单与隐藏前逐条相同', JSON.stringify(sceneRestored.items) === JSON.stringify(sceneA2.items) && !sceneRestored.robots.find((r) => /225/.test(r.text)).hidden);
    report.sceneA.hidden = sceneHidden.items;

    // 错误输入 → 重导。
    await envA.page.locator('.robot-library-add').click();
    await looseImport(envA.page, [join(inputs, 'bad/truncated.traj'), join(inputs, 'bad/settings-broken.json')]);
    const banner = envA.page.locator('.import-banner');
    await banner.waitFor({ state: 'visible', timeout: 15_000 });
    const bannerText = short(await banner.innerText());
    check('A-bad', '两个错误输入都被拒绝并列出原因', /2 file\(s\) failed to import/.test(bannerText) && /truncated\.traj/.test(bannerText) && /settings-broken\.json/.test(bannerText), bannerText.slice(0, 220));
    check('A-bad', '错误输入不新增队伍', (await rowCount(envA.page)) === 3);
    await banner.getByRole('button', { name: /Dismiss/ }).click().catch(() => {});
    await selectRobot(envA.page, '1261');
    const inspectorAfterBad = await inspectorText(envA.page);
    check('A-bad', '坏配置没有覆盖 1261 已应用的有效配置', /Real-config timing/.test(inspectorAfterBad) && /35\.4 in/.test(inspectorAfterBad), inspectorAfterBad.slice(0, 120));
    // 重导：移除 3303，再从原日志导入一次。
    await row(envA.page, '3303').click({ button: 'right' });
    await envA.page.waitForSelector('.robot-context-menu', { timeout: 10_000 });
    await envA.page.getByRole('menuitem', { name: /Remove from session/ }).click();
    await waitRows(envA.page, 2);
    await envA.page.locator('.robot-library-add').click();
    await looseImport(envA.page, [join(inputs, TEAMS.wpilog.file)]);
    await confirmWpilogDialog(envA.page);
    await waitRows(envA.page, 3);
    await selectRobot(envA.page, '3303');
    const warningsRe = await envA.page.locator('.robot-inspector-warnings li').allTextContents();
    check('A-bad', '重导 3303 后日志缺口提示原样回来', warningsRe.some((w) => /data gap 0\.80 s/.test(w)), warningsRe.join(' | '));
    await ensureChecksTab(envA.page);
    const sceneRe = await sceneSnapshot(envA.page);
    check('A-bad', '重导后风险清单与之前逐条相同', JSON.stringify(sceneRe.items) === JSON.stringify(sceneA2.items), sceneRe.items.map((i) => `${i.pair} ${i.when}`).join(' | '));

    // 对照参考轨迹：只进对照面板，不多算成另一台车。
    await selectRobot(envA.page, '1261');
    await envA.page.getByRole('button', { name: /^Compare$/ }).click();
    const compareInput = envA.page.locator('input[data-compare-log-input="true"]');
    await compareInput.waitFor({ state: 'attached' });
    const [chooser] = await Promise.all([
      envA.page.waitForEvent('filechooser', { timeout: 15_000 }),
      compareInput.evaluate((el) => el.click()),
    ]);
    await chooser.setFiles(join(inputs, 'reference/1261_practice.wpilog'));
    await confirmWpilogDialog(envA.page);
    const panel = envA.page.getByRole('region', { name: 'Plan vs. Log' });
    await panel.waitFor({ timeout: 20_000 });
    await envA.page.waitForTimeout(500);
    const posMax = short(await panel.locator('[data-metric="posMax"]').innerText());
    check('A-compare', '对照参考日志后队伍数不变（参考轨迹不多算成另一台车）', (await rowCount(envA.page)) === 3, `rows=${await rowCount(envA.page)}`);
    check('A-compare', '对照面板显示参考日志（Compare only）与误差峰值', /Compare only/.test(short(await panel.innerText())) && /Jump @ 1\.50 s/.test(posMax), posMax);
    await panel.getByRole('button', { name: 'Close comparison panel' }).click();
    await ensureChecksTab(envA.page);
    const sceneCompareClosed = await sceneSnapshot(envA.page);
    check('A-compare', '关闭对照后队伍与风险清单不变', JSON.stringify(sceneCompareClosed.items) === JSON.stringify(sceneA2.items) && (await rowCount(envA.page)) === 3);
    report.sceneA.compare = { posMax };

    // 导出前的最终场景。
    await ensureChecksTab(envA.page);
    sceneAFinal = await sceneSnapshot(envA.page);
    report.sceneA.final = sceneAFinal;
    info('导出时的场景', `场地=${sceneAFinal.field} 变体=${sceneAFinal.variant} 公差=${sceneAFinal.tolerance} 队伍=${sceneAFinal.robots.map((r) => r.text.replace(/Arrange timeline.*$/, '')).join(' / ')}`);

    // 保存会话 + 导出方案包。
    mkdirSync(handoffA, { recursive: true });
    const saved = await saveSessionAs(envA.page, join(handoffA, 'session-A.pb'));
    sessionAText = readFileSync(join(handoffA, 'session-A.pb'), 'utf8');
    const sessionA = parseSessionText(sessionAText, 'session-A.pb');
    check('A-export', '保存的 .pb 含三队、公差与场地变体', sessionA.restored.robots.length === 3 && sessionA.restored.checks.toleranceS === ADJUSTMENTS.toleranceS && sessionA.restored.checks.fieldVariant === ADJUSTMENTS.fieldVariant && sessionA.restored.fieldId === 'rebuilt-2026', `${saved.name} ${saved.bytes} B checks=${JSON.stringify(sessionA.root.checks)} field=${sessionA.root.fieldId}`);
    report.sceneA.session = sessionA.restored.robots.map((r) => robotRows(r));
    // 导出保真：从 A 保存的 .pb 重算出的碰撞清单，必须就是 A 导出时在界面上看到的清单。
    const savedRisks = risksFromSession(sessionAText, 'session-A.pb');
    const livePairs = sceneAFinal.items.filter((i) => i.kind === 'pair').map((i) => `${i.pair} ${(windowOf(i.when) ?? []).map((n) => n.toFixed(2)).join('–')}`).sort();
    const savedPairs = savedRisks.pairs.map((p) => `${p.a} × ${p.b}${p.relation ?? ''} ${p.startT.toFixed(2)}–${p.endT.toFixed(2)}`).sort();
    check('A-export', '导出保真：从保存的 .pb 重算的碰撞清单 = 导出时界面上的清单', JSON.stringify(livePairs) === JSON.stringify(savedPairs), `界面 ${JSON.stringify(livePairs)} vs 重算 ${JSON.stringify(savedPairs)}`);
    const savedObstacles = savedRisks.obstacles.map((o) => `${o.team} ${o.startT.toFixed(2)}–${o.endT.toFixed(2)}`).sort();
    const liveObstacles = sceneAFinal.items.filter((i) => i.kind === 'obstacles').map((i) => `${i.pair} ${(windowOf(i.when) ?? []).map((n) => n.toFixed(2)).join('–')}`).sort();
    check('A-export', '导出保真：场地障碍清单同样一致', JSON.stringify(liveObstacles) === JSON.stringify(savedObstacles), `界面 ${JSON.stringify(liveObstacles)} vs 重算 ${JSON.stringify(savedObstacles)}`);
    await menuClick(envA.page, 'Export Solution Package…');
    const zipDownload = await envA.page.waitForEvent('download', { timeout: 120_000 });
    zipName = zipDownload.suggestedFilename();
    zipPath = join(handoffA, zipName);
    await zipDownload.saveAs(zipPath);
    check('A-export', '方案 ZIP 导出成功（含 20 s 回放录制）', statSync(zipPath).size > 1000, `${zipName}  ${statSync(zipPath).size} B`);
    report.handoff = { session: 'session-A.pb', zip: zipName, zipBytes: statSync(zipPath).size, zipSha256: sha256(readFileSync(zipPath)) };
    networkClean(envA, '环境 A');
  } finally {
    report.envA.closed = await envA.close();
    check('cleanup', '环境 A 的浏览器已退出、端口已释放', report.envA.closed.released, `端口 ${report.envA.closed.port}`);
  }

  /* ---------------- 交接：只把导出物交给环境 B ---------------- */
  section('3. 交接：仅导出物进入全新配置的环境 B');
  const envBDir = join(work, 'envB');
  const handoffB = join(envBDir, 'handoff');
  mkdirSync(handoffB, { recursive: true });
  // 模拟 U 盘：复制两份导出物（不复制 inputs/）。
  execFileSync('cp', [join(handoffA, 'session-A.pb'), join(handoffB, 'session-A.pb')]);
  execFileSync('cp', [zipPath, join(handoffB, zipName)]);
  check('handoff', '交接目录只含两份导出物', JSON.stringify(walk(handoffB).sort()) === JSON.stringify(['session-A.pb', zipName].sort()), walk(handoffB).join(', '));
  const unpacked = join(envBDir, 'unpacked');
  const unpackTool = unpack(join(handoffB, zipName), unpacked);
  const unpackedFiles = walk(unpacked);
  info('解包工具', `${unpackTool}；解出 ${unpackedFiles.length} 个文件`);
  report.unpacked = { tool: unpackTool, files: unpackedFiles };
  for (const rel of unpackedFiles) info(`  包内 ${rel}`, `${statSync(join(unpacked, rel)).size} B`);

  // 负对照：篡改环境 B 收到的副本。必须发生在任何比对之前——B 拿到的就是这份副本。
  if (tamper) {
    const target = join(unpacked, '完整方案.pb');
    if (tamper === 'original-bytes') {
      const rel = unpackedFiles.find((f) => f.startsWith(`原始导入文件/${TEAMS.pathplanner.number}/`) && /settings\.json$/.test(f));
      if (!rel) throw new Error(`篡改目标不存在：原始导入文件/${TEAMS.pathplanner.number}/**/settings.json`);
      const abs = join(unpacked, rel);
      writeFileSync(abs, readFileSync(abs, 'utf8').replace('"robotWidth": 0.9', '"robotWidth": 0.8'));
      info('篡改', `${rel} 的 robotWidth 0.9 → 0.8`);
    } else {
      const obj = JSON.parse(readFileSync(target, 'utf8'));
      if (tamper === 'start-delay') {
        const robot = obj.robots.find((r) => r.teamNumber === TEAMS.choreo.number);
        robot.startDelayS = 0;
        for (const seg of robot.sequence?.segments ?? []) seg.waitBeforeS = 0;
        info('篡改', `完整方案.pb：${TEAMS.choreo.number} 的起步等待 ${ADJUSTMENTS.choreoDelayS} s → 0`);
      } else if (tamper === 'tolerance') {
        obj.checks.toleranceS = 0;
        info('篡改', `完整方案.pb：公差 ±${ADJUSTMENTS.toleranceS} s → 0`);
      } else if (tamper === 'trajectory') {
        // 只动主轨迹的一个采样点（0.2 m），路线库副本不动：会话层与重算风险层都应抓到。
        const robot = obj.robots.find((r) => r.teamNumber === TEAMS.wpilog.number);
        const index = Math.floor(robot.samples.length / 2);
        robot.samples[index].x = Number((robot.samples[index].x + 0.2).toFixed(6));
        info('篡改', `完整方案.pb：${TEAMS.wpilog.number} 主轨迹第 ${index} 个采样点 x 偏 0.2 m`);
      } else if (tamper === 'drop-team') {
        obj.robots = obj.robots.filter((r) => r.teamNumber !== TEAMS.wpilog.number);
        info('篡改', `完整方案.pb：删掉 ${TEAMS.wpilog.number}`);
      }
      writeFileSync(target, JSON.stringify(obj, null, 2));
    }
  }


  // 原件层：每队的原件必须逐字节等于输入。
  const teamInputs = {
    [TEAMS.pathplanner.number]: manifest.files.filter((f) => f.path.startsWith(`${TEAMS.pathplanner.folder}/`)),
    [TEAMS.choreo.number]: manifest.files.filter((f) => f.path.startsWith(`${TEAMS.choreo.folder}/`)),
    [TEAMS.wpilog.number]: manifest.files.filter((f) => f.path === TEAMS.wpilog.file),
  };
  const originalsDir = join(unpacked, '原始导入文件');
  const originalChecks = [];
  for (const [team, files] of Object.entries(teamInputs)) {
    const teamDir = join(originalsDir, team);
    const present = existsSync(teamDir) ? walk(teamDir) : [];
    expect(`B-original-${team}`, `${team} 的原件目录文件数 = 输入文件数`, present.length, files.length);
    for (const f of files) {
      const base = f.path.split('/').pop();
      const candidates = present.map((rel) => ({ rel, bytes: readFileSync(join(teamDir, rel)) }));
      const hit = candidates.find((c) => sha256(c.bytes) === f.sha256);
      // 不一致时把同名文件的实测摘要摆出来，差异一眼可读。
      const sameName = candidates.find((c) => c.rel.split('/').pop() === base);
      const mismatch = sameName
        ? `输入 ${f.bytes} B sha256=${f.sha256.slice(0, 16)}… → 包内 ${team}/${sameName.rel} ${sameName.bytes.length} B sha256=${sha256(sameName.bytes).slice(0, 16)}…`
        : `包内没有名为 ${base} 的文件（有：${present.map((r) => r.split('/').pop()).join(', ') || '无'}）`;
      check(`B-original-${team}`, `${team} 原件逐字节一致：${base}`, !!hit, hit ? `包内 ${team}/${hit.rel}  ${hit.bytes.length} B  sha256=${f.sha256.slice(0, 16)}…` : mismatch);
      originalChecks.push({ team, input: f.path, zipPath: hit ? `原始导入文件/${team}/${hit.rel}` : null, sha256: f.sha256, ok: !!hit });
    }
  }
  // 错误输入与对照用日志不得混进方案包。
  check('B-original', '错误输入与对照用参考日志没有被收进方案包', !unpackedFiles.some((rel) => /truncated\.traj|settings-broken|1261_practice/.test(rel)), unpackedFiles.filter((rel) => /原始导入文件/.test(rel)).join(' | '));
  report.originals = originalChecks;

  // 包内两份 .pb 的结构。
  const fullPbPath = join(unpacked, '完整方案.pb');
  const fullText = readFileSync(fullPbPath, 'utf8');
  const fullDiff = diffSessions(sessionAText, fullText, { refLabel: 'session-A.pb', actualLabel: '完整方案.pb' });
  check('B-package', '包内 完整方案.pb 与单独保存的 .pb 语义一致（只差保存时间与界面状态）', fullDiff.length === 0, fullDiff.map((d) => `${d.team}.${d.field}: ${d.ref} → ${d.actual}`).join(' | ') || '一致');
  const teamPbs = unpackedFiles.filter((rel) => /^各队方案\/.+\.pb$/.test(rel)).sort();
  expect('B-package', '每队各有一份单队 .pb', teamPbs, [`各队方案/${TEAMS.pathplanner.number}.pb`, `各队方案/${TEAMS.choreo.number}.pb`, `各队方案/${TEAMS.wpilog.number}.pb`]);

  // 环境 B：独立应用副本 + 独立配置 + 独立端口。
  await cloneDirectory(fullDist, join(envBDir, 'app'));
  const sizesA = await fileSizes(join(envADir, 'app'));
  const sizesB = await fileSizes(join(envBDir, 'app'));
  check('B-env', '环境 B 的应用副本与 A 的文件清单一致', JSON.stringify(sizesA) === JSON.stringify(sizesB), `${sizesB.length} 个文件`);
  const envB = await openEnvironment({ appDir: join(envBDir, 'app'), profileDir: join(envBDir, 'profile') });
  info('环境 B', `Chrome=${envB.chrome}  源=${envB.origin}  配置目录=envB/profile  应用副本=envB/app  只拿到 handoff/ 里的导出物`);
  report.envB = { origin: envB.origin, chrome: envB.chrome, appCopy: 'envB/app' };
  try {
    await gotoWelcome(envB.page, envB.origin);
    auditNetwork(envB, '环境 B');
    const stored = await envB.page.evaluate(() => Object.keys(localStorage));
    check('B-env', '环境 B 是全新配置（没有 A 的自动保存）', !stored.includes('pb.autosave.v1') && (await envB.page.locator('.workspace-empty').isVisible()), `localStorage 键：${stored.join(',') || '（空）'}`);

    const compareScene = (label, sceneB) => {
      check(label, '队伍行（队号/来源/时长/编排段）一致', JSON.stringify(sceneB.robots.map((r) => r.text)) === JSON.stringify(sceneAFinal.robots.map((r) => r.text)), sceneB.robots.map((r) => r.text.replace(/Arrange timeline.*?BlueRed/, '')).join(' / '));
      check(label, '场地与变体一致', sceneB.field === sceneAFinal.field && sceneB.variant === sceneAFinal.variant, `${sceneB.field} / ${sceneB.variant}`);
      check(label, '公差一致', sceneB.tolerance === sceneAFinal.tolerance, sceneB.tolerance);
      check(label, '风险条目（类型与时间窗）逐条一致', JSON.stringify(sceneB.items) === JSON.stringify(sceneAFinal.items), sceneB.items.map((i) => `${i.pair} ${i.when}`).join(' | '));
      check(label, '检查摘要一致', sceneB.summary === sceneAFinal.summary, sceneB.summary);
    };
    const sessionDiffs = async (label, refText, refLabel) => {
      const target = join(envBDir, `${label}.pb`);
      await saveSessionAs(envB.page, target);
      const again = readFileSync(target, 'utf8');
      const diffs = diffSessions(refText, again, { refLabel, actualLabel: `环境 B 重新保存的 ${label}.pb` });
      check(label, '会话层逐队一致：队伍归属、活动路线、等待、公差、场地变体、轨迹采样、警告、缺口', diffs.length === 0, diffs.map((d) => `${d.team} · ${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
      const risksRef = risksFromSession(refText, refLabel);
      const risksB = risksFromSession(again, `环境 B ${label}`);
      const riskDiffs = diffRisks(risksRef, risksB);
      check(label, '重算风险层一致：碰撞/出界/障碍的类型与时间窗', riskDiffs.length === 0, riskDiffs.map((d) => `${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
      report[label] = { diffs, riskDiffs, risks: riskLines(risksB) };
      return again;
    };

    // 1) 单独保存的 .pb。
    await openSessionFile(envB.page, join(handoffB, 'session-A.pb'));
    check('B-session', '打开 session-A.pb：三队按原顺序回来', (await rowCount(envB.page)) === 3 && !(await envB.page.locator('[data-check-restore]').count()), `rows=${await rowCount(envB.page)} 回退提示=${await envB.page.locator('[data-check-restore]').count()}`);
    const sceneB1 = await sceneSnapshot(envB.page);
    compareScene('B-session', sceneB1);
    report.sceneB = { standalone: sceneB1 };
    await sessionDiffs('B-session', sessionAText, 'session-A.pb');
    // 2) 包内完整方案。
    await openSessionFile(envB.page, fullPbPath);
    const restoreNotes = await envB.page.locator('[data-check-restore]').count();
    check('B-full', '打开 完整方案.pb：三队回来且无检查条件回退提示', (await rowCount(envB.page)) === 3 && restoreNotes === 0, `rows=${await rowCount(envB.page)}`);
    const sceneB2 = await sceneSnapshot(envB.page);
    compareScene('B-full', sceneB2);
    report.sceneB.full = sceneB2;
    await sessionDiffs('B-full', readFileSync(join(unpacked, '完整方案.pb'), 'utf8'), '包内 完整方案.pb');
    // 3) 单队 .pb：只含本队，保留等待/公差/变体；单队不要求复现跨队碰撞。
    const fullRisks = risksFromSession(readFileSync(join(unpacked, '完整方案.pb'), 'utf8'), '完整方案.pb');
    const fullObj = JSON.parse(readFileSync(join(unpacked, '完整方案.pb'), 'utf8'));
    for (const rel of teamPbs) {
      const team = rel.match(/各队方案\/(.+)\.pb$/)[1];
      await openSessionFile(envB.page, join(unpacked, rel));
      const rowsB = await rowsInfo(envB.page);
      check(`B-team-${team}`, `${rel}：只含本队`, rowsB.length === 1 && new RegExp(team).test(rowsB[0].text), rowsB.map((r) => r.text.replace(/Arrange timeline.*?BlueRed/, '')).join(' / '));
      const sceneTeam = await sceneSnapshot(envB.page);
      const teamChecks = parseSessionText(readFileSync(join(unpacked, rel), 'utf8'), rel).restored.checks;
      check(`B-team-${team}`, `${rel}：公差与场地变体随单队方案保留`, teamChecks.toleranceS === ADJUSTMENTS.toleranceS && teamChecks.fieldVariant === ADJUSTMENTS.fieldVariant && sceneTeam.variant === sceneAFinal.variant && sceneTeam.field === sceneAFinal.field, `文件内公差=${teamChecks.toleranceS} / 界面 ${sceneTeam.variant}`);
      check(`B-team-${team}`, `${rel}：单队不出现队伍间碰撞`, !sceneTeam.items.some((i) => i.kind === 'pair'), sceneTeam.items.map((i) => `${i.pair} ${i.when}`).join(' | ') || '（无风险条目）');
      const expectedSolo = sceneAFinal.items.filter((i) => i.kind !== 'pair' && i.pair === team);
      check(`B-team-${team}`, `${rel}：本队的出界/障碍风险与完整方案一致`, JSON.stringify(sceneTeam.items) === JSON.stringify(expectedSolo), sceneTeam.items.map((i) => `${i.pair} ${i.when}`).join(' | ') || '（无）');
      const teamText = readFileSync(join(unpacked, rel), 'utf8');
      const soloRisks = risksFromSession(teamText, rel);
      const expectRisks = { pairs: [], bounds: fullRisks.bounds.filter((r) => r.team === team), obstacles: fullRisks.obstacles.filter((r) => r.team === team) };
      const soloDiff = diffRisks(expectRisks, soloRisks);
      check(`B-team-${team}`, `${rel}：重算的本队风险与完整方案一致`, soloDiff.length === 0, soloDiff.map((d) => `${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
      const refRobot = fullObj.robots.find((r) => r.teamNumber === team);
      if (!refRobot) {
        check(`B-team-${team}`, `${rel}：完整方案里应有本队供逐字段对照`, false, '完整方案.pb 中缺少该队');
        continue;
      }
      const refText = JSON.stringify({ ...fullObj, robots: [refRobot] }, null, 2);
      // 单队方案里的这台车，必须与完整方案里的同一台车逐字段一致。
      await sessionDiffs(`B-team-${team}`, refText, `完整方案.pb 中的 ${team}`);
    }
    networkClean(envB, '环境 B');
  } finally {
    report.envB.closed = await envB.close();
    check('cleanup', '环境 B 的浏览器已退出、端口已释放', report.envB.closed.released, `端口 ${report.envB.closed.port}`);
  }

  /* ---------------- 同名 Center.ghostauto 正反序 ---------------- */
  section('4. 两队不同原件都叫 Center.ghostauto：正序与反序');
  const sameName = manifest.expected.samename;
  const sameNameRun = async (order, first, second) => {
    const dir = join(work, `envSame-${order}`);
    mkdirSync(dir, { recursive: true });
    await cloneDirectory(fullDist, join(dir, 'app'));
    const env = await openEnvironment({ appDir: join(dir, 'app'), profileDir: join(dir, 'profile') });
    let zip;
    try {
      await gotoWelcome(env.page, env.origin);
      await env.probeOffline();
      env.network.blocked.length = 0;
      env.errors.length = 0;
      await env.page.locator('.welcome-import').click();
      await looseImport(env.page, [join(inputs, first.path)]);
      await waitRows(env.page, 1);
      await env.page.locator('.robot-library-add').click();
      await looseImport(env.page, [join(inputs, second.path)]);
      await waitRows(env.page, 2);
      const rows = (await rowsInfo(env.page)).map((r) => r.text.replace(/Arrange timeline.*$/, '').trim());
      expect(`same-${order}`, `${order}：两次导入后两队都在（按导入顺序）`, rows, [first.teamNumber, second.teamNumber]);
      await menuClick(env.page, 'Export Solution Package…');
      const download = await env.page.waitForEvent('download', { timeout: 120_000 });
      zip = join(dir, download.suggestedFilename());
      await download.saveAs(zip);
      networkClean(env, `同名对照 ${order}`);
    } finally {
      const closed = await env.close();
      check('cleanup', `同名对照 ${order} 的浏览器已退出、端口已释放`, closed.released, `端口 ${closed.port}`);
    }
    const out = join(dir, 'unpacked');
    unpack(zip, out);
    const files = walk(out);
    for (const t of sameName.teams) {
      const expected = manifest.files.find((f) => f.path === t.path);
      const rel = `原始导入文件/${t.teamNumber}/Center.ghostauto`;
      const ok = files.includes(rel) && sha256(readFileSync(join(out, rel))) === expected.sha256;
      check(`same-${order}`, `${order}：${t.teamNumber} 的 Center.ghostauto 原件逐字节正确`, ok, ok ? `${expected.bytes} B sha256=${expected.sha256.slice(0, 16)}…` : `包内缺少 ${rel}`);
    }
    expect(`same-${order}`, `${order}：方案包里每个队各一份同名原件`, files.filter((f) => f.startsWith('原始导入文件/')).sort(), ['原始导入文件/0001/Center.ghostauto', '原始导入文件/0002/Center.ghostauto']);
    return { dir, out, files };
  };
  const forward = await sameNameRun('正序', sameName.teams[0], sameName.teams[1]);
  const reverse = await sameNameRun('反序', sameName.teams[1], sameName.teams[0]);
  for (const t of sameName.teams) {
    const a = readFileSync(join(forward.out, `各队方案/${t.teamNumber}.pb`), 'utf8');
    const b = readFileSync(join(reverse.out, `各队方案/${t.teamNumber}.pb`), 'utf8');
    // 两次独立导入的随机 id 不同，按队号归一化；槽位色随导入顺序分配，不是队伍属性。
    const diffs = diffSessions(a, b, { refLabel: `正序 ${t.teamNumber}.pb`, actualLabel: `反序 ${t.teamNumber}.pb`, normalizeIds: true, ignoreColor: true });
    check('same-cross', `${t.teamNumber}：正序与反序的单队方案除随机 id/槽位色外一致`, diffs.length === 0, diffs.map((d) => `${d.team} · ${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
    const ra = risksFromSession(a, `正序 ${t.teamNumber}`);
    const rb = risksFromSession(b, `反序 ${t.teamNumber}`);
    const rd = diffRisks(ra, rb);
    check('same-cross', `${t.teamNumber}：正序与反序重算的本队风险一致`, rd.length === 0, rd.map((d) => `${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
  }
  info('同名对照', '正序与反序的完整方案队伍顺序不同（0001,0002 vs 0002,0001），属导入顺序的既定语义，不算差异');

  /* ---------------- 受限 viewer ---------------- */
  section('5. 受限 viewer（网站构建）：能打开交接的方案，但保留原有限制');
  const envVDir = join(work, 'envViewer');
  mkdirSync(envVDir, { recursive: true });
  await cloneDirectory(viewerDist, join(envVDir, 'app'));
  const envV = await openEnvironment({ appDir: join(envVDir, 'app'), profileDir: join(envVDir, 'profile') });
  try {
    await gotoWelcome(envV.page, envV.origin);
    auditNetwork(envV, '受限 viewer');
    await openSessionFile(envV.page, fullPbPath);
    check('V-open', 'viewer 能打开交接来的 完整方案.pb：三队回来', (await rowCount(envV.page)) === 3, `rows=${await rowCount(envV.page)}`);
    const sceneV = await sceneSnapshot(envV.page);
    check('V-open', 'viewer 复现同样的风险条目（类型与时间窗）', JSON.stringify(sceneV.items) === JSON.stringify(sceneAFinal.items), sceneV.items.map((i) => `${i.pair} ${i.when}`).join(' | '));
    check('V-open', 'viewer 复现公差与场地变体', sceneV.tolerance === sceneAFinal.tolerance && sceneV.variant === sceneAFinal.variant, `${sceneV.tolerance} / ${sceneV.variant}`);
    const leaks = await envV.page.locator('button, a, summary').evaluateAll((nodes) => nodes
      .filter((el) => /save session|export solution|export gif|export png|share nearby/i.test(`${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''}`))
      .map((el) => (el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 40)));
    check('V-limit', 'viewer 没有任何保存/导出入口（原有限制保留）', leaks.length === 0, leaks.slice(0, 3).join(' | ') || '0 个');
    await envV.page.getByRole('button', { name: 'File', exact: true }).click();
    const fileItems = (await envV.page.locator('.menu-panel .menu-item-label').allTextContents()).map((s) => s.trim());
    check('V-limit', 'File 菜单保留导入/打开，不含保存/导出/蓝牙分享', fileItems.some((l) => /import files/i.test(l)) && fileItems.some((l) => /import folder/i.test(l)) && fileItems.some((l) => /open saved session/i.test(l)) && !fileItems.some((l) => /share nearby|save session|export/i.test(l)), fileItems.join(' / '));
    await envV.page.keyboard.press('Escape');
    let leaked = null;
    envV.page.on('download', (d) => { leaked = d.suggestedFilename(); });
    for (const combo of ['Control+s', 'Meta+s']) {
      await envV.page.keyboard.press(combo);
      await envV.page.waitForTimeout(800);
    }
    check('V-limit', 'viewer 里 Ctrl/Cmd+S 不产生任何下载', leaked === null, leaked ?? '无下载');
    networkClean(envV, '受限 viewer');
    report.viewer = { items: sceneV.items };
  } finally {
    const closed = await envV.close();
    check('cleanup', 'viewer 环境的浏览器已退出、端口已释放', closed.released, `端口 ${closed.port}`);
  }

  /* ---------------- 镜像交接：#455 专项回归（手动保存、自动恢复、方案包、取消镜像） ---------------- */
  section('6. 镜像交接（单队左右镜像能否随方案与自动保存可靠交接）');
  {
    const dir = join(work, 'envMirror');
    mkdirSync(dir, { recursive: true });
    const mirrorSaved = join(dir, 'mirrored.pb');
    const mirrorZip = join(dir, 'mirrored-solution.zip');
    const mirrorUnpacked = join(dir, 'unpacked');
    const envM1 = await openEnvironment({ appDir: join(envADir, 'app'), profileDir: join(dir, 'profileA') });
    let itemsBefore;
    let itemsMirrored;
    let itemsReloaded;
    let mirrorSavedText;
    try {
      await gotoWelcome(envM1.page, envM1.origin);
      await envM1.probeOffline();
      envM1.network.blocked.length = 0;
      envM1.errors.length = 0;
      await envM1.page.locator('.welcome-import').click();
      await looseImport(envM1.page, [join(inputs, sameName.teams[0].path), join(inputs, sameName.teams[1].path)]);
      await waitRows(envM1.page, 2);
      await ensureChecksTab(envM1.page);
      itemsBefore = await panelItems(envM1.page);
      const pairBefore = itemsBefore.find((i) => i.kind === 'pair');
      const winBefore = windowOf(pairBefore?.when);
      check('mirror', '两条样本路线本来有 1 处 0001 × 0002 碰撞（3.84–5.32 s）', itemsBefore.filter((i) => i.kind === 'pair').length === 1 && !!winBefore && within(winBefore[0], 3.84, 0.01) && within(winBefore[1], 5.32, 0.01), itemsBefore.map((i) => `${i.pair} ${i.when}`).join(' | '));
      const mirrorBtn = row(envM1.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button');
      await mirrorBtn.click();
      await envM1.page.waitForTimeout(500);
      itemsMirrored = await panelItems(envM1.page);
      check('mirror', '镜像 0001 后碰撞消失，按钮显示已镜像', itemsMirrored.filter((i) => i.kind === 'pair').length === 0 && (await mirrorBtn.getAttribute('aria-pressed')) === 'true', itemsMirrored.map((i) => `${i.pair} ${i.when}`).join(' | ') || '0 处');

      // 在当前导入会话内保存 .pb 与导出方案包 ZIP（原件仅存于本次导入会话内存中）。
      await saveSessionAs(envM1.page, mirrorSaved);
      mirrorSavedText = readFileSync(mirrorSaved, 'utf8');
      const mirrorParsed = parseSessionText(mirrorSavedText, 'mirrored.pb');
      const mirrorRisks = risksFromSession(mirrorSavedText, 'mirrored.pb');
      check('mirror-pb', '保存的 mirrored.pb 保留镜像标志与源坐标（采样未预镜像，重算 0 处碰撞）', mirrorParsed.restored.robots[0]?.mirrored === true && within(mirrorParsed.restored.robots[0]?.trajectory.samples[0]?.y ?? NaN, 2.0, 1e-6) && mirrorRisks.pairs.length === 0, `mirrored=${mirrorParsed.restored.robots[0]?.mirrored} y0=${mirrorParsed.restored.robots[0]?.trajectory.samples[0]?.y} 重算碰撞=${mirrorRisks.pairs.length}`);

      await menuClick(envM1.page, 'Export Solution Package…');
      const mirrorZipDownload = await envM1.page.waitForEvent('download', { timeout: 120_000 });
      await mirrorZipDownload.saveAs(mirrorZip);
      check('mirror-zip', '镜像方案 ZIP 导出成功', statSync(mirrorZip).size > 1000, `${statSync(mirrorZip).size} B`);

      // 自动保存恢复：刷新页面，确认本地自动保存重开后镜像状态与几何仍一致。
      await envM1.page.waitForTimeout(800);
      await envM1.page.reload({ waitUntil: 'domcontentloaded' });
      await waitRows(envM1.page, 2);
      itemsReloaded = await panelItems(envM1.page);
      const reloadedPressed = await row(envM1.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button').getAttribute('aria-pressed');
      check('mirror-autosave', '自动保存刷新恢复后镜像仍生效（按钮亮、0 处碰撞）', reloadedPressed === 'true' && JSON.stringify(itemsReloaded) === JSON.stringify(itemsMirrored), `aria-pressed=${reloadedPressed}，碰撞=${itemsReloaded.map((i) => `${i.pair} ${i.when}`).join(' | ') || '0 处'}`);
      networkClean(envM1, '镜像环境 A');
    } finally {
      const closed = await envM1.close();
      check('cleanup', '镜像环境 A 的浏览器已退出、端口已释放', closed.released, `端口 ${closed.port}`);
    }

    unpack(mirrorZip, mirrorUnpacked);
    const mirrorZipFiles = walk(mirrorUnpacked);
    const mirrorFullPbPath = join(mirrorUnpacked, '完整方案.pb');
    const mirrorTeam1PbPath = join(mirrorUnpacked, `各队方案/${sameName.teams[0].teamNumber}.pb`);
    const mirrorFullText = readFileSync(mirrorFullPbPath, 'utf8');
    const mirrorZipDiff = diffSessions(mirrorSavedText, mirrorFullText, { refLabel: 'mirrored.pb', actualLabel: '镜像包 完整方案.pb' });
    check('mirror-zip', '镜像方案包 完整方案.pb 与单独保存的 mirrored.pb 一致', mirrorZipDiff.length === 0, mirrorZipDiff.map((d) => `${d.team}.${d.field}: ${d.ref} → ${d.actual}`).join(' | ') || '无差异');
    const mirrorReadme = readFileSync(join(mirrorUnpacked, 'README.md'), 'utf8');
    check('mirror-zip', '镜像方案包 README 碰撞摘要按实际分析视图为 0', /Collision intervals 碰撞区间:\s*0\b/.test(mirrorReadme), mirrorReadme.match(/Collision intervals[^\n]*/)?.[0] ?? '缺失');
    for (const t of sameName.teams) {
      const expected = manifest.files.find((f) => f.path === t.path);
      const rel = `原始导入文件/${t.teamNumber}/Center.ghostauto`;
      const ok = mirrorZipFiles.includes(rel) && sha256(readFileSync(join(mirrorUnpacked, rel))) === expected.sha256;
      check('mirror-zip', `镜像方案包原件逐字节一致：${rel}`, ok, ok ? `${expected.bytes} B sha256=${expected.sha256.slice(0, 16)}…` : `缺失或哈希不符`);
    }

    const envM2 = await openEnvironment({ appDir: join(envADir, 'app'), profileDir: join(dir, 'profileB') });
    try {
      await gotoWelcome(envM2.page, envM2.origin);
      await openSessionFile(envM2.page, mirrorSaved);
      const itemsReopened = await panelItems(envM2.page);
      const pressed = await row(envM2.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button').getAttribute('aria-pressed');
      check('mirror', '全新环境打开 mirrored.pb 后镜像仍生效（碰撞清单与镜像后一致）', JSON.stringify(itemsReopened) === JSON.stringify(itemsMirrored), `镜像后 ${itemsMirrored.length} 处 → 重开后 ${itemsReopened.map((i) => `${i.pair} ${i.when}`).join(' | ') || '0 处'}`);
      check('mirror', '镜像按钮状态与实际几何一致', pressed === 'true' && itemsReopened.filter((i) => i.kind === 'pair').length === 0, `按钮 aria-pressed=${pressed}，重开后队伍碰撞 ${itemsReopened.filter((i) => i.kind === 'pair').length} 处`);

      // 连续第二次保存并比对：确认重开后再保存不发生二次镜像或位姿漂移。
      const mirrorResaved = join(dir, 'mirrored-reopened.pb');
      await saveSessionAs(envM2.page, mirrorResaved);
      const mirrorResavedText = readFileSync(mirrorResaved, 'utf8');
      const roundtripDiffs = diffSessions(mirrorSavedText, mirrorResavedText, { refLabel: 'mirrored.pb', actualLabel: '重开后再保存 mirrored-reopened.pb' });
      const roundtripRiskDiffs = diffRisks(risksFromSession(mirrorSavedText, 'mirrored.pb'), risksFromSession(mirrorResavedText, 'mirrored-reopened.pb'));
      check('mirror-roundtrip', '连续两次保存重开：会话采样与标志逐字段一致', roundtripDiffs.length === 0, roundtripDiffs.map((d) => `${d.team} · ${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');
      check('mirror-roundtrip', '连续两次保存重开：重算风险层一致', roundtripRiskDiffs.length === 0, roundtripRiskDiffs.map((d) => `${d.field}：${d.ref} → ${d.actual}`).join(' | ') || '无差异');

      // 包内完整方案.pb 与单队方案 0001.pb。
      await openSessionFile(envM2.page, mirrorFullPbPath);
      const itemsZipFull = await panelItems(envM2.page);
      const fullPressed = await row(envM2.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button').getAttribute('aria-pressed');
      check('mirror-zip', '全新环境打开镜像包 完整方案.pb：按钮亮、0 处碰撞', fullPressed === 'true' && JSON.stringify(itemsZipFull) === JSON.stringify(itemsMirrored), `aria-pressed=${fullPressed}，碰撞=${itemsZipFull.length} 处`);

      await openSessionFile(envM2.page, mirrorTeam1PbPath);
      const soloRows = await rowsInfo(envM2.page);
      const soloPressed = await row(envM2.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button').getAttribute('aria-pressed');
      const soloResaved = join(dir, 'mirrored-solo-reopened.pb');
      await saveSessionAs(envM2.page, soloResaved);
      const fullObj = JSON.parse(mirrorFullText);
      const soloRefText = JSON.stringify({ ...fullObj, robots: [fullObj.robots.find((r) => r.teamNumber === sameName.teams[0].teamNumber)] }, null, 2);
      const soloDiffs = diffSessions(soloRefText, readFileSync(soloResaved, 'utf8'), { refLabel: '完整方案.pb 中的 0001', actualLabel: '重开单队 0001.pb 后再保存' });
      check('mirror-zip', '全新环境打开镜像单队方案 各队方案/0001.pb：仅含本队、镜像标志与几何采样一致', soloRows.length === 1 && soloPressed === 'true' && soloDiffs.length === 0, soloDiffs.map((d) => `${d.team} · ${d.field}：${d.ref} → ${d.actual}`).join(' | ') || `rows=${soloRows.length} aria-pressed=${soloPressed}`);

      // 重开后取消镜像：碰撞原样回来（3.84–5.32 s）。
      await openSessionFile(envM2.page, mirrorSaved);
      const unmirrorBtn = row(envM2.page, sameName.teams[0].teamNumber).locator('.robot-mirror-button');
      await unmirrorBtn.click();
      await envM2.page.waitForTimeout(500);
      const itemsUnmirrored = await panelItems(envM2.page);
      const unmirroredPressed = await unmirrorBtn.getAttribute('aria-pressed');
      check('mirror-unmirror', '重开后取消镜像：按钮熄灭且原 0001 × 0002 碰撞（3.84–5.32 s）恢复', unmirroredPressed === 'false' && JSON.stringify(itemsUnmirrored) === JSON.stringify(itemsBefore), `aria-pressed=${unmirroredPressed}，碰撞=${itemsUnmirrored.map((i) => `${i.pair} ${i.when}`).join(' | ') || '0 处'}`);

      report.mirror = {
        before: itemsBefore,
        mirrored: itemsMirrored,
        reloaded: itemsReloaded,
        reopened: itemsReopened,
        unmirrored: itemsUnmirrored,
        pressed,
      };
      networkClean(envM2, '镜像环境 B');
    } finally {
      const closed = await envM2.close();
      check('cleanup', '镜像环境 B 的浏览器已退出、端口已释放', closed.released, `端口 ${closed.port}`);
    }
  }

  /* ---------------- 桌面应用与实体第二台电脑：人工清单 ---------------- */
  section('7. 已安装桌面应用 / 第二台实体电脑');
  notRun('desktop', '已安装桌面应用打开交接方案', '本脚本不驱动桌面 App（需要可见窗口与原生菜单自动化，且会触碰日常 App 的会话存储）；步骤见 README 人工清单');
  notRun('cross-machine', '第二台实体电脑跨机通过', '环境 B 只是同机独立浏览器配置的模拟换机；未在第二台实体电脑执行');
} catch (error) {
  console.error(`\n[环境错误] ${error?.stack ?? error}`);
  report.fatal = String(error?.message ?? error);
  report.finishedAt = new Date().toISOString();
  report.results = results;
  report.notes = notes;
  report.summary = { passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, knownDefectFailures: results.filter((r) => !r.ok && r.known).length, newFailures: results.filter((r) => !r.ok && !r.known).length, notRun: notes.filter((n) => n.notRun).length };
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`中断前已通过 ${report.summary.passed} 项、失败 ${report.summary.failed} 项；退出码 2（环境错误，不算通过）`);
  process.exit(2);
}

writeReport();

function writeReport() {
  const failed = results.filter((r) => !r.ok);
  const knownFailed = failed.filter((r) => r.known);
  const newFailed = failed.filter((r) => !r.known);
  const notRunItems = notes.filter((n) => n.notRun);
  report.finishedAt = new Date().toISOString();
  report.results = results;
  report.notes = notes;
  report.summary = { passed: results.length - failed.length, failed: failed.length, knownDefectFailures: knownFailed.length, newFailures: newFailed.length, notRun: notRunItems.length };
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n== 汇总 ==`);
  const knownSuffix = report.summary.knownDefectFailures > 0
    ? `（其中 ${report.summary.knownDefectFailures} 项对应已知缺陷，${report.summary.newFailures} 项为其他失败）`
    : '';
  console.log(`通过 ${report.summary.passed} / 失败 ${report.summary.failed}${knownSuffix} / 未执行 ${report.summary.notRun}（未执行不计入通过）`);
  for (const n of notRunItems) console.log(`  [未执行] ${n.id} ${n.title} — ${n.why}`);
  for (const f of failed) console.log(`  [FAIL${f.known ? `·已知缺陷 ${f.known}` : ''}] ${f.group} · ${f.id} ${f.title} — ${f.detail}`);
  console.log(`报告：${join(work, 'report.json')}`);
  if (tamper) {
    // 负对照只看“非已知缺陷”的失败：篡改必须被比对新检出，不能靠已知缺陷凑数。
    if (newFailed.length > 0) console.log(`负对照（--tamper ${tamper}）：篡改被 ${newFailed.length} 项检出，测试按预期失败；退出码 1`);
    else { console.log(`负对照（--tamper ${tamper}）：篡改没有被任何（非已知缺陷的）检查项检出 —— 比对逻辑有漏洞；退出码 3`); process.exit(3); }
  }
  if (orchestrationError) { console.log('编排脚本自身出现未处理异常；退出码 2（环境错误，不算通过）'); process.exit(2); }
  process.exit(failed.length > 0 ? 1 : 0);
}
