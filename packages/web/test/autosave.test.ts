import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAutosave, saveAutosave } from '../src/autosave';
import {
  DEFAULT_GEOMETRY,
  deserializeSession,
  makeSession,
  parseGhostAuto,
  parseTraj,
  serializeSession,
  sessionDuration,
  type SessionTrajectory,
} from '@pathblender/core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SAMPLE = readFileSync(
  resolve(__dirname, '../../../samples/ghostauto/straight_run.ghostauto'),
  'utf-8',
);
// The #476 acceptance sample: 1.19651 s long, so a 0.5 s delay ends at 1.69651 s.
const SWERVE = readFileSync(
  resolve(__dirname, '../../../samples/traj/v3_swerve.traj'),
  'utf-8',
);
const SLOT = 'pb.autosave.v1';

const robots = (): SessionTrajectory[] => [
  makeSession(parseGhostAuto(SAMPLE, 'straight_run.ghostauto')),
];

// A user robot with a route library, so "the smaller shape" is observable.
const withLibrary = (): SessionTrajectory[] => [{
  ...robots()[0]!,
  routeOptions: Array.from({ length: 4 }, (_, i) => ({
    id: `r${i}`,
    relPath: `dir/r${i}.traj`,
    trajectory: { ...robots()[0]!.trajectory, id: `r${i}`, name: `r${i}` },
  })),
}];

beforeEach(() => {
  localStorage.clear();
});

describe('saveAutosave / loadAutosave', () => {
  it('round-trips a session with its field', () => {
    saveAutosave(robots(), 'rebuilt-2026');
    const back = loadAutosave();
    expect(back).not.toBeNull();
    expect(back!.fieldId).toBe('rebuilt-2026');
    expect(back!.robots).toHaveLength(1);
    expect(back!.robots[0]!.trajectory.name).toBe('Straight Run');
    expect(back!.robots[0]!.trajectory.geometry.lengthM).toBeCloseTo(0.9, 6);
  });

  it('an empty session clears the slot (next launch = welcome page)', () => {
    saveAutosave(robots(), 'rebuilt-2026');
    saveAutosave([], 'rebuilt-2026');
    expect(loadAutosave()).toBeNull();
  });

  it('round-trips the ui slot (selection, playhead, playback range)', () => {
    const rs = robots();
    const ui = { selectedId: rs[0]!.trajectory.id, t: 2.5, playbackRange: 'paths' as const };
    saveAutosave(rs, 'rebuilt-2026', undefined, ui);
    expect(loadAutosave()!.ui).toEqual(ui);
  });

  it('older autosaves without a ui slot restore with ui undefined', () => {
    localStorage.setItem('pb.autosave.v1', serializeSession(robots(), 'rebuilt-2026'));
    const back = loadAutosave();
    expect(back).not.toBeNull();
    expect(back!.ui).toBeUndefined();
  });

  it('round-trips check conditions and active warnings in the compact shape', () => {
    const rs = robots();
    rs[0]!.trajectory.warnings = ['named commands run in unknown time — not counted in the timeline'];
    const checkConditions = { toleranceS: 0.5, fieldVariant: 'andymark' } as const;
    expect(saveAutosave(rs, 'reefscape-2025', undefined, undefined, checkConditions)).toBe('saved');

    const text = localStorage.getItem('pb.autosave.v1')!;
    expect(text).not.toContain('\n');
    const stored = JSON.parse(text) as Record<string, unknown>;
    expect(stored.checks).toEqual(checkConditions);
    expect(stored.conflicts).toBeUndefined();
    expect(stored.collisionIntervals).toBeUndefined();
    const back = loadAutosave()!;
    expect(back.checks).toEqual({ ...checkConditions, issues: [] });
    expect(back.robots[0]!.trajectory.warnings).toEqual(rs[0]!.trajectory.warnings);
  });

  it('keeps conditions and active warnings when quota fallback strips route libraries', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('', { url: 'https://localhost/' });
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('Storage', dom.window.Storage);
    const real = localStorage.setItem.bind(localStorage);
    const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
    let refusals = 1;
    const setItem = vi.spyOn(owner, 'setItem').mockImplementation((k, v) => {
      if (refusals-- > 0) throw new DOMException('quota', 'QuotaExceededError');
      real(k, v);
    });
    try {
      const rs = withLibrary();
      rs[0]!.trajectory.warnings = ['active timing warning'];
      const checkConditions = { toleranceS: 0.5, fieldVariant: 'andymark' } as const;
      expect(saveAutosave(rs, 'reefscape-2025', undefined, undefined, checkConditions)).toBe('saved');
      const stored = JSON.parse(localStorage.getItem('pb.autosave.v1')!) as {
        checks?: unknown;
        robots: Array<{ warnings?: string[]; routeOptions?: unknown }>;
      };
      expect(stored.checks).toEqual(checkConditions);
      expect(stored.robots[0]!.routeOptions).toBeUndefined();
      expect(stored.robots[0]!.warnings).toEqual(['active timing warning']);
      const back = loadAutosave()!;
      expect(back.checks).toEqual({ ...checkConditions, issues: [] });
      expect(back.robots[0]!.trajectory.warnings).toEqual(['active timing warning']);
      expect(back.robots[0]!.routeOptions).toBeUndefined();
    } finally {
      setItem.mockRestore();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it('marks legacy autosaves with missing check conditions instead of reusing state', () => {
    localStorage.setItem('pb.autosave.v1', serializeSession(robots(), 'rebuilt-2026'));
    expect(loadAutosave()!.checks).toEqual({
      toleranceS: 0,
      fieldVariant: 'welded',
      issues: ['checks-missing'],
    });
  });

  it('missing slot and unusable blobs fall back to null', () => {
    expect(loadAutosave()).toBeNull();
    localStorage.setItem('pb.autosave.v1', 'not a session');
    expect(loadAutosave()).toBeNull();
  });

  it('quota overflow never throws: it sheds libraries, then warns', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('', { url: 'https://localhost/' });
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('Storage', dom.window.Storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const real = localStorage.setItem.bind(localStorage);
    const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
    // Refuse the first shape only: the retry must be the library-stripped one.
    let refusals = 1;
    const setItem = vi.spyOn(owner, 'setItem').mockImplementation((k, v) => {
      if (refusals-- > 0) throw new DOMException('quota', 'QuotaExceededError');
      real(k, v);
    });
    try {
      expect(() => saveAutosave(withLibrary(), 'rebuilt-2026')).not.toThrow();
      const stored = JSON.parse(localStorage.getItem('pb.autosave.v1')!) as { robots: Record<string, unknown>[] };
      expect(stored.robots[0]!.samples).toBeDefined();
      expect(stored.robots[0]!.routeOptions).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();

      // Nothing fits: the user hears about it instead of losing the session in
      // silence — the exact failure that went unnoticed for three days.
      refusals = 99;
      expect(() => saveAutosave(withLibrary(), 'rebuilt-2026')).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      setItem.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it('stores the compact autosave shape, not the shareable file shape', () => {
    // savedAt is stamped from the wall clock on every serializeSession
    // call; pin Date so a millisecond tick between the write and the
    // expected string cannot make the byte comparison flaky.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-02T12:00:00.000Z'));
    try {
      const rs = robots();
      saveAutosave(rs, 'rebuilt-2026');
      expect(localStorage.getItem('pb.autosave.v1')).toBe(
        serializeSession(rs, 'rebuilt-2026', undefined, { pretty: false }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // The welcome demo is what every user sees first, and its 22-route library
  // used to ride along in the autosave until the write exceeded the storage
  // quota and continuity died outright (user report 2026-10-06). jsdom has no
  // quota, so the budget is asserted on the byte size instead.
  it('keeps the welcome demo inside the storage budget', async () => {
    const { createWelcomeExample } = await import('../src/welcome-example');
    const example = createWelcomeExample().robots;
    expect(example.some((r) => (r.routeOptions?.length ?? 0) > 1)).toBe(true);
    saveAutosave(example, 'rebuilt-2026', undefined, { selectedId: example[0]!.trajectory.id, t: 1.5 });

    const text = localStorage.getItem('pb.autosave.v1')!;
    expect(text.length).toBeLessThan(400_000);
    expect(text).not.toContain('\n');
    const stored = JSON.parse(text) as { robots: { routeOptions?: unknown }[] };
    expect(stored.robots).toHaveLength(example.length);
    expect(stored.robots.every((r) => r.routeOptions === undefined)).toBe(true);

    // Still restorable, and the demo comes back with its library from the
    // current build (the App refresh replaces the trimmed entries).
    const back = loadAutosave();
    expect(back!.robots).toHaveLength(example.length);
    expect(back!.ui?.t).toBe(1.5);
  });

  it('reports saved when the full shape fits', () => {
    expect(saveAutosave(robots(), 'rebuilt-2026')).toBe('saved');
  });

  it('reports saved when only the library-stripped shape fits', async () => {
    // Reuse the withLibrary + refusals=1 spy setup from the existing quota test:
    // first setItem throws, the stripped retry writes.
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('', { url: 'https://localhost/' });
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('Storage', dom.window.Storage);
    const real = localStorage.setItem.bind(localStorage);
    const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
    let refusals = 1;
    const setItem = vi.spyOn(owner, 'setItem').mockImplementation((k, v) => {
      if (refusals-- > 0) throw new DOMException('quota', 'QuotaExceededError');
      real(k, v);
    });
    try {
      expect(saveAutosave(withLibrary(), 'rebuilt-2026')).toBe('saved');
    } finally {
      setItem.mockRestore();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it('reports failed when both shapes are refused', async () => {
    // refusals = ∞ spy: every setItem throws.
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('', { url: 'https://localhost/' });
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('Storage', dom.window.Storage);
    const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
    const setItem = vi.spyOn(owner, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      expect(saveAutosave(robots(), 'rebuilt-2026')).toBe('failed');
    } finally {
      setItem.mockRestore();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it('reports cleared when the session empties — even if removeItem throws', () => {
    const owner = Object.hasOwn(localStorage, 'removeItem') ? localStorage : Storage.prototype;
    const rm = vi.spyOn(owner, 'removeItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    try {
      expect(saveAutosave([], 'rebuilt-2026')).toBe('cleared');
    } finally { rm.mockRestore(); }
  });
});

// #476: the autosave slot is written from memory and read back through the
// core load boundary, so a legacy robot's start delay has to be legal on
// both sides — a refused slot falls back to null, a refused write never
// reaches storage, and a legal 0 / 0.5 s session round-trips exactly.
describe('legacy start delay at the autosave boundary (#476)', () => {
  const swerveRobots = (delay: number): SessionTrajectory[] => [
    { ...makeSession(parseTraj(SWERVE, 'v3_swerve.traj'), 0), startDelayS: delay },
  ];
  const abnormal = (value: unknown): SessionTrajectory[] =>
    [{ ...makeSession(parseTraj(SWERVE, 'v3_swerve.traj'), 0), startDelayS: value } as unknown as SessionTrajectory];
  /** A slot blob as an older build or a hand edit left it. */
  const slotWith = (edit: (file: { robots: Array<Record<string, unknown>> }) => void): string => {
    const file = JSON.parse(serializeSession(swerveRobots(0), 'rebuilt-2026')) as {
      robots: Array<Record<string, unknown>>;
    };
    edit(file);
    return JSON.stringify(file);
  };

  describe('loadAutosave', () => {
    it.each([
      ['string "abc"', 'abc'],
      ['negative -1', -1],
      ['null', null],
    ] as const)('a slot holding %s as startDelayS falls back to null without throwing', (_name, value) => {
      localStorage.setItem(SLOT, slotWith((file) => { file.robots[0]!.startDelayS = value; }));
      expect(() => loadAutosave()).not.toThrow();
      expect(loadAutosave()).toBeNull();
    });

    it('does not poison the next save: a legal session overwrites the refused slot and restores', () => {
      localStorage.setItem(SLOT, slotWith((file) => { file.robots[0]!.startDelayS = 'abc'; }));
      expect(loadAutosave()).toBeNull();
      expect(saveAutosave(swerveRobots(0.5), 'rebuilt-2026')).toBe('saved');
      const back = loadAutosave();
      expect(back).not.toBeNull();
      expect(back!.robots[0]!.startDelayS).toBe(0.5);
      expect(sessionDuration(back!.robots)).toBeCloseTo(1.69651, 9);
    });

    it('an old-format slot without the key restores with no delay', () => {
      localStorage.setItem(SLOT, slotWith((file) => { delete file.robots[0]!.startDelayS; }));
      const back = loadAutosave();
      expect(back).not.toBeNull();
      expect(back!.robots[0]!.startDelayS).toBe(0);
      expect(sessionDuration(back!.robots)).toBeCloseTo(1.19651, 9);
    });

    it.each([0, 0.5])('a legal %s s slot restores exactly', (delay) => {
      localStorage.setItem(SLOT, slotWith((file) => { file.robots[0]!.startDelayS = delay; }));
      const back = loadAutosave();
      expect(back!.robots[0]!.startDelayS).toBe(delay);
      expect(sessionDuration(back!.robots)).toBeCloseTo(delay + 1.19651, 9);
    });
  });

  describe('saveAutosave', () => {
    it.each([0, 0.5])('a legal %s s session saves and restores completely, ui slot included', (delay) => {
      const rs = swerveRobots(delay);
      const ui = { selectedId: rs[0]!.trajectory.id, t: 1, playbackRange: 'paths' as const };
      expect(saveAutosave(rs, 'rebuilt-2026', undefined, ui)).toBe('saved');
      const back = loadAutosave();
      expect(back!.robots[0]!.startDelayS).toBe(delay);
      expect(sessionDuration(back!.robots)).toBeCloseTo(delay + 1.19651, 9);
      expect(back!.ui).toEqual(ui);
    });

    it.each([0, 0.5])('a legal %s s session writes the same compact shape it always wrote', (delay) => {
      const rs = swerveRobots(delay);
      // savedAt is stamped from the wall clock on every serializeSession
      // call; pin Date so a millisecond tick cannot make the byte comparison flaky.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-02T12:00:00.000Z'));
      try {
        saveAutosave(rs, 'rebuilt-2026');
        expect(localStorage.getItem(SLOT)).toBe(serializeSession(rs, 'rebuilt-2026', undefined, { pretty: false }));
      } finally {
        vi.useRealTimers();
      }
      expect(loadAutosave()!.robots[0]!.startDelayS).toBe(delay);
    });

    it.each([
      ['string "abc"', 'abc'],
      ['negative -1', -1],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['null', null],
      ['boolean true', true],
      ['object', {}],
    ] as const)('refuses to write %s: no throw, reports failed, says which field, leaves the slot alone', (_name, value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(localStorage.getItem(SLOT)).toBeNull();
        let status: ReturnType<typeof saveAutosave> | undefined;
        expect(() => { status = saveAutosave(abnormal(value), 'rebuilt-2026'); }).not.toThrow();
        expect(status).toBe('failed');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('robots[0].startDelayS');
        expect(String(warn.mock.calls[0]![0])).toContain('not come back');
        expect(localStorage.getItem(SLOT)).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('a refused write keeps the previous good autosave restorable', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        saveAutosave(swerveRobots(0.5), 'rebuilt-2026');
        const good = localStorage.getItem(SLOT);
        expect(saveAutosave(abnormal('abc'), 'rebuilt-2026')).toBe('failed');
        expect(localStorage.getItem(SLOT)).toBe(good);
        expect(loadAutosave()!.robots[0]!.startDelayS).toBe(0.5);
      } finally {
        warn.mockRestore();
      }
    });

    it('names the damaged robot by its index', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const two = [...swerveRobots(0), ...abnormal(-1)];
        expect(saveAutosave(two, 'rebuilt-2026')).toBe('failed');
        expect(String(warn.mock.calls[0]![0])).toContain('robots[1].startDelayS');
        expect(String(warn.mock.calls[0]![0])).not.toContain('robots[0]');
      } finally {
        warn.mockRestore();
      }
    });

    it('never reaches storage — and the spy is proven by the legal control', () => {
      const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
      const setItem = vi.spyOn(owner, 'setItem');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(saveAutosave(abnormal('abc'), 'rebuilt-2026')).toBe('failed');
        expect(setItem).not.toHaveBeenCalled();
        // Control: the same spy sees the legal write, so "not called" above
        // is a real observation and not a spy that never engages.
        expect(saveAutosave(swerveRobots(0.5), 'rebuilt-2026')).toBe('saved');
        expect(setItem).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        setItem.mockRestore();
        warn.mockRestore();
      }
    });

    it('a refused save leaves the slot usable for the next legal one', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(saveAutosave(abnormal(-1), 'rebuilt-2026')).toBe('failed');
        expect(saveAutosave(swerveRobots(0), 'rebuilt-2026')).toBe('saved');
        expect(loadAutosave()!.robots[0]!.startDelayS).toBe(0);
      } finally {
        warn.mockRestore();
      }
    });

    /** A composed robot whose only segment waits `waitBeforeS` — the wait is the start delay a write records. */
    const composed = (waitBeforeS: number): SessionTrajectory => {
      const traj = parseTraj(SWERVE, 'v3_swerve.traj');
      return {
        ...makeSession(traj, 0),
        startDelayS: 0.5,
        routeOptions: [{ id: 'A1', relPath: 'A1.traj', trajectory: traj }],
        sequence: { segments: [{ id: 's0', routeId: 'A1', waitBeforeS }] },
      };
    };
    /** An explicitly empty arrangement (zero segments) carrying whatever `startDelayS` memory holds. */
    const emptyArrangement = (startDelayS: unknown): SessionTrajectory[] =>
      [{ ...makeSession(parseTraj(SWERVE, 'v3_swerve.traj'), 0), sequence: { segments: [] }, startDelayS } as unknown as SessionTrajectory];
    /** The start delay `serializeSession` records for the first robot. */
    const writtenStartDelay = (rs: SessionTrajectory[]): unknown =>
      (JSON.parse(serializeSession(rs, 'rebuilt-2026')) as { robots: Array<{ startDelayS: unknown }> }).robots[0]!.startDelayS;

    it('the value the check covers is the one serializeSession writes', () => {
      // Legacy robot and empty arrangement: the robot's own value, verbatim.
      expect(writtenStartDelay(swerveRobots(0.5))).toBe(0.5);
      expect(writtenStartDelay(emptyArrangement('abc'))).toBe('abc');
      expect(writtenStartDelay(emptyArrangement(NaN))).toBeNull();
      // Composition: the first wait clamped at 0 — a non-finite wait stays
      // non-finite and reaches the file as JSON null.
      expect(writtenStartDelay([composed(0.5)])).toBe(0.5);
      expect(writtenStartDelay([composed(-1)])).toBe(0);
      expect(writtenStartDelay([composed(NaN)])).toBeNull();
      expect(writtenStartDelay([composed(Infinity)])).toBeNull();
    });

    it('a composition or an empty arrangement with a legal value saves as before', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(saveAutosave([composed(0.5)], 'rebuilt-2026')).toBe('saved');
        expect(loadAutosave()!.robots[0]!.startDelayS).toBe(0.5);
        // A negative first wait is clamped on write, so the recorded mirror is a legal 0.
        expect(saveAutosave([composed(-1)], 'rebuilt-2026')).toBe('saved');
        expect(loadAutosave()!.robots[0]!.startDelayS).toBe(0);
        expect(saveAutosave(emptyArrangement(0), 'rebuilt-2026')).toBe('saved');
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['string "abc"', 'abc'],
      ['negative -1', -1],
      ['NaN', NaN],
      ['null', null],
    ] as const)('an empty arrangement carrying %s as its startDelayS is refused, not written verbatim', (_name, value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        let status: ReturnType<typeof saveAutosave> | undefined;
        expect(() => { status = saveAutosave(emptyArrangement(value), 'rebuilt-2026'); }).not.toThrow();
        expect(status).toBe('failed');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('robots[0].startDelayS');
        expect(localStorage.getItem(SLOT)).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
    ] as const)('a composition whose first wait is %s is refused: its recorded mirror would be null', (_name, wait) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        let status: ReturnType<typeof saveAutosave> | undefined;
        expect(() => { status = saveAutosave([composed(wait)], 'rebuilt-2026'); }).not.toThrow();
        expect(status).toBe('failed');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('robots[0].startDelayS');
        expect(localStorage.getItem(SLOT)).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('names the index of a refused composition after a legal robot and keeps the last good slot', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(saveAutosave(swerveRobots(0.5), 'rebuilt-2026')).toBe('saved');
        expect(saveAutosave([...swerveRobots(0.5), composed(NaN)], 'rebuilt-2026')).toBe('failed');
        expect(String(warn.mock.calls[0]![0])).toContain('robots[1].startDelayS');
        expect(loadAutosave()!.robots[0]!.startDelayS).toBe(0.5);
      } finally {
        warn.mockRestore();
      }
    });

    it('an empty-arrangement or composition refusal never reaches storage (spy proven by the legal control)', () => {
      const owner = Object.hasOwn(localStorage, 'setItem') ? localStorage : Storage.prototype;
      const setItem = vi.spyOn(owner, 'setItem');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(saveAutosave(emptyArrangement('abc'), 'rebuilt-2026')).toBe('failed');
        expect(saveAutosave([composed(NaN)], 'rebuilt-2026')).toBe('failed');
        expect(setItem).not.toHaveBeenCalled();
        expect(saveAutosave([composed(0.5)], 'rebuilt-2026')).toBe('saved');
        expect(setItem).toHaveBeenCalledTimes(1);
      } finally {
        setItem.mockRestore();
        warn.mockRestore();
      }
    });

    it.each([
      ['a sparse segment list', { segments: Array(1) }],
      ['a non-object sequence', 'nope'],
    ] as const)('an abnormal composition (%s) still never throws: refused, nothing written', (_name, sequence) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const rs = [{ ...makeSession(parseTraj(SWERVE, 'v3_swerve.traj'), 0), sequence } as unknown as SessionTrajectory];
        let status: ReturnType<typeof saveAutosave> | undefined;
        expect(() => { status = saveAutosave(rs, 'rebuilt-2026'); }).not.toThrow();
        expect(status).toBe('failed');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(SLOT)).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('the write rule is the load rule: whatever the slot would refuse is never written', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const value of ['abc', '0.5', '', -1, -0.25, null, true, false, {}, [], [0.5], NaN, Infinity]) {
          const rs = abnormal(value);
          expect(() => deserializeSession(serializeSession(rs, 'rebuilt-2026'))).toThrow('robots[0].startDelayS');
          expect(saveAutosave(rs, 'rebuilt-2026')).toBe('failed');
          expect(localStorage.getItem(SLOT)).toBeNull();
        }
        for (const value of [0, 0.5, 1.5]) {
          const rs = swerveRobots(value);
          expect(() => deserializeSession(serializeSession(rs, 'rebuilt-2026'))).not.toThrow();
          expect(saveAutosave(rs, 'rebuilt-2026')).toBe('saved');
        }
      } finally {
        warn.mockRestore();
      }
    });
  });
});
