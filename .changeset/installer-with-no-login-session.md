---
"@mark1russell7/service": patch
---

An install on Linux in a shell with no login session finishes when the linger of the user is on. `installService` reads the file of systemd-logind for the linger, and starts `loginctl enable-linger` only when the linger is off. The problem of a failed command on Linux names the command that repairs it.
