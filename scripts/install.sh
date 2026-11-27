#!/bin/sh
# Install from a checkout, for working on shotmark itself. Everything is a symlink
# back to this directory, so edits and `git pull` take effect immediately.
# (Just want to use it? `npm install -g github:nhatcvk/shortmark && shotmark setup`.)
#
#   scripts/install.sh [--dir <skills-dir>]...   install
#   scripts/install.sh --uninstall               remove what this script linked
#
# SHOTMARK_BIN_DIR overrides where the command goes (default: ~/.local/bin).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN_DIR=${SHOTMARK_BIN_DIR:-"$HOME/.local/bin"}
DEST="$BIN_DIR/shotmark"

if [ ! -d "$ROOT/node_modules/@napi-rs/canvas" ]; then
  echo "Installing the one dependency (lifecycle scripts off)"
  (cd "$ROOT" && npm ci --ignore-scripts)
fi

if [ "${1:-}" = "--uninstall" ]; then
  if [ -L "$DEST" ] && [ "$(readlink "$DEST")" = "$ROOT/bin/shotmark.mjs" ]; then
    rm "$DEST"
    echo "Command"
    echo "  removed   $DEST"
  fi
  exec node "$ROOT/bin/shotmark.mjs" setup "$@"
fi

echo "Command"
if [ -L "$DEST" ] && [ "$(readlink "$DEST")" = "$ROOT/bin/shotmark.mjs" ]; then
  echo "  ok        $DEST"
elif [ -e "$DEST" ] || [ -L "$DEST" ]; then
  echo "  skipped   $DEST (exists and was not made by this script)"
else
  mkdir -p "$BIN_DIR"
  ln -s "$ROOT/bin/shotmark.mjs" "$DEST"
  echo "  linked    $DEST -> $ROOT/bin/shotmark.mjs"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "  note      $BIN_DIR is not on PATH - add it, or set SHOTMARK_BIN_DIR" ;;
esac

exec node "$ROOT/bin/shotmark.mjs" setup --link "$@"
