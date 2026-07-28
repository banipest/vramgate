#!/bin/sh
set -eu

marker=${VRAMGATE_GPU_FATAL_MARKER:-/run/user/1000/vramgate-gpu-fatal}
state_dir=${VRAMGATE_GPU_RECOVERY_STATE_DIR:-/var/lib/vramgate-gpu-recovery}
current_boot=$(cat /proc/sys/kernel/random/boot_id)

[ -f "$marker" ] || exit 0
marker_boot=$(sed -n 's/.*"bootId":"\([^"]*\)".*/\1/p' "$marker")
[ "$marker_boot" = "$current_boot" ] || {
  logger -t vramgate-recovery "ignored stale GPU fatal marker"
  rm -f "$marker"
  exit 0
}

if ! journalctl -k -b --no-pager | grep -Eqi 'Xid \(PCI:.*\): (79|154)|GPU has fallen off the bus|NV_ERR_GPU_IS_LOST'; then
  logger -t vramgate-recovery "GPU marker rejected: no fatal kernel Xid in current boot"
  rm -f "$marker"
  exit 0
fi

install -d -m 0755 "$state_dir"
if [ -f "$state_dir/pending" ] && [ "$(cat "$state_dir/pending")" = "$current_boot" ]; then
  exit 0
fi
printf '%s\n' "$current_boot" > "$state_dir/pending"
chmod 0644 "$state_dir/pending"
logger -t vramgate-recovery "GPU fatal event confirmed; reboot scheduled"
rm -f "$marker"

# Give the unprivileged Discord notifier a bounded chance to deliver the warning.
sleep "${VRAMGATE_REBOOT_DELAY_SEC:-10}"
systemctl reboot
