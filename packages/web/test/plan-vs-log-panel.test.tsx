import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GEOMETRY,
  applyProfileToTrajectory,
  comparePlanVsLog,
  parsePathPlannerAuto,
  parseRobotProfile,
  type PlanVsLogCaveatCode,
  type PlanVsLogResult,
  type TimingSource,
  type Trajectory,
  type TrajectoryGap,
  type TrajectorySample,
  type TrajectorySource,
} from '@pathblender/core';
import {
  DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS,
  PlanVsLogPanel,
} from '../src/components/PlanVsLogPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const DEG = Math.PI / 180;

function makeSample(
  t: number,
  x: number,
  y: number,
  heading = 0,
  vx = 1,
  vy = 0,
  omega = 0,
): TrajectorySample {
  return { t, x, y, heading, vx, vy, omega };
}

function makeTraj(
  samples: TrajectorySample[],
  overrides: Partial<Trajectory> = {},
): Trajectory {
  const lastT = samples.length > 0 ? samples[samples.length - 1]!.t : 0;
  return {
    id: overrides.id ?? 'traj-1',
    name: overrides.name ?? 'route',
    teamName: '254',
    teamNumber: '254',
    source: (overrides.source ?? 'pathplanner-path') as TrajectorySource,
    alliance: 'blue',
    samples,
    durationS: lastT,
    geometry: { ...DEFAULT_GEOMETRY },
    geometrySource: 'default',
    moduleLocations: [],
    events: [],
    warnings: [],
    ...overrides,
  };
}

function makeLinearTraj(opts: {
  durationS?: number;
  dtS?: number;
  x0?: number;
  y0?: number;
  vx?: number;
  vy?: number;
  heading?: number;
  source?: TrajectorySource;
  timingSource?: TimingSource;
  warnings?: string[];
  gaps?: TrajectoryGap[];
  editable?: Trajectory['editable'];
} = {}): Trajectory {
  const durationS = opts.durationS ?? 4;
  const dtS = opts.dtS ?? 0.1;
  const x0 = opts.x0 ?? 1;
  const y0 = opts.y0 ?? 2;
  const vx = opts.vx ?? 1;
  const vy = opts.vy ?? 0;
  const heading = opts.heading ?? 0;
  const count = Math.max(1, Math.round(durationS / dtS));
  const samples: TrajectorySample[] = [];
  for (let i = 0; i <= count; i++) {
    const t = i === count ? durationS : (durationS * i) / count;
    samples.push(makeSample(t, x0 + vx * t, y0 + vy * t, heading, vx, vy, 0));
  }
  return makeTraj(samples, {
    durationS,
    source: opts.source ?? 'pathplanner-path',
    ...(opts.timingSource !== undefined ? { timingSource: opts.timingSource } : {}),
    ...(opts.warnings ? { warnings: opts.warnings } : {}),
    ...(opts.gaps ? { gaps: opts.gaps } : {}),
    ...(opts.editable ? { editable: opts.editable } : {}),
  });
}

function makePeakComparison(): PlanVsLogResult {
  const plan = makeLinearTraj({
    durationS: 4,
    dtS: 0.25,
    vx: 1,
    vy: 0,
    heading: 179 * DEG,
    source: 'pathplanner-auto',
    timingSource: 'full-config',
    editable: {
      kind: 'pathplanner-auto',
      auto: {
        name: 'Example Auto',
        segments: [],
        warnings: [],
        timing: {
          plannedPathS: 2.5,
          declaredWaitS: 1.5,
          unknownNamedCommands: ['print hello', 'intakeSpin'],
          approximatedGroups: [],
          unsupportedCommandTypes: [],
          missingPathNames: [],
          isFullyResolved: false,
        },
      },
    },
  });

  // Log has a pronounced peak lateral error (0.80 m) at t = 2.5 s, +2 deg heading diff (wraps across +-180), and slightly slower vx.
  const logSamples: TrajectorySample[] = [];
  for (let i = 0; i <= 16; i++) {
    const t = i * 0.25;
    const bump = Math.abs(t - 2.5) < 1e-6 ? 0.8 : 0.1;
    logSamples.push(
      makeSample(t, 1 + t + 0.05, 2 + bump, -179 * DEG, 0.8, 0, 0),
    );
  }
  const log = makeTraj(logSamples, {
    id: 'log-1',
    name: 'match-log',
    source: 'wpilog',
    timingSource: 'logged',
    durationS: 4.5,
  });

  return comparePlanVsLog(plan, log, { stepS: 0.25 });
}

describe('PlanVsLogPanel', () => {
  it('renders normal comparison metrics, duration breakdown, unknown named commands, wrapped heading in deg, velocity, and start/end poses', () => {
    const result = makePeakComparison();
    const { container } = render(
      <PlanVsLogPanel
        result={result}
        planLabel="254 · Example Auto"
        logLabel="wpilog · /Pose/Measured"
        onJump={vi.fn()}
      />,
    );

    expect(screen.getByText('254 · Example Auto')).toBeInTheDocument();
    expect(screen.getByText('wpilog · /Pose/Measured')).toBeInTheDocument();

    // Duration breakdown card
    const durationCard = container.querySelector('[data-section="duration"]') as HTMLElement;
    expect(durationCard).not.toBeNull();
    expect(within(durationCard).getByText('4.00 s')).toBeInTheDocument();
    expect(within(durationCard).getByText('2.50 s')).toBeInTheDocument();
    expect(within(durationCard).getByText('1.50 s')).toBeInTheDocument();
    expect(within(durationCard).getByText('4.50 s')).toBeInTheDocument();
    expect(within(durationCard).getByText('+0.50 s')).toBeInTheDocument();
    expect(within(durationCard).getByText('print hello')).toBeInTheDocument();
    expect(within(durationCard).getByText('intakeSpin')).toBeInTheDocument();

    // Position error card
    const posCard = container.querySelector('[data-section="position"]') as HTMLElement;
    expect(posCard).not.toBeNull();
    expect(posCard.textContent).toContain('0.80 m');

    // Heading error card: +179 deg vs -179 deg wraps to 2.0 deg (never 358 deg)
    const headingCard = container.querySelector('[data-section="heading"]') as HTMLElement;
    expect(headingCard).not.toBeNull();
    expect(headingCard.textContent).toContain('2.0°');
    expect(headingCard.textContent).not.toContain('358');

    // Velocity error card
    const velocityCard = container.querySelector('[data-section="velocity"]') as HTMLElement;
    expect(velocityCard).not.toBeNull();
    expect(velocityCard.textContent).toContain('0.20 m/s');
    expect(velocityCard.textContent).toContain('-0.20 m/s');

    // Start & end pose card explicitly clarifies first/last poses of each trajectory
    const startEndCard = container.querySelector('[data-section="start-end"]') as HTMLElement;
    expect(startEndCard).not.toBeNull();
    expect(startEndCard.textContent?.toLowerCase()).toMatch(/first|last/);
    expect(startEndCard.textContent).toContain('0.11 m');
  });

  it('displays em-dash "—" and never 0 when plannedPathS and declaredWaitS are null', () => {
    const plan = makeLinearTraj({
      durationS: 3,
      source: 'pathplanner-path',
      timingSource: 'full-config',
    });
    const log = makeLinearTraj({
      durationS: 3,
      source: 'wpilog',
      timingSource: 'logged',
    });
    const result = comparePlanVsLog(plan, log, { stepS: 0.2 });
    expect(result.plannedPathS).toBeNull();
    expect(result.declaredWaitS).toBeNull();

    const { container } = render(<PlanVsLogPanel result={result} />);
    const pathRow = container.querySelector('[data-metric="plannedPathS"]') as HTMLElement;
    const waitRow = container.querySelector('[data-metric="declaredWaitS"]') as HTMLElement;
    expect(pathRow).not.toBeNull();
    expect(waitRow).not.toBeNull();
    expect(pathRow.textContent).toContain('—');
    expect(pathRow.textContent).not.toMatch(/0\.00\s*s|\b0\s*s/);
    expect(waitRow.textContent).toContain('—');
    expect(waitRow.textContent).not.toMatch(/0\.00\s*s|\b0\s*s/);
  });

  it('invokes onJump with exact peak planTimeS when clicking the peak button or SVG peak marker, and maps SVG plot clicks', () => {
    const result = makePeakComparison();
    const expectedPeakT = result.positionError.maxPoint!.planTimeS;
    expect(expectedPeakT).toBeCloseTo(2.5, 6);

    const onJump = vi.fn();
    const { container } = render(<PlanVsLogPanel result={result} onJump={onJump} />);

    // 1) Peak jump button in position error card
    const peakBtn = container.querySelector('[data-action="jump-position-peak"]') as HTMLButtonElement;
    expect(peakBtn).not.toBeNull();
    fireEvent.click(peakBtn);
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenLastCalledWith(expectedPeakT);

    // 2) Clicking the peak marker dot inside the SVG chart
    const svgPeak = container.querySelector('[data-peak="true"]') as SVGElement;
    expect(svgPeak).not.toBeNull();
    fireEvent.click(svgPeak);
    expect(onJump).toHaveBeenCalledTimes(2);
    expect(onJump).toHaveBeenLastCalledWith(expectedPeakT);

    // 3) Clicking on the SVG plot near the start maps to the first series point
    const svg = container.querySelector('svg[data-chart="error-curve"]') as SVGSVGElement;
    expect(svg).not.toBeNull();
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 368,
      height: 156,
      right: 368,
      bottom: 156,
      toJSON: () => ({}),
    });
    fireEvent.click(svg, { clientX: 50, clientY: 80 });
    expect(onJump).toHaveBeenCalledTimes(3);
    expect(onJump.mock.calls[2]![0]).toBeCloseTo(result.series[0]!.planTimeS, 3);
  });

  it('handles manual logTimeOffsetS edits, autoAlignTime switch callbacks, and displays appliedOffsetS', () => {
    const plan = makeLinearTraj({ durationS: 4, dtS: 0.1, x0: 0, vx: 1, timingSource: 'full-config' });
    // Log starts 0.5 s later in plan clock => aligns at logTimeOffsetS = +0.5
    const shiftedSamples: TrajectorySample[] = [];
    for (let i = 0; i <= 35; i++) {
      const tLog = i * 0.1;
      const tPlan = tLog + 0.5;
      shiftedSamples.push(makeSample(tLog, tPlan, 2, 0, 1, 0, 0));
    }
    const log = makeTraj(shiftedSamples, {
      source: 'wpilog',
      timingSource: 'logged',
      durationS: 3.5,
    });
    const result = comparePlanVsLog(plan, log, { logTimeOffsetS: 0, autoAlignTime: true });
    expect(result.timeAlignment.autoApplied).toBe(true);
    expect(result.timeAlignment.appliedOffsetS).toBeCloseTo(0.5, 2);

    const onOffsetChange = vi.fn();
    const onAutoAlignChange = vi.fn();
    const { container } = render(
      <PlanVsLogPanel
        result={result}
        onOffsetChange={onOffsetChange}
        onAutoAlignChange={onAutoAlignChange}
      />,
    );

    // Effective appliedOffsetS is shown distinctly
    const appliedEl = container.querySelector('[data-metric="appliedOffsetS"]') as HTMLElement;
    expect(appliedEl).not.toBeNull();
    expect(appliedEl.textContent).toContain('+0.50 s');

    // Manual offset input fires onOffsetChange with finite numbers and ignores NaN
    const offsetInput = container.querySelector('input[data-control="offset-input"]') as HTMLInputElement;
    expect(offsetInput).not.toBeNull();
    fireEvent.change(offsetInput, { target: { value: '' } });
    expect(onOffsetChange).not.toHaveBeenCalled();

    fireEvent.change(offsetInput, { target: { value: '-0.35' } });
    expect(onOffsetChange).toHaveBeenCalledTimes(1);
    expect(onOffsetChange).toHaveBeenCalledWith(-0.35);

    // Auto-align switch toggles via onAutoAlignChange
    const autoSwitch = container.querySelector('input[data-control="auto-align-switch"]') as HTMLInputElement;
    expect(autoSwitch).not.toBeNull();
    expect(autoSwitch.checked).toBe(true);
    fireEvent.click(autoSwitch);
    expect(onAutoAlignChange).toHaveBeenCalledTimes(1);
    expect(onAutoAlignChange).toHaveBeenCalledWith(false);
  });

  it('marks heading as missing and never displays 0° when headingMissing is true', () => {
    const plan = makeLinearTraj({ durationS: 3, heading: 0.5, timingSource: 'full-config' });
    const log = makeLinearTraj({
      durationS: 3,
      heading: 0,
      source: 'wpilog',
      timingSource: 'logged',
      warnings: ['heading missing in some or all records — rendered as 0 until the first heading sample'],
    });
    const result = comparePlanVsLog(plan, log, { stepS: 0.25 });
    expect(result.headingMissing).toBe(true);
    expect(result.headingError).toBeNull();

    const { container } = render(<PlanVsLogPanel result={result} />);
    const headingCard = container.querySelector('[data-section="heading"]') as HTMLElement;
    expect(headingCard).not.toBeNull();
    expect(headingCard.textContent?.toLowerCase()).toContain('heading missing');
    expect(headingCard.textContent).not.toMatch(/0(\.0+)?\s*°/);

    // Start/end heading diff must also show em-dash and never 0°
    const startEndCard = container.querySelector('[data-section="start-end"]') as HTMLElement;
    expect(startEndCard).not.toBeNull();
    const startHeadingDiff = startEndCard.querySelector('[data-metric="startHeadingDiff"]') as HTMLElement;
    const endHeadingDiff = startEndCard.querySelector('[data-metric="endHeadingDiff"]') as HTMLElement;
    expect(startHeadingDiff.textContent).toBe('—');
    expect(endHeadingDiff.textContent).toBe('—');

    // Caveat badge/item rendered for heading-missing
    expect(container.querySelector('[data-caveat-code="heading-missing"]')).not.toBeNull();
  });

  it('prominently highlights likelyTarget risk with verbatim likelyTargetWarnings', () => {
    const rawWarning = 'entry name suggests a target/desired pose, not the measured robot pose';
    const plan = makeLinearTraj({ durationS: 3, timingSource: 'full-config' });
    const log = makeLinearTraj({
      durationS: 3,
      source: 'wpilog',
      timingSource: 'logged',
      warnings: [rawWarning],
    });
    const result = comparePlanVsLog(plan, log, { stepS: 0.25 });
    expect(result.likelyTarget).toBe(true);
    expect(result.likelyTargetWarnings).toEqual([rawWarning]);

    const { container } = render(<PlanVsLogPanel result={result} />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(rawWarning);
    expect(alert.getAttribute('data-caveat-code')).toBe('likely-target-pose');
    expect(container.querySelector('[data-caveat-code="likely-target-pose"]')).not.toBeNull();
  });

  it('shows valid coverage, excluded gap/jump counts & duration, and does not draw a single continuous line across gaps', () => {
    const plan = makeLinearTraj({ durationS: 4, dtS: 0.1, timingSource: 'full-config' });
    const log = makeLinearTraj({
      durationS: 4,
      dtS: 0.1,
      source: 'wpilog',
      timingSource: 'logged',
      gaps: [
        { startT: 1.0, endT: 1.6, kind: 'gap' },
        { startT: 2.5, endT: 2.9, kind: 'jump' },
      ],
    });
    const result = comparePlanVsLog(plan, log, { stepS: 0.1 });
    expect(result.gaps.gapKindCount).toBe(1);
    expect(result.gaps.jumpCount).toBe(1);
    expect(result.gaps.excludedDurationS).toBeCloseTo(1.0, 2);

    const { container } = render(<PlanVsLogPanel result={result} />);
    const coverageCard = container.querySelector('[data-section="coverage"]') as HTMLElement;
    expect(coverageCard).not.toBeNull();
    expect(coverageCard.textContent).toContain('75.0%');
    expect(coverageCard.textContent).toContain('1.00 s');
    expect(coverageCard.querySelector('[data-metric="gapKindCount"]')?.textContent).toContain('1');
    expect(coverageCard.querySelector('[data-metric="jumpCount"]')?.textContent).toContain('1');

    expect(container.querySelector('[data-caveat-code="gaps-excluded"]')).not.toBeNull();

    // SVG splits path into multiple segments across the 2 excluded gaps
    const gapBands = container.querySelectorAll('svg[data-chart="error-curve"] [data-gap-band="true"]');
    expect(gapBands.length).toBeGreaterThanOrEqual(2);
  });

  it('does not mislabel Choreo timingSource=undefined as default config', () => {
    const choreoPlan = makeLinearTraj({
      durationS: 3,
      source: 'choreo',
      timingSource: undefined,
    });
    const log = makeLinearTraj({
      durationS: 3.1,
      source: 'wpilog',
      timingSource: 'logged',
    });
    const result = comparePlanVsLog(choreoPlan, log, { stepS: 0.25 });
    expect(result.timingSource).toBeUndefined();
    expect(result.caveatCodes).toContain('timing-source-not-full-config');

    const { container } = render(<PlanVsLogPanel result={result} />);
    const fullText = (container.textContent ?? '').toLowerCase();
    expect(fullText).not.toContain('default config');
    expect(fullText).not.toContain('default robot config');
    expect(fullText).not.toContain('默认配置');

    const timingBadge = container.querySelector('[data-metric="timingSource"]') as HTMLElement;
    expect(timingBadge).not.toBeNull();
    expect(timingBadge.textContent?.toLowerCase()).toContain('unspecified');

    const caveatEl = container.querySelector('[data-caveat-code="timing-source-not-full-config"]') as HTMLElement;
    expect(caveatEl).not.toBeNull();
    expect(caveatEl.textContent?.toLowerCase()).not.toContain('default');
  });

  it('renders a clear empty state when compared=false (no-overlap / all-gap-overlap / empty-samples) without fake zeros', () => {
    // 1) no-overlap: time series unavailable, but startEnd poses still render
    const plan = makeLinearTraj({ durationS: 2, timingSource: 'full-config' });
    const log = makeLinearTraj({ durationS: 2, source: 'wpilog', timingSource: 'logged' });
    const noOverlap = comparePlanVsLog(plan, log, { logTimeOffsetS: 10 });
    expect(noOverlap.compared).toBe(false);
    expect(noOverlap.caveatCodes).toContain('no-overlap');

    const { container, rerender } = render(<PlanVsLogPanel result={noOverlap} />);
    expect(container.querySelector('[data-empty-state="true"]')).not.toBeNull();
    expect(container.querySelector('svg[data-chart="error-curve"]')).toBeNull();
    const posCard = container.querySelector('[data-section="position"]') as HTMLElement;
    expect(posCard.textContent).toContain('—');
    expect(posCard.textContent).not.toMatch(/0\.00\s*m/);
    // Start/end pose comparison still appears because both trajectories have samples
    expect(container.querySelector('[data-section="start-end"]')?.textContent).toContain('0.00 m');

    // 2) empty-samples
    const emptyRes = comparePlanVsLog(makeTraj([]), log);
    expect(emptyRes.compared).toBe(false);
    rerender(<PlanVsLogPanel result={emptyRes} />);
    expect(container.querySelector('[data-empty-state="true"]')).not.toBeNull();
    expect(container.querySelector('[data-caveat-code="empty-samples"]')).not.toBeNull();
  });

  it('supports keyboard navigation (ArrowRight, ArrowLeft, Home, End, Enter, Space) on the SVG curve slider', () => {
    const result = makePeakComparison();
    const onJump = vi.fn();
    const { container } = render(<PlanVsLogPanel result={result} onJump={onJump} />);

    const slider = screen.getByRole('slider');
    expect(slider.getAttribute('tabindex')).toBe('0');
    const peakT = result.positionError.maxPoint!.planTimeS;
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(peakT, 3);

    // Home -> first sample
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(onJump).toHaveBeenLastCalledWith(result.series[0]!.planTimeS);
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(result.series[0]!.planTimeS, 3);

    // ArrowRight -> second sample
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onJump).toHaveBeenLastCalledWith(result.series[1]!.planTimeS);

    // ArrowLeft -> back to first sample
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(onJump).toHaveBeenLastCalledWith(result.series[0]!.planTimeS);

    // End -> last sample
    fireEvent.keyDown(slider, { key: 'End' });
    const lastT = result.series[result.series.length - 1]!.planTimeS;
    expect(onJump).toHaveBeenLastCalledWith(lastT);

    // Enter & Space re-trigger onJump at active point
    const countBefore = onJump.mock.calls.length;
    fireEvent.keyDown(slider, { key: 'Enter' });
    fireEvent.keyDown(slider, { key: ' ' });
    expect(onJump.mock.calls.length).toBe(countBefore + 2);
    expect(onJump).toHaveBeenLastCalledWith(lastT);

    // Chart frame and numeric input pin dir="ltr" for RTL safety
    const chartFrame = container.querySelector('[data-chart-frame="true"]') as HTMLElement;
    expect(chartFrame.getAttribute('dir')).toBe('ltr');
    const offsetInput = container.querySelector('input[data-control="offset-input"]') as HTMLInputElement;
    expect(offsetInput.getAttribute('dir')).toBe('ltr');
  });

  it('covers all 22 caveatCodes in built-in defaults and honors custom labels, t translator, colorblind mode, and onClose', () => {
    const all22Codes: PlanVsLogCaveatCode[] = [
      'empty-samples',
      'single-sample',
      'zero-duration',
      'no-overlap',
      'all-gap-overlap',
      'invalid-step',
      'invalid-offset',
      'gaps-excluded',
      'heading-missing',
      'likely-target-pose',
      'timing-summary-unavailable',
      'timing-source-not-full-config',
      'unknown-named-commands',
      'approximated-groups',
      'auto-timing-not-fully-resolved',
      'preview-not-robot-expected',
      'auto-align-applied',
      'auto-align-unavailable',
      'series-thinned',
      'non-finite-samples-dropped',
      'unsupported-command-types',
      'missing-path-references',
    ];
    expect(Object.keys(DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS).sort()).toEqual(all22Codes.slice().sort());
    for (const code of all22Codes) {
      expect(DEFAULT_PLAN_VS_LOG_CAVEAT_LABELS[code].trim().length).toBeGreaterThan(0);
    }

    const result = makePeakComparison();
    const onClose = vi.fn();
    const { container } = render(
      <PlanVsLogPanel
        result={result}
        colorblind
        onClose={onClose}
        labels={{ title: 'Custom Compare Title' }}
        t={(key) => (key === 'durationTitle' ? 'Translated Duration' : key)}
      />,
    );

    expect(screen.getByText('Custom Compare Title')).toBeInTheDocument();
    expect(screen.getByText('Translated Duration')).toBeInTheDocument();
    const root = container.querySelector('section.pvl-panel') as HTMLElement;
    expect(root.getAttribute('data-colorblind')).toBe('true');

    const closeBtn = screen.getByRole('button', { name: /close/i });
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('integrates cleanly with real PathPlanner Example Auto.auto (named print hello + 2 s wait) and contrasts default-config vs Choreo undefined', () => {
    const refDir = resolve(__dirname, '../../../samples/pathplanner/reference');
    const autoText = readFileSync(resolve(refDir, 'Example Auto.auto'), 'utf-8');
    const pickupText = readFileSync(resolve(refDir, 'Pickup.path'), 'utf-8');
    const scoreText = readFileSync(resolve(refDir, 'Score.path'), 'utf-8');
    const settingsText = readFileSync(resolve(refDir, 'settings.json'), 'utf-8');
    const resolvePath = (name: string) =>
      name === 'Pickup' ? pickupText : name === 'Score' ? scoreText : undefined;

    const fullProfile = parseRobotProfile(settingsText, 'settings.json')!;
    const defaultPlan = parsePathPlannerAuto(autoText, 'Example Auto.auto', resolvePath);
    const fullPlan = applyProfileToTrajectory(defaultPlan, fullProfile);
    const log = makeLinearTraj({
      durationS: fullPlan.durationS + 0.3,
      source: 'wpilog',
      timingSource: 'logged',
    });

    const fullResult = comparePlanVsLog(fullPlan, log, { stepS: 0.2 });
    const { container, rerender } = render(<PlanVsLogPanel result={fullResult} />);
    expect(container.querySelector('[data-metric="declaredWaitS"]')?.textContent).toContain('2.00 s');
    expect(container.querySelector('[data-metric="unknownNamedCommands"]')?.textContent).toContain('print hello');
    expect(container.querySelector('[data-metric="timingSource"]')?.textContent?.toLowerCase()).toContain('full');

    const defaultResult = comparePlanVsLog(defaultPlan, log, { stepS: 0.2 });
    rerender(<PlanVsLogPanel result={defaultResult} />);
    expect(container.querySelector('[data-metric="timingSource"]')?.textContent?.toLowerCase()).toContain('default');
    expect(
      container.querySelector('[data-caveat-code="timing-source-not-full-config"]')?.textContent?.toLowerCase(),
    ).toContain('default robot config');
  });

  it('handles all-gap-overlap, null velocities, chart metric switching, keyboard P peak shortcut, playhead cursor, nudge/reset buttons, extra log warnings, and locale/unit formatting', () => {
    // 1) all-gap-overlap -> compared = false with clear empty state
    const plan = makeLinearTraj({ durationS: 3, timingSource: 'full-config' });
    const allGapLog = makeLinearTraj({
      durationS: 3,
      source: 'wpilog',
      timingSource: 'logged',
      gaps: [{ startT: 0, endT: 3, kind: 'gap' }],
      warnings: ['first 0.25 s of the interval have no pose coverage'],
    });
    const allGapRes = comparePlanVsLog(plan, allGapLog, { stepS: 0.2 });
    expect(allGapRes.compared).toBe(false);
    expect(allGapRes.caveatCodes).toContain('all-gap-overlap');

    const { container, rerender } = render(<PlanVsLogPanel result={allGapRes} />);
    expect(container.querySelector('[data-empty-state="true"]')).not.toBeNull();
    expect(container.querySelector('[data-caveat-code="all-gap-overlap"]')).not.toBeNull();
    expect(container.querySelector('.pvl-raw-warnings')?.textContent).toContain('first 0.25 s');

    // 2) Null velocities (non-finite vx/vy) render em-dash and disable Velocity chart tab
    const noVelLog = makeTraj(
      [0, 1, 2, 3].map((t) => makeSample(t, 1 + t, 2, 0, Number.NaN, Number.NaN, 0)),
      { source: 'wpilog', timingSource: 'logged', durationS: 3 },
    );
    const noVelRes = comparePlanVsLog(plan, noVelLog, { stepS: 0.5 });
    expect(noVelRes.velocityError.meanDiffMps).toBeNull();
    rerender(<PlanVsLogPanel result={noVelRes} />);
    const velCard = container.querySelector('[data-section="velocity"]') as HTMLElement;
    expect(velCard.textContent).toContain('—');
    expect(velCard.textContent).not.toContain('0.00 m/s');
    expect(screen.getByRole('button', { name: 'Velocity' })).toBeDisabled();

    // 3) Chart metric switching, keyboard P shortcut, playhead cursor, offset nudges, inches + French decimals
    const peakRes = makePeakComparison();
    const onJump = vi.fn();
    const onOffsetChange = vi.fn();
    rerender(
      <PlanVsLogPanel
        result={peakRes}
        onJump={onJump}
        onOffsetChange={onOffsetChange}
        currentPlanTimeS={1.25}
        lengthUnit="in"
        lang="fr"
      />,
    );

    expect(container.querySelector('svg[data-chart="error-curve"] [data-playhead="true"]')).not.toBeNull();
    // French comma decimal & inches unit rendered
    expect(container.querySelector('[data-section="duration"]')?.textContent).toContain('4,00 s');
    expect(container.querySelector('[data-section="position"]')?.textContent).toContain('in');

    // Switch chart to Heading and Velocity
    const headingTab = screen.getByRole('button', { name: 'Heading' });
    fireEvent.click(headingTab);
    expect(headingTab.getAttribute('aria-pressed')).toBe('true');

    const velocityTab = screen.getByRole('button', { name: 'Velocity' });
    fireEvent.click(velocityTab);
    expect(velocityTab.getAttribute('aria-pressed')).toBe('true');

    // Switch back to Position, move to Home, then press P to jump directly back to peak
    fireEvent.click(screen.getByRole('button', { name: 'Position' }));
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(onJump).toHaveBeenLastCalledWith(peakRes.series[0]!.planTimeS);
    fireEvent.keyDown(slider, { key: 'p' });
    expect(onJump).toHaveBeenLastCalledWith(peakRes.positionError.maxPoint!.planTimeS);

    // Offset +0.1 / -0.1 nudge buttons call onOffsetChange
    fireEvent.click(screen.getByRole('button', { name: 'Increase offset by 0.1 s' }));
    expect(onOffsetChange).toHaveBeenCalledWith(0.1);
    fireEvent.click(screen.getByRole('button', { name: 'Decrease offset by 0.1 s' }));
    expect(onOffsetChange).toHaveBeenCalledWith(-0.1);
  });
});
