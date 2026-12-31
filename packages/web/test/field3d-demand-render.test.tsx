/**
 * Regression test for #497:
 * 1. Hovering the ViewCube must NEVER trigger a full main 3D scene re-render;
 *    only actual hover-region transitions redraw the 110×110 ViewCube canvas.
 * 2. FieldCanvas3D must schedule requestAnimationFrame on demand — zero idle
 *    60 Hz rAF loop while hidden (active=false) or once a 3D frame has settled.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { REBUILT_2026 } from '@pathblender/core';
import { ThemeProvider } from '../src/theme';
import { I18nProvider } from '../src/i18n';

interface FakeRendererRecord {
  domElement: HTMLCanvasElement;
  render: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

const renderers: FakeRendererRecord[] = [];
const mockIntersect = vi.fn<() => Array<{ uv: { x: number; y: number }; face: { materialIndex: number } }>>();

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three');
  class FakeWebGLRenderer {
    domElement: HTMLCanvasElement;
    shadowMap = { enabled: false, type: 0, autoUpdate: true, needsUpdate: false };
    capabilities = { getMaxAnisotropy: () => 1 };
    private pixelRatio = 1;
    render = vi.fn();
    dispose = vi.fn();
    setPixelRatio = vi.fn((r: number) => { this.pixelRatio = r; });
    getPixelRatio = vi.fn(() => this.pixelRatio);
    setSize = vi.fn();
    constructor(opts?: { canvas?: HTMLCanvasElement }) {
      this.domElement = opts?.canvas ?? document.createElement('canvas');
      renderers.push({ domElement: this.domElement, render: this.render, dispose: this.dispose });
    }
  }
  class FakeRaycaster extends actual.Raycaster {
    override intersectObject(): never[] {
      return mockIntersect() as unknown as never[];
    }
  }
  return { ...actual, WebGLRenderer: FakeWebGLRenderer, Raycaster: FakeRaycaster };
});

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    load(_url: string, _onLoad: unknown, _onProgress?: unknown, onError?: () => void) {
      onError?.();
    }
  },
}));

import { FieldCanvas3D } from '../src/components/FieldCanvas3D';

function createRafDriver() {
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  const requestSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
    pending.delete(id);
  });
  const flushOne = () => {
    const entries = [...pending.entries()];
    pending.clear();
    for (const [, cb] of entries) cb(performance.now());
    return entries.length;
  };
  const drain = (maxFrames = 10) => {
    let count = 0;
    while (pending.size > 0 && count < maxFrames) {
      flushOne();
      count++;
    }
    return count;
  };
  return {
    pending,
    requestSpy,
    cancelSpy,
    flushOne,
    drain,
    restore: () => {
      requestSpy.mockRestore();
      cancelSpy.mockRestore();
    },
  };
}

describe('FieldCanvas3D demand-driven render & ViewCube hover isolation (#497)', () => {
  let raf: ReturnType<typeof createRafDriver>;
  let getContextSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    renderers.length = 0;
    mockIntersect.mockReset().mockReturnValue([]);
    raf = createRafDriver();
    const ctx2d = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'canvas') return {};
          if (prop === 'measureText') return () => ({ width: 0 });
          if (prop === 'createLinearGradient') return () => ({ addColorStop: () => {} });
          return () => undefined;
        },
        set: () => true,
      },
    ) as unknown as CanvasRenderingContext2D;
    getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      ((kind: string) => (kind === '2d' ? ctx2d : null)) as HTMLCanvasElement['getContext'],
    );
  });

  afterEach(() => {
    cleanup();
    raf.restore();
    getContextSpy.mockRestore();
  });

  it('does not run an idle rAF loop while hidden (active=false) or after settling in 3D', () => {
    const emptyRobots: never[] = [];
    const ui = (active: boolean) => (
      <I18nProvider>
        <ThemeProvider>
          <FieldCanvas3D field={REBUILT_2026} robots={emptyRobots} currentT={0} active={active} />
        </ThemeProvider>
      </I18nProvider>
    );

    const { rerender } = render(ui(false));
    expect(renderers).toHaveLength(2);
    // Parked in 2D mode: zero continuous rAF callbacks queued.
    expect(raf.pending.size).toBe(0);

    // Activate 3D: schedules and settles cleanly back to 0 queued rAFs.
    rerender(ui(true));
    expect(raf.pending.size).toBe(1);
    const frames = raf.drain(5);
    expect(frames).toBeGreaterThanOrEqual(1);
    expect(frames).toBeLessThan(5);
    expect(raf.pending.size).toBe(0);

    const mainRenderer = renderers[0]!;
    const mainCountAfterSettle = mainRenderer.render.mock.calls.length;
    expect(mainCountAfterSettle).toBeGreaterThanOrEqual(1);

    // Switching back to 2D cancels/stops rAF cleanly with no extra renders.
    rerender(ui(false));
    expect(raf.pending.size).toBe(0);
    expect(mainRenderer.render).toHaveBeenCalledTimes(mainCountAfterSettle);
  });

  it('ViewCube hover redraws only the ViewCube on actual region change and never re-renders the main 3D scene', () => {
    render(
      <I18nProvider>
        <ThemeProvider>
          <FieldCanvas3D field={REBUILT_2026} robots={[]} currentT={0} active />
        </ThemeProvider>
      </I18nProvider>,
    );
    expect(renderers).toHaveLength(2);
    const mainRenderer = renderers[0]!;
    const cubeRenderer = renderers[1]!;

    raf.drain(5);
    expect(raf.pending.size).toBe(0);
    mainRenderer.render.mockClear();
    cubeRenderer.render.mockClear();

    const cubeCanvas = cubeRenderer.domElement;
    cubeCanvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 110, height: 110, right: 110, bottom: 110, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    // 1) Moving over empty space (null -> null): zero renders, zero rAF.
    mockIntersect.mockReturnValue([]);
    cubeCanvas.dispatchEvent(new Event('pointermove'));
    expect(raf.pending.size).toBe(0);
    expect(mainRenderer.render).not.toHaveBeenCalled();
    expect(cubeRenderer.render).not.toHaveBeenCalled();

    // 2) Entering Top face center (face index 2, uv 0.5/0.5): redraws ONLY ViewCube once.
    mockIntersect.mockReturnValue([{ face: { materialIndex: 2 }, uv: { x: 0.5, y: 0.5 } }]);
    cubeCanvas.dispatchEvent(new Event('pointermove'));
    expect(raf.pending.size).toBe(1);
    raf.drain(5);
    expect(raf.pending.size).toBe(0);
    expect(mainRenderer.render).not.toHaveBeenCalled();
    expect(cubeRenderer.render).toHaveBeenCalledTimes(1);

    // 3) Repeated pointer moves within the SAME face: zero renders, zero rAF.
    for (let i = 0; i < 20; i++) {
      cubeCanvas.dispatchEvent(new Event('pointermove'));
    }
    expect(raf.pending.size).toBe(0);
    expect(mainRenderer.render).not.toHaveBeenCalled();
    expect(cubeRenderer.render).toHaveBeenCalledTimes(1);

    // 4) Leaving to passive/empty space: redraws ONLY ViewCube once more, still 0 main renders.
    mockIntersect.mockReturnValue([]);
    cubeCanvas.dispatchEvent(new Event('pointerleave'));
    expect(raf.pending.size).toBe(1);
    raf.drain(5);
    expect(raf.pending.size).toBe(0);
    expect(mainRenderer.render).not.toHaveBeenCalled();
    expect(cubeRenderer.render).toHaveBeenCalledTimes(2);

    // 5) Clicking a ViewCube face starts flyTo tween -> wakes rAF, renders main scene, and sleeps once done.
    let fakeNow = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      mockIntersect.mockReturnValue([{ face: { materialIndex: 2 }, uv: { x: 0.5, y: 0.5 } }]);
      cubeCanvas.dispatchEvent(new Event('pointerdown'));
      expect(raf.pending.size).toBe(1);
      fakeNow = 1150; // mid-tween (t = 0.5)
      raf.flushOne();
      expect(mainRenderer.render).toHaveBeenCalledTimes(1);
      expect(raf.pending.size).toBe(1); // still animating
      fakeNow = 1400; // past 300ms tween duration
      raf.drain(5);
      expect(mainRenderer.render.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(raf.pending.size).toBe(0); // back to sleep after tween finishes
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('waking from idle on trackpad pinch resets lastFrameT so pinch chase eases across multiple frames', () => {
    let fakeNow = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      render(
        <I18nProvider>
          <ThemeProvider>
            <FieldCanvas3D field={REBUILT_2026} robots={[]} currentT={0} active />
          </ThemeProvider>
        </I18nProvider>,
      );
      const mainRenderer = renderers[0]!;
      raf.drain(5);
      expect(raf.pending.size).toBe(0);
      mainRenderer.render.mockClear();

      const canvas = mainRenderer.domElement;
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

      // Stay idle for 10 seconds so any stale lastFrameT would cause dt=10000ms.
      fakeNow = 11_000;
      const gStart = Object.assign(new Event('gesturestart', { cancelable: true }), {
        scale: 1,
        clientX: 400,
        clientY: 300,
      });
      const gChange = Object.assign(new Event('gesturechange', { cancelable: true }), {
        scale: 1.5,
        clientX: 400,
        clientY: 300,
      });
      canvas.dispatchEvent(gStart);
      canvas.dispatchEvent(gChange);
      expect(raf.pending.size).toBe(1);

      // First frame 16ms later must NOT snap-consume the whole pinch chase in one step.
      fakeNow = 11_016;
      raf.flushOne();
      expect(mainRenderer.render).toHaveBeenCalledTimes(1);
      expect(raf.pending.size).toBe(1);

      // Stepping at 16ms intervals eases smoothly across multiple frames then sleeps cleanly.
      let extraFrames = 0;
      while (raf.pending.size > 0 && extraFrames < 80) {
        fakeNow += 16;
        raf.flushOne();
        extraFrames++;
      }
      expect(extraFrames).toBeGreaterThanOrEqual(3);
      expect(raf.pending.size).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
