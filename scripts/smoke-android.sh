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
