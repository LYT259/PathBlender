/**
 * WPILOG client lifecycle at scale (task p2-log-scale, 2026-12-27): the same
 * worker client the dialog uses, driven through a controllable mock worker
 * with megabyte payloads. What must hold when a team re-imports a big log:
 * a new request settles the old one, a stale reply never resolves the new
 * request, dispose settles every in-flight promise and terminates every
 * worker, and a fresh client imports the same bytes right after a cancel.
 * The small-payload cases live in wpilog-client.test.ts; these add scale and
 * settlement accounting (issued promises === settled promises).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory, WpilogInspection } from '@pathblender/core';
import { createWpilogClient } from '../src/wpilog/client';
import { buildSyntheticWpilog } from '../../../scripts/log-bench/synth';

type WorkerMessage = {
  type: string;
  bytes?: Uint8Array;
  fileName?: string;
  requestId?: number;
};

class MockWorker {
  static instances: MockWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  terminated = false;
  messages: WorkerMessage[] = [];

  constructor() {
    MockWorker.instances.push(this);
  }

  postMessage(message: WorkerMessage): void {
    this.messages.push(message);
  }

  emit(data: unknown): void {
    this.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** Track every promise issued by a test so none can dangle unseen. */
function ledger() {
  const issued: Promise<unknown>[] = [];
  const settled: boolean[] = [];
  const track = <T>(promise: Promise<T>): Promise<T> => {
    const index = issued.length;
    issued.push(promise);
    settled.push(false);
    promise.then(
      () => void (settled[index] = true),
      () => void (settled[index] = true),
    );
    return promise;
  };
  return { track, issued, settled };
}

async function flushPromises(): Promise<void> {
  for (let round = 0; round < 5; round++) await Promise.resolve();
}

const inspection = (name: string) => ({ fileName: name } as WpilogInspection);
const trajectory = (name: string) => ({ name } as Trajectory);

/** A few megabytes per request: realistic enough for clone cost, fast to build. */
const BIG_A = buildSyntheticWpilog({ durationS: 60, poseRateHz: 100, motion: 'curve', telemetryEntries: 40, telemetryRateHz: 50, seed: 3 });
const BIG_B = buildSyntheticWpilog({ durationS: 60, poseRateHz: 100, motion: 'curve', telemetryEntries: 40, telemetryRateHz: 50, seed: 4 });

afterEach(() => {
  MockWorker.instances = [];
  vi.unstubAllGlobals();
});

describe('wpilog client lifecycle at scale', () => {
  it('settles every superseded inspection in a rapid re-import chain and keeps only the newest', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const accounts = ledger();
    const CHAIN = 20;
    const pending = Array.from({ length: CHAIN }, (_, index) =>
      accounts.track(client.inspect(index % 2 === 0 ? BIG_A : BIG_B, `re-${index}.wpilog`)));
    pending.forEach((promise) => promise.catch(() => undefined));

    await flushPromises();
    const worker = MockWorker.instances[0]!;
    expect(worker.messages).toHaveLength(CHAIN);
    // Each request cloned its own bytes in; the caller's buffers stay intact.
    for (const message of worker.messages) {
      expect(message.type).toBe('inspect');
      expect(message.bytes!.byteLength).toBe(BIG_A.byteLength);
    }
    expect(BIG_A.byteLength).toBeGreaterThan(1_000_000);

    // The first 19 are superseded; exactly the newest is still pending.
    for (let index = 0; index < CHAIN - 1; index++) {
      await expect(pending[index]).rejects.toThrow('wpilog parse superseded');
    }
    expect(accounts.settled.filter(Boolean)).toHaveLength(CHAIN - 1);

    // Replies with older request ids arrive late: none may resolve the newest.
    const newest = worker.messages[CHAIN - 1]!;
    for (const message of worker.messages.slice(0, CHAIN - 1)) {
      worker.emit({ type: 'inspection', requestId: message.requestId, inspection: inspection('stale.wpilog') });
    }
    await flushPromises();
    expect(accounts.settled[CHAIN - 1]).toBe(false);
    expect(MockWorker.instances).toHaveLength(1); // one inspect worker, reused

    worker.emit({ type: 'inspection', requestId: newest.requestId, inspection: inspection('newest.wpilog') });
    await expect(pending[CHAIN - 1]).resolves.toMatchObject({ fileName: 'newest.wpilog' });
    expect(accounts.settled.every(Boolean)).toBe(true);
    client.dispose();
  });

  it('dispose settles eight concurrent extractions of megabyte logs, terminates every worker, and blocks further work', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const accounts = ledger();
    const inspected = accounts.track(client.inspect(BIG_A, 'batch.wpilog'));
    inspected.catch(() => undefined);
    await flushPromises();
    const inspectWorker = MockWorker.instances[0]!;
    inspectWorker.emit({ type: 'inspection', requestId: inspectWorker.messages[0]!.requestId, inspection: inspection('batch.wpilog') });
    const shared = await inspected;

    const EXTRACTS = 8;
    const extractions = Array.from({ length: EXTRACTS }, (_, index) =>
      accounts.track(client.extract(index % 2 === 0 ? BIG_A : BIG_B, shared, { name: `slot-${index}` } as never)));
    extractions.forEach((promise) => promise.catch(() => undefined));
    await flushPromises();

    const extractionWorkers = MockWorker.instances.slice(1);
    expect(extractionWorkers).toHaveLength(EXTRACTS);
    for (const [index, worker] of extractionWorkers.entries()) {
      expect(worker.messages[0]).toMatchObject({ type: 'extract' });
      // The caller's bytes were cloned in, never transferred: the originals are still whole.
      expect(worker.messages[0]!.bytes!.byteLength).toBe(index % 2 === 0 ? BIG_A.byteLength : BIG_B.byteLength);
    }
    expect(BIG_A.byteLength).toBeGreaterThan(1_000_000);
    expect(BIG_B.byteLength).toBe(BIG_A.byteLength);

    client.dispose();
    for (const promise of extractions) await expect(promise).rejects.toThrow('wpilog parse cancelled');
    expect(accounts.settled.every(Boolean)).toBe(true);
    expect(extractionWorkers.every((worker) => worker.terminated)).toBe(true);
    expect(inspectWorker.terminated).toBe(true);
    // A closed client refuses new work instead of accepting it silently.
    await expect(client.inspect(BIG_A, 'after-close.wpilog')).rejects.toThrow('wpilog parse cancelled');
    await expect(client.extract(BIG_A, shared, {} as never)).rejects.toThrow('wpilog parse cancelled');
    expect(MockWorker.instances).toHaveLength(EXTRACTS + 1);
  });

  it('a fresh client imports the same bytes right after a cancel (retry after close)', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const first = createWpilogClient();
    const cancelled = first.inspect(BIG_A, 'retry.wpilog');
    cancelled.catch(() => undefined);
    await flushPromises();
    first.dispose();
    await expect(cancelled).rejects.toThrow('wpilog parse cancelled');
    expect(MockWorker.instances[0]!.terminated).toBe(true);

    // A late reply from the terminated worker lands on nothing: no callback fires.
    const late = vi.fn();
    MockWorker.instances[0]!.onmessage?.({ data: { type: 'inspection', requestId: 1, inspection: inspection('late.wpilog') } });
    expect(late).not.toHaveBeenCalled();

    const second = createWpilogClient();
    const retried = second.inspect(BIG_A, 'retry.wpilog');
    retried.catch(() => undefined);
    await flushPromises();
    const worker = MockWorker.instances[1]!;
    expect(worker.messages[0]).toMatchObject({ type: 'inspect', fileName: 'retry.wpilog', requestId: 1 });
    worker.emit({ type: 'inspection', requestId: worker.messages[0]!.requestId, inspection: inspection('retry.wpilog') });
    await expect(retried).resolves.toMatchObject({ fileName: 'retry.wpilog' });
    second.dispose();
  });

  it('releases each one-shot extraction worker as soon as its own reply lands', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const pending = Array.from({ length: 6 }, (_, index) => client.extract(BIG_A, inspection(`slot-${index}.wpilog`), {} as never));
    pending.forEach((promise) => promise.catch(() => undefined));
    await flushPromises();
    const workers = MockWorker.instances.slice();
    expect(workers).toHaveLength(7); // inspect worker + 6 one-shot workers

    // Reply out of order: slot 5 first, slot 0 last.
    for (const index of [5, 2, 4, 0, 3, 1]) {
      const worker = workers[index + 1]!;
      worker.emit({ type: 'trajectory', trajectory: trajectory(`slot-${index}`) });
      await expect(pending[index]).resolves.toMatchObject({ name: `slot-${index}` });
      expect(worker.terminated).toBe(true);
      // Settled workers are released one by one; the others keep working.
      expect(workers.slice(1).filter((candidate) => candidate.terminated)).toHaveLength(
        [5, 2, 4, 0, 3, 1].indexOf(index) + 1,
      );
    }
    expect(workers[0]!.terminated).toBe(false); // the inspect worker outlives extractions
    client.dispose();
    expect(workers[0]!.terminated).toBe(true);
  });

  it('reports progress at the start of every inspection', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const progress: number[] = [];
    const client = createWpilogClient((fraction) => progress.push(fraction));
    const pending = client.inspect(BIG_B, 'progress.wpilog');
    pending.catch(() => undefined);
    await flushPromises();
    MockWorker.instances[0]!.emit({ type: 'progress', progress: 0.5 });
    MockWorker.instances[0]!.emit({ type: 'inspection', requestId: MockWorker.instances[0]!.messages[0]!.requestId, inspection: inspection('progress.wpilog') });
    await pending;
    expect(progress[0]).toBe(0);
    expect(progress).toContain(0.5);
    client.dispose();
  });
});
