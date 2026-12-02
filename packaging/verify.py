"""Verify the release archive and Linux acdev directory against the tested 1.0.0 payload."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile

root = Path(__file__).resolve().parents[1]
package = (Path(sys.argv[1]) if len(sys.argv)>1 else root/".acde").resolve()
archive = root/"release/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz"
with archive.open("rb") as file:
    digest = hashlib.file_digest(file, "sha256").hexdigest()
if digest != "a473e9e8942b5cc9653d119ae8e6bbd1ebea7a8bb25a29efde0018c522d22f22":
    raise SystemExit("Rebuilt install archive differs from 1.0.0")
raw_dir_exclusions = {"CONTENTS.sha256","install.sh"}
def normalize_comments(data):
    # Bun's only path-bearing source-location comments in the bundled service.
    data = re.sub(rb"(?m)^// [^\r\n]*acde-backend-[a-zA-Z0-9_-]+/acde-server\.mjs\r?$", b"// acde-backend/acde-server.mjs", data)
    return re.sub(rb"(?m)^// (?:\./)?workbench/app/server\.ts\r?$", b"// server.ts", data)
with tarfile.open(archive) as packed:
    expected = {item.name.removeprefix("ffmpeg-workbench/"):item for item in packed if item.isfile()}
    actual = {p.relative_to(package).as_posix() for p in package.rglob("*") if p.is_file()}
    if actual != set(expected)-raw_dir_exclusions:
        raise SystemExit(f"Unexpected SDK directory membership: {sorted(actual ^ (set(expected)-raw_dir_exclusions))}")
    observations = {}
    for name in sorted(actual):
        with packed.extractfile(expected[name]) as stream:
            old = stream.read()
        path = package/name
        data = path.read_bytes()
        note = "byte-identical"
        if data != old:
            if name=="package.json" and json.loads(data)==json.loads(old):
                note = "identical parsed manifest"
            elif name=="backend/server.js" and normalize_comments(data)==normalize_comments(old):
                note = "identical after normalizing generated source-path comments"
            else:
                raise SystemExit(f"Unexpected content difference: {name}")
        if name.startswith("backend/vendor/bin/") and (path.stat().st_mode & 0o777)!=0o755:
            raise SystemExit(f"Lost executable mode: {name}")
        observations[name] = note
print(json.dumps({"releaseSha256":digest,"sdkFiles":len(actual),"sdkFilesCompared":observations,
    "archiveOnly":sorted(raw_dir_exclusions)},ensure_ascii=False,indent=2))
