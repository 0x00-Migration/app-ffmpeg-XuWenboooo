#!/usr/bin/env bash
# Start a new official-snapshot overlay and log in through the normal greeter.
set -euo pipefail
: "${ACDEV_VM_DIR:?choose an unused absolute overlay directory}"
: "${DOPAME_BASE_IMAGE:?choose the verified official x86_64 qcow2 base}"
out=$(realpath -m "${1:?new evidence directory}")
[[ ! -e $ACDEV_VM_DIR && $ACDEV_VM_DIR == /* && ! -e $out ]]
mkdir -p "$ACDEV_VM_DIR" "$out"
umask 077
openssl rand -hex 8 > "$ACDEV_VM_DIR/access"
export ACDEV_VM_PASSWORD="$(cat "$ACDEV_VM_DIR/access")"
export ACDEV_VM_MEMORY="${ACDEV_VM_MEMORY:-4G}" ACDEV_VM_TRANSPORT=vsock
acdev vm start --image "$DOPAME_BASE_IMAGE" --headless --no-gl --resolution 1280x800 --wait 200 >"$out/start.log" 2>&1
acdev vm status >>"$out/start.log"
cat "$ACDEV_VM_DIR/logs/qemu.cmd" >>"$out/start.log"
qemu-img info --force-share --backing-chain "$ACDEV_VM_DIR/disk.qcow2" >>"$out/start.log"
acdev vm provision --user dopame --no-wifi --no-bluetooth --no-battery >"$out/provision.log" 2>&1
timeout 25s acdev vm login dopame >"$out/login.log" 2>&1 || true
if ! acdev webs --session vm >"$out/desktop.log" 2>&1; then
    acdev vm screenshot "$out/greeter.png"
    echo "Login with the normal greeter; then verify with acdev webs --session vm." >&2
    exit 3
fi
