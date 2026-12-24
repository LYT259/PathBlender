/**
 * The hosted website is a viewer build: it must not write session files.
 * Hiding the menu item alone was not enough — the web Ctrl/Cmd+S accelerator
 * kept calling saveSession, so pathblender.pages.dev downloaded a .pb with no
 * button anywhere. Found 2026-10-06 while rewriting scripts/viewer-check.mjs
 * (the old harness could not run, so nothing guarded this) and confirmed
 * against the live site: two files imported, Meta+S, `session-2026-10-06.pb`
 * came back. These two cases pin both directions: the full build still saves,
 * the viewer build refuses, whichever key combination is used.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

const mode = vi.hoisted(() => ({ viewerOnly: false }));
const saveText = vi.hoisted(() => vi.fn().mockResolvedValue(true));

vi.mock('../src/viewer', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>('../src/viewer')),
  get VIEWER_ONLY() { return mode.viewerOnly; },
}));
vi.mock('../src/download', () => ({
  saveText,
  saveBytes: vi.fn().mockResolvedValue(true),
  copyText: vi.fn().mockResolvedValue(true),
}));

const sample = readFileSync(resolve(__dirname, '../../../samples/ghostauto/straight_run.ghostauto'), 'utf8');

/** Drop one real sample in through the window drop target, as a user would. */
async function loadRobot() {
  render(<App />);
  fireEvent.drop(window, { dataTransfer: { files: [new File([sample], 'straight_run.ghostauto')] } });
  await screen.findByText('0001', { selector: '.robot-name' });
}

beforeEach(() => {
  localStorage.clear();
  saveText.mockClear();
  mode.viewerOnly = false;
});

describe('viewer build session gate', () => {
  it('writes a session file from the keyboard on the full build', async () => {
    await loadRobot();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    expect(saveText.mock.calls[0]![0]).toMatch(/^session-\d{4}-\d{2}-\d{2}\.pb$/);
  });

  it('refuses to write one on the website build, by any accelerator', async () => {
    mode.viewerOnly = true;
    await loadRobot();
    // The session is really there (the import path is not gated) — only the
    // save door is closed.
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    await waitFor(() => expect(screen.getByText('0001', { selector: '.robot-name' })).toBeInTheDocument());
    expect(saveText).not.toHaveBeenCalled();
    // Only the write door closed: the site shares every import channel with
    // the app, whole-folder import included (2026-10-06).
    expect(document.querySelector('.import-folder-action')).not.toBeNull();
    expect(document.querySelector('input[webkitdirectory]')).not.toBeNull();
  });

  it('offers File ▸ Open saved session on the website build and loads a .pb without opening write doors (#440)', async () => {
    mode.viewerOnly = true;
    render(<App />);

    fireEvent.click(screen.getByText('File', { selector: '.menu-top' }));
    expect(screen.getByText('Open saved session', { selector: '.menu-item-label' })).toBeInTheDocument();
    for (const label of ['Save session', 'Export Solution Package…', 'Export GIF…', 'Share nearby (Bluetooth)']) {
      expect(screen.queryByText(label, { selector: '.menu-item-label' })).toBeNull();
    }

    const sessionInput = document.querySelector<HTMLInputElement>('input[accept=".pb,.ghpb.json"]');
    expect(sessionInput).not.toBeNull();
    const clickSpy = vi.spyOn(sessionInput!, 'click').mockImplementation(() => {});

    fireEvent.click(screen.getByText('Open saved session', { selector: '.menu-item-label' }));
    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
    clickSpy.mockRestore();

    const sessionText = JSON.stringify({
      app: 'pathblender',
      version: 1,
      fieldId: 'rebuilt-2026',
      robots: [
        {
          name: 'MenuSessionRoute',
          teamNumber: '4242',
          teamName: '',
          source: 'pathplanner-path',
          alliance: 'blue',
          startDelayS: 0,
          color: '#C5A16A',
          visible: true,
          geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
          geometrySource: 'file',
          moduleLocations: [],
          events: [],
          samples: [
            { t: 0, x: 1, y: 1, heading: 0, vx: 0, vy: 0, omega: 0 },
            { t: 2, x: 3, y: 1, heading: 0, vx: 0, vy: 0, omega: 0 },
          ],
        },
      ],
    });
    fireEvent.change(sessionInput!, {
      target: { files: [new File([sessionText], 'viewer-menu-session.pb', { type: 'application/json' })] },
    });

    await screen.findByText('4242', { selector: '.robot-name' });
    expect(document.querySelector('.welcome-open-session')).toBeNull();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(saveText).not.toHaveBeenCalled();
  });
});
