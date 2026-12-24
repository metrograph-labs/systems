---
"@mark1russell7/harness": patch
---

A guest that is not ready in time writes the state of its boot to its console, and the error tells if its ssh replies. The guest of Proxmox VE finds the name of its NIC, because udev changes `eth0` to `ens3`. Before this change, the guest waited for `eth0` and had no network.
