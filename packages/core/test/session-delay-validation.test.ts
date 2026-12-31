/**
 * Legacy start delay at the session load boundary (#476).
 *
 * A robot without a composition reads its start delay straight from the
 * session file, and session files are external input (red line 3): a
 * hand-edited `"abc"` used to reach the clock as a string, so the session
 * duration and every pose came out NaN; `-1` started the robot early and
 * `null` was kept as-is. The boundary now refuses an explicitly illegal
 * value by name, keeps the pre-field file format loading (a missing key is
 * "no delay", not damage), and the replay layer never puts an illegal delay
 * on the clock even for an abnormal in-memory robot.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  activeEndT,
  activeStartT,
  deserializeSession,
  hasEmptyArrangement,
  makeSession,
  parseTraj,
  samplePoseAt,
  sampleStateAt,
  serializeSession,
  sessionDuration,
  type SessionTrajectory,
} from '../src';

const SAMPLES = resolve(__dirname, '../../../samples');
const traj = parseTraj(
  readFileSync(resolve(SAMPLES, 'traj/v3_swerve.traj'), 'utf-8'),
  'v3_swerve.traj',
);
// v3_swerve.traj: 55 samples, last timestamp 1.19651 s — the acceptance
// baseline for #476 (end time 1.19651 s with no delay, 1.69651 s with 0.5 s).
const DURATION_S = traj.durationS;
const FIRST = traj.samples[0]!;
const LAST = traj.samples[traj.samples.length - 1]!;

type RobotFile = Record<string, unknown> & { startDelayS?: unknown; sequence?: unknown };

/** One legacy robot session file as `serializeSession` writes it. */
function singleRobotFile(): { robots: RobotFile[] } {
  return JSON.parse(serializeSession([makeSession(traj, 0)], 'rebuilt-2026')) as {
    robots: RobotFile[];
  };
}

function withStartDelay(value: unknown): string {
  const file = singleRobotFile();
  file.robots[0]!.startDelayS = value;
  return JSON.stringify(file);
}

function withoutStartDelay(): string {
  const file = singleRobotFile();
  delete file.robots[0]!.startDelayS;
  return JSON.stringify(file);
}

/** A composed robot: one segment with a 0.5 s wait, which is its start delay. */
function composedRobotFile(): { robots: RobotFile[] } {
  const st: SessionTrajectory = {
    ...makeSession(traj, 0),
    routeOptions: [{ id: 'A1', relPath: 'A1.traj', trajectory: traj }],
    sequence: { segments: [{ id: 's0', routeId: 'A1', waitBeforeS: 0.5 }] },
  };
  return JSON.parse(serializeSession([st], 'rebuilt-2026')) as { robots: RobotFile[] };
}

const finitePose = (pose: { x: number; y: number; heading: number }): boolean =>
  Number.isFinite(pose.x) && Number.isFinite(pose.y) && Number.isFinite(pose.heading);

const finiteState = (state: ReturnType<typeof sampleStateAt>): boolean =>
  !!state && ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'].every((key) =>
    Number.isFinite(state[key as keyof typeof state]));

describe('legal delays load and replay unchanged (acceptance baseline)', () => {
  it.each([0, 0.5, 1.5])('startDelayS = %s s', (delay) => {
    const { robots } = deserializeSession(withStartDelay(delay));
    const robot = robots[0]!;
    expect(robots).toHaveLength(1);
    expect(robot.sequence).toBeUndefined();
    expect(robot.startDelayS).toBe(delay);
    expect(activeStartT(robot)).toBe(delay);
    expect(activeEndT(robot)).toBeCloseTo(delay + DURATION_S, 9);
    expect(sessionDuration(robots)).toBeCloseTo(delay + DURATION_S, 9);
    expect(activeEndT(robot)).not.toBeNaN();
    // Same pose the freshly built in-memory robot has at the same instant.
    const fresh = { ...makeSession(traj, 0), startDelayS: delay };
    for (const t of [0, 0.25, 1, 2]) {
      const pose = samplePoseAt(robot, t);
      expect(finitePose(pose)).toBe(true);
      expect(pose.x).toBeCloseTo(samplePoseAt(fresh, t).x, 12);
      expect(pose.y).toBeCloseTo(samplePoseAt(fresh, t).y, 12);
    }
    expect(finiteState(sampleStateAt(robot, 1))).toBe(true);
  });

  it('the #476 reference end times: 1.19651 s at delay 0, 1.69651 s at delay 0.5', () => {
    expect(DURATION_S).toBe(1.19651);
    expect(activeEndT(deserializeSession(withStartDelay(0)).robots[0]!)).toBeCloseTo(1.19651, 9);
    expect(activeEndT(deserializeSession(withStartDelay(0.5)).robots[0]!)).toBeCloseTo(1.69651, 9);
    expect(sessionDuration(deserializeSession(withStartDelay(0.5)).robots)).toBeCloseTo(1.69651, 9);
  });

  it('a delayed robot parks at its first sample until the delay is over', () => {
    const robot = deserializeSession(withStartDelay(1.5)).robots[0]!;
    const parked = samplePoseAt(robot, 1);
    expect(parked.x).toBeCloseTo(FIRST.x, 12);
    expect(parked.y).toBeCloseTo(FIRST.y, 12);
    expect(parked.heading).toBeCloseTo(FIRST.heading, 12);
    const state = sampleStateAt(robot, 1)!;
    expect(state.vx).toBeCloseTo(FIRST.vx, 12);
  });

  it('survives a serialize → deserialize round trip', () => {
    const robot = deserializeSession(withStartDelay(0.5)).robots[0]!;
    const again = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    expect(again.startDelayS).toBe(0.5);
    expect(activeEndT(again)).toBeCloseTo(1.69651, 9);
  });
});

describe('an explicitly illegal delay refuses the whole load, naming index and field', () => {
  // Every value a hand-edited (or hand-written) file can carry in JSON.
  const illegal: Array<[string, unknown]> = [
    ['non-numeric string', 'abc'],
    ['numeric string', '0.5'],
    ['empty string', ''],
    ['negative number', -1],
    ['small negative number', -0.25],
    ['null', null],
    ['boolean true', true],
    ['boolean false', false],
    ['object', {}],
    ['array', []],
    ['one-element array', [0.5]],
  ];

  it.each(illegal)('%s', (_name, value) => {
    expect(() => deserializeSession(withStartDelay(value))).toThrow(/robots\[0\]\.startDelayS/);
  });

  it('says what the field must be and what it found', () => {
    expect(() => deserializeSession(withStartDelay('abc'))).toThrow(
      'invalid start delay: robots[0].startDelayS must be a finite number of seconds >= 0, got "abc" (string)',
    );
    expect(() => deserializeSession(withStartDelay(-1))).toThrow(/got -1 \(number\)/);
    expect(() => deserializeSession(withStartDelay(null))).toThrow(/got null$/);
    expect(() => deserializeSession(withStartDelay(true))).toThrow(/got true \(boolean\)/);
    expect(() => deserializeSession(withStartDelay({}))).toThrow(/got an object$/);
    expect(() => deserializeSession(withStartDelay([0.5]))).toThrow(/got an array$/);
  });

  it('the rejected value is not echoed in full (bounded, no object dump)', () => {
    const long = 'x'.repeat(500);
    try {
      deserializeSession(withStartDelay(long));
      expect.unreachable('expected the load to be refused');
    } catch (e) {
      const message = (e as Error).message;
      expect(message).toContain('robots[0].startDelayS');
      expect(message.length).toBeLessThan(160);
    }
  });

  it('NaN and ±Infinity cannot travel through JSON text: they serialise to null and are refused', () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      const file = singleRobotFile();
      file.robots[0]!.startDelayS = value;
      const text = JSON.stringify(file);
      // The serialization boundary itself — what a save would have written.
      expect(JSON.parse(text).robots[0].startDelayS).toBeNull();
      expect(() => deserializeSession(text)).toThrow(/robots\[0\]\.startDelayS/);
    }
  });

  it('nothing loads: a refused session returns no robots at all', () => {
    let loaded: unknown;
    expect(() => {
      loaded = deserializeSession(withStartDelay('abc'));
    }).toThrow();
    expect(loaded).toBeUndefined();
  });
});

describe('a missing startDelayS key is the old file format, not damage', () => {
  it('loads with no delay (0 s), finite replay, identical to a delay-0 session', () => {
    const file = withoutStartDelay();
    expect(Object.hasOwn(JSON.parse(file).robots[0], 'startDelayS')).toBe(false);
    const { robots } = deserializeSession(file);
    const robot = robots[0]!;
    expect(robot.startDelayS).toBe(0);
    expect(typeof robot.startDelayS).toBe('number');
    expect(activeStartT(robot)).toBe(0);
    expect(activeEndT(robot)).toBeCloseTo(1.19651, 9);
    expect(sessionDuration(robots)).toBeCloseTo(1.19651, 9);
    const pose = samplePoseAt(robot, 1);
    expect(finitePose(pose)).toBe(true);
    const reference = deserializeSession(withStartDelay(0)).robots[0]!;
    expect(pose.x).toBeCloseTo(samplePoseAt(reference, 1).x, 12);
    expect(pose.y).toBeCloseTo(samplePoseAt(reference, 1).y, 12);
    expect(finiteState(sampleStateAt(robot, 1))).toBe(true);
  });

  it('is told apart from an explicit null on the same file', () => {
    const missing = singleRobotFile();
    delete missing.robots[0]!.startDelayS;
    const explicitNull = singleRobotFile();
    explicitNull.robots[0]!.startDelayS = null;
    expect(deserializeSession(JSON.stringify(missing)).robots[0]!.startDelayS).toBe(0);
    expect(() => deserializeSession(JSON.stringify(explicitNull))).toThrow(/robots\[0\]\.startDelayS/);
  });

  it('a hand-written early v1 file without the key still opens', () => {
    // The shape a pre-field build wrote: no startDelayS, no sequence.
    const legacy = JSON.stringify({
      app: 'pathblender',
      version: 1,
      fieldId: 'rebuilt-2026',
      savedAt: '2026-09-01T00:00:00.000Z',
      robots: [
        {
          name: 'Old Path',
          teamName: '',
          source: 'choreo-traj',
          alliance: 'blue',
          color: '#C5A16A',
          visible: true,
          geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
          geometrySource: 'file',
          moduleLocations: [],
          events: [],
          samples: [
            { t: 0, x: 1, y: 1, heading: 0, vx: 0, vy: 0, omega: 0 },
            { t: 2, x: 3, y: 1, heading: 0, vx: 0, vy: 0, omega: 0 },
          ],
        },
      ],
    });
    const { robots } = deserializeSession(legacy);
    expect(robots[0]!.startDelayS).toBe(0);
    expect(sessionDuration(robots)).toBe(2);
    expect(samplePoseAt(robots[0]!, 1).x).toBeCloseTo(2, 9);
  });

  it('the next save writes the key, so the file is upgraded rather than left ambiguous', () => {
    const robot = deserializeSession(withoutStartDelay()).robots[0]!;
    const written = JSON.parse(serializeSession([robot], 'rebuilt-2026'));
    expect(written.robots[0].startDelayS).toBe(0);
  });
});

describe('one illegal robot refuses the whole session', () => {
  const twoRobots = (second: unknown, first: unknown = 0): string => {
    const file = JSON.parse(
      serializeSession([makeSession(traj, 0), makeSession(traj, 1)], 'rebuilt-2026'),
    ) as { robots: RobotFile[] };
    file.robots[0]!.startDelayS = first;
    file.robots[1]!.startDelayS = second;
    return JSON.stringify(file);
  };

  /** The refusal message, or '' when the file loaded after all. */
  const refusal = (text: string): string => {
    try {
      deserializeSession(text);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };

  it.each([
    ['string', 'abc'],
    ['negative', -1],
    ['null', null],
  ] as const)('robots[1] = %s → refused, and the index points at robot 1', (_name, value) => {
    const message = refusal(twoRobots(value));
    expect(message).toContain('robots[1].startDelayS');
    expect(message).not.toContain('robots[0]');
  });

  it('names robot 0 when the first robot is the damaged one', () => {
    expect(refusal(twoRobots(0.5, 'abc'))).toContain('robots[0].startDelayS');
  });

  it('a legal multi-robot session loads whole with the latest end as its duration', () => {
    const { robots } = deserializeSession(twoRobots(0.5));
    expect(robots).toHaveLength(2);
    expect(robots.map((r) => r.startDelayS)).toEqual([0, 0.5]);
    expect(sessionDuration(robots)).toBeCloseTo(1.69651, 9);
  });

  it('the index is the file position, counted across composed robots too', () => {
    const composed = composedRobotFile();
    const file = singleRobotFile();
    const mixed = JSON.stringify({
      ...composed,
      robots: [composed.robots[0], { ...file.robots[0], startDelayS: -1 }],
    });
    expect(() => deserializeSession(mixed)).toThrow('robots[1].startDelayS');
  });
});

describe('composed robots keep their existing start-delay contract', () => {
  it('startDelayS mirrors the first wait; replay is identical to a legacy delay', () => {
    const { robots } = deserializeSession(JSON.stringify(composedRobotFile()));
    const robot = robots[0]!;
    expect(robot.sequence?.segments).toHaveLength(1);
    expect(robot.startDelayS).toBe(0.5);
    expect(activeStartT(robot)).toBe(0.5);
    expect(activeEndT(robot)).toBeCloseTo(1.69651, 9);
    const legacy = deserializeSession(withStartDelay(0.5)).robots[0]!;
    for (const t of [0, 0.5, 1, 1.7]) {
      const a = samplePoseAt(robot, t);
      const b = samplePoseAt(legacy, t);
      expect(a.x).toBeCloseTo(b.x, 12);
      expect(a.y).toBeCloseTo(b.y, 12);
      expect(a.heading).toBeCloseTo(b.heading, 12);
    }
  });

  it('an illegal top-level mirror is re-synced from the segment on load (unchanged behaviour)', () => {
    for (const value of ['abc', -1, null]) {
      const file = composedRobotFile();
      file.robots[0]!.startDelayS = value;
      const { robots } = deserializeSession(JSON.stringify(file));
      const robot = robots[0]!;
      // The mirror is derived from the first wait, so the file's copy never
      // reaches the clock — it is overwritten, not validated.
      expect(robot.startDelayS).toBe(0.5);
      expect(activeEndT(robot)).toBeCloseTo(1.69651, 9);
      expect(finitePose(samplePoseAt(robot, 1))).toBe(true);
    }
  });

  it.each([
    ['negative', -1],
    ['non-numeric string', 'abc'],
    ['numeric string', '0.5'],
    ['null', null],
  ] as const)('a %s first wait still self-heals to 0 (red book v1.39, readSequence unchanged)', (_name, value) => {
    const file = composedRobotFile();
    (file.robots[0]!.sequence as { segments: Array<{ waitBeforeS: unknown }> }).segments[0]!.waitBeforeS = value;
    const { robots } = deserializeSession(JSON.stringify(file));
    expect(robots[0]!.sequence?.segments[0]!.waitBeforeS).toBe(0);
    expect(robots[0]!.startDelayS).toBe(0);
    expect(activeEndT(robots[0]!)).toBeCloseTo(1.19651, 9);
  });

  it('a structurally broken composition still raises its own error first', () => {
    const file = composedRobotFile();
    file.robots[0]!.sequence = { segments: [{ id: 7, routeId: 'A1', waitBeforeS: 0.5 }] };
    // An illegal top-level delay alongside: the composition error wins,
    // exactly as before this change.
    file.robots[0]!.startDelayS = -1;
    expect(() => deserializeSession(JSON.stringify(file))).toThrow('invalid auto sequence');
  });

  it('an empty arrangement ignores the top-level value, as before', () => {
    for (const value of ['abc', -1, 0.5]) {
      const file = singleRobotFile();
      file.robots[0]!.sequence = { segments: [] };
      file.robots[0]!.startDelayS = value;
      const { robots } = deserializeSession(JSON.stringify(file));
      expect(hasEmptyArrangement(robots[0]!)).toBe(true);
      expect(robots[0]!.startDelayS).toBe(0);
    }
  });
});

describe('a damaged composition shape falls back to the legacy rule', () => {
  // readSequence drops `sequence: null` and a non-array `segments`; such a
  // robot replays as a legacy robot, so its top-level delay is what matters.
  const damagedShapes: Array<[string, unknown, unknown]> = [
    ['sequence: null + "abc"', null, 'abc'],
    ['sequence: null + -1', null, -1],
    ['sequence: {segments: 42} + "abc"', { segments: 42 }, 'abc'],
    ['sequence: "nope" + null', 'nope', null],
  ];
  it.each(damagedShapes)('%s → refused like a legacy robot', (_name, sequence, value) => {
    const file = singleRobotFile();
    file.robots[0]!.sequence = sequence;
    file.robots[0]!.startDelayS = value;
    expect(() => deserializeSession(JSON.stringify(file))).toThrow('robots[0].startDelayS');
  });

  it.each([0, 0.5])('sequence: null + a legal delay %s still loads as a legacy robot', (value) => {
    const file = singleRobotFile();
    file.robots[0]!.sequence = null;
    file.robots[0]!.startDelayS = value;
    const robot = deserializeSession(JSON.stringify(file)).robots[0]!;
    expect(robot.sequence).toBeUndefined();
    expect(robot.startDelayS).toBe(value);
    expect(activeEndT(robot)).toBeCloseTo(value + DURATION_S, 9);
  });
});

describe('an illegal delay cannot round-trip through a session file', () => {
  it('whatever a legacy in-memory robot carries, reopening the written file refuses it', () => {
    for (const value of ['abc', -1, null, NaN, Infinity, true, {}]) {
      const abnormal = { ...makeSession(traj, 0), startDelayS: value } as unknown as SessionTrajectory;
      expect(() => deserializeSession(serializeSession([abnormal], 'rebuilt-2026'))).toThrow(
        'robots[0].startDelayS',
      );
    }
  });
});

describe('the replay layer never puts an illegal delay on the clock', () => {
  const abnormal = (value: unknown): SessionTrajectory =>
    ({ ...makeSession(traj, 0), startDelayS: value }) as unknown as SessionTrajectory;

  it.each([
    ['string', 'abc'],
    ['negative', -1],
    ['null', null],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['undefined', undefined],
    ['boolean', true],
    ['object', {}],
  ])('in-memory %s replays as a delay-0 robot with finite timing', (_name, value) => {
    const robot = abnormal(value);
    const reference = abnormal(0);
    expect(activeStartT(robot)).toBe(0);
    expect(activeEndT(robot)).toBeCloseTo(DURATION_S, 12);
    expect(sessionDuration([robot])).toBeCloseTo(DURATION_S, 12);
    for (const t of [0, 0.5, 1, 2]) {
      const pose = samplePoseAt(robot, t);
      expect(finitePose(pose)).toBe(true);
      expect(pose.x).toBeCloseTo(samplePoseAt(reference, t).x, 12);
      expect(pose.y).toBeCloseTo(samplePoseAt(reference, t).y, 12);
      expect(pose.heading).toBeCloseTo(samplePoseAt(reference, t).heading, 12);
      expect(finiteState(sampleStateAt(robot, t))).toBe(true);
    }
    // Parked before start, clamped to the last sample after the end.
    expect(samplePoseAt(robot, 2).x).toBeCloseTo(LAST.x, 12);
    expect(samplePoseAt(robot, 2).y).toBeCloseTo(LAST.y, 12);
  });

  it('a negative delay is not an early start: the robot waits for t = 0', () => {
    const robot = abnormal(-1);
    // With -1 on the clock the robot would already be at its last sample
    // at t = 1 s (end 0.19651 s); contained, it is 1 s into its route.
    expect(activeEndT(robot)).toBeCloseTo(DURATION_S, 12);
    expect(samplePoseAt(robot, 1).x).not.toBeCloseTo(LAST.x, 6);
  });

  it('does not rewrite the object — containment is a read, the raw value stays visible', () => {
    const robot = abnormal('abc');
    activeStartT(robot);
    activeEndT(robot);
    sessionDuration([robot]);
    samplePoseAt(robot, 1);
    sampleStateAt(robot, 1);
    expect(robot.startDelayS).toBe('abc');
  });

  it.each([0, 0.5, 1.5])('a legal in-memory delay %s is read back exactly', (value) => {
    const robot = abnormal(value);
    expect(activeStartT(robot)).toBe(value);
    expect(activeEndT(robot)).toBeCloseTo(value + DURATION_S, 12);
    // 0.25 s into the route, whatever the delay.
    expect(samplePoseAt(robot, value + 0.25).x).toBeCloseTo(samplePoseAt(abnormal(0), 0.25).x, 12);
  });

  it('the duration of a mixed session is finite and covers the latest legal end', () => {
    expect(sessionDuration([abnormal('abc'), abnormal(0.5)])).toBeCloseTo(0.5 + DURATION_S, 12);
    expect(sessionDuration([abnormal(-1), abnormal(0)])).toBeCloseTo(DURATION_S, 12);
  });
});
