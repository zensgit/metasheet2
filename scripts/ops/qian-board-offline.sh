#!/usr/bin/env bash
# Synthetic inputs and in-process doubles only. Do not pick up an operator profile.
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
python3 -B qian-board-synthetic.py --check
python3 -B qian-local-adapter.py --check
for suite in qian-p[0-9][0-9]-*.test.py; do
  echo "Running $suite"
  python3 -B "$suite"
done
node --test qian-p[0-9][0-9]-*.test.mjs
