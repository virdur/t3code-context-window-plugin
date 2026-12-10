#!/usr/bin/env bash
set -euo pipefail

resolve_script_dir() {
  local src="$1"
  while [ -L "$src" ]; do
    local dir
    dir="$(cd -P "$(dirname "$src")" >/dev/null 2>&1 && pwd)"
    src="$(readlink "$src")"
    case "$src" in
      /*) ;;
      *) src="$dir/$src" ;;
    esac
  done
  cd -P "$(dirname "$src")" >/dev/null 2>&1 && pwd
}

SCRIPT_DIR="$(resolve_script_dir "${BASH_SOURCE[0]}")"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

show_usage() {
  cat <<EOF

T3 Code Context Window Plugin CLI (t3ctx)
Plugin folder: ${REPO_ROOT}

Commands (work from any folder):
  t3ctx status      Check installation status
  t3ctx install     Quit T3 Code and install the plugin
  t3ctx reapply     Quit T3 Code and re-apply after a T3 Code update
  t3ctx update      Pull latest plugin updates and re-apply
  t3ctx uninstall   Quit T3 Code and cleanly restore original app.asar
  t3ctx dry-run     Run safe verification on a temp copy (no changes)
  t3ctx path        Print the plugin folder path

Options:
  --no-stop         Do not automatically quit T3 Code
  --no-codesign     Skip macOS ad-hoc codesign after patching
  --remove-cli      (with uninstall) Also remove global t3ctx from PATH
  --asar PATH       Override target app.asar / server.asar path

EOF
}

require_node() {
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
}

stop_t3_code() {
  if [ "$(uname -s)" = "Darwin" ]; then
    if pgrep -f 'T3 Code.*\.app/Contents/MacOS/' >/dev/null 2>&1; then
      echo 'Stopping T3 Code...'
      osascript -e 'tell application "T3 Code (Beta)" to quit' >/dev/null 2>&1 || true
      osascript -e 'tell application "T3 Code" to quit' >/dev/null 2>&1 || true
      osascript -e 'tell application "T3 Code (Alpha)" to quit' >/dev/null 2>&1 || true
      sleep 2
      if pgrep -f 'T3 Code.*\.app/Contents/MacOS/' >/dev/null 2>&1; then
        pkill -f 'T3 Code.*\.app/Contents/MacOS/' >/dev/null 2>&1 || true
        sleep 1
      fi
    fi
  else
    if pgrep -f 'T3 Code|t3code' >/dev/null 2>&1; then
      echo 'Stopping T3 Code...'
      pkill -f 'T3 Code|t3code' >/dev/null 2>&1 || true
      sleep 2
    fi
  fi
}

resolve_target_asar() {
  local explicit_asar="$1"
  if [ -n "$explicit_asar" ]; then
    printf '%s\n' "$explicit_asar"
    return 0
  fi
  "$NODE_BIN" --input-type=module -e 'import { pathToFileURL } from "node:url"; const mod = await import(pathToFileURL(process.argv[1]).href); console.log(mod.resolveDefaultServerAsarPath());' "$REPO_ROOT/scripts/patcher.mjs"
}

run_patcher() {
  local subcmd="$1"
  shift
  local target_asar="$1"
  shift

  local target_dir
  target_dir="$(dirname "$target_asar")"

  if [ "$subcmd" = "status" ] || [ "$subcmd" = "dry-run" ]; then
    "$NODE_BIN" "$REPO_ROOT/scripts/patcher.mjs" "$subcmd" "$@"
    return $?
  fi

  if [ -d "$target_dir" ] && [ ! -w "$target_dir" ]; then
    echo "Elevated permissions required to modify ${target_asar} (prompting via sudo)..."
    sudo "$NODE_BIN" "$REPO_ROOT/scripts/patcher.mjs" "$subcmd" "$@"
    return $?
  fi

  "$NODE_BIN" "$REPO_ROOT/scripts/patcher.mjs" "$subcmd" "$@"
}

update_plugin_repo() {
  if [ -d "$REPO_ROOT/.git" ] && command -v git >/dev/null 2>&1; then
    echo 'Updating plugin via git pull...'
    git -C "$REPO_ROOT" pull --ff-only
    return 0
  fi

  echo 'Downloading latest plugin archive from GitHub...'
  local tmp_root
  tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/t3ctx-update.XXXXXX")"
  local status=0
  (
    set -euo pipefail
    tar_path="$tmp_root/repo.tar.gz"
    curl -fsSL 'https://github.com/virdur/t3code-context-window-plugin/archive/refs/heads/main.tar.gz' -o "$tar_path"
    tar -xzf "$tar_path" -C "$tmp_root"
    inner="$(find "$tmp_root" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    if [ -z "$inner" ]; then
      echo 'Downloaded archive did not contain a root folder.' >&2
      exit 1
    fi
    cp -R "$inner/." "$REPO_ROOT/"
  ) || status=$?
  rm -rf "$tmp_root"
  return "$status"
}

CMD_RAW="${1:-help}"
if [ "$#" -gt 0 ]; then
  shift
fi
CMD="$(printf '%s' "$CMD_RAW" | tr '[:upper:]' '[:lower:]')"

NO_STOP=0
FORCE=0
NO_CODESIGN=0
REMOVE_CLI=0
NO_REGISTER_CLI=0
ASAR_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-stop)
      NO_STOP=1
      shift
      ;;
    --stop-t3|-StopT3)
      NO_STOP=0
      shift
      ;;
    --force|-Force)
      FORCE=1
      shift
      ;;
    --no-codesign)
      NO_CODESIGN=1
      shift
      ;;
    --remove-cli|-RemoveCli)
      REMOVE_CLI=1
      shift
      ;;
    --no-register-cli)
      NO_REGISTER_CLI=1
      shift
      ;;
    --asar)
      ASAR_PATH="$2"
      shift 2
      ;;
    -h|--help)
      show_usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      show_usage
      exit 1
      ;;
  esac
done

case "$CMD" in
  path)
    printf '%s\n' "$REPO_ROOT"
    exit 0
    ;;
  help|-h|--help)
    show_usage
    exit 0
    ;;
esac

require_node

EXTRA_ARGS=(--plugin-root "$REPO_ROOT")
if [ -n "$ASAR_PATH" ]; then
  EXTRA_ARGS+=(--asar "$ASAR_PATH")
fi
if [ "$FORCE" -eq 1 ]; then
  EXTRA_ARGS+=(--force)
fi
if [ "$NO_CODESIGN" -eq 1 ]; then
  EXTRA_ARGS+=(--no-codesign)
fi

case "$CMD" in
  status)
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    run_patcher status "$TARGET_ASAR" "${EXTRA_ARGS[@]}"
    ;;
  install)
    if [ "$NO_STOP" -eq 0 ]; then
      stop_t3_code
    fi
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    run_patcher install "$TARGET_ASAR" "${EXTRA_ARGS[@]}"
    if [ "$NO_REGISTER_CLI" -eq 0 ] && [ -z "$ASAR_PATH" ]; then
      bash "$REPO_ROOT/scripts/register-cli.sh" --repo-root "$REPO_ROOT"
    fi
    ;;
  reapply)
    if [ "$NO_STOP" -eq 0 ]; then
      stop_t3_code
    fi
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    run_patcher reapply "$TARGET_ASAR" "${EXTRA_ARGS[@]}"
    if [ "$NO_REGISTER_CLI" -eq 0 ] && [ -z "$ASAR_PATH" ]; then
      bash "$REPO_ROOT/scripts/register-cli.sh" --repo-root "$REPO_ROOT"
    fi
    ;;
  update)
    update_plugin_repo
    if [ "$NO_STOP" -eq 0 ]; then
      stop_t3_code
    fi
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    run_patcher reapply "$TARGET_ASAR" "${EXTRA_ARGS[@]}"
    if [ "$NO_REGISTER_CLI" -eq 0 ] && [ -z "$ASAR_PATH" ]; then
      bash "$REPO_ROOT/scripts/register-cli.sh" --repo-root "$REPO_ROOT"
    fi
    ;;
  uninstall)
    if [ "$NO_STOP" -eq 0 ]; then
      stop_t3_code
    fi
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    UNINSTALL_ARGS=()
    if [ -n "$ASAR_PATH" ]; then
      UNINSTALL_ARGS+=(--asar "$ASAR_PATH")
    fi
    if [ "$NO_CODESIGN" -eq 1 ]; then
      UNINSTALL_ARGS+=(--no-codesign)
    fi
    run_patcher uninstall "$TARGET_ASAR" "${UNINSTALL_ARGS[@]}"
    if [ "$REMOVE_CLI" -eq 1 ] && [ -z "$ASAR_PATH" ]; then
      bash "$REPO_ROOT/scripts/register-cli.sh" --unregister
    fi
    ;;
  dry-run)
    TARGET_ASAR="$(resolve_target_asar "$ASAR_PATH")"
    run_patcher dry-run "$TARGET_ASAR" "${EXTRA_ARGS[@]}"
    ;;
  *)
    echo "Unknown command: $CMD_RAW" >&2
    show_usage
    exit 1
    ;;
esac
