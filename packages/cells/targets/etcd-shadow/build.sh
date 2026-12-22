#!/usr/bin/env bash
# Builds the two programs of the agreement test of Shadow (SYS-89) into /tmp/etcd-shadow, on Ubuntu 24.04.
# The runner has Rust and a Go that gets the toolchain of GOTOOLCHAIN. Shadow goes into ~/.local, its default.
set -euo pipefail
ETCD_TAG=v3.6.15
SHADOW_TAG=v3.3.0
SHADOW_COMMIT=5a05740bad995b6dbb90b8a16effecf59eceee09
# etcd v3.6.15 names Go 1.26.8 in its file .go-version
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT=/tmp/etcd-shadow
WORK="$(mktemp -d)"
mkdir -p "$OUT"

# Shadow puts its library into a program with LD_PRELOAD. Thus the program must be dynamic, and Go needs cgo for that.
git clone --quiet --depth 1 --branch "$ETCD_TAG" https://github.com/etcd-io/etcd.git "$WORK/etcd"
LISTENER="$WORK/etcd/client/pkg/transport/keepalive_listener.go"
# Shadow does not have the socket option of the keep-alive period. The example of Shadow removes the same call.
# Both arms use this binary, thus the change is not a difference between them.
python3 - "$LISTENER" <<'PATCH'
import sys
path = sys.argv[1]
source = open(path).read()
call = '''	if err := kac.SetKeepAlivePeriod(30 * time.Second); err != nil {
		return nil, fmt.Errorf("SetKeepAlivePeriod failed, %w", err)
	}
'''
if source.count(call) != 1:
    raise SystemExit("keepalive_listener.go does not have the call that this script removes")
open(path, "w").write(source.replace(call, "").replace('	"time"\n', ""))
PATCH
(cd "$WORK/etcd/server" && GOTOOLCHAIN=go1.26.8 CGO_ENABLED=1 go build -trimpath -o "$OUT/etcd" .)
if file "$OUT/etcd" | grep -q "statically linked"; then
  echo "::error::etcd is static, thus Shadow cannot operate it"
  exit 1
fi
cp "$HERE/leases.py" "$OUT/leases.py"

git clone --quiet --depth 1 --branch "$SHADOW_TAG" https://github.com/shadow/shadow.git "$WORK/shadow"
test "$(git -C "$WORK/shadow" rev-parse HEAD)" = "$SHADOW_COMMIT" || { echo "::error::the tag $SHADOW_TAG moved"; exit 1; }
(cd "$WORK/shadow" && ./setup build --clean && ./setup install)
