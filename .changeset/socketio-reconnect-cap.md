---
"@mark1russell7/machines": patch
---

The timer `reconnect` of `SOCKETIO_CLIENT` holds its jitter below the cap. The backoff of socket.io-client applies `reconnectionDelayMax` after the jitter. Thus a wait at the defaults is never longer than 5 s, and the fifth wait has no random part. Before, the bounds of that wait were -3 s and 13 s.
