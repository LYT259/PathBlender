/**
 * #452 regression suite: preserve actionable ParseError details (such as a
 * PathPlanner .auto missing a referenced .path, bad waitTime, or Choreo sample
 * validation errors) while keeping localized messages for genuinely unknown
 * formats and other ParseError kinds, preventing untrusted HTML injection, and
 * stripping local absolute paths.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ParseError } from '@pathblender/core';
import { App, friendlyParseError, sanitizeDisplayPath, sanitizeImportErrorText } from '../src/App';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';

const SAMPLES = resolve(__dirname, '../../../samples');

function makeTr(dict: Record<string, string>) {
  return ((key: string, params?: Record<string, string | number>) => {
    let text = dict[key] ?? key;
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v));
    return text;
  }) as Parameters<typeof friendlyParseError>[2];
}

function sampleFile(rel: string, uploadName?: string): File {
  const name = uploadName ?? rel.split('/').pop()!;
  return new File([readFileSync(resolve(SAMPLES, rel), 'utf8')], name, { type: 'application/json' });
}

function folderFile(relPath: string, content: string): File {
  const name = relPath.split('/').pop()!;
  const f = new File([content], name, { type: 'application/json' });
  Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true });
  return f;
}

function dropFiles(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]:not([webkitdirectory])')!;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

function dropFolder(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[webkitdirectory]')!;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
});

afterEach(cleanup);

describe('#452 friendlyParseError & path sanitization', () => {
  const trEn = makeTr(en);
  const trZh = makeTr(zh);

  it('preserves specific ParseError detail for recognized formats without fragile English parsing', () => {
    const missingRef = new ParseError(
      'unrecognized-format',
      'Example Auto.auto',
      'routine references path "Pickup" — import the matching .path file too (drop it in the same batch)',
    );
    expect(friendlyParseError(missingRef, 'Example Auto.auto', trEn, 'pathplanner-auto')).toBe(
      'routine references path "Pickup" — import the matching .path file too (drop it in the same batch)',
    );

    const badWait = new ParseError(
      'unrecognized-format',
      'Bad.auto',
      'wait command has negative or non-finite waitTime (-1) — expected a finite number >= 0',
    );
    expect(friendlyParseError(badWait, 'Bad.auto', trEn, 'pathplanner-auto')).toContain('waitTime (-1)');

    const choreoValidation = new ParseError(
      'unrecognized-format',
      'bad.traj',
      'invalid sample: samples[2] (sample #3) field "heading" — expected a finite number, got string "east"',
    );
    expect(friendlyParseError(choreoValidation, 'bad.traj', trEn, 'choreo-traj')).toContain('samples[2]');
    expect(friendlyParseError(choreoValidation, 'bad.traj', trEn, 'choreo-traj')).toContain('heading');
  });

  it('uses localized import.unrecognized (including .auto) when format is truly unknown', () => {
    const unknown = new ParseError('unrecognized-format', 'mystery.json', 'supported: ...');
    const enMsg = friendlyParseError(unknown, 'mystery.json', trEn, 'unknown');
    expect(enMsg).toContain('unrecognized format (mystery.json)');
    expect(enMsg).toContain('.auto');
    expect(enMsg).toContain('.wpilog');

    const zhMsg = friendlyParseError(unknown, 'mystery.json', trZh, 'unknown');
    expect(zhMsg).toContain('无法识别的格式（mystery.json）');
    expect(zhMsg).toContain('.auto');
    expect(zhMsg).toContain('.wpilog');
  });

  it('keeps other ParseError kinds localized in English and Chinese', () => {
    expect(friendlyParseError(new ParseError('invalid-json', 'a.traj', 'Unexpected token'), 'a.traj', trZh))
      .toBe(zh['import.invalidJson']);
    expect(friendlyParseError(new ParseError('missing-trajectory', 'a.traj'), 'a.traj', trZh))
      .toBe(zh['import.missingTrajectory']);
    expect(friendlyParseError(new ParseError('empty-trajectory', 'a.traj', 'no samples'), 'a.traj', trZh))
      .toBe(zh['import.empty']);
    expect(friendlyParseError(new ParseError('not-yet-supported', 'a.traj', 'Choreo version "v99" unsupported'), 'a.traj', trEn))
      .toBe('Choreo version "v99" unsupported');
  });

  it('strips local absolute paths while preserving safe relative folder paths and non-path slashes', () => {
    const posixHome = ['', 'Us' + 'ers', 'alice'].join('/');
    const winHome = ['C:', 'Us' + 'ers', 'Alice Smith'].join('\\');
    const winBob = ['C:', 'Us' + 'ers', 'bob'].join('\\');
    expect(sanitizeDisplayPath(`${posixHome}/Documents/Example Auto.auto`)).toBe('Example Auto.auto');
    expect(sanitizeDisplayPath(`${winHome}\\Desktop\\Example Auto.auto`)).toBe('Example Auto.auto');
    expect(sanitizeDisplayPath(`file://${posixHome}/secret/Example Auto.auto`)).toBe('Example Auto.auto');
    expect(sanitizeDisplayPath('\\\\server\\share\\team\\Example Auto.auto')).toBe('Example Auto.auto');
    expect(sanitizeDisplayPath('../secret/Example Auto.auto')).toBe('Example Auto.auto');
    expect(sanitizeDisplayPath('team1261/autos/Example Auto.auto')).toBe('team1261/autos/Example Auto.auto');

    expect(sanitizeImportErrorText(`routine references path "${posixHome}/My Folder/Pickup" — failed at ${winBob}\\Score.path`))
      .toBe('routine references path "Pickup" — failed at Score.path');
    expect(sanitizeImportErrorText('bad speed 2.5 m/s in PathPlanner .path / .auto'))
      .toBe('bad speed 2.5 m/s in PathPlanner .path / .auto');
  });
});

describe('#452 App import error banner end-to-end', () => {
  it('shows missing referenced .path detail for standalone Example Auto.auto and succeeds on same-batch retry', async () => {
    render(<App />);
    dropFiles([sampleFile('pathplanner/reference/Example Auto.auto')]);

    const item = await screen.findByText(/routine references path "Pickup"/i, { selector: '.import-banner li' });
    expect(item.textContent).toContain('Example Auto.auto');
    expect(item.textContent).toMatch(/same batch/i);
    expect(item.textContent).not.toMatch(/unrecognized format/i);

    // Retry in the same batch with the referenced .path files.
    dropFiles([
      sampleFile('pathplanner/reference/Example Auto.auto'),
      sampleFile('pathplanner/reference/Pickup.path'),
      sampleFile('pathplanner/reference/Score.path'),
    ]);
    await waitFor(() => expect(screen.getByText(/Robots \(3\)/)).toBeInTheDocument(), { timeout: 10000 });
    expect(document.querySelector('.import-banner')).toBeNull();
  }, 20000);

  it('reports localized unrecognized-format message with .auto for unknown JSON files', async () => {
    localStorage.setItem('pb.lang', 'zh');
    render(<App />);
    dropFiles([new File([JSON.stringify({ hello: 1 })], 'mystery.json', { type: 'application/json' })]);

    const item = await screen.findByText(/无法识别的格式（mystery\.json）/i, { selector: '.import-banner li' });
    expect(item.textContent).toContain('.auto');
  });

  it('reports localized errors for invalid JSON, empty trajectory, and missing Choreo trajectory in zh', async () => {
    localStorage.setItem('pb.lang', 'zh');
    render(<App />);
    dropFiles([
      new File(['{not json'], 'broken.traj', { type: 'application/json' }),
      new File([JSON.stringify({ states: [] })], 'empty.ghostauto', { type: 'application/json' }),
      new File([JSON.stringify({ version: 1, snapshot: {} })], 'ungen.traj', { type: 'application/json' }),
    ]);

    await waitFor(() => expect(document.querySelectorAll('.import-banner li')).toHaveLength(3));
    const texts = Array.from(document.querySelectorAll('.import-banner li')).map((li) => li.textContent ?? '');
    expect(texts.some((t) => t.includes('broken.traj') && t.includes(zh['import.invalidJson']))).toBe(true);
    expect(texts.some((t) => t.includes('empty.ghostauto') && t.includes(zh['import.empty']))).toBe(true);
    expect(texts.some((t) => t.includes('ungen.traj') && t.includes(zh['import.missingTrajectory']))).toBe(true);
  });

  it('handles multi-file partial success: valid route imports while standalone .auto shows specific reason', async () => {
    render(<App />);
    dropFiles([
      sampleFile('pathplanner/reference/Example Auto.auto'),
      sampleFile('ghostauto/straight_run.ghostauto'),
    ]);

    await waitFor(() => expect(screen.getByText(/Robots \(1\)/)).toBeInTheDocument());
    const item = await screen.findByText(/routine references path "Pickup"/i, { selector: '.import-banner li' });
    expect(item.textContent).toContain('Example Auto.auto');
  });

  it('handles folder same-name .path files: isolates across team folders and reports specific reason when duplicated inside one folder', async () => {
    const autoRaw = readFileSync(resolve(SAMPLES, 'pathplanner/reference/Example Auto.auto'), 'utf8');
    const pickupRaw = readFileSync(resolve(SAMPLES, 'pathplanner/reference/Pickup.path'), 'utf8');
    const scoreRaw = readFileSync(resolve(SAMPLES, 'pathplanner/reference/Score.path'), 'utf8');

    // Case 1: Two folders both contain Pickup.path -> teamA resolves its own Pickup.path cleanly.
    const view = render(<App />);
    dropFolder([
      folderFile('teamA/autos/Example Auto.auto', autoRaw),
      folderFile('teamA/paths/Pickup.path', pickupRaw),
      folderFile('teamA/paths/Score.path', scoreRaw),
      folderFile('teamB/paths/Pickup.path', pickupRaw),
    ]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import', exact: true })).toBeInTheDocument(), { timeout: 10000 });
    expect(document.querySelector('.import-banner')).toBeNull();
    view.unmount();

    // Case 2: Duplicate Pickup.path inside the SAME team folder -> ambiguous -> specific Pickup error.
    render(<App />);
    dropFolder([
      folderFile('teamA/autos/Example Auto.auto', autoRaw),
      folderFile('teamA/a/Pickup.path', pickupRaw),
      folderFile('teamA/b/Pickup.path', pickupRaw),
      folderFile('teamA/paths/Score.path', scoreRaw),
    ]);
    const item = await screen.findByText(/routine references path "Pickup"/i, { selector: '.import-banner li' }, { timeout: 10000 });
    expect(item.textContent).toContain('teamA/autos/Example Auto.auto');
    expect(item.textContent).not.toMatch(/unrecognized format/i);
  }, 20000);

  it('never injects untrusted HTML and strips local absolute paths from error banner output', async () => {
    render(<App />);
    const posixHome = ['', 'Us' + 'ers', 'alice'].join('/');
    const crafted = JSON.stringify({
      version: '2025.0',
      resetOdom: true,
      command: {
        type: 'sequential',
        data: {
          commands: [
            { type: 'path', data: { pathName: `${posixHome}/secret/<img src=x onerror=alert(1)>` } },
          ],
        },
      },
    });
    const file = new File([crafted], `${posixHome}/Desktop/evil.auto`, { type: 'application/json' });
    dropFiles([file]);

    await waitFor(() => expect(document.querySelector('.import-banner li')).toBeTruthy());
    const banner = document.querySelector('.import-banner')!;
    expect(banner.querySelector('img, script')).toBeNull();
    expect(banner.textContent).not.toContain(posixHome);
    expect(banner.textContent).toContain('evil.auto');
    expect(banner.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
