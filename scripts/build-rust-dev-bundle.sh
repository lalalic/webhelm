#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
[ "$#" -eq 1 ] || { echo "Usage: $0 NEW_OUTPUT_DIRECTORY" >&2; exit 2; }
case "$1" in /*) out=$1;; *) out="$PWD/$1";; esac
[ ! -e "$out" ] && [ ! -L "$out" ] || { echo "Output must not exist" >&2; exit 2; }
parent=$(CDPATH='' cd -- "$(dirname -- "$out")" && pwd -P)
out="$parent/$(basename -- "$out")"
tmp=$(mktemp -d "$parent/.webhelm-bundle.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' INT TERM HUP
case "$(uname -s)" in Darwin) os=darwin;; Linux) os=linux;; *) echo "Unsupported OS" >&2; exit 2;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64|amd64) arch=x64;; *) echo "Unsupported architecture" >&2; exit 2;; esac
node -e 'new (require("node:sqlite").DatabaseSync)(":memory:").close()'
command -v npm >/dev/null
stage="$tmp/bundle"
mkdir -p "$stage/bin"
cp "$root/package.json" "$root/package-lock.json" "$root/README.md" "$root/PRIVACY.md" "$stage/"
cp -R "$root/runtime" "$stage/runtime"
cp "$root/bin/webhelm.mjs" "$stage/bin/webhelm.mjs"
cp "$root/scripts/rust-bundle/webhelm" "$root/scripts/rust-bundle/webhelm-dev-daemon" "$stage/bin/"
chmod 755 "$stage/bin/webhelm" "$stage/bin/webhelm-dev-daemon"
cd "$stage"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# Build for the host only; do not claim cross-target or older OS compatibility.
rm -rf -- "$stage/node_modules/.bin"
cd "$root"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/target}"
case "$CARGO_TARGET_DIR" in /*) ;; *) CARGO_TARGET_DIR="$root/$CARGO_TARGET_DIR";; esac
cargo build --release --locked --bin webhelm-rust-dev --bin webhelm-cli
cp "$CARGO_TARGET_DIR/release/webhelm-rust-dev" "$CARGO_TARGET_DIR/release/webhelm-cli" "$stage/bin/"
chmod 755 "$stage/bin/webhelm-rust-dev"
printf '{"implementation":"rust-development","node":"device","node_mode":"device","extension_refresh":1,"platform":"%s","arch":"%s"}\n' "$os" "$arch" > "$stage/bundle-manifest.json"
node "$root/scripts/rust-release.mjs" seal "$stage"
[ ! -e "$out" ] && [ ! -L "$out" ] || { echo "Output appeared during build" >&2; exit 1; }
mv "$stage" "$out"
printf '%s\n' "$out"
