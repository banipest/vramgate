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
logger -t vramgate-recovery "GPU fatal event confirmed; cold power cycle scheduled"
rm -f "$marker"

# Give the unprivileged Discord notifier a bounded chance to deliver the warning.
sleep "${VRAMGATE_REBOOT_DELAY_SEC:-10}"

# A warm reboot hangs at POST while the firmware retries the dead GPU, and
# this box has no BMC — someone had to press the power button (07-18, 07-30).
# Instead arm the RTC alarm and fully power off (S5 drops the GPU's 12V
# rails, same effect as the button) so the board wakes itself cold.
# The delay must comfortably exceed worst-case shutdown time: an alarm that
# fires while still shutting down is consumed and the box never wakes.
if rtcwake -m no -s "${VRAMGATE_RTC_WAKE_DELAY_SEC:-300}"; then
  logger -t vramgate-recovery "RTC wake armed; powering off for cold cycle"
  systemctl poweroff
else
  logger -t vramgate-recovery "rtcwake failed; falling back to warm reboot"
  systemctl reboot
fi
