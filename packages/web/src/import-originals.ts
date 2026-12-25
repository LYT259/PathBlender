/**
 * Import-original ownership store (issue #432, non-UI pure module).
 *
 * Why this exists: App previously kept a single `relPath -> File` Map
 * (`importedFileStoreRef`) and `teamArtifacts` looked files up by
 * `routeOptions[i].relPath`. Two teams importing `Center.ghostauto` (or two
 * same-named folders) therefore shared whichever `File` was imported last.
 *
 * Contract:
 * - Every `File` instance is stored under a unique `entryId` inside a unique
 *   `batchId` — `relPath` and `file.name` are never storage keys.
 * - Entries only belong to teams after an explicit binding to `robotId`
 *   (`robot.trajectory.id`), directly or via `routeId` / `profileId` / batch
 *   import results. Bindings are additive sets of `robotId`s so a shared
 *   profile `File` can belong to several slots; `releaseRobot` drops only
 *   that slot's reference. `getOriginals` resolves strictly by `robotId`
 *   binding and never searches by `relPath`, so `.pb` / autosave-restored
 *   teams with no in-memory binding get `[]`.
 * - Unassigned entries belong to no team until bound (cancelled dialogs can
 *   drop them with `releaseBatch`).
 * - Returned `relPath` values are sanitized ZIP-relative paths that never
 *   escape `原始导入文件/<dirName>/` and are unique within one team.
 * - Pure browser/JS data structure: no DOM queries, no React, no parsing.
 */

import type { SessionTrajectory } from '@pathblender/core';

/** Unique identifier of one import batch. */
export type ImportBatchId = string;

/** Import entry point that produced a batch (metadata only, never a join key). */
export type ImportSourceKind = 'files' | 'folder' | 'wpilog' | 'hoot' | 'settings' | 'profiles';

/** Role of an original file inside its owning team. */
export type OriginalKind = 'route' | 'profile' | 'settings' | 'log' | 'other';

/** Shape-compatible with `IncomingFile` from `dropped-files.ts`. */
export interface ImportOriginalInput {
  file: File;
  relPath: string;
}

/** Batch / direct binding input; `relPath` defaults to `webkitRelativePath || file.name`. */
export interface OriginalBindingInput {
  file: File;
  relPath?: string;
  kind?: OriginalKind;
  routeId?: string;
  profileId?: string;
}

/** Bare `File` instances are also accepted and normalized like `toIncoming`. */
export type OriginalItemInput = OriginalBindingInput | File;

export interface ImportOriginalsStoreOptions {
  /** Injectable id source for deterministic tests; defaults to `crypto.randomUUID()`. */
  nextId?: () => string;
}

/**
 * One deduplicated original of a team. Structurally assignable to
 * `TeamArtifact['originalFiles'][number]` (`{ relPath, file }`), so callers
 * spreading `原始导入文件/${dirName}/${entry.relPath}` can consume it directly.
 */
export interface TeamOriginalFile {
  /** Sanitized, team-unique relative ZIP path (relative to the team directory). */
  relPath: string;
  /** Import-time relative path before sanitization (diagnostics / README). */
  sourceRelPath: string;
  /** The exact imported `File` instance (bytes untouched). */
  file: File;
  entryId: string;
  batchId: ImportBatchId;
  kind: OriginalKind;
  routeId?: string;
  profileId?: string;
}

/** Minimal shape of `SessionTrajectory` needed by `bindBatchToImportResults`. */
export interface ImportRobotBindingTarget {
  trajectory: { id: string };
  routeOptions?: readonly { id: string; relPath: string }[];
  profileOptions?: readonly { id: string; relPath: string }[];
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const UNSAFE_CHARS = /[<>:"|?*]/g;
const SEGMENT_MAX = 64;
const PATH_MAX = 240;

function cleanSegment(seg: string): string {
  let s = seg.replace(CONTROL_CHARS, '').replace(UNSAFE_CHARS, '_').trim();
  s = s.replace(/[. ]+$/g, '');
  if (s === '' || s === '.' || s === '..') return '';
  const dotIdx = s.indexOf('.');
  const baseName = dotIdx >= 0 ? s.slice(0, dotIdx) : s;
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(baseName)) {
    s = `${baseName}_${dotIdx >= 0 ? s.slice(dotIdx) : ''}`;
  }
  if (s.length > SEGMENT_MAX) {
    const dot = s.lastIndexOf('.');
    if (dot > 0 && s.length - dot <= 12) {
      const ext = s.slice(dot);
      s = s.slice(0, SEGMENT_MAX - ext.length) + ext;
    } else {
      s = s.slice(0, SEGMENT_MAX);
    }
  }
  return s;
}

function buildCleanPath(raw: string): string {
  const parts = raw.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') continue;
    const c = cleanSegment(part);
    if (c !== '' && c !== '.' && c !== '..') out.push(c);
  }
  while (out.length > 1 && out.join('/').length > PATH_MAX) out.shift();
  return out.join('/');
}

/**
 * Sanitize an import-time relative path into a safe ZIP-relative path:
 * `\` → `/`, drops empty / `.` / `..` segments (so `..` can never traverse up),
 * strips control characters, neutralizes Windows-forbidden characters and
 * trailing dots/spaces, caps segment/total lengths, and falls back to a safe
 * `fallbackName` (finally `'original'`) when nothing survives.
 */
export function sanitizeZipRelativePath(relPath: string, fallbackName?: string): string {
  return buildCleanPath(relPath) || (fallbackName !== undefined ? buildCleanPath(fallbackName) : '') || 'original';
}

/**
 * Pick `candidate` or `candidate-2` / `-3`… before the extension so paths are
 * unique even on case-insensitive extractors. Adds the chosen path (lowercased)
 * to `usedLower` and returns the chosen path with original casing preserved.
 */
export function allocateUniqueZipPath(candidate: string, usedLower: Set<string>): string {
  const base = candidate.length > 0 ? candidate : 'original';
  if (!usedLower.has(base.toLowerCase())) {
    usedLower.add(base.toLowerCase());
    return base;
  }
  const slash = base.lastIndexOf('/');
  const dir = slash >= 0 ? base.slice(0, slash + 1) : '';
  const name = slash >= 0 ? base.slice(slash + 1) : base;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n++) {
    const attempt = `${dir}${stem}-${n}${ext}`;
    const key = attempt.toLowerCase();
    if (!usedLower.has(key)) {
      usedLower.add(key);
      return attempt;
    }
  }
}

/** Infer original kind from path extension (`settings.json` / `.chor` → `'profile'`). */
export function originalKindForPath(relPath: string): OriginalKind {
  const name = (relPath.replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
  if (name === 'settings.json' || name.endsWith('.chor')) return 'profile';
  if (name.endsWith('.wpilog') || name.endsWith('.hoot')) return 'log';
  if (/\.(traj|ghostauto|path|auto)$/.test(name)) return 'route';
  return 'other';
}

function normalizeRelKey(p: string): string {
  return p.replace(/\\/g, '/');
}

function defaultRelPath(file: File): string {
  return file.webkitRelativePath || file.name;
}

function logStemKey(normalizedRelPath: string): string {
  return normalizedRelPath.replace(/\.(hoot|wpilog)$/i, '');
}

function defaultNextId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `n${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isBareFile(item: OriginalItemInput): item is File {
  return typeof File !== 'undefined' && item instanceof File;
}

interface StoredOriginalEntry {
  readonly entryId: string;
  readonly batchId: ImportBatchId;
  readonly file: File;
  readonly relPath: string;
  readonly matchRelPaths: string[];
  kind: OriginalKind;
  routeId?: string;
  profileId?: string;
  readonly robotIds: Set<string>;
  readonly exportable: boolean;
  readonly seq: number;
}

interface BatchRecord {
  readonly id: ImportBatchId;
  readonly source: ImportSourceKind;
  readonly entryIds: Set<string>;
}

export class ImportOriginalsStore {
  private readonly idFactory: () => string;
  private seqCounter = 0;
  private fallbackCounter = 0;
  private readonly entries = new Map<string, StoredOriginalEntry>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly robotEntryIds = new Map<string, Set<string>>();

  constructor(options: ImportOriginalsStoreOptions = {}) {
    this.idFactory = options.nextId ?? defaultNextId;
  }

  private makeBatchId(): ImportBatchId {
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = `ib-${this.idFactory()}`;
      if (!this.batches.has(candidate)) return candidate;
    }
    return `ib-fallback-${++this.fallbackCounter}`;
  }

  private makeEntryId(): string {
    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = `ie-${this.idFactory()}`;
      if (!this.entries.has(candidate)) return candidate;
    }
    return `ie-fallback-${++this.fallbackCounter}`;
  }

  private bindEntryInternal(entry: StoredOriginalEntry, robotId: string): void {
    if (entry.robotIds.has(robotId)) return;
    entry.robotIds.add(robotId);
    let set = this.robotEntryIds.get(robotId);
    if (!set) {
      set = new Set<string>();
      this.robotEntryIds.set(robotId, set);
    }
    set.add(entry.entryId);
  }

  private unbindEntryFromRobot(entry: StoredOriginalEntry, robotId: string): void {
    if (!entry.robotIds.delete(robotId)) return;
    const set = this.robotEntryIds.get(robotId);
    if (set) {
      set.delete(entry.entryId);
      if (set.size === 0) this.robotEntryIds.delete(robotId);
    }
    if (entry.robotIds.size === 0) this.deleteEntryInternal(entry.entryId);
  }

  private deleteEntryInternal(entryId: string): void {
    const entry = this.entries.get(entryId);
    if (!entry) return;
    const batch = this.batches.get(entry.batchId);
    if (batch) batch.entryIds.delete(entryId);
    for (const robotId of entry.robotIds) {
      const set = this.robotEntryIds.get(robotId);
      if (set) {
        set.delete(entryId);
        if (set.size === 0) this.robotEntryIds.delete(robotId);
      }
    }
    entry.robotIds.clear();
    this.entries.delete(entryId);
  }

  /**
   * Start a new import batch with a fresh `batchId` and optionally register
   * initial items (unassigned until bound to robot(s)). Passing bare `File`
   * or `IncomingFile` entries works out of the box.
   */
  createBatch(source: ImportSourceKind, items: readonly OriginalItemInput[] = []): ImportBatchId {
    const batchId = this.makeBatchId();
    this.batches.set(batchId, { id: batchId, source, entryIds: new Set<string>() });
    this.addToBatch(batchId, items);
    return batchId;
  }

  /**
   * Append `File` instances to an open batch. Returns their new `entryId[]`.
   * If `batchId` was released or cleared (e.g. async parse finishing after
   * user cleared the session), returns `[]` without throwing or resurrecting.
   */
  addToBatch(batchId: ImportBatchId, items: readonly OriginalItemInput[], defaultKind?: OriginalKind): string[] {
    const batch = this.batches.get(batchId);
    if (!batch) return [];
    const ids: string[] = [];
    for (const rawItem of items) {
      const file = isBareFile(rawItem) ? rawItem : rawItem.file;
      const explicitRel = isBareFile(rawItem) ? undefined : rawItem.relPath;
      const relPath = explicitRel !== undefined && explicitRel !== '' ? explicitRel : defaultRelPath(file);
      const kind = (!isBareFile(rawItem) && rawItem.kind !== undefined)
        ? rawItem.kind
        : (defaultKind ?? originalKindForPath(relPath));
      const routeId = isBareFile(rawItem) ? undefined : rawItem.routeId;
      const profileId = isBareFile(rawItem) ? undefined : rawItem.profileId;
      const entryId = this.makeEntryId();
      const entry: StoredOriginalEntry = {
        entryId,
        batchId,
        file,
        relPath,
        matchRelPaths: [normalizeRelKey(relPath)],
        kind,
        robotIds: new Set<string>(),
        exportable: true,
        seq: ++this.seqCounter,
      };
      if (routeId !== undefined) entry.routeId = routeId;
      if (profileId !== undefined) entry.profileId = profileId;
      this.entries.set(entryId, entry);
      batch.entryIds.add(entryId);
      ids.push(entryId);
    }
    return ids;
  }

  /**
   * Record HOOT conversion products so extracted routes (`relPath` of the
   * converted `.wpilog`) bind the original `.hoot` file(s) of this batch to the
   * right team slot(s). By default only the user-imported `.hoot` originals
   * are exported; pass `includeConverted: true` to also include converted `.wpilog`.
   */
  addHootConversions(
    batchId: ImportBatchId,
    converted: readonly ImportOriginalInput[],
    options?: { includeConverted?: boolean },
  ): string[] {
    const batch = this.batches.get(batchId);
    if (!batch) return [];
    const addedIds: string[] = [];
    for (const item of converted) {
      const relPath = item.relPath || defaultRelPath(item.file);
      const cKey = normalizeRelKey(relPath);
      const cStem = logStemKey(cKey);
      for (const entryId of batch.entryIds) {
        const entry = this.entries.get(entryId);
        if (!entry) continue;
        if (entry.kind !== 'log' || !entry.relPath.toLowerCase().endsWith('.hoot')) continue;
        if (logStemKey(normalizeRelKey(entry.relPath)) === cStem && !entry.matchRelPaths.includes(cKey)) {
          entry.matchRelPaths.push(cKey);
        }
      }
      if (options?.includeConverted === true) {
        addedIds.push(...this.addToBatch(batchId, [{ file: item.file, relPath, kind: 'log' }]));
      }
    }
    return addedIds;
  }

  /**
   * Backfill `routeId` / `profileId` links on already-registered entries after
   * App assigns `LibraryRoute` / `LibraryProfile` UUIDs (e.g. when batch items
   * were registered before async text parsing finished).
   */
  tagEntries(links: readonly { entryId: string; routeId?: string; profileId?: string; kind?: OriginalKind }[]): void {
    for (const link of links) {
      const entry = this.entries.get(link.entryId);
      if (!entry) continue;
      if (link.routeId !== undefined) entry.routeId = link.routeId;
      if (link.profileId !== undefined) entry.profileId = link.profileId;
      if (link.kind !== undefined) entry.kind = link.kind;
    }
  }

  /** Current `entryId`s in a batch, in insertion (`seq`) order. */
  entryIdsForBatch(batchId: ImportBatchId): string[] {
    const batch = this.batches.get(batchId);
    if (!batch) return [];
    const list: StoredOriginalEntry[] = [];
    for (const id of batch.entryIds) {
      const entry = this.entries.get(id);
      if (entry) list.push(entry);
    }
    list.sort((a, b) => a.seq - b.seq);
    return list.map((e) => e.entryId);
  }

  /** Add known `entryId`s to a team slot's bound set (additive; unknown/released ids ignored). */
  bindEntriesToRobot(entryIds: readonly string[], robotId: string): void {
    if (!robotId) return;
    for (const entryId of entryIds) {
      const entry = this.entries.get(entryId);
      if (entry) this.bindEntryInternal(entry, robotId);
    }
  }

  /**
   * Register and immediately bind real `File` instances to `robotId`.
   * When any added item has `kind === 'settings'` (or `source === 'settings'`),
   * `replaceSettings` (default `true`) supersedes prior `'settings'` originals
   * of this robot while retaining route and `'profile'` originals.
   */
  bindFilesToRobot(
    robotId: string,
    items: readonly OriginalItemInput[],
    options?: { source?: ImportSourceKind; batchId?: ImportBatchId; replaceSettings?: boolean },
  ): string[] {
    if (!robotId) return [];
    const source = options?.source ?? 'files';
    let batchId: ImportBatchId;
    if (options?.batchId !== undefined && this.batches.has(options.batchId)) {
      batchId = options.batchId;
    } else {
      batchId = this.createBatch(source);
    }
    const defaultKind = source === 'settings' ? 'settings' : undefined;
    const ids = this.addToBatch(batchId, items, defaultKind);
    const keep = new Set(ids);
    if (options?.replaceSettings !== false) {
      const settingsIds = new Set<string>();
      for (const id of ids) {
        const entry = this.entries.get(id);
        if (entry && entry.kind === 'settings') settingsIds.add(id);
      }
      if (settingsIds.size > 0) {
        for (const otherId of Array.from(this.robotEntryIds.get(robotId) ?? [])) {
          const other = this.entries.get(otherId);
          if (other && other.kind === 'settings' && !keep.has(otherId) && !settingsIds.has(otherId)) {
            this.unbindEntryFromRobot(other, robotId);
          }
        }
      }
    }
    this.bindEntriesToRobot(ids, robotId);
    return ids;
  }

  /**
   * Post-hoc `settings.json` / `.chor` application (`App.tsx` `applySettingsFile`):
   * replaces this robot's prior post-hoc `'settings'` file by default and keeps
   * all of its route originals and folder/profile options. Returns `entryId`.
   */
  setRobotSettings(
    robotId: string,
    file: File,
    options?: { relPath?: string; profileId?: string; replace?: boolean },
  ): string {
    const ids = this.bindFilesToRobot(
      robotId,
      [{
        file,
        relPath: options?.relPath ?? defaultRelPath(file),
        kind: 'settings',
        ...(options?.profileId !== undefined ? { profileId: options.profileId } : {}),
      }],
      { source: 'settings', replaceSettings: options?.replace ?? true },
    );
    return ids[0] ?? '';
  }

  /** Bind all (or filtered-kind) entries of a batch to one `robotId`; returns count bound. */
  bindBatchToRobot(batchId: ImportBatchId, robotId: string, options?: { kinds?: readonly OriginalKind[] }): number {
    if (!robotId) return 0;
    const kinds = options?.kinds ? new Set(options.kinds) : null;
    const ids = this.entryIdsForBatch(batchId).filter((id) => {
      const entry = this.entries.get(id);
      return entry !== undefined && (kinds === null || kinds.has(entry.kind));
    });
    this.bindEntriesToRobot(ids, robotId);
    return ids.length;
  }

  /**
   * Bridge for `robotsFromImport` outputs: assigns the given batch(es)'
   * still-unassigned entries to the returned robot slots by `routeId` / `profileId` first, then by
   * `relPath` **strictly inside this batch only**. Raw `.wpilog` logs (whose
   * extracted route keeps `relPath`) and linked `.hoot` originals match the
   * same way. Pass multiple `batchId`s when one confirmation dialog merges
   * WPILOG and HOOT-derived queues. Unmatched entries stay unassigned (owned by nobody).
   */
  bindBatchToImportResults(
    batchId: ImportBatchId | readonly ImportBatchId[],
    robots: readonly ImportRobotBindingTarget[],
  ): void {
    const batchIds = typeof batchId === 'string' ? [batchId] : batchId;
    const liveBatches = batchIds
      .map((id) => this.batches.get(id))
      .filter((b): b is BatchRecord => b !== undefined);
    if (liveBatches.length === 0 || robots.length === 0) return;
    const candidateEntryIds = new Set<string>();
    for (const b of liveBatches) for (const id of b.entryIds) candidateEntryIds.add(id);
    const orderedEntryIds = Array.from(candidateEntryIds)
      .map((id) => this.entries.get(id))
      .filter((e): e is StoredOriginalEntry => e !== undefined)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => e.entryId);

    const byRouteId = new Map<string, Array<{ robot: ImportRobotBindingTarget; option: { id: string; relPath: string } }>>();
    const byProfileId = new Map<string, Array<{ robot: ImportRobotBindingTarget; option: { id: string; relPath: string } }>>();
    const routeRelList: Array<{ robot: ImportRobotBindingTarget; option: { id: string; relPath: string }; key: string }> = [];
    const profileRelList: Array<{ robot: ImportRobotBindingTarget; option: { id: string; relPath: string }; key: string }> = [];

    for (const robot of robots) {
      for (const option of robot.routeOptions ?? []) {
        const arr = byRouteId.get(option.id);
        if (arr) arr.push({ robot, option });
        else byRouteId.set(option.id, [{ robot, option }]);
        routeRelList.push({ robot, option, key: normalizeRelKey(option.relPath) });
      }
      for (const option of robot.profileOptions ?? []) {
        const arr = byProfileId.get(option.id);
        if (arr) arr.push({ robot, option });
        else byProfileId.set(option.id, [{ robot, option }]);
        profileRelList.push({ robot, option, key: normalizeRelKey(option.relPath) });
      }
    }

    for (const entryId of orderedEntryIds) {
      const entry = this.entries.get(entryId);
      if (!entry || entry.robotIds.size > 0) continue;

      if (entry.routeId !== undefined) {
        const hits = byRouteId.get(entry.routeId);
        if (hits && hits.length > 0) {
          const seenRobots = new Set<string>();
          for (const hit of hits) {
            if (seenRobots.has(hit.robot.trajectory.id)) continue;
            seenRobots.add(hit.robot.trajectory.id);
            this.bindEntryInternal(entry, hit.robot.trajectory.id);
          }
          if (entry.kind === 'other') entry.kind = 'route';
          continue;
        }
      }
      if (entry.profileId !== undefined) {
        const hits = byProfileId.get(entry.profileId);
        if (hits && hits.length > 0) {
          const seenRobots = new Set<string>();
          for (const hit of hits) {
            if (seenRobots.has(hit.robot.trajectory.id)) continue;
            seenRobots.add(hit.robot.trajectory.id);
            this.bindEntryInternal(entry, hit.robot.trajectory.id);
          }
          if (entry.kind !== 'settings') entry.kind = 'profile';
          continue;
        }
      }

      const matchSet = new Set(entry.matchRelPaths);
      if (entry.kind !== 'profile') {
        const found = routeRelList.find((r) => matchSet.has(r.key));
        if (found) {
          this.bindEntryInternal(entry, found.robot.trajectory.id);
          entry.routeId = found.option.id;
          if (entry.kind === 'other') entry.kind = 'route';
          continue;
        }
      }
      if (entry.kind === 'profile' || entry.kind === 'other' || entry.kind === 'settings') {
        const found = profileRelList.find((p) => matchSet.has(p.key));
        if (found) {
          this.bindEntryInternal(entry, found.robot.trajectory.id);
          entry.profileId = found.option.id;
          if (entry.kind !== 'settings') entry.kind = 'profile';
        }
      }
    }
  }

  /** Bind every entry carrying one of `routeIds` to `robotId`; returns count bound. */
  bindRouteIdsToRobot(robotId: string, routeIds: readonly string[]): number {
    if (!robotId || routeIds.length === 0) return 0;
    const wanted = new Set(routeIds);
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.routeId !== undefined && wanted.has(entry.routeId)) {
        this.bindEntryInternal(entry, robotId);
        count++;
      }
    }
    return count;
  }

  /** Bind every entry carrying one of `profileIds` to `robotId`; returns count bound. */
  bindProfileIdsToRobot(robotId: string, profileIds: readonly string[]): number {
    if (!robotId || profileIds.length === 0) return 0;
    const wanted = new Set(profileIds);
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.profileId !== undefined && wanted.has(entry.profileId)) {
        this.bindEntryInternal(entry, robotId);
        count++;
      }
    }
    return count;
  }

  /**
   * Deduplicated originals owned by `robot` (a `SessionTrajectory` or bare
   * `robotId`), in stable import order. Resolution is strictly by `robotId`
   * binding — never by `relPath` — so unbound `.pb`/autosave-restored slots get
   * `[]` even when their `routeOptions` share `relPath` with bound teams.
   */
  getOriginals(robot: SessionTrajectory | ImportRobotBindingTarget | string): TeamOriginalFile[] {
    const robotId = typeof robot === 'string' ? robot : robot.trajectory.id;
    const idSet = this.robotEntryIds.get(robotId);
    if (!idSet || idSet.size === 0) return [];

    const list: StoredOriginalEntry[] = [];
    for (const id of idSet) {
      const entry = this.entries.get(id);
      if (entry && entry.exportable) list.push(entry);
    }
    list.sort((a, b) => a.seq - b.seq);

    const seenFiles = new Set<File>();
    const usedPaths = new Set<string>();
    const out: TeamOriginalFile[] = [];
    for (const entry of list) {
      if (seenFiles.has(entry.file)) continue;
      seenFiles.add(entry.file);
      const safeBase = sanitizeZipRelativePath(entry.relPath, entry.file.name);
      out.push({
        relPath: allocateUniqueZipPath(safeBase, usedPaths),
        sourceRelPath: entry.relPath,
        file: entry.file,
        entryId: entry.entryId,
        batchId: entry.batchId,
        kind: entry.kind,
        ...(entry.routeId !== undefined ? { routeId: entry.routeId } : {}),
        ...(entry.profileId !== undefined ? { profileId: entry.profileId } : {}),
      });
    }
    return out;
  }

  /** Release `robotId`'s bindings; shared entries stay alive for other bound slots and are freed when unreferenced. */
  releaseRobot(robotId: string): void {
    const idSet = this.robotEntryIds.get(robotId);
    if (!idSet) return;
    for (const entryId of Array.from(idSet)) {
      const entry = this.entries.get(entryId);
      if (entry) this.unbindEntryFromRobot(entry, robotId);
    }
    this.robotEntryIds.delete(robotId);
  }

  /** Keep only bindings for currently live `robotIds` (after undo/remove). */
  pruneRobots(liveRobotIds: Iterable<string>): void {
    const live = new Set(liveRobotIds);
    for (const robotId of Array.from(this.robotEntryIds.keys())) {
      if (!live.has(robotId)) this.releaseRobot(robotId);
    }
  }

  /** Release a whole batch (e.g. cancelled alliance / WPILOG / HOOT dialog). */
  releaseBatch(batchId: ImportBatchId): void {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    for (const entryId of Array.from(batch.entryIds)) this.deleteEntryInternal(entryId);
    this.batches.delete(batchId);
  }

  /** Drop entries not yet bound to any robot (optionally only in one batch). */
  discardUnassigned(batchId?: ImportBatchId): void {
    const stale: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.robotIds.size === 0 && (batchId === undefined || entry.batchId === batchId)) {
        stale.push(entry.entryId);
      }
    }
    for (const id of stale) this.deleteEntryInternal(id);
  }

  /** Full release (clear all / switch example / open `.pb` / autosave restore). */
  clear(): void {
    this.entries.clear();
    this.batches.clear();
    this.robotEntryIds.clear();
  }

  /** Currently bound `robotId`s (sorted for determinism). */
  robotIds(): string[] {
    return Array.from(this.robotEntryIds.keys()).sort();
  }
}

export function createImportOriginalsStore(options?: ImportOriginalsStoreOptions): ImportOriginalsStore {
  return new ImportOriginalsStore(options);
}
