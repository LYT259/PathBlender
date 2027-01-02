#!/usr/bin/env bash
set -euo pipefail
export GDK_BACKEND=x11 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1
B="$PWD/packages/desktop/src-tauri/target/release/bundle"
openbox > candidate-linux-openbox.log 2>&1 &
sleep 2
pgrep -x openbox > /dev/null
check_frame() {
  local png="$1"
  local mean=0 std=0 c_mean=0 c_std=0
  read -r mean std < <(convert "$png" -colorspace gray -format '%[fx:int(mean*255)] %[fx:int(standard_deviation*255)]\n' info: 2>/dev/null || echo "0 0")
  # Also inspect the inner WebView content region (excluding titlebar and outer
  # window edges; Linux desktop omits an in-window GTK menu bar): a crashed
  # WebKitWebProcess leaves a solid gray canvas whose full-screen std is ~16
  # (fooled mean>1 && std>1) while its center content std is 0 (#503).
  read -r c_mean c_std < <(convert "$png" -crop 1200x700+200+120 +repage -colorspace gray -format '%[fx:int(mean*255)] %[fx:int(standard_deviation*255)]\n' info: 2>/dev/null || echo "0 0")
  echo "$mean $std $c_mean $c_std"
}
smoke() {
  local label="$1"; shift
  local log="candidate-linux-$label.log"
  local png="candidate-linux-$label.png"
  "$@" > "$log" 2>&1 &
  local ready=0 mean=0 std=0 c_mean=0 c_std=0
  for _ in $(seq 1 25); do
    if pgrep -f pathblender-desktop > /dev/null && xdotool search --onlyvisible --name PathBlender > /dev/null 2>&1; then
      import -window root "$png" 2>/dev/null || true
      if [ -s "$png" ] && [ "$(identify -format '%wx%h' "$png" 2>/dev/null)" = 1600x900 ]; then
        read -r mean std c_mean c_std < <(check_frame "$png")
        if [ "${mean:-0}" -gt 1 ] && [ "${std:-0}" -gt 1 ] && [ "${c_mean:-0}" -gt 1 ] && [ "${c_std:-0}" -gt 2 ]; then
          ready=1
          break
        fi
      fi
    fi
    sleep 1
  done
  if [ "$ready" != 1 ]; then
    echo "FAIL[$label]: window did not render WebView content (full=${mean}/${std}, center=${c_mean}/${c_std})" >&2
    cat "$log" >&2 || true
    exit 1
  fi
  # Brief settle after first rendered frame so WebKitGTK finishes initial paint
  # and stays alive before we capture the final artifact screenshot.
  sleep 2
  pgrep -f pathblender-desktop > /dev/null
  xdotool search --onlyvisible --name PathBlender > /dev/null
  import -window root "$png"
  test "$(identify -format '%wx%h' "$png")" = 1600x900
  read -r mean std c_mean c_std < <(check_frame "$png")
  if [ "${mean:-0}" -le 1 ] || [ "${std:-0}" -le 1 ] || [ "${c_mean:-0}" -le 1 ] || [ "${c_std:-0}" -le 2 ]; then
    echo "FAIL[$label]: final screenshot is blank or solid-gray (full=${mean}/${std}, center=${c_mean}/${c_std})" >&2
    cat "$log" >&2 || true
    exit 1
  fi
  if grep -qE 'Could not create default EGL display|EGL_BAD_PARAMETER' "$log"; then
    echo "FAIL[$label]: WebKitWebProcess EGL crash detected in $log" >&2
    cat "$log" >&2
    exit 1
  fi
  pkill -f pathblender-desktop
  for _ in $(seq 1 10); do
    pgrep -f pathblender-desktop > /dev/null || break
    sleep 0.5
  done
}
# Fresh disposable runner: actually install the DEB and run the installed binary.
set -- "$B"/deb/*.deb
test "$#" -eq 1
PACKAGE=$(dpkg-deb -f "$1" Package)
sudo apt-get install -y "$1"
test -n "$(dpkg -L "$PACKAGE" | sed -n '/\/NOTICE.md$/p')"
smoke deb /usr/bin/pathblender-desktop
set -- "$B"/appimage/*.AppImage
test "$#" -eq 1
APPIMG_OFFSET="$("$1" --appimage-offset)"
APPIMG_LIST="$(unsquashfs -o "$APPIMG_OFFSET" -l "$1")"
test -n "$APPIMG_LIST"
APPIMG_WAYLAND="$(printf '%s\n' "$APPIMG_LIST" | grep -E '/libwayland-.*\.so' || true)"
if [ -n "$APPIMG_WAYLAND" ]; then
  echo "FAIL[appimage]: bundled libwayland-*.so* detected inside $1 (#503)" >&2
  echo "$APPIMG_WAYLAND" >&2
  exit 1
fi
smoke appimage "$1" --appimage-extract-and-run
# RPM expands on Debian; no unsupported rpm installation into the host database.
mkdir -p "$RUNNER_TEMP/candidate-rpm"
set -- "$B"/rpm/*.rpm
test "$#" -eq 1
rpm2cpio "$1" > "$RUNNER_TEMP/candidate-rpm/payload.cpio" 2> candidate-linux-rpm-extract.log || true
test -s "$RUNNER_TEMP/candidate-rpm/payload.cpio"
(cd "$RUNNER_TEMP/candidate-rpm" && cpio -idm --quiet < payload.cpio)
test -f "$RUNNER_TEMP/candidate-rpm/usr/lib/PathBlender/NOTICE.md" || test -n "$(find "$RUNNER_TEMP/candidate-rpm" -name NOTICE.md -print -quit)"
smoke rpm "$RUNNER_TEMP/candidate-rpm/usr/bin/pathblender-desktop"
