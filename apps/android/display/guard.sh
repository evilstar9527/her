#!/system/bin/sh
# Session-scoped parent. Sleeps in wait(2), holds no wake lock, has no boot
# hook or network listener. Never retries a task or changes a permission.
set -u
umask 077
cd /data/local/tmp/companion-workspace || exit 1
exec 1>guard.lock
flock -n 1 || exit 0
generation=$1
enabled(){
    [ ! -e paused ] && [ "$(cat generation)" = "$generation" ] || return 1
    dumpsys package org.example.companion | grep 'User 0:' | grep -q 'installed=true .*stopped=false .*enabled=[01] ' || return 1
    settings get secure enabled_accessibility_services | tr ':' '\n' | grep -Eq '^org\.example\.companion/(org\.example\.companion)?\.Food$' || return 1
}
tries=0
waits=0
while enabled; do
    pidof companion.workspace >/dev/null && exit 0
    flags=$(am broadcast -n 'org.example.companion/.Health$Probe' | sed -n 's/^Broadcast completed: result=\([0-9]*\).*/\1/p')
    if pidof companion.page >/dev/null; then flags=busy; fi
    case "$flags" in
        busy|2[0-9]|3[01]|16|17|''|0)
            waits=$((waits+1))
            [ "$waits" -le 90 ] || exit 0
            if [ "$waits" -le 3 ]; then sleep 2; else sleep 10; fi
            continue ;;
        18|19) waits=0 ;;
        *) exit 0 ;;
    esac
    [ ! -e paused ] && [ "$(cat generation)" = "$generation" ] || exit 0
    name=Companion-$(tr -d '-' </proc/sys/kernel/random/uuid | cut -c1-16)
    started=$(date +%s)
    CLASSPATH="$PWD/host.jar" app_process / --nice-name=companion.workspace org.example.companion.display.Workspace "$name" >status 2>&1
    code=$?
    echo "$(date +%s) exit=$code" >last-exit
    # Limit consecutive crash restarts; let the enrolled Mac handle escalation.
    if [ $(($(date +%s)-started)) -ge 120 ]; then tries=0; fi
    tries=$((tries+1))
    [ "$tries" -le 3 ] || exit 1
    sleep $((1 << tries))
done
