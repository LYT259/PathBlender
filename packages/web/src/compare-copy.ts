import type { Lang } from './i18n';
import {
  DEFAULT_PLAN_VS_LOG_LABELS,
  type PlanVsLogLabelKey,
  type PlanVsLogTranslator,
} from './components/PlanVsLogPanel';

/**
 * Copy for the Plan vs. Log comparison entry and PlanVsLogPanel (Stage 07-2A).
 *
 * Follows the standalone copy-module pattern of `engagement-copy.ts` so the 43
 * existing `i18n/*.ts` dictionaries stay untouched during UI wiring:
 * - Stage 07-2A (UI owner): defines all entry keys + all `PlanVsLogLabelKey`
 *   master strings in English (`en`) and Simplified Chinese (`zh`), falling
 *   back to `en` for remaining locales.
 * - Stage 07-2B (i18n translation owner): adds the remaining 40+ locales to
 *   `compareTranslations` (matching `LANG_META`, keeping every `{placeholder}`
 *   intact, and never introducing literal `0°` into `headingMissingNote`).
 */
export const compareEntryEnglish = {
  'entry.tab': 'Compare',
  'entry.tabHint': 'Compare planned path vs. logged run',
  'entry.planLabel': 'Plan',
  'entry.logLabel': 'Log',
  'entry.planSelectAria': 'Select planned trajectory',
  'entry.logSelectAria': 'Select logged trajectory',
  'entry.noPlans': 'No planned trajectory imported',
  'entry.noLogs': 'No WPILOG trajectory imported',
  'entry.loadLog': 'Load .wpilog…',
  'entry.loadLogHint': 'Load a .wpilog for comparison only (never added to session robots or collision checks)',
  'entry.clearTempLogs': 'Clear temp logs',
  'entry.tempLogTag': 'Compare only',
  'entry.emptyTitle': 'Choose a plan and a log to compare',
  'entry.needBoth': 'Import a planned path (.auto / .path / .traj) and a WPILOG run, or load a .wpilog above for comparison only.',
  'entry.needPlan': 'Import a planned path (.auto / .path / .traj / .ghostauto) to compare against the selected log.',
  'entry.needLog': 'Import a WPILOG file or load a .wpilog above for comparison only. Temporary logs never enter session robots or collision checks.',
  'entry.tempNote': 'Temporary view — never duplicates robots or alters collision checks.',
} as const;

export const compareEnglish = {
  ...DEFAULT_PLAN_VS_LOG_LABELS,
  ...compareEntryEnglish,
} as const;

export type CompareEntryKey = keyof typeof compareEntryEnglish;
export type CompareKey = keyof typeof compareEnglish;
export type CompareDictionary = Record<CompareKey, string>;

// Compile-time guard: every PlanVsLogPanel label key is covered by compareEnglish.
const _planVsLogKeysCovered: Record<PlanVsLogLabelKey, string> = compareEnglish;
void _planVsLogKeysCovered;

export const compareZh: CompareDictionary = {
  // Entry & selector chrome
  'entry.tab': '日志对照',
  'entry.tabHint': '对照规划路径与实跑日志',
  'entry.planLabel': '规划轨迹',
  'entry.logLabel': '实跑日志',
  'entry.planSelectAria': '选择规划轨迹',
  'entry.logSelectAria': '选择实跑日志轨迹',
  'entry.noPlans': '尚未导入规划轨迹',
  'entry.noLogs': '尚未导入实跑日志',
  'entry.loadLog': '加载对照日志…',
  'entry.loadLogHint': '仅用于对照加载 .wpilog（不会加入会话机器人或参与碰撞检查）',
  'entry.clearTempLogs': '清除临时日志',
  'entry.tempLogTag': '仅对照',
  'entry.emptyTitle': '选择一条规划与一条日志开始对照',
  'entry.needBoth': '请先导入规划路径（.auto / .path / .traj）与实跑 WPILOG，或在上方仅用于对照加载 .wpilog。',
  'entry.needPlan': '请导入一条规划路径（.auto / .path / .traj / .ghostauto）以与已选日志对照。',
  'entry.needLog': '请导入 WPILOG 文件，或在上方仅用于对照加载 .wpilog。临时对照日志不会加入会话机器人或参与碰撞检查。',
  'entry.tempNote': '临时对照视图——不重复添加机器人，不影响碰撞检查。',

  // Panel header
  title: '规划 vs 实跑日志',
  close: '关闭对照面板',
  planSourceFallback: '规划',
  logSourceFallback: '日志',
  vs: '对照',

  // Duration card
  durationTitle: '时长分解',
  plannedDuration: '规划预览',
  plannedPath: '规划路径',
  declaredWait: '声明等待',
  actualDuration: '日志时长',
  durationDelta: '差值（日志 − 规划）',
  unknownNamedCommands: '未知耗时命名命令（未计入预览）',
  approximatedGroups: '串行近似命令组',
  timingResolvedIncomplete: '命令树未完全解析',
  timingSourceFull: '完整机器人配置',
  timingSourcePartial: '部分机器人配置',
  timingSourceDefault: '默认机器人配置',
  timingSourceLogged: '实跑日志计时',
  timingSourceUnspecified: '计时来源未注明',

  // Alignment controls
  alignmentTitle: '时间对齐',
  offsetLabel: '手动日志时间偏移',
  offsetFormula: 'tPlan = tLog + 偏移',
  offsetDecrease: '偏移减少 0.1 秒',
  offsetIncrease: '偏移增加 0.1 秒',
  offsetReset: '0',
  offsetResetAria: '重置偏移为 0 秒',
  autoAlignLabel: '自动时间对齐',
  autoAlignHint: '在手动偏移 ±{radius} 范围内搜索',
  appliedOffsetLabel: '生效偏移',
  appliedModeAuto: '已自动应用',
  appliedModeAutoFallback: '自动不可用 · 手动',
  appliedModeManual: '手动',

  // Chart
  chartTitle: '误差曲线',
  chartAriaLabel: '误差随规划时间变化',
  metricPosition: '位置',
  metricHeading: '航向',
  metricVelocity: '速度',
  jumpToPeak: '跳到峰值',
  peakAt: '峰值 @ {t}',
  chartEmptyTitle: '无可比较的时间窗口',
  chartEmptyHint: '当前时间对齐下无法计算时序误差指标。',
  chartReadoutPlanTime: '规划 {t}',
  chartReadoutLogTime: '日志 {t}',
  chartKeyboardHint: '方向键浏览 · Enter 跳转 · P 跳峰值',

  // Position card
  positionTitle: '位置误差',
  statMean: '均值',
  statRms: '均方根',
  statP95: 'P95',
  statMax: '最大',
  jumpAction: '跳转 @ {t}',

  // Heading card
  headingTitle: '航向误差',
  headingMissingTitle: '航向缺测',
  headingMissingNote: '日志航向不可用；回退显示角度不计入误差统计。',
  headingMeanAbs: '均值 |Δθ|',
  headingRms: '均方根',
  headingP95: 'P95',
  headingMaxAbs: '最大 |Δθ|',
  headingMeanSigned: '有符号均值',

  // Velocity card
  velocityTitle: '速度差',
  velocityMean: '均值 Δv',
  velocityRms: '均方根 Δv',
  velocityMax: '最大 Δv',
  velocitySpeedDelta: '均值 Δ速率',

  // Start / End card
  startEndTitle: '起终点位姿差',
  startEndCaption: '比较双方各自的首末位姿（与时间偏移无关）。',
  endpointStart: '起点（首帧位姿）',
  endpointEnd: '终点（末帧位姿）',
  endpointHeadingDiff: 'Δθ',
  endpointPlanPose: '规划 @ {t}：({x}, {y}, {h})',
  endpointLogPose: '日志 @ {t}：({x}, {y}, {h})',

  // Coverage & gaps card
  coverageTitle: '有效覆盖与排除缺口',
  coverageOfPlan: '有效 / 规划',
  coverageOfOverlap: '有效 / 重叠',
  excludedGapTime: '已排除缺口',
  totalLogGaps: '日志总缺口',
  gapCountLabel: '断流缺口',
  jumpCountLabel: '跳变',
  overlapGapsLabel: '窗内缺口',
  legendValid: '有效 {t}',
  legendExcluded: '排除 {t}',

  // Warnings & caveats
  caveatsTitle: '提示与说明',
  likelyTargetTitle: '疑似目标／期望位姿（非实测底盘位姿）',
  likelyTargetBody: '所选日志条目更像设定值或目标位姿。此处的低跟踪误差不一定反映真实底盘表现。',
  rawLogWarnings: '附加日志警告（{n}）',

  // Special timing-source caveat refinements
  'caveat.timing-source-unspecified': '规划计时来源未注明（例如预生成的 Choreo 轨迹）；预览时长不保证等于实车执行时长。',
  'caveat.timing-source-default-config': '规划使用默认机器人配置而非完整配置；预览时长不可当作实车预期时长。',
  'caveat.timing-source-partial-config': '规划仅使用部分机器人配置而非完整配置；预览时长不可当作实车预期时长。',
  'caveat.timing-source-logged': '规划侧计时来源为实跑日志而非完整配置；将该时长当作规划预期前请核对来源配对。',

  // All 22 core caveat codes
  'caveat.empty-samples': '规划或日志轨迹缺少可用采样点，无法进行时序对照。',
  'caveat.single-sample': '仅存在单个可用采样点，无法形成可比较的时间窗口。',
  'caveat.zero-duration': '规划或日志轨迹的时间跨度为零，无法进行时序对照。',
  'caveat.no-overlap': '当前时间偏移下无重叠时间窗口。请调整时间偏移或开启自动对齐，并确认两侧属于同一辆车与同一自动段。',
  'caveat.all-gap-overlap': '整个重叠窗口均由已排除的日志断流或跳变构成，无可信比较点。',
  'caveat.invalid-step': '采样步长参数非法，已回退为默认步长。',
  'caveat.invalid-offset': '时间对齐偏移或搜索半径参数非法，已回退为安全值。',
  'caveat.gaps-excluded': '已从误差统计中排除 {seconds} 的日志断流／跳变（绝不跨缺口插值或保持）。',
  'caveat.heading-missing': '日志航向缺测或含非有限值，航向误差不可用（回退角度仅作显示）。',
  'caveat.likely-target-pose': '日志位姿条目疑似目标／期望位姿，而非实测机器人位姿。',
  'caveat.timing-summary-unavailable': '自动路径时长分解不可用；规划路径时长与声明等待时长未知。',
  'caveat.timing-source-not-full-config': '规划计时来源非完整机器人配置；预览时长不保证等于实车时长。',
  'caveat.unknown-named-commands': '未知耗时的命名命令（{commands}）未计入规划预览时长。',
  'caveat.approximated-groups': '命令组（{types}）按串行近似预览；真实并发／竞态／限时调度耗时可能不同。',
  'caveat.auto-timing-not-fully-resolved': '自动命令树未完全解析；规划预览时长不完整。',
  'caveat.preview-not-robot-expected': '规划时长仅为模型预览估算，并非实车执行时长保证。',
  'caveat.auto-align-applied': '自动时间对齐通过最小化位置均方根误差应用了 {offset} 偏移；请结合实际起步延迟核对。',
  'caveat.auto-align-unavailable': '自动时间对齐未找到足够的非缺口重叠区间，已回退至手动偏移。',
  'caveat.series-thinned': '误差曲线点已抽稀显示；摘要统计与峰值仍基于完整评估网格计算。',
  'caveat.non-finite-samples-dropped': '已忽略部分时间或位置为非有限值的损坏采样点。',
  'caveat.unsupported-command-types': '未建模的命令类型未计入规划预览时长。',
  'caveat.missing-path-references': '预览生成时缺少一个或多个被引用的路径文件。',
};

/**
 * Shipped dictionaries for Stage 07-2A: English master (`en`, `en-GB`) and
 * Simplified Chinese (`zh`). Remaining locales temporarily fall back to `en`
 * in `compareText` until Stage 07-2B fills them in.
 */
export const compareTranslations: Partial<Record<Lang, CompareDictionary>> = {
  en: compareEnglish,
  'en-GB': compareEnglish,
  zh: compareZh,
};

export function isCompareKey(key: string): key is CompareKey {
  return Object.prototype.hasOwnProperty.call(compareEnglish, key);
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

export function compareText(
  lang: Lang,
  key: CompareKey,
  vars?: Record<string, string | number>,
): string {
  const dict = compareTranslations[lang] ?? compareEnglish;
  const template = dict[key] ?? compareEnglish[key];
  return interpolate(template, vars);
}

export function createCompareTranslator(lang: Lang): PlanVsLogTranslator {
  return (key, vars) => (isCompareKey(key) ? compareText(lang, key, vars) : undefined);
}
