#!/usr/bin/env bash
# Build command used by `dist` (see packaging/dist.toml). Builds the Node SEA
# daemon and both Rust clients, then places the three binaries in the package
# directory (packaging/), which is where dist looks for generic-build binaries.
# Run from any directory; builds natively for the host platform.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/packaging"
cd "$root"

version="$(node -p "require('./package.json').version")"
export HELM_VERSION="$version"

npm ci
npm --workspace=@tillr/shared run build
npm run build:daemon-bin

cargo build --release --locked --manifest-path desktop/Cargo.toml
cargo build --release --locked --manifest-path tui/Cargo.toml

install -m755 desktop/target/release/helm "$out/helm"
install -m755 tui/target/release/lazyhelm "$out/lazyhelm"
install -m755 packages/daemon/dist-bin/helm-daemon "$out/helm-daemon"
