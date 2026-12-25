/**
 * Issues #430 & #431: UI wiring for check conditions (toleranceS + fieldVariant)
 * across manual save, autosave (immediate/debounced/beforeunload), solution
 * package export, .pb/autosave restore with legacy vs fallback notices, and
 * active PathPlanner .auto timing warnings round-trip.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deserializeSession, makeSession, parsePathFile, serializeSession, type SessionTrajectory } from '@pathblender/core';
import { inflateEntry, readZipDirectory } from '../src/zip';

const saveText = vi.fn();
const saveBytes = vi.fn(async () => true);

vi.mock('../src/download', () => ({
  saveText: (...args: unknown[]) => saveText(...args),
  saveBytes: (...args: unknown[]) => saveBytes(...args),
  copyText: vi.fn(),
}));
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

const samples = resolve(__dirname, '../../../samples');

function sampleFile(rel: string, name = rel.split('/').at(-1)!): File {
  return new File([readFileSync(resolve(samples, rel), 'utf8')], name, { type: 'application/json' });
}

function stubFastExportApis() {
  const OriginalImage = globalThis.Image;
  class FastImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onerror?.());
    }
  }
  vi.stubGlobal('Image', FastImage);
  const toBlobSpy = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
    cb(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }));
  });
  return () => {
    toBlobSpy.mockRestore();
    vi.stubGlobal('Image', OriginalImage);
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
  saveText.mockClear();
  saveBytes.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('check conditions round-trip & restore notices (#430)', () => {
  it('saves toleranceS and fieldVariant in manual .pb save and restores them in a fresh session without fallback notice', async () => {
    const { App } = await import('../src/App');
    const first = render(<App />);

    // Reproduce #430: straight_run + stop_and_score with 3 s start delay on first route and ±0.5 s tolerance.
    const a = makeSession(parsePathFile(readFileSync(resolve(samples, 'ghostauto/straight_run.ghostauto'), 'utf8'), 'straight_run.ghostauto'), 0);
    const b = makeSession(parsePathFile(readFileSync(resolve(samples, 'ghostauto/stop_and_score.ghostauto'), 'utf8'), 'stop_and_score.ghostauto'), 1);
    a.startDelayS = 3;
    const seedPb = new File([serializeSession([a, b], 'rebuilt-2026', undefined, { checkConditions: { toleranceS: 0, fieldVariant: 'welded' } })], 'seed.pb');

    fireEvent.drop(window, { dataTransfer: { files: [seedPb] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));
    // At ±0.0 s with 3 s delay, no collision exists.
    expect(screen.queryByText('0001 × 0002', { selector: '.conflict-pair' })).toBeNull();

    // Set tolerance to ±0.5 s and field variant to AndyMark.
    const slider = screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'AndyMark' }));

    await waitFor(() => expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'AndyMark' })).toHaveAttribute('aria-pressed', 'true');

    // Save .pb via Cmd+S.
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    await waitFor(() => expect(saveText).toHaveBeenCalled());
    const savedText = saveText.mock.calls.at(-1)![2] as string;
    const parsed = JSON.parse(savedText) as { checks?: { toleranceS: number; fieldVariant: string } };
    expect(parsed.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark' });

    first.unmount();
    localStorage.clear();
    localStorage.setItem('pb.lang', 'en');

    // Open saved .pb in a fresh context.
    const second = render(<App />);
    fireEvent.drop(window, { dataTransfer: { files: [new File([savedText], 'saved.pb')] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

    const restoredSlider = screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement;
    expect(Number(restoredSlider.value)).toBeCloseTo(0.5, 5);
    expect(screen.getByRole('button', { name: 'AndyMark' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument();
    expect(second.container.querySelector('[data-check-restore]')).toBeNull();
  });

  it('persists toleranceS and fieldVariant immediately to autosave and restores them on relaunch', async () => {
    const { App } = await import('../src/App');
    const first = render(<App />);

    fireEvent.drop(window, { dataTransfer: { files: [sampleFile('ghostauto/straight_run.ghostauto'), sampleFile('ghostauto/stop_and_score.ghostauto')] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

    const slider = screen.getByRole('slider', { name: /Tolerance check/i });
    fireEvent.change(slider, { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'AndyMark' }));

    // Immediate autosave effect must write checks without waiting for 600ms debounce.
    await waitFor(() => {
      const raw = localStorage.getItem('pb.autosave.v1');
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw!) as { checks?: { toleranceS: number; fieldVariant: string } };
      expect(parsed.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark' });
    });

    // Also verify beforeunload flush preserves checkConditions.
    fireEvent(window, new Event('beforeunload'));
    const afterUnload = JSON.parse(localStorage.getItem('pb.autosave.v1')!) as { checks?: { toleranceS: number; fieldVariant: string } };
    expect(afterUnload.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark' });

    first.unmount();

    // Fresh mount restores toleranceS=0.5 and AndyMark from autosave without restore notice.
    const second = render(<App />);
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));
    expect(Number((screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement).value)).toBeCloseTo(0.5, 5);
    expect(screen.getByRole('button', { name: 'AndyMark' })).toHaveAttribute('aria-pressed', 'true');
    expect(second.container.querySelector('[data-check-restore]')).toBeNull();
  });

  it('embeds checkConditions into both full and per-team .pb files in exported solution packages', async () => {
    const restoreExport = stubFastExportApis();
    try {
      const { App } = await import('../src/App');
      render(<App />);

      fireEvent.drop(window, { dataTransfer: { files: [sampleFile('ghostauto/straight_run.ghostauto'), sampleFile('ghostauto/stop_and_score.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      fireEvent.change(screen.getByRole('slider', { name: /Tolerance check/i }), { target: { value: '0.5' } });
      fireEvent.click(screen.getByRole('button', { name: 'AndyMark' }));

      // Trigger File ▸ Export Solution Package… via the DOM menubar.
      fireEvent.click(screen.getByRole('button', { name: 'File' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Export Solution Package/i }));

      await waitFor(() => expect(saveBytes).toHaveBeenCalled(), { timeout: 5000 });
      const zipBytes = saveBytes.mock.calls.at(-1)![2] as Uint8Array;
      const dir = readZipDirectory(zipBytes);
      const fullEntry = dir.find((e) => e.name === '完整方案.pb')!;
      const teamEntries = dir.filter((e) => e.name.startsWith('各队方案/') && e.name.endsWith('.pb'));
      expect(fullEntry).toBeDefined();
      expect(teamEntries).toHaveLength(2);

      const fullRestored = deserializeSession(new TextDecoder().decode(await inflateEntry(fullEntry)));
      expect(fullRestored.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });

      for (const teamEntry of teamEntries) {
        const teamRestored = deserializeSession(new TextDecoder().decode(await inflateEntry(teamEntry)));
        expect(teamRestored.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });
      }
    } finally {
      restoreExport();
    }
  });

  it('distinguishes legacy checks-missing from corrupt fallback with clear dismissible i18n notices', async () => {
    const { App } = await import('../src/App');
    const { container } = render(<App />);

    const a = makeSession(parsePathFile(readFileSync(resolve(samples, 'ghostauto/straight_run.ghostauto'), 'utf8'), 'straight_run.ghostauto'), 0);
    const b = makeSession(parsePathFile(readFileSync(resolve(samples, 'ghostauto/stop_and_score.ghostauto'), 'utf8'), 'stop_and_score.ghostauto'), 1);

    // First import with non-default conditions so we also prove opening a legacy file resets them.
    fireEvent.drop(window, { dataTransfer: { files: [sampleFile('ghostauto/straight_run.ghostauto'), sampleFile('ghostauto/stop_and_score.ghostauto')] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));
    fireEvent.change(screen.getByRole('slider', { name: /Tolerance check/i }), { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'AndyMark' }));

    // 1. Legacy .pb (no `checks` key at all -> checks-missing).
    const legacyText = serializeSession([a, b], 'rebuilt-2026');
    fireEvent.drop(window, { dataTransfer: { files: [new File([legacyText], 'legacy.pb')] } });
    await waitFor(() => expect(container.querySelector('[data-check-restore="legacy"]')).not.toBeNull());
    const legacyTextContent = container.querySelector('[data-check-restore="legacy"]')!.textContent!;
    expect(Number((screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement).value)).toBeCloseTo(0, 5);
    expect(screen.getByRole('button', { name: 'Welded' })).toHaveAttribute('aria-pressed', 'true');

    // Dismiss clears the notice.
    fireEvent.click(within(container.querySelector('[data-check-restore="legacy"]') as HTMLElement).getByRole('button', { name: /Dismiss/i }));
    expect(container.querySelector('[data-check-restore]')).toBeNull();

    // 2. Corrupt .pb (invalid tolerance + invalid variant -> fallback notice, distinct from legacy).
    const corruptObj = JSON.parse(legacyText) as Record<string, unknown>;
    corruptObj.checks = { toleranceS: -5, fieldVariant: 'broken' };
    fireEvent.drop(window, { dataTransfer: { files: [new File([JSON.stringify(corruptObj)], 'corrupt.pb')] } });
    await waitFor(() => expect(container.querySelector('[data-check-restore="fallback"]')).not.toBeNull());
    const fallbackTextContent = container.querySelector('[data-check-restore="fallback"]')!.textContent!;
    expect(fallbackTextContent).not.toBe(legacyTextContent);
    expect(Number((screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement).value)).toBeCloseTo(0, 5);
    expect(screen.getByRole('button', { name: 'Welded' })).toHaveAttribute('aria-pressed', 'true');

    // 3. Incompatible field variant on a Welded-only season (chargedup-2023 + andymark) keeps valid tolerance 0.4 and falls back to Welded.
    const incompatible = JSON.parse(serializeSession([a, b], 'chargedup-2023')) as Record<string, unknown>;
    incompatible.checks = { toleranceS: 0.4, fieldVariant: 'andymark' };
    fireEvent.drop(window, { dataTransfer: { files: [new File([JSON.stringify(incompatible)], 'incompat.pb')] } });
    await waitFor(() => {
      const note = container.querySelector('[data-check-restore="fallback"]');
      expect(note?.textContent).toContain('0.4');
      expect(note?.textContent).toContain('Welded');
    });
    expect(Number((screen.getByRole('slider', { name: /Tolerance check/i }) as HTMLInputElement).value)).toBeCloseTo(0.4, 5);
  });

  it('shows legacy restore notice when mounting from a legacy autosave lacking checks', async () => {
    const a = makeSession(parsePathFile(readFileSync(resolve(samples, 'ghostauto/straight_run.ghostauto'), 'utf8'), 'straight_run.ghostauto'), 0);
    localStorage.setItem('pb.autosave.v1', serializeSession([a], 'rebuilt-2026'));

    const { App } = await import('../src/App');
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector('[data-check-restore="legacy"]')).not.toBeNull());
  });
});

describe('active PathPlanner .auto timing warnings round-trip (#431)', () => {
  it('preserves active .auto named-command warning and Real-config timing badge across .pb save/reopen and autosave reload', async () => {
    const { App } = await import('../src/App');
    const first = render(<App />);

    const ppFiles = [
      sampleFile('pathplanner/reference/Example Auto.auto'),
      sampleFile('pathplanner/reference/Pickup.path'),
      sampleFile('pathplanner/reference/Score.path'),
      sampleFile('pathplanner/reference/settings.json'),
    ];
    fireEvent.drop(window, { dataTransfer: { files: ppFiles } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row').length).toBeGreaterThanOrEqual(1));

    // Select the PP Auto entry (labeled with PP Auto).
    const ppAutoRow = [...document.querySelectorAll('.robot-library-row')].find((row) => row.textContent?.includes('PP Auto'))!;
    expect(ppAutoRow).toBeDefined();
    fireEvent.click(ppAutoRow.querySelector('.robot-library-select')!);

    await waitFor(() => expect(screen.getByText('Real-config timing')).toBeInTheDocument());
    const warningsBefore = [...document.querySelectorAll('.robot-inspector-warnings li')].map((li) => li.textContent ?? '');
    expect(warningsBefore.some((w) => /named command|unknown/i.test(w))).toBe(true);

    // Save .pb and capture text.
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    await waitFor(() => expect(saveText).toHaveBeenCalled());
    const savedText = saveText.mock.calls.at(-1)![2] as string;

    // 1. Autosave reload check before clearing localStorage.
    first.unmount();
    const fromAutosave = render(<App />);
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row').length).toBeGreaterThanOrEqual(1));
    const autoRowAfterReload = [...document.querySelectorAll('.robot-library-row')].find((row) => row.textContent?.includes('PP Auto'))!;
    fireEvent.click(autoRowAfterReload.querySelector('.robot-library-select')!);
    await waitFor(() => expect(screen.getByText('Real-config timing')).toBeInTheDocument());
    const warningsAfterReload = [...document.querySelectorAll('.robot-inspector-warnings li')].map((li) => li.textContent ?? '');
    expect(warningsAfterReload).toEqual(warningsBefore);
    fromAutosave.unmount();

    // 2. Fresh context .pb reopen check.
    localStorage.clear();
    localStorage.setItem('pb.lang', 'en');
    render(<App />);
    fireEvent.drop(window, { dataTransfer: { files: [new File([savedText], 'pp-auto.pb')] } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row').length).toBeGreaterThanOrEqual(1));
    const autoRowAfterPb = [...document.querySelectorAll('.robot-library-row')].find((row) => row.textContent?.includes('PP Auto'))!;
    fireEvent.click(autoRowAfterPb.querySelector('.robot-library-select')!);
    await waitFor(() => expect(screen.getByText('Real-config timing')).toBeInTheDocument());
    const warningsAfterPb = [...document.querySelectorAll('.robot-inspector-warnings li')].map((li) => li.textContent ?? '');
    expect(warningsAfterPb).toEqual(warningsBefore);
  });
});
