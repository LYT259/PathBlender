import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  deserializeSession,
  detectCollisions,
  detectFieldBounds,
  detectObstacleCollisions,
  fieldById,
  makeCustomField,
  makeSession,
  obstaclesForField,
  parsePathFile,
  REBUILT_2026,
  serializeSession,
  type Alliance,
  type FieldPackage,
  type SessionTrajectory,
} from '@pathblender/core';
import { robotsForAlliance, robotsForSession, restoreSessionAlliance } from '../src/session-alliance';

const robot = (name: string) => makeSession(parsePathFile(readFileSync(resolve(__dirname, '../../../samples/ghostauto', name), 'utf8'), name));
const sources = [robot('straight_run.ghostauto'), robot('stop_and_score.ghostauto')];

function expectSameSamples(actual: SessionTrajectory['trajectory']['samples'], expected: SessionTrajectory['trajectory']['samples']) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((s, i) => {
    const e = expected[i]!;
    expect(s.t).toBeCloseTo(e.t, 10);
    expect(s.x).toBeCloseTo(e.x, 10);
    expect(s.y).toBeCloseTo(e.y, 10);
    expect(Math.cos(s.heading)).toBeCloseTo(Math.cos(e.heading), 10);
    expect(Math.sin(s.heading)).toBeCloseTo(Math.sin(e.heading), 10);
    expect(s.vx).toBeCloseTo(e.vx, 10);
    expect(s.vy).toBeCloseTo(e.vy, 10);
    expect(s.omega).toBeCloseTo(e.omega, 10);
  });
}

function expectSameCollisionWindows(
  actual: ReturnType<typeof detectCollisions>,
  expected: ReturnType<typeof detectCollisions>,
) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((c, i) => {
    const e = expected[i]!;
    expect(c.aId).toBe(e.aId);
    expect(c.bId).toBe(e.bId);
    expect(c.startT).toBeCloseTo(e.startT, 6);
    expect(c.endT).toBeCloseTo(e.endT, 6);
    expect(c.minCenterDistanceM).toBeCloseTo(e.minCenterDistanceM, 6);
  });
}

describe('shared alliance view', () => {
  it('transforms every pose and velocity for every robot without changing source routes or timing', () => {
    const before = structuredClone(sources);
    const red = robotsForAlliance(sources, 'red', REBUILT_2026);
    red.forEach((r, index) => {
      expect(r.trajectory.alliance).toBe('red');
      expect(r.trajectory.id).toBe(sources[index]!.trajectory.id);
      r.trajectory.samples.forEach((s, i) => {
        const p = sources[index]!.trajectory.samples[i]!;
        expect(s.x).toBeCloseTo(REBUILT_2026.lengthM - p.x, 10);
        expect(s.y).toBeCloseTo(REBUILT_2026.widthM - p.y, 10);
        expect(Math.cos(s.heading)).toBeCloseTo(-Math.cos(p.heading), 10);
        expect(Math.sin(s.heading)).toBeCloseTo(-Math.sin(p.heading), 10);
        expect(s.vx).toBe(-p.vx);
        expect(s.vy).toBe(-p.vy);
        expect(s.omega).toBe(p.omega);
        expect(s.t).toBe(p.t);
      });
    });
    expect(sources).toEqual(before);
    expect(robotsForAlliance(sources, 'blue', REBUILT_2026)).toEqual(sources);
    const blueConflicts = detectCollisions(sources);
    const redConflicts = detectCollisions(red);
    expect(redConflicts).toHaveLength(blueConflicts.length);
    redConflicts.forEach((conflict, i) => {
      const original = blueConflicts[i]!;
      expect(conflict.startT).toBe(original.startT);
      expect(conflict.endT).toBe(original.endT);
      expect(conflict.minCenterDistanceM).toBeCloseTo(original.minCenterDistanceM, 10);
      expect(conflict.closestA.x).toBeCloseTo(REBUILT_2026.lengthM - original.closestA.x, 10);
      expect(conflict.closestB.y).toBeCloseTo(REBUILT_2026.widthM - original.closestB.y, 10);
    });
  });

  it('derives red placement from the selected field without accumulating flips', () => {
    for (const field of [REBUILT_2026, fieldById('reefscape-2025'), fieldById('crescendo-2024')]) {
      const red = robotsForAlliance(sources, 'red', field);
      expect(red[0]!.trajectory.samples[0]!.x).toBeCloseTo(field.lengthM - sources[0]!.trajectory.samples[0]!.x, 10);
      expect(robotsForAlliance(sources, 'blue', field)[0]).toBe(sources[0]);
    }
  });

  it('restores red session files without double-flipping and keeps other robot settings', () => {
    const configured = [{ ...sources[0]!, visible: false, startDelayS: 1.5 }, sources[1]!];
    const red = robotsForAlliance(configured, 'red', REBUILT_2026);
    const restored = deserializeSession(serializeSession(red, REBUILT_2026.id));
    const scene = restoreSessionAlliance(restored);
    expect(scene.alliance).toBe('red');
    expect(scene.robots[0]!.visible).toBe(false);
    expect(scene.robots[0]!.startDelayS).toBe(1.5);
    const shown = robotsForAlliance(scene.robots, scene.alliance, REBUILT_2026);
    shown.forEach((r, i) => expect(r.trajectory.samples[0]!.x).toBeCloseTo(red[i]!.trajectory.samples[0]!.x, 10));
  });

  it('uses saved custom-field dimensions when restoring and handles legacy blue and empty sessions', () => {
    const field = makeCustomField({ lengthM: 20, widthM: 10, ppm: 10, marginM: 0, pixelWidth: 200, pixelHeight: 100 });
    const red = robotsForAlliance(sources, 'red', field);
    const scene = restoreSessionAlliance(deserializeSession(serializeSession(red, field.id, field)));
    expect(scene.robots[0]!.trajectory.samples[0]!.x).toBeCloseTo(sources[0]!.trajectory.samples[0]!.x, 10);
    expect(restoreSessionAlliance({ robots: sources, fieldId: REBUILT_2026.id }).alliance).toBe('blue');
    expect(restoreSessionAlliance({ robots: [], fieldId: REBUILT_2026.id })).toEqual({ alliance: 'blue', robots: [] });
  });

  it('restores a mirrored session with the flag on the slot and the samples still in the original frame', () => {
    // Baking the reflection into the blue source would reflect twice: the
    // display derivation applies the flag again, canceling the pose while
    // the button still shows pressed (found by the mirror-button test).
    const mirrored = [{ ...sources[0]!, mirrored: true }, sources[1]!];
    const scene = restoreSessionAlliance(deserializeSession(serializeSession(mirrored, REBUILT_2026.id)));
    expect(scene.robots[0]!.mirrored).toBe(true);
    expect(scene.robots[1]!.mirrored).toBeUndefined();
    expect(scene.robots[0]!.trajectory.samples[0]!.y).toBeCloseTo(sources[0]!.trajectory.samples[0]!.y, 10);
    const shown = robotsForAlliance(scene.robots, scene.alliance, REBUILT_2026);
    expect(shown[0]!.trajectory.samples[0]!.y).toBeCloseTo(REBUILT_2026.widthM - sources[0]!.trajectory.samples[0]!.y, 10);
  });

  it('round-trips mirrored & un-mirrored teams across blue/red alliances, fields, consecutive saves, and un-mirror (#455)', () => {
    const customField = makeCustomField({
      name: 'Practice Lab',
      lengthM: 18.0,
      widthM: 8.5,
      ppm: 50,
      marginM: 0.25,
      pixelWidth: 950,
      pixelHeight: 475,
    });
    const fields: FieldPackage[] = [
      REBUILT_2026,
      fieldById('reefscape-2025'),
      fieldById('crescendo-2024'),
      customField,
    ];

    const altA = parsePathFile(readFileSync(resolve(__dirname, '../../../samples/ghostauto/side_lane.ghostauto'), 'utf8'), 'side_lane.ghostauto');
    const configured: SessionTrajectory[] = [
      {
        ...sources[0]!,
        mirrored: true,
        visible: true,
        startDelayS: 0,
        routeId: 'route-main',
        routeOptions: [
          { id: 'route-main', relPath: '0001/straight_run.ghostauto', trajectory: sources[0]!.trajectory },
          { id: 'route-alt', relPath: '0001/side_lane.ghostauto', trajectory: altA },
        ],
        profileId: 'prof-1',
        profileOptions: [{
          id: 'prof-1',
          relPath: '0001/settings.json',
          profile: {
            name: 'CompBot',
            geometry: { lengthM: 0.92, widthM: 0.88, offsetX: 0, offsetY: 0 },
            moduleLocations: [{ x: 0.3, y: 0.3 }],
          },
        }],
        sequence: { segments: [{ id: 'seg-1', routeId: 'route-main', waitBeforeS: 0 }] },
      },
      {
        ...sources[1]!,
        visible: true,
        startDelayS: 0,
        teamAlliance: 'blue',
      },
    ];
    // Baseline un-mirrored collision exists between 0001 and 0002 (3.84–5.32 s).
    const unmirroredView = robotsForAlliance(configured.map((r) => ({ ...r, mirrored: undefined })), 'blue', REBUILT_2026);
    const baselineConflicts = detectCollisions(unmirroredView);
    expect(baselineConflicts).toHaveLength(1);
    expect(baselineConflicts[0]!.startT).toBeCloseTo(3.84, 2);
    expect(baselineConflicts[0]!.endT).toBeCloseTo(5.32, 2);

    for (const field of fields) {
      const checkConditions = {
        toleranceS: 0.25,
        fieldVariant: field.aprilTagsAndyMark ? 'andymark' as const : 'welded' as const,
      };
      for (const alliance of ['blue', 'red'] as Alliance[]) {
        const expectedView = robotsForAlliance(configured, alliance, field);
        const expectedConflicts = detectCollisions(expectedView, { toleranceS: checkConditions.toleranceS });
        const expectedBounds = detectFieldBounds(expectedView, field);
        const expectedObstacles = detectObstacleCollisions(expectedView, obstaclesForField(field, checkConditions.fieldVariant));
        expect(expectedConflicts).toHaveLength(0);

        // First save → restore.
        const saved1 = serializeSession(
          robotsForSession(configured, alliance, field),
          field.id,
          field.id === 'custom' ? field : undefined,
          { checkConditions },
        );
        const raw1 = JSON.parse(saved1);
        expect(raw1.robots[0].mirrored).toBe(true);
        expect(raw1.robots[1].mirrored).toBeUndefined();
        expect(raw1.robots[0].alliance).toBe(alliance);
        // Stored samples stay un-mirrored in the session's alliance frame.
        const expectedStoredY = alliance === 'red'
          ? field.widthM - configured[0]!.trajectory.samples[0]!.y
          : configured[0]!.trajectory.samples[0]!.y;
        expect(raw1.robots[0].samples[0].y).toBeCloseTo(expectedStoredY, 10);

        const deserialized1 = deserializeSession(saved1);
        expect(deserialized1.checks).toEqual({ ...checkConditions, issues: [] });
        const scene1 = restoreSessionAlliance(deserialized1);
        expect(scene1.alliance).toBe(alliance);
        const view1 = robotsForAlliance(scene1.robots, scene1.alliance, deserialized1.field ?? fieldById(deserialized1.fieldId));

        // Second consecutive save → restore (idempotence check).
        const saved2 = serializeSession(
          robotsForSession(scene1.robots, scene1.alliance, field),
          deserialized1.fieldId,
          deserialized1.field,
          { checkConditions: deserialized1.checks },
        );
        const deserialized2 = deserializeSession(saved2);
        const scene2 = restoreSessionAlliance(deserialized2);
        expect(scene2.alliance).toBe(alliance);
        const view2 = robotsForAlliance(scene2.robots, scene2.alliance, deserialized2.field ?? fieldById(deserialized2.fieldId));

        for (const view of [view1, view2]) {
          expect(view[0]!.mirrored).toBe(true);
          expect(view[1]!.mirrored).toBeUndefined();
          expect(view[0]!.visible).toBe(true);
          expect(view[0]!.profileId).toBe('prof-1');
          expect(view[0]!.sequence).toEqual(configured[0]!.sequence);
          expect(view[0]!.startDelayS).toBe(0);
          expect(view[0]!.routeOptions).toHaveLength(2);
          // Compare actual sampled poses (main trajectory + route options) and risk windows.
          expectSameSamples(view[0]!.trajectory.samples, expectedView[0]!.trajectory.samples);
          expectSameSamples(view[1]!.trajectory.samples, expectedView[1]!.trajectory.samples);
          expectSameSamples(view[0]!.routeOptions![0]!.trajectory.samples, expectedView[0]!.routeOptions![0]!.trajectory.samples);
          expectSameSamples(view[0]!.routeOptions![1]!.trajectory.samples, expectedView[0]!.routeOptions![1]!.trajectory.samples);
          expectSameCollisionWindows(
            detectCollisions(view, { toleranceS: deserialized2.checks.toleranceS }),
            expectedConflicts,
          );
          expect(detectFieldBounds(view, field)).toEqual(expectedBounds);
          expect(detectObstacleCollisions(view, obstaclesForField(field, deserialized2.checks.fieldVariant))).toEqual(expectedObstacles);
        }

        // Un-mirror after restore brings back exact un-mirrored poses and the original collision.
        const unmirroredSource = scene2.robots.map((r, i) => (i === 0 ? { ...r, mirrored: false } : r));
        const restoredUnmirrored = robotsForAlliance(unmirroredSource, scene2.alliance, field);
        const expectedUnmirrored = robotsForAlliance(
          configured.map((r, i) => (i === 0 ? { ...r, mirrored: false } : r)),
          alliance,
          field,
        );
        expectSameSamples(restoredUnmirrored[0]!.trajectory.samples, expectedUnmirrored[0]!.trajectory.samples);
        const unmirroredConflicts = detectCollisions(restoredUnmirrored);
        expect(unmirroredConflicts).toHaveLength(1);
        expect(unmirroredConflicts[0]!.startT).toBeCloseTo(3.84, 2);
        expect(unmirroredConflicts[0]!.endT).toBeCloseTo(5.32, 2);
      }
    }
  });

  it('keeps legacy compatibility and never drops or guesses-flips the mirrored flag on restore', () => {
    // Legacy ghpathblender marker without mirrored/checks restores cleanly.
    const legacyRaw = JSON.parse(serializeSession(sources, REBUILT_2026.id));
    legacyRaw.app = 'ghpathblender';
    delete legacyRaw.checks;
    delete legacyRaw.robots[0].mirrored;
    const legacyDeserialized = deserializeSession(JSON.stringify(legacyRaw));
    expect(legacyDeserialized.checks.issues).toEqual(['checks-missing']);
    const legacyScene = restoreSessionAlliance(legacyDeserialized);
    expect(legacyScene.alliance).toBe('blue');
    expect(legacyScene.robots[0]!.mirrored).toBeUndefined();
    expectSameSamples(legacyScene.robots[0]!.trajectory.samples, sources[0]!.trajectory.samples);

    // A v1 file carrying `mirrored: true` must preserve the flag and never
    // heuristically rewrite samples on read (no blind guessing).
    const flagged = [{ ...sources[0]!, mirrored: true }];
    const saved = serializeSession(flagged, REBUILT_2026.id);
    const scene = restoreSessionAlliance(deserializeSession(saved));
    expect(scene.robots[0]!.mirrored).toBe(true);
    expectSameSamples(scene.robots[0]!.trajectory.samples, sources[0]!.trajectory.samples);
  });
});
