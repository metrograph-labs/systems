#!/bin/sh
# The services of a local network that a lab starts and stops:
#
#   service.sh dhcp ADDRESS ROUTER|none SECONDS   a DHCP server with one address, on eth0
#   service.sh notices                            a false router: notices with the preference "high"
#   service.sh stop dhcp|notices                  the service stops. The false router then sends its last
#                                                 notice, with a lifetime of 0
#   service.sh lease DEVICE                       a new start of the interface: a request for a lease
#   service.sh await on|off                       the wait for the default route of a router notice
set -eu
RUN=/run/harness
mkdir -p "$RUN"

# a stopped service can be a zombie for an instant: its state tells that it stopped
alive() {
  [ -r "/proc/$1/stat" ] && ! grep -q ') Z ' "/proc/$1/stat"
}

stop() {
  [ -s "$RUN/$1.pid" ] || return 0
  pid=$(cat "$RUN/$1.pid")
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 50); do
    if ! alive "$pid"; then
      rm -f "$RUN/$1.pid"
      return 0
    fi
    sleep 0.1
  done
  echo "the service $1 did not stop in 5 s" >&2
  return 1
}

case "$1" in
dhcp)
  stop dhcp
  # each server starts with no lease: a lease of the server before it can have a different router
  rm -f "$RUN/leases"
  # option 3 with no value sends no router. Without the option, dnsmasq gives its own address
  if [ "$3" = none ]; then router="option:router"; else router="option:router,$3"; fi
  dnsmasq --conf-file=/dev/null --port=0 --user=root --interface=eth0 --dhcp-authoritative --no-ping \
    --dhcp-range="$2,$2,$4" --dhcp-option="$router" --dhcp-leasefile="$RUN/leases" \
    --pid-file="$RUN/dhcp.pid" --log-facility="$RUN/dhcp.log" --log-dhcp
  ;;
notices)
  stop notices
  cat >"$RUN/radvd.conf" <<'CONF'
interface eth0 {
  AdvSendAdvert on;
  MinRtrAdvInterval 3;
  MaxRtrAdvInterval 4;
  AdvDefaultPreference high;
  AdvDefaultLifetime 600;
};
CONF
  radvd --config="$RUN/radvd.conf" --pidfile="$RUN/notices.pid" --logmethod=logfile --logfile="$RUN/notices.log"
  ;;
stop)
  stop "$2"
  ;;
lease)
  # -n: no lease after the last request is an exit, and the interface then has no address
  ip -4 addr flush dev "$2"
  udhcpc -i "$2" -n -q -t 3 -T 1 -A 1 -s /opt/services/lease.sh 2>&1 || true
  ;;
await)
  for _ in $(seq 100); do
    if ip -6 route show default proto ra | grep -q .; then state=on; else state=off; fi
    if [ "$state" = "$2" ]; then exit 0; fi
    sleep 0.1
  done
  echo "the default route of a router notice is not $2 after 10 s" >&2
  exit 1
  ;;
*)
  echo "service.sh: no service $1" >&2
  exit 2
  ;;
esac
