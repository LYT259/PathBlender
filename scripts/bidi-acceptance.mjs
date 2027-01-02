/**
 * Real-browser RTL/LTR acceptance for the bidirectional CSS audit
 * (red book item ② second half, 2026-11-09). Runs the app in English (ltr)
 * and Hebrew (rtl) and asserts the reading-direction mirror at the layout
 * level: menus stay inside the viewport, the panel separators paint on the
 * content-facing edge, the timeline keeps its physical ltr axis, the switch
 * knob mirrors, and the language picker's mark column stays on the physical
 * right — the design decision recorded in LanguagePicker.css.
 *
 * Usage: node scripts/bidi-acceptance.mjs   (expects `vite preview` on :4173
 * or WALK_BASE; system Chrome via channel, fallback bundled). Screenshots
 * land in .bidi-acceptance/shots/ (untracked).
 */
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const BASE = process.env.WALK_BASE ?? 'http://localhost:4173/';
const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '.bidi-acceptance', 'shots');
mkdirSync(SHOTS, { recursive: true });

const ROUNDS = [
  { lang: 'en', dir: 'ltr', tryLabel: 'Try an example', prefsLabel: 'Preferences' },
  { lang: 'he', dir: 'rtl', tryLabel: 'נסו דוגמה', prefsLabel: 'העדפות' },
];

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const inViewport = (b, vw) => b.x >= -0.5 && b.y >= -0.5 && b.x + b.width <= vw + 0.5 && b.height > 0;

const browser = await chromium
  .launch(process.env.WALK_CHROME === '0' ? {} : { channel: 'chrome' })
  .catch(() => chromium.launch());

try {
  for (const { lang, dir, tryLabel, prefsLabel } of ROUNDS) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE);
    await page.addInitScript((l) => localStorage.setItem('pb.lang', l), lang);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(700);
    const vw = page.viewportSize().width;

    check(`${lang}: direction ${dir}`, (await page.evaluate(() => document.documentElement.getAttribute('dir'))) === dir);

    const welcomeOverflow = await page.evaluate(() => {
      const d = document.scrollingElement;
      return d ? d.scrollWidth - d.clientWidth : 0;
    });
    check(`${lang}: no horizontal overflow (welcome)`, welcomeOverflow <= 1, `+${welcomeOverflow}px`);
    await page.screenshot({ path: join(SHOTS, `welcome-${lang}.png`) });

    check(`${lang}: top menu bar is absent (welcome)`,
      (await page.locator('.menu-bar').count()) === 0 && (await page.locator('.menu-top').count()) === 0);

    // First Tab lands on the compact toolbar File menu trigger with a visible ring.
    await page.keyboard.press('Tab');
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement;
      const cs = getComputedStyle(el);
      return {
        cls: el?.className ?? '',
        testId: el?.getAttribute('data-testid') ?? '',
        outline: cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px',
      };
    });
    check(`${lang}: first Tab focuses the toolbar File menu trigger`,
      focusInfo.testId === 'toolbar-file-menu' && focusInfo.cls.includes('toolbar-menu-trigger'),
      `${focusInfo.testId} / ${focusInfo.cls.slice(0, 40)}`);
    check(`${lang}: focus ring visible after Tab`, focusInfo.outline === true);

    // Welcome compact toolbar File menu: ArrowDown opens and moves focus through items,
    // stays aligned to the inline-end edge inside viewport, Escape restores focus to trigger.
    const welcomeTrigger = page.getByTestId('toolbar-file-menu');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    const welcomePanel = page.locator('.menu-panel.toolbar-menu-panel').last();
    const welcomeTriggerBox = await welcomeTrigger.boundingBox();
    const welcomePanelBox = await welcomePanel.boundingBox();
    const welcomeEdgeAligned = welcomePanelBox !== null && welcomeTriggerBox !== null
      && (dir === 'rtl'
        ? Math.abs(welcomePanelBox.x - welcomeTriggerBox.x) <= 2
        : Math.abs((welcomePanelBox.x + welcomePanelBox.width) - (welcomeTriggerBox.x + welcomeTriggerBox.width)) <= 2);
    check(`${lang}: welcome toolbar File menu fits viewport and aligns inline-end`,
      welcomePanelBox !== null && inViewport(welcomePanelBox, vw) && welcomeEdgeAligned,
      welcomePanelBox ? `x=${welcomePanelBox.x.toFixed(1)} w=${welcomePanelBox.width.toFixed(1)}` : 'no panel');
    const firstItemText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(80);
    const secondItemText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    check(`${lang}: welcome File menu keyboard ArrowDown navigates items`,
      firstItemText.length > 0 && secondItemText.length > 0 && firstItemText !== secondItemText,
      `${firstItemText} → ${secondItemText}`);
    await page.screenshot({ path: join(SHOTS, `menu-welcome-${lang}.png`) });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    const restoredAfterEsc = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '');
    check(`${lang}: Escape closes welcome File menu and restores trigger focus`,
      (await page.locator('.menu-panel').count()) === 0 && restoredAfterEsc === 'toolbar-file-menu',
      restoredAfterEsc);

    // Load the example scene, then re-check the full workspace.
    await page.getByRole('button', { name: tryLabel }).first().click();
    await page.waitForTimeout(4000);
    const robots = await page.locator('.robot-library-row').count();
    check(`${lang}: example loaded`, robots >= 2, `${robots} robots`);
    const wsOverflow = await page.evaluate(() => {
      const d = document.scrollingElement;
      return d ? d.scrollWidth - d.clientWidth : 0;
    });
    check(`${lang}: no horizontal overflow (workspace)`, wsOverflow <= 1, `+${wsOverflow}px`);
    await page.screenshot({ path: join(SHOTS, `workspace-${lang}.png`) });

    // Panel geometry: the reading-direction mirror of the three columns.
    const geo = await page.evaluate(() => {
      const b = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.getBoundingClientRect().toJSON() : null;
      };
      return { lib: b('.robot-library'), canvas: b('.field-canvas-wrap'), insp: b('.workspace-inspector') };
    });
    check(`${lang}: three columns present`, !!(geo.lib && geo.canvas && geo.insp));
    if (geo.lib && geo.canvas && geo.insp) {
      const libRight = geo.lib.x > geo.canvas.x;
      const inspLeft = geo.insp.x + geo.insp.width < geo.canvas.x + geo.canvas.width;
      check(`${lang}: library on ${dir === 'rtl' ? 'right' : 'left'}`, dir === 'rtl' ? libRight : !libRight,
        `lib.x=${geo.lib.x.toFixed(0)}`);
      check(`${lang}: inspector on ${dir === 'rtl' ? 'left' : 'right'}`, dir === 'rtl' ? inspLeft : !inspLeft,
        `insp.x=${geo.insp.x.toFixed(0)}`);
    }

    // The inspector separator paints on the content-facing edge in both directions.
    const border = await page.evaluate(() => {
      const el = document.querySelector('.workspace-inspector');
      const cs = getComputedStyle(el);
      return { start: cs.borderInlineStartWidth, left: cs.borderLeftWidth, right: cs.borderRightWidth };
    });
    check(`${lang}: inspector separator on inline-start edge`,
      border.start === '1px' && border[dir === 'rtl' ? 'right' : 'left'] === '1px' && border[dir === 'rtl' ? 'left' : 'right'] === '0px',
      JSON.stringify(border));

    // The time axis keeps its physical ltr direction whatever the UI reads.
    const timelineDir = await page.evaluate(() => {
      const el = document.querySelector('.timeline-workspace');
      return el ? getComputedStyle(el).direction : '';
    });
    check(`${lang}: timeline axis stays ltr`, timelineDir === 'ltr', timelineDir);

    // Workspace compact toolbar File menu aligns to inline-start, fits the viewport,
    // and supports full keyboard navigation (ArrowDown / ArrowUp / Escape) in both LTR and RTL.
    const wsTrigger = page.getByTestId('toolbar-file-menu');
    await wsTrigger.click();
    await page.waitForTimeout(150);
    const wsPanel = page.locator('.menu-panel.toolbar-menu-panel').last();
    const wsTriggerBox = await wsTrigger.boundingBox();
    const wsPanelBox = await wsPanel.boundingBox();
    const wsEdgeAligned = wsPanelBox !== null && wsTriggerBox !== null
      && (dir === 'rtl'
        ? Math.abs((wsPanelBox.x + wsPanelBox.width) - (wsTriggerBox.x + wsTriggerBox.width)) <= 2
        : Math.abs(wsPanelBox.x - wsTriggerBox.x) <= 2);
    check(`${lang}: workspace toolbar File menu aligns inline-start and fits viewport`,
      wsPanelBox !== null && inViewport(wsPanelBox, vw) && wsEdgeAligned,
      wsPanelBox ? `x=${wsPanelBox.x.toFixed(1)} w=${wsPanelBox.width.toFixed(1)}` : 'no panel');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(80);
    const wsItem1 = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(80);
    const wsItem2 = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(80);
    const wsItemBack = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    check(`${lang}: workspace File menu keyboard ArrowDown/ArrowUp navigates items`,
      wsItem1.length > 0 && wsItem2.length > 0 && wsItem1 !== wsItem2 && wsItemBack === wsItem1,
      `${wsItem1} → ${wsItem2} → ${wsItemBack}`);
    await page.screenshot({ path: join(SHOTS, `menu-workspace-${lang}.png`) });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // Preferences: switch knob mirrors; language picker keeps mark physical right.
    await page.getByRole('button', { name: prefsLabel, exact: true }).click();
    await page.waitForTimeout(400);
    const panelThere = await page.locator('.preferences-panel').count();
    check(`${lang}: preferences dialog opens`, panelThere === 1);
    if (panelThere) {
      // The mouse section carries the slide-switch checkboxes; walk the nav if needed.
      if ((await page.locator('.preferences-checkbox input').count()) === 0) {
        const navCount = await page.locator('.preferences-nav button').count();
        for (let i = 0; i < navCount && (await page.locator('.preferences-checkbox input').count()) === 0; i++) {
          await page.locator('.preferences-nav button').nth(i).click();
          await page.waitForTimeout(150);
        }
      }
      const sw = page.locator('.preferences-checkbox input').first();
      const knob = async () => page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return getComputedStyle(el, '::after').getPropertyValue('inset-inline-start');
      }, '.preferences-checkbox input');
      if ((await sw.count()) > 0) {
        const offPos = await knob();
        await sw.click();
        await page.waitForTimeout(250);
        const onPos = await knob();
        await sw.click(); // restore
        check(`${lang}: switch knob slides 2px→13px via inline-start`, offPos.trim() === '2px' && onPos.trim() === '13px',
          `${offPos.trim()}→${onPos.trim()}`);
      } else {
        check(`${lang}: switch knob present`, false, 'no preferences-checkbox');
      }

      // Language picker: mark column stays on the physical right in both directions.
      // (.language-picker-trigger is also reused by SelectControl; the language
      // picker's own trigger is the one without the select-control classes.)
      await page.locator('.language-picker-trigger:not(.select-control-trigger)').click();
      await page.waitForTimeout(250);
      const markGeo = await page.evaluate(() => {
        const b = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON() ?? null;
        const row = document.querySelector('.language-picker-option');
        return { names: b('.language-picker-names'), mark: b('.language-picker-mark'), check: b('.language-picker-check'), anyRow: !!row };
      });
      if (markGeo.anyRow && markGeo.names && markGeo.mark && markGeo.check) {
        const physicalRight = markGeo.check.x > markGeo.mark.x && markGeo.mark.x > markGeo.names.x;
        check(`${lang}: picker mark/check stay physical right`, physicalRight,
          `names.x=${markGeo.names.x.toFixed(0)} mark.x=${markGeo.mark.x.toFixed(0)} check.x=${markGeo.check.x.toFixed(0)}`);
      } else {
        check(`${lang}: picker rows present`, false, 'no picker row geometry');
      }
      await page.screenshot({ path: join(SHOTS, `prefs-${lang}.png`) });
      await page.keyboard.press('Escape');
    }

    check(`${lang}: no page errors`, errors.length === 0, errors.slice(0, 2).join(' | ').slice(0, 120));
    await ctx.close();
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) process.exit(1);
