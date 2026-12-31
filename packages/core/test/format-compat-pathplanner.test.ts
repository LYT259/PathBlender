import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyProfileToTrajectory,
  deserializeSession,
  makeSession,
  generateAutoTrajectory,
  makeRobotConfig,
  parseAutoStructure,
  parsePathFile,
  parsePathJson,
  parsePathPlannerAuto,
  parseRobotProfile,
  resolveRobotConfig,
  sampleTrajectory,
  serializeSession,
  ParseError,
} from '../src';
import type { ParsedAuto, Trajectory } from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string): string => readFileSync(resolve(REFERENCE, name), 'utf8');
const pickupText = read('Pickup.path');
const scoreText = read('Score.path');
const exampleAutoText = read('Example Auto.auto');
const referenceProfile = parseRobotProfile(read('settings.json'), 'reference/settings.json')!;

const command = (type: string, data: Record<string, unknown>) => ({ type, data });
const path = (pathName: unknown) => command('path', { pathName });
const wait = (waitTime: unknown) => command('wait', { waitTime });
const named = (name: unknown) => command('named', { name });
const group = (type: string, ...commands: unknown[]) => command(type, { commands });
const autoText = (root: unknown, version: unknown = '2025.0') => JSON.stringify({
  version,
  command: root,
  resetOdom: true,
  folder: null,
  choreoAuto: false,
});
const resolveReference = (name: string): string | undefined =>
  name === 'Pickup' ? pickupText : name === 'Score' ? scoreText : undefined;

function autoTiming(trajectory: Trajectory) {
  expect(trajectory.editable?.kind).toBe('pathplanner-auto');
  const auto = (trajectory.editable as { kind: 'pathplanner-auto'; auto: ParsedAuto }).auto;
  expect(auto.timing).toBeDefined();
  return auto.timing!;
}

describe('PathPlanner pinned v2025.2.7 / file format 2025.0', () => {
  it('detects paths and autos by structure when extensions are renamed', () => {
    expect(parsePathFile(pickupText, 'renamed.json').source).toBe('pathplanner-path');
    expect(parsePathFile(exampleAutoText, 'renamed.json', resolveReference).source).toBe('pathplanner-auto');
  });

  it('reproduces the official Pickup single-path reference through the full real profile', () => {
    const imported = parsePathFile(pickupText, 'Pickup.path');
    const trajectory = applyProfileToTrajectory(imported, referenceProfile);

    expect(parsePathJson(pickupText, 'Pickup.path').version).toBe('2025.0');
    expect(trajectory.timingSource).toBe('full-config');
    expect(trajectory.samples).toHaveLength(33);
    expect(trajectory.durationS).toBe(3.136622553066529);
    expect(trajectory.samples[0]).toMatchObject({
      t: 0,
      x: 1.4267285779652068,
      y: 1.8797673373522068,
      heading: 0,
      vx: 0,
      omega: 0,
    });
    expect(Math.hypot(trajectory.samples[0]!.vy)).toBe(0);
    expect(trajectory.samples.at(-1)).toMatchObject({
      x: 7.726886294559709,
      y: 0.8077125277685265,
      heading: 0,
      vx: 0,
      omega: 0,
    });
    expect(Math.hypot(trajectory.samples.at(-1)!.vy)).toBe(0);
    expect(trajectory.geometry).toMatchObject({ lengthM: 0.9, widthM: 0.9 });
    expect(trajectory.moduleLocations[0]).toEqual({ x: 0.273, y: 0.273 });
    expect(trajectory.warnings.join('\n')).toContain('regenerated with real robot config');
    expect(trajectory.warnings.join('\n')).not.toContain('default robot config');
  });

  it('checks Score key times against independent golden-state values', () => {
    const trajectory = applyProfileToTrajectory(
      parsePathFile(scoreText, 'Score.path'),
      referenceProfile,
    );
    const golden = JSON.parse(read('golden-score.json')) as {
      states: { t: number; x: number; y: number; holonomicRotDeg: number; linearVelocity: number }[];
    };

    expect(trajectory.durationS).toBe(4.082737556237078);
    expect(trajectory.samples.at(-1)).toMatchObject({ x: 2.0728986001800274, y: 2.834336688351374 });
    expect(trajectory.samples.at(-1)!.heading * 180 / Math.PI).toBeCloseTo(122.06194368281355, 9);
    for (const index of [0, 10, 20, 30, golden.states.length - 1]) {
      const expected = golden.states[index]!;
      const actual = sampleTrajectory(trajectory.samples, expected.t)!;
      expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(actual.heading * 180 / Math.PI - expected.holonomicRotDeg)).toBeLessThanOrEqual(3);
      expect(Math.abs(Math.hypot(actual.vx, actual.vy) - expected.linearVelocity)).toBeLessThanOrEqual(0.2);
    }
  });

  it('labels Example Auto as a resolved-path composite with unknown named-command time', () => {
    const imported = parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', resolveReference);
    const trajectory = applyProfileToTrajectory(imported, referenceProfile);
    const timing = autoTiming(trajectory);

    expect(trajectory.durationS).toBe(9.219360109303606);
    expect(timing).toMatchObject({
      previewDurationS: 9.219360109303606,
      plannedPathS: 7.219360109303606,
      declaredWaitS: 2,
      unknownNamedCommands: ['print hello'],
      approximatedGroups: [],
      unsupportedCommandTypes: [],
      missingPathNames: [],
      isFullyResolved: false,
    });
    expect(trajectory.samples[0]).toMatchObject({ t: 0, x: 1.4267285779652068, y: 1.8797673373522068 });
    expect(trajectory.samples.at(-1)).toMatchObject({ x: 2.0728986001800274, y: 2.834336688351374 });
    const pickupEnd = 3.136622553066529;
    for (const t of [pickupEnd + 0.25, pickupEnd + 1, pickupEnd + 1.75]) {
      expect(sampleTrajectory(trajectory.samples, t)).toMatchObject({
        x: 7.726886294559709,
        y: 0.8077125277685265,
        vx: 0,
        vy: 0,
        omega: 0,
      });
    }
    expect(trajectory.warnings.join('\n')).toContain('named commands run in unknown time');

    const restored = deserializeSession(serializeSession([makeSession(trajectory)], 'rebuilt-2026'));
    expect(restored.robots[0]!.trajectory.samples).toEqual(JSON.parse(JSON.stringify(trajectory.samples)));
    expect(restored.robots[0]!.trajectory.warnings).toEqual(trajectory.warnings);
    expect(restored.robots[0]!.trajectory.editable).toEqual(trajectory.editable);
  });

  it('#451 keeps the outer marker label, resolves marker1 at the marker position and warns on unknown time', () => {
    const source = JSON.parse(pickupText) as { eventMarkers: { command: unknown }[] };
    const trajectory = parsePathFile(pickupText, 'Pickup.path');
    const markerEvents = trajectory.events.filter((event) => event.name === 'Example Marker');
    const commandEvents = trajectory.events.filter((event) => event.name === 'marker1');
    const NAMED_COMMAND_WARNING = 'named commands run in unknown time — not counted in the timeline';

    expect(source.eventMarkers[0]!.command).toBeDefined();
    expect(markerEvents).toHaveLength(1);
    expect(commandEvents).toHaveLength(1);
    expect(commandEvents[0]!.t).toBe(markerEvents[0]!.t);
    expect(markerEvents[0]!.t).toBeCloseTo(1.6374220450011117, 12);
    expect(markerEvents[0]!.t).toBeGreaterThan(0);
    expect(markerEvents[0]!.t).toBeLessThan(trajectory.durationS);

    expect(trajectory.warnings).toContain(
      'event marker commands run in unknown time — not counted in the timeline',
    );
    expect(trajectory.warnings.some((w) => w.includes('Example Marker') && w.includes('marker1'))).toBe(true);
    // Standalone .path does not claim an .auto-level routine named command.
    expect(trajectory.warnings).not.toContain(NAMED_COMMAND_WARNING);
  });
});

describe('#451 PathPlanner eventMarkers command timing and resolution', () => {
  const NAMED_COMMAND_WARNING = 'named commands run in unknown time — not counted in the timeline';
  const MARKER_UNKNOWN_WARNING = 'event marker commands run in unknown time — not counted in the timeline';

  const markerJson = (name: unknown, pos: unknown, command?: unknown) => ({
    name,
    waypointRelativePos: pos,
    endWaypointRelativePos: null,
    ...(command !== undefined ? { command } : {}),
  });
  const pathWithMarkers = (markers: unknown[]): string => {
    const p = JSON.parse(pickupText) as Record<string, unknown>;
    p.eventMarkers = markers;
    return JSON.stringify(p);
  };
  const eventTimes = (traj: Trajectory, name: string): number[] =>
    traj.events.filter((e) => e.name === name).map((e) => e.t);
  const autoWithPathName = (autoPathName: string, pathText: string, version: unknown = '2025.0') =>
    parsePathPlannerAuto(
      JSON.stringify({
        version,
        command: group('sequential', path(autoPathName)),
        resetOdom: true,
        folder: null,
        choreoAuto: false,
      }),
      'MarkerCombo.auto',
      (name) => (name === autoPathName ? pathText : undefined),
    );

  it('#451 does not invent duration or perturb official trajectory samples when marker commands change', () => {
    const baselinePath = JSON.parse(pickupText) as Record<string, unknown>;
    baselinePath.eventMarkers = [];
    const withoutMarkers = applyProfileToTrajectory(parsePathFile(JSON.stringify(baselinePath), 'Base.path'), referenceProfile);

    const busyMarker = markerJson('Outer', 0.5, group(
      'sequential',
      named('a'),
      wait(5),
      group('parallel', named('b'), command('conditional', { x: 1 })),
      path('NestedMotion'),
    ));
    const withBusyMarkerText = pathWithMarkers([busyMarker]);
    const standaloneDefault = parsePathFile(withBusyMarkerText, 'Busy.path');
    const standaloneProfiled = applyProfileToTrajectory(parsePathFile(withBusyMarkerText, 'Busy.path'), referenceProfile);
    const baseDefault = parsePathFile(JSON.stringify(baselinePath), 'Base.path');

    // Path trajectory duration and samples are byte-identical to a marker-free path.
    expect(standaloneProfiled.samples).toEqual(withoutMarkers.samples);
    expect(standaloneProfiled.durationS).toBe(withoutMarkers.durationS);
    expect(standaloneProfiled.durationS).toBe(3.136622553066529);
    expect(standaloneDefault.samples).toEqual(baseDefault.samples);
    expect(standaloneDefault.durationS).toBe(baseDefault.durationS);

    // Outer label, position and traceable command names preserved; each once.
    expect(eventTimes(standaloneProfiled, 'Outer')).toHaveLength(1);
    expect(eventTimes(standaloneProfiled, 'a')).toHaveLength(1);
    expect(eventTimes(standaloneProfiled, 'b')).toHaveLength(1);
    expect(eventTimes(standaloneProfiled, 'Outer')[0]).toBe(eventTimes(standaloneProfiled, 'a')[0]);
    expect(eventTimes(standaloneProfiled, 'Outer')[0]).toBe(eventTimes(standaloneProfiled, 'b')[0]);
    // Marker-internal wait(5) and nested path('NestedMotion') never enter the path timeline.
    expect(standaloneProfiled.warnings.join('\n')).toContain('NestedMotion');
    expect(standaloneProfiled.warnings).toContain(MARKER_UNKNOWN_WARNING);

    const combined = autoWithPathName('Busy', withBusyMarkerText);
    expect(autoTiming(combined).declaredWaitS).toBe(0);
    expect(autoTiming(combined).plannedPathS).toBeCloseTo(
      parsePathFile(pathWithMarkers([]), 'NoMarkers.path').durationS,
      9,
    );
    expect(autoTiming(combined).isFullyResolved).toBe(false);
  });

  it('#451 reports marker commands in Example Auto timing and events without polluting unknownNamedCommands', () => {
    const imported = parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', resolveReference);
    const trajectory = applyProfileToTrajectory(imported, referenceProfile);
    const timing = autoTiming(trajectory);

    expect(trajectory.durationS).toBe(9.219360109303606);
    expect(timing.unknownNamedCommands).toEqual(['print hello']);
    expect(timing.unknownEventCommands).toEqual(['marker1', 'marker2']);
    expect(timing.isFullyResolved).toBe(false);

    // Score's outer marker shares the label 'Example Marker' with Pickup's, at a different time.
    expect(eventTimes(trajectory, 'Example Marker')).toHaveLength(2);
    expect(eventTimes(trajectory, 'marker1')).toHaveLength(1);
    expect(eventTimes(trajectory, 'marker2')).toHaveLength(1);
    expect(eventTimes(trajectory, 'print hello')).toHaveLength(1);
    expect(eventTimes(trajectory, 'marker1')[0]).toBe(eventTimes(trajectory, 'Example Marker')[0]);
    expect(eventTimes(trajectory, 'marker2')[0]).toBe(eventTimes(trajectory, 'Example Marker')[1]);
    expect(eventTimes(trajectory, 'marker1')[0]).toBeLessThan(eventTimes(trajectory, 'print hello')[0]!);
    expect(eventTimes(trajectory, 'print hello')[0]).toBeLessThan(eventTimes(trajectory, 'marker2')[0]!);
    for (let i = 1; i < trajectory.events.length; i++) {
      expect(trajectory.events[i]!.t).toBeGreaterThanOrEqual(trajectory.events[i - 1]!.t);
    }
    expect(trajectory.warnings).toContain(MARKER_UNKNOWN_WARNING);
    expect(trajectory.warnings).toContain(NAMED_COMMAND_WARNING);
    expect(new Set(trajectory.warnings).size).toBe(trajectory.warnings.length);

    // Re-applying a profile and a session round-trip keep events, warnings and timing stable.
    const twice = applyProfileToTrajectory(trajectory, referenceProfile);
    expect(twice.events).toEqual(trajectory.events);
    expect(twice.warnings).toEqual(trajectory.warnings);
    const restored = deserializeSession(serializeSession([makeSession(twice)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.events).toEqual(twice.events);
    expect(restored.warnings).toEqual(twice.warnings);
    expect(autoTiming(restored).unknownEventCommands).toEqual(['marker1', 'marker2']);
  });

  it('#451 marks a path-only .auto unresolved when a referenced path has an unknown marker command', () => {
    const traj = autoWithPathName('Pickup', pickupText);
    const timing = autoTiming(traj);

    expect(timing.unknownNamedCommands).toEqual([]);
    expect(timing.unknownEventCommands).toEqual(['marker1']);
    expect(timing.isFullyResolved).toBe(false);
    expect(traj.warnings).toContain(MARKER_UNKNOWN_WARNING);

    const applied = applyProfileToTrajectory(traj, referenceProfile);
    expect(autoTiming(applied).isFullyResolved).toBe(false);
    expect(autoTiming(applied).unknownEventCommands).toEqual(['marker1']);
    expect(applied.warnings).toContain(MARKER_UNKNOWN_WARNING);

    // Loading the .path standalone and through applyProfileToTrajectory also warns once.
    const solo = applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), referenceProfile);
    expect(solo.warnings.filter((w) => w === MARKER_UNKNOWN_WARNING)).toHaveLength(1);
    expect(eventTimes(solo, 'marker1')).toHaveLength(1);
    expect(eventTimes(solo, 'Example Marker')).toHaveLength(1);
  });

  it('#451 fires repeated references of the same path once per segment at distinct segment times', () => {
    const source = JSON.stringify({
      version: '2025.0',
      command: group('sequential', path('toString'), path('toString')),
      resetOdom: true,
      folder: null,
      choreoAuto: false,
    });
    const traj = parsePathPlannerAuto(source, 'Repeat.auto', (name) => (name === 'toString' ? pickupText : undefined));
    const outer = eventTimes(traj, 'Example Marker');
    const inner = eventTimes(traj, 'marker1');

    expect(outer).toHaveLength(2);
    expect(inner).toHaveLength(2);
    expect(inner[0]).toBe(outer[0]);
    expect(inner[1]).toBe(outer[1]);
    expect(inner[1]!).toBeGreaterThan(inner[0]!);
  });

  it('#451 keeps concurrent, nested and path-referencing marker commands out of sequential segments', () => {
    const nestedCmd = group(
      'parallel',
      named('arm'),
      group('race', wait(3), group('deadline', command('cameraToggle', {}), path('SidePath'))),
    );
    const text = pathWithMarkers([markerJson('ConcurrentMarker', 0.4, nestedCmd)]);
    const resolveCalls: string[] = [];
    const traj = parsePathPlannerAuto(
      autoText(group('sequential', path('Main'), wait(0.5))),
      'ConcurrentMarker.auto',
      (name) => {
        resolveCalls.push(name);
        if (name === 'Main') return text;
        return undefined;
      },
    );
    const timing = autoTiming(traj);

    expect(resolveCalls).toEqual(['Main']); // nested marker path refs are never resolved into routine segments
    expect(traj.editable?.kind).toBe('pathplanner-auto');
    const autoStructure = (traj.editable as { kind: 'pathplanner-auto'; auto: ParsedAuto }).auto;
    expect(autoStructure.segments).toEqual([
      { kind: 'path', pathName: 'Main' },
      { kind: 'wait', seconds: 0.5 },
    ]);
    expect(timing.declaredWaitS).toBe(0.5); // marker's wait(3) is not a robot hold
    expect(timing.unknownEventCommands).toEqual(['arm']);
    expect(timing.isFullyResolved).toBe(false);
    expect(eventTimes(traj, 'ConcurrentMarker')).toHaveLength(1);
    expect(eventTimes(traj, 'arm')).toHaveLength(1);
    expect(traj.warnings.join('\n')).toContain('cameraToggle');
    expect(traj.warnings.join('\n')).toContain('SidePath');
    expect(traj.warnings.join('\n')).toContain('arm');

    const solo = parsePathFile(text, 'Concurrent.path');
    expect(eventTimes(solo, 'arm')).toHaveLength(1);
    expect(eventTimes(solo, 'ConcurrentMarker')).toHaveLength(1);
    expect(solo.warnings.join('\n')).toContain('cameraToggle');
  });

  it('#451 warns on unknown marker command types, over-deep nesting and empty/malformed races without crashing', () => {
    // 1. Unknown type only (no named commands inside): still unresolved + warned, outer label kept.
    const unknownTypePath = pathWithMarkers([
      markerJson('UnknownOnly', 0.3, command('futureVisionAlign', { speed: 2 })),
    ]);
    const unknownTraj = autoWithPathName('Main', unknownTypePath);
    expect(autoTiming(unknownTraj).unknownEventCommands).toEqual([]);
    expect(autoTiming(unknownTraj).isFullyResolved).toBe(false);
    expect(unknownTraj.warnings.join('\n')).toContain('futureVisionAlign');
    expect(eventTimes(unknownTraj, 'UnknownOnly')).toHaveLength(1);

    // 2. Over-deep nesting: shallow named command above depth 12 kept, deep one beyond limit omitted with warning.
    let deepCmd: unknown = named('tooDeepToSchedule');
    for (let i = 0; i < 14; i++) deepCmd = group('sequential', deepCmd);
    const deepTree = group('sequential', named('shallowNamed'), deepCmd);
    const deepPath = pathWithMarkers([markerJson('DeepMarker', 0.5, deepTree)]);
    const deepTraj = autoWithPathName('Main', deepPath);
    expect(autoTiming(deepTraj).unknownEventCommands).toEqual(['shallowNamed']);
    expect(autoTiming(deepTraj).unknownEventCommands).not.toContain('tooDeepToSchedule');
    expect(autoTiming(deepTraj).isFullyResolved).toBe(false);
    expect(deepTraj.warnings.join('\n')).toMatch(/12-level|nesting/);
    expect(eventTimes(deepTraj, 'DeepMarker')).toHaveLength(1);
    expect(eventTimes(deepTraj, 'shallowNamed')).toHaveLength(1);
    expect(eventTimes(deepTraj, 'tooDeepToSchedule')).toHaveLength(0);

    // 3. Empty non-race groups and null/absent commands are known no-ops: path-only auto IS fully resolved.
    for (const cmd of [
      null,
      undefined,
      group('sequential'),
      group('parallel'),
      group('deadline'),
      group('group'),
    ]) {
      const cleanPath = pathWithMarkers([markerJson('CleanMarker', 0.5, cmd)]);
      const cleanTraj = autoWithPathName('Main', cleanPath);
      expect(autoTiming(cleanTraj).unknownEventCommands).toEqual([]);
      expect(autoTiming(cleanTraj).isFullyResolved).toBe(true);
      expect(cleanTraj.warnings).not.toContain(MARKER_UNKNOWN_WARNING);
      expect(eventTimes(cleanTraj, 'CleanMarker')).toHaveLength(1);
    }

    // 4. Empty race never finishes upstream: unresolved + warning even though it has no named child.
    const emptyRacePath = pathWithMarkers([markerJson('EmptyRace', 0.5, group('race'))]);
    const raceTraj = autoWithPathName('Main', emptyRacePath);
    expect(autoTiming(raceTraj).isFullyResolved).toBe(false);
    expect(raceTraj.warnings.join('\n')).toMatch(/race.*never finishes|never finishes.*race/);

    // 5. Malformed non-object marker command: warn and mark unresolved, never crash or drop outer label.
    const malformedPath = pathWithMarkers([markerJson('MalformedMarker', 0.5, 'not-a-command')]);
    const malformedTraj = autoWithPathName('Main', malformedPath);
    expect(autoTiming(malformedTraj).isFullyResolved).toBe(false);
    expect(malformedTraj.warnings.join('\n')).toMatch(/event marker/i);
    expect(eventTimes(malformedTraj, 'MalformedMarker')).toHaveLength(1);
  });

  it('#451 resolves unsorted markers by position, preserves parse order, and dedupes identical (name, t) pairs', () => {
    const unsorted = [
      markerJson('late', 0.8, named('lateCmd')),
      markerJson('early', 0.2, named('earlyCmd')),
    ];
    const parsed = parsePathJson(pathWithMarkers(unsorted), 'Unsorted.path');
    expect(parsed.eventMarkers.map((m) => m.name)).toEqual(['late', 'early']); // not mutated in place

    const traj = parsePathFile(pathWithMarkers(unsorted), 'Unsorted.path');
    const lateT = eventTimes(traj, 'late')[0]!;
    const earlyT = eventTimes(traj, 'early')[0]!;
    const lateCmdT = eventTimes(traj, 'lateCmd')[0]!;
    const earlyCmdT = eventTimes(traj, 'earlyCmd')[0]!;
    expect(earlyT).toBeLessThan(lateT);
    expect(earlyCmdT).toBe(earlyT);
    expect(lateCmdT).toBe(lateT);
    for (let i = 1; i < traj.events.length; i++) {
      expect(traj.events[i]!.t).toBeGreaterThanOrEqual(traj.events[i - 1]!.t);
    }

    // Marker display name equals inner named command: emitted once, never duplicated.
    const sameName = pathWithMarkers([markerJson('intake', 0.5, named('intake'))]);
    const sameTraj = parsePathFile(sameName, 'SameName.path');
    expect(eventTimes(sameTraj, 'intake')).toHaveLength(1);
    expect(sameTraj.warnings).toContain(MARKER_UNKNOWN_WARNING);

    // Two distinct markers with different labels sharing a command name do not pretend to be each other.
    const distinct = pathWithMarkers([
      markerJson('OuterLabel', 0.5, named('innerCmd')),
    ]);
    const distinctTraj = parsePathFile(distinct, 'Distinct.path');
    expect(eventTimes(distinctTraj, 'OuterLabel')).toHaveLength(1);
    expect(eventTimes(distinctTraj, 'innerCmd')).toHaveLength(1);
  });
});

describe('PathPlanner settings.json absence, partial and complete profiles', () => {
  it('uses explicit default-config estimates when no settings profile is attached', () => {
    const trajectory = parsePathFile(pickupText, 'Pickup.path');

    expect(trajectory.timingSource).toBe('default-config');
    expect(trajectory.geometrySource).toBe('default');
    expect(trajectory.warnings.join('\n')).toContain('timing is an estimate');
    expect(trajectory.warnings.join('\n')).toContain('settings.json');
  });

  it('keeps partial geometry and dynamics visibly partial instead of claiming full calibration', () => {
    const profile = parseRobotProfile(JSON.stringify({
      robotWidth: 0.82,
      robotLength: 0.94,
      robotMass: 61.2,
    }), 'partial/settings.json')!;
    const trajectory = applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), profile);
    const resolved = resolveRobotConfig(profile);

    expect(trajectory.geometrySource).toBe('file');
    expect(trajectory.geometry).toMatchObject({ widthM: 0.82, lengthM: 0.94 });
    expect(trajectory.massKG).toBe(61.2);
    expect(trajectory.timingSource).toBe('partial-config');
    expect(resolved.provenance).toMatchObject({ massKG: 'file', moiKGm2: 'default', driveMotorType: 'default' });
    expect(trajectory.warnings.join('\n')).toContain('timing re-estimated with partial robot config');
    expect(trajectory.warnings.join('\n')).toContain('moiKGm2');
  });

  it('maps every generation input from the pinned complete settings file', () => {
    const resolved = resolveRobotConfig(referenceProfile);

    expect(Object.values(resolved.provenance).every((source) => source === 'file')).toBe(true);
    expect(referenceProfile.defaultConstraints).toMatchObject({
      maxVelMPS: 3,
      maxAccelMPSS: 3,
      nominalVoltageV: 12,
    });
    expect(referenceProfile.defaultConstraints!.maxAngVelRadPS).toBeCloseTo(540 * Math.PI / 180, 12);
    expect(referenceProfile.defaultConstraints!.maxAngAccelRadPSSq).toBeCloseTo(720 * Math.PI / 180, 12);
    expect(resolved.config.moduleConfig.driveCurrentLimitA).toBe(60);
  });

  it('applies nonzero bumper offsets from the settings file without moving the timeline (#458)', () => {
    const source = JSON.parse(read('settings.json')) as Record<string, unknown>;
    source['bumperOffsetX'] = 0.1;
    source['bumperOffsetY'] = -0.05;
    const profile = parseRobotProfile(JSON.stringify(source), 'offset/settings.json')!;
    const trajectory = applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), profile);

    expect(profile.geometry).toMatchObject({ lengthM: 0.9, widthM: 0.9, offsetX: 0.1, offsetY: -0.05 });
    expect(trajectory.geometry).toMatchObject({ offsetX: 0.1, offsetY: -0.05 });
    expect(trajectory.geometrySource).toBe('file');
    // Same official reference duration as the zero-offset profile above.
    expect(trajectory.durationS).toBe(3.136622553066529);
    expect(trajectory.warnings.join('\n')).not.toContain('bumper offset');
  });

  it('records invalid and unsupported profile values instead of applying them', () => {
    const profile = parseRobotProfile(JSON.stringify({
      robotWidth: 0.9,
      robotLength: 0.9,
      driveCurrentLimit: -5,
      driveMotorType: 'madeUp2027',
    }), 'invalid/settings.json')!;
    const resolved = resolveRobotConfig(profile);
    const trajectory = applyProfileToTrajectory(parsePathFile(pickupText, 'Pickup.path'), profile);

    expect(resolved.provenance).toMatchObject({ driveCurrentLimitA: 'invalid', driveMotorType: 'unsupported' });
    expect(profile.rejectedGenerationFields).toEqual({ driveCurrentLimit: -5 });
    expect(resolved.config.moduleConfig.driveCurrentLimitA).toBe(60);
    expect(trajectory.timingSource).toBe('partial-config');
    expect(trajectory.warnings.join('\n')).toContain('drive motor "madeUp2027" not supported');
  });
});

describe('PathPlanner .auto dependencies and degraded commands', () => {
  it('rejects a missing same-batch path reference with its name', () => {
    expect(() => parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', () => undefined))
      .toThrowError(expect.objectContaining({ kind: 'unrecognized-format' }));
    expect(() => parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', () => undefined))
      .toThrow(/Pickup/);
  });

  it('resolves a repeated path name once and replays the same source twice', () => {
    const calls: string[] = [];
    const source = autoText(group('sequential', path('Pickup'), wait(0.25), path('Pickup')));
    const parsed = parseAutoStructure(source, 'Repeated.auto', (name) => {
      calls.push(name);
      return resolveReference(name);
    });
    const trajectory = parsePathPlannerAuto(source, 'Repeated.auto', resolveReference);
    const single = parsePathFile(pickupText, 'Pickup.path').durationS;

    expect(calls).toEqual(['Pickup']);
    expect(parsed.segments).toEqual([
      { kind: 'path', pathName: 'Pickup' },
      { kind: 'wait', seconds: 0.25 },
      { kind: 'path', pathName: 'Pickup' },
    ]);
    expect(trajectory.durationS).toBeCloseTo(single * 2 + 0.25, 12);
    expect(autoTiming(trajectory).plannedPathS).toBeCloseTo(single * 2, 12);
  });

  it('keeps identical reference names isolated to each caller-supplied resolver', () => {
    const source = autoText(path('Shared'));
    const pickup = parsePathPlannerAuto(source, 'A.auto', () => pickupText);
    const score = parsePathPlannerAuto(source, 'B.auto', () => scoreText);

    expect(pickup.samples.at(-1)).toMatchObject({ x: 7.726886294559709, y: 0.8077125277685265 });
    expect(score.samples.at(-1)).toMatchObject({ x: 2.0728986001800274, y: 2.834336688351374 });
    expect(pickup.durationS).not.toBe(score.durationS);
  });

  it('#448 resolves Object-prototype path names as ordinary own keys without touching prototypes', () => {
    const names = [
      'toString',
      'constructor',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
      'toLocaleString',
      'isPrototypeOf',
      'propertyIsEnumerable',
    ];
    for (const name of names) {
      const source = autoText(group('sequential', path(name), wait(0.25), path(name)));
      const calls: string[] = [];
      const parsed = parseAutoStructure(source, `${name}.auto`, (key) => {
        calls.push(key);
        return pickupText;
      });

      expect(calls).toEqual([name]);
      expect(Object.prototype.hasOwnProperty.call(parsed.paths, name)).toBe(true);
      expect(parsed.paths[name]?.waypoints).toEqual(parsePathJson(pickupText, 'Pickup.path').waypoints);
      expect(parsed.segments).toEqual([
        { kind: 'path', pathName: name },
        { kind: 'wait', seconds: 0.25 },
        { kind: 'path', pathName: name },
      ]);

      const trajectory = parsePathFile(source, `${name}.auto`, (key) =>
        key === name ? pickupText : undefined,
      );
      const single = parsePathFile(pickupText, 'Pickup.path').durationS;
      expect(trajectory.durationS).toBeCloseTo(single * 2 + 0.25, 12);
      expect(trajectory.samples.at(-1)).toMatchObject({ x: 7.726886294559709, y: 0.8077125277685265 });
    }
    // No prototype pollution leaked onto plain objects.
    expect(({} as Record<string, unknown>).waypoints).toBeUndefined();
    expect(({} as Record<string, unknown>).globalConstraints).toBeUndefined();
  });

  it('#448 keeps __proto__ as an own data property through regeneration and session round-trip', () => {
    const source = autoText(group('sequential', path('__proto__'), wait(0.5), path('toString')));
    const trajectory = parsePathPlannerAuto(source, 'Proto.auto', (name) => {
      if (name === '__proto__') return pickupText;
      if (name === 'toString') return scoreText;
      return undefined;
    });
    expect(trajectory.samples.at(-1)).toMatchObject({ x: 2.0728986001800274, y: 2.834336688351374 });
    const pickupSolo = parsePathFile(pickupText, 'Pickup.path');
    expect(sampleTrajectory(trajectory.samples, pickupSolo.durationS * 0.5)).toMatchObject({
      x: expect.closeTo(sampleTrajectory(pickupSolo.samples, pickupSolo.durationS * 0.5)!.x, 9),
    });

    const profiled = applyProfileToTrajectory(trajectory, referenceProfile);
    expect(profiled.durationS).toBeGreaterThan(0);
    expect(profiled.timingSource).toBe('full-config');

    const restored = deserializeSession(serializeSession([makeSession(profiled)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.durationS).toBeCloseTo(profiled.durationS, 12);
    expect(restored.samples).toEqual(JSON.parse(JSON.stringify(profiled.samples)));
    const restoredAuto = restored.editable?.kind === 'pathplanner-auto' ? restored.editable.auto : undefined;
    expect(restoredAuto).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(restoredAuto!.paths, '__proto__')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(restoredAuto!.paths, 'toString')).toBe(true);
    expect(restoredAuto!.paths['__proto__']!.waypoints.length).toBe(2);

    const reApplied = applyProfileToTrajectory(restored, referenceProfile);
    expect(reApplied.durationS).toBeCloseTo(profiled.durationS, 12);
    expect(reApplied.samples).toEqual(profiled.samples);
    expect(reApplied.events).toEqual(profiled.events);
    expect(({} as Record<string, unknown>).waypoints).toBeUndefined();
  });

  it('#448 isolates inherited-name lookups per caller-supplied resolver (different sources)', () => {
    const source = autoText(path('toString'));
    const pickup = parsePathPlannerAuto(source, 'A.auto', (name) => (name === 'toString' ? pickupText : undefined));
    const score = parsePathPlannerAuto(source, 'B.auto', (name) => (name === 'toString' ? scoreText : undefined));

    expect(pickup.samples.at(-1)).toMatchObject({ x: 7.726886294559709, y: 0.8077125277685265 });
    expect(score.samples.at(-1)).toMatchObject({ x: 2.0728986001800274, y: 2.834336688351374 });
    expect(pickup.durationS).not.toBe(score.durationS);
  });

  it('#448 treats missing inherited-name references as actionable ParseError with structured names', () => {
    for (const name of ['toString', 'constructor', '__proto__']) {
      for (const viaUnified of [false, true]) {
        const source = autoText(group('sequential', path('Pickup'), path(name)));
        const calls: string[] = [];
        let caught: unknown;
        try {
          const resolver = (key: string) => {
            calls.push(key);
            return key === 'Pickup' ? pickupText : undefined;
          };
          if (viaUnified) parsePathFile(source, 'MissingRef.auto', resolver);
          else parsePathPlannerAuto(source, 'MissingRef.auto', resolver);
        } catch (error) {
          caught = error;
        }

        expect(calls).toEqual(['Pickup', name]);
        expect(caught).toBeInstanceOf(ParseError);
        expect(caught).not.toBeInstanceOf(TypeError);
        const err = caught as ParseError & {
          code?: string;
          reason?: string;
          pathName?: string;
          pathFileName?: string;
          detail?: string;
        };
        expect(err.kind).toBe('unrecognized-format');
        expect(err.fileName).toBe('MissingRef.auto');
        expect(err.code).toBe('pathplanner-reference');
        expect(err.reason).toBe('missing-path');
        expect(err.pathName).toBe(name);
        expect(err.pathFileName).toBe(`${name}.path`);
        expect(err.detail).toBe(`routine references path "${name}" — import the matching .path file too (drop it in the same batch)`);
        expect(err.message).toContain(name);
      }
    }
  });

  it('#448 never falls back to another path or prototype member when an inherited name is missing', () => {
    const source = autoText(path('constructor'));
    expect(() => parsePathPlannerAuto(source, 'NoFallback.auto', () => undefined)).toThrow(ParseError);

    // Hand-built structure with a plain-object paths map must not read Object.prototype members.
    const parsed = parseAutoStructure(autoText(path('Pickup')), 'Hand.auto', resolveReference);
    const handBuilt: ParsedAuto = { ...parsed, paths: { Pickup: parsed.paths.Pickup! } };
    const handSegments: ParsedAuto = { ...handBuilt, segments: [{ kind: 'path', pathName: 'toString' }] };
    const generated = generateAutoTrajectory(handSegments, makeRobotConfig());

    expect(generated.timing.missingPathNames).toEqual(['toString']);
    expect(generated.timing.isFullyResolved).toBe(false);
    expect(generated.warnings.join('\n')).toContain('toString');
  });

  it('#448 rejects invalid pathName values with ParseError instead of silently dropping the drive segment', () => {
    for (const bad of ['', 123, null, undefined, {}, ['Pickup']]) {
      const source = autoText(group('sequential', path(bad), path('Pickup')));
      let caught: unknown;
      try {
        parsePathPlannerAuto(source, 'BadName.auto', resolveReference);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ParseError);
      const err = caught as ParseError & { code?: string; reason?: string };
      expect(err.kind).toBe('unrecognized-format');
      expect(err.fileName).toBe('BadName.auto');
      expect(err.code).toBe('pathplanner-reference');
      expect(err.reason).toBe('invalid-path-reference');
      expect(err.message).toContain('pathName');
    }
  });

  it('#448 distinguishes referenced-path parse failures with causeKind and path identity', () => {
    const broken = JSON.stringify({ version: '2025.0', waypoints: [] });
    let caught: unknown;
    try {
      parsePathPlannerAuto(autoText(path('toString')), 'BrokenRef.auto', (name) =>
        name === 'toString' ? broken : undefined,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ParseError);
    const err = caught as ParseError & {
      code?: string;
      reason?: string;
      pathName?: string;
      pathFileName?: string;
      causeKind?: string;
    };
    expect(err.code).toBe('pathplanner-reference');
    expect(err.reason).toBe('path-parse-failed');
    expect(err.pathName).toBe('toString');
    expect(err.pathFileName).toBe('toString.path');
    expect(err.causeKind).toBe('empty-trajectory');
    expect(err.message).toContain('toString');
  });

  it('marks parallel, nested and unknown commands as unresolved sequential approximations', () => {
    const source = autoText(group('sequential',
      group('parallel', path('Pickup'), wait(10), named('arm')),
      command('conditional', {}),
    ));
    const trajectory = parsePathPlannerAuto(source, 'Groups.auto', resolveReference);
    const timing = autoTiming(trajectory);

    expect(timing.declaredWaitS).toBe(10);
    expect(timing.unknownNamedCommands).toEqual(['arm']);
    expect(timing.approximatedGroups).toEqual([
      { type: 'parallel', pathCount: 1, hasUnknownDuration: true, empty: false },
    ]);
    expect(timing.unsupportedCommandTypes).toEqual(['conditional']);
    expect(timing.isFullyResolved).toBe(false);
    expect(trajectory.warnings.join('\n')).toContain('approximated as sequential');
    expect(trajectory.warnings.join('\n')).toContain('duration is not represented');
  });

  it('warns when the 12-level command nesting boundary truncates a branch', () => {
    let branch: unknown = wait(4);
    for (let index = 0; index < 14; index++) branch = group('sequential', branch);
    const trajectory = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), branch)),
      'Deep.auto',
      resolveReference,
    );

    expect(autoTiming(trajectory).declaredWaitS).toBe(0);
    expect(autoTiming(trajectory).isFullyResolved).toBe(false);
    expect(trajectory.warnings.join('\n')).toContain('12-level limit');
  });

  it('rejects negative waits but degrades non-numeric waits to a visible zero-second preview', () => {
    expect(() => parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), wait(-1))),
      'Negative.auto',
      resolveReference,
    )).toThrow(ParseError);

    const degraded = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), wait('unknown'), wait(0.5))),
      'UnknownWait.auto',
      resolveReference,
    );
    expect(autoTiming(degraded).declaredWaitS).toBe(0.5);
    expect(autoTiming(degraded).isFullyResolved).toBe(false);
    expect(degraded.warnings.join('\n')).toContain('previewed as 0 s');
  });

  it('rejects empty command arrays and pathless wait-only routines', () => {
    for (const root of [group('sequential'), wait(1), named('noop')]) {
      expect(() => parsePathPlannerAuto(autoText(root), 'Empty.auto', resolveReference)).toThrow(ParseError);
    }
  });
});

describe('PathPlanner unknown versions and malformed numeric fields', () => {
  it('warns on an unknown .path version and ignores legacy typed constraints with another warning', () => {
    const legacy = JSON.parse(readFileSync(resolve(REFERENCE, '../legacy_reversed.path'), 'utf8')) as Record<string, unknown>;
    const parsed = parsePathJson(JSON.stringify(legacy), 'legacy.path');

    expect(parsed.version).toBe('2024.0');
    expect(parsed.parseWarnings.join('\n')).toContain('expected 2025.0');
    expect(parsed.parseWarnings.join('\n')).toContain('legacy "constraints" list (2 entries) is not applied');
    expect(parsed.parseWarnings.join('\n')).toContain('isReversed');
    expect(parsed.reversed).toBe(true);
  });

  it('#450 treats the real 2025.0 Example Auto as verified with no version warning', () => {
    const parsed = parseAutoStructure(exampleAutoText, 'Example Auto.auto', resolveReference);
    const trajectory = parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', resolveReference);
    const applied = applyProfileToTrajectory(trajectory, referenceProfile);

    expect(parsed.version).toBe('2025.0');
    expect(trajectory.warnings.filter((w) => w.includes('format version'))).toEqual([]);
    expect(applied.warnings.filter((w) => w.includes('format version'))).toEqual([]);
    expect(autoTiming(trajectory).isFullyResolved).toBe(false); // top-level "print hello" only
    expect(autoTiming(trajectory).unknownNamedCommands).toEqual(['print hello']);
  });

  it('#450 warns visibly on unknown future strings and keeps future commands unresolved', () => {
    for (const version of ['2026.0', '2027.1.2', 'unknown', 'v2025.0.0']) {
      const source = autoText(path('Pickup'), version);
      const trajectory = parsePathPlannerAuto(source, 'FutureString.auto', resolveReference);
      const timing = autoTiming(trajectory);
      const versionWarnings = trajectory.warnings.filter((w) => w.includes('format version'));

      expect(trajectory.samples.length).toBeGreaterThan(2);
      expect(versionWarnings).toHaveLength(1);
      expect(versionWarnings[0]).toContain(version);
      expect(versionWarnings[0]).toContain('2025.0');
      expect(timing.isFullyResolved).toBe(false);

      const applied = applyProfileToTrajectory(trajectory, referenceProfile);
      expect(applied.warnings.filter((w) => w.includes('format version'))).toEqual(versionWarnings);
    }

    // A future version carrying a command type not in v2025.2.7 must never be
    // silently equated to supported scheduling.
    const futureType = 'futureSwerveOrbit';
    const withFutureCommand = autoText(
      group('sequential', path('Pickup'), command(futureType, { speed: 99 })),
      '2026.0',
    );
    const trajectory = parsePathFile(withFutureCommand, 'FutureCmd.auto', resolveReference);
    const timing = autoTiming(trajectory);
    expect(timing.isFullyResolved).toBe(false);
    expect(timing.unsupportedCommandTypes).toContain(futureType);
    expect(trajectory.warnings.join('\n')).toContain('format version');
    expect(trajectory.warnings.join('\n')).toContain(`unsupported command type "${futureType}"`);
    expect(trajectory.durationS).toBeCloseTo(parsePathFile(pickupText, 'Pickup.path').durationS, 12);

    const restored = deserializeSession(serializeSession([makeSession(trajectory)], 'rebuilt-2026')).robots[0]!.trajectory;
    expect(restored.warnings.filter((w) => w.includes('format version'))).toHaveLength(1);
    expect(autoTiming(restored).isFullyResolved).toBe(false);
  });

  it('#450 keeps valid older .auto versions compatible with an explicit best-effort warning', () => {
    // Upstream v2025.2.7 rejects majors other than 2025, while a readable command
    // tree in an older .auto is still previewable — best-effort + warning, never silent.
    const parsed = parseAutoStructure(autoText(path('Pickup'), '2024.0'), 'Old.auto', resolveReference);
    const trajectory = parsePathPlannerAuto(autoText(path('Pickup'), '2024.0'), 'Old.auto', resolveReference);
    const versionWarnings = trajectory.warnings.filter((w) => w.includes('format version'));

    expect(parsed.version).toBe('2024.0');
    expect(trajectory.samples.length).toBeGreaterThan(2);
    expect(trajectory.durationS).toBeCloseTo(parsePathFile(pickupText, 'Pickup.path').durationS, 12);
    expect(versionWarnings).toHaveLength(1);
    expect(versionWarnings[0]).toContain('2024.0');
    expect(versionWarnings[0]).toContain('2025.0');
    expect(autoTiming(trajectory).isFullyResolved).toBe(false);

    const applied = applyProfileToTrajectory(trajectory, referenceProfile);
    expect(applied.warnings.filter((w) => w.includes('format version'))).toEqual(versionWarnings);
    expect(applied.warnings).not.toContain('generated with default robot config (Kraken X60 swerve) — timing is an estimate');
  });

  it('#450 warns best-effort on unverified 2025.x minor versions instead of calling them verified 2025.0', () => {
    const trajectory = parsePathPlannerAuto(autoText(path('Pickup'), '2025.1'), 'Minor.auto', resolveReference);
    const versionWarnings = trajectory.warnings.filter((w) => w.includes('format version'));

    expect(versionWarnings).toHaveLength(1);
    expect(versionWarnings[0]).toContain('2025.1');
    expect(versionWarnings[0]).toContain('2025.0');
    expect(autoTiming(trajectory).isFullyResolved).toBe(false);
  });

  it('#450 warns visibly on numeric, null, missing, boolean, array and object versions', () => {
    const cases: { label: string; build: () => string }[] = [
      { label: 'numeric 2026', build: () => autoText(path('Pickup'), 2026) },
      { label: 'null', build: () => autoText(path('Pickup'), null) },
      { label: 'missing', build: () => JSON.stringify({ command: path('Pickup'), resetOdom: true, folder: null, choreoAuto: false }) },
      { label: 'boolean true', build: () => autoText(path('Pickup'), true) },
      { label: 'array', build: () => autoText(path('Pickup'), ['2025.0']) },
      { label: 'object', build: () => autoText(path('Pickup'), { version: '2025.0' }) },
      { label: 'empty string', build: () => autoText(path('Pickup'), '') },
    ];

    for (const { label, build } of cases) {
      const text = build();
      const trajectory = parsePathPlannerAuto(text, 'BadVersion.auto', resolveReference);
      const versionWarnings = trajectory.warnings.filter((w) => w.includes('format version'));

      expect(trajectory.samples.length, label).toBeGreaterThan(2);
      expect(versionWarnings, label).toHaveLength(1);
      expect(versionWarnings[0], label).toContain('2025.0');
      expect(autoTiming(trajectory).isFullyResolved, label).toBe(false);

      // Object/array version content must not be dumped raw into warnings.
      if (label === 'object' || label === 'array') {
        expect(versionWarnings[0]).not.toContain('{"version"');
      }

      const viaUnified = parsePathFile(text, 'BadVersion.auto', resolveReference);
      expect(viaUnified.warnings.filter((w) => w.includes('format version'))).toEqual(versionWarnings);

      const restored = deserializeSession(serializeSession([makeSession(trajectory)], 'rebuilt-2026')).robots[0]!.trajectory;
      expect(restored.warnings.filter((w) => w.includes('format version'))).toEqual(versionWarnings);
      expect(autoTiming(restored).isFullyResolved).toBe(false);
    }
  });

  it('#450 rejects malformed .auto structures with ParseError rather than scheduling guesses', () => {
    // Missing or non-object command tree: wrong structure for 2025.0.
    for (const rootCommand of [undefined, null, [], 'path', 42]) {
      const text = JSON.stringify({ version: '2025.0', command: rootCommand, resetOdom: true });
      expect(() => parsePathPlannerAuto(text, 'Structure.auto', resolveReference)).toThrow(ParseError);
    }

    // Non-object entries or malformed data inside a command group are never silently skipped.
    const malformedChild = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), null, 42)),
      'MalformedChild.auto',
      resolveReference,
    );
    expect(autoTiming(malformedChild).isFullyResolved).toBe(false);
    expect(malformedChild.warnings.join('\n')).toMatch(/malformed command/i);

    const badData = parsePathPlannerAuto(
      autoText(group('sequential', path('Pickup'), { type: 'wait', data: 'broken' })),
      'BadData.auto',
      resolveReference,
    );
    expect(autoTiming(badData).isFullyResolved).toBe(false);
    expect(badData.warnings.join('\n')).toMatch(/data|waitTime/i);
  });

  it('rejects a malformed anchor coordinate, naming the file, waypoint and field (#449)', () => {
    const malformed = JSON.parse(pickupText) as {
      waypoints: { anchor: { x: unknown; y: number } }[];
    };
    malformed.waypoints[0]!.anchor.x = 'not-a-number';
    let caught: unknown;
    try {
      parsePathFile(JSON.stringify(malformed), 'Malformed.path');
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ParseError);
    expect(caught).toMatchObject({ kind: 'unrecognized-format', fileName: 'Malformed.path' });
    expect((caught as ParseError).message).toBe(
      'unrecognized-format: Malformed.path: waypoint 1 of 2: "anchor.x" must be a finite number (meters) — found a string',
    );
    // The untouched reference still imports with its own start point.
    expect(parsePathFile(pickupText, 'Pickup.path').samples[0]).toMatchObject({
      x: 1.4267285779652068,
      y: 1.8797673373522068,
    });
  });

  it('rejects truncated JSON and fewer than two waypoints', () => {
    expect(() => parsePathJson('{"version":"2025.0"', 'Truncated.path')).toThrow(ParseError);
    expect(() => parsePathJson(JSON.stringify({ version: '2025.0', waypoints: [] }), 'Empty.path'))
      .toThrowError(expect.objectContaining({ kind: 'empty-trajectory' }));
  });
});
