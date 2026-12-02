#!/usr/bin/env bash
set -euo pipefail

fixture=$(realpath -m "${1:?output MP4 path required}")
test ! -e "$fixture"
mkdir -p "$(dirname "$fixture")"
ffmpeg -hide_banner -loglevel error -nostdin -n \
  -f lavfi -i 'testsrc2=size=1280x720:rate=30:duration=36' \
  -f lavfi -i 'sine=frequency=768:sample_rate=48000:duration=36' \
  -vf "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf:text='%{n}':fontsize=84:fontcolor=white:box=1:boxcolor=black:boxborderw=10:x=(w-tw)/2:y=(h-th)/2" \
  -c:v libx264 -preset ultrafast -crf 25 -threads:v 2 -g 60 -pix_fmt yuv420p \
  -c:a aac -b:a 128k -movflags +faststart -map_metadata -1 "$fixture"
sha256sum "$fixture"
ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,r_frame_rate:format=duration,size \
  -of json "$fixture"
