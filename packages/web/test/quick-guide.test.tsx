/**
 * Quick guide (2026-10-07 onboarding plan §1/§5): the welcome screen states
 * what the app is for and links the in-app guide; the Help menu exposes the
 * guide and the shortcuts list; the guide body follows the reader's script
 * family (zh-Hans / zh-Hant / English for everything else), and the footer
 * links the matching online full guide.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { I18nProvider } from '../src/i18n';
import { ThemeProvider } from '../src/theme';
import { WelcomeScreen } from '../src/components/WelcomeScreen';
import { GuideDialog } from '../src/components/GuideDialog';
import { buildMenuSpec, type MenuContext } from '../src/menu-spec';
import { en } from '../src/i18n/en';

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function t(key: keyof typeof en, params?: Record<string, string | number>): string {
  let text: string = en[key];
  for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v));
  return text;
}

function menuCtx(overrides: Partial<MenuContext> = {}): MenuContext {
  return {
    t, robotsCount: 0, hasSelection: false, selectedVisible: true, composerOpen: false,
    canUndo: false, canRedo: false, view3D: false, field3dAvailable: true,
    alliance: 'blue', fieldId: 'rebuilt-2026', fieldVariant: 'welded', andymarkAvailable: true,
    hasRenderedArt: true, fieldStyle: 'schematic', showHeatmap: false, playing: false,
    speed: 1, playbackRange: 'full', hasIssues: false, viewerOnly: false, isDesktop: false,
    ...overrides,
  };
}

describe('welcome screen links the guide', () => {
  it('the guide link fires onOpenGuide, and stays absent without a handler', () => {
    localStorage.setItem('pb.lang', 'en');
    const onOpenGuide = vi.fn();
    const view = render(<ThemeProvider><I18nProvider>
      <WelcomeScreen onImport={() => {}} onOpenSession={() => {}} onTryExample={() => {}} />
    </I18nProvider></ThemeProvider>);
    expect(screen.queryByRole('button', { name: en['menu.userGuide'] })).toBeNull();
    view.unmount();
    render(<ThemeProvider><I18nProvider>
      <WelcomeScreen onImport={() => {}} onOpenSession={() => {}} onTryExample={() => {}} onOpenGuide={onOpenGuide} />
    </I18nProvider></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: en['menu.userGuide'] }));
    expect(onOpenGuide).toHaveBeenCalledTimes(1);
  });
});

describe('Help menu leads with the guide entries', () => {
  it('carries open-guide and open-shortcuts ahead of the project link (web)', () => {
    const help = buildMenuSpec(menuCtx()).find((m) => m.label === 'Help')!;
    const ids = help.items.map((e) => e.id ?? `role:${e.role}`);
    expect(ids).toEqual(['open-tour', 'open-guide', 'open-shortcuts', 'role:separator', 'github', 'role:separator', 'about']);
  });

  it('desktop appends the update check after About', () => {
    const help = buildMenuSpec(menuCtx({ isDesktop: true })).find((m) => m.label === 'Help')!;
    expect(help.items.map((e) => e.id ?? `role:${e.role}`)).toEqual(
      ['open-tour', 'open-guide', 'open-shortcuts', 'role:separator', 'github', 'role:separator', 'about', 'check-update'],
    );
  });
});

describe('guide dialog body follows the script family', () => {
  const mount = () => render(<I18nProvider>
    <GuideDialog onClose={() => {}} onOpenShortcuts={() => {}} onOpenUrl={() => {}} />
  </I18nProvider>);

  it('Simplified Chinese reads the zh-Hans body', () => {
    localStorage.setItem('pb.lang', 'zh');
    mount();
    expect(screen.getByText('联盟切换与左右镜像')).toBeInTheDocument();
    // The button names in the body match the zh UI labels (左右镜像, not 镜像).
    expect(screen.getByText(/左右镜像（单台机器人）/)).toBeInTheDocument();
  });

  it('Traditional Chinese reads the zh-Hant body', () => {
    // All three Traditional region rows read the Hant body; a stored zh-hant
    // choice (the generic row withdrawn 2026-10-11) migrates to zh-tw on load
    // (pinned in i18n.test.ts) and so lands on the same body.
    for (const code of ['zh-tw', 'zh-mo', 'zh-hk', 'zh-hant']) {
      localStorage.setItem('pb.lang', code);
      mount();
      expect(screen.getByText('聯盟切換與左右鏡像'), code).toBeInTheDocument();
      expect(screen.getByText(/左右鏡像（單台機器人）/), code).toBeInTheDocument();
      cleanup();
    }
  });

  it('every other language reads the English body', () => {
    localStorage.setItem('pb.lang', 'fr');
    mount();
    expect(screen.getByText('Alliance switch vs. left/right mirror')).toBeInTheDocument();
  });

  it('the footer links the matching online full guide', () => {
    localStorage.setItem('pb.lang', 'zh');
    mount();
    expect(screen.getByRole('link', { name: '完整指南（在线）' })).toHaveAttribute(
      'href', expect.stringContaining('docs/user-guide.zh.md'),
    );
  });

  it('the shortcuts button hands off to the shortcut dialog', () => {
    localStorage.setItem('pb.lang', 'en');
    const onOpenShortcuts = vi.fn();
    render(<I18nProvider>
      <GuideDialog onClose={() => {}} onOpenShortcuts={onOpenShortcuts} onOpenUrl={() => {}} />
    </I18nProvider>);
    fireEvent.click(screen.getByRole('button', { name: en['help.title'] }));
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1);
  });

  it('#459 playback topic guides users to Arrange timeline across EN, Hans and Hant without referencing a removed picker beside the robot', () => {
    const cases = [
      { code: 'en', forbidden: /picker beside/i, mustContain: ['Arrange timeline', 'Import folder', 'Remove route', 'Start'] },
      { code: 'zh', forbidden: /机器人旁的选择器/, mustContain: ['编排时间轴', '导入文件夹', '移除路线', '开始'] },
      { code: 'zh-tw', forbidden: /機器人旁的選擇器/, mustContain: ['編排時間軸', '匯入資料夾', '移除路線', '開始'] },
      { code: 'zh-hk', forbidden: /機器人旁的選擇器/, mustContain: ['編排時間軸', '匯入資料夾', '移除路線', '開始'] },
      { code: 'zh-mo', forbidden: /機器人旁的選擇器/, mustContain: ['編排時間軸', '匯入資料夾', '移除路線', '開始'] },
    ] as const;

    for (const { code, forbidden, mustContain } of cases) {
      localStorage.setItem('pb.lang', code);
      mount();
      const body = document.querySelector('.guide-dialog')?.textContent ?? '';
      expect(body, code).not.toMatch(forbidden);
      for (const phrase of mustContain) {
        expect(body, `${code} missing "${phrase}"`).toContain(phrase);
      }
      cleanup();
    }
  });
});

describe('#459 offline guide entries and real composer workflows in App', () => {
  const SAMPLES = resolve(__dirname, '../../../samples');

  function folderFile(relPath: string, sampleRel: string): File {
    const f = new File([readFileSync(resolve(SAMPLES, sampleRel), 'utf8')], relPath.split('/').pop()!, { type: 'application/json' });
    Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true });
    return f;
  }

  it('opens Quick guide offline from welcome screen, toolbar help button, and Help menu without network fetches', async () => {
    localStorage.setItem('pb.lang', 'en');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    try {
      render(<App />);

      // 1. Welcome screen Quick guide button
      fireEvent.click(screen.getByText(en['menu.userGuide'], { selector: '.start-guide-link' }));
      expect(document.querySelector('.guide-dialog')).toBeTruthy();
      expect(document.querySelector('.guide-dialog')?.textContent).toContain('Arrange timeline');
      fireEvent.keyDown(document.querySelector('.guide-dialog')!, { key: 'Escape' });
      await waitFor(() => expect(document.querySelector('.guide-dialog')).toBeNull());

      // 2. Topbar ? icon button
      fireEvent.click(document.querySelector<HTMLButtonElement>(`header button[aria-label="${en['menu.userGuide']}"]`)!);
      expect(document.querySelector('.guide-dialog')).toBeTruthy();
      fireEvent.keyDown(document.querySelector('.guide-dialog')!, { key: 'Escape' });
      await waitFor(() => expect(document.querySelector('.guide-dialog')).toBeNull());

      // 3. Compact toolbar File menu Quick guide item
      fireEvent.click(screen.getByTestId('toolbar-file-menu'));
      fireEvent.click(screen.getByRole('menuitem', { name: en['menu.userGuide'] }));
      expect(document.querySelector('.guide-dialog')).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('matches actual UI for single-route Start editing without a route picker beside the robot card', async () => {
    localStorage.setItem('pb.lang', 'en');
    render(<App />);
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]:not([webkitdirectory])')!;
    const single = new File([readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8')], 'straight_run.ghostauto', { type: 'application/json' });
    Object.defineProperty(fileInput, 'files', { value: [single], configurable: true });
    fireEvent.change(fileInput);
    await waitFor(() => expect(screen.getByText(/Robots \(1\)/)).toBeInTheDocument());
    expect(document.querySelector('.robot-library-row select')).toBeNull();
    fireEvent.click(document.querySelector<HTMLButtonElement>('.robot-arrange-button')!);
    await waitFor(() => expect(document.querySelector('.sequence-composer')).toBeTruthy());
    fireEvent.click(document.querySelector<HTMLButtonElement>('.sequence-clip')!);
    const startInput = screen.getByLabelText('Start') as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: '2' } });
    fireEvent.blur(startInput);
    await waitFor(() => expect(document.querySelector('.sequence-clip')?.getAttribute('aria-label')).toContain('2.00'));
  });

  it('matches actual UI for folder-library route switching via Remove route + library click', async () => {
    localStorage.setItem('pb.lang', 'en');
    render(<App />);
    const folderInput = document.querySelector<HTMLInputElement>('input[webkitdirectory]')!;
    Object.defineProperty(folderInput, 'files', {
      value: [
        folderFile('team0001/plan_a.ghostauto', 'ghostauto/straight_run.ghostauto'),
        folderFile('team0001/plan_b.path', 'pathplanner/reference/Pickup.path'),
      ],
      configurable: true,
    });
    fireEvent.change(folderInput);
    fireEvent.click(await screen.findByRole('button', { name: 'Import', exact: true }));
    await waitFor(() => expect(screen.getByText(/Robots \(1\)/)).toBeInTheDocument());
    fireEvent.click(document.querySelector<HTMLButtonElement>('.robot-arrange-button')!);
    await waitFor(() => expect(document.querySelectorAll('.sequence-route-source')).toHaveLength(2));
    const initialClip = document.querySelector('.sequence-clip')?.textContent ?? '';
    fireEvent.click(document.querySelector<HTMLButtonElement>('.sequence-clip')!);
    fireEvent.click(screen.getByRole('button', { name: /Remove route/i }));
    const targetName = initialClip.includes('plan_a') ? 'plan_b' : 'plan_a';
    const altButton = Array.from(document.querySelectorAll<HTMLButtonElement>('.sequence-route-source'))
      .find((b) => b.textContent?.includes(targetName))!;
    fireEvent.click(altButton);
    await waitFor(() => expect(document.querySelector('.sequence-clip')?.textContent).toContain(targetName));
  });
});
