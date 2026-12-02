"""Verify the locked release archive and the Linux acdev directory."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile

root = Path(__file__).resolve().parents[1]
package = (Path(sys.argv[1]) if len(sys.argv)>1 else root/".acde").resolve()
lock = json.loads((root/"packaging/RELEASE.json").read_bytes())
app_version = json.loads((root/"workbench/app/package.json").read_bytes())["version"]
root_version = json.loads((root/"package.json").read_bytes())["version"]
name = f"ffmpeg-workbench-{app_version}-linux-x86_64.tar.gz"
if lock["archive"] != name or lock["version"] != app_version or root_version != app_version:
    raise SystemExit("Repository version, application version and release lock disagree.")
archive = root/"release"/name
with archive.open("rb") as file:
    digest = hashlib.file_digest(file, "sha256").hexdigest()
if digest != lock["sha256"]:
    raise SystemExit(f"Rebuilt install archive differs from locked {app_version}")
raw_dir_exclusions = {"CONTENTS.sha256","install.sh"}
def normalize_comments(data):
    # Bun's only path-bearing source-location comments in the bundled service.
    data = re.sub(rb"(?m)^// [^\r\n]*acde-backend-[a-zA-Z0-9_-]+/acde-server\.mjs\r?$", b"// acde-backend/acde-server.mjs", data)
    return re.sub(rb"(?m)^// (?:\./)?workbench/app/(server\.ts|package\.json)\r?$", rb"// \1", data)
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
