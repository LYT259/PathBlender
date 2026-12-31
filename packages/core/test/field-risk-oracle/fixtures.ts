import { makeSession } from '../../src';
import type { FieldObstacle } from '../../src/field-obstacles';
import type { SessionTrajectory } from '../../src/session';
import type { RobotGeometry, Trajectory, TrajectoryGap, TrajectorySource } from '../../src/types';

export const SQUARE_09: RobotGeometry = { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 };

export type SampleSpec = readonly [t: number, x: number, y: number, heading?: number];

export interface RobotSpec {
  id: string;
  points: readonly SampleSpec[];
  delayS?: number;
  geometry?: RobotGeometry;
  gaps?: readonly TrajectoryGap[];
  source?: TrajectorySource;
}

export function makeTrajectory(spec: RobotSpec): Trajectory {
  return {
    id: spec.id,
    name: spec.id,
    teamName: spec.id,
    teamNumber: '',
    source: spec.source ?? 'ghostauto',
    alliance: 'blue',
    samples: spec.points.map(([t, x, y, heading = 0]) => ({ t, x, y, heading, vx: 0, vy: 0, omega: 0 })),
    durationS: spec.points[spec.points.length - 1]?.[0] ?? 0,
    geometry: spec.geometry ?? SQUARE_09,
    geometrySource: 'file',
    moduleLocations: [],
    events: [],
    warnings: [],
    ...(spec.gaps === undefined ? {} : { gaps: [...spec.gaps] }),
  };
}

export function makeRobot(spec: RobotSpec): SessionTrajectory {
  return { ...makeSession(makeTrajectory(spec)), startDelayS: spec.delayS ?? 0 };
}

export function staticRobot(id: string, x: number, y: number, durationS = 3, geometry = SQUARE_09): SessionTrajectory {
  return makeRobot({ id, points: [[0, x, y], [durationS, x, y]], geometry });
}

export function makeSequenceRobot(
  id: string,
  segments: ReadonlyArray<{ id: string; trajectory: Trajectory; waitBeforeS: number }>,
): SessionTrajectory {
  const first = segments[0];
  if (!first) throw new Error('audit sequence requires at least one segment');
  const st = makeSession({ ...first.trajectory, id });
  st.routeOptions = segments.map((segment) => ({
    id: segment.id,
    relPath: `${segment.id}.ghostauto`,
    trajectory: segment.trajectory,
  }));
  st.sequence = {
    segments: segments.map((segment) => ({
      id: segment.id,
      routeId: segment.id,
      waitBeforeS: segment.waitBeforeS,
    })),
  };
  st.startDelayS = first.waitBeforeS;
  return st;
}

export const SQUARE_OBSTACLE: FieldObstacle = {
  id: 'audit-square',
  name: 'Audit square',
  hull: [{ x: 2, y: 2 }, { x: 3, y: 2 }, { x: 3, y: 3 }, { x: 2, y: 3 }],
  zMinM: 0,
  zMaxM: 1,
};

export const TRIANGLE_OBSTACLE: FieldObstacle = {
  id: 'audit-triangle',
  name: 'Audit triangle',
  hull: [{ x: 2, y: 2 }, { x: 4, y: 2 }, { x: 2, y: 4 }],
  zMinM: 0,
  zMaxM: 1,
};

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
