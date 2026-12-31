/**
 * Launch-to-launch continuity: the working session is silently
 * persisted (localStorage, best-effort) and restored on the next
 * launch, so reopening the app lands where the user left it — robots,
 * field, delays, check conditions, route warnings, and (via its own pref)
 * the 2D/3D choice. Without this,
 * a user who quit in 3D reopened to the welcome page and read it as
 * "3D is not remembered" (user report 2026-10-02).
 *
 * Failure model: quota overflows, corrupt blobs, old formats — every
 * path just falls back to the welcome screen; nothing here may throw.
 */

import {
  deserializeSession,
  serializeSession,
  type FieldPackage,
  type SessionCheckConditions,
  type SessionCheckState,
  type SessionTrajectory,
} from '@pathblender/core';
import { isExampleRobot } from './example-robot';

const KEY = 'pb.autosave.v1';

/**
 * Workspace state that rides along with the session but is not part of the
 * shareable .pb schema (user request 2026-10-04: "reopen exactly where I
 * left"). Stored as an extra `ui` key next to the serialized session — old
 * autosaves and .pb files without it restore with defaults, and the core
 * deserializer ignores unknown keys, so the format stays compatible both
 * ways.
 */
export interface SessionUiState {
  selectedId?: string | null;
  t?: number;
  playbackRange?: 'full' | 'paths';
}

export interface AutosavedSession {
  fieldId: string;
  field?: FieldPackage;
  robots: SessionTrajectory[];
  checks: SessionCheckState;
  ui?: SessionUiState;
}

/** How a `saveAutosave` call ended — 'failed' means the session will not
 * come back after quit: both write shapes were refused, or a robot records a
 * start delay that is not a finite number of seconds >= 0 (#476). */
export type AutosaveStatus = 'saved' | 'cleared' | 'failed';

/** Read the optional `ui` key from a serialized session blob, sanitized. */
export function readSessionUi(text: string): SessionUiState | undefined {
  try {
    const ui = (JSON.parse(text) as { ui?: unknown }).ui;
    if (!ui || typeof ui !== 'object') return undefined;
    const raw = ui as Record<string, unknown>;
    const out: SessionUiState = {};
    if (typeof raw.selectedId === 'string') out.selectedId = raw.selectedId;
    if (typeof raw.t === 'number' && Number.isFinite(raw.t) && raw.t >= 0) out.t = raw.t;
    if (raw.playbackRange === 'full' || raw.playbackRange === 'paths') out.playbackRange = raw.playbackRange;
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** The slot's own serialization: compact text, and no route library for
 * robots whose library the restore path regenerates anyway. The shareable .pb
 * file keeps its pretty print and its full libraries — only this slot shrinks. */
function autosaveText(
  sts: readonly SessionTrajectory[],
  fieldId: string,
  customField: FieldPackage | undefined,
  ui: SessionUiState | undefined,
  stripAllLibraries: boolean,
  checkConditions: SessionCheckConditions | undefined,
): string {
  const text = serializeSession(sts, fieldId, customField, {
    pretty: false,
    omitRouteOptions: stripAllLibraries ? () => true : isExampleRobot,
    checkConditions,
  });
  if (!ui) return text;
  const file = JSON.parse(text) as Record<string, unknown>;
  file.ui = ui;
  return JSON.stringify(file);
}

/**
 * The robot whose recorded start delay would be illegal, or undefined when
 * every robot is fine. It checks exactly the value `serializeSession`
 * records for `startDelayS` (#476): a composition's first wait clamped at
 * 0, the robot's own `startDelayS` for a legacy robot or an empty
 * arrangement (zero segments). The legality is the one the core load
 * boundary applies to a legacy robot — a finite number of seconds >= 0;
 * undefined is the pre-field shape and loads as no delay. So the slot never
 * holds a NaN, a string or a negative start, whether or not the next launch
 * would happen to overwrite it. Returns the offending field path.
 */
function refusedStartDelay(sts: readonly SessionTrajectory[]): string | undefined {
  for (const [index, st] of sts.entries()) {
    const segments: unknown = st.sequence?.segments;
    const recorded: unknown = Array.isArray(segments) && segments.length > 0
      ? Math.max(0, (segments[0] as { waitBeforeS?: unknown } | undefined)?.waitBeforeS as number)
      : st.startDelayS;
    if (recorded === undefined || (typeof recorded === 'number' && Number.isFinite(recorded) && recorded >= 0)) continue;
    return `robots[${index}].startDelayS`;
  }
  return undefined;
}

/**
 * Persist the current session; an empty session clears the slot. The return
 * tells the caller how it ended: `'saved'` when either shape wrote,
 * `'cleared'` when the session was empty (the slot is removed — or was
 * already unusable), `'failed'` when both writes were refused or a robot
 * records a start delay that is not a finite number of seconds >= 0
 * (nothing is written then, so the last restorable autosave stays in place).
 *
 * Two shapes, biggest first. A refused write used to be swallowed here, and
 * that silence is what broke launch-to-launch continuity: the welcome demo's
 * 22-route library made the payload 7.2 M characters, every browser storage
 * quota rejected it, and the user reopened to an empty welcome page (user
 * report 2026-10-06). The fallback drops user route libraries too; if even
 * that is refused, it says so rather than losing the session without a trace.
 */
export function saveAutosave(
  sts: readonly SessionTrajectory[],
  fieldId: string,
  customField?: FieldPackage,
  ui?: SessionUiState,
  checkConditions?: SessionCheckConditions,
): AutosaveStatus {
  if (sts.length === 0) {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* nothing to recover — the slot was already unusable */
    }
    return 'cleared';
  }
  const refused = refusedStartDelay(sts);
  if (refused) {
    // Not a quota problem: the slot would record an illegal start — NaN, a
    // string, a negative start — and replace the last good autosave with a
    // session whose timing is not what the clock honours.
    console.warn(`[pathblender] autosave rejected — ${refused} is not a finite number of seconds >= 0; this session will not come back after quit`);
    return 'failed';
  }
  for (const stripAllLibraries of [false, true]) {
    try {
      localStorage.setItem(KEY, autosaveText(sts, fieldId, customField, ui, stripAllLibraries, checkConditions));
      return 'saved';
    } catch {
      /* quota: retry with the smaller shape */
    }
  }
  console.warn('[pathblender] autosave rejected — this session will not come back after quit');
  return 'failed';
}

/** Restore the last session, or null when there is nothing usable. */
export function loadAutosave(): AutosavedSession | null {
  try {
    const text = localStorage.getItem(KEY);
    if (!text) return null;
    const restored = deserializeSession(text);
    if (restored.robots.length === 0) return null;
    return { ...restored, ui: readSessionUi(text) };
  } catch {
    return null;
  }
}
