/**
 * Issues #432 & #437: App + solution-package wiring to createImportOriginalsStore().
 * Verifies byte-exact per-team original isolation across:
 * - loose same-name files (forward & reversed order)
 * - folder imports with alliance dialog confirm & cancel
 * - .pb restored teams never borrowing in-memory originals from newly imported teams
 * - post-hoc settings.json replacement & slot removal / clearAll
 * - WPILOG import & cancel
 * - HOOT desktop import -> addHootConversions -> WPILOG confirm -> original .hoot exported (#437)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GEOMETRY, HOOT_COMPLIANCY_OFFSET, type SessionTrajectory, type Trajectory } from '@pathblender/core';
import { inflateEntry, readZipDirectory } from '../src/zip';

const saveBytes = vi.fn(async () => true);
const saveText = vi.fn();
const hootStatusMock = vi.fn();
const hootConvertMock = vi.fn();

vi.mock('../src/download', () => ({
  saveText: (...args: unknown[]) => saveText(...args),
  saveBytes: (...args: unknown[]) => saveBytes(...args),
  copyText: vi.fn(),
}));
vi.mock('../src/components/FieldCanvas', async () => {
  const { forwardRef } = await import('react');
  return { FieldCanvas: forwardRef((_props: { robots: SessionTrajectory[] }, _ref) => <div data-testid="field-2d" />) };
});
vi.mock('../src/components/FieldCanvas3D', async () => {
  const { forwardRef } = await import('react');
  return { FieldCanvas3D: forwardRef((_props: { robots: SessionTrajectory[] }, _ref) => <div data-testid="field-3d" />) };
});
vi.mock('../src/hoot/client', () => ({
  hootStatus: (...args: unknown[]) => hootStatusMock(...args),
  hootAcceptEula: vi.fn(),
  hootDownloadOwlet: vi.fn(),
  hootConvert: (...args: unknown[]) => hootConvertMock(...args),
  hootErrorCode: () => null,
}));

// Lightweight controllable WPILOG dialog mock so tests exercise App's real
// finishWpilogImport + batch binding + cancel without spinning a Web Worker.
vi.mock('../src/wpilog/WpilogImportDialog', () => ({
  WpilogImportDialog: ({ files, onDone, onCancel }: {
    files: Array<{ file: File; relPath: string }>;
    onDone: (res: { routes: Array<{ relPath: string; trajectory: Trajectory }>; failures: [] }) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="mock-wpilog-dialog">
      <span>{files.map((f) => f.relPath).join(',')}</span>
      <button
        type="button"
        onClick={() => onDone({
          routes: files.map((f, idx) => ({
            relPath: f.relPath,
            trajectory: {
              id: `wpilog-traj-${idx}`,
              name: f.relPath,
              teamName: `LogTeam${idx + 1}`,
              teamNumber: String(9001 + idx),
              source: 'wpilog',
              alliance: 'blue',
              durationS: 2,
              samples: [
                { t: 0, x: 2, y: 2, heading: 0, vx: 1, vy: 0, omega: 0 },
                { t: 2, x: 4, y: 2, heading: 0, vx: 1, vy: 0, omega: 0 },
              ],
              geometry: DEFAULT_GEOMETRY,
              geometrySource: 'default',
              moduleLocations: [],
              events: [],
              warnings: [],
              timingSource: 'logged',
            },
          })),
          failures: [],
        })}
      >
        Confirm WPILOG
      </button>
      <button type="button" onClick={onCancel}>Cancel WPILOG</button>
    </div>
  ),
}));

const samples = resolve(__dirname, '../../../samples');
const straightBytes = readFileSync(resolve(samples, 'ghostauto/straight_run.ghostauto'));
const stopBytes = readFileSync(resolve(samples, 'ghostauto/stop_and_score.ghostauto'));
const ppPathBytes = readFileSync(resolve(samples, 'pathplanner/reference/Pickup.path'));
const settingsBytesA = readFileSync(resolve(samples, 'pathplanner/reference/settings.json'));
const settingsBytesB = Buffer.from(
  JSON.stringify({ ...JSON.parse(settingsBytesA.toString('utf8')), robotWidth: 0.92, robotLength: 0.94 }),
  'utf8',
);

function stubFastImages() {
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

function fileWithRelPath(bytes: Uint8Array, name: string, relPath?: string): File {
  const f = new File([bytes], name);
  if (relPath) Object.defineProperty(f, 'webkitRelativePath', { value: relPath });
  return f;
}

async function exportZipFromMenubar() {
  saveBytes.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'File' }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Export Solution Package/i }));
  await waitFor(() => expect(saveBytes).toHaveBeenCalled(), { timeout: 5000 });
  const zipBytes = saveBytes.mock.calls.at(-1)![2] as Uint8Array;
  return readZipDirectory(zipBytes);
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
  saveBytes.mockClear();
  saveText.mockClear();
  hootStatusMock.mockReset();
  hootConvertMock.mockReset();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('import originals strict ownership wiring (#432/#437)', () => {
  it('isolates same-name loose Center.ghostauto bytes in forward and reversed order', async () => {
    const restoreImages = stubFastImages();
    try {
      const { App } = await import('../src/App');

      // Forward order: straight_run first, stop_and_score second.
      const first = render(<App />);
      fireEvent.drop(window, { dataTransfer: { files: [new File([straightBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
      fireEvent.drop(window, { dataTransfer: { files: [new File([stopBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      const dirFwd = await exportZipFromMenubar();
      const t1Fwd = dirFwd.find((e) => e.name === '原始导入文件/0001/Center.ghostauto')!;
      const t2Fwd = dirFwd.find((e) => e.name === '原始导入文件/0002/Center.ghostauto')!;
      expect(t1Fwd).toBeDefined();
      expect(t2Fwd).toBeDefined();
      expect(Buffer.from(await inflateEntry(t1Fwd))).toEqual(straightBytes);
      expect(Buffer.from(await inflateEntry(t2Fwd))).toEqual(stopBytes);
      first.unmount();

      // Reversed order: stop_and_score first, straight_run second.
      localStorage.clear();
      localStorage.setItem('pb.lang', 'en');
      render(<App />);
      fireEvent.drop(window, { dataTransfer: { files: [new File([stopBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
      fireEvent.drop(window, { dataTransfer: { files: [new File([straightBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      const dirRev = await exportZipFromMenubar();
      // straight_run embeds Team 0001 (14,209 B) and stop_and_score embeds Team 0002 (16,668 B),
      // so in reversed import order each team still receives its own exact file bytes.
      const t1Rev = dirRev.find((e) => e.name === '原始导入文件/0001/Center.ghostauto')!;
      const t2Rev = dirRev.find((e) => e.name === '原始导入文件/0002/Center.ghostauto')!;
      expect(t1Rev).toBeDefined();
      expect(t2Rev).toBeDefined();
      expect(Buffer.from(await inflateEntry(t1Rev))).toEqual(straightBytes);
      expect(Buffer.from(await inflateEntry(t2Rev))).toEqual(stopBytes);
    } finally {
      restoreImages();
    }
  });

  it('handles folder alliance cancel without leaking and isolates repeated same-name folders', async () => {
    const restoreImages = stubFastImages();
    try {
      const { App } = await import('../src/App');
      render(<App />);

      // Drop folder A then Cancel alliance dialog.
      fireEvent.drop(window, {
        dataTransfer: { files: [fileWithRelPath(straightBytes, 'Center.ghostauto', 'TeamAuto/Center.ghostauto')] },
      });
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(document.querySelectorAll('.robot-library-row')).toHaveLength(0);

      // Drop folder B (stopBytes) with same folder+file path and Confirm.
      fireEvent.drop(window, {
        dataTransfer: { files: [fileWithRelPath(stopBytes, 'Center.ghostauto', 'TeamAuto/Center.ghostauto')] },
      });
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Import' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      // Drop folder C (straightBytes) with same folder+file path and Confirm.
      fireEvent.drop(window, {
        dataTransfer: { files: [fileWithRelPath(straightBytes, 'Center.ghostauto', 'TeamAuto/Center.ghostauto')] },
      });
      await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Import' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      const dir = await exportZipFromMenubar();
      const origEntries = dir.filter((e) => e.name.startsWith('原始导入文件/'));
      expect(origEntries).toHaveLength(2);
      const t1 = origEntries.find((e) => e.name.startsWith('原始导入文件/0001/'))!;
      const t2 = origEntries.find((e) => e.name.startsWith('原始导入文件/0002/'))!;
      expect(Buffer.from(await inflateEntry(t1))).toEqual(straightBytes);
      expect(Buffer.from(await inflateEntry(t2))).toEqual(stopBytes);
    } finally {
      restoreImages();
    }
  });

  it('prevents .pb-restored teams from borrowing newly imported same-name originals', async () => {
    const restoreImages = stubFastImages();
    try {
      const { App } = await import('../src/App');
      render(<App />);

      // Import Center.ghostauto (straightBytes), save .pb, then reopen that .pb.
      fireEvent.drop(window, { dataTransfer: { files: [new File([straightBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
      fireEvent.keyDown(window, { key: 's', metaKey: true });
      await waitFor(() => expect(saveText).toHaveBeenCalled());
      const savedPb = saveText.mock.calls.at(-1)![2] as string;

      fireEvent.drop(window, { dataTransfer: { files: [new File([savedPb], 'restored.pb')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      // Now import another Center.ghostauto (stopBytes) as team 2.
      fireEvent.drop(window, { dataTransfer: { files: [new File([stopBytes], 'Center.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      const dir = await exportZipFromMenubar();
      const team1Originals = dir.filter((e) => e.name.startsWith('原始导入文件/0001/'));
      const team2Originals = dir.filter((e) => e.name.startsWith('原始导入文件/0002/'));
      // Restored team 0001 must NOT borrow team 0002's Center.ghostauto.
      expect(team1Originals).toHaveLength(0);
      expect(team2Originals).toHaveLength(1);
      expect(Buffer.from(await inflateEntry(team2Originals[0]!))).toEqual(stopBytes);
    } finally {
      restoreImages();
    }
  });

  it('replaces post-hoc settings.json without duplicating and releases originals on slot removal', async () => {
    const restoreImages = stubFastImages();
    try {
      const { App } = await import('../src/App');
      render(<App />);

      fireEvent.drop(window, { dataTransfer: { files: [new File([ppPathBytes], 'Pickup.path'), new File([stopBytes], 'Second.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));

      // Upload post-hoc settings.json #1 via RobotList input.
      const settingsInput = document.querySelector<HTMLInputElement>('input[aria-label="Import settings.json"]')!;
      const uploadBtn = screen.getByRole('button', { name: /Import settings\.json/i });
      fireEvent.click(uploadBtn);
      fireEvent.change(settingsInput, { target: { files: [new File([settingsBytesA], 'settings.json')] } });
      await waitFor(() => expect(screen.queryByRole('button', { name: /Import settings\.json/i })).toBeNull());

      // Upload post-hoc settings.json #2 by triggering change again while settingsRobot is still targeted
      // (simulate replacing settings on the same slot).
      fireEvent.change(settingsInput, { target: { files: [new File([settingsBytesB], 'settings.json')] } });
      await waitFor(() => expect(document.querySelector('.toast')?.textContent).toMatch(/Robot profile applied/i));

      const dirBeforeRemove = await exportZipFromMenubar();
      const pickupEntry = dirBeforeRemove.find((e) => e.name.startsWith('原始导入文件/') && e.name.endsWith('/Pickup.path'))!;
      expect(pickupEntry).toBeDefined();
      const pickupDirPrefix = pickupEntry.name.slice(0, pickupEntry.name.lastIndexOf('/') + 1);
      const team1Settings = dirBeforeRemove.filter((e) => e.name.startsWith(pickupDirPrefix) && e.name.endsWith('settings.json'));
      expect(team1Settings).toHaveLength(1);
      expect(Buffer.from(await inflateEntry(team1Settings[0]!))).toEqual(settingsBytesB);

      // Remove selected slot (Pickup) via the robot card's context menu.
      const selectedRow = document.querySelector<HTMLElement>('.robot-library-row.is-selected')!;
      fireEvent.contextMenu(selectedRow);
      fireEvent.click(screen.getByRole('menuitem', { name: /Remove/i }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      const dirAfterRemove = await exportZipFromMenubar();
      expect(dirAfterRemove.filter((e) => e.name.startsWith(pickupDirPrefix))).toHaveLength(0);
      const remaining = dirAfterRemove.filter((e) => e.name.startsWith('原始导入文件/'));
      expect(remaining).toHaveLength(1);
      expect(Buffer.from(await inflateEntry(remaining[0]!))).toEqual(stopBytes);

      // Clear session (Back to home) and re-import straightBytes: only the new import exists.
      fireEvent.click(screen.getByRole('button', { name: 'Back to home' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(0));
      fireEvent.drop(window, { dataTransfer: { files: [new File([straightBytes], 'Second.ghostauto')] } });
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));
      const dirAfterClear = await exportZipFromMenubar();
      const postClear = dirAfterClear.filter((e) => e.name.startsWith('原始导入文件/'));
      expect(postClear).toHaveLength(1);
      expect(Buffer.from(await inflateEntry(postClear[0]!))).toEqual(straightBytes);
    } finally {
      restoreImages();
    }
  });

  it('exports original .wpilog bytes on confirm and drops them on cancel', async () => {
    const restoreImages = stubFastImages();
    try {
      const { App } = await import('../src/App');
      render(<App />);

      const logBytes1 = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 1, 2, 3, 4]);
      const logBytes2 = new Uint8Array([0x57, 0x50, 0x49, 0x4c, 0x4f, 0x47, 9, 8, 7, 6]);

      // Drop first log then Cancel.
      fireEvent.drop(window, { dataTransfer: { files: [new File([logBytes1], 'match.wpilog')] } });
      await screen.findByTestId('mock-wpilog-dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel WPILOG' }));
      await waitFor(() => expect(screen.queryByTestId('mock-wpilog-dialog')).toBeNull());

      // Drop second log with the SAME filename and Confirm.
      fireEvent.drop(window, { dataTransfer: { files: [new File([logBytes2], 'match.wpilog')] } });
      await screen.findByTestId('mock-wpilog-dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Confirm WPILOG' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      const dir = await exportZipFromMenubar();
      const origs = dir.filter((e) => e.name.startsWith('原始导入文件/9001/'));
      expect(origs).toHaveLength(1);
      expect(origs[0]!.name).toBe('原始导入文件/9001/match.wpilog');
      expect(new Uint8Array(await inflateEntry(origs[0]!))).toEqual(logBytes2);
    } finally {
      restoreImages();
    }
  });

  it('closes #437: desktop HOOT import calls addHootConversions and exports the original .hoot bytes', async () => {
    const restoreImages = stubFastImages();
    try {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        invoke: vi.fn(() => Promise.resolve()),
      };
      const hootBytes = new Uint8Array(HOOT_COMPLIANCY_OFFSET + 8);
      hootBytes[HOOT_COMPLIANCY_OFFSET] = 9;
      hootBytes[HOOT_COMPLIANCY_OFFSET + 1] = 0xde;
      hootBytes[HOOT_COMPLIANCY_OFFSET + 2] = 0xad;
      hootBytes[HOOT_COMPLIANCY_OFFSET + 3] = 0xbe;
      hootBytes[HOOT_COMPLIANCY_OFFSET + 4] = 0xef;

      hootStatusMock.mockResolvedValue({ eulaAccepted: true, downloaded: true, compliancy: 21 });
      hootConvertMock.mockResolvedValue({ wpilogBase64: btoa('WPILOG-CONVERTED') });

      const { App } = await import('../src/App');
      render(<App />);

      fireEvent.drop(window, { dataTransfer: { files: [fileWithRelPath(hootBytes, 'qual12.hoot', 'deploy/qual12.hoot')] } });
      await screen.findByTestId('mock-wpilog-dialog');
      expect(screen.getByTestId('mock-wpilog-dialog').textContent).toContain('deploy/qual12.wpilog');

      fireEvent.click(screen.getByRole('button', { name: 'Confirm WPILOG' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      // Trigger export via desktop native menu event `pb-menu-export-package` (no DOM menubar in desktop mode).
      saveBytes.mockClear();
      window.dispatchEvent(new Event('pb-menu-export-package'));
      await waitFor(() => expect(saveBytes).toHaveBeenCalled(), { timeout: 5000 });
      const dir = readZipDirectory(saveBytes.mock.calls.at(-1)![2] as Uint8Array);

      const hootOrigs = dir.filter((e) => e.name.startsWith('原始导入文件/9001/'));
      expect(hootOrigs).toHaveLength(1);
      expect(hootOrigs[0]!.name).toBe('原始导入文件/9001/deploy/qual12.hoot');
      expect(new Uint8Array(await inflateEntry(hootOrigs[0]!))).toEqual(hootBytes);
    } finally {
      restoreImages();
    }
  });

  it('releases cancelled HOOT batch so a subsequent same-name HOOT exports its own bytes', async () => {
    const restoreImages = stubFastImages();
    try {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        invoke: vi.fn(() => Promise.resolve()),
      };
      const hootA = new Uint8Array(HOOT_COMPLIANCY_OFFSET + 6);
      hootA[HOOT_COMPLIANCY_OFFSET] = 9;
      hootA[HOOT_COMPLIANCY_OFFSET + 1] = 0x11;
      const hootB = new Uint8Array(HOOT_COMPLIANCY_OFFSET + 6);
      hootB[HOOT_COMPLIANCY_OFFSET] = 9;
      hootB[HOOT_COMPLIANCY_OFFSET + 1] = 0x22;

      // First drop: EULA not accepted yet -> user clicks Not now (cancels HOOT dialog).
      hootStatusMock.mockResolvedValueOnce({ eulaAccepted: false, downloaded: false, compliancy: null });
      const { App } = await import('../src/App');
      render(<App />);

      fireEvent.drop(window, { dataTransfer: { files: [new File([hootA], 'match.hoot')] } });
      await screen.findByRole('button', { name: 'Not now' });
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull());

      // Second drop: same filename with different bytes, converts and confirms.
      hootStatusMock.mockResolvedValueOnce({ eulaAccepted: true, downloaded: true, compliancy: 21 });
      hootConvertMock.mockResolvedValueOnce({ wpilogBase64: btoa('WPILOG-B') });
      fireEvent.drop(window, { dataTransfer: { files: [new File([hootB], 'match.hoot')] } });
      await screen.findByTestId('mock-wpilog-dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Confirm WPILOG' }));
      await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(1));

      saveBytes.mockClear();
      window.dispatchEvent(new Event('pb-menu-export-package'));
      await waitFor(() => expect(saveBytes).toHaveBeenCalled(), { timeout: 5000 });
      const dir = readZipDirectory(saveBytes.mock.calls.at(-1)![2] as Uint8Array);
      const hootOrigs = dir.filter((e) => e.name.startsWith('原始导入文件/9001/'));
      expect(hootOrigs).toHaveLength(1);
      expect(hootOrigs[0]!.name).toBe('原始导入文件/9001/match.hoot');
      expect(new Uint8Array(await inflateEntry(hootOrigs[0]!))).toEqual(hootB);
    } finally {
      restoreImages();
    }
  });
});
