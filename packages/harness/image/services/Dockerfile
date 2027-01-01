# The services image of the harness: the servers and the readers of a local network, for the faults of a
# host (host-faults.ts). It has a DHCP and DNS server (dnsmasq), a sender of router notices (radvd), an access
# point (hostapd) with its client (wpa_supplicant), and the plain tools that read a fault from inside a client:
# ip, arping, ping, dig, iw and date. It also holds the library of a false clock for one process (clock.c).
#
# lab.ts stages the build context: this folder, under harness/image/services. The base is pinned by digest.
FROM alpine:3.23@sha256:865b95f46d98cf867a156fe4a135ad3fe50d2056aa3f25ed31662dff6da4eb62 AS build
RUN apk add --no-cache gcc musl-dev linux-headers
COPY harness/image/services/clock.c /src/clock.c
# no libc in the link: one file then loads in a process of glibc and in a process of musl
RUN gcc -O2 -Wall -Wextra -Werror -fPIC -shared -nostdlib -fno-stack-protector -o /src/clock.so /src/clock.c

FROM alpine:3.23@sha256:865b95f46d98cf867a156fe4a135ad3fe50d2056aa3f25ed31662dff6da4eb62
# util-linux-misc has the unshare that makes a time namespace (the second way of a false clock), and nsenter
RUN apk add --no-cache dnsmasq radvd bind-tools iputils-arping iputils-ping iproute2 util-linux-misc hostapd wpa_supplicant iw
COPY --from=build /src/clock.so /opt/services/clock.so
COPY harness/image/services/lease.sh harness/image/services/radvd.conf /opt/services/
RUN chmod +x /opt/services/lease.sh && mkdir /run/harness
# the shell collects each daemon that stops: with sleep as PID 1, a stopped daemon stays as a zombie
CMD ["/bin/sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait $!; done"]
