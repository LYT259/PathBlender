import type { Pose2d, TimingSource, Trajectory, TrajectoryGap } from '../types';
import type { AutoCommandGroupFinding } from '../parsers/pathplanner-auto';
import { wrapAngle } from '../math';

export const DEFAULT_PLAN_VS_LOG_STEP_S = 0.05;
export const DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS = 2000;
export const DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S = 5;

const EPS_S = 1e-9;
const HOLE_MERGE_EPS_S = 1e-9;
const MAX_GRID_INTERVALS = 100_000;
const AUTO_PROBE_COUNT = 64;
const AUTO_COARSE_INTERVALS = 200;

export type PlanVsLogCaveatCode =
  | 'empty-samples'
  | 'single-sample'
  | 'zero-duration'
  | 'no-overlap'
  | 'all-gap-overlap'
  | 'invalid-step'
  | 'invalid-offset'
  | 'gaps-excluded'
  | 'heading-missing'
  | 'likely-target-pose'
  | 'timing-summary-unavailable'
  | 'timing-source-not-full-config'
  | 'unknown-named-commands'
  | 'approximated-groups'
  | 'auto-timing-not-fully-resolved'
  | 'preview-not-robot-expected'
  | 'auto-align-applied'
  | 'auto-align-unavailable'
  | 'series-thinned'
  | 'non-finite-samples-dropped'
  | 'unsupported-command-types'
  | 'missing-path-references';

export interface PlanVsLogOptions {
  /** 时间偏移（秒）：tPlan = tLog + logTimeOffsetS，即 tLog = tPlan - logTimeOffsetS。默认 0。 */
  logTimeOffsetS?: number;
  /** 名义采样步长（秒），默认 0.05；非有限或 <= 0 回退默认步长。 */
  stepS?: number;
  /** 是否在手动偏移 ±maxAutoOffsetS 内按位置 RMSE 自动搜索时间偏移，默认 false。 */
  autoAlignTime?: boolean;
  /** 自动时间对齐搜索半径（秒），默认 5，必须有限且 >= 0。 */
  maxAutoOffsetS?: number;
  /** 逐点序列最大保留点数（统计在完整网格上计算），默认 2000。 */
  maxSeriesPoints?: number;
}

export interface PlanVsLogTimeAlignment {
  requestedOffsetS: number;
  autoAlignEnabled: boolean;
  autoApplied: boolean;
  autoEstimatedOffsetS: number | null;
  appliedOffsetS: number;
  searchRadiusS: number;
}

export interface PlanVsLogCoverage {
  planSpanS: number;
  logSpanS: number;
  overlapDurationS: number;
  excludedGapDurationS: number;
  validDurationS: number;
  /** 有效非缺口重叠时长占规划预览时长的比例（0..1，规划时长为 0 时为 0）。 */
  coverageRatio: number;
  /** 有效非缺口重叠时长占几何重叠时长的比例（0..1，几何重叠为 0 时为 0）。 */
  overlapCoverageRatio: number;
  comparedWindowCount: number;
  /** 完整评估网格点数（抽稀 series 之前）。 */
  pointCount: number;
}

export interface PlanVsLogGapSummary {
  gapCount: number;
  gapKindCount: number;
  jumpCount: number;
  totalGapDurationS: number;
  overlapGapCount: number;
  excludedDurationS: number;
}

export interface PlanVsLogPositionExtremum {
  errorM: number;
  planTimeS: number;
  logTimeS: number;
  planPose: Pose2d;
  logPose: Pose2d;
}

export interface PlanVsLogPositionError {
  meanM: number | null;
  rmsM: number | null;
  p95M: number | null;
  maxM: number | null;
  maxPoint: PlanVsLogPositionExtremum | null;
}

export interface PlanVsLogHeadingExtremum {
  errorRad: number;
  absErrorRad: number;
  planTimeS: number;
  logTimeS: number;
  planHeadingRad: number;
  logHeadingRad: number;
}

export interface PlanVsLogHeadingError {
  meanAbsRad: number | null;
  rmsRad: number | null;
  p95AbsRad: number | null;
  maxAbsRad: number | null;
  /** 圆周均值（atan2 合成），范围 (-π, π]。 */
  meanSignedRad: number | null;
  maxPoint: PlanVsLogHeadingExtremum | null;
}

export interface PlanVsLogVelocityExtremum {
  diffMps: number;
  speedDeltaMps: number;
  planTimeS: number;
  logTimeS: number;
  planSpeedMps: number;
  logSpeedMps: number;
}

export interface PlanVsLogVelocityError {
  meanDiffMps: number | null;
  rmsDiffMps: number | null;
  maxDiffMps: number | null;
  meanSpeedDeltaMps: number | null;
  maxPoint: PlanVsLogVelocityExtremum | null;
}

export interface PlanVsLogEndpointDiff {
  planTimeS: number;
  logTimeS: number;
  planPose: Pose2d;
  logPose: Pose2d;
  dxM: number;
  dyM: number;
  distanceM: number;
  headingDiffRad: number | null;
}

export interface PlanVsLogStartEndDiff {
  start: PlanVsLogEndpointDiff | null;
  end: PlanVsLogEndpointDiff | null;
}

export interface PlanVsLogSeriesPoint {
  planTimeS: number;
  logTimeS: number;
  positionErrorM: number;
  headingErrorRad: number | null;
  velocityDiffMps: number | null;
  planX: number;
  planY: number;
  logX: number;
  logY: number;
}

export interface PlanVsLogResult {
  plannedDurationS: number;
  plannedPathS: number | null;
  declaredWaitS: number | null;
  actualDurationS: number;
  durationDeltaS: number;
  isFullyResolved: boolean | null;
  timingSource: TimingSource | undefined;
  unknownNamedCommands: string[];
  approximatedGroups: AutoCommandGroupFinding[];
  caveats: string[];
  caveatCodes: PlanVsLogCaveatCode[];
  logTimeOffsetS: number;
  timeAlignment: PlanVsLogTimeAlignment;
  headingMissing: boolean;
  headingError: PlanVsLogHeadingError | null;
  likelyTarget: boolean;
  likelyTargetWarnings: string[];
  logWarnings: string[];
  positionError: PlanVsLogPositionError;
  velocityError: PlanVsLogVelocityError;
  startEnd: PlanVsLogStartEndDiff;
  coverage: PlanVsLogCoverage;
  gaps: PlanVsLogGapSummary;
  series: PlanVsLogSeriesPoint[];
  stepS: number;
  requestedStepS: number | null;
  compared: boolean;
}

interface CleanSample {
  t: number;
  x: number;
  y: number;
  heading: number;
  vx: number | null;
  vy: number | null;
}

interface CleanSeries {
  samples: CleanSample[];
  droppedCount: number;
  headingInvalid: boolean;
}

interface Interval {
  start: number;
  end: number;
}

interface EvalPoint {
  planTimeS: number;
  logTimeS: number;
  positionErrorM: number;
  headingErrorRad: number;
  velocityDiffMps: number | null;
  speedDeltaMps: number | null;
  planSpeedMps: number | null;
  logSpeedMps: number | null;
  weightS: number;
  planPose: Pose2d;
  logPose: Pose2d;
  planHeadingRad: number;
  logHeadingRad: number;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegativeFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

function cleanSeries(raw: Trajectory['samples']): CleanSeries {
  const list = Array.isArray(raw) ? raw : [];
  const kept: CleanSample[] = [];
  let droppedCount = 0;
  let headingInvalid = false;
  for (const item of list) {
    if (
      !item ||
      !Number.isFinite(item.t) ||
      !Number.isFinite(item.x) ||
      !Number.isFinite(item.y)
    ) {
      droppedCount++;
      continue;
    }
    const headingOk = Number.isFinite(item.heading);
    if (!headingOk) headingInvalid = true;
    const velocityOk = Number.isFinite(item.vx) && Number.isFinite(item.vy);
    kept.push({
      t: item.t,
      x: item.x,
      y: item.y,
      heading: headingOk ? item.heading : 0,
      vx: velocityOk ? item.vx : null,
      vy: velocityOk ? item.vy : null,
    });
  }
  kept.sort((a, b) => a.t - b.t);
  const samples: CleanSample[] = [];
  for (const sample of kept) {
    if (samples.length > 0 && samples[samples.length - 1]!.t === sample.t) {
      samples[samples.length - 1] = sample;
    } else {
      samples.push(sample);
    }
  }
  return { samples, droppedCount, headingInvalid };
}

function normalizeGaps(raw: readonly TrajectoryGap[] | undefined, offsetS: number): Interval[] {
  if (!Array.isArray(raw)) return [];
  const intervals: Interval[] = [];
  for (const gap of raw) {
    if (!gap || !Number.isFinite(gap.startT) || !Number.isFinite(gap.endT)) continue;
    if (gap.endT - gap.startT <= EPS_S) continue;
    const start = gap.startT + offsetS;
    const end = gap.endT + offsetS;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    intervals.push({ start, end });
  }
  return mergeIntervals(intervals);
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end + HOLE_MERGE_EPS_S) {
      if (iv.end > last.end) last.end = iv.end;
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  return merged;
}

function unionLength(intervals: readonly Interval[]): number {
  let total = 0;
  for (const iv of intervals) {
    const len = iv.end - iv.start;
    if (Number.isFinite(len) && len > 0) total += len;
  }
  return Number.isFinite(total) ? total : 0;
}

function subtractHoles(baseStart: number, baseEnd: number, holes: readonly Interval[]): Interval[] {
  if (!(baseEnd - baseStart > EPS_S)) return [];
  const out: Interval[] = [];
  let cursor = baseStart;
  for (const hole of holes) {
    if (hole.end <= cursor + EPS_S) continue;
    if (hole.start >= baseEnd - EPS_S) break;
    if (hole.start > cursor + EPS_S) {
      out.push({ start: cursor, end: Math.min(hole.start, baseEnd) });
    }
    cursor = Math.max(cursor, hole.end);
    if (cursor >= baseEnd - EPS_S) break;
  }
  if (baseEnd > cursor + EPS_S) out.push({ start: cursor, end: baseEnd });
  return out.filter((iv) => iv.end - iv.start > EPS_S);
}

function sampleClean(
  samples: readonly CleanSample[],
  t: number,
  holesOnClock: readonly Interval[],
): { x: number; y: number; heading: number; vx: number | null; vy: number | null } | undefined {
  const n = samples.length;
  if (n === 0 || !Number.isFinite(t)) return undefined;
  const first = samples[0]!;
  const last = samples[n - 1]!;
  if (t <= first.t) return first;
  if (t >= last.t) return last;

  let lo = 1;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.t < t) lo = mid + 1;
    else hi = mid;
  }
  const end = samples[lo]!;
  const start = samples[lo - 1]!;
  if (t === end.t || Math.abs(end.t - start.t) < 1e-12) return end;

  for (const hole of holesOnClock) {
    if (start.t < hole.end - 1e-9 && end.t > hole.start + 1e-9) {
      return t - start.t < end.t - t ? start : end;
    }
  }

  const dt = end.t - start.t;
  const f = (t - start.t) / dt;
  return {
    x: start.x + (end.x - start.x) * f,
    y: start.y + (end.y - start.y) * f,
    heading: start.heading + wrapAngle(end.heading - start.heading) * f,
    vx: start.vx !== null && end.vx !== null ? start.vx + (end.vx - start.vx) * f : null,
    vy: start.vy !== null && end.vy !== null ? start.vy + (end.vy - start.vy) * f : null,
  };
}

class WeightedMean {
  private mean = 0;
  private weight = 0;

  add(value: number, weight: number): void {
    if (!Number.isFinite(value) || !Number.isFinite(weight) || weight <= 0) return;
    const nextWeight = this.weight + weight;
    if (!(nextWeight > 0) || !Number.isFinite(nextWeight)) return;
    const next = this.mean + (value - this.mean) * (weight / nextWeight);
    if (Number.isFinite(next)) {
      this.mean = next;
      this.weight = nextWeight;
    }
  }

  value(): number | null {
    return this.weight > 0 && Number.isFinite(this.mean) ? this.mean : null;
  }
}

function weightedRms(items: ReadonlyArray<{ value: number; weight: number }>): number | null {
  let totalWeight = 0;
  for (const item of items) {
    if (Number.isFinite(item.weight) && item.weight > 0 && Number.isFinite(item.value)) {
      totalWeight += item.weight;
    }
  }
  if (!(totalWeight > 0) || !Number.isFinite(totalWeight)) return null;

  let scale = 0;
  let ssq = 1;
  for (const item of items) {
    if (!(item.weight > 0) || !Number.isFinite(item.weight) || !Number.isFinite(item.value)) continue;
    const v = Math.sqrt(item.weight / totalWeight) * item.value;
    if (!Number.isFinite(v) || v === 0) continue;
    const av = Math.abs(v);
    if (scale < av) {
      ssq = 1 + ssq * (scale / av) ** 2;
      scale = av;
    } else {
      ssq += (av / scale) ** 2;
    }
  }
  const rms = scale === 0 ? 0 : scale * Math.sqrt(ssq);
  return Number.isFinite(rms) ? rms : null;
}

function percentileNearestRank(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  const v = sorted[rank - 1];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function buildEndpoint(
  planS: CleanSample,
  logS: CleanSample,
  headingMissing: boolean,
): PlanVsLogEndpointDiff {
  const dxM = finiteOr(logS.x - planS.x, 0);
  const dyM = finiteOr(logS.y - planS.y, 0);
  const distanceM = finiteOr(Math.hypot(dxM, dyM), 0);
  return {
    planTimeS: finiteOr(planS.t, 0),
    logTimeS: finiteOr(logS.t, 0),
    planPose: { x: planS.x, y: planS.y, heading: planS.heading },
    logPose: { x: logS.x, y: logS.y, heading: logS.heading },
    dxM,
    dyM,
    distanceM,
    headingDiffRad: headingMissing ? null : finiteOr(wrapAngle(logS.heading - planS.heading), 0),
  };
}

function isLikelyTargetWarning(warning: string): boolean {
  const lower = warning.toLowerCase();
  return (
    warning.includes('target/desired pose') ||
    lower.includes('likelytarget') ||
    lower.includes('likely target') ||
    lower.includes('suggests a target')
  );
}

/**
 * 规划轨迹 vs 实跑日志对照（纯函数、零 DOM/IO、不修改输入）。
 * 时间映射：tPlan = tLog + offsetS（tLog = tPlan - offsetS）。
 * mean/rms 使用各有效非缺口子窗的梯形权重做时间加权（权重总和 = 有效重叠时长）；
 * p95 使用完整评估网格点的最近秩（第 ceil(0.95*n) 小值）；max 取完整评估网格最大值。
 * 日志 gaps[] 与（若存在的）规划 gaps[] 在重叠窗内整段排除，不做跨缺口插值。
 */
export function comparePlanVsLog(
  plan: Trajectory,
  log: Trajectory,
  options?: PlanVsLogOptions,
): PlanVsLogResult {
  const caveats: string[] = [];
  const caveatCodes: PlanVsLogCaveatCode[] = [];
  const addCaveat = (code: PlanVsLogCaveatCode, message: string): void => {
    if (!caveatCodes.includes(code)) {
      caveatCodes.push(code);
      caveats.push(message);
    }
  };

  const planClean = cleanSeries(plan?.samples as Trajectory['samples']);
  const logClean = cleanSeries(log?.samples as Trajectory['samples']);
  const ps = planClean.samples;
  const ls = logClean.samples;

  if (planClean.droppedCount + logClean.droppedCount > 0) {
    addCaveat(
      'non-finite-samples-dropped',
      `${planClean.droppedCount + logClean.droppedCount} sample(s) with non-finite time or position were ignored; duplicate timestamps kept the last entry.`,
    );
  }

  const planFirstT = ps.length > 0 ? ps[0]!.t : 0;
  const planLastT = ps.length > 0 ? ps[ps.length - 1]!.t : 0;
  const logFirstT = ls.length > 0 ? ls[0]!.t : 0;
  const logLastT = ls.length > 0 ? ls[ls.length - 1]!.t : 0;
  const planSpanS = nonNegativeFinite(planLastT - planFirstT, 0);
  const logSpanS = nonNegativeFinite(logLastT - logFirstT, 0);

  const plannedDurationS = nonNegativeFinite(plan?.durationS, planLastT);
  const actualDurationS = nonNegativeFinite(log?.durationS, logLastT);
  const rawDelta = actualDurationS - plannedDurationS;
  const durationDeltaS = Number.isFinite(rawDelta) ? rawDelta : 0;

  const editable = plan?.editable;
  const auto = editable && editable.kind === 'pathplanner-auto' ? editable.auto : undefined;
  const timing = auto && auto.timing && typeof auto.timing === 'object' ? auto.timing : undefined;

  const unknownNamedCommands = timing && Array.isArray(timing.unknownNamedCommands)
    ? timing.unknownNamedCommands.filter((name): name is string => typeof name === 'string')
    : [];
  const approximatedGroups = timing && Array.isArray(timing.approximatedGroups)
    ? timing.approximatedGroups.map((group) => ({ ...group }))
    : [];
  const unsupportedCommandTypes = timing && Array.isArray(timing.unsupportedCommandTypes)
    ? timing.unsupportedCommandTypes.filter((t): t is string => typeof t === 'string')
    : [];
  const missingPathNames = timing && Array.isArray(timing.missingPathNames)
    ? timing.missingPathNames.filter((n): n is string => typeof n === 'string')
    : [];
  const plannedPathS = timing ? nonNegativeFiniteOrNull(timing.plannedPathS) : null;
  const declaredWaitS = timing ? nonNegativeFiniteOrNull(timing.declaredWaitS) : null;
  const isFullyResolved = timing && typeof timing.isFullyResolved === 'boolean'
    ? timing.isFullyResolved
    : null;
  const timingSource = plan?.timingSource;

  if (!timing || plannedPathS === null || declaredWaitS === null) {
    addCaveat(
      'timing-summary-unavailable',
      'Auto timing breakdown is unavailable (editable.auto.timing is undefined or incomplete); plannedPathS and declaredWaitS are reported as null, not assumed zero.',
    );
  }
  if (timingSource !== 'full-config') {
    addCaveat(
      'timing-source-not-full-config',
      `Plan timingSource is ${String(timingSource ?? 'undefined')}, not 'full-config': path timing uses default/partial/unknown robot parameters, and the preview duration must not be treated as the expected real-robot duration.`,
    );
  }
  if (unknownNamedCommands.length > 0) {
    addCaveat(
      'unknown-named-commands',
      `Named commands have unknown duration (${unknownNamedCommands.join(', ')}); preview duration excludes their real runtime and must not be treated as expected real-robot duration.`,
    );
  }
  if (approximatedGroups.length > 0) {
    const types = approximatedGroups.map((g) => g.type).join(', ');
    addCaveat(
      'approximated-groups',
      `Command groups are approximated as serial preview (${types}); real parallel/race/deadline execution timing differs and preview duration is not an expected real-robot duration.`,
    );
  }
  if (isFullyResolved === false) {
    addCaveat(
      'auto-timing-not-fully-resolved',
      'Auto command tree is not fully resolved (isFullyResolved === false); preview/planned duration is incomplete and must not be treated as expected real-robot duration.',
    );
  }
  if (unsupportedCommandTypes.length > 0) {
    addCaveat(
      'unsupported-command-types',
      `Unsupported command types omitted from preview: ${unsupportedCommandTypes.join(', ')}; preview duration does not include their runtime.`,
    );
  }
  if (missingPathNames.length > 0) {
    addCaveat(
      'missing-path-references',
      `Referenced path files missing from preview generation: ${missingPathNames.join(', ')}; planned path time is incomplete.`,
    );
  }
  addCaveat(
    'preview-not-robot-expected',
    'Planned duration is a model preview, not a measurement; do not treat preview/planned duration as guaranteed real-robot execution time even with full-config.',
  );

  const logWarnings = Array.isArray(log?.warnings)
    ? log.warnings.filter((w): w is string => typeof w === 'string').slice()
    : [];
  const likelyTargetWarnings = logWarnings.filter(isLikelyTargetWarning);
  const likelyTarget = likelyTargetWarnings.length > 0;
  if (likelyTarget) {
    addCaveat(
      'likely-target-pose',
      `Log entry warnings suggest a target/desired pose rather than measured robot pose (passed through verbatim): ${likelyTargetWarnings.join(' | ')}`,
    );
  }

  const headingWarningMissing = logWarnings.some((w) => w.toLowerCase().includes('heading missing'));
  const headingMissing = headingWarningMissing || logClean.headingInvalid || planClean.headingInvalid;
  if (headingMissing) {
    addCaveat(
      'heading-missing',
      'Heading measurement is missing (or non-finite); heading errors are reported as null because fallback heading angles (e.g. 0 rad) are display-only.',
    );
  }

  const rawStep = options?.stepS;
  const rawStepIsInvalid = rawStep !== undefined && (!Number.isFinite(rawStep) || rawStep <= 0);
  const requestedStepS = typeof rawStep === 'number' && Number.isFinite(rawStep) ? rawStep : null;
  if (rawStepIsInvalid) {
    addCaveat(
      'invalid-step',
      `Invalid stepS (${String(rawStep)}) must be a finite number > 0; fell back to default ${DEFAULT_PLAN_VS_LOG_STEP_S} s.`,
    );
  }
  let stepS = !rawStepIsInvalid && typeof rawStep === 'number' ? rawStep : DEFAULT_PLAN_VS_LOG_STEP_S;

  const rawOffset = options?.logTimeOffsetS;
  const offsetInvalid = rawOffset !== undefined && !Number.isFinite(rawOffset);
  const requestedOffsetS = !offsetInvalid && typeof rawOffset === 'number' ? rawOffset : 0;
  if (offsetInvalid) {
    addCaveat(
      'invalid-offset',
      `Invalid logTimeOffsetS (${String(rawOffset)}) must be finite; treated manual offset as 0 s.`,
    );
  }

  const rawRadius = options?.maxAutoOffsetS;
  const radiusInvalid = rawRadius !== undefined && (!Number.isFinite(rawRadius) || rawRadius < 0);
  if (radiusInvalid) {
    addCaveat(
      'invalid-offset',
      `Invalid maxAutoOffsetS (${String(rawRadius)}) must be a finite number >= 0; fell back to default ${DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S} s.`,
    );
  }
  const searchRadiusS = !radiusInvalid && typeof rawRadius === 'number'
    ? rawRadius
    : DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S;

  const autoAlignEnabled = options?.autoAlignTime === true;
  const planHolesLocal = normalizeGaps(plan?.gaps, 0);
  const logHolesLocal = normalizeGaps(log?.gaps, 0);

  const windowsForOffset = (offsetS: number): { overlapS: number; windows: Interval[] } => {
    const ovStart = Math.max(planFirstT, logFirstT + offsetS);
    const ovEnd = Math.min(planLastT, logLastT + offsetS);
    if (!(ovEnd - ovStart > EPS_S)) return { overlapS: 0, windows: [] };
    const holesPlanClock = normalizeGaps(log?.gaps, offsetS);
    const combinedHoles = mergeIntervals([...holesPlanClock, ...planHolesLocal]);
    const windows = subtractHoles(ovStart, ovEnd, combinedHoles);
    return { overlapS: ovEnd - ovStart, windows };
  };

  const scoreAutoOffset = (cand: number): number | null => {
    if (!Number.isFinite(cand)) return null;
    const { overlapS, windows } = windowsForOffset(cand);
    const minRequired = 0.5 * Math.min(planSpanS, logSpanS);
    if (overlapS <= EPS_S || unionLength(windows) < Math.max(EPS_S, minRequired - 1e-6)) {
      return null;
    }
    let sumSq = 0;
    let count = 0;
    for (let k = 0; k < AUTO_PROBE_COUNT; k++) {
      const tPlan = planFirstT + (planSpanS * k) / (AUTO_PROBE_COUNT - 1);
      if (!inWindows(windows, tPlan)) continue;
      const tLog = tPlan - cand;
      const sp = sampleClean(ps, tPlan, planHolesLocal);
      const sl = sampleClean(ls, tLog, logHolesLocal);
      if (!sp || !sl) continue;
      const e = Math.hypot(sl.x - sp.x, sl.y - sp.y);
      if (!Number.isFinite(e)) continue;
      sumSq += e * e;
      count++;
    }
    if (count < 8 || !Number.isFinite(sumSq)) return null;
    return sumSq / count;
  };

  const basicTimelineUsable =
    ps.length >= 2 && ls.length >= 2 && planSpanS > EPS_S && logSpanS > EPS_S;

  let appliedOffsetS = requestedOffsetS;
  let autoApplied = false;
  let autoEstimatedOffsetS: number | null = null;

  if (autoAlignEnabled) {
    if (basicTimelineUsable) {
      const lower = requestedOffsetS - searchRadiusS;
      const upper = requestedOffsetS + searchRadiusS;
      const intervalCount = searchRadiusS > 0
        ? Math.min(AUTO_COARSE_INTERVALS, Math.max(1, Math.ceil((2 * searchRadiusS) / 0.025)))
        : 0;
      const coarseStep = intervalCount > 0 ? (upper - lower) / intervalCount : 0;
      let bestC: number | null = null;
      let bestScore: number | null = null;
      const totalCoarse = intervalCount > 0 ? intervalCount + 1 : 1;
      for (let i = 0; i < totalCoarse; i++) {
        const cand = i === totalCoarse - 1 ? upper : lower + i * coarseStep;
        const score = scoreAutoOffset(cand);
        if (score === null) continue;
        if (
          bestScore === null ||
          score < bestScore - 1e-12 ||
          (Math.abs(score - bestScore) <= 1e-12 &&
            (Math.abs(cand - requestedOffsetS) < Math.abs((bestC ?? cand) - requestedOffsetS) - 1e-12 ||
              (Math.abs(Math.abs(cand - requestedOffsetS) - Math.abs((bestC ?? cand) - requestedOffsetS)) <= 1e-12 &&
                cand < (bestC ?? cand))))
        ) {
          bestScore = score;
          bestC = cand;
        }
      }
      if (bestC !== null && bestScore !== null) {
        let refinedC = bestC;
        let refinedScore = bestScore;
        if (coarseStep > 0) {
          const a0 = Math.max(lower, bestC - coarseStep);
          const b0 = Math.min(upper, bestC + coarseStep);
          const ratio = (Math.sqrt(5) - 1) / 2;
          let a = a0;
          let b = b0;
          let c = b - ratio * (b - a);
          let d = a + ratio * (b - a);
          const evalAt = (x: number): number => scoreAutoOffset(x) ?? Number.POSITIVE_INFINITY;
          let fc = evalAt(c);
          let fd = evalAt(d);
          for (let iter = 0; iter < 40 && b - a > 1e-7; iter++) {
            if (fc < fd) {
              b = d;
              d = c;
              fd = fc;
              c = b - ratio * (b - a);
              fc = evalAt(c);
            } else {
              a = c;
              c = d;
              fc = fd;
              d = a + ratio * (b - a);
              fd = evalAt(d);
            }
          }
          const candidates = [a0, b0, (a + b) / 2, c, d, bestC];
          for (const cand of candidates) {
            const score = scoreAutoOffset(cand);
            if (score !== null && score < refinedScore) {
              refinedScore = score;
              refinedC = cand;
            }
          }
        }
        const check = windowsForOffset(refinedC);
        if (check.windows.length > 0 && Number.isFinite(refinedC)) {
          appliedOffsetS = refinedC;
          autoApplied = true;
          autoEstimatedOffsetS = refinedC;
          addCaveat(
            'auto-align-applied',
            `Auto time alignment estimated applied logTimeOffsetS = ${refinedC.toFixed(6)} s by minimizing position RMSE (verify against real start delay; repeated path segments can be ambiguous).`,
          );
        }
      }
    }
    if (!autoApplied) {
      appliedOffsetS = requestedOffsetS;
      addCaveat(
        'auto-align-unavailable',
        'Automatic time alignment could not find a sufficiently overlapped, non-gap window inside the search range; fell back to the manual logTimeOffsetS.',
      );
    }
  }

  if (!Number.isFinite(appliedOffsetS)) appliedOffsetS = 0;

  const planHolesPlanClock = planHolesLocal;
  const logHolesPlanClock = normalizeGaps(log?.gaps, appliedOffsetS);
  const combinedPlanClockHoles = mergeIntervals([...logHolesPlanClock, ...planHolesPlanClock]);

  const ovStart = ps.length > 0 && ls.length > 0 ? Math.max(planFirstT, logFirstT + appliedOffsetS) : 0;
  const ovEnd = ps.length > 0 && ls.length > 0 ? Math.min(planLastT, logLastT + appliedOffsetS) : 0;
  const overlapDurationS = ovEnd - ovStart > EPS_S ? ovEnd - ovStart : 0;
  const rawWindows = overlapDurationS > 0
    ? subtractHoles(ovStart, ovEnd, combinedPlanClockHoles)
    : [];
  const validDurationS = unionLength(rawWindows);
  const excludedGapDurationS = clampToRange(overlapDurationS - validDurationS, 0, overlapDurationS);

  let degenerateCode: PlanVsLogCaveatCode | null = null;
  if (ps.length === 0 || ls.length === 0) {
    degenerateCode = 'empty-samples';
    addCaveat('empty-samples', 'One or both trajectories have no usable samples (empty or all non-finite); error metrics are null.');
  } else if (ps.length === 1 || ls.length === 1) {
    degenerateCode = 'single-sample';
    addCaveat('single-sample', 'One or both trajectories have only a single usable sample, so no time window can be sampled; time-series error metrics are null.');
  } else if (planSpanS <= EPS_S || logSpanS <= EPS_S) {
    degenerateCode = 'zero-duration';
    addCaveat('zero-duration', 'One or both trajectories have zero time span; time-series error metrics are null.');
  } else if (overlapDurationS <= EPS_S) {
    degenerateCode = 'no-overlap';
    addCaveat(
      'no-overlap',
      'No overlapping time window between plan and log after applying logTimeOffsetS; adjust logTimeOffsetS or enable autoAlignTime, and confirm both sources belong to the same robot and auto interval.',
    );
  } else if (validDurationS <= EPS_S || rawWindows.length === 0) {
    degenerateCode = 'all-gap-overlap';
    addCaveat(
      'all-gap-overlap',
      'The entire overlapping window is covered by log gaps/jumps (excluded from error); no trustworthy comparison points remain.',
    );
  }

  if (excludedGapDurationS > 1e-6) {
    addCaveat(
      'gaps-excluded',
      `Excluded ${excludedGapDurationS.toFixed(4)} s of log gaps/jumps from error statistics (gap/jump spans are never interpolated or held into the comparison).`,
    );
  }

  const fullPoints: EvalPoint[] = [];
  let comparedWindowsCount = 0;
  if (degenerateCode === null) {
    const totalValidLength = validDurationS;
    const neededIntervals = totalValidLength / stepS;
    if (neededIntervals > MAX_GRID_INTERVALS) {
      stepS = totalValidLength / MAX_GRID_INTERVALS;
    }
    if (!Number.isFinite(stepS) || stepS <= 0) stepS = DEFAULT_PLAN_VS_LOG_STEP_S;

    for (const win of rawWindows) {
      const lengthS = win.end - win.start;
      if (!(lengthS > EPS_S)) continue;
      let intervals = Math.ceil(lengthS / stepS);
      if (!Number.isFinite(intervals) || intervals < 1) intervals = 1;
      if (intervals > MAX_GRID_INTERVALS) intervals = MAX_GRID_INTERVALS;
      const h = lengthS / intervals;
      let addedInWindow = 0;
      for (let k = 0; k <= intervals; k++) {
        const tPlan = k === intervals ? win.end : win.start + k * h;
        const tLog = tPlan - appliedOffsetS;
        const sp = sampleClean(ps, tPlan, planHolesPlanClock);
        const sl = sampleClean(ls, tLog, logHolesLocal);
        if (!sp || !sl) continue;
        const errorM = Math.hypot(sl.x - sp.x, sl.y - sp.y);
        if (!Number.isFinite(errorM)) continue;
        const headingErrorRad = finiteOr(wrapAngle(sl.heading - sp.heading), 0);
        const weightS = k === 0 || k === intervals ? h / 2 : h;
        let velocityDiffMps: number | null = null;
        let speedDeltaMps: number | null = null;
        let planSpeedMps: number | null = null;
        let logSpeedMps: number | null = null;
        if (sp.vx !== null && sp.vy !== null && sl.vx !== null && sl.vy !== null) {
          const pSpeed = Math.hypot(sp.vx, sp.vy);
          const lSpeed = Math.hypot(sl.vx, sl.vy);
          const vDiff = Math.hypot(sl.vx - sp.vx, sl.vy - sp.vy);
          if (Number.isFinite(pSpeed) && Number.isFinite(lSpeed) && Number.isFinite(vDiff)) {
            velocityDiffMps = vDiff;
            speedDeltaMps = finiteOr(lSpeed - pSpeed, 0);
            planSpeedMps = pSpeed;
            logSpeedMps = lSpeed;
          }
        }
        fullPoints.push({
          planTimeS: tPlan,
          logTimeS: tLog,
          positionErrorM: errorM,
          headingErrorRad,
          velocityDiffMps,
          speedDeltaMps,
          planSpeedMps,
          logSpeedMps,
          weightS,
          planPose: { x: sp.x, y: sp.y, heading: sp.heading },
          logPose: { x: sl.x, y: sl.y, heading: sl.heading },
          planHeadingRad: sp.heading,
          logHeadingRad: sl.heading,
        });
        addedInWindow++;
      }
      if (addedInWindow > 0) comparedWindowsCount++;
    }
  }

  const compared = fullPoints.length > 0;

  const positionError = computePositionStats(fullPoints);
  const headingError: PlanVsLogHeadingError | null =
    compared && !headingMissing ? computeHeadingStats(fullPoints) : null;
  const velocityError = computeVelocityStats(fullPoints);

  const startEnd: PlanVsLogStartEndDiff =
    ps.length > 0 && ls.length > 0
      ? {
          start: buildEndpoint(ps[0]!, ls[0]!, headingMissing),
          end: buildEndpoint(ps[ps.length - 1]!, ls[ls.length - 1]!, headingMissing),
        }
      : { start: null, end: null };

  const rawGaps = Array.isArray(log?.gaps) ? log.gaps : [];
  let gapKindCount = 0;
  let jumpCount = 0;
  for (const g of rawGaps) {
    if (g && g.kind === 'gap') gapKindCount++;
    else if (g && g.kind === 'jump') jumpCount++;
  }
  let overlapGapCount = 0;
  if (overlapDurationS > 0) {
    for (const hole of logHolesPlanClock) {
      const s = Math.max(ovStart, hole.start);
      const e = Math.min(ovEnd, hole.end);
      if (e - s > EPS_S) overlapGapCount++;
    }
  }

  const coverageRatio = plannedDurationS > EPS_S ? clamp01(validDurationS / plannedDurationS) : 0;
  const overlapCoverageRatio = overlapDurationS > EPS_S ? clamp01(validDurationS / overlapDurationS) : 0;

  const rawMaxSeries = options?.maxSeriesPoints;
  const maxSeriesPoints =
    typeof rawMaxSeries === 'number' && Number.isFinite(rawMaxSeries) && rawMaxSeries >= 1
      ? Math.max(1, Math.floor(rawMaxSeries))
      : DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS;

  const { series, thinned } = buildSeries(fullPoints, positionError.maxM, maxSeriesPoints, headingMissing);
  if (thinned) {
    addCaveat(
      'series-thinned',
      `Per-point series downsampled from ${fullPoints.length} evaluated grid points to ${series.length} points (summary statistics and peak were computed on the full grid).`,
    );
  }

  return {
    plannedDurationS,
    plannedPathS,
    declaredWaitS,
    actualDurationS,
    durationDeltaS,
    isFullyResolved,
    timingSource,
    unknownNamedCommands: unknownNamedCommands.slice(),
    approximatedGroups,
    caveats,
    caveatCodes,
    logTimeOffsetS: appliedOffsetS,
    timeAlignment: {
      requestedOffsetS,
      autoAlignEnabled,
      autoApplied,
      autoEstimatedOffsetS,
      appliedOffsetS,
      searchRadiusS,
    },
    headingMissing,
    headingError,
    likelyTarget,
    likelyTargetWarnings,
    logWarnings,
    positionError,
    velocityError,
    startEnd,
    coverage: {
      planSpanS,
      logSpanS,
      overlapDurationS,
      excludedGapDurationS,
      validDurationS,
      coverageRatio,
      overlapCoverageRatio,
      comparedWindowCount: compared ? comparedWindowsCount : 0,
      pointCount: fullPoints.length,
    },
    gaps: {
      gapCount: rawGaps.length,
      gapKindCount,
      jumpCount,
      totalGapDurationS: unionLength(normalizeGaps(log?.gaps, 0)),
      overlapGapCount,
      excludedDurationS: excludedGapDurationS,
    },
    series,
    stepS,
    requestedStepS,
    compared,
  };
}

function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampToRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function inWindows(windows: readonly Interval[], t: number): boolean {
  for (const w of windows) {
    if (t >= w.start - 1e-9 && t <= w.end + 1e-9) return true;
    if (w.start > t) break;
  }
  return false;
}

function computePositionStats(points: readonly EvalPoint[]): PlanVsLogPositionError {
  if (points.length === 0) {
    return { meanM: null, rmsM: null, p95M: null, maxM: null, maxPoint: null };
  }
  const mean = new WeightedMean();
  const values: number[] = [];
  const rmsItems: Array<{ value: number; weight: number }> = [];
  let max = -1;
  let maxPoint: PlanVsLogPositionExtremum | null = null;
  for (const p of points) {
    mean.add(p.positionErrorM, p.weightS);
    rmsItems.push({ value: p.positionErrorM, weight: p.weightS });
    values.push(p.positionErrorM);
    if (p.positionErrorM > max) {
      max = p.positionErrorM;
      maxPoint = {
        errorM: p.positionErrorM,
        planTimeS: p.planTimeS,
        logTimeS: p.logTimeS,
        planPose: { ...p.planPose },
        logPose: { ...p.logPose },
      };
    }
  }
  return {
    meanM: mean.value(),
    rmsM: weightedRms(rmsItems),
    p95M: percentileNearestRank(values, 0.95),
    maxM: maxPoint ? maxPoint.errorM : null,
    maxPoint,
  };
}

function computeHeadingStats(points: readonly EvalPoint[]): PlanVsLogHeadingError | null {
  if (points.length === 0) return null;
  const meanAbs = new WeightedMean();
  const sinAcc = new WeightedMean();
  const cosAcc = new WeightedMean();
  const absValues: number[] = [];
  const rmsItems: Array<{ value: number; weight: number }> = [];
  let maxAbs = -1;
  let maxPoint: PlanVsLogHeadingExtremum | null = null;
  for (const p of points) {
    const abs = Math.abs(p.headingErrorRad);
    meanAbs.add(abs, p.weightS);
    rmsItems.push({ value: abs, weight: p.weightS });
    sinAcc.add(Math.sin(p.headingErrorRad), p.weightS);
    cosAcc.add(Math.cos(p.headingErrorRad), p.weightS);
    absValues.push(abs);
    if (abs > maxAbs) {
      maxAbs = abs;
      maxPoint = {
        errorRad: p.headingErrorRad,
        absErrorRad: abs,
        planTimeS: p.planTimeS,
        logTimeS: p.logTimeS,
        planHeadingRad: p.planHeadingRad,
        logHeadingRad: p.logHeadingRad,
      };
    }
  }
  const s = sinAcc.value();
  const c = cosAcc.value();
  const meanSigned = s !== null && c !== null ? wrapAngle(Math.atan2(s, c)) : null;
  return {
    meanAbsRad: meanAbs.value(),
    rmsRad: weightedRms(rmsItems),
    p95AbsRad: percentileNearestRank(absValues, 0.95),
    maxAbsRad: maxPoint ? maxPoint.absErrorRad : null,
    meanSignedRad: meanSigned !== null ? finiteOr(meanSigned, 0) : null,
    maxPoint,
  };
}

function computeVelocityStats(points: readonly EvalPoint[]): PlanVsLogVelocityError {
  const meanDiff = new WeightedMean();
  const meanSpeedDelta = new WeightedMean();
  const rmsItems: Array<{ value: number; weight: number }> = [];
  let count = 0;
  let maxDiff = -1;
  let maxPoint: PlanVsLogVelocityExtremum | null = null;
  for (const p of points) {
    if (p.velocityDiffMps === null) continue;
    count++;
    meanDiff.add(p.velocityDiffMps, p.weightS);
    rmsItems.push({ value: p.velocityDiffMps, weight: p.weightS });
    if (p.speedDeltaMps !== null) meanSpeedDelta.add(p.speedDeltaMps, p.weightS);
    if (p.velocityDiffMps > maxDiff) {
      maxDiff = p.velocityDiffMps;
      maxPoint = {
        diffMps: p.velocityDiffMps,
        speedDeltaMps: p.speedDeltaMps ?? 0,
        planTimeS: p.planTimeS,
        logTimeS: p.logTimeS,
        planSpeedMps: p.planSpeedMps ?? 0,
        logSpeedMps: p.logSpeedMps ?? 0,
      };
    }
  }
  if (count === 0) {
    return {
      meanDiffMps: null,
      rmsDiffMps: null,
      maxDiffMps: null,
      meanSpeedDeltaMps: null,
      maxPoint: null,
    };
  }
  return {
    meanDiffMps: meanDiff.value(),
    rmsDiffMps: weightedRms(rmsItems),
    maxDiffMps: maxPoint ? maxPoint.diffMps : null,
    meanSpeedDeltaMps: meanSpeedDelta.value(),
    maxPoint,
  };
}

function toSeriesPoint(p: EvalPoint, headingMissing: boolean): PlanVsLogSeriesPoint {
  return {
    planTimeS: p.planTimeS,
    logTimeS: p.logTimeS,
    positionErrorM: p.positionErrorM,
    headingErrorRad: headingMissing ? null : p.headingErrorRad,
    velocityDiffMps: p.velocityDiffMps,
    planX: p.planPose.x,
    planY: p.planPose.y,
    logX: p.logPose.x,
    logY: p.logPose.y,
  };
}

function buildSeries(
  points: readonly EvalPoint[],
  maxErrorM: number | null,
  maxSeriesPoints: number,
  headingMissing: boolean,
): { series: PlanVsLogSeriesPoint[]; thinned: boolean } {
  const n = points.length;
  if (n === 0) return { series: [], thinned: false };
  if (n <= maxSeriesPoints) {
    return { series: points.map((p) => toSeriesPoint(p, headingMissing)), thinned: false };
  }

  let peakIdx = 0;
  if (maxErrorM !== null) {
    for (let i = 0; i < n; i++) {
      if (points[i]!.positionErrorM === maxErrorM) {
        peakIdx = i;
        break;
      }
    }
  }

  const k = Math.max(1, Math.floor(maxSeriesPoints));
  if (k === 1) {
    return { series: [toSeriesPoint(points[peakIdx]!, headingMissing)], thinned: true };
  }

  const indices = new Set<number>();
  for (let i = 0; i < k; i++) {
    indices.add(Math.round((i * (n - 1)) / (k - 1)));
  }
  indices.add(peakIdx);
  const sorted = Array.from(indices).sort((a, b) => a - b);
  while (sorted.length > k) {
    let removeAt = -1;
    for (let i = 1; i < sorted.length - 1; i++) {
      if (sorted[i] !== peakIdx) {
        removeAt = i;
        break;
      }
    }
    if (removeAt === -1) break;
    sorted.splice(removeAt, 1);
  }
  return {
    series: sorted.map((idx) => toSeriesPoint(points[idx]!, headingMissing)),
    thinned: true,
  };
}
