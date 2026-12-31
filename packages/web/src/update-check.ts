/**
 * Desktop update runner. The channel→feed decision happens in the Rust
 * shell's `check_update` command (the plugin's JS `check()` accepts no
 * endpoint override — an unknown `url` option is silently dropped by the
 * Rust deserializer, so a JS-side override would quietly re-check the
 * configured stable feed). This module only drives the native commands and
 * reports status; the UI maps events to toasts.
 */

import { invoke } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';
import { UPDATE_BLOCKED_MARKER } from './update-guard';
import type { UpdateChannel } from './update-channel';

export type UpdatePackageFormat = 'deb' | 'rpm';

export interface UpdateSupport {
  supported: boolean;
  packageFormat: UpdatePackageFormat | null;
  releasesUrl: string;
}

/** Official GitHub Releases URL for downloading matching Linux DEB/RPM packages. */
export const RELEASES_URL = 'https://github.com/LYT259/pathblender/releases';

/**
 * Exact error prefix the Rust updater commands reject with on Linux DEB/RPM
 * packages (pinned in `packages/desktop/src-tauri/src/update_support.rs`).
 */
export const UPDATE_UNSUPPORTED_MARKER = 'update unsupported: linux package ';

export const DEFAULT_UPDATE_SUPPORT: UpdateSupport = {
  supported: true,
  packageFormat: null,
  releasesUrl: RELEASES_URL,
};

export type UpdateEvent =
  | { kind: 'found'; version: string }
  | { kind: 'upToDate' }
  | { kind: 'installed' }
  | { kind: 'blocked' }
  | { kind: 'unsupported'; packageFormat: UpdatePackageFormat | null; releasesUrl: string }
  | { kind: 'failed' };

/** The Rust gate rejects with the marker string (bare, not wrapped in Error). */
function errorIsBlocked(e: unknown): boolean {
  return String(e).includes(UPDATE_BLOCKED_MARKER);
}

/** Parse a Rust unsupported-package rejection into structured package metadata. */
export function parseUnsupportedUpdateError(
  e: unknown,
): { packageFormat: UpdatePackageFormat | null; releasesUrl: string } | null {
  const text = String(e);
  const idx = text.indexOf(UPDATE_UNSUPPORTED_MARKER);
  if (idx < 0) return null;
  const tail = text.slice(idx + UPDATE_UNSUPPORTED_MARKER.length).trim().toLowerCase();
  const packageFormat: UpdatePackageFormat | null =
    tail.startsWith('deb') ? 'deb' : tail.startsWith('rpm') ? 'rpm' : null;
  return { packageFormat, releasesUrl: RELEASES_URL };
}

/** Display label for `{format}` in `updates.unsupportedLinuxPackage`. */
export function formatPackageLabel(format: UpdatePackageFormat | null): string {
  if (format === 'deb') return 'DEB';
  if (format === 'rpm') return 'RPM';
  return 'DEB / RPM';
}

/**
 * Query the desktop shell for whether in-app updates work on this package
 * format. Falls back to supported when the command is absent (e.g. legacy
 * test mocks), so AppImage, macOS, and Windows are never falsely disabled.
 */
export async function getUpdateSupport(): Promise<UpdateSupport> {
  try {
    const res = await invoke<Partial<UpdateSupport> | null | undefined>('get_update_support');
    if (res && typeof res === 'object' && typeof res.supported === 'boolean') {
      const packageFormat: UpdatePackageFormat | null =
        res.packageFormat === 'deb' || res.packageFormat === 'rpm' ? res.packageFormat : null;
      const releasesUrl =
        typeof res.releasesUrl === 'string' && res.releasesUrl.length > 0
          ? res.releasesUrl
          : RELEASES_URL;
      return { supported: res.supported, packageFormat, releasesUrl };
    }
  } catch {
    /* keep default supported fallback */
  }
  return DEFAULT_UPDATE_SUPPORT;
}

export async function runUpdateCheck(
  channel: UpdateChannel,
  onEvent: (e: UpdateEvent) => void,
): Promise<void> {
  try {
    // null = the channel's feed is reachable and we're current; a rejected
    // promise = feed unreachable (offline, 404) or unsupported Linux package
    // (DEB/RPM) — surfaced honestly, never lied away as "up to date".
    const meta = await invoke<{ version: string } | null>('check_update', { channel });
    if (meta == null) {
      onEvent({ kind: 'upToDate' });
      return;
    }
    onEvent({ kind: 'found', version: meta.version });
    try {
      await invoke('install_update');
    } catch (e) {
      // A blocked install leaves the stashed update in place (Rust gates
      // before taking it), so the user can retry after saving — this is not
      // a failure of the check itself.
      if (errorIsBlocked(e)) {
        onEvent({ kind: 'blocked' });
        return;
      }
      const unsupported = parseUnsupportedUpdateError(e);
      if (unsupported) {
        onEvent({ kind: 'unsupported', ...unsupported });
        return;
      }
      throw e;
    }
    // On Windows the installer exits the app itself, so the relaunch call may
    // never resolve — best effort only.
    await relaunch().catch(() => undefined);
    onEvent({ kind: 'installed' });
  } catch (e) {
    const unsupported = parseUnsupportedUpdateError(e);
    if (unsupported) {
      onEvent({ kind: 'unsupported', ...unsupported });
      return;
    }
    onEvent({ kind: 'failed' });
  }
}

/**
 * Preferences-window "Check for updates" — the query half of a two-step
 * flow (unlike the native menu's one-shot runUpdateCheck above). This only
 * ASKS the feed: the Rust `check_update` command stashes any update it
 * finds in `PendingUpdate`, and nothing is downloaded, installed or
 * relaunched until the user explicitly clicks "Install and relaunch"
 * (installPendingUpdate below).
 */
export type CheckEvent =
  | { kind: 'found'; version: string }
  | { kind: 'upToDate' }
  | { kind: 'unsupported'; packageFormat: UpdatePackageFormat | null; releasesUrl: string }
  | { kind: 'failed' };

export async function checkForUpdate(
  channel: UpdateChannel,
  onEvent: (e: CheckEvent) => void,
): Promise<void> {
  try {
    // Same null/reject semantics as runUpdateCheck: null = reachable and
    // current; a rejection = feed unreachable or unsupported Linux package.
    const meta = await invoke<{ version: string } | null>('check_update', { channel });
    if (meta == null) {
      onEvent({ kind: 'upToDate' });
      return;
    }
    onEvent({ kind: 'found', version: meta.version });
  } catch (e) {
    const unsupported = parseUnsupportedUpdateError(e);
    if (unsupported) {
      onEvent({ kind: 'unsupported', ...unsupported });
      return;
    }
    onEvent({ kind: 'failed' });
  }
}

/**
 * Installs the update stashed by checkForUpdate, then relaunches. Resolves
 * 'blocked' (without relaunching) when the Rust session guard refused the
 * install — the stashed update survives, so a retry needs no re-check.
 * Resolves 'unsupported' (without relaunching) when a DEB/RPM package refuses
 * an in-app install.
 */
export async function installPendingUpdate(): Promise<'installed' | 'blocked' | 'unsupported'> {
  try {
    await invoke('install_update');
  } catch (e) {
    if (errorIsBlocked(e)) return 'blocked';
    if (parseUnsupportedUpdateError(e)) return 'unsupported';
    throw e;
  }
  // On Windows the installer exits the app itself, so the relaunch call may
  // never resolve — best effort only.
  await relaunch().catch(() => undefined);
  return 'installed';
}
