#!/bin/sh
# FlowCollect backend helper regression tests (runs purely in a temp sandbox)
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

PASS=0
ok() {
  if [ "$1" = "1" ]; then
    PASS=$((PASS + 1))
  else
    echo "FAIL: $2" >&2
    exit 1
  fi
}

# Extract only the FlowCollect helpers + minimal stubs from scripts/mihomo.sh
WORKDIR="$TMP/work"
BINDIR="$WORKDIR/bin"
RUNDIR="$WORKDIR/run"
CONFIG="$WORKDIR/config.yaml"
FC_BIN="$BINDIR/flow_collect_client"
FC_PIDFILE="$RUNDIR/flow_collect.pid"
FC_LOGFILE="$RUNDIR/flow_collect.log"
SETTINGS="$WORKDIR/module-settings.conf"
mkdir -p "$BINDIR" "$RUNDIR" "$WORKDIR/backup"
: > "$SETTINGS"

get_setting() {
  _gs_k=$1; _gs_d=$2
  _gs_v=$(awk -F= -v k="$_gs_k" '$1==k {print substr($0, length(k)+2); exit}' "$SETTINGS" 2>/dev/null)
  if [ -n "$_gs_v" ]; then printf '%s\n' "$_gs_v"; else printf '%s\n' "$_gs_d"; fi
}
set_setting() {
  _ss_k=$1; _ss_v=$2
  grep -v "^${_ss_k}=" "$SETTINGS" > "$SETTINGS.tmp" 2>/dev/null || : > "$SETTINGS.tmp"
  printf '%s=%s\n' "$_ss_k" "$_ss_v" >> "$SETTINGS.tmp"
  mv -f "$SETTINGS.tmp" "$SETTINGS"
}
jv() {
  J=$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' ')
}
fc_running() { return 1; }
fc_pid_is_ours() { return 1; }
pid_is_live() { return 1; }
proc_uptime() { return 1; }
have_busybox() { return 1; }
applet_has() { return 1; }
detect_http() { return 1; }
core_path() { echo "/nonexistent/mihomo"; }
running() { return 1; }

# Source the FlowCollect helper block directly from mihomo.sh
awk '
  /^# ---- FlowCollect 深度集成辅助函数 ----$/ { on = 1 }
  on { print }
  on && /^fc_set_pref\(\)/ { in_last = 1 }
  in_last && /^\}$/ { exit }
' "$ROOT/scripts/mihomo.sh" > "$TMP/fc_helpers.sh"

ok "$([ -s "$TMP/fc_helpers.sh" ] && echo 1 || echo 0)" "extracted fc_helpers.sh is non-empty"
sh -n "$TMP/fc_helpers.sh"
. "$TMP/fc_helpers.sh"

cat > "$CONFIG" <<'YAML'
mixed-port: 7890
external-controller: 127.0.0.1:9091
x-flow-collect:
  remote-server: https://sub.example.com
  remote-token: "SUPER_SECRET_TOKEN_XYZ"
  device-id: my-pc
rules:
  - MATCH,DIRECT
YAML

# 1. Field extraction
ok "$([ "$(fc_extract_cfg_field "$CONFIG" remote-server)" = "https://sub.example.com" ] && echo 1 || echo 0)" "extract remote-server"
ok "$([ "$(fc_extract_cfg_field "$CONFIG" device-id)" = "my-pc" ] && echo 1 || echo 0)" "extract device-id"
ok "$([ "$(fc_extract_cfg_field "$CONFIG" remote-token)" = "SUPER_SECRET_TOKEN_XYZ" ] && echo 1 || echo 0)" "extract remote-token"

# 2. Model sanitization
ok "$([ "$(fc_sanitize_id "Xiaomi MIX Fold 3!")" = "xiaomi_mix_fold_3" ] && echo 1 || echo 0)" "sanitize device model"

# 3. URL encoding
ok "$([ "$(fc_urlencode "a+b/c=d&e")" = "a%2Bb%2Fc%3Dd%26e" ] && echo 1 || echo 0)" "fc_urlencode special chars"

# 4. fc_info_json valid JSON and zero secret leak
printf '%s\n' '[09:44:53] [WebSocket] ✅ 连接成功，准备发送数据。' > "$FC_LOGFILE"
printf '%s\n' '[已上报 WS] 09:44:53 | 节点: Switch ↑0 B ↓345 B' >> "$FC_LOGFILE"
INFO=$(fc_info_json)
case "$INFO" in
  *SUPER_SECRET_TOKEN_XYZ*) ok 0 "fc_info_json leaked remote-token!" ;;
  *) ok 1 "fc_info_json redacts remote-token" ;;
esac
node -e '
  const j = JSON.parse(process.argv[1]);
  if (j.device_id !== "my-pc" || j.has_token !== 1 || j.ws_state !== "connected" || j.last_report_node !== "Switch") {
    console.error("unexpected info json:", j);
    process.exit(1);
  }
' "$INFO"
ok 1 "fc_info_json schema and log summary"

# 5. fc_set_pref whitelist enforcement
fc_set_pref fc_lock_device_id "xiaomi_mix_fold_3" >/dev/null
ok "$([ "$(get_setting fc_lock_device_id "")" = "xiaomi_mix_fold_3" ] && echo 1 || echo 0)" "fc_set_pref sets locked device-id"
ok "$([ -f "$WORKDIR/.fc_header.bak" ] && echo 1 || echo 0)" "locking snapshots .fc_header.bak"
if fc_set_pref arbitrary_key "bad" >/dev/null 2>&1; then
  ok 0 "fc_set_pref accepted non-whitelisted key"
else
  ok 1 "fc_set_pref rejects non-whitelisted key"
fi

# 6. fc_enforce_lock restores drifted device-id and sets 0600
OUT=$(fc_enforce_lock "$CONFIG")
case "$OUT" in *已强制恢复*) ok 1 "fc_enforce_lock reports drift fix" ;; *) ok 0 "unexpected output: $OUT" ;; esac
ok "$([ "$(fc_extract_cfg_field "$CONFIG" device-id)" = "xiaomi_mix_fold_3" ] && echo 1 || echo 0)" "drifted device-id restored"
PERMS=$(stat -c '%a' "$CONFIG")
ok "$([ "$PERMS" = "600" ] && echo 1 || echo 0)" "config.yaml perms tightened to 0600 (got $PERMS)"

# 7. fc_enforce_lock restores missing x-flow-collect from backup header
cat > "$CONFIG" <<'YAML'
mixed-port: 7890
rules:
  - MATCH,DIRECT
YAML
OUT2=$(fc_enforce_lock "$CONFIG")
case "$OUT2" in *已从备份恢复*) ok 1 "fc_enforce_lock restores missing block" ;; *) ok 0 "unexpected output: $OUT2" ;; esac
ok "$([ "$(fc_extract_cfg_field "$CONFIG" device-id)" = "xiaomi_mix_fold_3" ] && echo 1 || echo 0)" "restored device-id matches lock"
ok "$([ "$(fc_extract_cfg_field "$CONFIG" remote-server)" = "https://sub.example.com" ] && echo 1 || echo 0)" "restored remote-server intact"

echo "flow-collect regression: PASS ($PASS checks)"
