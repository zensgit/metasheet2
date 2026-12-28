#!/usr/bin/env bash
# Sourced by both builders. Operate only on the staging copy. The deployment
# verifiers require runtime templates, migration sources and operator fixtures.
# Keep scripts/test-chain.cjs (a pinned runtime file), strip only its input list.
function prune_non_runtime_artifacts() {
  local root="$1"
  [[ -d "$root" && "$root" == "$PACKAGE_ROOT" && "$root" != "/" ]] || die "Invalid package staging directory"
  find "$root" \( -name node_modules -o -name __tests__ -o -name tests \) -prune -exec rm -rf {} +
  find "$root" \( -type f -o -type l \) \( \
    -name '*.test.js' -o -name '*.test.[cm]js' -o -name '*.test.ts' -o -name '*.test.[jt]sx' \
    -o -name '*.spec.js' -o -name '*.spec.[cm]js' -o -name '*.spec.ts' -o -name '*.spec.[jt]sx' \
    -o -name '*.test.[cm]ts' -o -name '*.spec.[cm]ts' -o -name '*.map' \
    -o -name 'SPIKE_NOTES.md' -o -name 'test-chain.txt' \
  \) -delete
}

function assert_no_non_runtime_or_sourcemap_entries() {
  local archive="$1" archive_type="$2" label="$3" entries
  local leak_re='(^|/)(__tests__|tests|node_modules)(/|$)|(^|/)(SPIKE_NOTES\.md|test-chain\.txt|[^/]*\.(test|spec)\.([cm]?[jt]s|[jt]sx)|[^/]*\.map)$'
  # Read the whole list before matching. A failed or partial listing must not
  # be treated as grep finding no matches, even if some entries were printed.
  case "$archive_type" in
    tgz) entries="$(tar -tzf "$archive")" || die "Cannot inspect $label" ;;
    zip)
      if command -v zipinfo >/dev/null 2>&1; then
        entries="$(zipinfo -1 "$archive")" || die "Cannot inspect $label"
      else
        entries="$(unzip -Z -1 "$archive")" || die "Cannot inspect $label"
      fi
      ;;
    *) die "Unknown archive type for non-runtime check" ;;
  esac
  [[ -n "$entries" ]] || die "Empty listing for $label"
  if LC_ALL=C grep -Eq "$leak_re" <<< "$entries"; then
    die "$label must not contain tests, node_modules, internal notes or source maps"
  elif [[ $? != 1 ]]; then
    die "Cannot validate $label"
  fi
  # Only the source migration set and the documented SQL Server smoke CLI
  # still require TypeScript at the installation site. Declarations are public.
  if ! LC_ALL=C awk '
    /\.d\.[cm]?ts$/ { next }
    /^[^/]+\/packages\/core-backend\/src\/db\/migrations\/[^/]+\.ts$/ { next }
    /^[^/]+\/packages\/core-backend\/scripts\/smoke-sqlserver\.ts$/ { next }
    /\.[cm]?tsx?$/ { exit 1 }
  ' <<< "$entries"; then
    die "$label contains unexpected TypeScript sources"
  fi
}
