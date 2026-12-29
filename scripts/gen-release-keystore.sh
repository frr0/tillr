#!/usr/bin/env bash
# Generates the Android release signing keystore (one-time setup) and prints
# the `gh secret set` commands to store it in the GitHub Environment `release`.
set -euo pipefail

dir="${TILLR_KEYSTORE_DIR:-${HELM_KEYSTORE_DIR:-$HOME/.config/tillr-release}}"
ks="$dir/tillr-release.jks"
alias_name="tillr-release"
repo="${TILLR_REPO:-${HELM_REPO:-tillr-dev/tillr}}"

command -v keytool >/dev/null || { echo "keytool not found (install a JDK)" >&2; exit 1; }
if [ -e "$ks" ]; then
  echo "Refusing to overwrite existing keystore: $ks" >&2
  exit 1
fi

mkdir -p "$dir"
chmod 700 "$dir"

# keytool prompts for the passwords itself (never echoed, never stored here).
echo "keytool will ask for a keystore password, a key password and the certificate fields."
(umask 077 && keytool -genkeypair -v \
  -keystore "$ks" -alias "$alias_name" \
  -keyalg RSA -keysize 4096 -validity 10000)
chmod 600 "$ks"

cat <<MSG

Keystore created: $ks

Store it as secrets of the GitHub Environment 'release' (each command prompts
for the value, or reads it from stdin):

  base64 < "$ks" | tr -d "\\n" | gh secret set ANDROID_KEYSTORE_BASE64 --env release -R "$repo"
  gh secret set ANDROID_KEYSTORE_PASSWORD --env release -R "$repo"
  gh secret set ANDROID_KEY_PASSWORD --env release -R "$repo"
  printf %s "$alias_name" | gh secret set ANDROID_KEY_ALIAS --env release -R "$repo"

IMPORTANT: back up $ks and both passwords in a password manager now.
Losing them means users must uninstall the app to update it.
MSG
