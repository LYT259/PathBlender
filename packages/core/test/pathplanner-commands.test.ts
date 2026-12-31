/**
 * Synthetic command-tree variants based on the pinned public v2025.2.7 files.
 * These tests characterize PathBlender's planning preview, never robot runtime.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProfileToTrajectory,
  deserializeSession,
  generateAutoTrajectory,
  generateTrajectory,
  makeRobotConfig,
  makeSession,
  parseAutoStructure,
  parsePathJson,
  parsePathPlannerAuto,
  parseRobotProfile,
  resolveRobotConfig,
  sampleTrajectory,
  serializeSession,
  trajectoryDuration,
  ParseError,
} from '../src';
import type {
  AutoCommandGroupFinding,
  AutoCommandGroupType,
  AutoTiming,
  ParsedAuto,
  Trajectory,
} from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string) => readFileSync(resolve(REFERENCE, name), 'utf-8');
const pickupText = read('Pickup.path');
const scoreText = read('Score.path');
const constrainedText = read('../../pathplanner/constrained_pointing.path');
const settings = JSON.parse(read('settings.json')) as Record<string, unknown>;

const resolveReferencePaths = (name: string): string | undefined =>
  name === 'Pickup'
    ? pickupText
    : name === 'Score'
      ? scoreText
      : name === 'Constrained'
        ? constrainedText
        : undefined;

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
    parsePathJson(
      name === 'Pickup' ? pickupText : name === 'Constrained' ? constrainedText : scoreText,
      `${name}.path`,
    ),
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
      unknownEventCommands: ['marker1', 'marker2'],
      approximatedGroups: [],
      unsupportedCommandTypes: [],
      missingPathNames: [],
      isFullyResolved: false, // Pickup/Score carry unknown-duration marker commands (#451)
    });
    expect(generated.timing.previewDurationS).toBeCloseTo(expectedPathS + 0.5, 9);
    expect(trajectoryDuration(generated.samples)).toBe(generated.timing.previewDurationS);
    expect(generated.warnings).toContain(
      'event marker commands run in unknown time — not counted in the timeline',
    );

    // Without marker commands on the referenced path, pure path + wait is fully resolved.
    const markerFree = generateSynthetic(group('sequential', path('Constrained'), wait(0.5)));
    expect(markerFree.timing).toMatchObject({
      declaredWaitS: 0.5,
      unknownNamedCommands: [],
      unknownEventCommands: [],
      approximatedGroups: [],
      unsupportedCommandTypes: [],
      missingPathNames: [],
      isFullyResolved: true,
    });
    expect(markerFree.timing.previewDurationS).toBeCloseTo(standaloneDuration('Constrained') + 0.5, 9);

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
    expect(generated.warnings.filter((warning) => warning.startsWith('named commands'))).toEqual([
      'named commands run in unknown time — not counted in the timeline',
    ]);
    expect(traj.warnings).toContain(
      'named commands run in unknown time — not counted in the timeline',
    );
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
      path('Constrained'),
      group('deadline'),
      group('group'),
    ));

    expect(generated.timing.approximatedGroups).toEqual([]);
    expect(generated.timing.isFullyResolved).toBe(true);
    expect(generated.timing.previewDurationS).toBeCloseTo(standaloneDuration('Constrained'), 9);
    expect(generated.warnings.join('\n')).not.toContain('command group approximated');

    // Empty groups add no approximations even on a marker-bearing path; only
    // the marker's unknown command duration keeps timing unresolved.
    const withMarkers = generateSynthetic(
      group('sequential', group('sequential'), path('Pickup'), group('parallel')),
    );
    expect(withMarkers.timing.approximatedGroups).toEqual([]);
    expect(withMarkers.timing.unknownEventCommands).toEqual(['marker1']);
    expect(withMarkers.timing.isFullyResolved).toBe(false);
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

function expectCleanTimeline(samples: Trajectory['samples'], durationS: number) {
  expect(samples.length).toBeGreaterThan(0);
  expect(Number.isFinite(durationS)).toBe(true);
  expect(durationS).toBeGreaterThanOrEqual(0);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    expect(Number.isFinite(s.t)).toBe(true);
    expect(s.t).toBeGreaterThanOrEqual(0);
    if (i > 0) expect(s.t).toBeGreaterThanOrEqual(samples[i - 1]!.t);
  }
}

describe('untrusted waitTime values (#439)', () => {
  const rawWaitAutoText = (waitJson: string) =>
    autoText(group('sequential', path('Pickup'), command('wait', { waitTime: '__RAW_WAIT__' })))
      .replace('"__RAW_WAIT__"', waitJson);

  it('rejects negative numeric and {exp, val} waitTime with ParseError at import', () => {
    const roots = [
      group('sequential', path('Pickup'), wait(-3)),
      group('sequential', path('Pickup'), wait({ exp: '-4 s', val: -4 })),
      group('sequential', path('Pickup'), wait({ val: -0.25 })),
      group('sequential', wait(-3), path('Pickup')),
      group('sequential', path('Pickup'), group('parallel', wait(-1.5), path('Score'))),
    ];
    for (const root of roots) {
      let caught: unknown;
      try {
        parsePathPlannerAuto(autoText(root), 'NegWait.auto', resolveReferencePaths);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ParseError);
      expect((caught as Error).message).toContain('waitTime');
      expect(() => parseSynthetic(root)).toThrow(ParseError);
    }
  });

  it('rejects raw NaN/Infinity waitTime text and keeps hand-built non-finite seconds safe', () => {
    for (const literal of ['NaN', 'Infinity', '-Infinity']) {
      expect(() => parsePathPlannerAuto(
        rawWaitAutoText(literal),
        'NonFinite.auto',
        resolveReferencePaths,
      )).toThrow(ParseError);
    }

    const base = parseSynthetic(group('sequential', path('Pickup')));
    for (const badSeconds of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -4]) {
      const handBuilt: ParsedAuto = {
        ...base,
        segments: [{ kind: 'wait', seconds: badSeconds }, ...base.segments],
      };
      const generated = generateAutoTrajectory(handBuilt, makeRobotConfig());

      expectCleanTimeline(generated.samples, generated.timing.previewDurationS);
      expect(Number.isFinite(generated.timing.declaredWaitS)).toBe(true);
      expect(generated.timing.declaredWaitS).toBeGreaterThanOrEqual(0);
      expect(generated.timing.isFullyResolved).toBe(false);
      expect(generated.warnings.some((warning) => warning.includes('wait'))).toBe(true);
    }
  });

  it('clamps negative seconds in hand-built structures between paths without negative durations', () => {
    const base = parseSynthetic(group('sequential', path('Pickup'), path('Score')));
    const handBuilt: ParsedAuto = {
      ...base,
      segments: [
        base.segments[0]!,
        { kind: 'wait', seconds: -4 },
        base.segments[1]!,
      ],
    };
    const generated = generateAutoTrajectory(handBuilt, makeRobotConfig());

    expectCleanTimeline(generated.samples, generated.timing.previewDurationS);
    expect(generated.timing.declaredWaitS).toBe(0);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.warnings.some((warning) => warning.includes('wait'))).toBe(true);
  });

  it('previews non-numeric or unevaluatable waitTime at 0 s with warning and isFullyResolved=false', () => {
    const invalidWaits = [
      wait('abc'),
      wait({}),
      wait({ exp: '2 s' }),
      wait({ exp: 'abc', val: 'abc' }),
      wait(null),
      command('wait', {}),
    ];
    for (const invalid of invalidWaits) {
      const root = group('sequential', path('Pickup'), invalid, wait(0.5));
      const traj = parsePathPlannerAuto(autoText(root), 'BadExpr.auto', resolveReferencePaths);
      const timing = attachedTiming(traj);

      expectCleanTimeline(traj.samples, traj.durationS);
      expect(timing.declaredWaitS).toBeCloseTo(0.5, 9);
      expect(timing.isFullyResolved).toBe(false);
      expect(traj.warnings.some((warning) =>
        warning.includes('waitTime') && warning.includes('0 s'),
      )).toBe(true);

      const regenerated = generateAutoTrajectory(
        (traj.editable as { kind: 'pathplanner-auto'; auto: ParsedAuto }).auto,
        makeRobotConfig(),
      );
      expect(regenerated.timing.isFullyResolved).toBe(false);
    }
  });

  it('round-trips routeOptions through serializeSession and deserializeSession safely', () => {
    const base = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), wait(0.5))),
      'Base.auto',
      resolveReferencePaths,
    );
    const validOption = parsePathPlannerAuto(
      autoText(group('sequential', path('Score'), wait({ exp: '2 s', val: 2 }), named('shoot'))),
      'ValidOption.auto',
      resolveReferencePaths,
    );
    const degradedOptions = [
      parsePathPlannerAuto(
        autoText(group('sequential', path('Score'), wait('abc'))),
        'StrWait.auto',
        resolveReferencePaths,
      ),
      parsePathPlannerAuto(
        autoText(group('sequential', path('Score'), wait({}))),
        'EmptyWait.auto',
        resolveReferencePaths,
      ),
    ];
    const handBuiltBase = parseSynthetic(group('sequential', path('Score')));
    const handBuiltGenerated = generateAutoTrajectory(
      {
        ...handBuiltBase,
        segments: [...handBuiltBase.segments, { kind: 'wait', seconds: -3 }],
      },
      makeRobotConfig(),
    );
    const handBuiltTraj: Trajectory = {
      ...base,
      samples: handBuiltGenerated.samples,
      events: handBuiltGenerated.events,
      warnings: handBuiltGenerated.warnings,
      durationS: trajectoryDuration(handBuiltGenerated.samples),
      editable: undefined,
    };

    const robot = {
      ...makeSession(base),
      routeId: 'base',
      routeOptions: [
        { id: 'valid', relPath: 'ValidOption.auto', trajectory: validOption },
        ...degradedOptions.map((trajectory, index) => ({
          id: `degraded-${index}`,
          relPath: trajectory.name,
          trajectory,
        })),
        { id: 'hand-built', relPath: 'HandBuilt.auto', trajectory: handBuiltTraj },
      ],
    };

    const restored = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    expect(restored.routeOptions).toHaveLength(4);
    for (const option of restored.routeOptions!) {
      expectCleanTimeline(option.trajectory.samples, option.trajectory.durationS);
    }
    expect(restored.routeOptions?.[0]?.trajectory).toEqual(
      JSON.parse(JSON.stringify(validOption)),
    );
    for (const option of restored.routeOptions!.slice(1, 3)) {
      expect(option.trajectory.warnings.some((warning) => warning.includes('waitTime'))).toBe(true);
      expect(option.trajectory.editable?.kind).toBe('pathplanner-auto');
      if (option.trajectory.editable?.kind === 'pathplanner-auto') {
        expect(option.trajectory.editable.auto.timing?.isFullyResolved).toBe(false);
      }
    }
  });
});

describe('command nesting truncation guard', () => {
  it('warns and marks timing unresolved when 14 nested levels are truncated', () => {
    // Root sequential is depth 0; its direct children are depth 1. Wrapping
    // `branch` in 14 sequential groups puts its innermost wrapper at depth 14
    // (> 12) and the authored wait at depth 15 — both must be truncated.
    let branch: unknown = wait(4);
    for (let i = 0; i < 14; i++) branch = group('sequential', branch);
    const root = group('sequential', path('Pickup'), branch);

    const parsed = parseSynthetic(root);
    const generated = generateAutoTrajectory(parsed, makeRobotConfig());
    const traj = parsePathPlannerAuto(autoText(root), 'Deep.auto', resolveReferencePaths);

    expect(generated.warnings.some((warning) => warning.includes('command nesting'))).toBe(true);
    expect(generated.timing).toMatchObject({
      declaredWaitS: 0,
      unknownNamedCommands: [],
      approximatedGroups: [],
      unsupportedCommandTypes: [],
      isFullyResolved: false,
    });
    expectCleanTimeline(generated.samples, generated.timing.previewDurationS);
    expect(attachedTiming(traj).isFullyResolved).toBe(false);
    expect(traj.warnings.some((warning) => warning.includes('command nesting'))).toBe(true);
  });

  it('still resolves a leaf at exactly the 12-level limit', () => {
    let leaf: unknown = path('Pickup');
    for (let i = 0; i < 11; i++) leaf = group('sequential', leaf);
    // Outer wrapper is depth 0; 11 inner wrappers sit at depths 1..11; leaf at depth 12.
    const root = group('sequential', leaf);
    const generated = generateSynthetic(root);

    expect(generated.warnings.some((warning) => warning.includes('command nesting'))).toBe(false);
    expect(generated.timing.plannedPathS).toBeCloseTo(standaloneDuration('Pickup'), 9);
    // Leaf is resolved at depth 12; Pickup's marker named command (#451) keeps
    // overall timing unresolved only for its unknown command duration.
    expect(generated.timing.unknownEventCommands).toEqual(['marker1']);
    expect(generated.timing.isFullyResolved).toBe(false);

    let markerFreeLeaf: unknown = path('Constrained');
    for (let i = 0; i < 11; i++) markerFreeLeaf = group('sequential', markerFreeLeaf);
    const markerFree = generateSynthetic(group('sequential', markerFreeLeaf));
    expect(markerFree.warnings.some((warning) => warning.includes('command nesting'))).toBe(false);
    expect(markerFree.timing.isFullyResolved).toBe(true);
    expect(markerFree.timing.plannedPathS).toBeCloseTo(standaloneDuration('Constrained'), 9);
  });
});

describe('core barrel auto timing types', () => {
  it('exports AutoTiming, AutoCommandGroupFinding and AutoCommandGroupType as named types', () => {
    const groupType: AutoCommandGroupType = 'race';
    const finding: AutoCommandGroupFinding = {
      type: groupType,
      pathCount: 0,
      hasUnknownDuration: true,
      empty: true,
    };
    const timing: AutoTiming = {
      previewDurationS: 1.5,
      plannedPathS: 0,
      declaredWaitS: 0,
      unknownNamedCommands: [],
      approximatedGroups: [finding],
      unsupportedCommandTypes: [],
      unlimitedPathNames: [],
      missingPathNames: [],
      isFullyResolved: false,
    };

    expect(timing.approximatedGroups).toEqual([finding]);
  });
});
