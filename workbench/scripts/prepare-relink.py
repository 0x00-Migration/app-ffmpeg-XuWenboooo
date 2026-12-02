"""Create a relocatable relink kit from the exact FFmpeg build tree."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import shlex
import shutil
import subprocess as sp
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("build_tree", type=Path)
args = parser.parse_args()
build = args.build_tree.resolve(strict=True)
out = root / "distribution" / "relink"
out.mkdir(parents=True, exist_ok=True)
commands = {}
def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()
with tempfile.TemporaryDirectory() as tmp:
    kit = Path(tmp, "relink"); kit.mkdir()
    def include(source, name):
        dest = kit / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            shutil.copyfile(source, dest)
    for binary in ("ffmpeg", "ffprobe"):
        args = ["make", "-ns", "-W", f"fftools/{binary}.o", "V=1", binary+"_g"]
        result = sp.check_output(args, cwd=build, text=True)
        line = next(line for line in reversed(result.splitlines()) if f" -o {binary}_g " in line)
        cmd = shlex.split(line)
        local = []
        codec_lib = next(Path(arg[2:]) for arg in cmd if arg.startswith("-L/") and arg.endswith("/static/lib"))
        for arg in cmd:
            if arg.startswith("-L/"):
                assert Path(arg[2:]) == codec_lib
                local.append("-Lcodec-archives")
            elif arg == binary+"_g":
                local.append(binary)
            else:
                local.append(arg)
            if arg.endswith(".o"):
                include(build/arg,arg)
            if arg in ["-lavutil","-lavcodec","-lavfilter","-lavformat","-lswresample","-lswscale"]:
                folder="lib"+arg[2:]
                include(build/folder/(folder+".a"),folder+"/"+folder+".a")
            if arg in ["-lvpx","-lopus","-lmp3lame"]:
                name="lib"+arg[2:]+".a"
                include(codec_lib/name,"codec-archives/"+name)
        commands[binary] = local
    script = '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\n'
    for binary,argv in commands.items():
        script += shlex.join(argv) + '\nstrip '+binary+'\n'
    (kit/"relink.sh").write_text(script); (kit/"relink.sh").chmod(0o755)
    archive = out/"ffmpeg-8.1-relink.tar.gz"
    with archive.open("wb") as raw, gzip.GzipFile(fileobj=raw,mode="wb",filename="",mtime=0,compresslevel=6) as zipped, tarfile.open(mode="w",fileobj=zipped) as tar:
        for file in sorted(kit.rglob("*")):
            if file.is_file():
                info=tar.gettarinfo(str(file),arcname="relink/"+file.relative_to(kit).as_posix())
                info.mtime=0;info.uid=info.gid=0;info.uname=info.gname=""
                with file.open("rb") as stream:tar.addfile(info,stream)
    sp.run(["sh","relink.sh"],cwd=kit,check=True)
    checks={}
    for name in commands:
        ref=root/"app/vendor/bin"/name
        checks[name]={"distributed_sha256":digest(ref),"relinked_sha256":digest(kit/name)}
        if checks[name]["distributed_sha256"] != checks[name]["relinked_sha256"]:
            raise ValueError(f"Relink digest differs: {name}, {checks[name]}")
    report={"kit_sha256":digest(archive),"checks":checks,"toolchain":{n:sp.check_output(command,text=True).splitlines()[0] for n, command in (("gcc",["gcc","--version"]),("strip",["strip","--version"]))},"commands":commands}
    (out/"verification.json").write_text(json.dumps(report,indent=2)+"\n")
    print(json.dumps(checks),flush=True)
