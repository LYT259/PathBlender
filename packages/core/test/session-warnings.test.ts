import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProfileToRobot,
  deserializeSession,
  makeSession,
  parseGhostAuto,
  parsePathFile,
  parseRobotProfile,
  serializeSession,
  type SessionTrajectory,
  type Trajectory,
} from '../src';

const SAMPLES = resolve(__dirname, '../../../samples');
const read = (rel: string): string => readFileSync(resolve(SAMPLES, rel), 'utf8');
const NAMED_COMMAND_WARNING = 'named commands run in unknown time — not counted in the timeline';

function realRobot(): SessionTrajectory {
  const resolvePath = (name: string): string | undefined => {
    if (name === 'Pickup') return read('pathplanner/reference/Pickup.path');
    if (name === 'Score') return read('pathplanner/reference/Score.path');
    return undefined;
  };
  const auto = parsePathFile(read('pathplanner/reference/Example Auto.auto'), 'Example Auto.auto', resolvePath);
  const pickup = parsePathFile(read('pathplanner/reference/Pickup.path'), 'Pickup.path');
  const score = parsePathFile(read('pathplanner/reference/Score.path'), 'Score.path');
  const profile = parseRobotProfile(read('pathplanner/reference/settings.json'), 'settings.json')!;
  expect(profile).not.toBeNull();
  const robot: SessionTrajectory = {
    ...makeSession(auto),
    routeId: 'auto',
    routeOptions: [
      { id: 'auto', relPath: 'Example Auto.auto', trajectory: auto },
      { id: 'pickup', relPath: 'Pickup.path', trajectory: pickup },
      { id: 'score', relPath: 'Score.path', trajectory: score },
    ],
    profileId: 'profile',
    profileOptions: [{ id: 'profile', relPath: 'settings.json', profile }],
  };
  return applyProfileToRobot(robot, profile);
}

function selectRoute(robot: SessionTrajectory, routeId: string): SessionTrajectory {
  const option = robot.routeOptions?.find((candidate) => candidate.id === routeId);
  expect(option).toBeDefined();
  return { ...robot, trajectory: option!.trajectory, routeId };
}

describe('session warning fidelity (#431)', () => {
  it('round-trips active and alternative warnings with their own routes', () => {
    const robot = realRobot();
    expect(robot.trajectory.timingSource).toBe('full-config');
    expect(robot.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    expect(robot.trajectory.warnings.join('\n')).toContain('regenerated with real robot config');
    expect(robot.routeOptions?.[1]?.trajectory.timingSource).toBe('full-config');
    expect(robot.routeOptions?.[1]?.trajectory.warnings).not.toContain(NAMED_COMMAND_WARNING);

    const restored = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    expect(restored.trajectory.warnings).toEqual(robot.trajectory.warnings);
    expect(restored.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    expect(restored.routeOptions?.map((option) => option.trajectory.warnings)).toEqual(
      robot.routeOptions?.map((option) => option.trajectory.warnings),
    );
    expect(restored.routeId).toBe('auto');
    expect(restored.profileId).toBe('profile');
  });

  it('keeps warning ownership through route switches and profile regeneration', () => {
    const original = realRobot();
    const restored = deserializeSession(serializeSession([original], 'rebuilt-2026')).robots[0]!;
    const pickup = selectRoute(restored, 'pickup');
    expect(pickup.trajectory.warnings).not.toContain(NAMED_COMMAND_WARNING);
    expect(pickup.routeOptions?.find((option) => option.id === 'auto')?.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);

    const auto = selectRoute(pickup, 'auto');
    expect(auto.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    const profile = auto.profileOptions?.[0]?.profile;
    expect(profile).toBeDefined();
    const regenerated = applyProfileToRobot(auto, profile!);
    expect(regenerated.trajectory.timingSource).toBe('full-config');
    expect(regenerated.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    expect(regenerated.trajectory.warnings.join('\n')).toContain('regenerated with real robot config');
    expect(regenerated.trajectory.warnings).toEqual(applyProfileToRobot(original, profile!).trajectory.warnings);
    expect(new Set(regenerated.trajectory.warnings).size).toBe(regenerated.trajectory.warnings.length);

    const regeneratedPickup = applyProfileToRobot(selectRoute(regenerated, 'pickup'), profile!);
    expect(regeneratedPickup.trajectory.warnings).not.toContain(NAMED_COMMAND_WARNING);
    expect(regeneratedPickup.routeOptions?.find((option) => option.id === 'auto')?.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
  });

  it('does not invent warnings for a legacy route with no warning evidence', () => {
    const ghost = makeSession(parseGhostAuto(read('ghostauto/straight_run.ghostauto'), 'straight_run.ghostauto'));
    const stored = JSON.parse(serializeSession([ghost], 'rebuilt-2026')) as {
      robots: Array<Record<string, unknown>>;
    };
    delete stored.robots[0]!.warnings;
    const restored = deserializeSession(JSON.stringify(stored)).robots[0]!;
    expect(restored.trajectory.warnings).toEqual([]);
    expect(restored.trajectory.timingSource).toBeUndefined();
  });

  it('sanitizes warning types, controls, duplicates and length while keeping markup inert', () => {
    const robot = realRobot();
    const malicious = '<img src=x onerror="globalThis.__pathblenderExecuted = true">';
    const long = '🚨'.repeat(600);
    const mixedWarnings = [
      '  valid warning  ',
      'valid warning',
      42,
      null,
      '',
      'bad\u0000\nwarning',
      malicious,
      long,
      long,
    ] as unknown as string[];
    robot.trajectory.warnings = mixedWarnings;
    robot.routeOptions = robot.routeOptions?.map((option) => ({
      ...option,
      trajectory: { ...option.trajectory, warnings: mixedWarnings },
    }));
    const restored = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    expect(restored.trajectory.warnings).toEqual([
      'valid warning',
      'bad warning',
      malicious,
      Array.from(long).slice(0, 500).join(''),
    ]);
    expect((globalThis as Record<string, unknown>).__pathblenderExecuted).toBeUndefined();
    expect(Array.from(restored.trajectory.warnings[3]!).length).toBe(500);
    for (const option of restored.routeOptions ?? []) {
      expect(option.trajectory.warnings).toEqual(restored.trajectory.warnings);
    }
  });

  it('caps untrusted warning counts at 64 per trajectory and per route option', () => {
    const robot = realRobot();
    const warnings = Array.from({ length: 80 }, (_, index) => `warning-${index}`);
    robot.trajectory.warnings = warnings;
    robot.routeOptions = robot.routeOptions?.map((option) => ({
      ...option,
      trajectory: { ...option.trajectory, warnings },
    }));
    const restored = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    expect(restored.trajectory.warnings).toEqual(warnings.slice(0, 64));
    for (const option of restored.routeOptions ?? []) {
      expect(option.trajectory.warnings).toEqual(warnings.slice(0, 64));
    }
  });

  it('sanitizes nested regeneration and original-snapshot warnings', () => {
    const robot = realRobot();
    const editable = robot.trajectory.editable;
    expect(editable?.kind).toBe('pathplanner-auto');
    if (editable?.kind !== 'pathplanner-auto') throw new Error('expected PathPlanner auto');
    const auto = {
      ...editable.auto,
      commandWarnings: ['nested warning', 'nested warning', 'bad\u0000warning'],
      paths: Object.fromEntries(Object.entries(editable.auto.paths).map(([name, path]) => [
        name,
        { ...path, parseWarnings: [`${name} warning`, `${name} warning`] },
      ])),
    };
    const original: NonNullable<Trajectory['original']> = {
      editable: { kind: 'pathplanner-auto', auto },
      samples: robot.trajectory.samples,
      events: robot.trajectory.events,
      warnings: ['snapshot warning', 'snapshot warning'],
      durationS: robot.trajectory.durationS,
      timingSource: robot.trajectory.timingSource,
    };
    robot.trajectory = {
      ...robot.trajectory,
      editable: { kind: 'pathplanner-auto', auto },
      original,
    };
    robot.routeOptions = robot.routeOptions?.map((option) => option.id === 'auto'
      ? { ...option, trajectory: robot.trajectory }
      : option);

    const restored = deserializeSession(serializeSession([robot], 'rebuilt-2026')).robots[0]!;
    const restoredEditable = restored.trajectory.editable;
    expect(restoredEditable?.kind).toBe('pathplanner-auto');
    if (restoredEditable?.kind !== 'pathplanner-auto') throw new Error('expected restored auto');
    expect(restoredEditable.auto.commandWarnings).toEqual(['nested warning', 'bad warning']);
    expect(restoredEditable.auto.paths.Pickup?.parseWarnings).toEqual(['Pickup warning']);
    expect(restored.trajectory.original?.warnings).toEqual(['snapshot warning']);
    expect(restored.trajectory.original?.editable).toEqual(restored.trajectory.editable);

    const regenerated = applyProfileToRobot(restored, restored.profileOptions![0]!.profile);
    expect(regenerated.trajectory.warnings).toContain('nested warning');
    expect(regenerated.trajectory.warnings).toContain('bad warning');
    expect(regenerated.trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    expect(regenerated.trajectory.warnings.join('\n')).not.toContain('\u0000');
    expect(new Set(regenerated.trajectory.warnings).size).toBe(regenerated.trajectory.warnings.length);
  });
});
