#!/usr/bin/env bash
# Stand-in for scripts/ops/attendance-preflight.sh on the fake deploy host.
echo "[attendance-preflight] harness stand-in"
if [[ "${H_PREFLIGHT_RC:-0}" == 0 ]]; then echo "[attendance-preflight] Preflight OK"; fi
exit "${H_PREFLIGHT_RC:-0}"
