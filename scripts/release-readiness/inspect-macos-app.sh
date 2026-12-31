#!/bin/bash
# Read-only inspection of a PathBlender .app bundle on macOS — the facts a
# first-launch or upgrade check needs, without launching anything:
#   version, build, identifier, minimum macOS (LSMinimumSystemVersion) against
#   the value configured in tauri.conf.json and against this host, the
#   Bluetooth usage-description key, architectures, the complete legal-notice
#   and icon resource list, code signature kind (ad-hoc vs Developer ID),
#   strict seal verification, the Gatekeeper verdict (spctl --assess, a static
#   policy evaluation) and whether the bundle carries a quarantine attribute.
#
# Usage: scripts/release-readiness/inspect-macos-app.sh <path-to-PathBlender.app> [options]
#   --strict               exit 1 when a hard check fails (seal, Gatekeeper,
#                          version/identifier/minimum-macOS mismatch, missing
#                          legal notices or Bluetooth key)
#   --json                 machine-readable JSON instead of the text report
#   --expect-version <v>   fail the version check unless CFBundleShortVersionString equals <v>
#   --expect-min-macos <v> expected LSMinimumSystemVersion (default: read from
#                          packages/desktop/src-tauri/tauri.conf.json when the
#                          repo is present; otherwise no comparison)
# Default exit 0 once the report is printed; 2 = usage error (missing,
# non-directory or non-.app path, unknown option); 1 only with --strict.
#
# Side-effect boundary: only reads the bundle. No mount, no launch, no
# xattr/codesign/spctl modification, no network, no writes. To inspect a
# downloaded DMG, mount it yourself (double-click) and pass the .app inside.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
CONF="$REPO_ROOT/packages/desktop/src-tauri/tauri.conf.json"
EXPECTED_BUNDLE_ID="org.gh-frc.pathblender"

# Legal notices and icons the bundler places in Contents/Resources — the same
# list scripts/package-desktop-artifacts.sh verifies (verify_legal_notices) and
# tauri.conf.json bundle.resources declares. Assets.car is injected by
# scripts/apply-dark-icon.sh (day/night icon catalog), not by Tauri.
LEGAL_FILES=(
  LICENSE
  NOTICE.md
  licenses/FRCDesignApp-MIT.txt
  licenses/ble-peripheral-rust-MIT.txt
  licenses/btleplug-LICENSE.md
  licenses/x25519-dalek-LICENSE
  licenses/chacha20poly1305-LICENSE
  licenses/hkdf-LICENSE
)
ICON_FILES=(icons/icon-day.png icons/icon-night.png icons/icon-mono-day.png icons/icon-mono-night.png)

usage() {
  echo "usage: $0 <path-to-PathBlender.app> [--strict] [--json] [--expect-version <v>] [--expect-min-macos <v>]" >&2
}
die() { echo "error: $*" >&2; usage; exit 2; }

APP=""
STRICT=0
JSON=0
EXPECT_VERSION=""
EXPECT_MIN_MACOS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --strict) STRICT=1 ;;
    --json) JSON=1 ;;
    --expect-version)
      [[ $# -ge 2 && "${2:-}" != "" ]] || die "--expect-version 需要一个版本号"
      EXPECT_VERSION="$2"; shift ;;
    --expect-min-macos)
      [[ $# -ge 2 && "${2:-}" != "" ]] || die "--expect-min-macos 需要一个版本号"
      EXPECT_MIN_MACOS="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "未知参数：$1" ;;
    *)
      [[ -z "$APP" ]] || die "多余的位置参数：$1"
      APP="$1" ;;
  esac
  shift
done
[[ -n "$APP" ]] || die "需要提供 PathBlender.app 的路径"
[[ -d "$APP" ]] || die "路径不存在或不是目录：$APP"
APP="${APP%/}"
[[ "${APP##*.}" == "app" ]] || die "不是 .app 包：$APP"
APP="$(cd "$APP" && pwd -P)"
PLIST="$APP/Contents/Info.plist"
[[ -f "$PLIST" ]] || die "缺少 $PLIST"
pb() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null || echo "(unset)"; }

# Report rows: key, value, status (ok | MISSING | FAILED | MISMATCH | info).
KEYS=()
VALUES=()
STATUSES=()
add() { KEYS+=("$1"); VALUES+=("$2"); STATUSES+=("${3:-info}"); }

# dotted-version compare: version_ge A B → 0 when A ≥ B
version_ge() {
  local a b i x y
  IFS='.' read -r -a a <<< "${1//[^0-9.]/}"
  IFS='.' read -r -a b <<< "${2//[^0-9.]/}"
  for i in 0 1 2 3; do
    x="${a[$i]:-0}"; y="${b[$i]:-0}"
    [[ "$x" =~ ^[0-9]+$ ]] || x=0
    [[ "$y" =~ ^[0-9]+$ ]] || y=0
    x=$((10#$x)); y=$((10#$y))
    [[ $x -gt $y ]] && return 0
    [[ $x -lt $y ]] && return 1
  done
  return 0
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/}"
  s="${s//$'\t'/ }"
  printf '%s' "$s"
}

EXE="$(pb CFBundleExecutable)"
BIN="$APP/Contents/MacOS/$EXE"
VERSION="$(pb CFBundleShortVersionString)"
MIN_MACOS="$(pb LSMinimumSystemVersion)"
IDENTIFIER="$(pb CFBundleIdentifier)"

# Expected minimum macOS: flag first, else the repo's tauri.conf.json.
if [[ -z "$EXPECT_MIN_MACOS" && -f "$CONF" ]]; then
  EXPECT_MIN_MACOS="$(sed -n 's/.*"minimumSystemVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$CONF" | head -1)"
fi
HOST_MACOS="$(sw_vers -productVersion 2>/dev/null || echo '(unknown)')"

add bundle "$APP"
add version "$VERSION"
add build "$(pb CFBundleVersion)"
add identifier "$IDENTIFIER"
if [[ "$IDENTIFIER" == "$EXPECTED_BUNDLE_ID" ]]; then
  add "identifier check" "matches $EXPECTED_BUNDLE_ID" ok
else
  add "identifier check" "expected $EXPECTED_BUNDLE_ID, got $IDENTIFIER" MISMATCH
fi
add executable "$EXE"
if [[ -f "$BIN" ]]; then
  add architectures "$(lipo -archs "$BIN" 2>/dev/null || echo '(lipo failed)')"
else
  add architectures "(executable missing)" MISSING
fi

# Minimum macOS: declared value, configured expectation, and whether this host can run it.
add "minimum macOS" "$MIN_MACOS"
if [[ -n "$EXPECT_MIN_MACOS" ]]; then
  add "expected minimum macOS" "$EXPECT_MIN_MACOS"
  if [[ "$MIN_MACOS" == "$EXPECT_MIN_MACOS" ]]; then
    add "minimum macOS check" "matches" ok
  else
    add "minimum macOS check" "expected $EXPECT_MIN_MACOS, got $MIN_MACOS" MISMATCH
  fi
else
  add "expected minimum macOS" "(tauri.conf.json not found; pass --expect-min-macos)"
fi
if [[ "$MIN_MACOS" != "(unset)" && "$HOST_MACOS" != "(unknown)" ]]; then
  if version_ge "$HOST_MACOS" "$MIN_MACOS"; then
    add "host macos" "$HOST_MACOS (≥ $MIN_MACOS: this host can run the bundle)" ok
  else
    add "host macos" "$HOST_MACOS (< $MIN_MACOS: this host cannot run the bundle)" FAILED
  fi
else
  add "host macos" "$HOST_MACOS"
fi

# Bluetooth permission key (Info.plist merged from src-tauri/Info.plist; needed
# by the BLE nearby share on macOS).
BT="$(pb NSBluetoothAlwaysUsageDescription)"
if [[ -n "$BT" && "$BT" != "(unset)" ]]; then
  add "bluetooth usage description" "present" ok
else
  add "bluetooth usage description" "MISSING (NSBluetoothAlwaysUsageDescription)" MISSING
fi

# Resources: legal notices, icon catalog, dock icons.
LEGAL_PRESENT=0
for res in "${LEGAL_FILES[@]}"; do
  if [[ -f "$APP/Contents/Resources/$res" ]]; then
    add "resource $res" "present" ok
    LEGAL_PRESENT=$((LEGAL_PRESENT + 1))
  else
    add "resource $res" "MISSING" MISSING
  fi
done
add "legal notices" "$LEGAL_PRESENT/${#LEGAL_FILES[@]} present" "$([[ $LEGAL_PRESENT -eq ${#LEGAL_FILES[@]} ]] && echo ok || echo MISSING)"
if [[ -e "$APP/Contents/Resources/Assets.car" ]]; then
  add "resource Assets.car" "present" ok
else
  add "resource Assets.car" "MISSING (day/night icon catalog not injected)" MISSING
fi
for icon in "${ICON_FILES[@]}"; do
  if [[ -e "$APP/Contents/Resources/$icon" ]]; then
    add "resource $icon" "present" ok
  else
    add "resource $icon" "MISSING" MISSING
  fi
done

# Optional version expectation (release-verify compares the DMG's app version to the tag).
if [[ -n "$EXPECT_VERSION" ]]; then
  if [[ "$VERSION" == "$EXPECT_VERSION" ]]; then
    add "version check" "matches $EXPECT_VERSION" ok
  else
    add "version check" "expected $EXPECT_VERSION, got $VERSION" MISMATCH
  fi
fi

SEAL_RC=1
if codesign --verify --deep --strict "$APP" 2>/dev/null; then SEAL_RC=0; fi
SIGINFO="$(codesign -dv --verbose=2 "$APP" 2>&1 || true)"
SIG="$(printf '%s\n' "$SIGINFO" | sed -n 's/^Signature=//p' | head -1)"
AUTH="$(printf '%s\n' "$SIGINFO" | sed -n 's/^Authority=//p' | paste -sd ',' -)"
TEAM="$(printf '%s\n' "$SIGINFO" | sed -n 's/^TeamIdentifier=//p' | head -1)"
if [[ $SEAL_RC -eq 0 ]]; then
  add "seal (strict)" "OK" ok
else
  add "seal (strict)" "FAILED" FAILED
fi
add signature "${SIG:-(none)}"
add authority "${AUTH:-none (not Developer ID signed)}"
add "team identifier" "${TEAM:-not set}"

SPCTL_OUT="$(spctl --assess --type execute -vv "$APP" 2>&1 || true)"
case "$SPCTL_OUT" in
  *accepted*) GK="accepted" ;;
  *rejected*) GK="rejected" ;;
  *) GK="unknown" ;;
esac
if [[ "$GK" == "rejected" ]]; then
  add "gatekeeper assess" "$GK" FAILED
else
  add "gatekeeper assess" "$GK"
fi
GK_DETAIL="$(printf '%s\n' "$SPCTL_OUT" | tr '\n' ' ' | sed 's/[[:space:]]\{1,\}$//')"

if xattr -p com.apple.quarantine "$APP" >/dev/null 2>&1; then
  add "quarantine xattr" "present (Finder/浏览器下载的副本，首启会经过 Gatekeeper)"
else
  add "quarantine xattr" "absent (本地构建或已移除隔离属性)"
fi
if [[ "$SIG" == "adhoc" ]]; then
  add note "ad-hoc 签名：从网上下载的副本首启会被 Gatekeeper 拦截，需在「系统设置 → 隐私与安全性」点「仍要打开」"
fi

# Hard failures counted by --strict.
HARD_FAIL=0
for i in "${!KEYS[@]}"; do
  s="${STATUSES[$i]}"
  [[ "$s" == "FAILED" || "$s" == "MISMATCH" ]] && HARD_FAIL=$((HARD_FAIL + 1))
  # A missing legal notice or Bluetooth key is a packaging defect; a missing
  # icon file is reported but does not fail the strict gate on its own.
  [[ "$s" == "MISSING" && ( "${KEYS[$i]}" == resource\ LICENSE* || "${KEYS[$i]}" == resource\ NOTICE.md || "${KEYS[$i]}" == resource\ licenses/* || "${KEYS[$i]}" == "bluetooth usage description" ) ]] && HARD_FAIL=$((HARD_FAIL + 1))
done

if [[ $JSON -eq 1 ]]; then
  printf '{\n'
  last=$(( ${#KEYS[@]} - 1 ))
  for i in "${!KEYS[@]}"; do
    comma=","
    if [[ $i -eq $last ]]; then comma=""; fi
    printf '  "%s": "%s"%s\n' "$(json_escape "${KEYS[$i]}")" "$(json_escape "[${STATUSES[$i]}] ${VALUES[$i]}")" "$comma"
  done
  printf '}\n'
else
  for i in "${!KEYS[@]}"; do
    printf '%-24s %s\n' "${KEYS[$i]}:" "${VALUES[$i]}"
  done
  [[ "$GK" == "unknown" ]] && printf '%-24s %s\n' "gatekeeper detail:" "$GK_DETAIL"
  if [[ $HARD_FAIL -gt 0 ]]; then
    printf '\n未通过 %d 项硬检查（FAILED / MISMATCH / 必备资源缺失）。\n' "$HARD_FAIL"
  else
    printf '\n全部硬检查通过（Gatekeeper 对 ad-hoc 签名的拒绝属于已知状态，不计入硬检查）。\n'
  fi
fi

if [[ $STRICT -eq 1 ]]; then
  [[ $SEAL_RC -eq 0 && "$GK" != "rejected" && $HARD_FAIL -eq 0 ]] && exit 0 || exit 1
fi
exit 0
