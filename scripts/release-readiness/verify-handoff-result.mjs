/**
 * Offline verification of a PathBlender handoff: did the session survive being
 * saved, copied to another machine (or upgraded / rolled back), reopened and
 * saved again — byte for byte where it must be, and field by field where it
 * may legitimately differ?
 *
 * Pure Node, zero dependencies, no network, no writes: it reads `.pb` session
 * files (plain JSON, `app: "pathblender"`, `version: 1`), unpacked solution
 * packages and the kit written by prepare-handoff-kit.mjs. The kit's
 * `kit-manifest.json` carries the expected facts, so this script also runs on
 * the second machine with nothing but Node and the USB stick.
 *
 * Usage:
 *   verify-handoff-result.mjs --kit <kit-dir> --results <dir> [--json] [options]
 *       Compare a results directory that mirrors the kit layout (see below).
 *   verify-handoff-result.mjs --kit <kit-dir> --package <unpacked-dir> [--baseline <machine-1.pb>] [--json]
 *       Compare one unpacked solution package (完整方案.pb, 各队方案/<队>.pb, 原始导入文件/<队>/…).
 *   verify-handoff-result.mjs --baseline <a.pb> --result <b.pb> [--json]
 *       Compare two session files directly.
 *   verify-handoff-result.mjs --kit <kit-dir> --verify-kit
 *       Re-hash every kit file against kit-manifest.json (the stick survived the copy).
 *   verify-handoff-result.mjs --kit <kit-dir> --selftest
 *       Built-in tamper drill (original bytes, start delay, mirror flag, tolerance,
 *       dropped team, mid-trajectory sample, plus an untouched control).
 *
 *   --ignore checks[,warnings,originals,color]   layers that may differ (checks: a file
 *                                          saved by v0.1.9 carries no `checks`; warnings: both
 *                                          the robot's and route alternatives' warnings; color:
 *                                          slot colors follow import order, so only two
 *                                          independent imports may need this)
 *   --pose-tolerance <m>                   numeric tolerance for poses, module positions
 *                                          (robot's and route alternatives') and sample positions
 *                                          (default 1e-6)
 *   --full-samples                         also compare every sample and name its index — the
 *                                          robot's own and every route-library alternative's
 *   --relaxed-originals                    kit inputs absent from 原始导入文件/ are
 *                                          warnings, not failures
 *   --fields handoff                       compare only what a handoff must preserve per robot
 *                                          (team number, start delay, visibility, mirror flag,
 *                                          alliance, sample count, duration, first/last pose,
 *                                          sample digest) — for a result re-saved by an older
 *                                          version that drops the fields it does not know; the
 *                                          dropped fields (route/profile libraries, module
 *                                          positions, profileId included) are then not reported
 *
 * Results layout expected by --results (every member optional):
 *   session/legacy-no-checks.pb       reopened from the kit's v0.1.9-style file, re-saved
 *   session/current-with-checks.pb    reopened from the kit's current file, re-saved
 *   session/fresh-import.pb           the kit inputs imported on the device itself, the
 *                                      design adjustments applied, re-saved (compared with
 *                                      the kit's import expectations; also the baseline of
 *                                      package/ when present)
 *   mirror/mirrored.pb                 mirror/straight_run + stop_and_score imported, 0001
 *                                      mirrored, saved (compared with the kit's reference
 *                                      and with the manifest's expectations)
 *   package/                           an unpacked solution package of the three-team session
 *
 * Layers:
 *   originals  byte-for-byte SHA-256 of the original imported files
 *   session    fieldId, custom field (`field`), robots (count, order, team number), name,
 *              teamName, displayName, startDelayS, visible, mirrored, color, teamAlliance,
 *              alliance, source, geometry, geometrySource, module positions, events, gaps,
 *              warnings, timingSource, massKG, holonomic, edited, the route library (each
 *              alternative's id, path, sample count, a digest over every sample and its
 *              trajectory's geometry, geometrySource, module positions, events, gaps,
 *              warnings, timingSource, durationS, massKG and holonomic), the profile library
 *              (each entry's id, path and stored configuration), the selected profileId,
 *              sequence, checks (toleranceS, fieldVariant), and per robot the sample count,
 *              first/last pose and a digest over every sample. A difference inside the module
 *              positions, a route alternative's trajectory or a profile entry is reported at
 *              its own field path. `savedAt` and `ui` are ignored. Numeric tolerances:
 *              module positions use --pose-tolerance, durations/times use 1e-9, and physical
 *              configuration numbers (`massKG`, `geometry`, stored profiles) are exact (JSON
 *              doubles round-trip losslessly). `--ignore warnings` skips warnings on both the
 *              active robot and its route alternatives.
 *              The on-device fresh import (results member session/fresh-import.pb) is held
 *              to a narrower contract, see importFacts: what the app may rebuild — ids
 *              (robot, routes, profiles, profileId), slot colors — and everything inside
 *              the libraries beyond paths and sample counts is not compared there.
 *
 * Exit codes: 0 everything compared equal; 1 at least one difference (listed in
 * JSON `differences`); 2 usage error, unreadable kit/baseline, or failed
 * --verify-kit; 3 only for --selftest: a tampered copy was NOT detected.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: verify-handoff-result.mjs (--kit <dir> --results <dir> | --kit <dir> --package <dir> [--baseline <.pb>] | --baseline <a.pb> --result <b.pb> | --kit <dir> --verify-kit | --kit <dir> --selftest) [--ignore checks,warnings,originals,color] [--pose-tolerance <m>] [--full-samples] [--relaxed-originals] [--fields all|handoff] [--json]';
const IGNOREABLE = ['checks', 'warnings', 'originals', 'color'];
const LEGACY_DEFAULT_CHECKS = { toleranceS: 0, fieldVariant: 'welded' };

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { kit: null, results: null, package: null, baseline: null, result: null, verifyKit: false, selftest: false, ignore: new Set(), poseTolerance: 1e-6, fullSamples: false, relaxedOriginals: false, fields: 'all', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new Error(`${a} 需要一个参数值\n${USAGE}`);
      i += 1;
      return v;
    };
    if (a === '--kit') out.kit = value();
    else if (a === '--results') out.results = value();
    else if (a === '--package') out.package = value();
    else if (a === '--baseline') out.baseline = value();
    else if (a === '--result') out.result = value();
    else if (a === '--verify-kit') out.verifyKit = true;
    else if (a === '--selftest') out.selftest = true;
    else if (a === '--ignore') {
      const names = value().split(',').map((s) => s.trim()).filter(Boolean);
      const bad = names.filter((n) => !IGNOREABLE.includes(n));
      if (bad.length) throw new Error(`--ignore 只接受 ${IGNOREABLE.join(', ')}；不认识：${bad.join(', ')}\n${USAGE}`);
      for (const n of names) out.ignore.add(n);
    } else if (a === '--pose-tolerance') {
      const v = Number.parseFloat(value());
      if (!Number.isFinite(v) || v < 0) throw new Error(`--pose-tolerance 需要一个非负数\n${USAGE}`);
      out.poseTolerance = v;
    } else if (a === '--full-samples') out.fullSamples = true;
    else if (a === '--relaxed-originals') out.relaxedOriginals = true;
    else if (a === '--fields') {
      const v = value();
      if (v !== 'all' && v !== 'handoff') throw new Error(`--fields 只接受 all 或 handoff；不认识：${v}\n${USAGE}`);
      out.fields = v;
    }
    else if (a === '--json') out.json = true;
    else throw new Error(`未知参数：${a}\n${USAGE}`);
  }
  // `--baseline` only names a baseline: pair mode is marked by `--result`, package mode may take one.
  if (out.baseline !== null && out.result === null && out.package === null) {
    throw new Error(`--baseline 必须与 --result 成对出现，或配合 --package 使用\n${USAGE}`);
  }
  const modes = [out.results !== null, out.package !== null, out.verifyKit, out.selftest, out.result !== null].filter(Boolean).length;
  if (modes === 0) throw new Error(`缺少比对模式\n${USAGE}`);
  if (modes > 1) throw new Error(`一次只能用一种模式（--results / --package / --verify-kit / --selftest / --baseline+--result）\n${USAGE}`);
  if (out.result !== null && out.baseline === null) throw new Error(`--baseline 与 --result 必须成对出现\n${USAGE}`);
  if (out.result === null && out.kit === null) throw new Error(`该模式需要 --kit\n${USAGE}`);
  return out;
}

export const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const sha256File = (path) => sha256Bytes(readFileSync(path));

const round = (v, d = 1e-6) => (typeof v === 'number' && Number.isFinite(v) ? Number((Math.round(v / d) * d).toPrecision(15)) : v);
const poseOf = (s) => (s ? { t: round(s.t), x: round(s.x), y: round(s.y), heading: round(s.heading) } : null);

/** Digest over every sample (t,x,y,heading,vx,vy,omega at 1e-9): any changed sample changes it. */
export function samplesDigest(samples) {
  const h = createHash('sha256');
  for (const s of samples) {
    h.update([s.t, s.x, s.y, s.heading, s.vx, s.vy, s.omega].map((v) => (typeof v === 'number' && Number.isFinite(v) ? (Math.round(v * 1e9) / 1e9).toFixed(9) : String(v))).join(',') + ';');
  }
  return h.digest('hex');
}

/** The long-axis mirror the app applies to one team (core mirrorAcrossLongAxis). */
export function mirrorSamples(samples, widthM) {
  const wrap = (a) => { let w = a; while (w > Math.PI) w -= 2 * Math.PI; while (w < -Math.PI) w += 2 * Math.PI; return w; };
  return samples.map((s) => ({ ...s, y: widthM - s.y, heading: wrap(-s.heading), vy: -s.vy, omega: -s.omega }));
}

/** Parse a .pb strictly. */
export function readSession(path) {
  let root;
  try {
    root = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`不是合法 JSON：${path}（${e instanceof Error ? e.message : String(e)}）`);
  }
  if (!root || typeof root !== 'object' || Array.isArray(root) || (root.app !== 'pathblender' && root.app !== 'ghpathblender') || root.version !== 1 || !Array.isArray(root.robots)) {
    throw new Error(`不是 PathBlender 会话文件（app/version/robots 不符）：${path}`);
  }
  return root;
}

/**
 * Projection of one route-library alternative. Kept distinct from the option's own
 * identity (`id`, `relPath`) so `routeMemberDiffs` can place option fields at
 * `routeOptions[i].<key>` and trajectory metadata under `routeOptions[i].trajectory.<key>`,
 * alongside `trajectory.samplesDigest`.
 */
function routeOptionFacts(o) {
  const t = o?.trajectory ?? {};
  const s = Array.isArray(t.samples) ? t.samples : [];
  return {
    id: o?.id,
    relPath: o?.relPath,
    sampleCount: s.length,
    samplesDigest: samplesDigest(s),
    trajectory: {
      geometry: t.geometry ?? null,
      geometrySource: t.geometrySource ?? null,
      moduleLocations: Array.isArray(t.moduleLocations) ? t.moduleLocations : [],
      events: Array.isArray(t.events) ? t.events.map((e) => `${e.name}@${round(e.t, 1e-9)}`) : [],
      gaps: Array.isArray(t.gaps) ? t.gaps.map((g) => `${g.kind}:${round(g.startT, 1e-9)}-${round(g.endT, 1e-9)}`) : [],
      warnings: Array.isArray(t.warnings) ? t.warnings : [],
      timingSource: t.timingSource ?? null,
      durationS: typeof t.durationS === 'number' && Number.isFinite(t.durationS) ? t.durationS : null,
      massKG: typeof t.massKG === 'number' && Number.isFinite(t.massKG) ? t.massKG : null,
      holonomic: typeof t.holonomic === 'boolean' ? t.holonomic : null,
    },
  };
}

/**
 * The compared projection of one robot; `widthM` adds the mirrored-form digest.
 * Module positions, route alternatives (with their samples' digest and trajectory
 * metadata) and profile entries (with the stored configuration) are kept so diffRobot
 * can report a change at the exact field. Absent and empty module lists both mean
 * "no modules"; an absent library is `null` (not the same as an empty one). Optional
 * persisted fields (`massKG`, `holonomic`, `displayName`, `edited`, `source`, `alliance`)
 * follow `deserializeSession`'s normalization (non-number mass / non-boolean holonomic /
 * non-string displayName → null, other missing values → null). `editable` and `original`
 * are not projected here because the loader rewrites their nested parse warnings on load.
 */
export function robotFacts(r, { widthM = 0 } = {}) {
  const samples = Array.isArray(r.samples) ? r.samples : [];
  const out = {
    teamNumber: r.teamNumber ?? '',
    name: r.name,
    teamName: r.teamName,
    startDelayS: round(r.startDelayS, 1e-9),
    visible: r.visible === true,
    mirrored: r.mirrored === true,
    color: typeof r.color === 'string' ? r.color.toUpperCase() : r.color,
    teamAlliance: r.teamAlliance ?? 'blue',
    routeId: r.routeId ?? null,
    geometry: r.geometry ?? null,
    geometrySource: r.geometrySource ?? null,
    moduleLocations: Array.isArray(r.moduleLocations) ? r.moduleLocations : [],
    events: Array.isArray(r.events) ? r.events.map((e) => `${e.name}@${round(e.t, 1e-9)}`) : [],
    gaps: Array.isArray(r.gaps) ? r.gaps.map((g) => `${g.kind}:${round(g.startT, 1e-9)}-${round(g.endT, 1e-9)}`) : [],
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
    timingSource: r.timingSource ?? null,
    sequence: Array.isArray(r.sequence?.segments)
      ? r.sequence.segments.map((s) => ({ routeId: s.routeId, waitBeforeS: round(s.waitBeforeS, 1e-9), playS: s.playS === undefined ? null : round(s.playS, 1e-9) }))
      : null,
    routeOptions: Array.isArray(r.routeOptions) ? r.routeOptions.map(routeOptionFacts) : null,
    profileOptions: Array.isArray(r.profileOptions)
      ? r.profileOptions.map((o) => ({ id: o.id, relPath: o.relPath, profile: o.profile ?? null }))
      : null,
    profileId: r.profileId ?? null,
    sampleCount: samples.length,
    durationS: round(samples.length ? samples[samples.length - 1].t : 0),
    massKG: typeof r.massKG === 'number' && Number.isFinite(r.massKG) ? r.massKG : null,
    holonomic: typeof r.holonomic === 'boolean' ? r.holonomic : null,
    displayName: typeof r.displayName === 'string' ? r.displayName : null,
    edited: r.edited ?? null,
    source: r.source ?? null,
    alliance: r.alliance ?? null,
    firstPose: poseOf(samples[0]),
    lastPose: poseOf(samples[samples.length - 1]),
    samplesDigest: samplesDigest(samples),
  };
  if (r.mirrored === true && widthM > 0) out.samplesDigestMirroredForm = samplesDigest(mirrorSamples(samples, widthM));
  return out;
}

/** Resolve a route id within a robot's route library to its device-independent relPath. */
function routeRelPathById(r, id) {
  if (typeof id !== 'string' || !id || !Array.isArray(r.routeOptions)) return null;
  const opt = r.routeOptions.find((o) => o?.id === id);
  return typeof opt?.relPath === 'string' ? opt.relPath : null;
}

/**
 * Device-independent sequence projection for fresh on-device imports (#504):
 * replaces random route UUIDs with each segment's stable route relPath (or an
 * explicit `unresolved:<id>` sentinel when a segment references no route option,
 * so broken references never silently pass).
 */
function importSequence(r) {
  if (!Array.isArray(r.sequence?.segments)) return null;
  return r.sequence.segments.map((s) => {
    const relPath = routeRelPathById(r, s.routeId);
    return {
      routeRelPath: relPath ?? `unresolved:${s.routeId ?? ''}`,
      waitBeforeS: round(s.waitBeforeS, 1e-9),
      playS: s.playS === undefined ? null : round(s.playS, 1e-9),
    };
  });
}

/**
 * The facts of an on-device import that must match the kit regardless of the
 * device: robotFacts minus the slot color (import order), random ids (routeId,
 * profileId) and the fields rebuilt/not-contractual on a fresh import — route and
 * profile libraries are compared by relative path and size, and sequence segments
 * reference routes by relative path rather than random routeId UUIDs (#504).
 * This shape is the kit manifest's `expect.import` contract with
 * prepare-handoff-kit.mjs and must not change its key set with robotFacts: an
 * older manifest carries exactly these keys and nothing else, so every robotFacts
 * extension must be stripped here explicitly.
 */
export function importFacts(r) {
  const {
    color: _color, routeId: _routeId, samplesDigestMirroredForm: _mirroredForm, profileId: _profileId,
    massKG: _massKG, holonomic: _holonomic, displayName: _displayName, edited: _edited, source: _source, alliance: _alliance,
    ...rest
  } = robotFacts(r);
  return {
    ...rest,
    sequence: importSequence(r),
    moduleLocations: rest.moduleLocations.length,
    routeOptions: rest.routeOptions?.map((o) => ({ relPath: o.relPath, sampleCount: o.sampleCount })) ?? null,
    profileOptions: rest.profileOptions?.map((o) => ({ relPath: o.relPath })) ?? null,
  };
}

/** Session-level facts: fieldId, custom field, checks, and the robots in file order. */
export function sessionFacts(file, { widthM = 0 } = {}) {
  return {
    fieldId: file.fieldId,
    customField: file.field ? { name: file.field.name ?? null, lengthM: file.field.lengthM, widthM: file.field.widthM } : null,
    checks: file.checks && typeof file.checks === 'object'
      ? { toleranceS: round(file.checks.toleranceS, 1e-9), fieldVariant: file.checks.fieldVariant }
      : null,
    robots: file.robots.map((r) => robotFacts(r, { widthM })),
  };
}

function sameValue(a, b, tol = 0) {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i], tol));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameValue(a[k], b[k], tol));
  }
  if (typeof a === 'number' || typeof b === 'number') {
    return a === b || (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol);
  }
  if ((a === undefined && b === null) || (b === undefined && a === null)) return true;
  return a === b;
}
const show = (v) => JSON.stringify(v) ?? String(v);

const ROBOT_KEYS = ['teamNumber', 'name', 'teamName', 'startDelayS', 'visible', 'mirrored', 'color', 'teamAlliance', 'routeId', 'geometry', 'geometrySource', 'moduleLocations', 'events', 'gaps', 'timingSource', 'sequence', 'routeOptions', 'profileOptions', 'profileId', 'sampleCount', 'durationS', 'massKG', 'holonomic', 'displayName', 'edited', 'source', 'alliance'];
/** What a handoff must preserve on a robot that was imported fresh on the receiving
 *  device: the library/identity bookkeeping above is the app's to rebuild. */
const HANDOFF_KEYS = ['teamNumber', 'startDelayS', 'visible', 'mirrored', 'teamAlliance', 'sampleCount', 'durationS'];
const POSE_KEYS = ['firstPose', 'lastPose', 'samplesDigest'];
/** At most this many changed samples of one trajectory, or changed member fields of one
 *  list, are spelled out; further ones are summarised as one line (a damaged file must
 *  not flood the report). */
const DETAIL_LIMIT = 20;
const OMITTED = (what) => ({ path: what, baseline: '…', result: `（超过 ${DETAIL_LIMIT} 处差异，后续省略）` });

/**
 * Member-by-member diff of a nested value: arrays by index, objects by key whatever the
 * key order, so that every difference is reported at its own field path. `tol` is the
 * numeric tolerance (0 = exact). @returns {{path,baseline,result}[]}
 */
export function leafDiffs(expected, actual, path, { tol = 0, limit = DETAIL_LIMIT } = {}) {
  const diffs = [];
  let omitted = false;
  const walk = (a, b, at) => {
    if (sameValue(a, b, tol)) return;
    if (diffs.length >= limit) { omitted = true; return; }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) { diffs.push({ path: at, baseline: a.length, result: b.length }); return; }
      a.forEach((x, i) => walk(x, b[i], `${at}[${i}]`));
      return;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[k], b[k], `${at}.${k}`);
      return;
    }
    diffs.push({ path: at, baseline: a ?? null, result: b ?? null });
  };
  walk(expected, actual, path);
  // The line is only printed when a differing member really was left out.
  if (omitted) diffs.push({ path, baseline: '…', result: `（超过 ${limit} 处差异，后续省略）` });
  return diffs;
}

/** --full-samples: the first differing field of every changed sample, by index (≤ DETAIL_LIMIT;
 *  the summarising line is only printed when a changed sample really is left out). */
function sampleDiffs(a, b, path, poseTolerance) {
  const diffs = [];
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    const sa = a[i] ?? {};
    const sb = b[i] ?? {};
    const k = ['t', 'x', 'y', 'heading', 'vx', 'vy', 'omega'].find((f) => !sameValue(sa[f], sb[f], f === 't' ? 1e-9 : poseTolerance));
    if (!k) continue;
    if (diffs.length >= DETAIL_LIMIT) { diffs.push(OMITTED(path)); break; }
    diffs.push({ path: `${path}[${i}].${k}`, baseline: sa[k], result: sb[k] });
  }
  return diffs;
}

/**
 * A library (route or profile) that is absent on one side or has another number of
 * entries is one difference naming its entries; otherwise `members` compares entry by
 * entry. An absent library is `null`, an empty one `[]` — they are not the same.
 */
function listDiffs(expected, actual, path, members) {
  const a = expected ?? null;
  const b = actual ?? null;
  if (a !== null && b !== null && a.length === b.length) return members(a, b, path);
  if (sameValue(a, b, 0)) return [];
  const label = (list) => (list ?? []).map((o) => o?.id ?? o?.relPath ?? null);
  return [{ path, baseline: a === null ? null : label(a), result: b === null ? null : label(b) }];
}

const arrayOrEmpty = (v) => (Array.isArray(v) ? v : []);

/**
 * Metadata of one route option's stored `trajectory` (everything in routeOptionFacts'
 * `trajectory` projection except samples, which `samplesDigest` / `--full-samples` cover):
 * - `moduleLocations`: metres, compared with `poseTolerance` via leafDiffs (absent ≡ empty);
 * - `geometry`: physical dimensions, exact like top-level `geometry`, via leafDiffs so a
 *   changed dimension is reported at `…trajectory.geometry.lengthM`;
 * - `durationS`: seconds, 1e-9 tolerance like the active robot's duration;
 * - `massKG`: physical mass like `profileOptions.profile.massKG`, exact;
 * - `events`, `gaps` (1e-9-rounded string projections, like the active robot's), `warnings`
 *   (skipped when `--ignore warnings`), `geometrySource`, `timingSource`, `holonomic`.
 */
function routeTrajectoryDiffs(expected, actual, tPath, { poseTolerance = 1e-6, ignore = new Set() } = {}) {
  const diffs = [];
  const a = expected ?? {};
  const b = actual ?? {};
  for (const key of Object.keys(a)) {
    if (key === 'warnings' && ignore.has('warnings')) continue;
    if (key === 'moduleLocations') {
      diffs.push(...leafDiffs(arrayOrEmpty(a.moduleLocations), arrayOrEmpty(b.moduleLocations), `${tPath}.moduleLocations`, { tol: poseTolerance }));
    } else if (key === 'geometry') {
      diffs.push(...leafDiffs(a.geometry ?? null, b.geometry ?? null, `${tPath}.geometry`, { tol: 0 }));
    } else {
      const tol = key === 'durationS' ? 1e-9 : 0;
      if (!sameValue(a[key], b[key], tol)) diffs.push({ path: `${tPath}.${key}`, baseline: a[key] ?? null, result: b[key] ?? null });
    }
  }
  return diffs;
}

/**
 * Two route libraries of equal length: every alternative keeps its identity (id, path,
 * sample count), a digest over all of its samples and its trajectory metadata, named by
 * its index. With --full-samples the changed sample indexes of each alternative are
 * listed too (the raw `routeOptions` are needed for that). Only the keys the expected
 * facts carry are compared — a manifest written by an older kit names what an import
 * must reproduce. `--ignore warnings` suppresses route trajectory warnings as well.
 */
function routeMemberDiffs(a, b, path, { fullSamples = false, poseTolerance = 1e-6, ignore = new Set(), expectedRoutes = null, actualRoutes = null } = {}) {
  const diffs = [];
  a.forEach((option, i) => {
    const other = b[i] ?? {};
    // `samplesDigest` is a fact about the alternative's trajectory, so it is named where that trajectory lives.
    for (const key of Object.keys(option ?? {})) {
      if (key === 'trajectory') {
        diffs.push(...routeTrajectoryDiffs(option.trajectory, other.trajectory, `${path}[${i}].trajectory`, { poseTolerance, ignore }));
      } else if (!sameValue(option[key], other[key], 0)) {
        diffs.push({ path: `${path}[${i}]${key === 'samplesDigest' ? '.trajectory.samplesDigest' : `.${key}`}`, baseline: option[key] ?? null, result: other[key] ?? null });
      }
    }
  });
  if (fullSamples && Array.isArray(expectedRoutes) && Array.isArray(actualRoutes)) {
    const n = Math.min(expectedRoutes.length, actualRoutes.length);
    for (let i = 0; i < n; i += 1) {
      diffs.push(...sampleDiffs(arrayOrEmpty(expectedRoutes[i]?.trajectory?.samples), arrayOrEmpty(actualRoutes[i]?.trajectory?.samples), `${path}[${i}].trajectory.samples`, poseTolerance));
    }
  }
  return diffs;
}

/**
 * Strict per-robot diff (exact flags/text, tolerant numbers). Module positions, the
 * route library and the profile library are compared member by member, so a change
 * is reported at its own field (e.g. `robots[1261].moduleLocations[0].y`,
 * `robots[1261].routeOptions[1].trajectory.samples[10].x`,
 * `robots[1261].profileOptions[0].profile.massKG`), never as a count or a blob.
 * @returns {{path,baseline,result}[]}
 */
export function diffRobot(expected, actual, label, { poseTolerance = 1e-6, ignore = new Set(), fullSamples = false, expectedSamples = null, actualSamples = null, expectedRouteOptions = null, actualRouteOptions = null, keys = ROBOT_KEYS } = {}) {
  const diffs = [];
  // Warnings ride along with the full projection; the handoff-only scope leaves them out.
  if (keys !== HANDOFF_KEYS && !ignore.has('warnings') && !keys.includes('warnings')) keys = [...keys, 'warnings'];
  // Slot colors follow import order, not team identity: ignored only between two independent imports.
  const compared = keys.filter((key) => !(ignore.has('color') && key === 'color'));
  for (const key of compared) {
    if (key === 'moduleLocations') {
      // Positions in metres: the pose tolerance, like the samples. Absent ≡ empty.
      diffs.push(...leafDiffs(expected.moduleLocations, actual.moduleLocations, `${label}.${key}`, { tol: poseTolerance }));
    } else if (key === 'routeOptions') {
      diffs.push(...listDiffs(expected.routeOptions, actual.routeOptions, `${label}.${key}`, (a, b, path) => routeMemberDiffs(a, b, path, { fullSamples, poseTolerance, ignore, expectedRoutes: expectedRouteOptions, actualRoutes: actualRouteOptions })));
    } else if (key === 'profileOptions') {
      // A configuration is identity, like `geometry`: exact.
      diffs.push(...listDiffs(expected.profileOptions, actual.profileOptions, `${label}.${key}`, (a, b, path) => leafDiffs(a, b, path)));
    } else {
      const tol = key === 'startDelayS' || key === 'durationS' ? 1e-9 : 0;
      if (!sameValue(expected[key], actual[key], tol)) diffs.push({ path: `${label}.${key}`, baseline: expected[key], result: actual[key] });
    }
  }
  for (const poseKey of ['firstPose', 'lastPose']) {
    if (!sameValue(expected[poseKey], actual[poseKey], poseTolerance)) diffs.push({ path: `${label}.${poseKey}`, baseline: expected[poseKey], result: actual[poseKey] });
  }
  if (expected.samplesDigest !== actual.samplesDigest) {
    diffs.push({ path: `${label}.samplesDigest`, baseline: expected.samplesDigest, result: actual.samplesDigest });
  }
  if (fullSamples && Array.isArray(expectedSamples) && Array.isArray(actualSamples)) diffs.push(...sampleDiffs(expectedSamples, actualSamples, `${label}.samples`, poseTolerance));
  // A mirrored robot whose only differences are its samples changed representation
  // (source coordinates ↔ mirrored baked in): the #455 signature.
  if (expected.mirrored && diffs.length > 0 && diffs.every((d) => /^\.samples(\[|Digest)|\.(firstPose|lastPose)$/.test(d.path.slice(label.length)))) {
    for (const d of diffs) d.hint = '镜像队的采样表示形式变了（源坐标 ↔ 已烘焙镜像），其余字段一致——#455「保存后重开失效」的典型特征';
  }
  return diffs;
}

/**
 * Strict diff of two session files. @returns {{path:string, baseline:*, result:*}[]}
 */
export function diffSessions(baselineFile, resultFile, { poseTolerance = 1e-6, ignore = new Set(), fullSamples = false, keys = ROBOT_KEYS } = {}) {
  const diffs = [];
  const b = sessionFacts(baselineFile);
  const r = sessionFacts(resultFile);
  if (b.fieldId !== r.fieldId) diffs.push({ path: 'fieldId', baseline: b.fieldId, result: r.fieldId });
  if (!sameValue(b.customField, r.customField, 1e-9)) diffs.push({ path: 'field', baseline: b.customField, result: r.customField });
  if (!ignore.has('checks') && !sameValue(b.checks, r.checks, 1e-9)) diffs.push({ path: 'checks', baseline: b.checks, result: r.checks });
  const bt = b.robots.map((x) => x.teamNumber);
  const rt = r.robots.map((x) => x.teamNumber);
  if (bt.length !== rt.length) diffs.push({ path: 'robots.count', baseline: bt.length, result: rt.length });
  if (bt.join(',') !== rt.join(',')) diffs.push({ path: 'robots.order', baseline: bt, result: rt });
  // Pair by team number (the stable identity); robots without one pair by file order.
  const used = new Set();
  b.robots.forEach((br, index) => {
    let ri = br.teamNumber
      ? resultFile.robots.findIndex((x, j) => !used.has(j) && x.teamNumber === br.teamNumber)
      : (!used.has(index) && resultFile.robots[index] ? index : -1);
    const label = `robots[${br.teamNumber || index}]`;
    if (ri < 0) {
      diffs.push({ path: label, baseline: 'present', result: 'missing' });
      return;
    }
    used.add(ri);
    diffs.push(...diffRobot(br, r.robots[ri], label, {
      poseTolerance, ignore, fullSamples, keys,
      expectedSamples: fullSamples && Array.isArray(baselineFile.robots[index]?.samples) ? baselineFile.robots[index].samples : null,
      actualSamples: fullSamples && Array.isArray(resultFile.robots[ri]?.samples) ? resultFile.robots[ri].samples : null,
      // The raw libraries, for --full-samples: the digest alone cannot name a sample index.
      expectedRouteOptions: fullSamples && Array.isArray(baselineFile.robots[index]?.routeOptions) ? baselineFile.robots[index].routeOptions : null,
      actualRouteOptions: fullSamples && Array.isArray(resultFile.robots[ri]?.routeOptions) ? resultFile.robots[ri].routeOptions : null,
    }));
  });
  resultFile.robots.forEach((x, j) => {
    if (!used.has(j)) diffs.push({ path: `robots[${x.teamNumber || j}]`, baseline: 'absent', result: 'extra robot' });
  });
  return diffs;
}

/** Relative POSIX paths of every file under `dir`, sorted. */
export function listFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const relPath = rel ? `${rel}/${name}` : name;
      if (statSync(join(dir, relPath)).isDirectory()) walk(relPath);
      else out.push(relPath);
    }
  };
  walk('');
  return out;
}

/** Load and shape-check a kit manifest. */
export function loadKit(kitDir) {
  const path = join(kitDir, 'kit-manifest.json');
  if (!existsSync(path)) throw new Error(`kit-manifest.json 不存在：${path}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`kit-manifest.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (manifest.kind !== 'pathblender-handoff-kit' || manifest.kitVersion !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.teams) || !manifest.expect || !manifest.mirror) {
    throw new Error('kit-manifest.json 不是 prepare-handoff-kit.mjs 生成的交接验证包（kind/kitVersion/files/teams/expect/mirror）');
  }
  return manifest;
}

/** Re-hash every kit file against the manifest. */
export function verifyKitFiles(kitDir, manifest) {
  const problems = [];
  for (const f of manifest.files) {
    const p = join(kitDir, f.path);
    if (!existsSync(p)) { problems.push(`missing ${f.path}`); continue; }
    const bytes = statSync(p).size;
    if (bytes !== f.bytes) problems.push(`size ${f.path}: disk ${bytes}, manifest ${f.bytes}`);
    const sha = sha256File(p);
    if (sha !== f.sha256) problems.push(`sha256 ${f.path}: disk ${sha}, manifest ${f.sha256}`);
  }
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const rel of listFiles(kitDir)) {
    if (rel === 'kit-manifest.json' || rel === 'README.txt') continue;
    if (!listed.has(rel)) problems.push(`unexpected ${rel}`);
  }
  return { ok: problems.length === 0, problems, files: manifest.files.length };
}

/** Which kit input (if any) of `teamNumber` has exactly these bytes and file name? */
export function matchOriginal(manifest, teamNumber, fileName, sha) {
  const team = manifest.teams.find((t) => t.teamNumber === teamNumber);
  if (!team) return null;
  return team.files.find((f) => f.sha256 === sha && f.basename === basename(fileName)) ?? null;
}

const check = (id, layer, differences, extra = {}) => {
  // A shared hint (e.g. the #455 mirror signature) is printed once per check, not per diff.
  const hint = differences.find((d) => d.hint)?.hint;
  return { id, layer, ok: differences.length === 0, differences: differences.map(({ hint: _h, ...d }) => d), ...(hint ? { hint } : {}), ...extra };
};

/** Read a session for the result side: unreadable → a failing check, not an abort. */
function readResultSession(path) {
  try {
    return { file: readSession(path) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Compare an unpacked solution package with the baseline session and the kit inputs. */
export function verifyPackage(manifest, packageDir, baselinePath, { poseTolerance = 1e-6, ignore = new Set(), fullSamples = false, relaxedOriginals = false, keys = ROBOT_KEYS } = {}) {
  const checks = [];
  const baseline = readSession(baselinePath);
  const baselineFacts = sessionFacts(baseline);
  const options = { poseTolerance, ignore, fullSamples, keys };
  const full = join(packageDir, '完整方案.pb');
  const fullResult = existsSync(full) ? readResultSession(full) : { error: 'missing' };
  checks.push(check('完整方案.pb', 'session', fullResult.error
    ? [{ path: '完整方案.pb', baseline: 'PathBlender session', result: fullResult.error }]
    : diffSessions(baseline, fullResult.file, options)));
  // Per-team sessions: exactly that team's robot with the same facts.
  const teamDir = join(packageDir, '各队方案');
  const teamFiles = existsSync(teamDir) ? listFiles(teamDir) : [];
  for (const br of baseline.robots) {
    const team = br.teamNumber || '';
    const id = `各队方案/${team}.pb`;
    if (!teamFiles.includes(`${team}.pb`)) {
      checks.push(check(id, 'session', [{ path: id, baseline: 'present', result: 'missing' }]));
      continue;
    }
    const single = readResultSession(join(teamDir, `${team}.pb`));
    if (single.error) {
      checks.push(check(id, 'session', [{ path: id, baseline: 'PathBlender session', result: single.error }]));
      continue;
    }
    const diffs = [];
    const singleFacts = sessionFacts(single.file);
    if (singleFacts.fieldId !== baselineFacts.fieldId) diffs.push({ path: `${id}.fieldId`, baseline: baselineFacts.fieldId, result: singleFacts.fieldId });
    if (!sameValue(singleFacts.customField, baselineFacts.customField, 1e-9)) diffs.push({ path: `${id}.field`, baseline: baselineFacts.customField, result: singleFacts.customField });
    if (single.file.robots.length !== 1) diffs.push({ path: `${id}.robots.count`, baseline: 1, result: single.file.robots.length });
    const robot = single.file.robots[0] ?? {};
    diffs.push(...diffRobot(robotFacts(br), robotFacts(robot), `${id}.robots[0]`, {
      ...options,
      expectedSamples: fullSamples && Array.isArray(br.samples) ? br.samples : null,
      actualSamples: fullSamples && Array.isArray(robot.samples) ? robot.samples : null,
      expectedRouteOptions: fullSamples && Array.isArray(br.routeOptions) ? br.routeOptions : null,
      actualRouteOptions: fullSamples && Array.isArray(robot.routeOptions) ? robot.routeOptions : null,
    }));
    if (!ignore.has('checks') && !sameValue(baseline.checks ?? null, single.file.checks ?? null, 1e-9)) {
      diffs.push({ path: `${id}.checks`, baseline: baseline.checks ?? null, result: single.file.checks ?? null });
    }
    checks.push(check(id, 'session', diffs));
  }
  // Originals: byte-identical to the kit inputs of that team (matched by sha256 + file name).
  if (!ignore.has('originals')) {
    const originalsDir = join(packageDir, '原始导入文件');
    for (const team of manifest.teams) {
      const dir = join(originalsDir, team.teamNumber);
      const diffs = [];
      const warnings = [];
      const found = new Set();
      const changed = new Set();
      for (const rel of existsSync(dir) ? listFiles(dir) : []) {
        const sha = sha256File(join(dir, rel));
        const hit = matchOriginal(manifest, team.teamNumber, rel, sha);
        if (hit) found.add(hit.path);
        else {
          // A kit input's name with other bytes is a changed original; the "not included"
          // report below is skipped for it so one defect is reported once.
          if (team.files.some((f) => f.basename === basename(rel))) changed.add(basename(rel));
          diffs.push({ path: `原始导入文件/${team.teamNumber}/${rel}`, baseline: `kit input for ${team.teamNumber} named ${basename(rel)}`, result: `sha256 ${sha.slice(0, 16)}… matches no kit input` });
        }
      }
      for (const f of team.files) {
        if (found.has(f.path) || changed.has(f.basename)) continue;
        const d = { path: `原始导入文件/${team.teamNumber}/…/${f.basename}`, baseline: `kit input ${f.path} (${f.sha256.slice(0, 16)}…)`, result: 'not included in the package' };
        if (relaxedOriginals) warnings.push(d);
        else diffs.push(d);
      }
      checks.push(check(`原始导入文件/${team.teamNumber}/`, 'originals', diffs, { warnings, matched: found.size, expected: team.files.length }));
    }
  }
  // Non-.pb members are recorded, never judged (回放 depends on the recording engine).
  const members = ['README.md', '路线总览.png'].map((n) => ({ name: n, bytes: existsSync(join(packageDir, n)) ? statSync(join(packageDir, n)).size : null }));
  const video = existsSync(packageDir) ? readdirSync(packageDir).filter((n) => /^回放\.(mp4|webm)$/.test(n)) : [];
  return { checks, members, video: video.map((n) => ({ name: n, bytes: statSync(join(packageDir, n)).size })) };
}

/** The mirror case against the manifest's expectations: a mirrored robot may carry its samples
 *  in the source or the mirrored (baked) representation; flags and counts must match exactly. */
export function diffMirrorExpectations(manifest, file) {
  const diffs = [];
  const expect = manifest.mirror.expect;
  const actual = sessionFacts(file, { widthM: 0 });
  if (actual.robots.length !== expect.robots.length) diffs.push({ path: 'robots.count', baseline: expect.robots.length, result: actual.robots.length });
  for (const er of expect.robots) {
    const ar = actual.robots.find((r) => r.teamNumber === er.teamNumber);
    const label = `robots[${er.teamNumber}]`;
    if (!ar) { diffs.push({ path: label, baseline: 'present', result: 'missing' }); continue; }
    for (const key of ['mirrored', 'visible', 'sampleCount']) {
      if (er[key] !== ar[key]) diffs.push({ path: `${label}.${key}`, baseline: er[key], result: ar[key] });
    }
    const digests = [er.samplesDigest, er.samplesDigestMirroredForm].filter(Boolean);
    if (!digests.includes(ar.samplesDigest)) {
      diffs.push({ path: `${label}.samplesDigest`, baseline: digests.join(' | '), result: ar.samplesDigest });
      continue;
    }
    const mirroredForm = ar.samplesDigest === er.samplesDigestMirroredForm;
    const widthM = manifest.field.widthM;
    for (const poseKey of ['firstPose', 'lastPose']) {
      const want = mirroredForm ? { ...er[poseKey], y: round(widthM - er[poseKey].y) } : er[poseKey];
      for (const k of ['t', 'x', 'y', 'heading']) {
        const expectedValue = mirroredForm && k === 'heading' ? round(Math.atan2(Math.sin(-er[poseKey].heading), Math.cos(-er[poseKey].heading))) : want[k];
        if (!sameValue(expectedValue, ar[poseKey][k], k === 't' ? 1e-9 : 1e-6)) {
          diffs.push({ path: `${label}.${poseKey}.${k}`, baseline: expectedValue, result: ar[poseKey][k] });
        }
      }
    }
  }
  return diffs;
}

/** Compare a results directory that mirrors the kit layout. */
export function verifyResults(kitDir, manifest, resultsDir, { poseTolerance = 1e-6, ignore = new Set(), fullSamples = false, relaxedOriginals = false, keys = ROBOT_KEYS } = {}) {
  const checks = [];
  for (const name of ['legacy-no-checks.pb', 'current-with-checks.pb']) {
    const rp = join(resultsDir, 'session', name);
    if (!existsSync(rp)) continue;
    const result = readResultSession(rp);
    const extra = {};
    const layerIgnore = name.startsWith('legacy') ? new Set([...ignore, 'checks']) : ignore;
    let diffs;
    if (result.error) diffs = [{ path: `session/${name}`, baseline: 'PathBlender session', result: result.error }];
    else {
      diffs = diffSessions(readSession(join(kitDir, 'session', name)), result.file, { poseTolerance, ignore: layerIgnore, fullSamples, keys });
      if (name.startsWith('legacy')) {
        const filled = result.file.checks ?? null;
        extra.note = `重新保存后的 checks：${JSON.stringify(filled)}${JSON.stringify(filled) === JSON.stringify(LEGACY_DEFAULT_CHECKS) ? '（按默认值恢复，属预期）' : ''}`;
      }
    }
    checks.push(check(`session/${name}`, 'session', diffs, extra));
  }
  // The on-device import of the kit inputs: what the app made of them, against what
  // the kit computed from the same files with the same core (ids and slot colors aside).
  const freshPath = join(resultsDir, 'session', 'fresh-import.pb');
  if (existsSync(freshPath)) {
    const result = readResultSession(freshPath);
    let diffs;
    let note = '按 kit 的 import 预期逐队核对：队号、名称、延迟、可见、几何、事件、警告、时序来源、路线/配置库（按相对路径与样本数）、样本数、首末位姿、采样摘要；不看随机 id 与槽位色';
    if (result.error) diffs = [{ path: 'session/fresh-import.pb', baseline: 'PathBlender session', result: result.error }];
    else if (!Array.isArray(manifest.expect?.import)) {
      throw new Error('kit-manifest.json 没有 expect.import（kit 版本过旧，请用本树的 prepare-handoff-kit.mjs 重新生成）');
    } else diffs = diffImport(manifest, result.file);
    checks.push(check('session/fresh-import.pb', 'session', diffs, { note }));
  }
  const mirrored = join(resultsDir, 'mirror', 'mirrored.pb');
  if (existsSync(mirrored)) {
    const result = readResultSession(mirrored);
    if (result.error) {
      checks.push(check('mirror/mirrored.pb', 'session', [{ path: 'mirror/mirrored.pb', baseline: 'PathBlender session', result: result.error }]));
    } else {
      checks.push(check('mirror/mirrored.pb ↔ kit 期望（镜像标志、队伍、样本数）', 'session', diffMirrorExpectations(manifest, result.file), { note: '采样可为源坐标或已烘焙镜像两种表示，两者都接受' }));
      checks.push(check('mirror/mirrored.pb ↔ kit 参考 session/mirror-reference.pb（交接字段）', 'session', diffSessions(readSession(join(kitDir, 'session', 'mirror-reference.pb')), result.file, { poseTolerance, ignore, fullSamples, keys: HANDOFF_KEYS }), { note: '只比交接必须保住的字段（队号、镜像标志、延迟、可见、联盟、样本数、首末位姿、采样摘要）；路线库等导入簿记由应用自行重建，不比' }));
    }
  }
  const packageDir = join(resultsDir, 'package');
  if (existsSync(packageDir)) {
    // A package exported from a fresh import must be compared with that import's own
    // saved session (a session reopened from a kit .pb carries no originals to export).
    const own = existsSync(freshPath) ? freshPath : join(kitDir, 'session', 'current-with-checks.pb');
    const sub = verifyPackage(manifest, packageDir, own, { poseTolerance, ignore, fullSamples, relaxedOriginals, keys });
    for (const c of sub.checks) checks.push({ ...c, id: `package/${c.id}` });
    return finish(checks, 'results', { package: { dir: resolve(packageDir), baseline: resolve(own), baselineSource: own === freshPath ? 'session/fresh-import.pb（设备上现场导入后另存）' : 'kit session/current-with-checks.pb（结果目录里没有 session/fresh-import.pb）', members: sub.members, video: sub.video } });
  }
  if (checks.length === 0) throw new Error(`结果目录里没有可比对的内容：${resultsDir}（需要 session/*.pb、mirror/mirrored.pb 或 package/）`);
  return finish(checks, 'results');
}

/** The on-device import against `manifest.expect.import` (prepared by prepare-handoff-kit.mjs). */
export function diffImport(manifest, file) {
  const diffs = [];
  const expect = manifest.expect.import;
  const design = manifest.design;
  if (file.fieldId !== manifest.field.id) diffs.push({ path: 'fieldId', baseline: manifest.field.id, result: file.fieldId });
  const wantChecks = { toleranceS: design.toleranceS, fieldVariant: design.fieldVariant };
  const gotChecks = file.checks && typeof file.checks === 'object' ? { toleranceS: round(file.checks.toleranceS, 1e-9), fieldVariant: file.checks.fieldVariant } : null;
  if (!sameValue(wantChecks, gotChecks, 1e-9)) diffs.push({ path: 'checks', baseline: wantChecks, result: gotChecks });
  const et = expect.map((r) => r.teamNumber);
  const rt = file.robots.map((r) => r.teamNumber ?? '');
  if (et.length !== rt.length) diffs.push({ path: 'robots.count', baseline: et.length, result: rt.length });
  if (et.join(',') !== rt.join(',')) diffs.push({ path: 'robots.order', baseline: et, result: rt });
  const used = new Set();
  expect.forEach((er, index) => {
    const ri = er.teamNumber ? file.robots.findIndex((x, j) => !used.has(j) && x.teamNumber === er.teamNumber) : index;
    const label = `robots[${er.teamNumber}]`;
    if (ri < 0 || !file.robots[ri]) {
      diffs.push({ path: label, baseline: 'present', result: 'missing' });
      return;
    }
    used.add(ri);
    const actualRobot = file.robots[ri];
    let actualFacts = importFacts(actualRobot);
    // Backward compatibility with legacy kit manifests (<= beta.33 where 225 had
    // startDelayS: 2 with sequence: null) and with users who opened Arrange
    // timeline without changing a non-delayed team's single active route (#504):
    // a single untrimmed segment playing the active route at the exact expected
    // startDelayS is behaviorally identical to legacy { startDelayS, sequence: null }.
    // Parked empty sequences ([]), trimmed playS, multi-segment sequences, wrong
    // routes, dangling routeIds and altered delays are all still rejected.
    if (er.sequence === null && Array.isArray(actualFacts.sequence) && actualFacts.sequence.length === 1) {
      const [seg] = actualFacts.sequence;
      const activeRelPath = routeRelPathById(actualRobot, actualRobot.routeId);
      const segRelPath = routeRelPathById(actualRobot, actualRobot.sequence?.segments?.[0]?.routeId);
      if (
        activeRelPath !== null
        && segRelPath === activeRelPath
        && seg.playS === null
        && sameValue(seg.waitBeforeS, er.startDelayS, 1e-9)
      ) {
        actualFacts = { ...actualFacts, sequence: null };
      }
    }
    // firstPose / lastPose / samplesDigest have their own tolerant loops inside diffRobot.
    diffs.push(...diffRobot(er, actualFacts, label, { keys: Object.keys(er).filter((k) => !POSE_KEYS.includes(k)) }));
  });
  file.robots.forEach((x, j) => {
    if (!used.has(j)) diffs.push({ path: `robots[${x.teamNumber || j}]`, baseline: 'absent', result: 'extra robot' });
  });
  return diffs;
}

function finish(checks, mode, extra = {}) {
  const differences = checks.flatMap((c) => c.differences.map((d) => ({ file: c.id, layer: c.layer, ...(c.hint ? { hint: c.hint } : {}), ...d })));
  const warnings = checks.flatMap((c) => (c.warnings ?? []).map((d) => ({ file: c.id, layer: c.layer, ...d })));
  return { ok: checks.every((c) => c.ok), mode, summary: { checks: checks.length, differences: differences.length, warnings: warnings.length }, checks, differences, warnings, ...extra };
}

/** Built-in tamper drill against the kit's own baselines, entirely in memory. */
export function runSelftest(kitDir, { poseTolerance = 1e-6, ignore = new Set() } = {}) {
  const manifest = loadKit(kitDir);
  const base = readSession(join(kitDir, 'session', 'current-with-checks.pb'));
  const mirrorRef = readSession(join(kitDir, 'session', 'mirror-reference.pb'));
  const clone = (file) => JSON.parse(JSON.stringify(file));
  const cases = [];
  const run = (name, expectedPaths, produce, { control = false } = {}) => {
    const diffs = produce();
    const ok = control ? diffs.length === 0 : diffs.length > 0 && expectedPaths.every((p) => diffs.some((d) => d.path === p));
    cases.push({ name, control, ok, paths: diffs.slice(0, 8).map((d) => d.path) });
  };
  run('原件字节被改（inputs/225/TwoPiece.traj 改 1 字节）', [], () => {
    const input = manifest.teams.find((t) => t.teamNumber === '225').files.find((f) => f.basename === 'TwoPiece.traj');
    const bytes = readFileSync(join(kitDir, input.path));
    bytes[bytes.length - 2] = bytes[bytes.length - 2] === 0x0a ? 0x20 : 0x0a;
    return matchOriginal(manifest, '225', 'TwoPiece.traj', sha256Bytes(bytes)) ? [] : [{ path: `原始导入文件/225/${input.basename}` }];
  });
  run('起步延迟被改（225：2 s → 0）', ['robots[225].startDelayS'], () => {
    const t = clone(base);
    t.robots.find((x) => x.teamNumber === '225').startDelayS = 0;
    return diffSessions(base, t, { poseTolerance, ignore });
  });
  run('镜像标志被改（mirror-reference：0001 mirrored → false）', ['robots[0001].mirrored'], () => {
    const t = clone(mirrorRef);
    delete t.robots.find((x) => x.teamNumber === '0001').mirrored;
    return diffSessions(mirrorRef, t, { poseTolerance, ignore });
  });
  run('公差被改（toleranceS 0.5 → 0）', ['checks'], () => {
    const t = clone(base);
    t.checks.toleranceS = 0;
    return diffSessions(base, t, { poseTolerance, ignore });
  });
  run('缺队（删掉 3303）', ['robots.count', 'robots[3303]'], () => {
    const t = clone(base);
    t.robots = t.robots.filter((x) => x.teamNumber !== '3303');
    return diffSessions(base, t, { poseTolerance, ignore });
  });
  run('中段采样被改（3303 第 100 个样本 x +0.2）', ['robots[3303].samples[100].x'], () => {
    const t = clone(base);
    t.robots.find((x) => x.teamNumber === '3303').samples[100].x += 0.2;
    return diffSessions(base, t, { poseTolerance, ignore, fullSamples: true });
  });
  run('对照：原样重开重存（savedAt 变化）→ 不应报差异', [], () => {
    const t = clone(base);
    t.savedAt = '2099-01-01T00:00:00.000Z';
    t.ui = { something: true };
    return diffSessions(base, t, { poseTolerance, ignore });
  }, { control: true });
  const ok = cases.every((c) => c.ok);
  const undetected = cases.filter((c) => !c.ok).map((c) => ({ layer: 'selftest', path: c.name, baseline: c.control ? 'no differences' : 'detected', result: c.control ? 'false positive' : 'NOT detected' }));
  return { ok, mode: 'selftest', summary: { checks: cases.length, differences: undetected.length }, checks: [], differences: undetected, warnings: [], selftest: { cases } };
}

export function printText(out) {
  for (const c of out.checks) {
    process.stdout.write(`${c.ok ? '通过' : '差异'}  [${c.layer}] ${c.id}\n`);
    if (c.note) process.stdout.write(`        ${c.note}\n`);
    for (const d of c.differences) process.stdout.write(`        ${d.path}\n          基线：${show(d.baseline)}\n          结果：${show(d.result)}\n`);
    if (c.hint) process.stdout.write(`        提示：${c.hint}\n`);
    if (c.layer === 'originals') process.stdout.write(`        逐字节匹配 ${c.matched}/${c.expected} 个 kit 输入\n`);
    for (const w of c.warnings ?? []) process.stdout.write(`        警告：${w.path} — ${show(w.result)}\n`);
  }
  if (out.package) {
    if (out.package.baselineSource) process.stdout.write(`信息  方案包基线：${out.package.baselineSource}\n`);
    for (const m of out.package.members) process.stdout.write(`信息  ${m.name}: ${m.bytes === null ? 'missing' : `${m.bytes} bytes`}\n`);
    for (const v of out.package.video) process.stdout.write(`信息  ${v.name}: ${v.bytes} bytes（录到与否取决于引擎，不作通过条件）\n`);
  }
  if (out.kit) {
    for (const p of out.kit.problems) process.stdout.write(`问题  ${p}\n`);
    process.stdout.write(out.kit.ok ? `kit 自检：${out.kit.files} 个文件与 kit-manifest.json 一致\n` : 'kit 自检：未通过\n');
  }
  if (out.selftest) {
    for (const t of out.selftest.cases) process.stdout.write(`${t.ok ? '符合预期' : '不符合预期'}  ${t.name}${t.paths.length ? ` → ${t.paths.join('，')}` : ''}\n`);
  }
  for (const d of out.differences.filter((x) => x.layer === 'kit')) process.stdout.write(`问题  ${d.path}\n`);
  if (out.fields === 'handoff') process.stdout.write('字段范围：只比交接字段（队号、起步延迟、可见、镜像标志、联盟、样本数、时长、首末位姿、采样摘要）\n');
  process.stdout.write(`\n${out.ok ? '全部一致' : out.mode === 'selftest' ? '篡改负对照未全部检出' : '存在差异'}：核对 ${out.summary.checks} 项，差异 ${out.summary.differences} 处${out.summary.warnings ? `，警告 ${out.summary.warnings} 处` : ''}\n`);
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  // --fields handoff narrows every session comparison to what a handoff must preserve
  // (for results re-saved by an older version that drops fields it does not know).
  const options = { poseTolerance: args.poseTolerance, ignore: args.ignore, fullSamples: args.fullSamples, relaxedOriginals: args.relaxedOriginals, keys: args.fields === 'handoff' ? HANDOFF_KEYS : ROBOT_KEYS };
  const fieldsNote = args.fields === 'handoff' ? { fields: 'handoff' } : {};
  let out;
  try {
    if (args.verifyKit) {
      const manifest = loadKit(args.kit);
      const k = verifyKitFiles(args.kit, manifest);
      out = { ...fieldsNote, ok: k.ok, mode: 'verify-kit', summary: { checks: k.files, differences: k.problems.length, warnings: 0 }, checks: [], differences: k.problems.map((p) => ({ layer: 'kit', path: p, baseline: 'manifest', result: 'disk' })), warnings: [], kit: k };
      if (args.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n'); else printText(out);
      return k.ok ? 0 : 2;
    }
    if (args.selftest) {
      out = { ...runSelftest(args.kit, options), ...fieldsNote };
      if (args.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n'); else printText(out);
      return out.ok ? 0 : 3;
    }
    if (args.results !== null) {
      out = { ...verifyResults(args.kit, loadKit(args.kit), args.results, options), ...fieldsNote };
    } else if (args.package !== null) {
      const baselinePath = args.baseline ?? join(args.kit, 'session', 'current-with-checks.pb');
      const sub = verifyPackage(loadKit(args.kit), args.package, baselinePath, options);
      out = { ...finish(sub.checks, 'package'), ...fieldsNote, package: { dir: resolve(args.package), members: sub.members, video: sub.video }, baseline: resolve(baselinePath) };
    } else {
      const diffs = diffSessions(readSession(args.baseline), readSession(args.result), options);
      out = { ...finish([check(args.result, 'session', diffs)], 'pair'), ...fieldsNote, baseline: resolve(args.baseline), result: resolve(args.result) };
    }
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  if (args.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n'); else printText(out);
  return out.ok ? 0 : 1;
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isCliEntry) {
  process.exitCode = main();
}
