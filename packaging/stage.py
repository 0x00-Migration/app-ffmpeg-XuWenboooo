"""Run the pinned source build, supply web assets to acdev and stage its native resources."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / "release"
metadata = json.loads((ROOT / "packaging/RELEASE.json").read_text())
version = json.loads((ROOT / "package.json").read_text())["version"]
app_version = json.loads((ROOT / "workbench/app/package.json").read_text())["version"]
archive_name = f"ffmpeg-workbench-{version}-linux-x86_64.tar.gz"
if metadata["version"] != version or app_version != version or metadata["archive"] != archive_name:
    raise SystemExit("Repository version, application version and release lock disagree.")
sdk_out = Path(os.environ.get("FFMPEG_ACDEV_OUT", ROOT / ".acde")).resolve()

# acdev creates its package directory before running the project's framework build.
if not sdk_out.is_dir():
    raise SystemExit("Run acdev build at repository root. For --out, set FFMPEG_ACDEV_OUT to the same directory.")
subprocess.run(["bash", str(ROOT / "workbench/scripts/build.sh"), str(RELEASE)], check=True)
archive = RELEASE / archive_name
with archive.open("rb") as stream:
    actual = hashlib.file_digest(stream, "sha256").hexdigest()
if actual != metadata["sha256"]:
    raise SystemExit(f"{version} output differs from the pinned package: {actual}")
with tempfile.TemporaryDirectory() as tmp, tarfile.open(archive) as packed:
    packed.extractall(tmp, filter="data")
    package = Path(tmp) / "ffmpeg-workbench"
    subprocess.run(["sha256sum", "--quiet", "-c", "CONTENTS.sha256"], cwd=package, check=True)
    shutil.copytree(package / "web", ROOT / "dist", dirs_exist_ok=True)
    # The 0.1.3 SDK builds its manifest and backend code. Supply the non-JS runtime and distribution files.
    for name in ("backend/vendor", "licenses", "distribution-source"):
        shutil.copytree(package / name, sdk_out / name, dirs_exist_ok=True)
    for name in ("LICENSE", "README.md", "DEPENDENCIES.json"):
        shutil.copy2(package / name, sdk_out / name)
print(f"Pinned install archive: {archive.name} ({actual})")
