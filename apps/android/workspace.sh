#!/bin/bash
# Manual start/stop and non-destructive recovery for an already paired device.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
export PATH="$JAVA_HOME/bin:$sdk/build-tools/36.0.0:$sdk/platform-tools:$PATH"
mode="${1:-start}"
port="${3:-${ANDROID_ADB_SERVER_PORT:-}}"
if [[ -z "$port" && -n "${2:-}" ]]; then port=$(node health.mjs server "$2"); fi
port=${port:-5037}
[[ "$port" =~ ^[0-9]+$ ]] || exit 2
serial="${2:-$(adb -P "$port" get-serialno)}"
[[ -n "$serial" && "$serial" != unknown ]] || exit 2
device(){ adb -P "$port" -s "$serial" "$@"; }
dir=/data/local/tmp/companion-workspace
probe(){ device shell "am broadcast -n 'org.example.companion/.Health\$Probe'" | tr -d '\r' | sed -n 's/^Broadcast completed: result=\([0-9]*\).*/\1/p'; }
case "$mode" in
    stop)
        device shell "mkdir -p $dir && chmod 700 $dir && touch $dir/paused && echo stopped >$dir/generation || exit 1; for pid in \$(pidof companion.workspace companion.page); do kill \"\$pid\"; done"
        exit 0 ;;
    start|ensure) ;;
    *) echo "usage: $0 start|stop|ensure [adb-serial] [server-port]" >&2; exit 2;;
esac
device shell pm path org.example.companion | grep -q '^package:' || { echo '请先安装 Companion。' >&2; exit 1; }
device shell "mkdir -p $dir && chmod 700 $dir"
if [[ "$mode" == start ]]; then
    device shell "if test -e $dir/paused; then mv $dir/paused $dir/resumed; fi"
fi
ready(){
    if [[ -n "$(device shell "test ! -e $dir/paused || echo paused; pidof companion.workspace companion.page || true")" ]]; then return 1; fi
    case "$(probe)" in 18|19) return 0;; *) return 1;; esac
}
ready || { echo deferred; exit 0; }
out=$(mktemp -d)
lib="$sdk/platforms/android-36/android.jar"
javac --release 8 -cp "$lib" -d "$out" display/Workspace.java
d8 --min-api 31 --lib "$lib" --output "$out/workspace.jar" "$out"/org/example/companion/display/*.class
generation=$(openssl rand -hex 8)
device push "$out/workspace.jar" "$dir/next.jar"
device push display/guard.sh "$dir/next.sh"
ready || { echo deferred; exit 0; }
# Wait in the launching shell until the guard starts. A shell which exits
# immediately can hang up its child before nohup or app_process takes over.
device shell "cd $dir && test ! -e paused && chmod 400 next.jar next.sh && mv next.jar host.jar && mv next.sh guard.sh && echo $generation >generation || exit 1;
    nohup setsid sh guard.sh $generation </dev/null >guard.log 2>&1 & p=\$!
    sleep 1
    kill -0 \$p 2>/dev/null || exit 1"
for ((i=0;i<24;i++)); do
    case "$(probe)" in
        2[0-3]|2[89]|3[01])
            echo "Companion 独立屏已连接，手机端已确认，可拔线。"
            exit 0;;
    esac
    sleep .35
done
echo '独立屏尚未确认连接，保留已有进程供检查。' >&2
exit 1
