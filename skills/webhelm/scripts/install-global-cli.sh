#!/bin/sh
# Install a stable link to the Skill; Core is installed separately from GitHub Releases.
set -eu
script=$0
while [ -L "$script" ]; do
  parent=$(CDPATH= cd -- "$(dirname -- "$script")" && pwd -P)
  linked=$(readlink "$script")
  case "$linked" in /*) script="$linked" ;; *) script="$parent/$linked" ;; esac
done
skill=$(CDPATH= cd -- "$(dirname -- "$script")/.." && pwd -P)
source="$skill/bin/webhelm"
bin="$HOME/.local/bin"
cli="$bin/webhelm"
node -e 'new (require("node:sqlite").DatabaseSync)(":memory:").close()' 2>/dev/null || { echo 'WebHelm requires Node.js with working node:sqlite' >&2; exit 4; }
test -f "$skill/SKILL.md" && test -x "$source" || { echo 'Invalid WebHelm Skill directory' >&2; exit 2; }
mkdir -p "$bin"
if [ -L "$cli" ]; then
  old=$(readlink "$cli")
  case "$old" in "$source"|"$HOME/.local/share/webhelm/managed-cli") :;;
    "$HOME/.agents/skills/webhelm/bin/webhelm"|"$HOME/.local/share/uv/tools/browser-workspace/bin/webhelm")
      rm "$cli"; ln -s "$source" "$cli";;
    *) echo "Refusing to replace foreign WebHelm symlink: $old" >&2; exit 3;;
  esac
elif [ -e "$cli" ]; then
  echo "Refusing to replace an unmanaged CLI at $cli" >&2; exit 3
else
  ln -s "$source" "$cli"
fi
printf 'Global WebHelm CLI: %s -> %s\n' "$cli" "$source"
