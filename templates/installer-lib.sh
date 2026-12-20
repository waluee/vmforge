C_R=$'\e[31m'; C_G=$'\e[32m'; C_Y=$'\e[33m'; C_B=$'\e[1;36m'; C_D=$'\e[2m'; C_0=$'\e[0m'
log()  { printf '\n%s==>%s %s\n' "$C_B" "$C_0" "$*"; }
ok()   { printf '%s  ✓%s %s\n' "$C_G" "$C_0" "$*"; }
info() { printf '%s  ·%s %s\n' "$C_D" "$C_0" "$*"; }
warn() { printf '%s  !%s %s\n' "$C_Y" "$C_0" "$*" >&2; }
die()  { printf '%s  ✗ %s%s\n' "$C_R" "$*" "$C_0" >&2; exit 1; }
ask()  { # ask "вопрос" y|n — при VMF_YES=1 берётся ответ по умолчанию
  local q=$1 d=${2:-y} a hint='Y/n'; [[ $d == n ]] && hint='y/N'
  if [[ -n ${VMF_YES:-} ]]; then [[ $d == y ]]; return; fi
  read -r -p "  $q [$hint] " a || true; a=${a:-$d}; [[ $a =~ ^[YyДд] ]]
}
trap 'warn "Ошибка в строке $LINENO: $BASH_COMMAND"' ERR

# ===================================================== утилиты
preflight() {
  [[ $EUID -eq 0 ]] || die "Запустите от root"
  for c in qm pct pvesh pvesm pveam; do command -v "$c" >/dev/null || die "Команда $c не найдена — это не Proxmox VE"; done
  PVE_VER=$(pveversion | sed -n 's#^pve-manager/\([0-9][0-9.]*\).*#\1#p')
  [[ -n $PVE_VER ]] || PVE_VER=0
  mkdir -p "$WORK"; chmod 700 "$WORK"
}
ver_ge()      { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]; }
vol_exists()  { local p; p=$(pvesm path "$1" 2>/dev/null) && [[ -e $p ]]; }
vm_exists()   { qm status "$1" &>/dev/null; }
ct_exists()   { pct status "$1" &>/dev/null; }
vm_state()    { qm status "$1" 2>/dev/null | awk '{print $2}' || true; }
ct_state()    { pct status "$1" 2>/dev/null | awk '{print $2}' || true; }
vm_has()      { qm config "$1" 2>/dev/null | grep -q "^$2:"; }
tpl_ready()   { qm config "$TPL_ID" 2>/dev/null | grep -q '^template: 1'; }
vm_del_keys() {
  local id=$1 k list=(); shift
  for k in "$@"; do vm_has "$id" "$k" && list+=("$k"); done
  if (( ${#list[@]} )); then qm set "$id" --delete "$(IFS=,; echo "${list[*]}")" >/dev/null; fi
  return 0
}
ensure_pkg() {
  local p miss=()
  for p in "$@"; do dpkg -s "$p" &>/dev/null || miss+=("$p"); done
  if (( ${#miss[@]} )); then
    log "Устанавливаю пакеты: ${miss[*]}"
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${miss[@]}" >/dev/null
  fi
  return 0
}
storage_add_content() {
  local st=$1 c=$2 cur
  cur=$(pvesh get "/storage/$st" --output-format json 2>/dev/null | sed -n 's/.*"content":"\([^"]*\)".*/\1/p' || true)
  [[ -n $cur ]] || die "Хранилище $st не найдено"
  [[ ",$cur," == *",$c,"* ]] && return 0
  info "Включаю тип содержимого '$c' для хранилища $st"
  pvesm set "$st" --content "$cur,$c"
}
make_iso() { # каталог метка volid
  ensure_pkg genisoimage
  local out; out=$(pvesm path "$3")
  mkdir -p "$(dirname "$out")"
  genisoimage -quiet -J -r -V "$2" -o "$out" "$1"
}
wait_stopped() { # vmid секунд подпись
  local id=$1 t=$2 s=0
  while [[ $(vm_state "$id") == running ]]; do
    sleep 15; s=$((s + 15))
    printf '\r%s  … %s: %d мин%s' "$C_D" "$3" $((s / 60)) "$C_0"
    if (( s >= t )); then echo; return 1; fi
  done
  echo; return 0
}
with_bom() { printf '\xEF\xBB\xBF'; "$@"; }

# ===================================================== хост
host_setup() {
  log "Подготовка хоста Proxmox ($NODE, PVE $PVE_VER)"
  local m
  for m in nft_tproxy nf_tproxy_ipv4 nft_socket nf_socket_ipv4; do modprobe "$m" 2>/dev/null || warn "Модуль $m не загрузился"; done
  printf '%s\n' nft_tproxy nf_tproxy_ipv4 nft_socket nf_socket_ipv4 > /etc/modules-load.d/vmforge.conf
  ok "Модули ядра для прозрачного прокси (TPROXY)"

  if ip link show "$BRIDGE" &>/dev/null || grep -q "^iface $BRIDGE" /etc/network/interfaces; then
    ok "Мост $BRIDGE уже существует"
  else
    pvesh create "/nodes/$NODE/network" --iface "$BRIDGE" --type bridge --autostart 1 \
      --comments "VMForge: изолированная сеть, выход только через VPN-шлюз"
    pvesh set "/nodes/$NODE/network"
    ok "Создан изолированный мост $BRIDGE (без физических портов и без IP хоста)"
  fi
  if ip -4 addr show dev "$BRIDGE" 2>/dev/null | grep -q inet; then
    warn "У хоста есть IP на мосту $BRIDGE — уберите его, иначе гости смогут обратиться к хосту напрямую"
  fi
  if [[ -n $(ls /sys/class/net/"$BRIDGE"/brif 2>/dev/null | grep -vE '^(tap|veth|fwpr|fwln)' || true) ]]; then
    warn "К мосту $BRIDGE подключён физический интерфейс — изоляция нарушена!"
  fi

  storage_add_content "$ISO_STORAGE" iso
  storage_add_content "$ISO_STORAGE" vztmpl
  if [[ $ISOLATE == 1 ]]; then
    storage_add_content "$SNIP_STORAGE" snippets
    local hp; hp=$(pvesm path "$SNIP_STORAGE:snippets/vmforge-hook.sh")
    mkdir -p "$(dirname "$hp")"; emit_hook > "$hp"; chmod 755 "$hp"
    ok "Hook-скрипт изоляции машин друг от друга: $hp"
  fi
  if [[ $SHARE_ON == 1 ]]; then share_setup; fi
  return 0
}

share_setup() {
  mkdir -p "$SHARE_PATH"; chmod 0777 "$SHARE_PATH"
  if ! ver_ge "$PVE_VER" 8.4; then
    warn "Общая папка virtiofs требует Proxmox VE 8.4+, у вас $PVE_VER — папка не будет подключена к ВМ"
    return 0
  fi
  if pvesh get "/cluster/mapping/dir/$SHARE_ID" &>/dev/null; then ok "Маппинг папки '$SHARE_ID' уже есть"
  else pvesh create /cluster/mapping/dir --id "$SHARE_ID" --map "node=$NODE,path=$SHARE_PATH"; ok "Общая папка: $SHARE_PATH (маппинг '$SHARE_ID')"
  fi
  if [[ $SMB_ON == 1 ]]; then
    ensure_pkg samba
    if ! grep -q '^\[vmforge\]' /etc/samba/smb.conf; then
      cat >> /etc/samba/smb.conf <<EOF

# VMForge: общая папка для основного ПК
[vmforge]
   path = $SHARE_PATH
   valid users = $SMB_USER
   read only = no
   force user = root
   create mask = 0666
   directory mask = 0777
EOF
    fi
    id "$SMB_USER" &>/dev/null || useradd -M -s /usr/sbin/nologin "$SMB_USER"
    if ! pdbedit -L 2>/dev/null | grep -q "^$SMB_USER:"; then
      echo "  Задайте пароль SMB для пользователя $SMB_USER:"
      smbpasswd -a "$SMB_USER"
    fi
    systemctl restart smbd
    ok "SMB: \\\\$(hostname -I | awk '{print $1}')\\vmforge (пользователь $SMB_USER)"
  fi
  return 0
}

# ===================================================== шлюз
gateway_setup() {
  log "VPN-шлюз (LXC $GW_ID, $GW_NAME)"
  ip link show "$BRIDGE" &>/dev/null || die "Нет моста $BRIDGE — сначала подготовьте хост"
  if ct_exists "$GW_ID"; then
    ok "Контейнер $GW_ID уже существует"
    if ask "Переустановить пакеты и xray в нём?" n; then gateway_install_pkgs; fi
    gateway_update; return 0
  fi
  pveam update >/dev/null || warn "pveam update завершился с ошибкой"
  local tpl
  tpl=$(pveam available --section system | awk '{print $2}' | grep "^${CT_TEMPLATE}" | sort -V | tail -1 || true)
  [[ -n $tpl ]] || die "Шаблон LXC '$CT_TEMPLATE' не найден в pveam available"
  if ! pveam list "$ISO_STORAGE" | grep -q "$tpl"; then info "Скачиваю $tpl"; pveam download "$ISO_STORAGE" "$tpl" >/dev/null; fi
  pct create "$GW_ID" "$ISO_STORAGE:vztmpl/$tpl" \
    --hostname "$GW_NAME" --cores "$GW_CORES" --memory "$GW_MEM" --swap 0 \
    --rootfs "$VM_STORAGE:$GW_DISK" \
    --net0 "name=eth0,bridge=$UPLINK,$GW_WAN,firewall=0" \
    --net1 "name=eth1,bridge=$BRIDGE,ip=$GW_IP/24,firewall=0" \
    --nameserver "$BOOT_DNS" --unprivileged 1 --features nesting=1 \
    --onboot 1 --startup order=1 --tags vmforge \
    --description "VMForge: VPN-шлюз. Выпускает трафик изолированной сети только через xray (VLESS)." >/dev/null
  ok "Контейнер создан"
  pct start "$GW_ID"
  gateway_install_pkgs
  gateway_update
}

gateway_install_pkgs() {
  [[ $(ct_state "$GW_ID") == running ]] || pct start "$GW_ID"
  pct exec "$GW_ID" -- sh -c 'test -x /usr/local/sbin/vmforge-fw && /usr/local/sbin/vmforge-fw maint-on' &>/dev/null || true
  info "Жду сеть в контейнере…"
  local i
  for i in $(seq 1 30); do pct exec "$GW_ID" -- getent hosts deb.debian.org &>/dev/null && break; sleep 2; done
  info "Устанавливаю nftables, dnsmasq, curl…"
  pct exec "$GW_ID" -- bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq nftables dnsmasq curl unzip ca-certificates iproute2 >/dev/null'
  info "Устанавливаю xray ($XRAY_VERSION)…"
  local ver=""; [[ $XRAY_VERSION != latest ]] && ver="--version $XRAY_VERSION"
  pct exec "$GW_ID" -- bash -c "curl -fsSL -o /root/xray-install.sh https://github.com/XTLS/Xray-install/raw/main/install-release.sh && bash /root/xray-install.sh install $ver >/dev/null"
  pct exec "$GW_ID" -- systemctl disable -q --now systemd-resolved 2>/dev/null || true
  ok "Пакеты и xray установлены"
}

gateway_update() {
  log "Обновляю конфигурацию шлюза"
  ct_exists "$GW_ID" || die "Шлюз $GW_ID не создан — выполните пункт «VPN-шлюз»"
  [[ $(ct_state "$GW_ID") == running ]] || pct start "$GW_ID"
  pct exec "$GW_ID" -- test -x /usr/local/bin/xray || die "В шлюзе нет xray — выполните пункт «VPN-шлюз» и согласитесь переустановить пакеты"
  local d="$WORK/gw"; rm -rf "$d"; mkdir -p "$d/units"
  emit_gw_xray     > "$d/config.json"
  emit_gw_nft      > "$d/nft.conf"
  emit_gw_dnsmasq  > "$d/dnsmasq.conf"
  emit_gw_servers  > "$d/servers.list"
  emit_gw_fw       > "$d/vmforge-fw"
  emit_gw_units | awk -v d="$d/units" '/^### FILE: /{f=d "/" $3; next} {print > f}'
  pct exec "$GW_ID" -- mkdir -p /etc/vmforge /usr/local/etc/xray
  pct push "$GW_ID" "$d/config.json"  /usr/local/etc/xray/config.json --perms 0644
  pct push "$GW_ID" "$d/nft.conf"     /etc/vmforge/nft.conf --perms 0644
  pct push "$GW_ID" "$d/servers.list" /etc/vmforge/servers.list --perms 0644
  pct push "$GW_ID" "$d/dnsmasq.conf" /etc/dnsmasq.d/vmforge.conf --perms 0644
  pct push "$GW_ID" "$d/vmforge-fw"   /usr/local/sbin/vmforge-fw --perms 0755
  local f
  for f in "$d"/units/*; do
    case $f in *.conf) pct push "$GW_ID" "$f" "/etc/sysctl.d/$(basename "$f")" --perms 0644;;
               *)      pct push "$GW_ID" "$f" "/etc/systemd/system/$(basename "$f")" --perms 0644;; esac
  done
  if ! pct exec "$GW_ID" -- /usr/local/bin/xray run -test -c /usr/local/etc/xray/config.json >/dev/null 2>"$d/xray-test.log"; then
    cat "$d/xray-test.log" >&2; die "xray отклонил конфигурацию"
  fi
  pct exec "$GW_ID" -- bash -c 'sysctl -q --system >/dev/null 2>&1; systemctl daemon-reload &&
    systemctl enable -q vmforge-fw.service vmforge-fw-resolve.timer dnsmasq xray &&
    systemctl restart vmforge-fw.service && systemctl restart dnsmasq xray && systemctl restart vmforge-fw-resolve.timer'
  ok "Шлюз: xray, DHCP и kill-switch применены (${#OB_TAGS[@]} VPN-выход(ов), ${#PROFILES[@]} профиль(ей))"
}

gateway_maint() { # on|off — временно открыть шлюзу прямой интернет для обновлений
  ct_exists "$GW_ID" || die "Шлюза нет"
  if [[ $1 == on ]]; then pct exec "$GW_ID" -- /usr/local/sbin/vmforge-fw maint-on; warn "Шлюз временно ходит в интернет напрямую (гостям это не открывает доступ)"
  else pct exec "$GW_ID" -- /usr/local/sbin/vmforge-fw start; ok "Режим обслуживания выключен"; fi
}

gateway_upgrade() {
  log "Обновление пакетов и xray в шлюзе"
  gateway_maint on
  pct exec "$GW_ID" -- bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get -y -qq upgrade >/dev/null' || warn "apt upgrade завершился с ошибкой"
  local ver=""; [[ $XRAY_VERSION != latest ]] && ver="--version $XRAY_VERSION"
  pct exec "$GW_ID" -- bash -c "bash /root/xray-install.sh install $ver >/dev/null" || warn "Обновление xray не удалось"
  gateway_maint off
  pct exec "$GW_ID" -- systemctl restart xray
}

# ===================================================== золотой образ
template_create() {
  log "Золотой образ Windows (VM $TPL_ID)"
  if vm_exists "$TPL_ID"; then
    if tpl_ready; then ok "Шаблон $TPL_ID уже готов"; return 0; fi
    echo "  ВМ $TPL_ID существует, но ещё не превращена в шаблон."
    echo "  1) ждать окончания установки и финализировать   2) финализировать сейчас   3) удалить и начать заново   0) отмена"
    local a; read -r -p "  Выбор [1]: " a || true
    case ${a:-1} in
      1) wait_stopped "$TPL_ID" 14400 "установка Windows" || die "Не дождался выключения ВМ"; template_finalize; return 0;;
      2) template_finalize; return 0;;
      3) qm stop "$TPL_ID" &>/dev/null || true; qm destroy "$TPL_ID" --purge 1;;
      *) return 0;;
    esac
  fi
  if [[ $(ct_state "$GW_ID") != running ]]; then
    warn "VPN-шлюз не запущен: образ не сможет скачать WinFsp. Рекомендуется сначала создать шлюз."
    ask "Продолжить без интернета?" n || return 0
  fi
  vol_exists "$WIN_ISO" || die "Нет ISO Windows: $WIN_ISO. Загрузите его: веб-интерфейс → хранилище $ISO_STORAGE → ISO Images → Upload"
  if ! vol_exists "$VIRTIO_ISO"; then
    info "Скачиваю virtio-win.iso (stable)…"
    local vp; vp=$(pvesm path "$VIRTIO_ISO"); mkdir -p "$(dirname "$vp")"
    wget -q --show-progress -O "$vp.part" https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso
    mv "$vp.part" "$vp"
  fi
  local d="$WORK/tpl"; rm -rf "$d"; mkdir -p "$d"
  emit_tpl_unattend > "$d/Autounattend.xml"
  with_bom emit_tpl_prep > "$d/template-prep.ps1"
  make_iso "$d" VMFTOOLS "$ISO_STORAGE:iso/vmforge-tools.iso"
  ok "ISO автоустановки: $ISO_STORAGE:iso/vmforge-tools.iso"

  local disk="$VM_STORAGE:$TPL_DISK,ssd=1,discard=on" extra=()
  [[ $TPL_BUS == scsi ]] && { disk+=",iothread=1"; extra=(--scsihw virtio-scsi-single); }
  qm create "$TPL_ID" --name "$TPL_NAME" --ostype win11 --machine q35 --bios ovmf \
    --cpu host --sockets 1 --cores "$TPL_CORES" --memory "$TPL_MEM" --balloon 0 \
    --efidisk0 "$VM_STORAGE:1,efitype=4m,pre-enrolled-keys=1" --tpmstate0 "$VM_STORAGE:1,version=v2.0" \
    --"${TPL_BUS}0" "$disk" "${extra[@]}" \
    --ide2 "$WIN_ISO,media=cdrom" --ide0 "$VIRTIO_ISO,media=cdrom" --ide3 "$ISO_STORAGE:iso/vmforge-tools.iso,media=cdrom" \
    --net0 "e1000e=$TPL_MAC,bridge=$BRIDGE,firewall=0" --vga std --agent 0 \
    --boot "order=${TPL_BUS}0;ide2" --tags vmforge-template \
    --description "VMForge: золотой образ Windows. После превращения в шаблон не запускайте его." >/dev/null
  ok "ВМ $TPL_ID создана"
  qm start "$TPL_ID"
  local i; for i in $(seq 1 20); do sleep 1; qm sendkey "$TPL_ID" ret &>/dev/null || true; done
  log "Идёт полностью автоматическая установка Windows (обычно 20–40 минут)"
  info "Посмотреть: веб-интерфейс Proxmox → ВМ $TPL_ID → Консоль. Ничего нажимать не нужно."
  info "По окончании образ сам выполнит sysprep и выключится."
  wait_stopped "$TPL_ID" 14400 "установка Windows" || die "Слишком долго. Проверьте консоль ВМ; когда она выключится, выполните: bash $0 template-finalize"
  template_finalize
}

template_finalize() {
  [[ $(vm_state "$TPL_ID") == stopped ]] || die "ВМ $TPL_ID ещё работает"
  vm_del_keys "$TPL_ID" ide0 ide2 ide3
  qm set "$TPL_ID" --boot "order=${TPL_BUS}0" >/dev/null
  qm template "$TPL_ID"
  ok "Шаблон $TPL_ID готов: клоны будут создаваться за секунды"
}

# ===================================================== профили
vm_disk() { # vmid шина опции увеличить_до_ГБ
  local id=$1 bus=$2 opts=$3 grow=$4 key vol cur
  key=$(qm config "$id" | awk -F': ' '/^(sata|scsi|ide|virtio)[0-9]+: / && $2 !~ /media=cdrom/ {print $1; exit}')
  [[ -n $key ]] || die "У ВМ $id не найден системный диск"
  vol=$(qm config "$id" | awk -F': ' -v k="$key" '$1==k {split($2,a,","); print a[1]}')
  if [[ ${key%%[0-9]*} != "$bus" ]]; then
    info "Переношу диск $key → ${bus}0"
    qm set "$id" --delete "$key" >/dev/null
    key=${bus}0
  fi
  [[ $bus == scsi ]] && qm set "$id" --scsihw virtio-scsi-single >/dev/null
  qm set "$id" --"$key" "$vol,$opts" --boot "order=$key" >/dev/null
  if [[ -n $grow ]]; then
    cur=$(qm config "$id" | awk -F': ' -v k="$key" '$1==k' | grep -o 'size=[0-9]*G' | tr -dc 0-9 || true)
    if [[ -n $cur ]] && (( grow > cur )); then qm resize "$id" "$key" "${grow}G" >/dev/null; info "Диск увеличен до ${grow} ГБ"; fi
  fi
  return 0
}

vm_new_tpm() {
  local id=$1 vol u
  vm_has "$id" tpmstate0 || return 0
  vol=$(qm config "$id" | awk -F': ' '$1=="tpmstate0" {split($2,a,","); print a[1]}')
  qm set "$id" --delete tpmstate0 >/dev/null
  u=$(qm config "$id" | awk -F': ' -v v="$vol" '$1 ~ /^unused/ && $2==v {print $1}')
  if [[ -n $u ]]; then qm set "$id" --delete "$u" >/dev/null; fi
  qm set "$id" --tpmstate0 "$VM_STORAGE:1,version=v2.0" >/dev/null
  info "Создан новый TPM (у клона не будет ключей TPM шаблона)"
}

# Готовит одну ВМ. В NEW_IDS добавляет созданные с нуля.
profile_prepare() {
  local id=$1
  declare -F "prof_$id" >/dev/null || die "Нет профиля с VMID $id"
  "prof_$id"
  log "Профиль $P_LABEL (VMID $P_VMID)"
  local mode=new
  if vm_exists "$P_VMID"; then
    if [[ -n ${VMF_MODE:-} ]]; then mode=$VMF_MODE
    else
      echo "  ВМ $P_VMID уже существует:"
      echo "    1) обновить железо и сеть (Windows внутри не трогается)"
      echo "    2) пересоздать с нуля (новый клон, Windows настроится заново)"
      echo "    3) пропустить"
      local a; read -r -p "  Выбор [1]: " a || true
      case ${a:-1} in 2) mode=recreate;; 3) return 0;; *) mode=update;; esac
    fi
  fi
  [[ $mode == skip ]] && return 0
  if [[ $mode == recreate ]]; then
    qm stop "$P_VMID" --skiplock 1 &>/dev/null || true
    qm destroy "$P_VMID" --purge 1 --destroy-unreferenced-disks 1 >/dev/null
    info "Старая ВМ удалена"; mode=new
  fi
  if [[ $mode == update && $(vm_state "$P_VMID") == running ]]; then
    if ask "ВМ запущена. Выключить её, чтобы применить настройки?" y; then
      qm shutdown "$P_VMID" --timeout 120 &>/dev/null || qm stop "$P_VMID"
    else warn "Пропущено"; return 0; fi
  fi
  if [[ $mode == new ]]; then
    tpl_ready || die "Шаблон $TPL_ID не готов — сначала создайте золотой образ"
    local extra=(); [[ $P_CLONE == full ]] && extra=(--full 1 --storage "$VM_STORAGE")
    info "Клонирую шаблон $TPL_ID ($P_CLONE)…"
    qm clone "$TPL_ID" "$P_VMID" --name "$P_NAME" "${extra[@]}" >/dev/null
    ok "Клон создан"
  fi

  local d="$WORK/p-$P_VMID" iso="$ISO_STORAGE:iso/vmforge-p$P_VMID.iso"
  rm -rf "$d"; mkdir -p "$d"
  "emit_p${P_VMID}_unattend" > "$d/Unattend.xml"
  with_bom "emit_p${P_VMID}_ps1" > "$d/profile.ps1"
  make_iso "$d" VMFORGE "$iso"

  vm_del_keys "$P_VMID" "${P_DEL[@]}"
  qm set "$P_VMID" "${P_SET[@]}" >/dev/null
  qm set "$P_VMID" --ide2 "$iso,media=cdrom" >/dev/null
  vm_disk "$P_VMID" "$P_BUS" "$P_DISKOPTS" "$P_GROW"
  [[ $mode == new ]] && vm_new_tpm "$P_VMID"
  if [[ $P_SHARE == 1 ]]; then
    if ver_ge "$PVE_VER" 8.4 && pvesh get "/cluster/mapping/dir/$SHARE_ID" &>/dev/null; then
      qm set "$P_VMID" --virtiofs0 "dirid=$SHARE_ID,cache=auto" >/dev/null
    else warn "Общая папка не настроена на хосте — пропускаю"; fi
  else vm_del_keys "$P_VMID" virtiofs0; fi
  if [[ $ISOLATE == 1 ]]; then qm set "$P_VMID" --hookscript "$SNIP_STORAGE:snippets/vmforge-hook.sh" >/dev/null
  else vm_del_keys "$P_VMID" hookscript; fi
  ok "Железо, SMBIOS, диск и сеть применены"
  if [[ $mode == new ]]; then echo "$P_VMID" >> "$WORK/.new"; fi
  return 0
}

profile_firstboot() {
  "prof_$1"
  if [[ $P_SNAPSHOT == 1 ]]; then
    wait_stopped "$P_VMID" 5400 "первичная настройка $P_NAME" || { warn "$P_NAME: не дождался выключения — снимок не сделан"; return 0; }
    if qm snapshot "$P_VMID" clean --description "VMForge: сразу после первичной настройки" >/dev/null; then ok "$P_NAME: снимок 'clean' создан"
    else warn "$P_NAME: снимок не создан"; fi
    [[ $P_START == 1 ]] && qm start "$P_VMID"
  fi
  return 0
}

profiles_run() { # список VMID
  (( $# )) || { warn "Нет выбранных профилей"; return 0; }
  local id NEW_IDS=()
  rm -f "$WORK/.new"
  for id in "$@"; do ( profile_prepare "$id" ) || warn "Профиль $id: ошибка"; done
  # profile_prepare работает в подоболочке, поэтому список новых ВМ передаётся через файл
  mapfile -t NEW_IDS < <(cat "$WORK/.new" 2>/dev/null || true); rm -f "$WORK/.new"
  if ct_exists "$GW_ID"; then ( gateway_update ) || warn "Не удалось обновить шлюз"
  else warn "Шлюза нет — у машин не будет сети. Создайте его (пункт «VPN-шлюз»)."; fi
  local boot=()
  for id in "${NEW_IDS[@]}"; do "prof_$id"; if [[ $P_START == 1 || $P_SNAPSHOT == 1 ]]; then qm start "$P_VMID"; boot+=("$id"); fi; done
  if (( ${#boot[@]} )); then
    log "Первый запуск: Windows настраивается под профиль (3–8 минут на машину)"
    for id in "${boot[@]}"; do profile_firstboot "$id"; done
  fi
  return 0
}

pick_profiles() { # → PICKED
  PICKED=()
  (( ${#PROFILES[@]} )) || { warn "В файле нет профилей"; return 0; }
  local i id
  echo
  for i in "${!PROFILES[@]}"; do
    id=${PROFILES[$i]}; "prof_$id"
    printf '   %2d) %s %s[%s]%s\n' $((i + 1)) "$P_LABEL" "$C_D" "$(vm_state "$id" || true)" "$C_0"
  done
  echo "    a) все"
  local a; read -r -p "  Номера через пробел: " a || true
  if [[ $a == a || $a == all ]]; then PICKED=("${PROFILES[@]}"); return 0; fi
  for i in $a; do [[ $i =~ ^[0-9]+$ ]] && (( i >= 1 && i <= ${#PROFILES[@]} )) && PICKED+=("${PROFILES[$((i - 1))]}"); done
  return 0
}

resolve_ids() { # all | список VMID → PICKED
  PICKED=()
  if [[ ${1:-all} == all ]]; then PICKED=("${PROFILES[@]}"); else PICKED=("$@"); fi
}

# ===================================================== снимки, ISO, статус
snap_make()     { local id; for id in "${PICKED[@]}"; do qm snapshot "$id" "$1" >/dev/null && ok "$id: снимок $1" || warn "$id: не удалось"; done; }
snap_rollback() {
  local id
  for id in "${PICKED[@]}"; do
    if qm rollback "$id" "$1" >/dev/null; then ok "$id: откат к $1"; [[ ${2:-} == start ]] && qm start "$id"
    else warn "$id: нет снимка $1?"; fi
  done
}
iso_eject() { local id; for id in "${PICKED[@]}"; do vm_del_keys "$id" ide2; ok "$id: ISO профиля отсоединён"; done; }

status() {
  log "Сеть"
  if ip link show "$BRIDGE" &>/dev/null; then ok "Мост $BRIDGE, порты: $(ls /sys/class/net/"$BRIDGE"/brif 2>/dev/null | tr '\n' ' ' || true)"; else warn "Моста $BRIDGE нет"; fi
  log "Шлюз $GW_ID"
  if ! ct_exists "$GW_ID"; then warn "Не создан"
  elif [[ $(ct_state "$GW_ID") != running ]]; then warn "Остановлен"
  else
    info "Службы xray/dnsmasq/firewall: $(pct exec "$GW_ID" -- systemctl is-active xray dnsmasq vmforge-fw 2>/dev/null | paste -sd' ' || true)"
    local i ip
    for i in "${!OB_TAGS[@]}"; do
      ip=$(pct exec "$GW_ID" -- curl -s --max-time 15 --socks5-hostname "127.0.0.1:$((10801 + i))" https://api.ipify.org 2>/dev/null || true)
      if [[ -n $ip ]]; then ok "Выход ${OB_TAGS[$i]} → внешний IP $ip"; else warn "Выход ${OB_TAGS[$i]}: нет ответа (проверьте сервер и ключи)"; fi
    done
    if pct exec "$GW_ID" -- curl -s --max-time 6 -o /dev/null https://1.1.1.1 2>/dev/null; then
      warn "УТЕЧКА: шлюз выходит в интернет напрямую! (режим обслуживания включён?)"
    else ok "Прямой выход заблокирован — kill-switch работает"; fi
  fi
  log "Шаблон"
  if tpl_ready; then ok "VM $TPL_ID — шаблон готов"; elif vm_exists "$TPL_ID"; then warn "VM $TPL_ID ещё не шаблон ($(vm_state "$TPL_ID"))"; else info "Не создан"; fi
  log "Профили"
  local id
  for id in "${PROFILES[@]}"; do "prof_$id"; printf '   %-8s %-60s %s\n' "$id" "$P_LABEL" "$(vm_state "$id" || echo 'не создана')"; done
}

do_all() {
  ( host_setup ) || die "Хост: ошибка"
  ( gateway_setup ) || die "Шлюз: ошибка"
  ( template_create ) || die "Шаблон: ошибка"
  profiles_run "${PROFILES[@]}"
  status
}

usage() {
  cat <<EOF
VMForge ($VMF_GEN)

  bash $0                       интерактивное меню
  bash $0 all                   всё по порядку: хост → шлюз → образ → профили
  bash $0 host                  подготовить хост (мост $BRIDGE, модули, общая папка)
  bash $0 gateway               создать/обновить VPN-шлюз (LXC $GW_ID)
  bash $0 gateway-update        только залить конфигурацию xray/DHCP/firewall
  bash $0 gateway-upgrade       обновить пакеты и xray в шлюзе
  bash $0 gateway-maint on|off  временно открыть шлюзу прямой интернет
  bash $0 template              создать золотой образ Windows (VM $TPL_ID)
  bash $0 template-finalize     превратить выключенную ВМ $TPL_ID в шаблон
  bash $0 profile all|ID...     создать/обновить профили
  bash $0 snapshot all|ID... [-n имя]
  bash $0 rollback all|ID... [-n имя] [--start]
  bash $0 eject all|ID...       отсоединить ISO профиля (после первой настройки он не нужен)
  bash $0 status                проверка: сеть, внешние IP, тест утечек
  bash $0 list                  список профилей

  Переменные: VMF_YES=1 — отвечать «по умолчанию», VMF_MODE=update|recreate|skip — для существующих ВМ.
EOF
}

menu() {
  while true; do
    printf '\n%sVMForge%s %s· профилей: %d · выходов VPN: %d%s\n' "$C_B" "$C_0" "$C_D" "${#PROFILES[@]}" "${#OB_TAGS[@]}" "$C_0"
    cat <<EOF
   1) Всё по порядку (хост → шлюз → образ → профили)
   2) Подготовить хост (мост $BRIDGE, модули, общая папка)
   3) VPN-шлюз: создать или обновить
   4) Только обновить конфигурацию шлюза
   5) Золотой образ Windows (автоустановка)
   6) Профили: создать / обновить…
   7) Снимки: создать…
   8) Снимки: откатить…
   9) Отсоединить ISO профилей…
   s) Статус и тест утечек
   m) Режим обслуживания шлюза (вкл/выкл)
   0) Выход
EOF
    local c; read -r -p "Выбор: " c || exit 0
    case $c in
      1) ( do_all ) || true;;
      2) ( host_setup ) || warn "Шаг завершился с ошибкой";;
      3) ( gateway_setup ) || warn "Шаг завершился с ошибкой";;
      4) ( gateway_update ) || warn "Шаг завершился с ошибкой";;
      5) ( template_create ) || warn "Шаг завершился с ошибкой";;
      6) pick_profiles; ( profiles_run "${PICKED[@]}" ) || true;;
      7) pick_profiles; local n; read -r -p "  Имя снимка [snap-$(date +%m%d-%H%M)]: " n || true; snap_make "${n:-snap-$(date +%m%d-%H%M)}";;
      8) pick_profiles; local n; read -r -p "  Имя снимка [clean]: " n || true; snap_rollback "${n:-clean}" start;;
      9) pick_profiles; iso_eject;;
      s|S) ( status ) || true;;
      m|M) local s; read -r -p "  on/off: " s || true; ( gateway_maint "${s:-off}" ) || true;;
      0|q|Q) exit 0;;
    esac
  done
}

# ===================================================== точка входа
main() {
  local cmd=${1:-menu}; shift || true
  [[ $cmd == help || $cmd == -h || $cmd == --help ]] && { usage; exit 0; }
  preflight
  local name="" start=""
  case $cmd in
    menu)              menu;;
    all)               do_all;;
    host)              host_setup;;
    gateway)           gateway_setup;;
    gateway-update)    gateway_update;;
    gateway-upgrade)   gateway_upgrade;;
    gateway-maint)     gateway_maint "${1:-off}";;
    template)          template_create;;
    template-finalize) template_finalize;;
    profile|profiles)  resolve_ids "$@"; profiles_run "${PICKED[@]}";;
    snapshot|rollback|eject)
      local ids=()
      while (( $# )); do case $1 in -n) name=$2; shift 2;; --start) start=start; shift;; *) ids+=("$1"); shift;; esac; done
      resolve_ids "${ids[@]:-all}"
      case $cmd in
        snapshot) snap_make "${name:-snap-$(date +%m%d-%H%M)}";;
        rollback) snap_rollback "${name:-clean}" "$start";;
        eject)    iso_eject;;
      esac;;
    status)            status;;
    list)              local id; for id in "${PROFILES[@]}"; do "prof_$id"; echo "$id  $P_LABEL"; done;;
    *)                 usage; exit 1;;
  esac
}
main "$@"
