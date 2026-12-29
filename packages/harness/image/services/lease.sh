#!/bin/sh
# The script of udhcpc: it prints the event and the options of a lease, and changes nothing. host-services.ts puts the lease on the interface.
echo "lease $1 ip=${ip:-none} mask=${mask:-none} router=${router:-none} dns=${dns:-none}"
