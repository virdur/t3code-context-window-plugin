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
UNREGISTER=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo-root)
      REPO_ROOT="$2"
      shift 2
      ;;
    --unregister)
      UNREGISTER=1
      shift
      ;;
    *)
      shift
      ;;
  esac
done

CLI_DIR="$HOME/.local/bin"
SHIM_PATH="$CLI_DIR/t3ctx"
PATH_LINE='export PATH="$HOME/.local/bin:$PATH" # t3ctx plugin CLI'

remove_path_line() {
  local rc_file="$1"
  if [ ! -f "$rc_file" ]; then
    return 0
  fi
  if grep -F '# t3ctx plugin CLI' "$rc_file" >/dev/null 2>&1; then
    local tmp_file="${rc_file}.t3ctx.tmp.$$"
    grep -vF '# t3ctx plugin CLI' "$rc_file" > "$tmp_file" || true
    mv "$tmp_file" "$rc_file"
  fi
}

ensure_path_line() {
  local rc_file="$1"
  if [ -f "$rc_file" ] && grep -F '# t3ctx plugin CLI' "$rc_file" >/dev/null 2>&1; then
    return 0
  fi
  if [ -f "$rc_file" ] && grep -E 'HOME/\.local/bin|~\/\.local\/bin' "$rc_file" >/dev/null 2>&1; then
    return 0
  fi
  printf '\n%s\n' "$PATH_LINE" >> "$rc_file"
}

if [ "$UNREGISTER" -eq 1 ]; then
  rm -f "$SHIM_PATH"
  remove_path_line "$HOME/.zshrc"
  remove_path_line "$HOME/.bash_profile"
  remove_path_line "$HOME/.bashrc"
  printf 'Removed global t3ctx command (%s).\n' "$SHIM_PATH"
  exit 0
fi

mkdir -p "$CLI_DIR"

cat > "$SHIM_PATH" <<EOF
#!/usr/bin/env bash
exec "${REPO_ROOT}/scripts/t3ctx.sh" "\$@"
EOF
chmod +x "$SHIM_PATH"
chmod +x "$REPO_ROOT/scripts/t3ctx.sh" "$REPO_ROOT/scripts/register-cli.sh" 2>/dev/null || true

# Always ensure ~/.zshrc has ~/.local/bin on macOS (default shell since Catalina)
if [ "$(uname -s)" = "Darwin" ] || [ -f "$HOME/.zshrc" ]; then
  ensure_path_line "$HOME/.zshrc"
fi
if [ -f "$HOME/.bash_profile" ]; then
  ensure_path_line "$HOME/.bash_profile"
fi
if [ -f "$HOME/.bashrc" ]; then
  ensure_path_line "$HOME/.bashrc"
fi

printf "Global 't3ctx' command ready at %s (points to: %s).\n" "$SHIM_PATH" "$REPO_ROOT"
