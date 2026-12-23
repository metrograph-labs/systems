---
"@mark1russell7/harness": patch
---

The judge of a driver cell finds the end of file when the client closes its socket before the FIN of its peer comes.
A peer such as Pgpool-II sends an error message and then its FIN, and a fast client closes in between.
The run gave "never fired" for such an end. A close of the client with no message from the peer is still not an end of file.
