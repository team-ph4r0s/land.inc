#!/usr/bin/env bash
set -euo pipefail

resolve_script_dir() {
  local source="${BASH_SOURCE[0]}"
  local dir
  while [ -L "$source" ]; do
    dir="$(cd -P "$(dirname "$source")" && pwd)"
    source="$(readlink "$source")"
    [[ "$source" != /* ]] && source="$dir/$source"
  done
  cd -P "$(dirname "$source")" && pwd
}

pause_and_exit() {
  local code="${1:-1}"
  if [ -t 0 ]; then
    read -r -p "Нажмите Enter, чтобы закрыть окно..." _ || true
  fi
  exit "$code"
}

is_supported_node_bin() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  "$bin" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >/dev/null 2>&1
}

has_supported_node() {
  command -v node >/dev/null 2>&1 || return 1
  is_supported_node_bin "$(command -v node)"
}

prepend_path_dir() {
  local dir="$1"
  if [ -d "$dir" ] && [[ ":${PATH:-}:" != *":${dir}:"* ]]; then
    PATH="${dir}${PATH:+:${PATH}}"
    export PATH
  fi
}

ensure_node_in_path() {
  has_supported_node && return 0

  # macOS Finder launches .command files with a minimal PATH.
  local candidate
  for candidate in \
    "/opt/homebrew/bin" \
    "/usr/local/bin" \
    "${VOLTA_HOME:-$HOME/.volta}/bin" \
    "$HOME/Library/Application Support/fnm/aliases/default/bin" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/fnm/aliases/default/bin" \
    "$HOME/.fnm/aliases/default/bin" \
    "${XDG_DATA_HOME:-$HOME/.local/share}/mise/shims" \
    "${ASDF_DATA_DIR:-$HOME/.asdf}/shims" \
    "$HOME/.nodenv/shims" \
    "$HOME/.local/bin"; do
    if is_supported_node_bin "$candidate/node"; then
      prepend_path_dir "$candidate"
      return 0
    fi
  done

  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$nvm_dir/nvm.sh" ]; then
    set +euo pipefail
    # shellcheck disable=SC1090,SC1091
    . "$nvm_dir/nvm.sh" >/dev/null 2>&1 || true
    set -euo pipefail
  fi

  has_supported_node
}

SCRIPT_DIR="$(resolve_script_dir)"
cd "$SCRIPT_DIR"

if ! ensure_node_in_path; then
  if command -v node >/dev/null 2>&1; then
    CURRENT_VERSION="$(node -v 2>/dev/null || printf 'неизвестна')"
    printf 'Требуется Node.js версии 24 или новее (обнаружена %s).\n' "$CURRENT_VERSION" >&2
  else
    printf 'Node.js не найден. Установите Node.js версии 24 или новее.\n' >&2
  fi
  printf 'Скачайте актуальную версию на https://nodejs.org/\n' >&2
  pause_and_exit 1
fi

if [ ! -d "node_modules" ]; then
  printf 'Зависимости не установлены (папка node_modules отсутствует).\n' >&2
  printf 'Выполните в этой папке команду: npm install --ignore-scripts\n' >&2
  pause_and_exit 1
fi

exec node scripts/dev.mjs --open "$@"
