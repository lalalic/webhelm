#!/bin/sh
# Agent-facing one-command installation. No npm or Rust toolchain required.
set -eu
skill=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
sh "$skill/scripts/install-global-cli.sh"
WEBHELM_SOURCE_MODE=0 "$skill/bin/webhelm" setup
"$HOME/.local/bin/webhelm" status
