/**
 * #461 regression suite: desktop native "Import files" dialog extension filter
 * must include Choreo `.chor` alongside the existing formats while keeping
 * saved sessions on their dedicated entry and preserving viewer-only limits.
 *
 * Also verifies the full desktop `pb-open-files` bridge for `.chor` / `.CHOR`
 * / `.Chor`:
 * - standalone import (welcome screen & onto an existing robot)
 * - same-batch import with default-geometry and file-geometry trajectories
 * - corrupt / non-profile `.chor` files ("selectable !== silently applied")
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'react';
import { ThemeProvider } from '../src/theme';
import { en } from '../src/i18n/en';
import { buildMenuSpec, type MenuContext } from '../src/menu-spec';

const native = vi.hoisted(() => ({
  invoke: vi.fn((_c: string, ..._a: unknown[]) => Promise.resolve()),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));

const SAMPLES = resolve(__dirname, '../../../samples');
const LIB_RS = resolve(__dirname, '../../desktop/src-tauri/src/lib.rs');

function readSample(rel: string): string {
  return readFileSync(resolve(SAMPLES, rel), 'utf8');
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function dispatchOpenFiles(pairs: Array<[string, string]>): void {
  window.dispatchEvent(new CustomEvent('pb-open-files', { detail: pairs }));
}

function parseImportDialogExtensions(rustSource: string): string[] {
  const constMatch = rustSource.match(
    /const\s+IMPORT_FILE_FILTER_EXTENSIONS\s*:[^=]+=\s*&?\[([\s\S]*?)\];/,
  );
  const filterMatch = rustSource.match(
    /\.add_filter\(\s*"Autonomous paths & sessions",\s*&\[([\s\S]*?)\]\s*,?\s*\)/,
  );
  const raw = constMatch?.[1] ?? filterMatch?.[1];
  if (!raw) return [];
  return [...raw.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

let App: ComponentType;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
  localStorage.setItem('pb.lengthUnit', 'm');
  native.invoke.mockClear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: native.invoke };
  ({ App } = await import('../src/App'));
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.resetModules();
});

function renderDesktopApp() {
  return render(
    <ThemeProvider>
      <App />
    </ThemeProvider>,
  );
}

describe('#461 desktop native Import files filter contract', () => {
  it('includes chor and preserves traj, ghostauto, path, auto, wpilog, hoot, json without mixing in pb', () => {
    const rust = readFileSync(LIB_RS, 'utf8');
    const exts = parseImportDialogExtensions(rust);
    expect(exts).toContain('chor');
    for (const kept of ['traj', 'ghostauto', 'path', 'auto', 'wpilog', 'hoot', 'json']) {
      expect(exts, `missing ${kept}`).toContain(kept);
    }
    expect(exts).not.toContain('pb');
    expect(new Set(exts).size).toBe(exts.length);
  });

  it('keeps saved-session input scoped to .pb/.ghpb.json and viewer-only File menu limits intact', () => {
    renderDesktopApp();
    const sessionInput = document.querySelector<HTMLInputElement>(
      'input[type="file"][accept=".pb,.ghpb.json"]',
    );
    expect(sessionInput).not.toBeNull();

    const viewerCtx: MenuContext = {
      t: (key) => en[key],
      robotsCount: 1,
      hasSelection: true,
      selectedVisible: true,
      composerOpen: false,
      canUndo: false,
      canRedo: false,
      view3D: false,
      field3dAvailable: true,
      alliance: 'blue',
      fieldId: 'rebuilt-2026',
      fieldVariant: 'welded',
      andymarkAvailable: true,
      hasRenderedArt: true,
      fieldStyle: 'schematic',
      showHeatmap: false,
      playing: false,
      speed: 1,
      playbackRange: 'full',
      hasIssues: false,
      viewerOnly: true,
      isDesktop: false,
      hasExample: false,
    };
    const fileMenu = buildMenuSpec(viewerCtx).find((section) => section.label === 'File')!;
    const ids = fileMenu.items.map((entry) => entry.id ?? `role:${entry.role}`);
    expect(ids).toEqual(['import', 'import-folder', 'open-session', 'role:separator', 'clear']);
  });
});

describe('#461 desktop pb-open-files bridge for .chor profiles', () => {
  const chorText = readSample('choreo/choreo.chor');
  const v1TrajText = readSample('traj/v1_swerve.traj');
  const v3TrajText = readSample('traj/v3_swerve.traj');
  const pickupPathText = readSample('pathplanner/Pickup.path');

  it('applies .chor in the same batch as a default-geometry .traj (lowercase and uppercase .CHOR)', async () => {
    renderDesktopApp();
    dispatchOpenFiles([
      ['v1_swerve.traj', toBase64Utf8(v1TrajText)],
      ['ROBOT.CHOR', toBase64Utf8(chorText)],
    ]);

    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Robot', exact: true }));
    expect(screen.getByText('From file')).toBeInTheDocument();
    expect(screen.getAllByText('0.90 m')).toHaveLength(2);
    expect(screen.getByText('65 kg')).toBeInTheDocument();
  });

  it('does not overwrite embedded file geometry on v3 .traj, keeping .chor available in the inspector', async () => {
    renderDesktopApp();
    dispatchOpenFiles([
      ['v3_swerve.traj', toBase64Utf8(v3TrajText)],
      ['choreo.chor', toBase64Utf8(chorText)],
    ]);

    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Robot', exact: true }));
    expect(screen.getByText('From file')).toBeInTheDocument();
    // Embedded v3_swerve.traj bumper (0.8128 m → 0.81 m) is preserved until explicitly replaced.
    expect(screen.getAllByText('0.81 m')).toHaveLength(2);
    const picker = screen.getByRole('combobox', { name: 'Robot profile' });
    fireEvent.click(picker);
    const option = await screen.findByRole('option', { name: /choreo\.chor/ });
    fireEvent.click(option);
    await waitFor(() => expect(screen.getAllByText('0.90 m')).toHaveLength(2));
  });

  it('imports standalone .Chor onto an existing robot as a selectable profile without silently applying it', async () => {
    renderDesktopApp();
    dispatchOpenFiles([['v1_swerve.traj', toBase64Utf8(v1TrajText)]]);
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

    dispatchOpenFiles([['Team254.Chor', toBase64Utf8(chorText)]]);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Robot profile' })).toBeInTheDocument());
    // Selectable does not mean already applied: v1_swerve.traj still reports default geometry.
    expect(screen.getByText('Not imported')).toBeInTheDocument();
    expect(screen.queryByText('65 kg')).not.toBeInTheDocument();

    const picker = screen.getByRole('combobox', { name: 'Robot profile' });
    fireEvent.click(picker);
    const option = await screen.findByRole('option', { name: /Team254\.Chor/ });
    fireEvent.click(option);

    await waitFor(() => expect(screen.getByText('From file')).toBeInTheDocument());
    expect(screen.getAllByText('0.90 m')).toHaveLength(2);
    expect(screen.getByText('65 kg')).toBeInTheDocument();
  });

  it('queues standalone .chor imported before any route and applies it to the next default-geometry route', async () => {
    renderDesktopApp();
    dispatchOpenFiles([['choreo.chor', toBase64Utf8(chorText)]]);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/0 route|0.*1/i));
    expect(document.querySelectorAll('.robot-library-row')).toHaveLength(0);

    dispatchOpenFiles([['Pickup.path', toBase64Utf8(pickupPathText)]]);
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
    expect(document.querySelector('.robot-library-row')).not.toHaveClass('needs-settings');
    fireEvent.click(screen.getByRole('button', { name: 'Robot', exact: true }));
    expect(screen.getByText('From file')).toBeInTheDocument();
    expect(screen.getByText('65 kg')).toBeInTheDocument();
  });

  it('rejects corrupt or non-profile .chor files honestly without applying them', async () => {
    renderDesktopApp();
    dispatchOpenFiles([
      ['Pickup.path', toBase64Utf8(pickupPathText)],
      ['broken.CHOR', toBase64Utf8('{"type":"Swerve","config":')],
      ['empty.chor', toBase64Utf8('{"name":"empty","config":{}}')],
    ]);

    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
    // Valid .path still imports, but keeps default geometry (neither bad .chor applied).
    expect(document.querySelector('.robot-library-row')).toHaveClass('needs-settings');
    expect(screen.getAllByText(/broken\.CHOR/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/empty\.chor/).length).toBeGreaterThan(0);
    expect(screen.getByText(/not valid JSON/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Robot', exact: true }));
    expect(screen.getByText('Not imported')).toBeInTheDocument();
  });

  it('keeps existing formats (.ghostauto, .path + .auto, settings.json) working through pb-open-files', async () => {
    const ghostText = readSample('ghostauto/straight_run.ghostauto');
    const scorePathText = readSample('pathplanner/Score.path');
    const autoText = readSample('pathplanner/Example Auto.auto');
    const settingsText = JSON.stringify({
      robotConfig: { robotWidth: 0.84, robotLength: 0.98, robotMass: 58, robotMOI: 4.9 },
    });
    renderDesktopApp();
    dispatchOpenFiles([
      ['straight_run.ghostauto', toBase64Utf8(ghostText)],
      ['Pickup.path', toBase64Utf8(pickupPathText)],
      ['Score.path', toBase64Utf8(scorePathText)],
      ['Example Auto.auto', toBase64Utf8(autoText)],
      ['settings.json', toBase64Utf8(settingsText)],
    ]);

    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(4));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
