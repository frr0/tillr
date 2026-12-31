#!/usr/bin/env bash
# Regenerates tillr app icons (desktop PNGs, browser extension PNGs, Android
# mipmaps and splash screens) from the wordmark geometry. Requires rsvg-convert and magick.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RES="$ROOT/packages/mobile/android/app/src/main/res"
ASSETS="$ROOT/desktop/assets"
EXT_ICONS="$ROOT/packages/extension/public/icons"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BAR="#706F6B"
ACCENT="#E5C07B"
BG="#07080a" # bg-base in DESIGN.md; keep in sync with tillr-icon.svg and values/ic_launcher_background.xml

# Wordmark (260x160 grid scaled to 56 wide, centred; inside the 66% safe zone) in the 108x108 adaptive-icon viewport (same as ic_launcher_foreground.xml).
MARK="<g transform=\"translate(26 36.77) scale(0.21538)\">
<rect x=\"0\" y=\"0\" width=\"100\" height=\"22\" fill=\"$ACCENT\"/>
<rect x=\"40\" y=\"46\" width=\"20\" height=\"114\" fill=\"$BAR\"/>
<rect x=\"80\" y=\"46\" width=\"20\" height=\"114\" fill=\"$BAR\"/>
<rect x=\"120\" y=\"0\" width=\"20\" height=\"160\" fill=\"$BAR\"/>
<rect x=\"160\" y=\"0\" width=\"20\" height=\"160\" fill=\"$BAR\"/>
<rect x=\"200\" y=\"46\" width=\"20\" height=\"114\" fill=\"$BAR\"/>
<rect x=\"200\" y=\"46\" width=\"60\" height=\"22\" fill=\"$BAR\"/></g>"

# Square icon (rounded), cropped to the 72dp safe zone.
cat > "$TMP/square.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="512" height="512">
<rect x="18" y="18" width="72" height="72" rx="16" fill="$BG"/>$MARK</svg>
SVG
# Round icon.
cat > "$TMP/round.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="512" height="512">
<circle cx="54" cy="54" r="36" fill="$BG"/>$MARK</svg>
SVG
# Adaptive foreground: transparent, full 108 viewport.
cat > "$TMP/fg.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" width="432" height="432">$MARK</svg>
SVG

render() { # svg size out
  rsvg-convert -w "$2" -h "$2" "$1" -o "$3"
}

render "$TMP/square.svg" 256 "$ASSETS/tillr-icon-256.png"
render "$TMP/square.svg" 512 "$ASSETS/tillr-icon-512.png"

for size in 16 32 48 128; do
  render "$TMP/square.svg" "$size" "$EXT_ICONS/icon-$size.png"
done

declare -A LAUNCHER=([mdpi]=48 [hdpi]=72 [xhdpi]=96 [xxhdpi]=144 [xxxhdpi]=192)
declare -A FOREGROUND=([mdpi]=108 [hdpi]=162 [xhdpi]=216 [xxhdpi]=324 [xxxhdpi]=432)
for d in "${!LAUNCHER[@]}"; do
  render "$TMP/square.svg" "${LAUNCHER[$d]}" "$RES/mipmap-$d/ic_launcher.png"
  render "$TMP/round.svg" "${LAUNCHER[$d]}" "$RES/mipmap-$d/ic_launcher_round.png"
  render "$TMP/fg.svg" "${FOREGROUND[$d]}" "$RES/mipmap-$d/ic_launcher_foreground.png"
done

# Splash screens: flat dark background with the icon centred at 1/4 of the short side.
splash() { # dir width height
  local short=$(( $2 < $3 ? $2 : $3 ))
  local icon=$(( short / 4 ))
  render "$TMP/square.svg" "$icon" "$TMP/splash-icon.png"
  magick -size "${2}x${3}" "xc:$BG" "$TMP/splash-icon.png" -gravity center -composite \
    -define png:color-type=2 "$RES/$1/splash.png"
}
splash drawable 480 320
splash drawable-land-mdpi 480 320
splash drawable-land-hdpi 800 480
splash drawable-land-xhdpi 1280 720
splash drawable-land-xxhdpi 1600 960
splash drawable-land-xxxhdpi 1920 1280
splash drawable-port-mdpi 320 480
splash drawable-port-hdpi 480 800
splash drawable-port-xhdpi 720 1280
splash drawable-port-xxhdpi 960 1600
splash drawable-port-xxxhdpi 1280 1920

echo "Icons regenerated."
