#!/usr/bin/env bash
set -euo pipefail

if [[ "${APEX_LINUX_DEPS_ASKPASS:-}" == "1" ]]; then
  if command -v zenity >/dev/null 2>&1 && [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]]; then
    exec zenity --password --title="sudo authentication"
  fi
  if command -v systemd-ask-password >/dev/null 2>&1; then
    exec systemd-ask-password "sudo password:"
  fi
  printf 'Set SUDO_ASKPASS to a password-prompt program, or install zenity.\n' >&2
  exit 1
fi

if [[ "$(uname -s)" != "Linux" ]] || ! command -v apt-get >/dev/null 2>&1; then
  printf 'This script requires an apt-based Linux distribution (Ubuntu, Debian or Linux Mint).\n' >&2
  exit 1
fi
if [[ $# -ne 0 ]]; then
  printf 'Usage: %s\n' "$0" >&2
  exit 1
fi

packages=(
  build-essential pkg-config libglib2.0-dev
  xvfb openbox xauth dbus-x11 libsecret-1-0 gvfs
)

if [[ "$EUID" -eq 0 ]]; then
  apt-get update
  apt-get install -y --no-install-recommends "${packages[@]}"
else
  if ! command -v sudo >/dev/null 2>&1; then
    printf 'sudo is required. Install it or run this script as root.\n' >&2
    exit 1
  fi
  if [[ -z "${SUDO_ASKPASS:-}" ]]; then
    export SUDO_ASKPASS
    SUDO_ASKPASS="$(realpath "$0")"
    export APEX_LINUX_DEPS_ASKPASS=1
  fi
  sudo -A apt-get update
  sudo -A apt-get install -y --no-install-recommends "${packages[@]}"
fi

printf 'Linux build and UI test dependencies installed. Run npm ci separately for project dependencies.\n'
