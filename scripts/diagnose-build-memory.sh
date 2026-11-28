#!/usr/bin/env bash
# Temporary memory diagnostics for issue #256; remove after the experiment.
set -u
set +x
unset NODE_OPTIONS
node -e 'console.log("[memory] Node heap limit bytes:", require("node:v8").getHeapStatistics().heap_size_limit)'
for path in /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory/memory.usage_in_bytes /sys/fs/cgroup/memory/memory.max_usage_in_bytes; do
  if [ -r "$path" ]; then printf '[memory] before build %s=%s\n' "$path" "$(cat "$path")"; fi
done
if [ -r /sys/fs/cgroup/memory/memory.stat ]; then
  awk '$1 ~ /^(cache|rss|shmem|mapped_file|dirty|writeback|active_file|inactive_file|total_cache|total_rss|total_shmem|total_mapped_file|total_dirty|total_writeback|total_active_file|total_inactive_file)$/ {print "[memory] before build", $1, $2}' /sys/fs/cgroup/memory/memory.stat
fi
du -sh node_modules .next/cache 2>/dev/null | sed 's/^/[memory] directory /' || true
df -h /tmp . | sed 's/^/[memory] filesystem /'
pnpm build --experimental-debug-memory-usage &
build_pid=$!
(
  while kill -0 "$build_pid" 2>/dev/null; do
    printf '[memory] %s ' "$(date -u +%H:%M:%S)"
    if [ -r /sys/fs/cgroup/memory.current ]; then
      printf 'cgroup.current=%s cgroup.max=%s cgroup.peak=%s\n' "$(cat /sys/fs/cgroup/memory.current)" "$(cat /sys/fs/cgroup/memory.max)" "$(cat /sys/fs/cgroup/memory.peak 2>/dev/null || printf unavailable)"
    elif [ -r /sys/fs/cgroup/memory/memory.usage_in_bytes ]; then
      printf 'cgroup.current=%s cgroup.max=%s cgroup.peak=%s\n' "$(cat /sys/fs/cgroup/memory/memory.usage_in_bytes)" "$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)" "$(cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes)"
    else
      printf 'cgroup memory metrics unavailable\n'
    fi
    if [ -r /sys/fs/cgroup/memory/memory.stat ]; then
      awk '$1 ~ /^(cache|rss|shmem|mapped_file|dirty|writeback|active_file|inactive_file|total_cache|total_rss|total_shmem|total_mapped_file|total_dirty|total_writeback|total_active_file|total_inactive_file)$/ {print "[memory]", $1, $2}' /sys/fs/cgroup/memory/memory.stat
    fi
    ps -eo comm=,rss= --sort=-rss | head -6 | sed 's/^/[memory] process /'
    sleep 1
  done
) &
sampler_pid=$!
wait "$build_pid"
result=$?
kill "$sampler_pid" 2>/dev/null || true
wait "$sampler_pid" 2>/dev/null || true
printf '[memory] build exit=%s\n' "$result"
exit "$result"
