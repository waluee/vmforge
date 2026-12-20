#!/bin/bash
# VMForge hookscript: изолирует ВМ на мосту @@BRIDGE@@ друг от друга (видят только шлюз).
vmid=$1; phase=$2
if [ "$phase" = "post-start" ]; then
  for i in 0 1 2 3; do
    t="tap${vmid}i${i}"
    [ -e "/sys/class/net/$t" ] || continue
    br=$(basename "$(readlink "/sys/class/net/$t/master" 2>/dev/null)" 2>/dev/null)
    [ "$br" = "@@BRIDGE@@" ] && bridge link set dev "$t" isolated on
  done
fi
exit 0
