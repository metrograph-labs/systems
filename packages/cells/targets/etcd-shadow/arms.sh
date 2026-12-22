#!/usr/bin/env bash
# Operates the three arms of the agreement test of Shadow, and writes their lines into the folder $1.
#   linux.jsonl     etcd and the client on the kernel of the runner
#   shadow-a.jsonl  the same two files on Shadow
#   shadow-b.jsonl  the same run again, with the same seed
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT=/tmp/etcd-shadow
RECORDS="$1"
mkdir -p "$RECORDS"

DATA="$(mktemp -d)"
"$OUT/etcd" --name server --data-dir "$DATA" --listen-client-urls http://127.0.0.1:2379 --advertise-client-urls http://127.0.0.1:2379 > "$RECORDS/linux-etcd.log" 2>&1 &
ETCD=$!
trap 'kill "$ETCD" 2>/dev/null || true' EXIT
python3 "$OUT/leases.py" http://127.0.0.1:2379 60 > "$RECORDS/linux.jsonl"
kill "$ETCD"
wait "$ETCD" || true

for run in a b; do
  FOLDER="$(mktemp -d)/data"
  "$HOME/.local/bin/shadow" --data-directory "$FOLDER" "$HERE/shadow.yaml" > "$RECORDS/shadow-$run.log"
  cat "$FOLDER"/hosts/client/python3.*.stdout > "$RECORDS/shadow-$run.jsonl"
done
