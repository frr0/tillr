#!/usr/bin/env bash
# Build command used by `dist` via scripts/dist-build.mjs (see packaging/dist.toml). Builds the Node SEA
# daemon and both Rust clients, then places the four binaries in the package
# directory (packaging/), which is where dist looks for generic-build binaries.
# Run from any directory; builds natively for the host platform.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/packaging"
cd "$root"

version="$(node -p "require('./package.json').version")"
export TILLR_VERSION="$version"

npm ci
npm --workspace=@tillr/shared run build
npm run build:daemon-bin

# dist exports CC/CXX/CFLAGS/LDFLAGS for generic builds (CC=cl.exe on Windows without the
# VS developer environment), which breaks cc-rs (e.g. ring). Let cargo/cc-rs pick the
# toolchain itself, as in regular CI builds.
unset CC CXX CFLAGS CXXFLAGS CPPFLAGS LDFLAGS

cargo build --release --locked --manifest-path desktop/Cargo.toml
cargo build --release --locked --manifest-path tui/Cargo.toml

# Windows binaries carry an .exe suffix (dist expects the same in packaging/).
exe=""
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) exe=".exe" ;; esac

install -m755 "desktop/target/release/tillr$exe" "$out/tillr$exe"
install -m755 "tui/target/release/lazytillr$exe" "$out/lazytillr$exe"
install -m755 "desktop/target/release/tillr-pty$exe" "$out/tillr-pty$exe"
install -m755 "packages/daemon/dist-bin/tillr-daemon$exe" "$out/tillr-daemon$exe"
