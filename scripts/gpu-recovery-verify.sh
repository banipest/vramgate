#!/bin/sh
set -eu

state_dir=${VRAMGATE_GPU_RECOVERY_STATE_DIR:-/var/lib/vramgate-gpu-recovery}
pending=$state_dir/pending
result=$state_dir/result
[ -f "$pending" ] || exit 0

previous_boot=$(cat "$pending")
current_boot=$(cat /proc/sys/kernel/random/boot_id)
[ "$previous_boot" != "$current_boot" ] || exit 0

if output=$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1); then
  status=recovered
  detail=$(printf '%s' "$output" | head -n 1)
else
  status=failed
  detail=$(printf '%s' "$output" | head -n 1)
fi

escape_json() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

temporary=$result.tmp
printf '{"previousBootId":"%s","bootId":"%s","status":"%s","detail":"%s"}\n' \
  "$previous_boot" "$current_boot" "$status" "$(escape_json "$detail")" > "$temporary"
chmod 0644 "$temporary"
mv "$temporary" "$result"
rm -f "$pending"
logger -t vramgate-recovery "post-reboot GPU verification: $status ($detail)"
