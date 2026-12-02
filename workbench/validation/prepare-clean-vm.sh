#!/usr/bin/env bash
set -euo pipefail

: "${ACDEV_VM_DIR:?choose a new official overlay directory}"
: "${ACDEV_VM_PASSWORD:?supply a test-password for the new dopame account}"
image=$(realpath "${1:?verified official base image required}")
evidence=$(realpath -m "${2:?new VM evidence directory required}")
test ! -e "$ACDEV_VM_DIR"
mkdir "$evidence"
{
  date -u +%FT%TZ
  printf 'baseImage=%s\n' "$image"
  acdev vm start --headless --no-gl --wait 180 --image "$image"
  acdev vm provision --user dopame --no-wifi --no-bluetooth --no-battery --no-restart
  acdev vm run -- systemctl restart greetd
  acdev vm status
  acdev vm screenshot "$evidence/greeter.png"
} 2>&1 | tee "$evidence/prepare-clean-vm.log"
