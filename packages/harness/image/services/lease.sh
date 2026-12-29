#!/bin/sh
# The lease script of udhcpc: it puts a lease on the interface, and nothing else. Thus the routes of the
# client are the routes that the lease gives. The script of the distribution also writes /etc/resolv.conf.
#
# udhcpc gives $1 (deconfig, bound, renew or nak) and the options of the lease as variables: interface, ip,
# mask (the length of the prefix), router and dns.
case "$1" in
deconfig)
  ip link set "$interface" up
  ip -4 addr flush dev "$interface"
  ;;
bound | renew)
  ip -4 addr replace "$ip/$mask" dev "$interface"
  # shellcheck disable=SC2154,SC2086 # udhcpc sets the variables, and router can be a list
  set -- $router
  if [ -n "$1" ]; then ip -4 route replace default via "$1" dev "$interface"; fi
  echo "lease ip=$ip router=${1:-none} dns=${dns:-none}"
  ;;
esac
