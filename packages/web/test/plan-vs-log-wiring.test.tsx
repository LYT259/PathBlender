/**
 * Stage 07-2A/07-2B integration tests: App.tsx Plan vs. Log comparison wiring &
 * standalone `compare-copy.ts` EN/ZH master copy with all 43 UI locales.
 *
 * Covers:
 * 1. `compare-copy.ts` key/placeholder parity (en/zh) + all 43 UI locales shipped.
 * 2. Imported plan (Example Auto.auto + Pickup/Score + settings.json) + WPILOG
 *    comparison end-to-end inside the workspace.
 * 3. Peak jump pauses playback and converts `planTimeS + startDelayS`, while
 *    `currentPlanTimeS` tracks `playback.t - startDelayS`.
 * 4. Manual offset and Auto-align recalculate `comparePlanVsLog` live.
 * 5. Temporary view isolation: entering, loading a compare-only `.wpilog`,
 *    and exiting never duplicate robots or alter collision checks / selection /
 *    playback / previous inspector tab.
 * 6. English ↔ Chinese language switching, lengthUnit, and colorblind wiring.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeSession,
  parsePathFile,
  sampleTrajectory,
  serializeSession,
  type SessionTrajectory,
  type Trajectory,
} from '@pathblender/core';
import { DEFAULT_PLAN_VS_LOG_LABELS } from '../src/components/PlanVsLogPanel';
import { LANG_META } from '../src/i18n';
import {
  compareEnglish,
  compareText,
  compareTranslations,
  compareZh,
  type CompareKey,
} from '../src/compare-copy';

vi.mock('../src/components/FieldCanvas', async () => {
  const { forwardRef } = await import('react');
  return {
    FieldCanvas: forwardRef((_props: { robots: SessionTrajectory[] }, _ref) => <div data-testid="field-2d" />),
  };
});
vi.mock('../src/components/FieldCanvas3D', async () => {
  const { forwardRef } = await import('react');
  return {
    FieldCanvas3D: forwardRef((_props: { robots: SessionTrajectory[] }, _ref) => <div data-testid="field-3d" />),
  };
});

const SAMPLES = resolve(__dirname, '../../../samples');
const PP_REF = resolve(SAMPLES, 'pathplanner/reference');

class LogWriter {
  private chunks: number[] = [...[...'WPILOG'].map((c) => c.charCodeAt(0)), 0x00, 0x01, 0, 0, 0, 0];
  private nextId = 1;

  start(name: string, type: string, tsUs = 0): number {
    const id = this.nextId++;
    const enc = new TextEncoder();
    const nameBytes = [...enc.encode(name)];
    const typeBytes = [...enc.encode(type)];
    this.record(0, tsUs, [
      0, ...u32(id), ...u32(nameBytes.length), ...nameBytes,
      ...u32(typeBytes.length), ...typeBytes, ...u32(0),
    ]);
    return id;
  }

  record(entryId: number, tsUs: number, payload: number[]): void {
    const width = (v: number, max: number) => {
      let n = 1;
      while (n < max && v >= 256 ** n) n++;
      return n;
    };
    const idLen = width(entryId, 4);
    const sizeLen = width(payload.length, 4);
    const tsLen = width(tsUs, 8);
    this.chunks.push((idLen - 1) | ((sizeLen - 1) << 2) | ((tsLen - 1) << 4));
    for (let i = 0; i < idLen; i++) this.chunks.push(Math.floor(entryId / 256 ** i) % 256);
    for (let i = 0; i < sizeLen; i++) this.chunks.push(Math.floor(payload.length / 256 ** i) % 256);
    for (let i = 0; i < tsLen; i++) this.chunks.push(Math.floor(tsUs / 256 ** i) % 256);
    this.chunks.push(...payload);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

function u32(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
}

function f64le(...values: number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
  }
  return out;
}

/**
 * Build a valid binary `.wpilog` from a reference trajectory.
 *
 * `shiftS`: `tPlan = tLog + shiftS` (positive shift means log plays earlier
 * than plan by `shiftS`, so setting `logTimeOffsetS = +shiftS` aligns them).
 * `bump`: optional localized lateral error peak centered at `planTimeS`.
 */
function buildWpilogFromTrajectory(
  traj: Trajectory,
  opts: {
    shiftS?: number;
    stepS?: number;
    bump?: { planTimeS: number; dyM: number; sigmaS?: number };
    entryName?: string;
  } = {},
): Uint8Array {
  const shiftS = opts.shiftS ?? 0;
  const stepS = opts.stepS ?? 0.05;
  const entryName = opts.entryName ?? 'NT:/Drivetrain/Pose';
  const writer = new LogWriter();
  const enc = new TextEncoder();
  const put = (id: number, text: string) => writer.record(id, 0, [...enc.encode(text)]);
  put(writer.start('NT:/.schema/struct:Pose2d', 'structschema'), 'Translation2d translation;Rotation2d rotation');
  put(writer.start('NT:/.schema/struct:Translation2d', 'structschema'), 'double x;double y');
  put(writer.start('NT:/.schema/struct:Rotation2d', 'structschema'), 'double value');
  put(
    writer.start('NT:/.schema/struct:ControlWord', 'structschema'),
    'uint64 opModeHash:56;enum{unknown=0,autonomous=1,teleoperated=2,utility=3} uint64 robotMode:2;bool enabled:1;bool eStop:1;bool fmsAttached:1;bool dsAttached:1;',
  );

  const pose = writer.start(entryName, 'struct:Pose2d');
  const autoStartS = 1.0;
  const logDurationS = Math.max(0.5, traj.durationS);
  const steps = Math.max(2, Math.round(logDurationS / stepS));
  for (let i = 0; i <= steps; i++) {
    const tLog = (i / steps) * logDurationS;
    const tPlan = Math.min(traj.durationS, Math.max(0, tLog + shiftS));
    const sampled = sampleTrajectory(traj.samples, tPlan);
    let dy = 0;
    if (opts.bump) {
      const sigma = opts.bump.sigmaS ?? 0.12;
      const dt = tPlan - opts.bump.planTimeS;
      dy = opts.bump.dyM * Math.exp(-(dt * dt) / (2 * sigma * sigma));
    }
    writer.record(
      pose,
      Math.round((autoStartS + tLog) * 1e6),
      f64le(sampled.x, sampled.y + dy, sampled.heading),
    );
  }
  const cw = writer.start('NT:/DriverStation/ControlWord', 'struct:ControlWord');
  const cwBytes = (mode: number, enabled: boolean) => {
    let whole = BigInt(mode) << 56n;
    if (enabled) whole |= 1n << 58n;
    const out: number[] = [];
    for (let i = 0; i < 8; i++) out.push(Number((whole >> BigInt(8 * i)) & 0xffn));
    return out;
  };
  writer.record(cw, 0, cwBytes(2, false));
  writer.record(cw, Math.round(autoStartS * 1e6), cwBytes(1, true));
  writer.record(cw, Math.round((autoStartS + logDurationS + 0.05) * 1e6), cwBytes(2, false));
  return writer.bytes();
}

function readFileAsUpload(absPath: string, name: string, type = 'application/json'): File {
  return new File([readFileSync(absPath, 'utf8')], name, { type });
}

const placeholders = (s: string) => (s.match(/\{([a-zA-Z0-9_]+)\}/g) ?? []).sort().join(',');

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
  localStorage.setItem('pb.lengthUnit', 'm');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('compare-copy standalone EN/ZH master dictionary', () => {
  const enKeys = Object.keys(compareEnglish) as CompareKey[];

  it('covers every PlanVsLogLabelKey plus entry keys with exact en/zh parity', () => {
    for (const key of Object.keys(DEFAULT_PLAN_VS_LOG_LABELS)) {
      expect(enKeys).toContain(key);
    }
    expect(Object.keys(compareZh).sort()).toEqual([...enKeys].sort());
    for (const key of enKeys) {
      expect(compareEnglish[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(compareZh[key].trim().length, `zh:${key}`).toBeGreaterThan(0);
      expect(placeholders(compareZh[key]), `placeholders:${key}`).toBe(placeholders(compareEnglish[key]));
    }
    expect(compareZh.headingMissingNote).not.toContain('0°');
  });

  it('ships all 43 UI languages in Stage 07-2B with real fr/de translations', () => {
    expect(Object.keys(compareTranslations).sort()).toEqual(Object.keys(LANG_META).sort());
    expect(Object.keys(compareTranslations)).toHaveLength(43);
    expect(compareText('en', 'title')).toBe('Plan vs. Log');
    expect(compareText('zh', 'title')).toBe('规划 vs 实跑日志');
    expect(compareText('fr', 'title')).not.toBe('Plan vs. Log');
    expect(compareText('zh', 'peakAt', { t: '1.50 s' })).toBe('峰值 @ 1.50 s');
    expect(compareText('de', 'peakAt', { t: '1.50 s' })).toContain('1.50 s');
    expect(compareText('de', 'peakAt', { t: '1.50 s' })).not.toBe('Peak @ 1.50 s');
  });
});

describe('App Plan vs. Log wiring', () => {
  it('compares an imported PathPlanner auto with an imported WPILOG without duplicating robots', async () => {
    const { App } = await import('../src/App');
    render(<App />);

    // Import real reference Example Auto.auto + Pickup.path + Score.path + settings.json.
    const pickupRaw = readFileSync(resolve(PP_REF, 'Pickup.path'), 'utf8');
    const scoreRaw = readFileSync(resolve(PP_REF, 'Score.path'), 'utf8');
    const autoRaw = readFileSync(resolve(PP_REF, 'Example Auto.auto'), 'utf8');
    const planTraj = parsePathFile(autoRaw, 'Example Auto.auto', (name) =>
      name === 'Pickup' ? pickupRaw : name === 'Score' ? scoreRaw : undefined);

    fireEvent.drop(window, {
      dataTransfer: {
        files: [
          readFileAsUpload(resolve(PP_REF, 'Pickup.path'), 'Pickup.path'),
          readFileAsUpload(resolve(PP_REF, 'Score.path'), 'Score.path'),
          readFileAsUpload(resolve(PP_REF, 'Example Auto.auto'), 'Example Auto.auto'),
          readFileAsUpload(resolve(PP_REF, 'settings.json'), 'settings.json'),
        ],
      },
    });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(3));

    // Import a synthetic WPILOG derived from the reference auto.
    const logBytes = buildWpilogFromTrajectory(planTraj, {
      bump: { planTimeS: 1.5, dyM: 0.45 },
    });
    fireEvent.drop(window, {
      dataTransfer: { files: [new File([logBytes], 'match-q12.wpilog')] },
    });
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 5000 });
    fireEvent.click(document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeNull(), { timeout: 5000 });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(4));

    // Enter Compare view via the restrained inspector tab.
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/i }));
    // Pick "Example Auto" explicitly from the imported plan candidates.
    const planSelect = screen.getByRole('combobox', { name: 'Select planned trajectory' });
    fireEvent.click(planSelect);
    const planOption = await screen.findByRole('option', { name: /Example Auto/i });
    fireEvent.click(planOption);

    const panel = await screen.findByRole('region', { name: 'Plan vs. Log' });
    expect(panel).toBeInTheDocument();

    // Entering comparison must never duplicate robots in the session list.
    expect(document.querySelectorAll('.robot-library-row')).toHaveLength(4);

    // Duration card shows the real Example Auto unknown named command & full robot config.
    const durationCard = panel.querySelector('[data-section="duration"]')!;
    expect(durationCard.textContent).toContain('print hello');
    expect(durationCard.querySelector('[data-metric="timingSource"]')?.textContent).toContain('Full robot config');

    // Position error card and interactive SVG chart render with non-zero peak.
    const posCard = panel.querySelector('[data-section="position"]')!;
    expect(posCard.querySelector('[data-metric="posMax"] .pvl-stat-value')?.textContent).toMatch(/^\d+\.\d+\s*m$/);
    expect(panel.querySelector('[data-section="chart"] svg.pvl-chart-svg')).toBeInTheDocument();
  });

  it('converts peak jump with startDelayS, pauses playback, and drives currentPlanTimeS cursor', async () => {
    const { App } = await import('../src/App');
    render(<App />);

    // Create a session with a delayed planned robot (startDelayS = 2.0 s).
    const planTraj = parsePathFile(
      readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8'),
      'straight_run.ghostauto',
    );
    const delayedPlan = makeSession(planTraj, 0);
    delayedPlan.startDelayS = 2.0;
    const pbFile = new File([serializeSession([delayedPlan], 'rebuilt-2026')], 'delayed.pb');
    fireEvent.drop(window, { dataTransfer: { files: [pbFile] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

    // Open Compare and load a compare-only WPILOG with a clear peak at planTimeS = 1.5 s.
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/i }));
    const logBytes = buildWpilogFromTrajectory(planTraj, {
      bump: { planTimeS: 1.5, dyM: 0.6, sigmaS: 0.08 },
    });
    const compareInput = document.querySelector<HTMLInputElement>('input[data-compare-log-input="true"]')!;
    expect(compareInput).toBeTruthy();
    fireEvent.change(compareInput, { target: { files: [new File([logBytes], 'peak.wpilog')] } });
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 5000 });
    fireEvent.click(document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeNull(), { timeout: 5000 });

    const panel = await screen.findByRole('region', { name: 'Plan vs. Log' });
    // Session clock starts at t = 0 < startDelayS (2.0), so currentPlanTimeS = -2.0 (cursor hidden).
    expect(panel.querySelector('.pvl-playhead-line')).toBeNull();

    // Start playback so we verify onJump pauses it.
    fireEvent.click(screen.getByRole('button', { name: /^Play$/i }));
    expect(screen.getByRole('button', { name: /^Pause$/i })).toBeInTheDocument();

    // Click peak jump button inside position error card.
    const peakBtn = panel.querySelector('[data-section="position"] .pvl-peak-btn') as HTMLButtonElement;
    expect(peakBtn).toBeTruthy();
    fireEvent.click(peakBtn);

    // Playback pauses and lands at planTimeS (~1.5) + startDelayS (2.0) = ~3.5 s.
    expect(screen.getByRole('button', { name: /^Play$/i })).toBeInTheDocument();
    const slider = screen.getByRole('slider', { name: 'Playback position' }) as HTMLInputElement;
    expect(Number(slider.value)).toBeGreaterThan(3.2);
    expect(Number(slider.value)).toBeLessThan(3.8);

    // Now currentPlanTimeS = t - 2.0 ≈ 1.5 s lies inside the chart domain -> playhead line renders!
    await waitFor(() => expect(panel.querySelector('.pvl-playhead-line')).not.toBeNull());
  });

  it('recalculates comparison metrics on manual offset adjustment and Auto-align toggle', async () => {
    const { App } = await import('../src/App');
    render(<App />);

    const planTraj = parsePathFile(
      readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8'),
      'straight_run.ghostauto',
    );
    fireEvent.drop(window, {
      dataTransfer: {
        files: [new File([readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8')], 'straight_run.ghostauto')],
      },
    });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

    // Shift log by +0.6 s: tPlan = tLog + 0.6 -> at offset 0 error is huge; at offset +0.6 error ~ 0.
    const shiftedLog = buildWpilogFromTrajectory(planTraj, { shiftS: 0.6 });
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/i }));
    const compareInput = document.querySelector<HTMLInputElement>('input[data-compare-log-input="true"]')!;
    fireEvent.change(compareInput, { target: { files: [new File([shiftedLog], 'shifted.wpilog')] } });
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 5000 });
    fireEvent.click(document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeNull(), { timeout: 5000 });

    const panel = await screen.findByRole('region', { name: 'Plan vs. Log' });
    const parseMeters = (text: string | null | undefined) => Number((text ?? '').match(/-?\d+(?:\.\d+)?/)?.[0] ?? NaN);
    const initialRms = parseMeters(panel.querySelector('[data-metric="posRms"]')?.textContent);
    expect(initialRms).toBeGreaterThan(0.5);

    // Manual offset change to 0.6 s dramatically reduces RMS.
    const offsetInput = within(panel).getByRole('spinbutton', { name: /Manual log time offset/i }) as HTMLInputElement;
    fireEvent.change(offsetInput, { target: { value: '0.6' } });
    await waitFor(() => {
      const alignedRms = parseMeters(panel.querySelector('[data-metric="posRms"]')?.textContent);
      expect(alignedRms).toBeLessThan(0.08);
    });
    expect(panel.querySelector('[data-metric="appliedOffsetS"]')?.textContent).toContain('+0.60 s');

    // Reset offset to 0, then toggle Auto-align ON -> recovers ~+0.60 s automatically.
    fireEvent.click(within(panel).getByRole('button', { name: /Reset offset to 0 s/i }));
    await waitFor(() => expect(parseMeters(panel.querySelector('[data-metric="posRms"]')?.textContent)).toBeGreaterThan(0.5));

    const autoSwitch = within(panel).getByRole('switch', { name: /Auto-align time/i });
    fireEvent.click(autoSwitch);
    await waitFor(() => {
      expect(panel.querySelector('[data-section="alignment"]')?.textContent).toContain('Auto applied');
      expect(parseMeters(panel.querySelector('[data-metric="posRms"]')?.textContent)).toBeLessThan(0.08);
    });
  });

  it('keeps comparison temporary: never adds compare-only log to robots or collisions, and restores state on close', async () => {
    const { App } = await import('../src/App');
    render(<App />);

    // Load two colliding routes (0001 × 0002 -> 1 conflict).
    fireEvent.drop(window, {
      dataTransfer: {
        files: [
          readFileAsUpload(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto'),
          readFileAsUpload(resolve(SAMPLES, 'ghostauto/stop_and_score.ghostauto'), 'stop_and_score.ghostauto'),
        ],
      },
    });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));
    expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument();
    expect(screen.getByText('1', { selector: '.conflict-count' })).toBeInTheDocument();

    // Select robot 0002, scrub playback to 1.2 s, and return to Checks tab.
    fireEvent.click(screen.getByText('0002', { selector: '.robot-name' }));
    const timelineSlider = screen.getByRole('slider', { name: 'Playback position' }) as HTMLInputElement;
    fireEvent.change(timelineSlider, { target: { value: '1.2' } });
    expect(Number(timelineSlider.value)).toBeCloseTo(1.2, 2);
    fireEvent.click(screen.getByRole('button', { name: /^Checks/i }));

    // Enter Compare and load a compare-only WPILOG overlapping both robots.
    const planTraj = parsePathFile(
      readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8'),
      'straight_run.ghostauto',
    );
    const compareLog = buildWpilogFromTrajectory(planTraj);
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/i }));
    const compareInput = document.querySelector<HTMLInputElement>('input[data-compare-log-input="true"]')!;
    fireEvent.change(compareInput, { target: { files: [new File([compareLog], 'temp-run.wpilog')] } });
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 5000 });
    fireEvent.click(document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeNull(), { timeout: 5000 });

    const panel = await screen.findByRole('region', { name: 'Plan vs. Log' });
    expect(panel).toBeInTheDocument();

    // Session robots stay strictly at 2 (never 3!) and status bar still says 1 issue.
    expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2);
    expect(document.querySelector('.workspace-status')?.textContent).toContain('2');

    // Close comparison via PlanVsLogPanel's close button.
    fireEvent.click(within(panel).getByRole('button', { name: 'Close comparison panel' }));
    expect(screen.queryByRole('region', { name: 'Plan vs. Log' })).toBeNull();

    // Checks tab, conflict set (1 conflict: 0001 × 0002), selected robot (0002), and playhead (1.2 s) are all unchanged.
    expect(screen.getByRole('button', { name: /^Checks/i })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument();
    expect(screen.getByText('1', { selector: '.conflict-count' })).toBeInTheDocument();
    expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2);
    const selectedRow = document.querySelector('.robot-library-row.is-selected');
    expect(selectedRow?.textContent).toContain('0002');
    expect(Number((screen.getByRole('slider', { name: 'Playback position' }) as HTMLInputElement).value)).toBeCloseTo(1.2, 2);

    // Also verify opening Compare from Robot details tab returns to Robot details tab on close.
    fireEvent.click(screen.getByRole('button', { name: /^Robot$/i }));
    expect(screen.getByRole('button', { name: /^Robot$/i })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/i }));
    const panelAgain = await screen.findByRole('region', { name: 'Plan vs. Log' });
    fireEvent.click(within(panelAgain).getByRole('button', { name: 'Close comparison panel' }));
    expect(screen.getByRole('button', { name: /^Robot$/i })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2);
  });

  it('switches comparison UI cleanly between English and Chinese and propagates colorblind + lengthUnit', async () => {
    localStorage.setItem('pb.lang', 'zh');
    localStorage.setItem('pb.lengthUnit', 'in');
    localStorage.setItem('pb.colorblind', '1');
    const { App } = await import('../src/App');
    render(<App />);

    const planTraj = parsePathFile(
      readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8'),
      'straight_run.ghostauto',
    );
    fireEvent.drop(window, {
      dataTransfer: {
        files: [readFileAsUpload(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto')],
      },
    });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

    // Chinese entry tab & selector chrome.
    const tab = screen.getByRole('button', { name: '日志对照' });
    fireEvent.click(tab);
    expect(screen.getByText('规划轨迹')).toBeInTheDocument();
    expect(screen.getByText('实跑日志')).toBeInTheDocument();

    const compareLog = buildWpilogFromTrajectory(planTraj, { bump: { planTimeS: 1.0, dyM: 0.3 } });
    const compareInput = document.querySelector<HTMLInputElement>('input[data-compare-log-input="true"]')!;
    fireEvent.change(compareInput, { target: { files: [new File([compareLog], 'zh-run.wpilog')] } });
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeTruthy(), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 5000 });
    fireEvent.click(document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.wpilog-dialog')).toBeNull(), { timeout: 5000 });

    const panel = await screen.findByRole('region', { name: '规划 vs 实跑日志' });
    expect(panel).toHaveAttribute('data-colorblind', 'true');
    expect(panel.querySelector('[data-section="duration"]')?.textContent).toContain('时长分解');
    expect(panel.querySelector('[data-section="alignment"]')?.textContent).toContain('时间对齐');
    expect(panel.querySelector('[data-section="chart"]')?.textContent).toContain('误差曲线');
    // lengthUnit = 'in' propagated to position error stats.
    expect(panel.querySelector('[data-metric="posMax"] .pvl-stat-value')?.textContent).toMatch(/\d+\.\d+\s*in$/);
    // Caveats are localized in Chinese.
    expect(panel.querySelector('[data-section="caveats"]')?.textContent).toContain('规划时长仅为模型预览估算');

    // Switch live in Preferences from Chinese to English and verify panel updates immediately.
    fireEvent.click(screen.getByRole('button', { name: '偏好设置' }));
    const prefsDialog = await screen.findByRole('dialog');
    const langTrigger = prefsDialog.querySelector('.language-picker-trigger') as HTMLButtonElement;
    fireEvent.click(langTrigger);
    const enOption = document.querySelector('.language-picker-popover [role="option"][data-value="en"]') as HTMLButtonElement;
    expect(enOption).toBeTruthy();
    fireEvent.click(enOption);
    fireEvent.click(within(prefsDialog).getByRole('button', { name: '保存' }));

    const enPanel = await screen.findByRole('region', { name: 'Plan vs. Log' });
    expect(enPanel.querySelector('[data-section="duration"]')?.textContent).toContain('Duration breakdown');
    expect(enPanel.querySelector('[data-section="alignment"]')?.textContent).toContain('Time alignment');
    expect(enPanel.querySelector('[data-section="chart"]')?.textContent).toContain('Error curve');
  });
});
