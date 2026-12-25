#!/usr/bin/env bash
# Runs on the disposable GitHub Actions emulator, once per APK.
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && $(adb get-serialno) == emulator-* ]]
abi=${1:?Missing Android ABI}
package=com.alanbulan.tunefree.car
adb shell getprop ro.product.cpu.abilist
adb shell dumpsys webviewupdate | sed -n '1,4p'
adb shell wm size 1920x1080
adb shell wm density 160
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard

check_home() {
  # An activity can be alive even when WebView is blank or showing the update dialog.
  for attempt in {1..12}; do
    if timeout 10 adb shell uiautomator dump /sdcard/window.xml >/dev/null; then
      adb exec-out cat /sdcard/window.xml > "$RUNNER_TEMP/window.xml"
      if grep -Fq "$package" "$RUNNER_TEMP/window.xml" && grep -Fq '首页' "$RUNNER_TEMP/window.xml" && grep -Fq '搜索' "$RUNNER_TEMP/window.xml"; then
        return 0
      fi
    fi
    adb shell pidof "$package" >/dev/null || break
    sleep 2
  done
  adb shell dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp' || true
  grep -oE '(text|content-desc)="[^"]+"' "$RUNNER_TEMP/window.xml" | sed -n '1,20p' || true
  adb logcat -d -b crash -t 60
  adb logcat -d -s 'chromium:E' 'AndroidRuntime:E' | tail -n 20
  return 1
}

echo "Launching $abi"
adb install --abi "$abi" apks/TuneFree-Car-*-"$abi".apk
adb shell dumpsys package "$package" | grep -F "primaryCpuAbi=$abi"
adb shell am start -W -n "$package/.MainActivity"
check_home
echo "$abi loaded the TuneFree home screen."

# WebView accessibility bounds show the real viewport after Android's system bar insets.
python3 - "$RUNNER_TEMP/window.xml" <<'PY'
import re
import sys
import xml.etree.ElementTree as ET

root = ET.parse(sys.argv[1])
webview = root.find(".//node[@class='android.webkit.WebView']")
if webview is None:
    sys.exit(0)

def center_x(node):
    left, _, right, _ = map(int, re.findall(r'-?\d+', node.get('bounds')))
    return (left + right) / 2

center = center_x(webview)
print(f'WebView {webview.get("bounds")}, center x={center}')
for node in webview.iter('node'):
    label = node.get('content-desc') or node.get('text')
    if label in ('搜索音乐', '搜索歌曲、歌手或专辑', '播放或暂停'):
        print(f'{label} {node.get("bounds")}, offset={center_x(node) - center}px')
PY
