#!/bin/sh
# Put `shotmark` on PATH and register its skill with the coding agents found on this machine.
# Everything is a symlink back to this checkout, so `git pull` updates all of them.
#
#   scripts/install.sh              install
#   scripts/install.sh --uninstall  remove only the links this script made
#
# SHOTMARK_BIN_DIR overrides where the command goes (default: ~/.local/bin).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN_DIR=${SHOTMARK_BIN_DIR:-"$HOME/.local/bin"}
MODE=${1:-install}

# agent home (must exist) : where that agent looks for skills
AGENTS="
$HOME/.claude:$HOME/.claude/skills
$HOME/.claudesw:$HOME/.claudesw/skills
$HOME/.agents:$HOME/.agents/skills
$HOME/.gemini:$HOME/.gemini/config/skills
"

link() {
  target=$1
  dest=$2
  if [ -L "$dest" ]; then
    if [ "$(readlink "$dest")" = "$target" ]; then
      echo "  ok       $dest"
    else
      echo "  skipped  $dest (a link to $(readlink "$dest"); remove it first if you want this one)"
    fi
  elif [ -e "$dest" ]; then
    echo "  skipped  $dest (exists and is not a link made by this script)"
  else
    mkdir -p "$(dirname "$dest")"
    ln -s "$target" "$dest"
    echo "  linked   $dest -> $target"
  fi
}

unlink_ours() {
  target=$1
  dest=$2
  if [ -L "$dest" ] && [ "$(readlink "$dest")" = "$target" ]; then
    rm "$dest"
    echo "  removed  $dest"
  fi
}

for_each_agent() {
  echo "$AGENTS" | while IFS=: read -r home skills; do
    [ -n "$home" ] || continue
    "$1" "$home" "$skills"
  done
}

install_skill() {
  if [ -d "$1" ]; then link "$ROOT/skill" "$2/shotmark"; fi
}

uninstall_skill() {
  unlink_ours "$ROOT/skill" "$2/shotmark"
}

if [ "$MODE" = "--uninstall" ]; then
  echo "Removing shotmark links"
  unlink_ours "$ROOT/bin/shotmark.mjs" "$BIN_DIR/shotmark"
  for_each_agent uninstall_skill
  exit 0
fi

if [ "$MODE" != "install" ]; then
  echo "usage: scripts/install.sh [--uninstall]" >&2
  exit 2
fi

if [ ! -d "$ROOT/node_modules/@napi-rs/canvas" ]; then
  echo "Installing the one dependency (lifecycle scripts off)"
  (cd "$ROOT" && npm ci --ignore-scripts)
fi

echo "Checking the setup"
node "$ROOT/bin/shotmark.mjs" doctor --build || echo "  (text targets unavailable; coordinates still work)"

echo "Command"
link "$ROOT/bin/shotmark.mjs" "$BIN_DIR/shotmark"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "  note     $BIN_DIR is not on PATH - add it, or set SHOTMARK_BIN_DIR" ;;
esac

echo "Skills (Claude Code, ~/.claudesw, Codex, Antigravity)"
for_each_agent install_skill
