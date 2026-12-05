#!/bin/sh
# Explicit installation from a reviewed Node.js checkout.
set -eu
skill=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
repo=$(CDPATH= cd -- "$skill/../.." && pwd -P)
cd "$repo"
node --input-type=module -e 'import {DatabaseSync} from "node:sqlite";new DatabaseSync(":memory:").close();import fs from "node:fs";const p=JSON.parse(fs.readFileSync("package.json"));if(p.webhelmEngine!=="node")throw Error("Expected Node.js checkout")'
npm ci --ignore-scripts --omit=dev --no-audit --no-fund
node "$repo/bin/webhelm.mjs" setup
stable="$HOME/.local/share/webhelm/runtime-current/bin/webhelm.mjs"
bin="$HOME/.local/bin"
mkdir -p "$bin"
if [ ! -e "$bin/webhelm" ] && [ ! -L "$bin/webhelm" ]; then
  ln -s "$stable" "$bin/webhelm"
else
  echo "Existing CLI preserved; inspect its path before changing it."
fi
node "$repo/bin/webhelm.mjs" status
