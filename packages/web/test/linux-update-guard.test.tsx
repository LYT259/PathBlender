/**
 * #457 regression suite: Linux DEB / RPM installations must never download or
 * attempt to install AppImage updates across startup/menu checks (`?go=updates`,
 * `pb-prefs-go-updates`, `__pbGoUpdates`), manual clicks, channel switches,
 * concurrent triggers, retries, or stale pending-update states.
 *
 * Uses a simulated native updater harness with explicit, inspectable call
 * counters (`check`, `download`, `install`, `relaunch`, `openExternal`) and
 * tests both unsupported (DEB, RPM) and positive-control (AppImage / macOS /
 * Windows) installations, preserving session-dirty guard and error semantics.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';
import { buildMenuSpec, type MenuContext } from '../src/menu-spec';
import { pickComboboxValue } from './combobox';

type SimInstallKind = 'deb' | 'rpm' | 'appimage' | 'macos' | 'windows';

const sim = vi.hoisted(() => {
  const state = {
    installKind: 'deb' as SimInstallKind,
    dirty: false,
    feedVersion: '0.2.0' as string | null,
    feedError: null as string | null,
    pendingVersion: null as string | null,
    delaySupportMs: 0,
    counts: {
      getSupport: 0,
      checkCmd: 0,
      feedFetch: 0,
      installCmd: 0,
      download: 0,
      install: 0,
      relaunch: 0,
      openExternal: 0,
      openPreferences: 0,
    },
    openedUrls: [] as string[],
    checkedChannels: [] as string[],
  };

  function isUnsupported(): boolean {
    return state.installKind === 'deb' || state.installKind === 'rpm';
  }

  function unsupportedError(): string {
    return `update unsupported: linux package ${state.installKind}`;
  }

  function reset(kind: SimInstallKind = 'deb') {
    state.installKind = kind;
    state.dirty = false;
    state.feedVersion = '0.2.0';
    state.feedError = null;
    state.pendingVersion = null;
    state.delaySupportMs = 0;
    state.counts.getSupport = 0;
    state.counts.checkCmd = 0;
    state.counts.feedFetch = 0;
    state.counts.installCmd = 0;
    state.counts.download = 0;
    state.counts.install = 0;
    state.counts.relaunch = 0;
    state.counts.openExternal = 0;
    state.counts.openPreferences = 0;
    state.openedUrls.length = 0;
    state.checkedChannels.length = 0;
  }

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'get_update_support') {
      state.counts.getSupport += 1;
      if (state.delaySupportMs > 0) {
        await new Promise((r) => setTimeout(r, state.delaySupportMs));
      }
      if (isUnsupported()) {
        return {
          supported: false,
          packageFormat: state.installKind,
          releasesUrl: 'https://github.com/LYT259/pathblender/releases',
        };
      }
      return {
        supported: true,
        packageFormat: null,
        releasesUrl: 'https://github.com/LYT259/pathblender/releases',
      };
    }
    if (cmd === 'check_update') {
      state.counts.checkCmd += 1;
      state.checkedChannels.push(String(args?.channel ?? ''));
      if (isUnsupported()) {
        // Mirrors Rust check_update_with_policy: drop stale pending, zero feed/download.
        state.pendingVersion = null;
        throw unsupportedError();
      }
      state.counts.feedFetch += 1;
      if (state.feedError) throw new Error(state.feedError);
      state.pendingVersion = state.feedVersion;
      return state.feedVersion ? { version: state.feedVersion } : null;
    }
    if (cmd === 'install_update') {
      state.counts.installCmd += 1;
      if (isUnsupported()) {
        // Mirrors Rust install_update_with_policy: stale pending cannot bypass.
        state.pendingVersion = null;
        throw unsupportedError();
      }
      if (state.dirty) {
        throw 'update blocked: unsaved session';
      }
      if (!state.pendingVersion) {
        throw 'no update was checked';
      }
      state.pendingVersion = null;
      state.counts.download += 1;
      state.counts.install += 1;
      return undefined;
    }
    if (cmd === 'open_external') {
      state.counts.openExternal += 1;
      state.openedUrls.push(String(args?.url ?? ''));
      return undefined;
    }
    if (cmd === 'open_preferences') {
      state.counts.openPreferences += 1;
      return undefined;
    }
    return undefined;
  });

  const relaunch = vi.fn(async () => {
    state.counts.relaunch += 1;
  });

  const close = vi.fn(async () => undefined);
  const prefHandlers = new Set<(key: string, value: string) => void>();
  const emitPref = (key: string, value: string) => {
    for (const cb of [...prefHandlers]) cb(key, value);
  };

  return { state, reset, invoke, relaunch, close, prefHandlers, emitPref };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: sim.invoke }));
vi.mock('../src/pref-sync', () => ({
  isDesktop: true,
  broadcastPref: (key: string, value: string) => sim.emitPref(key, value),
  listenPrefs: (handler: (key: string, value: string) => void) => {
    sim.prefHandlers.add(handler);
    return () => {
      sim.prefHandlers.delete(handler);
    };
  },
  readColorblind: () => false,
  writeColorblind: () => undefined,
}));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: sim.relaunch }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ close: sim.close }) }));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
  sim.reset('deb');
  sim.invoke.mockClear();
  sim.relaunch.mockClear();
  sim.close.mockClear();
  sim.prefHandlers.clear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: sim.invoke };
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).__pbGoUpdates;
  window.history.pushState({}, '', '/');
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function renderPreferences() {
  const [{ PrefsWindow }, { UpdateChannelProvider }, { ThemeProvider }, { I18nProvider }, { AppIconProvider }] =
    await Promise.all([
      import('../src/prefs-window'),
      import('../src/update-channel'),
      import('../src/theme'),
      import('../src/i18n'),
      import('../src/app-icon'),
    ]);
  return render(
    <ThemeProvider>
      <AppIconProvider>
        <UpdateChannelProvider>
          <I18nProvider>
            <PrefsWindow />
          </I18nProvider>
        </UpdateChannelProvider>
      </AppIconProvider>
    </ThemeProvider>,
  );
}

async function renderApp() {
  const [{ App }, { UpdateChannelProvider }, { ThemeProvider }] = await Promise.all([
    import('../src/App'),
    import('../src/update-channel'),
    import('../src/theme'),
  ]);
  return render(
    <ThemeProvider>
      <UpdateChannelProvider>
        <App />
      </UpdateChannelProvider>
    </ThemeProvider>,
  );
}

describe('#457 update-check runner with simulated update source & call counters', () => {
  it.each(['deb', 'rpm'] as const)(
    '%s: runUpdateCheck, checkForUpdate, and stale installPendingUpdate make zero download/install/relaunch calls',
    async (kind) => {
      sim.reset(kind);
      sim.state.pendingVersion = '0.2.0'; // pre-existing stale pending update
      const { runUpdateCheck, checkForUpdate, installPendingUpdate, RELEASES_URL } =
        await import('../src/update-check');

      const runEvents: unknown[] = [];
      await runUpdateCheck('stable', (e) => runEvents.push(e));
      expect(runEvents).toEqual([
        { kind: 'unsupported', packageFormat: kind, releasesUrl: RELEASES_URL },
      ]);
      expect(sim.state.counts.feedFetch).toBe(0);
      expect(sim.state.counts.installCmd).toBe(0);
      expect(sim.state.counts.download).toBe(0);
      expect(sim.state.counts.install).toBe(0);
      expect(sim.state.counts.relaunch).toBe(0);
      expect(sim.state.pendingVersion).toBeNull();

      const checkEvents: unknown[] = [];
      await checkForUpdate('beta', (e) => checkEvents.push(e));
      expect(checkEvents).toEqual([
        { kind: 'unsupported', packageFormat: kind, releasesUrl: RELEASES_URL },
      ]);

      // Even if a stale pending update were injected directly before install_update,
      // installPendingUpdate refuses without downloading, installing, or relaunching.
      sim.state.pendingVersion = '0.2.0';
      await expect(installPendingUpdate()).resolves.toBe('unsupported');
      expect(sim.state.pendingVersion).toBeNull();
      expect(sim.state.counts.download).toBe(0);
      expect(sim.state.counts.install).toBe(0);
      expect(sim.state.counts.relaunch).toBe(0);
    },
  );

  it.each(['appimage', 'macos', 'windows'] as const)(
    '%s positive control: preserves normal check, session-dirty block, retry, install, and error semantics',
    async (kind) => {
      sim.reset(kind);
      const { checkForUpdate, installPendingUpdate, runUpdateCheck } =
        await import('../src/update-check');

      // 1. Two-step check + dirty session block + clean retry.
      const checkEvents: unknown[] = [];
      await checkForUpdate('stable', (e) => checkEvents.push(e));
      expect(checkEvents).toEqual([{ kind: 'found', version: '0.2.0' }]);
      expect(sim.state.counts.feedFetch).toBe(1);
      expect(sim.state.counts.download).toBe(0);

      sim.state.dirty = true;
      await expect(installPendingUpdate()).resolves.toBe('blocked');
      expect(sim.state.counts.download).toBe(0);
      expect(sim.state.counts.install).toBe(0);
      expect(sim.state.counts.relaunch).toBe(0);
      expect(sim.state.pendingVersion).toBe('0.2.0');

      sim.state.dirty = false;
      await expect(installPendingUpdate()).resolves.toBe('installed');
      expect(sim.state.counts.download).toBe(1);
      expect(sim.state.counts.install).toBe(1);
      expect(sim.state.counts.relaunch).toBe(1);

      // 2. Network error stays 'failed', never disguised as up-to-date or unsupported.
      sim.state.feedError = 'offline';
      const errEvents: unknown[] = [];
      await runUpdateCheck('beta', (e) => errEvents.push(e));
      expect(errEvents).toEqual([{ kind: 'failed' }]);
      expect(sim.state.counts.download).toBe(1);
      expect(sim.state.counts.install).toBe(1);
    },
  );
});

describe('#457 PreferencesPanel & App update entry points on Linux DEB/RPM', () => {
  it.each([
    ['deb', 'DEB'],
    ['rpm', 'RPM'],
  ] as const)(
    '%s: manual Updates tab disables in-app check, shows package guidance, and opens GitHub Releases',
    async (kind, label) => {
      sim.reset(kind);
      await renderPreferences();
      fireEvent.click(screen.getByRole('tab', { name: 'Updates' }));

      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent(
          `In-app updates are unavailable for ${label} packages — download the matching package from GitHub Releases to update.`,
        ),
      );
      const checkBtn = screen.getByRole('button', { name: 'Check for updates' });
      expect(checkBtn).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Install and relaunch' })).not.toBeInTheDocument();

      // Clicking "Open GitHub Releases" routes through the allowlisted shell opener.
      const releasesBtn = screen.getByRole('button', { name: 'Open GitHub Releases' });
      fireEvent.click(releasesBtn);
      await waitFor(() =>
        expect(sim.state.openedUrls).toEqual(['https://github.com/LYT259/pathblender/releases']),
      );

      // Switching channel and saving keeps the unsupported state intact (no re-enable, no download).
      pickComboboxValue(screen.getByRole('combobox', { name: 'Update channel' }), 'beta');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(localStorage.getItem('pb.updateChannel')).toBe('beta'));
      expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Open GitHub Releases' })).toBeInTheDocument();

      // Re-targeting via pb-prefs-go-updates (retry / menu trigger) never downloads or installs.
      act(() => {
        window.dispatchEvent(new CustomEvent('pb-prefs-go-updates'));
      });
      expect(sim.state.counts.feedFetch).toBe(0);
      expect(sim.state.counts.download).toBe(0);
      expect(sim.state.counts.install).toBe(0);
      expect(sim.state.counts.relaunch).toBe(0);
    },
  );

  it('DEB startup check (?go=updates) and concurrent triggers never download or install even if get_update_support is slow', async () => {
    sim.reset('deb');
    sim.state.delaySupportMs = 40;
    sim.state.pendingVersion = '0.2.0';
    window.history.pushState({}, '', '/?window=prefs&go=updates');

    await renderPreferences();
    // Fire concurrent menu re-target while support check is still in flight.
    act(() => {
      window.dispatchEvent(new CustomEvent('pb-prefs-go-updates'));
      window.dispatchEvent(new CustomEvent('pb-prefs-go-updates'));
    });

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/unavailable for DEB packages/i),
    );
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Install and relaunch' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open GitHub Releases' })).toBeInTheDocument();
    expect(sim.state.counts.feedFetch).toBe(0);
    expect(sim.state.counts.download).toBe(0);
    expect(sim.state.counts.install).toBe(0);
    expect(sim.state.counts.relaunch).toBe(0);
    expect(sim.state.pendingVersion).toBeNull();
  });

  it('App.tsx channel switch and Help menu on Linux RPM never download AppImage and update menu label', async () => {
    sim.reset('rpm');
    await renderApp();

    // Wait for mount-time get_update_support + set_menu sync.
    await waitFor(() => {
      const menuCalls = sim.invoke.mock.calls.filter(([c]) => c === 'set_menu');
      const latest = menuCalls.at(-1)?.[1] as
        | { payload: { menus: Array<{ label: string; items: Array<{ id?: string; label?: string }> }> } }
        | undefined;
      const help = latest?.payload.menus.find((m) => m.label === 'Help');
      const entry = help?.items.find((i) => i.id === 'check-update');
      expect(entry?.label).toBe('Download updates…');
    });

    // Simulate a channel switch broadcast from the Preferences window.
    act(() => {
      sim.emitPref('updateChannel', 'beta');
    });

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/unavailable for RPM packages/i),
    );
    expect(sim.state.counts.feedFetch).toBe(0);
    expect(sim.state.counts.download).toBe(0);
    expect(sim.state.counts.install).toBe(0);
    expect(sim.state.counts.relaunch).toBe(0);
  });

  it('App.tsx concurrent channel switches before get_update_support resolves on DEB still make zero downloads/installs', async () => {
    sim.reset('deb');
    sim.state.delaySupportMs = 50;
    sim.state.pendingVersion = '0.2.0';
    await renderApp();

    act(() => {
      sim.emitPref('updateChannel', 'beta');
      sim.emitPref('updateChannel', 'stable');
    });

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/unavailable for DEB packages/i),
    );
    expect(sim.state.counts.feedFetch).toBe(0);
    expect(sim.state.counts.download).toBe(0);
    expect(sim.state.counts.install).toBe(0);
    expect(sim.state.counts.relaunch).toBe(0);
    expect(sim.state.pendingVersion).toBeNull();
  });

  it('App.tsx channel switch positive control on AppImage still checks and installs normally', async () => {
    sim.reset('appimage');
    await renderApp();

    act(() => {
      sim.emitPref('updateChannel', 'beta');
    });

    await waitFor(() => expect(sim.state.counts.install).toBe(1));
    expect(sim.state.checkedChannels).toEqual(['beta']);
    expect(sim.state.counts.feedFetch).toBe(1);
    expect(sim.state.counts.download).toBe(1);
    expect(sim.state.counts.relaunch).toBe(1);
  });

  it('AppImage positive control keeps Preferences check → found → blocked → retry → install working', async () => {
    sim.reset('appimage');
    sim.state.dirty = true;
    await renderPreferences();
    fireEvent.click(screen.getByRole('tab', { name: 'Updates' }));

    const checkBtn = screen.getByRole('button', { name: 'Check for updates' });
    await waitFor(() => expect(checkBtn).toBeEnabled());
    fireEvent.click(checkBtn);

    expect(await screen.findByText('Version 0.2.0 is available.')).toBeInTheDocument();
    expect(sim.state.counts.download).toBe(0);

    // Blocked while dirty, button stays for retry.
    fireEvent.click(screen.getByRole('button', { name: 'Install and relaunch' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/Update paused/),
    );
    expect(sim.state.counts.download).toBe(0);

    // Retry after session saves succeeds.
    sim.state.dirty = false;
    fireEvent.click(screen.getByRole('button', { name: 'Install and relaunch' }));
    await waitFor(() => expect(sim.state.counts.install).toBe(1));
    expect(sim.state.counts.download).toBe(1);
    expect(sim.state.counts.relaunch).toBe(1);
  });

  it('menu-spec and zh/en master copy reflect manual vs in-app update labels cleanly', () => {
    const baseCtx: MenuContext = {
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
      viewerOnly: false,
      isDesktop: true,
      hasExample: false,
    };
    const supportedHelp = buildMenuSpec(baseCtx).find((s) => s.label === 'Help')!;
    expect(supportedHelp.items.find((i) => i.id === 'check-update')?.label).toBe('Check for updates');

    const unsupportedHelp = buildMenuSpec({ ...baseCtx, inAppUpdatesSupported: false }).find(
      (s) => s.label === 'Help',
    )!;
    expect(unsupportedHelp.items.find((i) => i.id === 'check-update')?.label).toBe(
      'Download updates…',
    );

    expect(zh['prefs.downloadUpdates']).toBe('下载更新…');
    expect(zh['prefs.openReleases']).toBe('打开 GitHub Releases');
    expect(zh['updates.unsupportedLinuxPackage']).toContain('{format}');
  });
});
