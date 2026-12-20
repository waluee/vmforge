#!/bin/bash
# VMForge: kill-switch и TPROXY шлюза. Использование: vmforge-fw start|resolve|maint-on|status
set -u
CONF=/etc/vmforge
case "${1:-start}" in
  start|reload)
    sysctl -q -w net.ipv4.ip_forward=0 >/dev/null 2>&1
    for k in all default eth0 eth1; do sysctl -q -w "net.ipv6.conf.$k.disable_ipv6=1" >/dev/null 2>&1; done
    ip rule show | grep -q 'fwmark 0x1 lookup 100' || ip rule add fwmark 1 table 100
    ip route replace local 0.0.0.0/0 dev lo table 100
    nft -f "$CONF/nft.conf" || { echo "nft: ошибка загрузки правил" >&2; exit 1; }
    "$0" resolve
    ;;
  resolve)
    # Разрешаем шлюзу DNS только к bootstrap-серверам из resolv.conf
    for ns in $(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -E '^[0-9.]+$'); do
      nft add element inet vmforge dns_boot "{ $ns }" 2>/dev/null
    done
    while read -r host port; do
      [[ -z ${host:-} || $host == \#* ]] && continue
      if [[ $host =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then ips=$host
      else ips=$(getent ahostsv4 "$host" | awk '{print $1}' | sort -u); fi
      [[ -z $ips ]] && echo "Не удалось разрешить $host" >&2
      for ip in $ips; do nft add element inet vmforge vpn_ep "{ $ip . ${port:-443} }" 2>/dev/null; done
    done < "$CONF/servers.list"
    ;;
  maint-on)
    nft insert rule inet vmforge output oifname "eth0" accept
    echo "Режим обслуживания: шлюз ходит в интернет напрямую. Гостям это доступа не даёт. Выключить: vmforge-fw start"
    ;;
  status)
    nft list ruleset
    ;;
  *) echo "usage: $0 start|resolve|maint-on|status" >&2; exit 1;;
esac
