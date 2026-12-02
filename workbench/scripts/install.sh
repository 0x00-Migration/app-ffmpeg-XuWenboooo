#!/usr/bin/env sh
set -eu
package=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
cd "$package"
sha256sum -c CONTENTS.sha256 >/dev/null
store="${XDG_DATA_HOME:-$HOME/.local/share}/ffmpeg-workbench/versions"
key=$(sha256sum CONTENTS.sha256 | cut -d' ' -f1)
mkdir -p "$store"
target="$store/$key"
if [ ! -d "$target" ]; then
    staging=$(mktemp -d "$store/.install.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    cp -a . "$staging/"
    (cd "$staging" && sha256sum -c CONTENTS.sha256 >/dev/null)
    mv -T -n "$staging" "$target"
fi
(cd "$target" && sha256sum -c CONTENTS.sha256 >/dev/null)
acdev install "$target"
