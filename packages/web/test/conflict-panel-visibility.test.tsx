/**
 * Issue #429: Checks summary must accurately report visible robots checked vs
 * hidden robots excluded, never say "Includes N hidden robots", and explain
 * when fewer than two visible routes are eligible for pair conflict checks.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_GEOMETRY, makeSession, type SessionTrajectory } from '@pathblender/core';
import { App } from '../src/App';
import { ConflictPanel } from '../src/components/ConflictPanel';
import { I18nProvider } from '../src/i18n';

const samples = resolve(__dirname, '../../../samples');

function makeRobot(id: string, teamNumber: string, visible = true): SessionTrajectory {
  return {
    ...makeSession({
      id,
      name: `Route ${teamNumber}`,
      teamName: '',
      teamNumber,
      source: 'ghostauto',
      alliance: 'blue',
      durationS: 4,
      samples: [
        { t: 0, x: 2, y: 2, heading: 0, vx: 1, vy: 0, omega: 0 },
        { t: 4, x: 6, y: 2, heading: 0, vx: 1, vy: 0, omega: 0 },
      ],
      geometry: DEFAULT_GEOMETRY,
      geometrySource: 'file',
      moduleLocations: [],
      events: [],
      warnings: [],
    }),
    visible,
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pb.lang', 'en');
});

afterEach(() => {
  cleanup();
});

describe('ConflictPanel visibility & exclusion summary (#429)', () => {
  it('explains pair checks need 2 visible routes and reports excluded hidden robots when 1 of 2 is hidden', () => {
    const robots = [makeRobot('r1', '0001', false), makeRobot('r2', '0002', true)];
    const { container } = render(
      <I18nProvider>
        <ConflictPanel robots={robots} conflicts={[]} bounds={[]} onJump={() => undefined} />
      </I18nProvider>,
    );
    const summary = container.querySelector('.check-summary')!;
    expect(summary.classList.contains('is-clear')).toBe(false);
    expect(summary.textContent).not.toMatch(/No conflicts detected/i);
    expect(summary.textContent).not.toMatch(/Includes\s+1\s+hidden/i);
    expect(summary.textContent).toMatch(/Checked\s+1\s+visible/i);
    expect(summary.textContent).toMatch(/1\s+hidden\s+excluded/i);
    expect(summary.textContent).toMatch(/at least 2 visible/i);
  });

  it('reports 0 visible checked and 2 hidden excluded when all robots are hidden', () => {
    const robots = [makeRobot('r1', '0001', false), makeRobot('r2', '0002', false)];
    const { container } = render(
      <I18nProvider>
        <ConflictPanel robots={robots} conflicts={[]} bounds={[]} onJump={() => undefined} />
      </I18nProvider>,
    );
    const summary = container.querySelector('.check-summary')!;
    expect(summary.classList.contains('is-clear')).toBe(false);
    expect(summary.textContent).not.toMatch(/No conflicts detected/i);
    expect(summary.textContent).toMatch(/Checked\s+0\s+visible/i);
    expect(summary.textContent).toMatch(/2\s+hidden\s+excluded/i);
    expect(summary.textContent).toMatch(/at least 2 visible/i);
  });

  it('reports clear with checked count and hidden exclusion when 2 of 3 robots are visible with no issues', () => {
    const robots = [
      makeRobot('r1', '0001', false),
      makeRobot('r2', '0002', true),
      makeRobot('r3', '0003', true),
    ];
    const { container } = render(
      <I18nProvider>
        <ConflictPanel robots={robots} conflicts={[]} bounds={[]} onJump={() => undefined} />
      </I18nProvider>,
    );
    const summary = container.querySelector('.check-summary')!;
    expect(summary.classList.contains('is-clear')).toBe(true);
    expect(summary.textContent).toMatch(/No conflicts detected/i);
    expect(summary.textContent).not.toMatch(/Includes\s+1\s+hidden/i);
    expect(summary.textContent).toMatch(/Checked\s+2\s+visible/i);
    expect(summary.textContent).toMatch(/1\s+hidden\s+excluded/i);
  });

  it('still notes pair checks need 2 visible routes when 1 visible robot has a bounds issue and 1 is hidden', () => {
    const robots = [makeRobot('r1', '0001', false), makeRobot('r2', '0002', true)];
    const { container } = render(
      <I18nProvider>
        <ConflictPanel
          robots={robots}
          conflicts={[]}
          bounds={[{
            robotId: 'r2',
            startT: 1,
            endT: 2,
            maxPenetrationM: 0.2,
            edges: ['far'],
            worstPose: { x: 17.5, y: 2, heading: 0 },
          }]}
          onJump={() => undefined}
        />
      </I18nProvider>,
    );
    const summary = container.querySelector('.check-summary')!;
    expect(summary.classList.contains('has-issues')).toBe(true);
    expect(summary.textContent).toMatch(/1 items to review/i);
    expect(summary.textContent).toMatch(/at least 2 visible/i);
    expect(summary.textContent).toMatch(/Checked\s+1\s+visible/i);
    expect(summary.textContent).toMatch(/1\s+hidden\s+excluded/i);
  });

  it('App flow: hiding 0001 removes conflict, avoids false clear/includes wording, and unhiding restores conflict', async () => {
    const { container } = render(<App />);
    const files = ['ghostauto/straight_run.ghostauto', 'ghostauto/stop_and_score.ghostauto'].map((rel) => new File(
      [readFileSync(resolve(samples, rel), 'utf8')],
      rel.split('/').at(-1)!,
      { type: 'application/json' },
    ));
    fireEvent.drop(window, { dataTransfer: { files } });
    await waitFor(() => expect(document.querySelectorAll('.robot-library-row')).toHaveLength(2));
    expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /hide.*0001/i }));
    await waitFor(() => expect(screen.queryByText('0001 × 0002', { selector: '.conflict-pair' })).toBeNull());

    const summary = container.querySelector('.check-summary')!;
    expect(summary.textContent).not.toMatch(/No conflicts detected/i);
    expect(summary.textContent).not.toMatch(/Includes\s+1\s+hidden/i);
    expect(summary.textContent).toMatch(/Checked\s+1\s+visible/i);
    expect(summary.textContent).toMatch(/1\s+hidden\s+excluded/i);
    expect(summary.textContent).toMatch(/at least 2 visible/i);

    const status = container.querySelector('.workspace-status .status-check')!;
    expect(status.textContent).not.toMatch(/No conflicts detected/i);

    fireEvent.click(screen.getByRole('button', { name: /show.*0001/i }));
    await waitFor(() => expect(screen.getByText('0001 × 0002', { selector: '.conflict-pair' })).toBeInTheDocument());
    expect(container.querySelector('.check-summary')!.textContent).toMatch(/Checked\s+2\s+visible/i);
  });
});
