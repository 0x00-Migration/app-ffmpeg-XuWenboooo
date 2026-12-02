#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(realpath -m "${1:?new build directory required}")
if [[ -e "$work" ]]; then echo "Choose a new build directory" >&2; exit 2; fi
mkdir -p "$work"
version=8.1
archive="$here/sources/ffmpeg-8.1.tar.xz"
printf '%s  %s\n' b072aed6871998cce9b36e7774033105ca29e33632be5b6347f3206898e0756a "$archive" | sha256sum -c -
library_dir=$(cc -print-multiarch)
mkdir -p "$work/static/lib/pkgconfig"
for component in vpx opus libmp3lame; do
  library_name=$component
  if [[ "$component" == libmp3lame ]]; then library_name=mp3lame; fi
  ln -sfn "/usr/lib/$library_dir/lib$library_name.a" "$work/static/lib/lib$library_name.a"
done
for component in vpx opus; do
  sed "s#^libdir=.*#libdir=$work/static/lib#" "/usr/lib/$library_dir/pkgconfig/$component.pc" > "$work/static/lib/pkgconfig/$component.pc"
done
export PKG_CONFIG_PATH="$work/static/lib/pkgconfig"
tar -xf "$archive" -C "$work"
mkdir -p "$work/ffmpeg-build-$version"
cd "$work/ffmpeg-build-$version"

flags=(
  --disable-autodetect --disable-network --disable-doc --disable-debug
  --disable-gpl --disable-version3 --disable-nonfree
  --disable-ffplay --disable-avdevice --disable-everything
  --enable-ffmpeg --enable-ffprobe --enable-static --disable-shared
  --enable-libvpx --enable-libopus --enable-libmp3lame
  --pkg-config-flags=--static "--extra-ldflags=-L$work/static/lib"
  --enable-protocol=file,pipe
  --enable-demuxer=mov,matroska,aac,wav,mp3
  --enable-muxer=webm,mp3,wav,null,mp4,adts
  --enable-decoder=h264,aac,vp9,opus,pcm_s16le,mp3
  --enable-encoder=libvpx_vp9,libopus,libmp3lame,pcm_s16le,aac,wrapped_avframe
  --enable-parser=h264,aac,vp9,opus,mpegaudio
  --enable-filter=buffer,buffersink,abuffer,abuffersink,format,aformat,scale,aresample,null,anull,trim,atrim,setpts,asetpts,transpose,hflip,vflip,scdet,loudnorm
)

"$work/ffmpeg-$version/configure" "${flags[@]}"
make -j "${JOBS:-4}" ffmpeg ffprobe
mkdir "$work/bin"
for cli in ffmpeg ffprobe; do install -m755 "$cli" "$work/bin/$cli"; strip "$work/bin/$cli"; "$work/bin/$cli" -version | head -n1; done
sha256sum "$work/bin/ffmpeg" "$work/bin/ffprobe"
