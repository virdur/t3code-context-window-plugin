#!/usr/bin/env bash
set -euo pipefail

echo ''
echo '=== T3 Code Context Window Plugin Installer (macOS / Linux) ==='

# 1. Check Node.js >= 22.5
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  echo 'Node.js 22.5+ is required, but "node" was not found in PATH.' >&2
  echo 'Install Node.js via Homebrew ("brew install node") or https://nodejs.org/' >&2
  exit 1
fi

if ! "$NODE_BIN" -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>22||(maj===22&&min>=5)?0:1)'; then
  echo "Node.js $("$NODE_BIN" -v) found, but 22.5+ is required (for built-in node:sqlite)." >&2
  echo 'Upgrade Node.js via Homebrew ("brew install node") or https://nodejs.org/' >&2
  exit 1
fi

# 2. Download or update plugin into ~/.t3code-context-window-plugin (or T3CTX_HOME)
TARGET_DIR="${T3CTX_HOME:-$HOME/.t3code-context-window-plugin}"
REPO_URL='https://github.com/virdur/t3code-context-window-plugin.git'
TAR_URL='https://github.com/virdur/t3code-context-window-plugin/archive/refs/heads/main.tar.gz'

if [ -d "$TARGET_DIR/.git" ] && command -v git >/dev/null 2>&1; then
  echo "Updating existing plugin checkout at ${TARGET_DIR}..."
  git -C "$TARGET_DIR" pull --ff-only
elif [ ! -d "$TARGET_DIR" ] && command -v git >/dev/null 2>&1; then
  echo "Cloning plugin into ${TARGET_DIR}..."
  git clone "$REPO_URL" "$TARGET_DIR"
else
  echo "Downloading plugin archive into ${TARGET_DIR}..."
  TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/t3ctx-bootstrap.XXXXXX")"
  trap 'rm -rf "$TMP_ROOT"' EXIT
  TAR_PATH="$TMP_ROOT/repo.tar.gz"
  curl -fsSL "$TAR_URL" -o "$TAR_PATH"
  tar -xzf "$TAR_PATH" -C "$TMP_ROOT"
  INNER_DIR="$(find "$TMP_ROOT" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$INNER_DIR" ]; then
    echo 'Downloaded archive did not contain a root folder.' >&2
    exit 1
  fi
  mkdir -p "$TARGET_DIR"
  cp -R "$INNER_DIR/." "$TARGET_DIR/"
fi

chmod +x \
  "$TARGET_DIR/install.sh" \
  "$TARGET_DIR/reapply.sh" \
  "$TARGET_DIR/uninstall.sh" \
  "$TARGET_DIR/status.sh" \
  "$TARGET_DIR/scripts/t3ctx.sh" \
  "$TARGET_DIR/scripts/register-cli.sh" \
  "$TARGET_DIR/scripts/bootstrap.sh" 2>/dev/null || true

# 3. Register global t3ctx command in ~/.local/bin + shell rc
bash "$TARGET_DIR/scripts/register-cli.sh" --repo-root "$TARGET_DIR"
export PATH="$HOME/.local/bin:$PATH"

# 4. Install or reapply into T3 Code
if [ "${T3CTX_SKIP_INSTALL:-0}" != "1" ]; then
  echo 'Patching T3 Code (quitting running instance if needed)...'
  bash "$TARGET_DIR/scripts/t3ctx.sh" reapply --no-register-cli
fi

echo ''
echo 'Done! Reopen T3 Code to see the Context Window indicator.'
echo 'Global commands now work from ANY terminal (open a new tab or run "source ~/.zshrc"):'
echo '  t3ctx status      - check plugin status'
echo '  t3ctx reapply     - re-apply after a T3 Code update'
echo '  t3ctx update      - update plugin from GitHub & re-apply'
echo '  t3ctx uninstall   - cleanly restore T3 Code'
echo ''
