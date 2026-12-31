/**
 * #453 regression suite: Playback ▸ Jump to First Issue handles field-obstacle
 * hits by reusing ConflictPanel's jumpToIssue behavior — jumping to
 * (startT + endT) / 2 and selecting the affected robot — while preserving
 * collision > out-of-bounds > obstacle priority, hidden-robot exclusion, and
 * disabled state when no issues exist.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REBUILT_2026,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  makeSession,
  obstaclesForField,
  parsePathFile,
  type CollisionInterval,
  type ObstacleCollisionInterval,
  type OutOfBoundsInterval,
} from '@pathblender/core';
import { App, firstIssueTarget } from '../src/App';

const SAMPLES = resolve(__dirname, '../../../samples');

function sampleFile(rel: string): File {
  const name = rel.split('/').pop()!;
  return new File([readFileSync(resolve(SAMPLES, rel), 'utf8')], name, { type: 'application/json' });
}

/** Synthetic ghostauto that leaves the bottom wall (y < 0) without hitting obstacles or robots. */
function outOfBoundsGhostAuto(): File {
  const payload = {
    teamName: '9999',
    bumperSize: { width: 0.9, height: 0.9 },
    states: [
      { t: 0, x: 2.0, y: 1.5, heading: 0 },
      { t: 2.0, x: 2.0, y: -0.5, heading: 0 },
      { t: 4.0, x: 2.0, y: -0.5, heading: 0 },
      { t: 5.0, x: 2.0, y: 1.5, heading: 0 },
    ],
  };
  return new File([JSON.stringify(payload)], 'oob_9999.ghostauto', { type: 'application/json' });
}

function dropFiles(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]:not([webkitdirectory])')!;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

function openPlaybackMenu() {
  fireEvent.click(screen.getByText('Playback', { selector: '.menu-top' }));
}

function jumpFirstIssueButton(): HTMLButtonElement {
  return screen.getByRole('menuitem', { name: 'Jump to First Issue' }) as HTMLButtonElement;
}

function timelineClockText(): string {
  return document.querySelector('.timeline-clock')?.textContent?.trim() ?? '';
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
});

afterEach(cleanup);

describe('#453 firstIssueTarget priority', () => {
  const conflict: CollisionInterval = {
    aId: 'robot-a', bId: 'robot-b', startT: 3.8, endT: 5.2, closestT: 4.5, minDistanceM: 0,
  };
  const bound: OutOfBoundsInterval = {
    robotId: 'robot-b', startT: 2.0, endT: 4.0, maxPenetrationM: 0.4, edge: 'near',
  };
  const obstacle: ObstacleCollisionInterval = {
    robotId: 'robot-c', obstacleId: 'hub-red', startT: 0.65, endT: 2.55, maxPenetrationM: 0.3,
  };

  it('keeps collision > out-of-bounds > obstacle priority and computes (startT + endT) / 2', () => {
    expect(firstIssueTarget([conflict], [bound], [obstacle])).toEqual({
      time: 4.5,
      robotIds: ['robot-a', 'robot-b'],
    });
    expect(firstIssueTarget([], [bound], [obstacle])).toEqual({
      time: 3.0,
      robotIds: ['robot-b'],
    });
    expect(firstIssueTarget([], [], [obstacle])).toEqual({
      time: (0.65 + 2.55) / 2,
      robotIds: ['robot-c'],
    });
    expect(firstIssueTarget([], [], [])).toBeNull();
  });
});

describe('#453 Playback ▸ Jump to First Issue in App', () => {
  it('jumps to obstacle midpoint (startT + endT) / 2 and pauses playback when only obstacle hits exist', async () => {
    const raw = readFileSync(resolve(SAMPLES, 'ghostauto/side_lane.ghostauto'), 'utf8');
    const robot = makeSession(parsePathFile(raw, 'side_lane.ghostauto'), 0);
    const hits = detectObstacleCollisions([robot], obstaclesForField(REBUILT_2026, 'welded'));
    expect(hits.length).toBeGreaterThan(0);
    const expectedMid = ((hits[0]!.startT + hits[0]!.endT) / 2).toFixed(2);

    render(<App />);
    dropFiles([sampleFile('ghostauto/side_lane.ghostauto')]);
    await waitFor(() => expect(document.querySelectorAll('.conflict-jump.obstacles').length).toBe(hits.length));
    expect(timelineClockText()).toMatch(/^0\.00\b/);

    // Start playback first so we verify Jump to First Issue also pauses playback like ConflictPanel.
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument());

    openPlaybackMenu();
    const item = jumpFirstIssueButton();
    expect(item.disabled).toBe(false);
    fireEvent.click(item);

    await waitFor(() => expect(timelineClockText()).toMatch(new RegExp(`^${expectedMid.replace('.', '\\.')}\\b`)));
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });

  it('reuses ConflictPanel robot selection when jumping to another robot’s obstacle hit', async () => {
    render(<App />);
    dropFiles([
      sampleFile('ghostauto/straight_run.ghostauto'),
      sampleFile('ghostauto/side_lane.ghostauto'),
    ]);
    await waitFor(() => expect(screen.getByText(/Robots \(2\)/)).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('.conflict-jump.obstacles')).toBeTruthy());

    // Ensure 0001 (straight_run, zero issues) is selected first.
    const rows = Array.from(document.querySelectorAll<HTMLLIElement>('.robot-library-row'));
    const row0001 = rows.find((r) => r.textContent?.includes('0001'))!;
    const row0003 = rows.find((r) => r.textContent?.includes('0003'))!;
    fireEvent.click(row0001);
    expect(row0001.classList.contains('is-selected')).toBe(true);

    openPlaybackMenu();
    fireEvent.click(jumpFirstIssueButton());

    await waitFor(() => expect(timelineClockText()).toMatch(/^1\.60\b/));
    expect(row0003.classList.contains('is-selected')).toBe(true);
  });

  it('preserves robot-collision priority over obstacle hits in mixed sessions', async () => {
    const a = makeSession(parsePathFile(readFileSync(resolve(SAMPLES, 'ghostauto/straight_run.ghostauto'), 'utf8'), 'straight_run.ghostauto'), 0);
    const b = makeSession(parsePathFile(readFileSync(resolve(SAMPLES, 'ghostauto/stop_and_score.ghostauto'), 'utf8'), 'stop_and_score.ghostauto'), 1);
    const c = makeSession(parsePathFile(readFileSync(resolve(SAMPLES, 'ghostauto/side_lane.ghostauto'), 'utf8'), 'side_lane.ghostauto'), 2);
    const collisions = detectCollisions([a, b, c]);
    expect(collisions.length).toBeGreaterThan(0);
    const expectedCollisionT = collisions[0]!.closestT.toFixed(2);

    render(<App />);
    dropFiles([
      sampleFile('ghostauto/side_lane.ghostauto'),
      sampleFile('ghostauto/straight_run.ghostauto'),
      sampleFile('ghostauto/stop_and_score.ghostauto'),
    ]);
    await waitFor(() => expect(screen.getByText(/Robots \(3\)/)).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('.conflict-jump.obstacles')).toBeTruthy());

    openPlaybackMenu();
    fireEvent.click(jumpFirstIssueButton());

    await waitFor(() => expect(timelineClockText()).toMatch(new RegExp(`^${expectedCollisionT.replace('.', '\\.')}\\b`)));
  });

  it('preserves out-of-bounds priority over obstacle hits when no robot collision exists', async () => {
    const oobFile = outOfBoundsGhostAuto();
    const oobRobot = makeSession(parsePathFile(await oobFile.text(), oobFile.name), 0);
    const bounds = detectFieldBounds([oobRobot], REBUILT_2026);
    expect(bounds.length).toBeGreaterThan(0);
    const expectedBoundMid = ((bounds[0]!.startT + bounds[0]!.endT) / 2).toFixed(2);
    expect(expectedBoundMid).not.toBe('1.60');

    render(<App />);
    dropFiles([sampleFile('ghostauto/side_lane.ghostauto'), oobFile]);
    await waitFor(() => expect(screen.getByText(/Robots \(2\)/)).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('.conflict-jump.bounds')).toBeTruthy());
    await waitFor(() => expect(document.querySelector('.conflict-jump.obstacles')).toBeTruthy());

    openPlaybackMenu();
    fireEvent.click(jumpFirstIssueButton());

    await waitFor(() => expect(timelineClockText()).toMatch(new RegExp(`^${expectedBoundMid.replace('.', '\\.')}\\b`)));
    const row9999 = Array.from(document.querySelectorAll<HTMLLIElement>('.robot-library-row'))
      .find((r) => r.textContent?.includes('9999'))!;
    expect(row9999.classList.contains('is-selected')).toBe(true);
  });

  it('disables Jump to First Issue when the obstacle-hitting robot is hidden and re-enables when shown', async () => {
    render(<App />);
    dropFiles([sampleFile('ghostauto/side_lane.ghostauto')]);
    await waitFor(() => expect(document.querySelector('.conflict-jump.obstacles')).toBeTruthy());

    // Hide the only robot -> obstacle hits drop to 0 -> menu item disables.
    fireEvent.click(document.querySelector<HTMLButtonElement>('.robot-library-visibility')!);
    openPlaybackMenu();
    expect(jumpFirstIssueButton().disabled).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });

    // Show it again -> menu item re-enables and jumps to 1.60.
    fireEvent.click(document.querySelector<HTMLButtonElement>('.robot-library-visibility')!);
    await waitFor(() => expect(document.querySelector('.conflict-jump.obstacles')).toBeTruthy());
    openPlaybackMenu();
    expect(jumpFirstIssueButton().disabled).toBe(false);
    fireEvent.click(jumpFirstIssueButton());
    await waitFor(() => expect(timelineClockText()).toMatch(/^1\.60\b/));
  });

  it('keeps Jump to First Issue disabled when robots have zero issues', async () => {
    render(<App />);
    dropFiles([sampleFile('ghostauto/straight_run.ghostauto')]);
    await waitFor(() => expect(screen.getByText(/Robots \(1\)/)).toBeInTheDocument());

    openPlaybackMenu();
    expect(jumpFirstIssueButton().disabled).toBe(true);
    expect(timelineClockText()).toMatch(/^0\.00\b/);
  });
});
