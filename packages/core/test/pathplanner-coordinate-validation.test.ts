/**
 * PathPlanner .path load-bearing coordinates must be finite numbers (#449).
 *
 * Before the fix every coordinate went through `num(value, 0)`: a string,
 * null, a missing axis or 1e400 silently became 0, and the import produced
 * a different route with no warning beyond the default-config notice. The
 * official pinned reference Pickup.path with waypoints[0].anchor.x set to a
 * string started at x=0 and still imported (3.60 s instead of 3.14 s).
 *
 * Upstream rejects such files: Waypoint.fromJson hands anchors and non-null
 * control points to Translation2d.fromJson, which reads numeric x/y
 * (pathplanner v2025.2.7, lib/path/waypoint.dart; PathPlannerLib
 * path.py Waypoint.fromJson / translation2dFromJson). A JSON null control
 * point is the one legal "empty" form. Variants below exist only in memory;
 * the reference files are never modified.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePathFile, parsePathJson, parsePathPlannerAuto, ParseError } from '../src';
import type { ParsedPath } from '../src';

const REFERENCE = resolve(__dirname, '../../../samples/pathplanner/reference');
const read = (name: string): string => readFileSync(resolve(REFERENCE, name), 'utf8');
const pickupText = read('Pickup.path');
const scoreText = read('Score.path');
const exampleAutoText = read('Example Auto.auto');

type Json = Record<string, unknown>;

/** The reference path with one mutation applied, re-serialized. */
function variant(text: string, mutate: (path: Json) => void): string {
  const path = JSON.parse(text) as Json;
  mutate(path);
  return JSON.stringify(path).replace('"__INFINITY__"', '1e400');
}

interface Expectation {
  /** 1-based waypoint whose field is bad. */
  waypoint?: number;
  /** Total waypoints, for the "waypoint N of M" locator. */
  of?: number;
  /** 1-based point-towards zone whose field is bad. */
  zone?: number;
  field: string;
  found: string;
}

/** The import must fail with an error that names file, waypoint/zone and field. */
function expectRejected(text: string, fileName: string, expected: Expectation): void {
  let caught: unknown;
  try {
    parsePathFile(text, fileName);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ParseError);
  const error = caught as ParseError;
  expect(error.kind).toBe('unrecognized-format');
  expect(error.fileName).toBe(fileName);
  expect(error.message).toContain(fileName);
  if (expected.waypoint !== undefined) {
    expect(error.message).toContain(`waypoint ${expected.waypoint} of ${expected.of ?? 2}`);
  }
  if (expected.zone !== undefined) expect(error.message).toContain(`point-towards zone ${expected.zone}`);
  expect(error.message).toContain(`"${expected.field}"`);
  expect(error.message).toContain(`found ${expected.found}`);
}

describe('PathPlanner .path rejects non-numeric load-bearing coordinates (#449)', () => {
  it('rejects the issue reproduction instead of starting the route at x=0', () => {
    const malformed = variant(pickupText, (path) => {
      (path.waypoints as Json[])[0]!.anchor = { x: 'not-a-number', y: 1.8797673373522068 };
    });

    expectRejected(malformed, 'Pickup.path', { waypoint: 1, field: 'anchor.x', found: 'a string' });
  });

  const anchorCases: Array<[string, (path: Json) => void, Expectation]> = [
    ['missing anchor.x', (path) => {
      const anchor = (path.waypoints as Json[])[0]!.anchor as Json;
      delete anchor.x;
    }, { waypoint: 1, field: 'anchor.x', found: 'nothing (field is missing)' }],
    ['null anchor.x', (path) => {
      ((path.waypoints as Json[])[0]!.anchor as Json).x = null;
    }, { waypoint: 1, field: 'anchor.x', found: 'null' }],
    ['boolean anchor.y', (path) => {
      ((path.waypoints as Json[])[1]!.anchor as Json).y = true;
    }, { waypoint: 2, field: 'anchor.y', found: 'a boolean' }],
    ['numeric-string anchor.x', (path) => {
      ((path.waypoints as Json[])[0]!.anchor as Json).x = '1.4267285779652068';
    }, { waypoint: 1, field: 'anchor.x', found: 'a string' }],
    ['non-finite anchor.y (JSON 1e400)', (path) => {
      ((path.waypoints as Json[])[0]!.anchor as Json).y = '__INFINITY__';
    }, { waypoint: 1, field: 'anchor.y', found: 'a non-finite number' }],
    ['anchor as array', (path) => {
      (path.waypoints as Json[])[1]!.anchor = [7.726886294559709, 0.8077125277685265];
    }, { waypoint: 2, field: 'anchor', found: 'an array' }],
    ['anchor null', (path) => {
      (path.waypoints as Json[])[0]!.anchor = null;
    }, { waypoint: 1, field: 'anchor', found: 'null' }],
    ['anchor missing', (path) => {
      delete (path.waypoints as Json[])[1]!.anchor;
    }, { waypoint: 2, field: 'anchor', found: 'nothing (field is missing)' }],
    ['waypoint entry null', (path) => {
      (path.waypoints as unknown as unknown[])[1] = null;
    }, { waypoint: 2, field: 'anchor', found: 'null' }],
  ];
  for (const [name, mutate, expected] of anchorCases) {
    it(`rejects ${name} and locates it`, () => {
      expectRejected(variant(pickupText, mutate), 'Locate.path', expected);
    });
  }

  it('rejects a negative-infinite anchor coordinate', () => {
    const text = variant(pickupText, (path) => {
      ((path.waypoints as Json[])[0]!.anchor as Json).x = '__INFINITY__';
    }).replace('1e400', '-1e400');
    expectRejected(text, 'NegInf.path', { waypoint: 1, field: 'anchor.x', found: 'a non-finite number' });
  });

  const controlCases: Array<[string, (path: Json) => void, Expectation]> = [
    ['string nextControl.x', (path) => {
      ((path.waypoints as Json[])[0]!.nextControl as Json).x = 'oops';
    }, { waypoint: 1, field: 'nextControl.x', found: 'a string' }],
    ['array nextControl', (path) => {
      (path.waypoints as Json[])[0]!.nextControl = [3.820494796624656, 1.2776543621065766];
    }, { waypoint: 1, field: 'nextControl', found: 'an array' }],
    ['prevControl with y missing', (path) => {
      (path.waypoints as Json[])[1]!.prevControl = { x: 5.891321406971974 };
    }, { waypoint: 2, field: 'prevControl.y', found: 'nothing (field is missing)' }],
    ['null prevControl.x', (path) => {
      ((path.waypoints as Json[])[1]!.prevControl as Json).x = null;
    }, { waypoint: 2, field: 'prevControl.x', found: 'null' }],
    ['non-finite nextControl.y (JSON 1e400)', (path) => {
      ((path.waypoints as Json[])[0]!.nextControl as Json).y = '__INFINITY__';
    }, { waypoint: 1, field: 'nextControl.y', found: 'a non-finite number' }],
    ['string prevControl', (path) => {
      (path.waypoints as Json[])[1]!.prevControl = '5.89, 0.81';
    }, { waypoint: 2, field: 'prevControl', found: 'a string' }],
  ];
  for (const [name, mutate, expected] of controlCases) {
    it(`rejects an invalid control point: ${name}`, () => {
      expectRejected(variant(pickupText, mutate), 'Control.path', expected);
    });
  }

  const zoneCases: Array<[string, (path: Json) => void, Expectation]> = [
    ['string fieldPosition', (path) => {
      (path.pointTowardsZones as Json[])[0]!.fieldPosition = 'goal';
    }, { zone: 1, field: 'fieldPosition', found: 'a string' }],
    ['fieldPosition missing', (path) => {
      delete (path.pointTowardsZones as Json[])[0]!.fieldPosition;
    }, { zone: 1, field: 'fieldPosition', found: 'nothing (field is missing)' }],
    ['null fieldPosition.y', (path) => {
      ((path.pointTowardsZones as Json[])[0]!.fieldPosition as Json).y = null;
    }, { zone: 1, field: 'fieldPosition.y', found: 'null' }],
  ];
  for (const [name, mutate, expected] of zoneCases) {
    it(`rejects an invalid point-towards target: ${name}`, () => {
      const pointing = readFileSync(resolve(REFERENCE, '../constrained_pointing.path'), 'utf8');
      expectRejected(variant(pointing, mutate), 'Pointing.path', expected);
    });
  }

  it('locates the second of three waypoints in Score.path', () => {
    const malformed = variant(scoreText, (path) => {
      ((path.waypoints as Json[])[1]!.anchor as Json).x = null;
    });
    expectRejected(malformed, 'Score.path', { waypoint: 2, of: 3, field: 'anchor.x', found: 'null' });
  });

  it('reports the first offending waypoint when several are corrupt', () => {
    const malformed = variant(pickupText, (path) => {
      ((path.waypoints as Json[])[0]!.nextControl as Json).y = 'bad';
      (path.waypoints as Json[])[1]!.anchor = 'worse';
    });
    expectRejected(malformed, 'First.path', { waypoint: 1, field: 'nextControl.y', found: 'a string' });
  });
});

describe('PathPlanner .path keeps legal coordinates and empty control points', () => {
  const reference = parsePathJson(pickupText, 'Pickup.path');

  it('parses the official reference anchors and control points exactly', () => {
    expect(reference.waypoints).toEqual([
      {
        anchor: { x: 1.4267285779652068, y: 1.8797673373522068 },
        prevControl: null,
        nextControl: { x: 3.820494796624656, y: 1.2776543621065766 },
      },
      {
        anchor: { x: 7.726886294559709, y: 0.8077125277685265 },
        prevControl: { x: 5.891321406971974, y: 0.8077125277685268 },
        nextControl: null,
      },
    ]);
  });

  it('treats null and absent control-point keys as the legal empty control point', () => {
    const nulled = parsePathJson(
      variant(pickupText, (path) => {
        (path.waypoints as Json[])[0]!.nextControl = null;
        (path.waypoints as Json[])[1]!.prevControl = null;
      }),
      'Null.path',
    );
    const absent = parsePathJson(
      variant(pickupText, (path) => {
        delete (path.waypoints as Json[])[0]!.nextControl;
        delete (path.waypoints as Json[])[1]!.prevControl;
      }),
      'Absent.path',
    );
    for (const parsed of [nulled, absent]) {
      expect(parsed.waypoints[0]).toEqual({ anchor: reference.waypoints[0]!.anchor, prevControl: null, nextControl: null });
      expect(parsed.waypoints[1]).toEqual({ anchor: reference.waypoints[1]!.anchor, prevControl: null, nextControl: null });
    }
    // The interior waypoint of Score.path keeps its two control points.
    const interior = parsePathJson(scoreText, 'Score.path').waypoints[1]!;
    expect(interior.prevControl).not.toBeNull();
    expect(interior.nextControl).not.toBeNull();
  });

  it('accepts zero and negative coordinates on anchors, control points and targets', () => {
    const parsed = parsePathJson(
      variant(pickupText, (path) => {
        (path.waypoints as Json[])[0]!.anchor = { x: 0, y: 0 };
        (path.waypoints as Json[])[0]!.nextControl = { x: -1, y: 0.5 };
        (path.waypoints as Json[])[1]!.anchor = { x: -1.25, y: -3.5 };
        (path.waypoints as Json[])[1]!.prevControl = { x: 0, y: -0.75 };
      }),
      'ZeroNegative.path',
    );
    expect(parsed.waypoints.map((w) => [w.anchor, w.prevControl, w.nextControl])).toEqual([
      [{ x: 0, y: 0 }, null, { x: -1, y: 0.5 }],
      [{ x: -1.25, y: -3.5 }, { x: 0, y: -0.75 }, null],
    ]);
    // constrained_pointing.path aims at x=0.0, y=5.5 — a legal zero axis.
    const pointing = parsePathJson(
      readFileSync(resolve(REFERENCE, '../constrained_pointing.path'), 'utf8'),
      'constrained_pointing.path',
    );
    expect(pointing.pointTowardsZones[0]!.fieldPosition).toEqual({ x: 0, y: 5.5 });
  });

  it('imports an unaffected path through the real entry point unchanged', () => {
    const direct = parsePathFile(pickupText, 'Pickup.path');
    expect(direct.samples[0]).toMatchObject({ x: 1.4267285779652068, y: 1.8797673373522068 });
    expect(direct.samples.at(-1)).toMatchObject({ x: 7.726886294559709, y: 0.8077125277685265 });
    const same: ParsedPath = reference;
    expect(same.version).toBe('2025.0');
  });
});

describe('PathPlanner .auto never builds a route from a corrupt referenced path', () => {
  const malformedPickup = variant(pickupText, (path) => {
    ((path.waypoints as Json[])[0]!.anchor as Json).x = 'not-a-number';
  });
  const resolveReference = (name: string): string | undefined =>
    name === 'Pickup' ? malformedPickup : name === 'Score' ? scoreText : undefined;

  it('fails the routine import with the routine file, referenced path, waypoint and field', () => {
    let caught: unknown;
    try {
      parsePathPlannerAuto(exampleAutoText, 'Example Auto.auto', resolveReference);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ParseError);
    const error = caught as ParseError;
    expect(error.kind).toBe('unrecognized-format');
    expect(error.fileName).toBe('Example Auto.auto');
    expect(error.message).toContain('referenced path "Pickup"');
    expect(error.message).toContain('Pickup.path');
    expect(error.message).toContain('waypoint 1 of 2');
    expect(error.message).toContain('"anchor.x"');
    expect(error.message).toContain('found a string');
  });

  it('is rejected through the format-detecting entry point as well', () => {
    expect(() => parsePathFile(exampleAutoText, 'Example Auto.auto', resolveReference))
      .toThrowError(/referenced path "Pickup".*"anchor\.x"/);
  });

  it('still imports the routine when a different referenced path is the corrupt one', () => {
    const corruptScore = variant(scoreText, (path) => {
      ((path.waypoints as Json[])[2]!.prevControl as Json).x = null;
    });
    expect(() => parsePathPlannerAuto(
      exampleAutoText,
      'Example Auto.auto',
      (name) => (name === 'Pickup' ? pickupText : name === 'Score' ? corruptScore : undefined),
    )).toThrowError(/referenced path "Score".*waypoint 3 of 3.*"prevControl\.x"/);
  });
});
