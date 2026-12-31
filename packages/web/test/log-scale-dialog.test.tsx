/**
 * WPILOG import dialog with match-sized synthetic logs (task p2-log-scale,
 * 2026-12-27). The real dialog component runs against a scripted stand-in
 * for the Web Worker that speaks the same protocol as
 * packages/web/src/wpilog/worker.ts and runs the real core functions, so
 * every path here is the worker-client path a browser takes (jsdom alone
 * would fall back to the synchronous client). Covered: a full import of a
 * megabyte log, repeated imports, cancel while a big log is still being
 * read, a late reply after cancel, reopening on the same bytes, a batch
 * cancelled mid-extraction, and a second log dropped while the first is
 * still open.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractWpilogTrajectory as extractCore, inspectWpilog as inspectCore, REBUILT_2026 } from '@pathblender/core';
import type { WpilogExtractionSelection, WpilogInspection } from '@pathblender/core';
import { I18nProvider } from '../src/i18n';
import { WpilogImportDialog } from '../src/wpilog/WpilogImportDialog';
import type { WpilogImportResult } from '../src/wpilog/WpilogImportDialog';
import { buildSyntheticWpilog } from '../../../scripts/log-bench/synth';

type WorkerMessage =
  | { type: 'inspect'; bytes: Uint8Array; fileName: string; requestId: number }
  | { type: 'extract'; bytes: Uint8Array; inspection: WpilogInspection; selection: WpilogExtractionSelection };

type Behavior = (worker: ScriptedWorker, message: WorkerMessage) => void;

/** Protocol-faithful stand-in for the Web Worker; replies are scripted per test. */
class ScriptedWorker {
  static instances: ScriptedWorker[] = [];
  static behavior: Behavior = () => undefined;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  terminated = false;
  messages: WorkerMessage[] = [];

  constructor() {
    ScriptedWorker.instances.push(this);
  }

  postMessage(message: WorkerMessage): void {
    this.messages.push(message);
    ScriptedWorker.behavior(this, message);
  }

  reply(data: unknown): void {
    this.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** What the real worker body does: parse with core and post the result back. */
function liveBehavior(worker: ScriptedWorker, message: WorkerMessage): void {
  if (message.type === 'inspect') {
    queueMicrotask(() => worker.reply({ type: 'inspection', requestId: message.requestId, inspection: inspectCore(message.bytes, message.fileName) }));
  } else {
    queueMicrotask(() => worker.reply({ type: 'trajectory', trajectory: extractCore(message.bytes, message.inspection, message.selection) }));
  }
}

/** Parses with core but posts nothing until the test says so. */
function parseAndHold(worker: ScriptedWorker, message: WorkerMessage): void {
  if (message.type === 'inspect') {
    void inspectCore(message.bytes, message.fileName);
  } else {
    void extractCore(message.bytes, message.inspection, message.selection);
  }
}

const MATCH_2M = buildSyntheticWpilog({ durationS: 150, poseRateHz: 100, motion: 'curve', telemetryEntries: 40, telemetryRateHz: 10, decoyTarget: true, autoSpans: [{ startS: 1, endS: 16 }] });
const MATCH_7M = buildSyntheticWpilog({ durationS: 150, poseRateHz: 100, motion: 'curve', telemetryEntries: 120, telemetryRateHz: 20, decoyTarget: true, autoSpans: [{ startS: 1, endS: 16 }] });

const incoming = (bytes: Uint8Array, relPath: string) => ({ file: new File([bytes], relPath), relPath });
const importButton = () => document.querySelector('.wpilog-actions button.accent') as HTMLButtonElement;
const cancelButton = () => document.querySelector('.wpilog-actions button:not(.accent)') as HTMLButtonElement;

afterEach(() => {
  ScriptedWorker.instances = [];
  ScriptedWorker.behavior = () => undefined;
  vi.unstubAllGlobals();
});

async function waitReady(): Promise<void> {
  await waitFor(() => expect(screen.getAllByRole('radio').length).toBeGreaterThan(2), { timeout: 15000 });
  await waitFor(() => expect(importButton().disabled).toBe(false), { timeout: 15000 });
}

describe('WpilogImportDialog with match-sized logs', () => {
  it('imports a 1.7 MB match log through the worker-client path and lands every auto sample', async () => {
    vi.stubGlobal('Worker', ScriptedWorker);
    ScriptedWorker.behavior = liveBehavior;
    expect(MATCH_2M.byteLength).toBeGreaterThan(1_500_000);
    const results: WpilogImportResult[] = [];
    const view = render(<I18nProvider><WpilogImportDialog
      files={[incoming(MATCH_2M, 'match.wpilog')]}
      field={REBUILT_2026}
      onDone={(result) => results.push(result)}
      onCancel={() => view.unmount()}
    /></I18nProvider>);
    await waitReady();
    fireEvent.click(importButton());
    await waitFor(() => expect(results).toHaveLength(1), { timeout: 15000 });
    const result = results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.routes.map((route) => route.relPath)).toEqual(['match.wpilog']);
    const trajectory = result.routes[0]!.trajectory;
    // The 15 s auto window at 100 Hz, rebased to t=0, measured pose (not the decoy).
    expect(trajectory.source).toBe('wpilog');
    expect(trajectory.samples).toHaveLength(1501);
    expect(trajectory.samples[0]!.t).toBeCloseTo(0, 6);
    expect(trajectory.durationS).toBeCloseTo(15, 6);
    expect(trajectory.gaps ?? []).toHaveLength(0);
    // One inspect worker and one one-shot extraction worker, both released.
    expect(ScriptedWorker.instances).toHaveLength(2);
    expect(ScriptedWorker.instances[1]!.terminated).toBe(true);
    view.unmount();
    expect(ScriptedWorker.instances.every((worker) => worker.terminated)).toBe(true);
  });

  it('five consecutive imports of the same big log land the same route and release every worker', async () => {
    vi.stubGlobal('Worker', ScriptedWorker);
    ScriptedWorker.behavior = liveBehavior;
    const seen: Array<{ samples: number; firstX: number; lastX: number }> = [];
    for (let round = 0; round < 5; round++) {
      const results: WpilogImportResult[] = [];
      const view = render(<I18nProvider><WpilogImportDialog
        files={[incoming(MATCH_7M, `again-${round}.wpilog`)]}
        field={REBUILT_2026}
        onDone={(result) => results.push(result)}
        onCancel={() => view.unmount()}
      /></I18nProvider>);
      await waitReady();
      fireEvent.click(importButton());
      await waitFor(() => expect(results).toHaveLength(1), { timeout: 20000 });
      const trajectory = results[0]!.routes[0]!.trajectory;
      expect(results[0]!.failures).toEqual([]);
      seen.push({ samples: trajectory.samples.length, firstX: trajectory.samples[0]!.x, lastX: trajectory.samples.at(-1)!.x });
      view.unmount();
      // Nothing from this round is still alive before the next one starts.
      expect(ScriptedWorker.instances.every((worker) => worker.terminated)).toBe(true);
      expect(ScriptedWorker.instances).toHaveLength((round + 1) * 2);
    }
    expect(seen.every((entry) => entry.samples === 1501)).toBe(true);
    expect(new Set(seen.map((entry) => entry.firstX)).size).toBe(1);
    expect(new Set(seen.map((entry) => entry.lastX)).size).toBe(1);
  });

  it('cancel while a 7 MB log is still being read terminates the worker; a late reply writes nothing; the same log imports on reopen', async () => {
    vi.stubGlobal('Worker', ScriptedWorker);
    ScriptedWorker.behavior = parseAndHold;
    const done = vi.fn();
    const cancelled = vi.fn();
    let queue: Array<ReturnType<typeof incoming>> | null = [incoming(MATCH_7M, 'slow.wpilog')];
    const view = render(<I18nProvider><WpilogImportDialog
      files={queue}
      field={REBUILT_2026}
      onDone={done}
      onCancel={() => { cancelled(); queue = null; }}
    /></I18nProvider>);
    // The inspection request is out, the panel is not up yet.
    await waitFor(() => expect(ScriptedWorker.instances).toHaveLength(1), { timeout: 10000 });
    await waitFor(() => expect(ScriptedWorker.instances[0]!.messages).toHaveLength(1), { timeout: 10000 });
    expect(document.querySelector('.wpilog-panel')).toBeNull();

    fireEvent.click(cancelButton());
    expect(cancelled).toHaveBeenCalledTimes(1);
    // The app closes the dialog on cancel; the unmount is what disposes the client.
    view.unmount();
    expect(ScriptedWorker.instances[0]!.terminated).toBe(true);
    // The read finishes after the cancel: the reply lands on a dead dialog.
    const lateInspection = inspectCore(MATCH_7M, 'slow.wpilog');
    ScriptedWorker.instances[0]!.reply({ type: 'inspection', requestId: 1, inspection: lateInspection });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).not.toHaveBeenCalled();
    expect(document.querySelector('.wpilog-dialog')).toBeNull();

    // Reopen on the very same bytes with a worker that answers: it imports.
    ScriptedWorker.behavior = liveBehavior;
    const results: WpilogImportResult[] = [];
    const reopened = render(<I18nProvider><WpilogImportDialog
      files={[incoming(MATCH_7M, 'slow.wpilog')]}
      field={REBUILT_2026}
      onDone={(result) => results.push(result)}
      onCancel={() => undefined}
    /></I18nProvider>);
    await waitReady();
    fireEvent.click(importButton());
    await waitFor(() => expect(results).toHaveLength(1), { timeout: 20000 });
    expect(results[0]!.routes[0]!.trajectory.samples).toHaveLength(1501);
    expect(results[0]!.failures).toEqual([]);
    reopened.unmount();
    expect(ScriptedWorker.instances.every((worker) => worker.terminated)).toBe(true);
  });

  it('a batch cancelled during the second extraction imports nothing and terminates the live extraction', async () => {
    vi.stubGlobal('Worker', ScriptedWorker);
    let extractions = 0;
    ScriptedWorker.behavior = (worker, message) => {
      if (message.type === 'inspect') {
        liveBehavior(worker, message);
        return;
      }
      extractions += 1;
      // The first file's extraction answers; the second one hangs until cancelled.
      if (extractions === 1) liveBehavior(worker, message);
    };
    const done = vi.fn();
    const cancelled = vi.fn();
    const view = render(<I18nProvider><WpilogImportDialog
      files={[incoming(MATCH_2M, 'a.wpilog'), incoming(MATCH_2M, 'b.wpilog'), incoming(MATCH_2M, 'c.wpilog')]}
      field={REBUILT_2026}
      onDone={done}
      onCancel={() => { cancelled(); view.unmount(); }}
    /></I18nProvider>);
    await waitReady();
    fireEvent.click(importButton());
    // inspect worker + extraction 1 (settled) + extraction 2 (hanging).
    await waitFor(() => expect(ScriptedWorker.instances).toHaveLength(3), { timeout: 20000 });
    expect(ScriptedWorker.instances[1]!.terminated).toBe(true);
    expect(ScriptedWorker.instances[2]!.terminated).toBe(false);

    fireEvent.click(cancelButton());
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(ScriptedWorker.instances[2]!.terminated).toBe(true);
    // The hanging extraction's reply arrives after the cancel: nothing fires.
    ScriptedWorker.instances[2]!.reply({ type: 'trajectory', trajectory: { samples: [] } as never });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).not.toHaveBeenCalled();
    expect(extractions).toBe(2); // the third file was never started
    expect(ScriptedWorker.instances.every((worker) => worker.terminated)).toBe(true);
  });

  it('a second log dropped while the first is still being read gets its own slot; both import', async () => {
    vi.stubGlobal('Worker', ScriptedWorker);
    ScriptedWorker.behavior = parseAndHold;
    const done = vi.fn();
    const files = [incoming(MATCH_2M, 'first.wpilog')];
    const view = render(<I18nProvider><WpilogImportDialog
      files={files}
      field={REBUILT_2026}
      onDone={done}
      onCancel={() => undefined}
    /></I18nProvider>);
    await waitFor(() => expect(ScriptedWorker.instances[0]!.messages).toHaveLength(1), { timeout: 10000 });
    // The queue grows while the dialog is open: the second file is queued behind the first.
    view.rerender(<I18nProvider><WpilogImportDialog
      files={[...files, incoming(MATCH_2M, 'second.wpilog')]}
      field={REBUILT_2026}
      onDone={done}
      onCancel={() => undefined}
    /></I18nProvider>);
    expect(document.querySelectorAll('.wpilog-file')).toHaveLength(2);
    const inspectWorker = ScriptedWorker.instances[0]!;
    // The first read completes, then the queue starts the second one.
    inspectWorker.reply({ type: 'inspection', requestId: 1, inspection: inspectCore(MATCH_2M, 'first.wpilog') });
    await waitFor(() => expect(inspectWorker.messages).toHaveLength(2), { timeout: 10000 });
    expect(inspectWorker.messages[1]).toMatchObject({ type: 'inspect', fileName: 'second.wpilog', requestId: 2 });
    // A stale reply for the first request must not resolve the second.
    inspectWorker.reply({ type: 'inspection', requestId: 1, inspection: inspectCore(MATCH_2M, 'stale.wpilog') });
    inspectWorker.reply({ type: 'inspection', requestId: 2, inspection: inspectCore(MATCH_2M, 'second.wpilog') });
    await waitFor(() => expect(document.querySelectorAll('.wpilog-file')).toHaveLength(2), { timeout: 10000 });
    ScriptedWorker.behavior = liveBehavior; // extractions answer from here on
    await waitReady();
    fireEvent.click(importButton());
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1), { timeout: 20000 });
    const result = done.mock.calls[0]![0] as WpilogImportResult;
    expect(result.failures).toEqual([]);
    expect(result.routes.map((route) => route.relPath).sort()).toEqual(['first.wpilog', 'second.wpilog']);
    for (const route of result.routes) expect(route.trajectory.samples).toHaveLength(1501);
    view.unmount();
    expect(ScriptedWorker.instances.every((worker) => worker.terminated)).toBe(true);
  });
});
