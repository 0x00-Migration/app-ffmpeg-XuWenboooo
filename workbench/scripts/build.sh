#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=$(realpath -m "${1:-$root/dist}")
mkdir -p "$out"
for dir in "${DOPAME_LAB_TOOLS:-/opt/dopame-lab}/acdev/current/bin" "${DOPAME_LAB_TOOLS:-/opt/dopame-lab}/bin"; do
  if [[ -d "$dir" ]]; then PATH="$PATH:$dir"; fi
done
export PATH LC_ALL=C.UTF-8 TZ=UTC
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/app"
cp -a "$root/app/." "$stage/app/"
command -v acdev >/dev/null
cd "$stage/app"
acdev --version | tee "$stage/toolchain.log"
grep -q '0\.1\.3' "$stage/toolchain.log"
acdev check .
acdev build . --out "$stage/ffmpeg-workbench"
python3 "$root/scripts/assemble.py" "$stage/ffmpeg-workbench" "$out" "$stage/toolchain.log"
