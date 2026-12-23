#!/usr/bin/env bash
# Regenerates tillr app icons (desktop PNGs, Android mipmaps and splash screens)
# from the H monogram geometry. Requires rsvg-convert and magick.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RES="$ROOT/packages/mobile/android/app/src/main/res"
ASSETS="$ROOT/desktop/assets"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BAR="#706F6B"
ACCENT="#D97757"
BG_FLAT="#171715"

# Monogram paths in the 108x108 adaptive-icon viewport (same as ic_launcher_foreground.xml).
MARK="<path d=\"M37,33 L42,33 A3,3 0 0,1 45,36 L45,72 A3,3 0 0,1 42,75 L37,75 A3,3 0 0,1 34,72 L34,36 A3,3 0 0,1 37,33 Z\" fill=\"$BAR\"/>
<path d=\"M66,33 L71,33 A3,3 0 0,1 74,36 L74,72 A3,3 0 0,1 71,75 L66,75 A3,3 0 0,1 63,72 L63,36 A3,3 0 0,1 66,33 Z\" fill=\"$BAR\"/>
<path d=\"M43,49.5 L65,49.5 A2.5,2.5 0 0,1 67.5,52 L67.5,56 A2.5,2.5 0 0,1 65,58.5 L43,58.5 A2.5,2.5 0 0,1 40.5,56 L40.5,52 A2.5,2.5 0 0,1 43,49.5 Z\" fill=\"$ACCENT\"/>"
GRAD='<defs><linearGradient id="bg" x1="16" y1="10" x2="92" y2="98" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#282623"/><stop offset="1" stop-color="#111110"/></linearGradient></defs>'

# Square icon (rounded), cropped to the 72dp safe zone.
cat > "$TMP/square.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="512" height="512">$GRAD
<rect x="18" y="18" width="72" height="72" rx="16" fill="url(#bg)"/>$MARK</svg>
SVG
# Round icon.
cat > "$TMP/round.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="512" height="512">$GRAD
<circle cx="54" cy="54" r="36" fill="url(#bg)"/>$MARK</svg>
SVG
# Adaptive foreground: transparent, full 108 viewport.
cat > "$TMP/fg.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" width="432" height="432">$MARK</svg>
SVG

render() { # svg size out
  rsvg-convert -w "$2" -h "$2" "$1" -o "$3"
}

render "$TMP/square.svg" 256 "$ASSETS/helm-icon-256.png"
render "$TMP/square.svg" 512 "$ASSETS/helm-icon-512.png"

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
  magick -size "${2}x${3}" "xc:$BG_FLAT" "$TMP/splash-icon.png" -gravity center -composite \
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
