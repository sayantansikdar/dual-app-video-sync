#!/usr/bin/env bash
# Generates the predefined video catalog into public/videos.
#
# Every clip carries a burned-in timecode, a frame counter, a bar that sweeps
# across the frame once per second, and a short beep on every whole second.
# Put two Displays side by side and a sync error is visible (bars/timecodes
# disagree) and audible (beeps flam) long before it shows up as a number.
#
# Encoding choices matter for sync:
#   -g 15 / keyint_min 15  -> a keyframe every 0.5 s, so hard seeks land fast
#   -movflags +faststart   -> moov atom first, so metadata loads in one request
set -euo pipefail

ONLY="${1:-}"
cd "$(dirname "$0")/.."
OUT=public/videos
mkdir -p "$OUT"

MONO=/System/Library/Fonts/SFNSMono.ttf
[ -f "$MONO" ] || MONO=$(fc-match -f '%{file}' monospace)

ENC=(-c:v libx264 -preset medium -crf 32 -maxrate 1500k -bufsize 3000k -pix_fmt yuv420p -g 15 -keyint_min 15 -sc_threshold 0
     -c:a aac -b:a 64k -ac 1 -movflags +faststart)

# Overlay shared by every clip: big timecode, frame number, sweeping sync bar.
overlay() {
  local title="$1"
  echo "drawbox=x=0:y=ih-150:w=iw:h=150:color=black@0.7:t=fill,\
drawtext=fontfile=$MONO:text='%{pts\\:hms}':fontsize=86:fontcolor=white:x=40:y=h-128,\
drawtext=fontfile=$MONO:text='FRAME %{frame_num}':fontsize=34:fontcolor=0xFFB020:x=w-tw-40:y=h-120,\
drawtext=fontfile=$MONO:text='$title':fontsize=28:fontcolor=0xBBBBBB:x=w-tw-40:y=h-68"
}

# 1 kHz beep for 60 ms on every second, 2 kHz on every 10th second.
beeps() {
  local dur="$1"
  echo "sine=f=1000:r=48000:d=$dur[a1];sine=f=2000:r=48000:d=$dur[a2];\
[a1]volume='if(lt(mod(t,1),0.06),0.35,0)':eval=frame[b1];\
[a2]volume='if(lt(mod(t,10),0.06),0.35,0)':eval=frame[b2];\
[b1][b2]amix=inputs=2:normalize=0[a]"
}

sweep() { echo "color=c=0xE5484D:s=10x570:r=30[bar];[base][bar]overlay=x='mod(t,1)*(W-10)':y=0:shortest=1"; }

make() {
  local id="$1" dur="$2" src="$3" title="$4"
  # ./make-videos.sh fractal-zoom  -> regenerate just that clip
  if [ -n "${ONLY:-}" ] && [ "$ONLY" != "$id" ]; then return; fi
  echo "==> $id ($dur s)"
  ffmpeg -y -hide_banner -loglevel error \
    -filter_complex "$src,$(overlay "$title")[base];$(sweep)[v];$(beeps "$dur")" \
    -map "[v]" -map "[a]" -t "$dur" "${ENC[@]}" "$OUT/$id.mp4"
  ffmpeg -y -hide_banner -loglevel error -ss 2.5 -i "$OUT/$id.mp4" -frames:v 1 -vf scale=320:-2 -q:v 4 "$OUT/$id.jpg"
}

make sync-pattern 60 "testsrc2=s=1280x720:r=30:d=60" "SYNC PATTERN"
make color-bars   40 "smptehdbars=s=1280x720:r=30:d=40" "SMPTE BARS"
make fractal-zoom 45 "mandelbrot=s=640x360:r=30:maxiter=256:end_pts=1350:end_scale=0.004,trim=duration=45,scale=1280:720:flags=bicubic" "FRACTAL ZOOM"

for f in "$OUT"/*.mp4; do
  printf '%s\t%s ms\t%s\n' "$(basename "$f")" \
    "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f" | awk '{printf "%d", $1*1000}')" \
    "$(du -h "$f" | cut -f1)"
done
