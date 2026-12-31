#!/usr/bin/env bash
# Strip bundled libwayland-*.so* from a Tauri-built Linux AppImage (#503).
#
# Why: linuxdeploy on ubuntu-22.04 bundles Ubuntu 22.04's libwayland-client.so.0
# et al. into usr/lib/. On newer Linux distributions (e.g. Ubuntu 26.04 LTS /
# Mesa 25+), the host libEGL_mesa.so.0 loads that ancient bundled libwayland via
# AppRun's LD_LIBRARY_PATH and aborts WebKitWebProcess with:
#   Could not create default EGL display: EGL_BAD_PARAMETER. Aborting...
# leaving a blank gray window even under X11 / software GL.
#
# Removing only libwayland-*.so* lets host Mesa/EGL use the system Wayland libs
# while keeping the AppImage's GTK/WebKit/runtime self-contained. If an updater
# signature (.AppImage.sig) exists or TAURI_SIGNING_PRIVATE_KEY is set, the
# repacked AppImage is re-signed via `npx tauri signer sign` so the detached
# updater signature always matches the final binary.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <path/to/AppImage>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
APPIMG_DIR="$(cd "$(dirname "$1")" && pwd -P)"
APPIMG="$APPIMG_DIR/$(basename "$1")"

if [ ! -f "$APPIMG" ]; then
  echo "AppImage not found: $APPIMG" >&2
  exit 1
fi
chmod +x "$APPIMG"

command -v mksquashfs >/dev/null 2>&1 || { echo "mksquashfs not found (install squashfs-tools)" >&2; exit 1; }
command -v unsquashfs >/dev/null 2>&1 || { echo "unsquashfs not found (install squashfs-tools)" >&2; exit 1; }

OFFSET="$("$APPIMG" --appimage-offset)"
if ! [[ "$OFFSET" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid --appimage-offset for $APPIMG: '$OFFSET'" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

head -c "$OFFSET" "$APPIMG" > "$WORK/runtime.bin"
(cd "$WORK" && "$APPIMG" --appimage-extract >/dev/null)
if [ ! -d "$WORK/squashfs-root" ]; then
  echo "AppImage extraction did not produce squashfs-root" >&2
  exit 1
fi

REMOVED=0
while IFS= read -r lib; do
  [ -n "$lib" ] || continue
  echo "Removing bundled Wayland library: ${lib#"$WORK/squashfs-root/"}"
  rm -f "$lib"
  REMOVED=$((REMOVED + 1))
done < <(find "$WORK/squashfs-root" -name 'libwayland-*.so*' | sort)

if [ "$REMOVED" -eq 0 ]; then
  echo "No bundled libwayland-*.so* found in $APPIMG; leaving untouched."
  exit 0
fi

SIG="$APPIMG.sig"
OLD_SIG=""
if [ -f "$SIG" ]; then
  OLD_SIG="$(cat "$SIG")"
  if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    echo "Refusing to repack $APPIMG while $SIG exists without TAURI_SIGNING_PRIVATE_KEY set" >&2
    exit 1
  fi
fi

mksquashfs "$WORK/squashfs-root" "$WORK/payload.sqfs" -root-owned -noappend -comp zstd -b 131072 -quiet
TMP_APPIMG="$WORK/$(basename "$APPIMG").repacked"
cat "$WORK/runtime.bin" "$WORK/payload.sqfs" > "$TMP_APPIMG"
chmod +x "$TMP_APPIMG"
mv "$TMP_APPIMG" "$APPIMG"

NEW_OFFSET="$("$APPIMG" --appimage-offset)"
if [ "$NEW_OFFSET" != "$OFFSET" ]; then
  echo "Repacked AppImage offset drifted ($NEW_OFFSET != $OFFSET)" >&2
  exit 1
fi
LEFTOVER="$(unsquashfs -o "$NEW_OFFSET" -l "$APPIMG" | grep -E '/libwayland-.*\.so' || true)"
if [ -n "$LEFTOVER" ]; then
  echo "Bundled libwayland libraries still present after repack:" >&2
  echo "$LEFTOVER" >&2
  exit 1
fi

if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  rm -f "$SIG"
  (cd "$REPO_ROOT/packages/desktop" && npx tauri signer sign "$APPIMG")
  if [ ! -s "$SIG" ]; then
    echo "Failed to regenerate updater signature: $SIG" >&2
    exit 1
  fi
  if [ -n "$OLD_SIG" ] && [ "$(cat "$SIG")" = "$OLD_SIG" ]; then
    echo "Updater signature did not change after repacking $APPIMG" >&2
    exit 1
  fi
fi

echo "Repacked $APPIMG (removed $REMOVED libwayland libraries, offset $NEW_OFFSET)."
