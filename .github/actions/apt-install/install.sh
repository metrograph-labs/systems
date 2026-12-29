#!/usr/bin/env bash
# The script of the action apt-install. It reads PACKAGES, UPDATE, TRIES, WAIT and LIMIT from the environment.
# Each command of apt-get has a time limit: a command that hangs counts as a failure, thus the next try starts.
set -uo pipefail
read -r -a packages <<< "$PACKAGES"

# The limit applies as root, because the signal must reach apt-get and its child programs.
limited() { sudo timeout -k 10 "$LIMIT" "$@"; }

try=1
while true; do
  if { [ "$UPDATE" != true ] || limited apt-get update -qq; } && limited apt-get install -y -qq "${packages[@]}"; then
    exit 0
  else
    code=$?
  fi
  reason="failed with exit code $code"
  if [ "$code" -eq 124 ] || [ "$code" -eq 137 ]; then reason="passed its limit of $LIMIT s"; fi
  if [ "$try" -ge "$TRIES" ]; then
    echo "::error title=Apt install::the install of $PACKAGES $reason, and this was try $try of $TRIES"
    exit 1
  fi
  echo "::warning title=Apt install::the install of $PACKAGES $reason (try $try of $TRIES), thus the action waits $WAIT s"
  # A stopped install can leave a package that is not configured.
  limited dpkg --configure -a || true
  sleep "$WAIT"
  try=$((try + 1))
done
