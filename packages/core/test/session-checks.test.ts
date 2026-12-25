import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  detectCollisions,
  detectObstacleCollisions,
  deserializeSession,
  fieldById,
  makeCustomField,
  makeSession,
  obstaclesForField,
  parseGhostAuto,
  serializeSession,
  withFieldVariant,
  type SessionCheckConditions,
  type SessionTrajectory,
  type Trajectory,
} from '../src';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (rel: string): string => readFileSync(resolve(SAMPLES, rel), 'utf8');

function ghostRobots(): SessionTrajectory[] {
  const straight = makeSession(parseGhostAuto(read('ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto'), 0);
  const stopped = makeSession(parseGhostAuto(read('ghostauto/stop_and_score.ghostauto'), 'stop_and_score.ghostauto'), 1);
  return [{ ...straight, startDelayS: 3 }, stopped];
}

function serializeWithChecks(
  robots: readonly SessionTrajectory[],
  fieldId: string,
  checkConditions: SessionCheckConditions,
): string {
  return serializeSession(robots, fieldId, undefined, { checkConditions });
}

describe('session check conditions (#430)', () => {
  it('restores the exact tolerance-only collision in a fresh state', () => {
    const robots = ghostRobots();
    expect(detectCollisions(robots)).toHaveLength(0);
    const before = detectCollisions(robots, { toleranceS: 0.5 });
    expect(before).toHaveLength(1);
    expect(before[0]!.kind).toBe('tolerance');
    expect(before[0]!.startT).toBeCloseTo(6.84, 2);
    expect(before[0]!.endT).toBeCloseTo(7.8, 2);

    const text = serializeWithChecks(robots, 'rebuilt-2026', {
      toleranceS: 0.5,
      fieldVariant: 'welded',
    });
    const stored = JSON.parse(text) as Record<string, unknown>;
    expect(stored.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'welded' });
    expect(stored.conflicts).toBeUndefined();
    expect(stored.collisionIntervals).toBeUndefined();
    expect(stored.obstacleHits).toBeUndefined();

    const restored = deserializeSession(text);
    expect(restored.checks).toEqual({
      toleranceS: 0.5,
      fieldVariant: 'welded',
      issues: [],
    });
    expect(restored.robots.map((r) => r.startDelayS)).toEqual([3, 0]);
    expect(restored.robots.map((r) => r.trajectory.id)).toEqual(robots.map((r) => r.trajectory.id));
    expect(restored.robots[0]).not.toBe(robots[0]);

    const after = detectCollisions(restored.robots, { toleranceS: restored.checks.toleranceS });
    expect(after).toEqual(before);
    expect(after.map((hit) => [hit.aId, hit.bId, hit.kind])).toEqual([
      [robots[0]!.trajectory.id, robots[1]!.trajectory.id, 'tolerance'],
    ]);
    expect(after[0]!.startT).toBeCloseTo(6.84, 2);
    expect(after[0]!.endT).toBeCloseTo(7.8, 2);
  });

  it('distinguishes an explicitly saved zero from a legacy missing checks object', () => {
    const robots = ghostRobots();
    const explicitZero = deserializeSession(serializeWithChecks(robots, 'rebuilt-2026', {
      toleranceS: 0,
      fieldVariant: 'welded',
    }));
    expect(explicitZero.checks).toEqual({ toleranceS: 0, fieldVariant: 'welded', issues: [] });
    expect(detectCollisions(explicitZero.robots, { toleranceS: explicitZero.checks.toleranceS })).toHaveLength(0);

    const prior = deserializeSession(serializeWithChecks(robots, 'reefscape-2025', {
      toleranceS: 1,
      fieldVariant: 'andymark',
    }));
    expect(prior.checks.fieldVariant).toBe('andymark');
    const legacyText = JSON.parse(serializeSession(robots, 'rebuilt-2026')) as Record<string, unknown>;
    delete legacyText.checks;
    const legacy = deserializeSession(JSON.stringify(legacyText));
    expect(legacy.checks).toEqual({
      toleranceS: 0,
      fieldVariant: 'welded',
      issues: ['checks-missing'],
    });
    expect(detectCollisions(legacy.robots, { toleranceS: legacy.checks.toleranceS })).toHaveLength(0);
  });

  it('keeps conditions on full and single-team serialization without raw input files', () => {
    const robots = ghostRobots();
    const checkConditions: SessionCheckConditions = { toleranceS: 0.5, fieldVariant: 'welded' };
    for (const selected of [robots, [robots[0]!]]) {
      const text = serializeWithChecks(selected, 'rebuilt-2026', checkConditions);
      const restored = deserializeSession(text);
      expect(restored.checks).toEqual({ ...checkConditions, issues: [] });
      expect(restored.robots.map((r) => [r.trajectory.id, r.startDelayS])).toEqual(
        selected.map((r) => [r.trajectory.id, r.startDelayS]),
      );
      expect(text).not.toContain('originalFiles');
      expect(text).not.toContain('rawFiles');
    }
  });

  it('restores an empty scene with conditions and no cached collision result', () => {
    const restored = deserializeSession(serializeWithChecks([], 'rebuilt-2026', {
      toleranceS: 0.5,
      fieldVariant: 'andymark',
    }));
    expect(restored.robots).toEqual([]);
    expect(restored.checks).toEqual({ toleranceS: 0.5, fieldVariant: 'andymark', issues: [] });
    expect(detectCollisions(restored.robots, { toleranceS: restored.checks.toleranceS })).toEqual([]);
  });

  it.each([
    [{ toleranceS: 0 }, { toleranceS: 0, fieldVariant: 'welded', issues: ['field-variant-missing'] }],
    [{ fieldVariant: 'welded' }, { toleranceS: 0, fieldVariant: 'welded', issues: ['tolerance-missing'] }],
    [{ toleranceS: -0.1, fieldVariant: 'invalid' }, { toleranceS: 0, fieldVariant: 'welded', issues: ['tolerance-invalid', 'field-variant-invalid'] }],
    [{ toleranceS: 1.1, fieldVariant: 'andymark' }, { toleranceS: 0, fieldVariant: 'andymark', issues: ['tolerance-invalid'] }],
    [{ toleranceS: '0.5', fieldVariant: 'welded' }, { toleranceS: 0, fieldVariant: 'welded', issues: ['tolerance-invalid'] }],
    [null, { toleranceS: 0, fieldVariant: 'welded', issues: ['checks-invalid'] }],
    [[], { toleranceS: 0, fieldVariant: 'welded', issues: ['checks-invalid'] }],
    ['0.5', { toleranceS: 0, fieldVariant: 'welded', issues: ['checks-invalid'] }],
  ] as const)('sanitizes damaged checks %j without borrowing prior state', (checks, expected) => {
    const text = JSON.parse(serializeWithChecks(ghostRobots(), 'rebuilt-2026', {
      toleranceS: 0.5,
      fieldVariant: 'andymark',
    })) as Record<string, unknown>;
    text.checks = checks;
    const restored = deserializeSession(JSON.stringify(text));
    expect(restored.checks).toEqual(expected);
  });

  it.each(['welded', 'andymark'] as const)('re-runs pair and obstacle checks after a %s field restore', (fieldVariant) => {
    const robots = ghostRobots();
    const fieldId = 'reefscape-2025';
    const checkConditions: SessionCheckConditions = { toleranceS: 0.5, fieldVariant };
    const beforeField = withFieldVariant(fieldById(fieldId), fieldVariant);
    const beforeObstacles = obstaclesForField(beforeField, fieldVariant);

    const source = robots[0]!.trajectory;
    const obstacle = beforeObstacles[0]!;
    const center = obstacle.hull.reduce((acc, point) => ({
      x: acc.x + point.x / obstacle.hull.length,
      y: acc.y + point.y / obstacle.hull.length,
    }), { x: 0, y: 0 });
    const sample: Trajectory['samples'][number] = {
      ...source.samples[0]!, t: 0, x: center.x, y: center.y, heading: 0, vx: 0, vy: 0, omega: 0,
    };
    const staticTrajectory: Trajectory = {
      ...source,
      samples: [sample, { ...sample, t: 1 }],
      durationS: 1,
    };
    const staticRobot = { ...makeSession(staticTrajectory), startDelayS: 0 };
    const beforeObstacleHits = detectObstacleCollisions([staticRobot], beforeObstacles);
    expect(beforeObstacleHits.length).toBeGreaterThan(0);

    const restored = deserializeSession(serializeWithChecks([staticRobot], fieldId, checkConditions));
    expect(restored.checks).toEqual({ ...checkConditions, issues: [] });
    const afterField = withFieldVariant(fieldById(restored.fieldId), restored.checks.fieldVariant);
    const afterObstacles = obstaclesForField(afterField, restored.checks.fieldVariant);
    expect(afterField.aprilTags).toBe(beforeField.aprilTags);
    expect(afterObstacles).toBe(beforeObstacles);
    expect(detectObstacleCollisions(restored.robots, afterObstacles)).toEqual(beforeObstacleHits);
    expect(detectCollisions(restored.robots, { toleranceS: restored.checks.toleranceS })).toEqual(
      detectCollisions([staticRobot], { toleranceS: 0.5 }),
    );
  });

  it('keeps custom calibration and rejects an inapplicable construction variant', () => {
    const custom = makeCustomField({
      name: 'Practice',
      lengthM: 12,
      widthM: 8,
      ppm: 100,
      marginM: 0,
      pixelWidth: 1200,
      pixelHeight: 800,
    });
    const valid = deserializeSession(serializeSession(ghostRobots(), 'custom', custom, {
      checkConditions: { toleranceS: 0.2, fieldVariant: 'welded' },
    }));
    expect(valid.fieldId).toBe('custom');
    expect(valid.field).toMatchObject({ lengthM: 12, widthM: 8 });
    expect(valid.field?.image).toMatchObject({ pixelWidth: 1200, pixelHeight: 800, ppm: 100 });
    expect(valid.checks).toEqual({ toleranceS: 0.2, fieldVariant: 'welded', issues: [] });

    const invalid = deserializeSession(serializeSession(ghostRobots(), 'custom', custom, {
      checkConditions: { toleranceS: 0.2, fieldVariant: 'andymark' },
    }));
    expect(invalid.checks).toEqual({
      toleranceS: 0.2,
      fieldVariant: 'welded',
      issues: ['field-variant-not-applicable'],
    });
  });

  it('does not apply AndyMark to a field without that construction data', () => {
    const restored = deserializeSession(serializeWithChecks(ghostRobots(), 'crescendo-2024', {
      toleranceS: 0.5,
      fieldVariant: 'andymark',
    }));
    expect(restored.fieldId).toBe('crescendo-2024');
    expect(restored.checks).toEqual({
      toleranceS: 0.5,
      fieldVariant: 'welded',
      issues: ['field-variant-not-applicable'],
    });
  });

  it('does not mistake an unknown field id for the default season', () => {
    const restored = deserializeSession(serializeWithChecks(ghostRobots(), 'unknown-field', {
      toleranceS: 0.5,
      fieldVariant: 'andymark',
    }));
    expect(restored.fieldId).toBe('unknown-field');
    expect(restored.checks).toEqual({
      toleranceS: 0.5,
      fieldVariant: 'welded',
      issues: ['field-variant-not-applicable'],
    });
  });
});
