#!/usr/bin/env bash
# Stream a clean build context to docker build, without copying the working tree.
set -euo pipefail
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || { echo 'Expected a full commit' >&2; exit 2; }
git cat-file -e "$1^{commit}"
git archive --format=tar "$1" -- Dockerfile.backend Dockerfile.frontend docker/nginx.conf \
  package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json apps packages plugins scripts vendor \
  ':(exclude,glob)**/.env' ':(exclude,glob)**/.env.*'
