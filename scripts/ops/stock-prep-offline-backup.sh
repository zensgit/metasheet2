#!/usr/bin/env bash
# Same arguments as install, followed by new backup and separate custody directories.
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-recovery.sh
source "$(dirname "$0")/stock-prep-offline-recovery.sh"
[[ $# == 6 ]] || fail B4_INPUT
inputs "$1" "$2" "$3" "$4"
locations "$5" "$6"
preflight
existing
recheck
business_checks
[[ ! -e $backup && ! -e $vault ]] || fail B4_OCCUPIED
mkdir -m 700 -- "$backup" "$vault"
# Quiesce writers. Always resume only this already verified source, including on error.
resume() { dc start backend web > "$state/resume.log" 2>&1 </dev/null || fail B4_RESUME; }
trap resume EXIT
dc stop web backend > "$state/stop.log" 2>&1 </dev/null
[[ -z $(dc ps --status running --quiet web backend) ]] || fail B4_RUNNING
quiet_db
date -u '+recovery-point=%FT%TZ'
snapshot > "$backup/database.txt"
pg pg_dump -U metasheet -Fc --exclude-table-data=public.user_sessions --exclude-table-data=public.multitable_api_tokens metasheet > "$backup/app.dump" </dev/null
pg pg_dump -U metasheet -Fc "offline_plm_$sample" > "$backup/source.dump" </dev/null
for volume in uploads attachments; do files ro "$volume" -cf - . > "$backup/$volume.tar" </dev/null; done
cp -- "$state"/{accounts.json,source.password,packs.json,mapping.json,sandbox.env} "$vault/"
grep '^ENCRYPTION_' "$state/instance.env" > "$vault/encryption"
printf '%s\n' "$sample $digest $image" > "$backup/metadata"
receipt=$(seal_backup)
resume
trap - EXIT
start_app true
recheck
business_checks
echo "B4_BACKED_UP seconds=$SECONDS digest=$receipt"
