# @mark1russell7/machines

## 0.4.18

### Patch Changes

- bfd91a2: The timer `reconnect` of `SOCKETIO_CLIENT` holds its jitter below the cap. The backoff of socket.io-client applies `reconnectionDelayMax` after the jitter. Thus a wait at the defaults is never longer than 5 s, and the fifth wait has no random part. Before, the bounds of that wait were -3 s and 13 s.
- Updated dependencies [d54a451]
- Updated dependencies [9251d33]
  - @mark1russell7/quantity@0.9.0
  - @mark1russell7/algebra@0.9.29

## 0.4.17

### Patch Changes

- Updated dependencies [bcaef7e]
  - @mark1russell7/quantity@0.8.0
  - @mark1russell7/algebra@0.9.27

## 0.4.16

### Patch Changes

- Updated dependencies [74e05e8]
  - @mark1russell7/quantity@0.7.0
  - @mark1russell7/algebra@0.9.26

## 0.4.15

### Patch Changes

- d82632a: The MongoDB client image has the driver 7.9.0 in place of 7.7.0, which has a critical advisory. The load program gives its limit to the server with `maxTimeMS` and ends its own try with a signal, because the option `timeoutMS` has no effect since the driver 7.8.0. The document `mongodb-node` cites 7.9.0, and its timers and defaults do not change. PATCH: a dependency update with no change of the public API.
- d82632a: The Socket.IO documents cite engine.io 6.6.13, socket.io-adapter 2.5.9 and ws 8.23.0, the versions of the image that the cells measure. The machines, their timers and their defaults do not change. PATCH: only the cited versions and lines move.

## 0.4.14

### Patch Changes

- 97f9e0f: `DHCP_CLIENT` (`dhcp-client`) is one DHCPv4 client of RFC 2131 and its lease: the renewal at T1, the request to each server at T2, the end of the lease, and the wait before each retransmission. A new document is a feature, thus the version is a PATCH before 1.0.0.
- Updated dependencies [5382d53]
  - @mark1russell7/algebra@0.9.21

## 0.4.13

### Patch Changes

- 00a015e: The new document `connect-node-session` describes the HTTP/2 session manager of `@connectrpc/connect-node` 2.3.2. It has the connect, the open streams, the check of a session, the three timers and the abort. It also has the steps of two faults of the abort.
- 00a015e: The document `grpc-js` has three more steps of the client: a cancel of the call in flight, a close of the client, and a transport that is ready with no call. The replay of real connections of grpc-js 1.14.7 found them.
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
- Updated dependencies [bce9c87]
  - @mark1russell7/algebra@0.9.20

## 0.4.12

### Patch Changes

- e28ef1d: The Socket.IO documents have the purge of the adapter that removes the offset before the restore.
- Updated dependencies [e28ef1d]
- Updated dependencies [1945091]
- Updated dependencies [e28ef1d]
- Updated dependencies [e28ef1d]
- Updated dependencies [5852519]
- Updated dependencies [250ce04]
- Updated dependencies [250ce04]
  - @mark1russell7/algebra@0.9.19
  - @mark1russell7/quantity@0.6.0
