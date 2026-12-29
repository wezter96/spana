#!/bin/sh
# Requires uv, ImageMagick 7 and ffmpeg with libx264. Run from any directory.
set -eu
docs=$(cd "$(dirname "$0")/.." && pwd)
build=/tmp/spana-mechanism-build
asset="$docs/public/assets/spana-mechanism"
uv run "$docs/scripts/render-mechanism.py"
magick "$build/cover.png" -strip -quality 93 "$asset.webp"
cp "$asset.webp" "$docs/../../docs/assets/spana-mechanism.webp"
uv run "$docs/scripts/render-mechanism.py" loop

# Composite straight-alpha frames in RGB before chroma subsampling. Pure white
# is neutral under multiply and pure black under screen.
encode() {
  ffmpeg -y -v error -f lavfi -i "color=c=$1:s=900x900:r=24,format=rgb24" \
    -framerate 24 -i "$build/%04d.png" -frames:v 144 \
    -filter_complex "[0][1]overlay=shortest=1:format=rgb,scale=out_color_matrix=bt709,format=yuv420p" \
    -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
    -an -c:v libx264 -movflags +faststart -threads 8 -preset slow -crf 18 -g 6 "$asset-$2.mp4"
}
encode white light
encode black dark
