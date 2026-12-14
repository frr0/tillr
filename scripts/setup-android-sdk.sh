#!/usr/bin/env bash
set -euo pipefail

SDK_ROOT="${ANDROID_HOME:-$HOME/Android/Sdk}"
CMDLINE_DIR="$SDK_ROOT/cmdline-tools/latest"

if [ -x "$CMDLINE_DIR/bin/sdkmanager" ]; then
  echo "Android SDK already configured at $SDK_ROOT"
else
  echo "Installing lightweight Android Command-Line Tools to $SDK_ROOT..."
  mkdir -p "$SDK_ROOT/cmdline-tools"
  TMP_ZIP="$(mktemp /tmp/cmdline-tools-XXXXXX.zip)"
  curl -fSL "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip" -o "$TMP_ZIP"
  TMP_EXTRACT="$(mktemp -d /tmp/cmdline-extract-XXXXXX)"
  unzip -q "$TMP_ZIP" -d "$TMP_EXTRACT"
  rm -rf "$CMDLINE_DIR"
  mv "$TMP_EXTRACT/cmdline-tools" "$CMDLINE_DIR"
  rm -rf "$TMP_ZIP" "$TMP_EXTRACT"
fi

export ANDROID_HOME="$SDK_ROOT"
export ANDROID_SDK_ROOT="$SDK_ROOT"
export PATH="$CMDLINE_DIR/bin:$SDK_ROOT/platform-tools:$PATH"

yes | sdkmanager --licenses >/dev/null || true
sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"

echo "Android SDK ready at $SDK_ROOT"
echo "Export in your shell: export ANDROID_HOME=\"$SDK_ROOT\""
