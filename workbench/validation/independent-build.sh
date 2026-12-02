#!/usr/bin/env bash
set -euo pipefail

project=$(cd "$(dirname "$0")/.." && pwd)
evidence=$(realpath -m "${1:?new build evidence directory required}")
mkdir "$evidence"
workspace=$(mktemp -d /tmp/ffmpeg-workbench-rebuild.XXXXXXXX)
mkdir "$workspace/source"
cp -a "$project/"{app,distribution,scripts,validation,LICENSE,README.md,DEPENDENCIES.json} "$workspace/source/"
{
  date -u +%FT%TZ
  printf 'independentSource=%s\n' "$workspace/source"
  cd "$workspace/source"
  bash scripts/build.sh
  sha256sum dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz
  sha256sum "$project/dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz"
  cp dist/build-audit.json "$evidence/build-audit.json"
  cmp dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz "$project/dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz"
  realpath dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz > "$evidence/rebuilt-archive-path.txt"
  printf 'archiveBytesIdentical=true\n'
} 2>&1 | tee "$evidence/independent-build.log"
