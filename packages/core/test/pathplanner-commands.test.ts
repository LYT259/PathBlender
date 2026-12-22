/**
 * Synthetic command-tree variants based on the pinned public v2025.2.7 files.
 * These tests characterize PathBlender's planning preview, never robot runtime.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProfileToTrajectory,
  generateAutoTrajectory,
  generateTrajectory,
  makeRobotConfig,
  parseAutoStructure,
  parsePathJson,
  parsePathPlannerAuto,
  parseRobotProfile,
  resolveRobotConfig,
  sampleTrajectory,
  trajectoryDuration,
} from '../src';
import type { ParsedAuto, Trajectory } from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string) => readFileSync(resolve(REFERENCE, name), 'utf-8');
const pickupText = read('Pickup.path');
const scoreText = read('Score.path');
const constrainedText = read('../../pathplanner/constrained_pointing.path');
const settings = JSON.parse(read('settings.json')) as Record<string, unknown>;

const resolveReferencePaths = (name: string): string | undefined =>
  name === 'Pickup' ? pickupText : name === 'Score' ? scoreText : undefined;

const command = (type: string, data: Record<string, unknown>) => ({ type, data });
const path = (pathName: string) => command('path', { pathName });
const wait = (waitTime: unknown) => command('wait', { waitTime });
const named = (name: string) => command('named', { name });
const group = (type: string, ...commands: unknown[]) =>
  command(type, { commands });
const autoText = (root: unknown) => JSON.stringify({
  version: '2025.0',
  command: root,
  resetOdom: true,
  folder: null,
  choreoAuto: false,
});
const parseSynthetic = (root: unknown, resolver = resolveReferencePaths) =>
  parseAutoStructure(autoText(root), 'Synthetic.auto', resolver);
const generateSynthetic = (root: unknown) =>
  generateAutoTrajectory(parseSynthetic(root), makeRobotConfig());
const standaloneDuration = (name: string, config = makeRobotConfig()) =>
  trajectoryDuration(generateTrajectory(
    parsePathJson(name === 'Pickup' ? pickupText : scoreText, `${name}.path`),
    config,
  ).samples);

function attachedTiming(traj: Trajectory) {
  expect(traj.editable?.kind).toBe('pathplanner-auto');
  const auto = (traj.editable as { kind: 'pathplanner-auto'; auto: ParsedAuto }).auto;
  expect(auto.timing).toBeDefined();
  return auto.timing!;
}

describe('synthetic sequential path and wait planning', () => {
  it('separates generated path time from declared waits without inventing command time', () => {
    const generated = generateSynthetic(group(
      'sequential',
      path('Pickup'),
      wait(0.5),
      path('Score'),
    ));
    const expectedPathS = standaloneDuration('Pickup') + standaloneDuration('Score');

    expect(generated.timing).toMatchObject({
      plannedPathS: expectedPathS,
      declaredWaitS: 0.5,
      unknownNamedCommands: [],
      approximatedGroups: [],
      unsupportedCommandTypes: [],
      missingPathNames: [],
      isFullyResolved: true,
    });
    expect(generated.timing.previewDurationS).toBeCloseTo(expectedPathS + 0.5, 9);
    expect(trajectoryDuration(generated.samples)).toBe(generated.timing.previewDurationS);

    const pickupS = standaloneDuration('Pickup');
    const first = generated.samples[0]!;
    const last = generated.samples.at(-1)!;
    const held = sampleTrajectory(generated.samples, pickupS + 0.25)!;
    expect(first.x).toBeCloseTo(1.4267285779652068, 12);
    expect(first.y).toBeCloseTo(1.8797673373522068, 12);
    expect(last.x).toBeCloseTo(2.0728986001800274, 12);
    expect(last.y).toBeCloseTo(2.834336688351374, 12);
    expect(last.heading * 180 / Math.PI).toBeCloseTo(122.06194368281355, 9);
    expect(Math.hypot(first.vx, first.vy, first.omega)).toBe(0);
    expect(Math.hypot(last.vx, last.vy, last.omega)).toBe(0);
    expect(held.x).toBeCloseTo(7.726886294559709, 12);
    expect(held.y).toBeCloseTo(0.8077125277685265, 12);
    expect(Math.hypot(held.vx, held.vy, held.omega)).toBe(0);
  });

  it('accepts numeric and Choreo-expression waits and holds the previous pose', () => {
    const generated = generateSynthetic(group(
      'sequential',
      path('Pickup'),
      wait({ val: 0.4 }),
      wait(0.6),
    ));
    const pathS = standaloneDuration('Pickup');
    const end = generated.samples.find((sample) => sample.t === pathS)!;

    expect(generated.timing.declaredWaitS).toBe(1);
    expect(generated.timing.previewDurationS).toBeCloseTo(pathS + 1, 9);
    for (const sample of generated.samples.filter((entry) => entry.t > pathS)) {
      expect(sample.x).toBe(end.x);
      expect(sample.y).toBe(end.y);
      expect(sample.heading).toBe(end.heading);
      expect(Math.hypot(sample.vx, sample.vy, sample.omega)).toBe(0);
    }
  });

  it('holds a leading wait at the first path pose even when ideal start speed is nonzero', () => {
    const movingStart = JSON.parse(pickupText) as { idealStartingState: { velocity: number } };
    movingStart.idealStartingState.velocity = 1;
    const generated = generateAutoTrajectory(
      parseSynthetic(
        group('sequential', wait(1), path('Pickup')),
        (name) => name === 'Pickup' ? JSON.stringify(movingStart) : undefined,
      ),
      makeRobotConfig(),
    );
    const firstMotion = generated.samples.filter((sample) => sample.t === 1).at(-1)!;

    for (const t of [0, 0.5, 0.999]) {
      const held = sampleTrajectory(generated.samples, t)!;
      expect(held.x).toBe(firstMotion.x);
      expect(held.y).toBe(firstMotion.y);
      expect(held.heading).toBe(firstMotion.heading);
      expect(Math.hypot(held.vx, held.vy, held.omega)).toBe(0);
    }
    expect(generated.samples[0]!.t).toBe(0);
    expect(Math.hypot(firstMotion.vx, firstMotion.vy)).toBeGreaterThan(0);
    expect(generated.timing.declaredWaitS).toBe(1);
  });
});

describe('synthetic unknown commands and concurrent groups', () => {
  it('keeps named durations unknown while retaining a zero-duration preview marker', () => {
    const generated = generateSynthetic(group(
      'sequential',
      path('Pickup'),
      named('shoot'),
      wait(1),
    ));
    const traj = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), named('shoot'), wait(1))),
      'Synthetic.auto',
      resolveReferencePaths,
    );

    expect(generated.timing.unknownNamedCommands).toEqual(['shoot']);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.warnings.join('\n')).toContain('not a known zero-second duration');
    expect(attachedTiming(traj)).toEqual(generated.timing);
  });

  it('labels a parallel path plus wait as a sequential preview approximation', () => {
    const generated = generateSynthetic(group('parallel', path('Pickup'), wait(10)));

    expect(generated.timing.approximatedGroups).toEqual([
      { type: 'parallel', pathCount: 1, hasUnknownDuration: false, empty: false },
    ]);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.timing.previewDurationS).toBeCloseTo(standaloneDuration('Pickup') + 10, 9);
    expect(generated.warnings.join('\n')).toContain('approximated as sequential');
  });

  it('retains nested group semantics and unknown-duration propagation', () => {
    const generated = generateSynthetic(group(
      'sequential',
      group(
        'race',
        wait(0.25),
        group('parallel', path('Pickup'), named('arm')),
      ),
      group('deadline', wait(0.5), path('Score')),
    ));

    expect(generated.timing.approximatedGroups).toEqual([
      { type: 'race', pathCount: 1, hasUnknownDuration: true, empty: false },
      { type: 'parallel', pathCount: 1, hasUnknownDuration: true, empty: false },
      { type: 'deadline', pathCount: 1, hasUnknownDuration: false, empty: false },
    ]);
    expect(generated.timing.unknownNamedCommands).toEqual(['arm']);
    expect(generated.timing.isFullyResolved).toBe(false);
  });

  it('calls out multiple path branches instead of presenting them as one valid motion plan', () => {
    const generated = generateSynthetic(group('parallel', path('Pickup'), path('Score')));

    expect(generated.timing.approximatedGroups).toEqual([
      { type: 'parallel', pathCount: 2, hasUnknownDuration: false, empty: false },
    ]);
    expect(generated.warnings.join('\n')).toContain('2 path branches');
    expect(generated.timing.isFullyResolved).toBe(false);
  });

  it('treats empty sequential, parallel, and deadline groups as known no-ops', () => {
    const generated = generateSynthetic(group(
      'sequential',
      group('sequential'),
      group('parallel'),
      path('Pickup'),
      group('deadline'),
      group('group'),
    ));

    expect(generated.timing.approximatedGroups).toEqual([]);
    expect(generated.timing.isFullyResolved).toBe(true);
    expect(generated.timing.previewDurationS).toBeCloseTo(standaloneDuration('Pickup'), 9);
    expect(generated.warnings.join('\n')).not.toContain('command group approximated');
  });

  it('keeps an empty race non-terminating instead of assigning it zero seconds', () => {
    const generated = generateSynthetic(group('sequential', path('Pickup'), group('race')));

    expect(generated.timing.approximatedGroups).toEqual([
      { type: 'race', pathCount: 0, hasUnknownDuration: true, empty: true },
    ]);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.warnings.join('\n')).toContain('never finishes');
  });

  it('reports unsupported command types once without claiming their time', () => {
    const generated = generateSynthetic(group(
      'sequential',
      command('conditional', {}),
      path('Pickup'),
      command('conditional', {}),
    ));

    expect(generated.timing.unsupportedCommandTypes).toEqual(['conditional']);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.warnings.filter((warning) => warning.includes('conditional'))).toHaveLength(1);
    expect(generated.warnings.join('\n')).toContain('duration is not represented');
  });

  it('keeps unresolved path timing visible in a hand-built structure and throws at import', () => {
    const parsed = parseSynthetic(group('sequential', path('Pickup'), path('Score')));
    const damaged: ParsedAuto = { ...parsed, paths: { Pickup: parsed.paths['Pickup']! } };
    const generated = generateAutoTrajectory(damaged, makeRobotConfig());

    expect(generated.timing.missingPathNames).toEqual(['Score']);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(() => parseSynthetic(group('sequential', path('Missing')), () => undefined))
      .toThrow(/Missing/);
  });
});

describe('synthetic profile regeneration and warning lifecycle', () => {
  const profile = (over: Record<string, unknown>, fileName: string) => {
    const parsed = parseRobotProfile(JSON.stringify({ ...settings, ...over }), fileName);
    if (!parsed) throw new Error('synthetic profile did not parse');
    return parsed;
  };
  const sensitiveAuto = () => parsePathPlannerAuto(
    read('../../pathplanner/Example Auto.auto'),
    'Example Auto.auto',
    (name) => name === 'Pickup' ? constrainedText : name === 'Score' ? scoreText : undefined,
  );

  it('rebuilds timing across default, partial, full, and replacement profiles', () => {
    const imported = sensitiveAuto();
    const partialProfile = profile({
      robotMass: 150,
      robotMOI: undefined,
      wheelCOF: undefined,
      driveWheelRadius: undefined,
      driveGearing: undefined,
      maxDriveSpeed: undefined,
      driveMotorType: undefined,
      driveCurrentLimit: undefined,
      flModuleX: undefined,
      flModuleY: undefined,
      frModuleX: undefined,
      frModuleY: undefined,
      blModuleX: undefined,
      blModuleY: undefined,
      brModuleX: undefined,
      brModuleY: undefined,
      holonomicMode: undefined,
    }, 'partial/settings.json');
    const low = profile({ robotMass: 150, driveGearing: 6.08, maxDriveSpeed: 4.5, driveCurrentLimit: 40 }, 'low/settings.json');
    const high = profile({ robotMass: 150, driveGearing: 6.08, maxDriveSpeed: 4.5, driveCurrentLimit: 80 }, 'high/settings.json');

    const partial = applyProfileToTrajectory(imported, partialProfile);
    const lowApplied = applyProfileToTrajectory(partial, low);
    const highApplied = applyProfileToTrajectory(lowApplied, high);
    const highTiming = attachedTiming(highApplied);
    const highConfig = resolveRobotConfig(high).config;

    expect(attachedTiming(imported).declaredWaitS).toBe(2);
    expect(imported.timingSource).toBe('default-config');
    expect(partial.timingSource).toBe('partial-config');
    expect(partial.warnings.join('\n')).toContain('partial robot config');
    expect(lowApplied.timingSource).toBe('full-config');
    expect(lowApplied.warnings[0]).toContain('"low"');
    expect(highApplied.durationS).toBeLessThan(lowApplied.durationS);
    expect(highTiming.previewDurationS).toBe(highApplied.durationS);
    expect(highTiming.plannedPathS).toBeCloseTo(
      trajectoryDuration(generateTrajectory(
        parsePathJson(constrainedText, 'Pickup.path'),
        highConfig,
      ).samples) + standaloneDuration('Score', highConfig),
      9,
    );
    expect(highTiming.unknownNamedCommands).toEqual(['print hello']);
    expect(highTiming.isFullyResolved).toBe(false);
    expect(highApplied.warnings[0]).toContain('"high"');
    expect(highApplied.warnings.join('\n')).not.toContain('"low"');
    expect(new Set(highApplied.warnings).size).toBe(highApplied.warnings.length);
  });

  it('preserves per-path unlimited warnings through repeated regeneration', () => {
    const unlimited = JSON.parse(constrainedText) as {
      globalConstraints: Record<string, unknown>;
    };
    delete unlimited.globalConstraints.maxVelocity;
    unlimited.globalConstraints.unlimited = true;
    const imported = parsePathPlannerAuto(
      read('../../pathplanner/Example Auto.auto'),
      'Example Auto.auto',
      (name) => name === 'Pickup'
        ? JSON.stringify(unlimited)
        : name === 'Score' ? scoreText : undefined,
    );
    const full = profile({ driveCurrentLimit: 80 }, 'full/settings.json');
    const once = applyProfileToTrajectory(imported, full);
    const twice = applyProfileToTrajectory(once, full);

    expect(imported.warnings.filter((warning) =>
      warning === 'referenced path "Pickup" has unlimited global constraints; results may be unrealistic',
    )).toHaveLength(1);
    for (const traj of [imported, once, twice]) {
      expect(attachedTiming(traj).unlimitedPathNames).toEqual(['Pickup']);
      expect(new Set(traj.warnings).size).toBe(traj.warnings.length);
    }
    for (const regenerated of [once, twice]) {
      expect(regenerated.warnings.filter((warning) =>
        warning === 'path has unlimited global constraints; results may be unrealistic',
      )).toHaveLength(1);
    }
  });
});
