import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory, WpilogInspection } from '@pathblender/core';
import { createWpilogClient } from '../src/wpilog/client';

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

function inspection(name: string): WpilogInspection {
  return { fileName: name } as WpilogInspection;
}

function trajectory(name: string): Trajectory {
  return { name } as Trajectory;
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  MockWorker.instances = [];
  vi.unstubAllGlobals();
});

describe('wpilog worker client reliability', () => {
  it('rejects a superseded inspection instead of leaving it pending', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    let firstSettled = false;
    const first = client.inspect(new Uint8Array([1]), 'old.wpilog').finally(() => {
      firstSettled = true;
    });
    first.catch(() => undefined);
    client.inspect(new Uint8Array([2]), 'new.wpilog').catch(() => undefined);

    await flushPromises();
    expect(firstSettled).toBe(true);
    await expect(first).rejects.toThrow('wpilog parse superseded');
    client.dispose();
  });

  it('never resolves the latest inspection from an old worker reply', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const first = client.inspect(new Uint8Array([1]), 'old.wpilog');
    first.catch(() => undefined);
    const second = client.inspect(new Uint8Array([2]), 'new.wpilog');
    const worker = MockWorker.instances[0]!;
    const oldRequest = worker.messages[0]!;
    const newRequest = worker.messages[1]!;

    worker.emit({ type: 'inspection', requestId: oldRequest.requestId, inspection: inspection('old.wpilog') });
    worker.emit({ type: 'inspection', requestId: newRequest.requestId, inspection: inspection('new.wpilog') });
    await expect(second).resolves.toEqual(inspection('new.wpilog'));
    client.dispose();
  });

  it('terminates inspection and rejects its promise on dispose', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    let settled = false;
    const pending = client.inspect(new Uint8Array([1]), 'large.wpilog').finally(() => {
      settled = true;
    });
    pending.catch(() => undefined);

    client.dispose();
    await flushPromises();
    expect(MockWorker.instances[0]!.terminated).toBe(true);
    expect(settled).toBe(true);
    await expect(pending).rejects.toThrow('wpilog parse cancelled');
    await expect(client.inspect(new Uint8Array([2]), 'next.wpilog')).rejects.toThrow('wpilog parse cancelled');
  });

  it('terminates every live extraction and rejects all of them on dispose', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const first = client.extract(new Uint8Array([1]), inspection('a.wpilog'), {} as never);
    const second = client.extract(new Uint8Array([2]), inspection('b.wpilog'), {} as never);
    first.catch(() => undefined);
    second.catch(() => undefined);
    const extractionWorkers = MockWorker.instances.slice(1);

    client.dispose();
    await expect(first).rejects.toThrow('wpilog parse cancelled');
    await expect(second).rejects.toThrow('wpilog parse cancelled');
    expect(extractionWorkers).toHaveLength(2);
    expect(extractionWorkers.every((worker) => worker.terminated)).toBe(true);
    expect(MockWorker.instances[0]!.terminated).toBe(true);
  });

  it('keeps concurrent extraction replies with their own selections and releases each worker', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const client = createWpilogClient();
    const first = client.extract(new Uint8Array([1]), inspection('a.wpilog'), {} as never);
    const second = client.extract(new Uint8Array([2]), inspection('b.wpilog'), {} as never);
    const firstWorker = MockWorker.instances[1]!;
    const secondWorker = MockWorker.instances[2]!;

    secondWorker.emit({ type: 'trajectory', trajectory: trajectory('second') });
    firstWorker.emit({ type: 'trajectory', trajectory: trajectory('first') });
    await expect(first).resolves.toEqual(trajectory('first'));
    await expect(second).resolves.toEqual(trajectory('second'));
    expect(firstWorker.terminated).toBe(true);
    expect(secondWorker.terminated).toBe(true);
    client.dispose();
  });
});
