#!/usr/bin/env bash
# Assembles an ad-hoc signed Tillr.app (desktop client + daemon) and zips it.
# macOS only (needs sips, iconutil, codesign, ditto).
#
# Usage: scripts/macos-app.sh <tillr-bin> <tillr-daemon-bin> <version> <arch> [out-dir]
#   version  e.g. 0.2.0 (no leading "v")
#   arch     arm64 | x86_64 (only used in the zip name)
# Output: <out-dir>/Tillr-<version>-<arch>.app.zip (out-dir defaults to the current directory)
set -euo pipefail

if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
  echo "usage: $0 <tillr-bin> <tillr-daemon-bin> <version> <arch> [out-dir]" >&2
  exit 2
fi
tillr_bin="$1"
daemon_bin="$2"
version="${3#v}"
arch="$4"
out_dir="${5:-$PWD}"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
icon_png="$root/desktop/assets/tillr-icon-512.png"
bundle_id="dev.tillr.desktop"

for f in "$tillr_bin" "$daemon_bin" "$icon_png"; do
  [ -f "$f" ] || { echo "missing file: $f" >&2; exit 1; }
done
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
  echo "invalid version: $version" >&2
  exit 1
fi

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

app="$work/Tillr.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
install -m755 "$tillr_bin" "$app/Contents/MacOS/tillr"
install -m755 "$daemon_bin" "$app/Contents/MacOS/tillr-daemon"

# Icon: build an .icns from the 512px brand icon (the 1024px slot is upscaled).
iconset="$work/tillr.iconset"
mkdir -p "$iconset"
for s in 16 32 128 256 512; do
  sips -z "$s" "$s" "$icon_png" --out "$iconset/icon_${s}x${s}.png" >/dev/null
  sips -z "$((s * 2))" "$((s * 2))" "$icon_png" --out "$iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$app/Contents/Resources/tillr.icns"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>tillr</string>
  <key>CFBundleIdentifier</key><string>${bundle_id}</string>
  <key>CFBundleName</key><string>Tillr</string>
  <key>CFBundleDisplayName</key><string>Tillr</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>tillr</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist" >/dev/null

# Ad-hoc signature (no Developer ID, not notarized): sign nested binaries first.
codesign --force -s - "$app/Contents/MacOS/tillr-daemon"
codesign --force -s - "$app/Contents/MacOS/tillr"
codesign --force -s - "$app"
codesign --verify --strict "$app"

zip="$out_dir/Tillr-${version}-${arch}.app.zip"
rm -f "$zip"
ditto -c -k --keepParent "$app" "$zip"
echo "$zip"
