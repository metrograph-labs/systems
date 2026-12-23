---
"@mark1russell7/harness": patch
---

The VM tier tests the parts of a host in three more guests: the virtual function of a NIC, a store that two hosts share, and the failover of a host. `VM_HOST_FAULTS` names the new faults of the gate, `VmHostCase` is the type of its new cases, and `VmHost` is the record of the parts.
