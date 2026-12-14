#!/usr/bin/env bash
# Regenerate every derived Muskeg Hub icon and image from the SVG sources in brand/.
#
# Usage: apps/electron/resources/generate-icons.sh   (run from any directory)
#
# Writes:
#   apps/electron/resources/icon.svg, icon.png (1024), icon.icns, icon.ico
#   apps/electron/resources/icon.icon/Assets/icon.svg   (macOS 26 Liquid Glass layer)
#   apps/electron/resources/dmg-background.png, dmg-background@2x.png, dmg-background.tiff
#   apps/webui/src/public/favicon.svg, favicon.ico, apple-touch-icon.png, icon-192.png, icon-512.png
#   docs/images/muskeg-hub-header.png
#
# Requirements (Linux or macOS):
#   - an SVG renderer: rsvg-convert (librsvg), resvg, or Python with cairosvg
#     (set PYTHON=/path/to/python if cairosvg lives in a virtualenv)
#   - ImageMagick 7 (`magick`) or 6 (`convert`)
#   - python3 (standard library only, used to write the .icns file)
#
# Not generated: resources/Assets.car. It can only be compiled on macOS 26 with Xcode 26;
# the script prints the command at the end.

set -euo pipefail

RES="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$RES/../../.." && pwd)"
BRAND="$RES/brand"
WEB="$ROOT/apps/webui/src/public"
DOCS_IMG="$ROOT/docs/images"
PYTHON="${PYTHON:-python3}"

die() { echo "error: $*" >&2; exit 1; }

# --- tools ------------------------------------------------------------------
if command -v magick >/dev/null 2>&1; then IM=(magick)
elif command -v convert >/dev/null 2>&1; then IM=(convert)
else die "ImageMagick not found. Install it (apt install imagemagick, brew install imagemagick)."; fi

if command -v rsvg-convert >/dev/null 2>&1; then RENDERER=rsvg
elif command -v resvg >/dev/null 2>&1; then RENDERER=resvg
elif "$PYTHON" -c 'import cairosvg' >/dev/null 2>&1; then RENDERER=cairosvg
else die "No SVG renderer found. Install one of: rsvg-convert (apt install librsvg2-bin, brew install librsvg), resvg (cargo install resvg), or cairosvg (pip install cairosvg; then set PYTHON to that interpreter)."; fi

"$PYTHON" -c 'import struct' >/dev/null 2>&1 || die "python3 not found (set PYTHON=...)."

# render SRC.svg OUT.png WIDTH HEIGHT
render() {
  case "$RENDERER" in
    rsvg) rsvg-convert -w "$3" -h "$4" -o "$2" "$1" ;;
    resvg) resvg -w "$3" -h "$4" "$1" "$2" ;;
    cairosvg) "$PYTHON" -c 'import sys, cairosvg; cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2], output_width=int(sys.argv[3]), output_height=int(sys.argv[4]))' "$1" "$2" "$3" "$4" ;;
  esac
}

for f in muskeg-hub-mark.svg muskeg-hub-mark-small.svg muskeg-hub-header.svg muskeg-hub-dmg-background.svg; do
  [ -f "$BRAND/$f" ] || die "missing source $BRAND/$f"
done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "Rendering with $RENDERER and ${IM[0]} into $TMP"

MARK="$BRAND/muskeg-hub-mark.svg"
SMALL="$BRAND/muskeg-hub-mark-small.svg"

# Full-bleed tile: the small variant at 48 px and below, the full mark above that.
tile() { # SIZE OUT
  if [ "$1" -le 48 ]; then render "$SMALL" "$2" "$1" "$1"; else render "$MARK" "$2" "$1" "$1"; fi
}

# macOS-grid icon: the tile scaled to 824/1024 of the canvas, centred, with a soft drop shadow.
padded() { # SIZE OUT
  local s=$1 t sig dy
  t=$(( (s * 824 + 512) / 1024 ))
  sig=$(( s / 100 > 0 ? s / 100 : 1 ))
  dy=$(( s / 80 ))
  tile "$t" "$TMP/pad-tile-$s.png"
  "${IM[@]}" -size "${s}x${s}" xc:none \
    \( "$TMP/pad-tile-$s.png" -background black -shadow "35x${sig}+0+0" \) \
    -gravity center -geometry "+0+${dy}" -composite \
    "$TMP/pad-tile-$s.png" -gravity center -geometry +0+0 -composite \
    -strip "PNG32:$2"
}

# --- Electron app icons -----------------------------------------------------
echo "icon.svg"
cp "$MARK" "$RES/icon.svg"

echo "icon.png (1024, macOS grid; also used for Linux packages and the dev dock icon)"
padded 1024 "$RES/icon.png"

echo "icon.icns"
for s in 16 32 64 128 256 512 1024; do padded "$s" "$TMP/icns-$s.png"; done
"$PYTHON" - "$TMP" "$RES/icon.icns" <<'PY'
import struct, sys
tmp, out = sys.argv[1], sys.argv[2]
# OSType -> pixel size; every entry is PNG data (supported since macOS 10.7)
types = [("icp4", 16), ("icp5", 32), ("icp6", 64), ("ic07", 128), ("ic08", 256),
         ("ic09", 512), ("ic10", 1024), ("ic11", 32), ("ic12", 64), ("ic13", 256), ("ic14", 512)]
body = b""
for ostype, size in types:
    data = open(f"{tmp}/icns-{size}.png", "rb").read()
    body += ostype.encode() + struct.pack(">I", len(data) + 8) + data
open(out, "wb").write(b"icns" + struct.pack(">I", len(body) + 8) + body)
PY

# write_ico OUT PNG... -- ICO with PNG-compressed entries (Windows Vista and later)
write_ico() {
  "$PYTHON" - "$@" <<'PY'
import struct, sys
out, pngs = sys.argv[1], sys.argv[2:]
datas = [open(p, "rb").read() for p in pngs]
head = struct.pack("<HHH", 0, 1, len(datas))
offset = 6 + 16 * len(datas)
entries = b""
for d in datas:
    w, h = struct.unpack(">II", d[16:24])  # PNG IHDR width/height
    entries += struct.pack("<BBBBHHII", w % 256, h % 256, 0, 0, 1, 32, len(d), offset)
    offset += len(d)
open(out, "wb").write(head + entries + b"".join(datas))
PY
}

echo "icon.ico (16-256)"
ICO=()
for s in 16 24 32 48 64 128 256; do tile "$s" "$TMP/ico-$s.png"; ICO+=("$TMP/ico-$s.png"); done
write_ico "$RES/icon.ico" "${ICO[@]}"

echo "icon.icon/Assets/icon.svg (Liquid Glass layer: the mark without its tile; icon.json supplies the fill)"
mkdir -p "$RES/icon.icon/Assets"
sed -e '/<rect width="1024" height="1024" fill="#DCE9E0"\/>/d' \
    -e 's/ clip-path="url(#mh-tile)"//' \
    -e '/<clipPath id="mh-tile">/d' -e '/<defs>/d' -e '/<\/defs>/d' \
    "$MARK" > "$RES/icon.icon/Assets/icon.svg"

# --- DMG background (540x380 pt window; 1x at 72 dpi plus 2x at 144 dpi) -----
echo "dmg-background.png, dmg-background@2x.png, dmg-background.tiff"
render "$BRAND/muskeg-hub-dmg-background.svg" "$TMP/dmg1.png" 540 380
render "$BRAND/muskeg-hub-dmg-background.svg" "$TMP/dmg2.png" 1080 760
"${IM[@]}" "$TMP/dmg1.png" -background white -alpha remove -alpha off -strip "PNG24:$RES/dmg-background.png"
"${IM[@]}" "$TMP/dmg2.png" -background white -alpha remove -alpha off -strip "PNG24:$RES/dmg-background@2x.png"
"${IM[@]}" \
  \( "$RES/dmg-background.png" -set units PixelsPerInch -set density 72 \) \
  \( "$RES/dmg-background@2x.png" -set units PixelsPerInch -set density 144 \) \
  -compress None "$RES/dmg-background.tiff"

# --- Web UI -----------------------------------------------------------------
echo "Web UI icons"
cp "$SMALL" "$WEB/favicon.svg"
for s in 16 32 48; do tile "$s" "$TMP/fav-$s.png"; done
write_ico "$WEB/favicon.ico" "$TMP/fav-16.png" "$TMP/fav-32.png" "$TMP/fav-48.png"
tile 192 "$TMP/i192.png"; "${IM[@]}" "$TMP/i192.png" -strip "PNG32:$WEB/icon-192.png"
tile 512 "$TMP/i512.png"; "${IM[@]}" "$TMP/i512.png" -strip "PNG32:$WEB/icon-512.png"
# iOS masks the corners itself and shows transparency as black, so the touch icon is an opaque square.
sed -e 's/ clip-path="url(#mh-tile)"//' "$MARK" > "$TMP/square.svg"
render "$TMP/square.svg" "$TMP/touch.png" 180 180
"${IM[@]}" "$TMP/touch.png" -background '#DCE9E0' -alpha remove -alpha off -strip "PNG24:$WEB/apple-touch-icon.png"

# --- README header ----------------------------------------------------------
echo "docs/images/muskeg-hub-header.png (2x)"
mkdir -p "$DOCS_IMG"
render "$BRAND/muskeg-hub-header.svg" "$TMP/header.png" 2560 800
"${IM[@]}" "$TMP/header.png" -strip "PNG32:$DOCS_IMG/muskeg-hub-header.png"

echo
echo "Done. Regenerated:"
( cd "$ROOT" && ls -l apps/electron/resources/icon.svg apps/electron/resources/icon.png \
    apps/electron/resources/icon.icns apps/electron/resources/icon.ico apps/electron/resources/dmg-background* \
    apps/electron/resources/icon.icon/Assets/icon.svg \
    apps/webui/src/public/favicon.* apps/webui/src/public/apple-touch-icon.png \
    apps/webui/src/public/icon-*.png docs/images/muskeg-hub-header.png )
echo
echo "Not regenerated: resources/Assets.car (macOS 26 Liquid Glass). On macOS 26 with Xcode 26, run from apps/electron:"
echo "  xcrun actool resources/icon.icon --compile resources \\"
echo "    --app-icon AppIcon --minimum-deployment-target 26.0 \\"
echo "    --platform macosx --output-partial-info-plist /dev/null"
