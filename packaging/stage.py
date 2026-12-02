"""Run the pinned source build, supply web assets to acdev and stage its native resources."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / "release"
NAME = "ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz"
PINNED = "a473e9e8942b5cc9653d119ae8e6bbd1ebea7a8bb25a29efde0018c522d22f22"
sdk_out = Path(os.environ.get("FFMPEG_ACDEV_OUT", ROOT / ".acde")).resolve()

# acdev creates its package directory before running the project's framework build.
if not sdk_out.is_dir():
    raise SystemExit("Run acdev build at repository root. For --out, set FFMPEG_ACDEV_OUT to the same directory.")
subprocess.run(["bash", str(ROOT / "workbench/scripts/build.sh"), str(RELEASE)], check=True)
archive = RELEASE / NAME
with archive.open("rb") as stream:
    actual = hashlib.file_digest(stream, "sha256").hexdigest()
if actual != PINNED:
    raise SystemExit(f"1.0.0 output differs from the pinned package: {actual}")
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
