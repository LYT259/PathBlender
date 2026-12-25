import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import type {
  PlanVsLogCaveatCode,
  PlanVsLogResult,
  PlanVsLogSeriesPoint,
  TimingSource,
} from '@pathblender/core';
import type { Lang } from '../i18n';
import { formatLength, type LengthUnit } from '../length-units';
import { formatDecimal } from '../number-format';
import { Icon } from './Icon';
import './plan-vs-log-panel.css';

const RAD_TO_DEG = 180 / Math.PI;
const EM_DASH = '—';

type ChartMetric = 'position' | 'heading' | 'velocity';
type CaveatSeverity = 'alert' | 'warn' | 'info';

/**
 * Built-in concise English fallback mapping for all 22 core `caveatCodes`.
 * Callers may override any entry via `labels['caveat.<code>']` or `t('caveat.<code>', vars)`.
 */
export const DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS: Record<PlanVsLogCaveatCode, string> = {
  'empty-samples': 'One or both trajectories have no usable samples, so time-series comparison is unavailable.',
  'single-sample': 'Only a single usable sample is available; a time window cannot be compared.',
  'zero-duration': 'One or both trajectories have zero time span; time-series comparison is unavailable.',
  'no-overlap': 'No overlapping time window under the current offset. Adjust the time offset or enable Auto-align and confirm both sources belong to the same robot and auto.',
  'all-gap-overlap': 'The entire overlapping window consists of excluded log gaps or jumps; no trustworthy comparison points remain.',
  'invalid-step': 'Sampling step was invalid and fell back to the default step.',
  'invalid-offset': 'Time alignment offset or search radius was invalid and fell back to a safe value.',
  'gaps-excluded': 'Excluded {seconds} of log gaps/jumps from error statistics (never interpolated or held across gaps).',
  'heading-missing': 'Logged heading is missing or non-finite; heading error is unavailable (fallback angles are display-only).',
  'likely-target-pose': 'Logged pose entry resembles a target/desired pose rather than the measured robot pose.',
  'timing-summary-unavailable': 'Auto timing breakdown is unavailable; planned path and declared wait durations are unknown.',
  'timing-source-not-full-config': 'Plan timing source is not full-config; preview duration is not guaranteed real-robot timing.',
  'unknown-named-commands': 'Unknown-duration named commands ({commands}) are excluded from the planned preview duration.',
  'approximated-groups': 'Command groups ({types}) are previewed serially; real concurrent/race/deadline timing may differ.',
  'auto-timing-not-fully-resolved': 'Auto command tree is not fully resolved; planned preview duration is incomplete.',
  'preview-not-robot-expected': 'Planned duration is a model preview, not a guaranteed real-robot execution time.',
  'auto-align-applied': 'Auto time alignment applied offset {offset} by minimizing position RMSE; verify against real start delay.',
  'auto-align-unavailable': 'Auto time alignment found insufficient non-gap overlap and fell back to the manual offset.',
  'series-thinned': 'Error curve points were downsampled for display; summary metrics and peak use the full evaluation grid.',
  'non-finite-samples-dropped': 'Some samples with non-finite time or position were ignored.',
  'unsupported-command-types': 'Unsupported command types were omitted from the planned preview duration.',
  'missing-path-references': 'One or more referenced path files were missing during preview generation.',
};

export const DEFAULT_PLAN_VS_LOG_LABELS = {
  title: 'Plan vs. Log',
  close: 'Close comparison panel',
  planSourceFallback: 'Plan',
  logSourceFallback: 'Log',
  vs: 'vs',
  // Duration card
  durationTitle: 'Duration breakdown',
  plannedDuration: 'Planned preview',
  plannedPath: 'Planned path',
  declaredWait: 'Declared waits',
  actualDuration: 'Logged duration',
  durationDelta: 'Delta (log − plan)',
  unknownNamedCommands: 'Unknown named commands (excluded from preview)',
  approximatedGroups: 'Serial-approximated groups',
  timingResolvedIncomplete: 'Incomplete command tree',
  timingSourceFull: 'Full robot config',
  timingSourcePartial: 'Partial robot config',
  timingSourceDefault: 'Default robot config',
  timingSourceLogged: 'Logged timing',
  timingSourceUnspecified: 'Timing source unspecified',
  // Alignment controls
  alignmentTitle: 'Time alignment',
  offsetLabel: 'Manual log time offset',
  offsetFormula: 'tPlan = tLog + offset',
  offsetDecrease: 'Decrease offset by 0.1 s',
  offsetIncrease: 'Increase offset by 0.1 s',
  offsetReset: '0',
  offsetResetAria: 'Reset offset to 0 s',
  autoAlignLabel: 'Auto-align time',
  autoAlignHint: 'Search ±{radius} around manual offset',
  appliedOffsetLabel: 'Applied offset',
  appliedModeAuto: 'Auto applied',
  appliedModeAutoFallback: 'Auto unavailable · manual',
  appliedModeManual: 'Manual',
  // Chart
  chartTitle: 'Error curve',
  chartAriaLabel: 'Error over plan time',
  metricPosition: 'Position',
  metricHeading: 'Heading',
  metricVelocity: 'Velocity',
  jumpToPeak: 'Jump to peak',
  peakAt: 'Peak @ {t}',
  chartEmptyTitle: 'No comparable time window',
  chartEmptyHint: 'Time-series metrics are unavailable for the current alignment.',
  chartReadoutPlanTime: 't {t}',
  chartReadoutLogTime: 'log {t}',
  chartKeyboardHint: 'Arrows scrub · Enter jump · P peak',
  // Position card
  positionTitle: 'Position error',
  statMean: 'Mean',
  statRms: 'RMS',
  statP95: 'P95',
  statMax: 'Max',
  jumpAction: 'Jump @ {t}',
  // Heading card
  headingTitle: 'Heading error',
  headingMissingTitle: 'Heading missing',
  headingMissingNote: 'Logged heading is unavailable; fallback display angles are omitted from error metrics.',
  headingMeanAbs: 'Mean |Δθ|',
  headingRms: 'RMS',
  headingP95: 'P95',
  headingMaxAbs: 'Max |Δθ|',
  headingMeanSigned: 'Signed mean',
  // Velocity card
  velocityTitle: 'Velocity difference',
  velocityMean: 'Mean Δv',
  velocityRms: 'RMS Δv',
  velocityMax: 'Max Δv',
  velocitySpeedDelta: 'Mean Δspeed',
  // Start / End card
  startEndTitle: 'Start & end pose difference',
  startEndCaption: 'Compares each trajectory’s own first and last pose (independent of time offset).',
  endpointStart: 'Start (first pose)',
  endpointEnd: 'End (last pose)',
  endpointHeadingDiff: 'Δθ',
  endpointPlanPose: 'Plan @ {t}: ({x}, {y}, {h})',
  endpointLogPose: 'Log @ {t}: ({x}, {y}, {h})',
  // Coverage & gaps card
  coverageTitle: 'Valid coverage & excluded gaps',
  coverageOfPlan: 'Valid / plan',
  coverageOfOverlap: 'Valid / overlap',
  excludedGapTime: 'Excluded gaps',
  totalLogGaps: 'Total log gaps',
  gapCountLabel: 'Gaps',
  jumpCountLabel: 'Jumps',
  overlapGapsLabel: 'In window',
  legendValid: 'Valid {t}',
  legendExcluded: 'Excluded {t}',
  // Warnings & caveats
  caveatsTitle: 'Warnings & caveats',
  likelyTargetTitle: 'Possible target/desired pose (not measured robot pose)',
  likelyTargetBody: 'The selected log entry looks like a setpoint or target pose. Low tracking error here may not reflect the real chassis.',
  rawLogWarnings: 'Additional log warnings ({n})',
  // Special timing-source caveat refinements (prevent mislabeling Choreo undefined as default config)
  'caveat.timing-source-unspecified': 'Plan timing source is unspecified (for example, a pre-generated Choreo trajectory); preview duration is not guaranteed real-robot timing.',
  'caveat.timing-source-default-config': 'Plan uses default robot config rather than full-config; preview duration is not expected real-robot timing.',
  'caveat.timing-source-partial-config': 'Plan uses partial robot config rather than full-config; preview duration is not expected real-robot timing.',
  'caveat.timing-source-logged': 'Plan timing source is logged rather than full-config; verify source pairing before treating duration as planned timing.',
  // All 22 core caveat codes
  'caveat.empty-samples': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['empty-samples'],
  'caveat.single-sample': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['single-sample'],
  'caveat.zero-duration': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['zero-duration'],
  'caveat.no-overlap': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['no-overlap'],
  'caveat.all-gap-overlap': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['all-gap-overlap'],
  'caveat.invalid-step': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['invalid-step'],
  'caveat.invalid-offset': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['invalid-offset'],
  'caveat.gaps-excluded': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['gaps-excluded'],
  'caveat.heading-missing': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['heading-missing'],
  'caveat.likely-target-pose': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['likely-target-pose'],
  'caveat.timing-summary-unavailable': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['timing-summary-unavailable'],
  'caveat.timing-source-not-full-config': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['timing-source-not-full-config'],
  'caveat.unknown-named-commands': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['unknown-named-commands'],
  'caveat.approximated-groups': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['approximated-groups'],
  'caveat.auto-timing-not-fully-resolved': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['auto-timing-not-fully-resolved'],
  'caveat.preview-not-robot-expected': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['preview-not-robot-expected'],
  'caveat.auto-align-applied': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['auto-align-applied'],
  'caveat.auto-align-unavailable': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['auto-align-unavailable'],
  'caveat.series-thinned': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['series-thinned'],
  'caveat.non-finite-samples-dropped': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['non-finite-samples-dropped'],
  'caveat.unsupported-command-types': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['unsupported-command-types'],
  'caveat.missing-path-references': DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS['missing-path-references'],
} as const;

export type PlanVsLogLabelKey = keyof typeof DEFAULT_PLAN_VS_LOG_LABELS;
export type PlanVsLogLabels = Record<PlanVsLogLabelKey, string>;
export type PlanVsLogTranslator = (
  key: PlanVsLogLabelKey | string,
  vars?: Record<string, string | number>,
) => string | undefined;

export interface PlanVsLogPanelProps {
  /** Pure output from `comparePlanVsLog(planTraj, logTraj, options)`. */
  result: PlanVsLogResult;
  /** Optional display label for the planned trajectory. */
  planLabel?: string;
  /** Optional display label for the logged trajectory. */
  logLabel?: string;
  /** Jump playback head to a plan-clock timestamp (seconds). */
  onJump?: (planTimeS: number) => void;
  /** Report manual `logTimeOffsetS` changes (seconds, always finite). */
  onOffsetChange?: (offsetS: number) => void;
  /** Report `autoAlignTime` toggle changes. */
  onAutoAlignChange?: (enabled: boolean) => void;
  /** Optional close handler for dismissing the comparison view. */
  onClose?: () => void;
  /** Optional live playhead timestamp in plan-clock seconds. */
  currentPlanTimeS?: number | null;
  /** Length display unit for position and start/end metrics (default `'m'`). */
  lengthUnit?: LengthUnit;
  /** Locale for decimal formatting (default `'en'`). */
  lang?: Lang;
  /** Enable colorblind-safe Okabe-Ito curve/status styling. */
  colorblind?: boolean;
  /** Optional per-key copy overrides. */
  labels?: Partial<PlanVsLogLabels>;
  /** Optional i18n translator callback. */
  t?: PlanVsLogTranslator;
  /** Optional extra class name on the root section. */
  className?: string;
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function fmtSeconds(value: number | null | undefined, lang: Lang, signed = false, digits = 2): string {
  const v = finiteOrNull(value);
  if (v === null) return EM_DASH;
  const clean = Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  const prefix = signed && clean > 0 ? '+' : '';
  return `${prefix}${formatDecimal(clean, lang, digits)} s`;
}

function fmtLengthOpt(meters: number | null | undefined, unit: LengthUnit, lang: Lang, signed = false): string {
  const v = finiteOrNull(meters);
  if (v === null) return EM_DASH;
  const clean = Math.abs(v) < 1e-6 ? 0 : v;
  const prefix = signed && clean > 0 ? '+' : '';
  return `${prefix}${formatLength(clean, unit, lang)}`;
}

function fmtDeg(rad: number | null | undefined, lang: Lang, signed = false): string {
  const v = finiteOrNull(rad);
  if (v === null) return EM_DASH;
  const deg = v * RAD_TO_DEG;
  const clean = Math.abs(deg) < 0.05 ? 0 : deg;
  const prefix = signed && clean > 0 ? '+' : '';
  return `${prefix}${formatDecimal(clean, lang, 1)}°`;
}

function fmtVelocity(mps: number | null | undefined, lang: Lang, signed = false): string {
  const v = finiteOrNull(mps);
  if (v === null) return EM_DASH;
  const clean = Math.abs(v) < 0.005 ? 0 : v;
  const prefix = signed && clean > 0 ? '+' : '';
  return `${prefix}${formatDecimal(clean, lang, 2)} m/s`;
}

function fmtPercent(ratio: number | null | undefined, lang: Lang): string {
  const v = finiteOrNull(ratio);
  if (v === null) return EM_DASH;
  const pct = Math.min(100, Math.max(0, v * 100));
  return `${formatDecimal(pct, lang, 1)}%`;
}

function fmtPlainOffset(offsetS: number): string {
  if (!Number.isFinite(offsetS)) return '0';
  const rounded = Math.round(offsetS * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function caveatSeverity(code: PlanVsLogCaveatCode): CaveatSeverity {
  switch (code) {
    case 'likely-target-pose':
    case 'empty-samples':
    case 'single-sample':
    case 'zero-duration':
    case 'no-overlap':
    case 'all-gap-overlap':
      return 'alert';
    case 'preview-not-robot-expected':
    case 'auto-align-applied':
    case 'series-thinned':
      return 'info';
    default:
      return 'warn';
  }
}

function timingSourceLabelKey(source: TimingSource | undefined): PlanVsLogLabelKey {
  switch (source) {
    case 'full-config':
      return 'timingSourceFull';
    case 'partial-config':
      return 'timingSourcePartial';
    case 'default-config':
      return 'timingSourceDefault';
    case 'logged':
      return 'timingSourceLogged';
    case undefined:
      return 'timingSourceUnspecified';
  }
}

function metricValueOf(point: PlanVsLogSeriesPoint, metric: ChartMetric, headingMissing: boolean): number | null {
  if (metric === 'position') return Number.isFinite(point.positionErrorM) ? point.positionErrorM : null;
  if (metric === 'heading') {
    if (headingMissing || point.headingErrorRad === null || !Number.isFinite(point.headingErrorRad)) return null;
    return Math.abs(point.headingErrorRad) * RAD_TO_DEG;
  }
  return point.velocityDiffMps !== null && Number.isFinite(point.velocityDiffMps) ? point.velocityDiffMps : null;
}

function medianPositive(values: readonly number[]): number {
  const positive = values.filter((v) => Number.isFinite(v) && v > 1e-9).sort((a, b) => a - b);
  if (positive.length === 0) return 0;
  return positive[Math.floor(positive.length / 2)]!;
}

const SVG_W = 368;
const SVG_H = 156;
const PAD_L = 50;
const PAD_R = 14;
const PAD_T = 14;
const PAD_B = 24;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

const DEGENERATE_CODES: readonly PlanVsLogCaveatCode[] = [
  'empty-samples',
  'single-sample',
  'zero-duration',
  'no-overlap',
  'all-gap-overlap',
];

export function PlanVsLogPanel({
  result,
  planLabel,
  logLabel,
  onJump,
  onOffsetChange,
  onAutoAlignChange,
  onClose,
  currentPlanTimeS,
  lengthUnit = 'm',
  lang = 'en',
  colorblind = false,
  labels,
  t,
  className,
}: PlanVsLogPanelProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const hatchId = `pvl-gap-hatch-${uid}`;
  const svgRef = useRef<SVGSVGElement | null>(null);

  const tr = (key: PlanVsLogLabelKey, vars?: Record<string, string | number>): string => {
    const custom = labels?.[key];
    if (typeof custom === 'string' && custom.length > 0) {
      return interpolate(custom, vars);
    }
    if (t) {
      const translated = t(key, vars);
      if (typeof translated === 'string' && translated.length > 0 && translated !== key) {
        return interpolate(translated, vars);
      }
    }
    return interpolate(DEFAULT_PLAN_VS_LOG_LABELS[key], vars);
  };

  const resolveCaveatText = (code: PlanVsLogCaveatCode): string => {
    if (code === 'timing-source-not-full-config') {
      // Honor explicit generic override first if caller provided one; otherwise
      // pick the timingSource-specific message so Choreo (undefined) is never
      // mislabeled as default config.
      const specificKey: PlanVsLogLabelKey =
        result.timingSource === undefined
          ? 'caveat.timing-source-unspecified'
          : result.timingSource === 'default-config'
            ? 'caveat.timing-source-default-config'
            : result.timingSource === 'partial-config'
              ? 'caveat.timing-source-partial-config'
              : result.timingSource === 'logged'
                ? 'caveat.timing-source-logged'
                : 'caveat.timing-source-not-full-config';

      if (labels?.[specificKey]) return tr(specificKey);
      if (labels?.['caveat.timing-source-not-full-config']) return tr('caveat.timing-source-not-full-config');
      if (t) {
        const specT = t(specificKey);
        if (typeof specT === 'string' && specT.length > 0 && specT !== specificKey) return specT;
        const genT = t('caveat.timing-source-not-full-config');
        if (typeof genT === 'string' && genT.length > 0 && genT !== 'caveat.timing-source-not-full-config') return genT;
      }
      return DEFAULT_PLAN_VS_LOG_LABELS[specificKey];
    }

    const caveatKey = `caveat.${code}` as PlanVsLogLabelKey;
    if (code === 'unknown-named-commands') {
      return tr(caveatKey, { commands: result.unknownNamedCommands.join(', ') });
    }
    if (code === 'approximated-groups') {
      return tr(caveatKey, { types: result.approximatedGroups.map((g) => g.type).join(', ') });
    }
    if (code === 'gaps-excluded') {
      return tr(caveatKey, { seconds: fmtSeconds(result.gaps.excludedDurationS, lang) });
    }
    if (code === 'auto-align-applied') {
      return tr(caveatKey, { offset: fmtSeconds(result.timeAlignment.appliedOffsetS, lang, true) });
    }
    return tr(caveatKey);
  };

  // Manual offset input draft stays synchronized with external state while allowing partial typing ("-0.").
  const [offsetDraft, setOffsetDraft] = useState(() => fmtPlainOffset(result.timeAlignment.requestedOffsetS));
  useEffect(() => {
    setOffsetDraft(fmtPlainOffset(result.timeAlignment.requestedOffsetS));
  }, [result.timeAlignment.requestedOffsetS]);

  const headingAvailable = result.compared && !result.headingMissing && result.headingError !== null;
  const velocityAvailable = result.compared && result.velocityError.maxDiffMps !== null;

  const [metric, setMetric] = useState<ChartMetric>('position');
  const activeMetric: ChartMetric =
    metric === 'heading' && !headingAvailable
      ? 'position'
      : metric === 'velocity' && !velocityAvailable
        ? 'position'
        : metric;

  const series = result.series;

  const chartModel = useMemo(() => {
    if (!result.compared || series.length === 0) return null;

    const tMin = series[0]!.planTimeS;
    const tMax = series[series.length - 1]!.planTimeS;
    const tSpan = Math.max(tMax - tMin, 1e-6);

    const values = series.map((p) => metricValueOf(p, activeMetric, result.headingMissing));
    let maxVal = 0;
    let peakIndex = 0;
    let foundFinite = false;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v == null) continue;
      if (!foundFinite || v > maxVal) {
        maxVal = v;
        peakIndex = i;
        foundFinite = true;
      }
    }

    // Align position peak index with core's authoritative maxPoint when present.
    if (activeMetric === 'position' && result.positionError.maxPoint) {
      const targetT = result.positionError.maxPoint.planTimeS;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < series.length; i++) {
        const d = Math.abs(series[i]!.planTimeS - targetT);
        if (d < bestDist) {
          bestDist = d;
          peakIndex = i;
        }
      }
      if (result.positionError.maxM !== null && result.positionError.maxM > maxVal) {
        maxVal = result.positionError.maxM;
      }
    }

    const yMax = maxVal > 1e-6 ? maxVal * 1.12 : 1;
    const xOf = (tVal: number) =>
      series.length === 1 ? PAD_L + PLOT_W / 2 : PAD_L + ((tVal - tMin) / tSpan) * PLOT_W;
    const yOf = (val: number) => PAD_T + PLOT_H - (Math.max(0, val) / yMax) * PLOT_H;

    // Detect excluded gap windows between consecutive series points so we never
    // draw a fake straight bridge across an excluded log gap/jump.
    const dts: number[] = [];
    for (let i = 1; i < series.length; i++) {
      dts.push(series[i]!.planTimeS - series[i - 1]!.planTimeS);
    }
    const medDt = medianPositive(dts);
    const hasExcludedGaps = result.gaps.excludedDurationS > 1e-6 || result.coverage.comparedWindowCount > 1;
    const gapThreshold = Math.max(result.stepS * 1.9, medDt * 1.9, 1e-4);

    const segments: Array<{ linePath: string; areaPath: string }> = [];
    const gapBands: Array<{ x1: number; x2: number; startT: number; endT: number }> = [];
    const baselineY = PAD_T + PLOT_H;

    let currentCoords: Array<{ x: number; y: number }> = [];
    const flushSegment = () => {
      if (currentCoords.length === 0) return;
      const line = currentCoords
        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(2)},${pt.y.toFixed(2)}`)
        .join(' ');
      const first = currentCoords[0]!;
      const last = currentCoords[currentCoords.length - 1]!;
      const area =
        currentCoords.length >= 2
          ? `${line} L${last.x.toFixed(2)},${baselineY.toFixed(2)} L${first.x.toFixed(2)},${baselineY.toFixed(2)} Z`
          : '';
      segments.push({ linePath: line, areaPath: area });
      currentCoords = [];
    };

    for (let i = 0; i < series.length; i++) {
      const p = series[i]!;
      const v = values[i];
      if (i > 0 && hasExcludedGaps) {
        const prev = series[i - 1]!;
        const dt = p.planTimeS - prev.planTimeS;
        if (dt > gapThreshold) {
          flushSegment();
          gapBands.push({
            x1: xOf(prev.planTimeS),
            x2: xOf(p.planTimeS),
            startT: prev.planTimeS,
            endT: p.planTimeS,
          });
        }
      }
      if (v == null) {
        flushSegment();
        continue;
      }
      currentCoords.push({ x: xOf(p.planTimeS), y: yOf(v) });
    }
    flushSegment();

    const meanVal =
      activeMetric === 'position'
        ? result.positionError.meanM
        : activeMetric === 'heading'
          ? result.headingError?.meanAbsRad !== null && result.headingError?.meanAbsRad !== undefined
            ? result.headingError.meanAbsRad * RAD_TO_DEG
            : null
          : result.velocityError.meanDiffMps;

    return {
      tMin,
      tMax,
      tSpan,
      yMax,
      values,
      peakIndex,
      segments,
      gapBands,
      meanVal: finiteOrNull(meanVal),
      xOf,
      yOf,
    };
  }, [activeMetric, result, series]);

  const [activeIndex, setActiveIndex] = useState(0);
  useEffect(() => {
    setActiveIndex(chartModel ? chartModel.peakIndex : 0);
  }, [chartModel]);

  const clampedActiveIndex =
    chartModel && series.length > 0 ? Math.min(series.length - 1, Math.max(0, activeIndex)) : 0;
  const activePoint = chartModel ? series[clampedActiveIndex]! : null;

  const selectAndJump = (index: number) => {
    if (!chartModel || series.length === 0) return;
    const clamped = Math.min(series.length - 1, Math.max(0, index));
    setActiveIndex(clamped);
    const point = series[clamped];
    if (point) onJump?.(point.planTimeS);
  };

  const nearestIndexFromClientX = (clientX: number): number => {
    if (!chartModel || series.length === 0) return 0;
    const svg = svgRef.current;
    if (!svg) return clampedActiveIndex;
    const rect = svg.getBoundingClientRect();
    if (!(rect.width > 0)) return clampedActiveIndex;
    const svgX = ((clientX - rect.left) / rect.width) * SVG_W;
    const ratio = Math.min(1, Math.max(0, (svgX - PAD_L) / PLOT_W));
    const targetT = chartModel.tMin + ratio * chartModel.tSpan;
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < series.length; i++) {
      const d = Math.abs(series[i]!.planTimeS - targetT);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const handleSvgClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (!chartModel) return;
    const idx = nearestIndexFromClientX(e.clientX);
    selectAndJump(idx);
  };

  const handleSvgMouseMove = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (!chartModel) return;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !(rect.width > 0)) return;
    setActiveIndex(nearestIndexFromClientX(e.clientX));
  };

  const handleSvgKeyDown = (e: ReactKeyboardEvent<SVGSVGElement>) => {
    if (!chartModel || series.length === 0) return;
    const step = e.shiftKey ? 10 : 1;
    const pageStep = Math.max(1, Math.round(series.length * 0.1));
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        selectAndJump(clampedActiveIndex + step);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        selectAndJump(clampedActiveIndex - step);
        break;
      case 'PageUp':
        e.preventDefault();
        selectAndJump(clampedActiveIndex + pageStep);
        break;
      case 'PageDown':
        e.preventDefault();
        selectAndJump(clampedActiveIndex - pageStep);
        break;
      case 'Home':
        e.preventDefault();
        selectAndJump(0);
        break;
      case 'End':
        e.preventDefault();
        selectAndJump(series.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        selectAndJump(clampedActiveIndex);
        break;
      case 'p':
      case 'P':
        e.preventDefault();
        selectAndJump(chartModel.peakIndex);
        break;
      default:
        break;
    }
  };

  const handleOffsetInputChange = (raw: string) => {
    setOffsetDraft(raw);
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      onOffsetChange?.(parsed);
    }
  };

  const handleOffsetBlur = () => {
    setOffsetDraft(fmtPlainOffset(result.timeAlignment.requestedOffsetS));
  };

  const nudgeOffset = (delta: number) => {
    const next = Math.round((result.timeAlignment.requestedOffsetS + delta) * 1000) / 1000;
    if (Number.isFinite(next)) {
      onOffsetChange?.(Object.is(next, -0) ? 0 : next);
    }
  };

  const formatMetricAxis = (val: number): string => {
    if (activeMetric === 'position') return fmtLengthOpt(val, lengthUnit, lang);
    if (activeMetric === 'heading') return `${formatDecimal(val, lang, 1)}°`;
    return `${formatDecimal(val, lang, 2)} m/s`;
  };

  const primaryDegenerateCode = DEGENERATE_CODES.find((c) => result.caveatCodes.includes(c));
  const hasLikelyTargetAlert = result.likelyTarget || result.likelyTargetWarnings.length > 0;
  const secondaryCaveatCodes = hasLikelyTargetAlert
    ? result.caveatCodes.filter((code) => code !== 'likely-target-pose')
    : result.caveatCodes;
  const extraLogWarnings = result.logWarnings.filter((w) => !result.likelyTargetWarnings.includes(w));

  const validBarPct = Math.min(100, Math.max(0, result.coverage.coverageRatio * 100));
  const excludedBarPct =
    result.plannedDurationS > 1e-9
      ? Math.min(100 - validBarPct, Math.max(0, (result.coverage.excludedGapDurationS / result.plannedDurationS) * 100))
      : 0;

  const timingBadgeKey = timingSourceLabelKey(result.timingSource);
  const timingBadgeTone =
    result.timingSource === 'full-config' ? 'is-ok' : result.timingSource === undefined ? '' : 'is-warn';

  const appliedModeLabel = result.timeAlignment.autoAlignEnabled
    ? result.timeAlignment.autoApplied
      ? tr('appliedModeAuto')
      : tr('appliedModeAutoFallback')
    : tr('appliedModeManual');

  const appliedModeTone = result.timeAlignment.autoAlignEnabled
    ? result.timeAlignment.autoApplied
      ? 'is-accent'
      : 'is-warn'
    : '';

  const headingUnavailable = result.headingMissing || (result.compared && result.headingError === null);
  const posPeak = result.positionError.maxPoint;
  const headingPeak = !headingUnavailable ? result.headingError?.maxPoint ?? null : null;
  const velPeak = result.velocityError.maxPoint;

  const activeValueText = (() => {
    if (!activePoint) return '';
    const tStr = fmtSeconds(activePoint.planTimeS, lang);
    if (activeMetric === 'position') {
      return `${tStr}, ${fmtLengthOpt(activePoint.positionErrorM, lengthUnit, lang)}`;
    }
    if (activeMetric === 'heading') {
      return `${tStr}, ${result.headingMissing ? tr('headingMissingTitle') : fmtDeg(activePoint.headingErrorRad, lang, true)}`;
    }
    return `${tStr}, ${fmtVelocity(activePoint.velocityDiffMps, lang)}`;
  })();

  const peakPoint = chartModel ? series[chartModel.peakIndex]! : null;
  const peakVal = chartModel ? chartModel.values[chartModel.peakIndex] ?? null : null;
  const peakX = chartModel && peakPoint ? chartModel.xOf(peakPoint.planTimeS) : 0;
  const peakY = chartModel && peakVal !== null ? chartModel.yOf(peakVal) : 0;

  const activeVal = chartModel ? chartModel.values[clampedActiveIndex] ?? null : null;
  const activeX = chartModel && activePoint ? chartModel.xOf(activePoint.planTimeS) : 0;
  const activeY = chartModel && activeVal !== null ? chartModel.yOf(activeVal) : PAD_T + PLOT_H;

  const playheadX =
    chartModel &&
    typeof currentPlanTimeS === 'number' &&
    Number.isFinite(currentPlanTimeS) &&
    currentPlanTimeS >= chartModel.tMin &&
    currentPlanTimeS <= chartModel.tMax
      ? chartModel.xOf(currentPlanTimeS)
      : null;

  return (
    <section
      className={`pvl-panel${className ? ` ${className}` : ''}`}
      data-colorblind={colorblind ? 'true' : 'false'}
      aria-label={tr('title')}
    >
      {/* Header */}
      <header className="pvl-header">
        <div className="pvl-header-main">
          <h2 className="pvl-title">{tr('title')}</h2>
          <div className="pvl-sources">
            <span className="pvl-source-chip" title={planLabel ?? tr('planSourceFallback')}>
              {planLabel ?? tr('planSourceFallback')}
            </span>
            <span className="pvl-source-vs" aria-hidden="true">{tr('vs')}</span>
            <span className="pvl-source-chip" title={logLabel ?? tr('logSourceFallback')}>
              {logLabel ?? tr('logSourceFallback')}
            </span>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            className="pvl-close-btn"
            onClick={onClose}
            aria-label={tr('close')}
            title={tr('close')}
          >
            <Icon name="close" size={16} />
          </button>
        )}
      </header>

      {/* High-prominence likelyTarget alert banner */}
      {hasLikelyTargetAlert && (
        <div className="pvl-target-alert" role="alert" data-caveat-code="likely-target-pose">
          <div className="pvl-target-alert-head">
            <Icon name="warning" size={16} />
            <span>{tr('likelyTargetTitle')}</span>
          </div>
          <p className="pvl-target-alert-body">{tr('likelyTargetBody')}</p>
          {result.likelyTargetWarnings.length > 0 && (
            <ul className="pvl-target-verbatim">
              {result.likelyTargetWarnings.map((warning, idx) => (
                <li key={`${idx}-${warning}`}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 1. Duration breakdown card */}
      <section className="pvl-card" data-section="duration" aria-label={tr('durationTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('durationTitle')}</h3>
          <span className={`pvl-badge ${timingBadgeTone}`.trim()} data-metric="timingSource">
            {tr(timingBadgeKey)}
          </span>
        </div>

        <div className="pvl-metric-grid">
          <div className="pvl-stat" data-metric="plannedDurationS">
            <span className="pvl-stat-label">{tr('plannedDuration')}</span>
            <span className="pvl-stat-value">{fmtSeconds(result.plannedDurationS, lang)}</span>
          </div>
          <div className="pvl-stat" data-metric="actualDurationS">
            <span className="pvl-stat-label">{tr('actualDuration')}</span>
            <span className="pvl-stat-value">{fmtSeconds(result.actualDurationS, lang)}</span>
          </div>
          <div className="pvl-stat" data-metric="plannedPathS">
            <span className="pvl-stat-label">{tr('plannedPath')}</span>
            <span className={`pvl-stat-value${result.plannedPathS === null ? ' is-muted' : ''}`}>
              {fmtSeconds(result.plannedPathS, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="declaredWaitS">
            <span className="pvl-stat-label">{tr('declaredWait')}</span>
            <span className={`pvl-stat-value${result.declaredWaitS === null ? ' is-muted' : ''}`}>
              {fmtSeconds(result.declaredWaitS, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="durationDeltaS">
            <span className="pvl-stat-label">{tr('durationDelta')}</span>
            <span className="pvl-stat-value">{fmtSeconds(result.durationDeltaS, lang, true)}</span>
          </div>
          {result.isFullyResolved === false && (
            <div className="pvl-stat" data-metric="isFullyResolved">
              <span className="pvl-stat-label">{tr('timingResolvedIncomplete')}</span>
              <span className="pvl-stat-value is-muted">{EM_DASH}</span>
            </div>
          )}
        </div>

        {result.unknownNamedCommands.length > 0 && (
          <div className="pvl-subblock" data-metric="unknownNamedCommands">
            <span className="pvl-subblock-label">{tr('unknownNamedCommands')}</span>
            <ul className="pvl-chip-list">
              {result.unknownNamedCommands.map((cmd, idx) => (
                <li key={`${idx}-${cmd}`} className="pvl-chip is-warn">
                  {cmd}
                </li>
              ))}
            </ul>
          </div>
        )}

        {result.approximatedGroups.length > 0 && (
          <div className="pvl-subblock" data-metric="approximatedGroups">
            <span className="pvl-subblock-label">{tr('approximatedGroups')}</span>
            <ul className="pvl-chip-list">
              {result.approximatedGroups.map((group, idx) => (
                <li key={`${idx}-${group.type}`} className="pvl-chip">
                  {group.type} ({group.pathCount})
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* 4. Time alignment controls */}
      <section className="pvl-card" data-section="alignment" aria-label={tr('alignmentTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('alignmentTitle')}</h3>
          <span className={`pvl-badge ${appliedModeTone}`.trim()}>{appliedModeLabel}</span>
        </div>

        <div className="pvl-align-grid">
          <div className="pvl-align-row">
            <label className="pvl-align-label" htmlFor={`pvl-offset-${uid}`}>
              <span>{tr('offsetLabel')}</span>
              <span className="pvl-align-hint">{tr('offsetFormula')}</span>
            </label>
            <div className="pvl-offset-controls">
              <button
                type="button"
                className="pvl-nudge-btn"
                onClick={() => nudgeOffset(-0.1)}
                disabled={!onOffsetChange}
                aria-label={tr('offsetDecrease')}
              >
                -0.1
              </button>
              <input
                id={`pvl-offset-${uid}`}
                type="number"
                step="0.05"
                dir="ltr"
                className="pvl-offset-input"
                data-control="offset-input"
                value={offsetDraft}
                onChange={(e) => handleOffsetInputChange(e.target.value)}
                onBlur={handleOffsetBlur}
                disabled={!onOffsetChange}
              />
              <span className="pvl-offset-unit" aria-hidden="true">s</span>
              <button
                type="button"
                className="pvl-nudge-btn"
                onClick={() => nudgeOffset(0.1)}
                disabled={!onOffsetChange}
                aria-label={tr('offsetIncrease')}
              >
                +0.1
              </button>
              <button
                type="button"
                className="pvl-nudge-btn"
                onClick={() => onOffsetChange?.(0)}
                disabled={!onOffsetChange || result.timeAlignment.requestedOffsetS === 0}
                aria-label={tr('offsetResetAria')}
              >
                {tr('offsetReset')}
              </button>
            </div>
          </div>

          <label className="pvl-switch-row">
            <span className="pvl-align-label">
              <span>{tr('autoAlignLabel')}</span>
              <span className="pvl-align-hint">
                {tr('autoAlignHint', { radius: fmtSeconds(result.timeAlignment.searchRadiusS, lang, false, 1) })}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="pvl-switch"
              data-control="auto-align-switch"
              checked={result.timeAlignment.autoAlignEnabled}
              onChange={(e) => onAutoAlignChange?.(e.target.checked)}
              disabled={!onAutoAlignChange}
            />
          </label>

          <div className="pvl-applied-bar" data-metric="appliedOffsetS">
            <span>{tr('appliedOffsetLabel')}</span>
            <span className="pvl-applied-value">
              {fmtSeconds(result.timeAlignment.appliedOffsetS, lang, true)}
            </span>
          </div>
        </div>
      </section>

      {/* 3. Interactive SVG Error Curve */}
      <section className="pvl-card" data-section="chart" aria-label={tr('chartTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('chartTitle')}</h3>
          {result.compared && (
            <div className="pvl-chart-tabs" role="group" aria-label={tr('chartTitle')}>
              <button
                type="button"
                className="pvl-chart-tab"
                aria-pressed={activeMetric === 'position'}
                onClick={() => setMetric('position')}
              >
                {tr('metricPosition')}
              </button>
              <button
                type="button"
                className="pvl-chart-tab"
                aria-pressed={activeMetric === 'heading'}
                disabled={!headingAvailable}
                onClick={() => setMetric('heading')}
              >
                {tr('metricHeading')}
              </button>
              <button
                type="button"
                className="pvl-chart-tab"
                aria-pressed={activeMetric === 'velocity'}
                disabled={!velocityAvailable}
                onClick={() => setMetric('velocity')}
              >
                {tr('metricVelocity')}
              </button>
            </div>
          )}
        </div>

        {!chartModel ? (
          <div className="pvl-empty-state" data-empty-state="true" role="status">
            <span className="pvl-empty-icon">
              <Icon name={primaryDegenerateCode ? 'warning' : 'path'} size={22} />
            </span>
            <p className="pvl-empty-title">{tr('chartEmptyTitle')}</p>
            <p className="pvl-empty-desc">
              {primaryDegenerateCode ? resolveCaveatText(primaryDegenerateCode) : tr('chartEmptyHint')}
            </p>
          </div>
        ) : (
          <>
            <div className="pvl-chart-frame" dir="ltr" data-chart-frame="true">
              <svg
                ref={svgRef}
                className="pvl-chart-svg"
                data-chart="error-curve"
                viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                role="slider"
                tabIndex={0}
                aria-label={tr('chartAriaLabel')}
                aria-valuemin={Number(chartModel.tMin.toFixed(3))}
                aria-valuemax={Number(chartModel.tMax.toFixed(3))}
                aria-valuenow={activePoint ? Number(activePoint.planTimeS.toFixed(3)) : 0}
                aria-valuetext={activeValueText}
                onClick={handleSvgClick}
                onMouseMove={handleSvgMouseMove}
                onKeyDown={handleSvgKeyDown}
              >
                <defs>
                  <pattern
                    id={hatchId}
                    width="6"
                    height="6"
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <line
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="6"
                      stroke="var(--pvl-gap-hatch)"
                      strokeWidth="2"
                    />
                  </pattern>
                </defs>

                {/* Horizontal grid lines & Y axis labels */}
                {[0, 0.5, 1].map((frac) => {
                  const y = PAD_T + PLOT_H * (1 - frac);
                  const val = chartModel.yMax * frac;
                  return (
                    <g key={frac}>
                      <line className="pvl-grid-line" x1={PAD_L} y1={y} x2={SVG_W - PAD_R} y2={y} />
                      <text
                        className="pvl-axis-label"
                        x={PAD_L - 5}
                        y={y + 3}
                        textAnchor="end"
                      >
                        {formatMetricAxis(val)}
                      </text>
                    </g>
                  );
                })}

                {/* X axis labels */}
                <text className="pvl-axis-label" x={PAD_L} y={SVG_H - 6} textAnchor="start">
                  {fmtSeconds(chartModel.tMin, lang)}
                </text>
                {chartModel.tMax - chartModel.tMin > 1e-4 && (
                  <>
                    <text
                      className="pvl-axis-label"
                      x={PAD_L + PLOT_W / 2}
                      y={SVG_H - 6}
                      textAnchor="middle"
                    >
                      {fmtSeconds((chartModel.tMin + chartModel.tMax) / 2, lang)}
                    </text>
                    <text
                      className="pvl-axis-label"
                      x={SVG_W - PAD_R}
                      y={SVG_H - 6}
                      textAnchor="end"
                    >
                      {fmtSeconds(chartModel.tMax, lang)}
                    </text>
                  </>
                )}

                {/* Excluded gap/jump hatched bands */}
                {chartModel.gapBands.map((band, idx) => (
                  <rect
                    key={`${idx}-${band.startT}`}
                    className="pvl-gap-band"
                    data-gap-band="true"
                    x={band.x1}
                    y={PAD_T}
                    width={Math.max(2, band.x2 - band.x1)}
                    height={PLOT_H}
                    fill={`url(#${hatchId})`}
                  />
                ))}

                {/* Mean reference line */}
                {chartModel.meanVal !== null && (
                  <line
                    className="pvl-mean-line"
                    x1={PAD_L}
                    y1={chartModel.yOf(chartModel.meanVal)}
                    x2={SVG_W - PAD_R}
                    y2={chartModel.yOf(chartModel.meanVal)}
                  />
                )}

                {/* Disjoint area & polyline segments (never bridge across excluded gaps) */}
                {chartModel.segments.map((seg, idx) => (
                  <g key={idx} data-curve-segment="true">
                    {seg.areaPath && <path className="pvl-area-fill" d={seg.areaPath} />}
                    <path className="pvl-curve-line" d={seg.linePath} />
                  </g>
                ))}

                {/* Optional external playhead cursor */}
                {playheadX !== null && (
                  <line
                    className="pvl-playhead-line"
                    data-playhead="true"
                    x1={playheadX}
                    y1={PAD_T}
                    x2={playheadX}
                    y2={PAD_T + PLOT_H}
                  />
                )}

                {/* Active cursor line & dot */}
                {activePoint && (
                  <g>
                    <line
                      className="pvl-active-line"
                      x1={activeX}
                      y1={PAD_T}
                      x2={activeX}
                      y2={PAD_T + PLOT_H}
                    />
                    {activeVal !== null && (
                      <circle className="pvl-active-dot" cx={activeX} cy={activeY} r={3.5} />
                    )}
                  </g>
                )}

                {/* Peak marker (distinct diamond + ring for colorblind clarity) */}
                {peakPoint && peakVal !== null && (
                  <g
                    data-peak="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      selectAndJump(chartModel.peakIndex);
                    }}
                  >
                    <circle className="pvl-peak-ring" cx={peakX} cy={peakY} r={8} />
                    <polygon
                      className="pvl-peak-marker"
                      points={`${peakX},${peakY - 5.5} ${peakX + 5.5},${peakY} ${peakX},${peakY + 5.5} ${peakX - 5.5},${peakY}`}
                    />
                  </g>
                )}
              </svg>
            </div>

            {activePoint && (
              <div className="pvl-chart-readout" data-chart-readout="true">
                <span>
                  <strong>{tr('chartReadoutPlanTime', { t: fmtSeconds(activePoint.planTimeS, lang) })}</strong>
                  {' · '}
                  {tr('chartReadoutLogTime', { t: fmtSeconds(activePoint.logTimeS, lang) })}
                  {' · '}
                  {fmtLengthOpt(activePoint.positionErrorM, lengthUnit, lang)}
                  {' · '}
                  {result.headingMissing ? EM_DASH : fmtDeg(activePoint.headingErrorRad, lang, true)}
                  {' · '}
                  {fmtVelocity(activePoint.velocityDiffMps, lang)}
                </span>
                {peakPoint && (
                  <button
                    type="button"
                    className="pvl-inline-jump"
                    data-action="jump-chart-peak"
                    onClick={() => selectAndJump(chartModel.peakIndex)}
                    disabled={!onJump}
                    title={tr('jumpToPeak')}
                  >
                    {tr('peakAt', { t: fmtSeconds(peakPoint.planTimeS, lang) })}
                  </button>
                )}
              </div>
            )}
            <span className="pvl-kbd-hint">{tr('chartKeyboardHint')}</span>
          </>
        )}
      </section>

      {/* 2a. Position Error Card */}
      <section className="pvl-card" data-section="position" aria-label={tr('positionTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('positionTitle')}</h3>
        </div>
        <div className="pvl-metric-grid cols-4">
          <div className="pvl-stat" data-metric="posMean">
            <span className="pvl-stat-label">{tr('statMean')}</span>
            <span className={`pvl-stat-value${result.positionError.meanM === null ? ' is-muted' : ''}`}>
              {fmtLengthOpt(result.positionError.meanM, lengthUnit, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="posRms">
            <span className="pvl-stat-label">{tr('statRms')}</span>
            <span className={`pvl-stat-value${result.positionError.rmsM === null ? ' is-muted' : ''}`}>
              {fmtLengthOpt(result.positionError.rmsM, lengthUnit, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="posP95">
            <span className="pvl-stat-label">{tr('statP95')}</span>
            <span className={`pvl-stat-value${result.positionError.p95M === null ? ' is-muted' : ''}`}>
              {fmtLengthOpt(result.positionError.p95M, lengthUnit, lang)}
            </span>
          </div>
          {posPeak ? (
            <button
              type="button"
              className="pvl-peak-btn"
              data-metric="posMax"
              data-action="jump-position-peak"
              onClick={() => onJump?.(posPeak.planTimeS)}
              disabled={!onJump}
              title={tr('jumpToPeak')}
            >
              <span className="pvl-stat-label">{tr('statMax')}</span>
              <span className="pvl-stat-value">
                {fmtLengthOpt(result.positionError.maxM, lengthUnit, lang)}
              </span>
              <span className="pvl-peak-action">
                {tr('jumpAction', { t: fmtSeconds(posPeak.planTimeS, lang) })}
              </span>
            </button>
          ) : (
            <div className="pvl-stat" data-metric="posMax">
              <span className="pvl-stat-label">{tr('statMax')}</span>
              <span className="pvl-stat-value is-muted">{EM_DASH}</span>
            </div>
          )}
        </div>
      </section>

      {/* 2b. Heading Error Card (degrees; headingMissing / null never shows 0°) */}
      <section className="pvl-card" data-section="heading" aria-label={tr('headingTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('headingTitle')}</h3>
          {headingUnavailable ? (
            <span className="pvl-badge is-warn">{tr('headingMissingTitle')}</span>
          ) : (
            headingPeak && (
              <button
                type="button"
                className="pvl-inline-jump"
                data-action="jump-heading-peak"
                onClick={() => onJump?.(headingPeak.planTimeS)}
                disabled={!onJump}
              >
                {tr('peakAt', { t: fmtSeconds(headingPeak.planTimeS, lang) })}
              </button>
            )
          )}
        </div>

        {headingUnavailable ? (
          <div className="pvl-missing-banner" data-heading-missing="true">
            <Icon name="warning" size={16} />
            <div>
              <strong>{tr('headingMissingTitle')}</strong>
              <div>{tr('headingMissingNote')}</div>
            </div>
          </div>
        ) : (
          <div className="pvl-metric-grid">
            <div className="pvl-stat" data-metric="headingMeanAbs">
              <span className="pvl-stat-label">{tr('headingMeanAbs')}</span>
              <span className={`pvl-stat-value${!result.headingError ? ' is-muted' : ''}`}>
                {fmtDeg(result.headingError?.meanAbsRad, lang)}
              </span>
            </div>
            <div className="pvl-stat" data-metric="headingRms">
              <span className="pvl-stat-label">{tr('headingRms')}</span>
              <span className={`pvl-stat-value${!result.headingError ? ' is-muted' : ''}`}>
                {fmtDeg(result.headingError?.rmsRad, lang)}
              </span>
            </div>
            <div className="pvl-stat" data-metric="headingP95">
              <span className="pvl-stat-label">{tr('headingP95')}</span>
              <span className={`pvl-stat-value${!result.headingError ? ' is-muted' : ''}`}>
                {fmtDeg(result.headingError?.p95AbsRad, lang)}
              </span>
            </div>
            <div className="pvl-stat" data-metric="headingMaxAbs">
              <span className="pvl-stat-label">{tr('headingMaxAbs')}</span>
              <span className={`pvl-stat-value${!result.headingError ? ' is-muted' : ''}`}>
                {fmtDeg(result.headingError?.maxAbsRad, lang)}
              </span>
            </div>
            <div className="pvl-stat" data-metric="headingMeanSigned">
              <span className="pvl-stat-label">{tr('headingMeanSigned')}</span>
              <span className={`pvl-stat-value${!result.headingError ? ' is-muted' : ''}`}>
                {fmtDeg(result.headingError?.meanSignedRad, lang, true)}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* 2c. Velocity Difference Card */}
      <section className="pvl-card" data-section="velocity" aria-label={tr('velocityTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('velocityTitle')}</h3>
          {velPeak && (
            <button
              type="button"
              className="pvl-inline-jump"
              data-action="jump-velocity-peak"
              onClick={() => onJump?.(velPeak.planTimeS)}
              disabled={!onJump}
            >
              {tr('peakAt', { t: fmtSeconds(velPeak.planTimeS, lang) })}
            </button>
          )}
        </div>
        <div className="pvl-metric-grid">
          <div className="pvl-stat" data-metric="velMean">
            <span className="pvl-stat-label">{tr('velocityMean')}</span>
            <span className={`pvl-stat-value${result.velocityError.meanDiffMps === null ? ' is-muted' : ''}`}>
              {fmtVelocity(result.velocityError.meanDiffMps, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="velRms">
            <span className="pvl-stat-label">{tr('velocityRms')}</span>
            <span className={`pvl-stat-value${result.velocityError.rmsDiffMps === null ? ' is-muted' : ''}`}>
              {fmtVelocity(result.velocityError.rmsDiffMps, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="velMax">
            <span className="pvl-stat-label">{tr('velocityMax')}</span>
            <span className={`pvl-stat-value${result.velocityError.maxDiffMps === null ? ' is-muted' : ''}`}>
              {fmtVelocity(result.velocityError.maxDiffMps, lang)}
            </span>
          </div>
          <div className="pvl-stat" data-metric="velSpeedDelta">
            <span className="pvl-stat-label">{tr('velocitySpeedDelta')}</span>
            <span className={`pvl-stat-value${result.velocityError.meanSpeedDeltaMps === null ? ' is-muted' : ''}`}>
              {fmtVelocity(result.velocityError.meanSpeedDeltaMps, lang, true)}
            </span>
          </div>
        </div>
      </section>

      {/* 2d. Start & End Pose Difference Card (explicit first/last poses) */}
      <section className="pvl-card" data-section="start-end" aria-label={tr('startEndTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('startEndTitle')}</h3>
        </div>
        <p className="pvl-card-caption">{tr('startEndCaption')}</p>
        <div className="pvl-endpoint-list">
          {([
            {
              key: 'start',
              title: tr('endpointStart'),
              ep: result.startEnd.start,
              headingMetric: 'startHeadingDiff',
            },
            {
              key: 'end',
              title: tr('endpointEnd'),
              ep: result.startEnd.end,
              headingMetric: 'endHeadingDiff',
            },
          ] as const).map(({ key, title, ep, headingMetric }) => (
            <div key={key} className="pvl-endpoint-box" data-endpoint={key}>
              <div className="pvl-endpoint-head">
                <span className="pvl-endpoint-title">{title}</span>
                <span className={`pvl-endpoint-dist${!ep ? ' is-muted' : ''}`}>
                  {ep ? fmtLengthOpt(ep.distanceM, lengthUnit, lang) : EM_DASH}
                </span>
              </div>
              {ep ? (
                <>
                  <div className="pvl-endpoint-meta">
                    <span>Δx {fmtLengthOpt(ep.dxM, lengthUnit, lang, true)}</span>
                    <span>Δy {fmtLengthOpt(ep.dyM, lengthUnit, lang, true)}</span>
                    <span>
                      {tr('endpointHeadingDiff')}{' '}
                      <span data-metric={headingMetric}>
                        {result.headingMissing || ep.headingDiffRad === null
                          ? EM_DASH
                          : fmtDeg(ep.headingDiffRad, lang, true)}
                      </span>
                    </span>
                  </div>
                  <div className="pvl-endpoint-poses">
                    <span>
                      {tr('endpointPlanPose', {
                        t: fmtSeconds(ep.planTimeS, lang),
                        x: fmtLengthOpt(ep.planPose.x, lengthUnit, lang),
                        y: fmtLengthOpt(ep.planPose.y, lengthUnit, lang),
                        h: fmtDeg(ep.planPose.heading, lang),
                      })}
                    </span>
                    <span>
                      {tr('endpointLogPose', {
                        t: fmtSeconds(ep.logTimeS, lang),
                        x: fmtLengthOpt(ep.logPose.x, lengthUnit, lang),
                        y: fmtLengthOpt(ep.logPose.y, lengthUnit, lang),
                        h: result.headingMissing ? EM_DASH : fmtDeg(ep.logPose.heading, lang),
                      })}
                    </span>
                  </div>
                </>
              ) : (
                <div className="pvl-endpoint-meta">
                  <span data-metric={headingMetric}>{EM_DASH}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* 2e. Valid Coverage & Excluded Gaps (gap / jump) */}
      <section className="pvl-card" data-section="coverage" aria-label={tr('coverageTitle')}>
        <div className="pvl-card-head">
          <h3 className="pvl-card-title">{tr('coverageTitle')}</h3>
          <span
            className={`pvl-badge ${
              result.gaps.excludedDurationS > 1e-6 ? 'is-warn' : result.compared ? 'is-ok' : ''
            }`.trim()}
          >
            {fmtPercent(result.coverage.coverageRatio, lang)}
          </span>
        </div>

        <div className="pvl-coverage-track" aria-hidden="true">
          {validBarPct > 0 && (
            <div className="pvl-coverage-valid" style={{ width: `${validBarPct.toFixed(2)}%` }} />
          )}
          {excludedBarPct > 0 && (
            <div className="pvl-coverage-excluded" style={{ width: `${excludedBarPct.toFixed(2)}%` }} />
          )}
        </div>

        <div className="pvl-coverage-legend">
          <span className="pvl-legend-item">
            <span className="pvl-legend-swatch is-valid" aria-hidden="true" />
            {tr('legendValid', { t: fmtSeconds(result.coverage.validDurationS, lang) })}
          </span>
          <span className="pvl-legend-item">
            <span className="pvl-legend-swatch is-excluded" aria-hidden="true" />
            {tr('legendExcluded', { t: fmtSeconds(result.gaps.excludedDurationS, lang) })}
          </span>
        </div>

        <div className="pvl-metric-grid cols-3">
          <div className="pvl-stat" data-metric="coverageRatio">
            <span className="pvl-stat-label">{tr('coverageOfPlan')}</span>
            <span className="pvl-stat-value">{fmtPercent(result.coverage.coverageRatio, lang)}</span>
          </div>
          <div className="pvl-stat" data-metric="overlapCoverageRatio">
            <span className="pvl-stat-label">{tr('coverageOfOverlap')}</span>
            <span className="pvl-stat-value">{fmtPercent(result.coverage.overlapCoverageRatio, lang)}</span>
          </div>
          <div className="pvl-stat" data-metric="excludedDurationS">
            <span className="pvl-stat-label">{tr('excludedGapTime')}</span>
            <span className="pvl-stat-value">{fmtSeconds(result.gaps.excludedDurationS, lang)}</span>
            {result.gaps.totalGapDurationS > result.gaps.excludedDurationS + 1e-6 && (
              <span className="pvl-stat-sub">
                {tr('totalLogGaps')}: {fmtSeconds(result.gaps.totalGapDurationS, lang)}
              </span>
            )}
          </div>
          <div className="pvl-stat" data-metric="gapKindCount">
            <span className="pvl-stat-label">{tr('gapCountLabel')}</span>
            <span className="pvl-stat-value">{result.gaps.gapKindCount}</span>
          </div>
          <div className="pvl-stat" data-metric="jumpCount">
            <span className="pvl-stat-label">{tr('jumpCountLabel')}</span>
            <span className="pvl-stat-value">{result.gaps.jumpCount}</span>
          </div>
          <div className="pvl-stat" data-metric="overlapGapCount">
            <span className="pvl-stat-label">{tr('overlapGapsLabel')}</span>
            <span className="pvl-stat-value">
              {result.gaps.overlapGapCount}
              <span className="pvl-stat-sub"> / {result.gaps.gapCount}</span>
            </span>
          </div>
        </div>
      </section>

      {/* 5. Warnings & Caveats Zone */}
      {(secondaryCaveatCodes.length > 0 || extraLogWarnings.length > 0) && (
        <section className="pvl-card" data-section="caveats" aria-label={tr('caveatsTitle')}>
          <div className="pvl-card-head">
            <h3 className="pvl-card-title">{tr('caveatsTitle')}</h3>
            <span className="pvl-badge">{result.caveatCodes.length}</span>
          </div>

          {secondaryCaveatCodes.length > 0 && (
            <ul className="pvl-caveat-list">
              {secondaryCaveatCodes.map((code) => {
                const severity = caveatSeverity(code);
                return (
                  <li
                    key={code}
                    className={`pvl-caveat-item is-${severity}`}
                    data-caveat-code={code}
                  >
                    <Icon name={severity === 'info' ? 'info' : 'warning'} size={15} />
                    <span>{resolveCaveatText(code)}</span>
                  </li>
                );
              })}
            </ul>
          )}

          {extraLogWarnings.length > 0 && (
            <details className="pvl-raw-warnings">
              <summary>{tr('rawLogWarnings', { n: extraLogWarnings.length })}</summary>
              <ul>
                {extraLogWarnings.map((warning, idx) => (
                  <li key={`${idx}-${warning}`}>{warning}</li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </section>
  );
}
