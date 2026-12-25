---
"@mark1russell7/harness": patch
---

The guest with the SR-IOV card of the VM tier has its NICs on a switch that learns, in the place of the hub of QEMU. A round of the record has the new field `moves` (`VmPortMove`). The gate has the case `host-switch`: the switch learns the port of the standby, and then the port of the new function. The new field `faults` (`VmPortFault`) has the frames that a port of the switch dropped, and the same case fails on them. The new field `link` (`VmNicLink`) and the case `host-link` compare the pause of a new function with its time with no link.
