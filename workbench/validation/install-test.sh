#!/usr/bin/env bash
set -euo pipefail

archive=$(realpath "${1:?release package archive required}")
fixture=$(realpath "${2:?input fixture path required}")
evidence=$(realpath -m "${3:?new evidence directory required}")
run_id=${4:?run id required}
[[ $run_id =~ ^[A-Za-z0-9][A-Za-z0-9_-]+$ ]] || exit 2
: "${ACDEV_VM_DIR:?select the validation overlay}"
mkdir "$evidence"
guest="/home/dopame/ffmpeg-validation/$run_id"
helpers=$(cd "$(dirname "$0")" && pwd)

{
  date -u +%FT%TZ
  printf 'hostOverlay=%s\nrequestedCid=%s\n' "$ACDEV_VM_DIR" "${ACDEV_VM_CID:-automatic}"
  acdev vm status
  printf 'archiveSha256=%s\n' "$(sha256sum "$archive" | cut -d' ' -f1)"
  printf 'fixtureSha256=%s\n' "$(sha256sum "$fixture" | cut -d' ' -f1)"
  tar -tvzf "$archive"
  acdev vm run -- install -d -m 0755 -o dopame -g dopame "$guest" "$guest/extracted" "$guest/exports"
  acdev vm push "$archive" "$guest/release.tar.gz"
  acdev vm push "$fixture" "$guest/$(basename -- "$fixture")"
  acdev vm push "$helpers/install-in-guest.sh" "$guest/install-in-guest.sh"
  acdev vm run -- runuser -u dopame -- env HOME=/home/dopame XDG_DATA_HOME=/home/dopame/.local/share \
    bash "$guest/install-in-guest.sh" "$guest"
  acdev inspect --window w0 --session vm
  acdev eval desktop 'import("acde:packages").then(m => m.packages.refresh())' --session vm
} 2>&1 | tee "$evidence/install.log"
