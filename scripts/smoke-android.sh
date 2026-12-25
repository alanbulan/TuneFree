#!/usr/bin/env bash
# Runs on the disposable GitHub Actions emulator, once per APK.
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && $(adb get-serialno) == emulator-* ]]
abi=${1:?Missing Android ABI}
size=${2:?Missing landscape size}
package=com.alanbulan.tunefree.car
adb shell getprop ro.product.cpu.abilist
adb shell dumpsys webviewupdate | sed -n '1,4p'
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 0
adb shell wm size "$size"
adb shell wm density 160
adb shell wm size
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
    if ! timeout 5 adb get-state | grep -qx device; then
      echo 'Android emulator disconnected during startup' >&2
      return 1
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
    sys.exit('Missing TuneFree WebView')

def bounds(node):
    return tuple(map(int, re.findall(r'-?\d+', node.get('bounds'))))

left, top, right, bottom = bounds(webview)
center = (left + right) / 2
print(f'WebView {webview.get("bounds")}, center x={center}')
if right - left <= bottom - top:
    sys.exit('Expected a landscape viewport')

controls = {}
for node in webview.iter('node'):
    label = ' '.join([node.get('content-desc', ''), node.get('text', '')])
    if node.get('class') == 'android.widget.EditText' or '搜索音乐' in label or '搜索歌曲、歌手或专辑' in label:
        controls['搜索框'] = node
    if '播放或暂停' in label:
        controls['播放或暂停'] = node

for name in ('搜索框', '播放或暂停'):
    if name not in controls:
        for node in list(webview.iter('node'))[:24]:
            print(node.get('class'), node.get('bounds'), node.get('content-desc'), node.get('text'))
        sys.exit(f'Missing control: {name}')
    node = controls[name]
    x1, y1, x2, y2 = bounds(node)
    offset = (x1 + x2) / 2 - center
    print(f'{name} {node.get("bounds")}, offset={offset}px')
    if x2 <= x1 or y2 <= y1 or abs(offset) > 1:
        sys.exit(f'{name} must be visible and centered')
PY
