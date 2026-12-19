#!/bin/bash
# User-initiated display host. No startup on boot. Specify a serial when
# multiple devices are attached. Run with "stop" to release the workspace.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
export PATH="$JAVA_HOME/bin:$sdk/build-tools/36.0.0:$sdk/platform-tools:$PATH"
serial="${2:-$(adb get-serialno)}"
device(){ adb -s "$serial" "$@"; }
stop_workspace(){
    device shell 'for pid in $(pidof companion.workspace companion.page); do kill "$pid"; done'
}
case "${1:-start}" in
    stop) stop_workspace; exit ;;
    start) ;;
    *) echo "usage: $0 start|stop [adb-serial]" >&2; exit 2;;
esac
device shell pm path org.example.companion | grep -q '^package:' || { echo '请先安装 Companion。' >&2; exit 1; }
out=$(mktemp -d)
lib="$sdk/platforms/android-36/android.jar"
javac --release 8 -cp "$lib" -d "$out" display/Workspace.java
d8 --min-api 31 --lib "$lib" --output "$out/workspace.jar" "$out"/org/example/companion/display/*.class
name=Companion-$(openssl rand -hex 8)
dir=/data/local/tmp/companion-workspace
device shell "mkdir -p $dir && chmod 700 $dir"
device push "$out/workspace.jar" "$dir/next.jar"
stop_workspace
device shell "cd $dir && chmod 400 next.jar && mv next.jar host.jar && (CLASSPATH=$dir/host.jar nohup app_process / --nice-name=companion.workspace org.example.companion.display.Workspace $name </dev/null >status 2>&1 &)"
trap stop_workspace ERR
for ((i=0;i<25;i++)); do
    sleep .3
    status=$(device shell cat "$dir/status" | tr -d '\r')
    if [[ $status =~ ^display=([1-9][0-9]*)$ ]]; then
        id=${BASH_REMATCH[1]}
        if device shell am broadcast -n 'org.example.companion/.PhoneActions\$BindDisplay' --ei display "$id" --es name "$name" | grep -q 'result=1'; then
            echo "Companion 独立屏 $id 已连接，可以拔线。重启后请重新运行本脚本。"
            exit 0
        fi
        break
    fi
    if ! device shell pidof companion.workspace >/dev/null; then break; fi
done
stop_workspace
printf '独立屏启动失败，已停止。%s\n' "$status" >&2
exit 1
