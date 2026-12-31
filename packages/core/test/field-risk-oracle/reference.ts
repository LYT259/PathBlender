import type { FieldObstacle, HullPoint } from '../../src/field-obstacles';
import type { SessionTrajectory } from '../../src/session';
import type { Pose2d, RobotGeometry, Trajectory, TrajectoryGap, TrajectorySample } from '../../src/types';

export function rectangleCorners(pose: Pose2d, geometry: RobotGeometry): HullPoint[] {
  const c = Math.cos(pose.heading);
  const s = Math.sin(pose.heading);
  const cx = pose.x + c * geometry.offsetX - s * geometry.offsetY;
  const cy = pose.y + s * geometry.offsetX + c * geometry.offsetY;
  const hl = geometry.lengthM / 2;
  const hw = geometry.widthM / 2;
  const localCorners: ReadonlyArray<readonly [number, number]> = [
    [hl, hw],
    [hl, -hw],
    [-hl, -hw],
    [-hl, hw],
  ];
  return localCorners.map(([x, y]) => ({
    x: cx + x * c - y * s,
    y: cy + x * s + y * c,
  }));
}

function cross(a: HullPoint, b: HullPoint, c: HullPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: HullPoint, b: HullPoint, p: HullPoint): boolean {
  const epsilon = 1e-10;
  return Math.abs(cross(a, b, p)) <= epsilon
    && p.x >= Math.min(a.x, b.x) - epsilon
    && p.x <= Math.max(a.x, b.x) + epsilon
    && p.y >= Math.min(a.y, b.y) - epsilon
    && p.y <= Math.max(a.y, b.y) + epsilon;
}

function segmentsIntersect(a: HullPoint, b: HullPoint, c: HullPoint, d: HullPoint): boolean {
  const epsilon = 1e-10;
  const abC = cross(a, b, c);
  const abD = cross(a, b, d);
  const cdA = cross(c, d, a);
  const cdB = cross(c, d, b);
  if (((abC > epsilon && abD < -epsilon) || (abC < -epsilon && abD > epsilon))
    && ((cdA > epsilon && cdB < -epsilon) || (cdA < -epsilon && cdB > epsilon))) return true;
  return onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}

export function pointInConvexPolygon(point: HullPoint, polygon: readonly HullPoint[]): boolean {
  let positive = false;
  let negative = false;
  for (let i = 0; i < polygon.length; i++) {
    const value = cross(polygon[i]!, polygon[(i + 1) % polygon.length]!, point);
    if (value > 1e-10) positive = true;
    if (value < -1e-10) negative = true;
    if (positive && negative) return false;
  }
  return polygon.length >= 3;
}

export function convexPolygonsIntersect(a: readonly HullPoint[], b: readonly HullPoint[]): boolean {
  if (a.length < 3 || b.length < 3) return false;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (segmentsIntersect(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!)) return true;
    }
  }
  return pointInConvexPolygon(a[0]!, b) || pointInConvexPolygon(b[0]!, a);
}

export function isConvexPolygon(polygon: readonly HullPoint[]): boolean {
  if (polygon.length < 3) return false;
  let positive = false;
  let negative = false;
  for (let i = 0; i < polygon.length; i++) {
    const value = cross(polygon[i]!, polygon[(i + 1) % polygon.length]!, polygon[(i + 2) % polygon.length]!);
    if (value > 1e-10) positive = true;
    if (value < -1e-10) negative = true;
  }
  return positive !== negative;
}

export function containmentClearanceM(points: readonly HullPoint[], hull: readonly HullPoint[]): number {
  if (!isConvexPolygon(hull)) return Number.NEGATIVE_INFINITY;
  const area = hull.reduce((sum, p, i) => {
    const q = hull[(i + 1) % hull.length]!;
    return sum + p.x * q.y - q.x * p.y;
  }, 0);
  const interiorSign = Math.sign(area);
  let clearance = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length === 0) return Number.NEGATIVE_INFINITY;
    for (const point of points) {
      clearance = Math.min(clearance, interiorSign * cross(a, b, point) / length);
    }
  }
  return clearance;
}

function sampleLocal(samples: readonly TrajectorySample[], t: number, gaps?: readonly TrajectoryGap[]): Pose2d {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last) return { x: 0, y: 0, heading: 0 };
  if (t <= first.t) return { x: first.x, y: first.y, heading: first.heading };
  if (t >= last.t) return { x: last.x, y: last.y, heading: last.heading };
  for (const gap of gaps ?? []) {
    if (t >= gap.startT && t < gap.endT) {
      let held = first;
      for (const sample of samples) {
        if (sample.t <= gap.startT) held = sample;
        else break;
      }
      return { x: held.x, y: held.y, heading: held.heading };
    }
  }
  let upper = 1;
  while (upper < samples.length - 1 && samples[upper]!.t < t) upper++;
  const end = samples[upper]!;
  const start = samples[upper - 1]!;
  const span = end.t - start.t;
  if (Math.abs(span) < 1e-9) return { x: end.x, y: end.y, heading: end.heading };
  const fraction = (t - start.t) / span;
  const deltaHeading = Math.atan2(
    Math.sin(end.heading - start.heading),
    Math.cos(end.heading - start.heading),
  );
  return {
    x: start.x + (end.x - start.x) * fraction,
    y: start.y + (end.y - start.y) * fraction,
    heading: start.heading + deltaHeading * fraction,
  };
}

interface ReferenceWindow {
  trajectory: Trajectory;
  startS: number;
  endS: number;
}

function referenceWindows(st: SessionTrajectory): ReferenceWindow[] | undefined {
  if (!st.sequence) return undefined;
  let cursor = 0;
  return st.sequence.segments.map((segment) => {
    const wait = Number.isFinite(segment.waitBeforeS) ? Math.max(0, segment.waitBeforeS) : 0;
    const trajectory = st.routeOptions?.find((option) => option.id === segment.routeId)?.trajectory ?? st.trajectory;
    const startS = cursor + wait;
    const durationS = segment.playS !== undefined && Number.isFinite(segment.playS) && segment.playS > 0
      ? Math.min(segment.playS, trajectory.durationS)
      : trajectory.durationS;
    const endS = startS + durationS;
    cursor = endS;
    return { trajectory, startS, endS };
  });
}

export function referenceActiveWindow(st: SessionTrajectory): [number, number] {
  const windows = referenceWindows(st);
  if (windows) return windows.length === 0 ? [0, 0] : [windows[0]!.startS, windows[windows.length - 1]!.endS];
  return [st.startDelayS, st.startDelayS + st.trajectory.durationS];
}

export function referencePoseAt(st: SessionTrajectory, globalT: number): Pose2d {
  const windows = referenceWindows(st);
  if (windows) {
    if (windows.length === 0) return sampleLocal(st.trajectory.samples, 0, st.trajectory.gaps);
    const first = windows[0]!;
    if (globalT < first.startS) return sampleLocal(first.trajectory.samples, 0, first.trajectory.gaps);
    let active = first;
    for (let i = windows.length - 1; i >= 0; i--) {
      if (windows[i]!.startS <= globalT) {
        active = windows[i]!;
        break;
      }
    }
    if (globalT <= active.endS) {
      return sampleLocal(active.trajectory.samples, Math.min(globalT - active.startS, active.endS - active.startS), active.trajectory.gaps);
    }
    return sampleLocal(active.trajectory.samples, active.endS - active.startS, active.trajectory.gaps);
  }
  return sampleLocal(st.trajectory.samples, globalT - st.startDelayS, st.trajectory.gaps);
}

export function shiftRobotTime(st: SessionTrajectory, deltaS: number): SessionTrajectory {
  return {
    ...st,
    startDelayS: st.startDelayS + deltaS,
    sequence: st.sequence === undefined ? undefined : {
      segments: st.sequence.segments.map((segment, index) => ({
        ...segment,
        waitBeforeS: segment.waitBeforeS + (index === 0 ? deltaS : 0),
      })),
    },
  };
}

function transformPose(pose: Pose2d, angle: number, dx: number, dy: number): Pose2d {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return {
    x: dx + pose.x * c - pose.y * s,
    y: dy + pose.x * s + pose.y * c,
    heading: pose.heading + angle,
  };
}

function transformTrajectory(trajectory: Trajectory, angle: number, dx: number, dy: number): Trajectory {
  return {
    ...trajectory,
    samples: trajectory.samples.map((sample) => ({
      ...sample,
      ...transformPose(sample, angle, dx, dy),
    })),
  };
}

export function rigidTransformRobot(st: SessionTrajectory, angle: number, dx: number, dy: number): SessionTrajectory {
  return {
    ...st,
    trajectory: transformTrajectory(st.trajectory, angle, dx, dy),
    routeOptions: st.routeOptions?.map((option) => ({
      ...option,
      trajectory: transformTrajectory(option.trajectory, angle, dx, dy),
    })),
  };
}

export function rigidTransformObstacle(obstacle: FieldObstacle, angle: number, dx: number, dy: number): FieldObstacle {
  return {
    ...obstacle,
    hull: obstacle.hull.map((point) => {
      const transformed = transformPose({ ...point, heading: 0 }, angle, dx, dy);
      return { x: transformed.x, y: transformed.y };
    }),
  };
}
