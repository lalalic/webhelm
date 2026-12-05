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
version=v22.23.5
archive="node-$version-$os-$arch.tar.xz"
hash=$(awk -v name="$archive" '$2==name {print $1}' "$root/scripts/rust-bundle/node-release.sha256")
[ "${#hash}" -eq 64 ] || { echo "Missing pinned Node checksum" >&2; exit 1; }
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 180 "https://nodejs.org/dist/$version/$archive" -o "$tmp/$archive"
if command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$tmp/$archive" | awk '{print $1}')
else
    actual=$(sha256sum "$tmp/$archive" | awk '{print $1}')
fi
[ "$actual" = "$hash" ] || { echo "Node archive SHA-256 mismatch" >&2; exit 1; }
tar -xJf "$tmp/$archive" -C "$tmp"
node_root="$tmp/node-$version-$os-$arch"
stage="$tmp/bundle"
mkdir -p "$stage/bin"
cp "$node_root/bin/node" "$stage/bin/node"
cp "$node_root/LICENSE" "$stage/NODE-LICENSE"
cp "$root/package.json" "$root/package-lock.json" "$root/README.md" "$root/PRIVACY.md" "$stage/"
cp -R "$root/runtime" "$stage/runtime"
cp "$root/bin/webhelm.mjs" "$stage/bin/webhelm.mjs"
cp "$root/scripts/rust-bundle/webhelm" "$root/scripts/rust-bundle/webhelm-dev-daemon" "$stage/bin/"
chmod 755 "$stage/bin/node" "$stage/bin/webhelm" "$stage/bin/webhelm-dev-daemon"
cd "$stage"
PATH="$stage/bin:$PATH" "$stage/bin/node" "$node_root/lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev --ignore-scripts --no-audit --no-fund
# Build for the host only; do not claim cross-target or older OS compatibility.
rm -rf -- "$stage/node_modules/.bin"
cd "$root"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/target}"
case "$CARGO_TARGET_DIR" in /*) ;; *) CARGO_TARGET_DIR="$root/$CARGO_TARGET_DIR";; esac
cargo build --release --locked --bin webhelm-rust-dev
cp "$CARGO_TARGET_DIR/release/webhelm-rust-dev" "$stage/bin/"
chmod 755 "$stage/bin/webhelm-rust-dev"
"$stage/bin/node" --input-type=module -e "import {DatabaseSync} from 'node:sqlite';import vm from 'node:vm';const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE test (id INTEGER)');db.close();if(vm.runInNewContext('6*7')!==42)process.exit(1)"
printf '{"implementation":"rust-development","node":"%s","platform":"%s","arch":"%s","node_archive_sha256":"%s"}\n' "$version" "$os" "$arch" "$hash" > "$stage/bundle-manifest.json"
"$stage/bin/node" "$root/scripts/rust-release.mjs" seal "$stage"
[ ! -e "$out" ] && [ ! -L "$out" ] || { echo "Output appeared during build" >&2; exit 1; }
mv "$stage" "$out"
printf '%s\n' "$out"
