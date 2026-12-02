#!/usr/bin/env bash
set -euo pipefail

cd "${1:?guest stage required}"
id
test "$(id -u)" -ne 0
cat /proc/sys/kernel/hostname
cat /proc/sys/kernel/random/boot_id
cat /etc/os-release
uname -a
acdev --version
acdert --version
bun --version
sha256sum release.tar.gz ./*.mp4
tar -xzf release.tar.gz -C extracted
package=$(find -L extracted -maxdepth 2 -name package.json -print -quit)
test -n "$package"
package=$(realpath "$(dirname "$package")")
cd "$package"
find . -type f -print0 | sort -z | xargs -0 sha256sum
sh ./install.sh
installed="$XDG_DATA_HOME/acde/packages/ffmpeg-workbench"
test -f "$installed/package.json"
echo "installedPackage=$(realpath "$installed")"
cd "$installed"
sha256sum -c CONTENTS.sha256
find . -type f -print0 | sort -z | xargs -0 sha256sum
