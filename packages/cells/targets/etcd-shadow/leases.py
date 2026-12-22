"""The client of the agreement test of Shadow (SYS-89): when does a lease of etcd end?

leases.py URL COUNT

It grants COUNT leases one after the other, through the JSON gateway of etcd. Each lease asks for a
TTL of 1 s, writes one key, and then the client reads the key each 10 ms until it is gone. The same
file and the same etcd operate on the kernel of the runner and on Shadow. Each line is JSON:

- ready: etcd answered the first request.
- lease: `ttl` is the TTL of the grant in s, `request` is the time of the grant in ms, and `end` is
  the time from the reply of the grant to the first read with no key, in ms.
- done: the count of the leases.

The start of each lease moves through the period of the expiry loop of etcd (500 ms) in fixed steps,
thus the client has no random number.
"""

import base64
import http.client
import json
import sys
import time
from urllib.parse import urlsplit

POLL = 0.010
STEP_MS = 137
LOOP_MS = 500

address = urlsplit(sys.argv[1])
count = int(sys.argv[2])


def emit(ev, **fields):
    print(json.dumps({"ev": ev, **fields}), flush=True)


def connect():
    """Each program starts etcd and this client together, thus the first requests can fail."""
    for _ in range(600):
        connection = http.client.HTTPConnection(address.hostname, address.port, timeout=10)
        try:
            connection.request("GET", "/health")
            if json.loads(connection.getresponse().read()).get("health") == "true":
                return connection
        except (OSError, ValueError, http.client.HTTPException):
            pass
        connection.close()
        time.sleep(0.1)
    raise SystemExit("etcd is not healthy after 600 tries")


connection = connect()


def call(path, body):
    connection.request("POST", path, json.dumps(body), {"content-type": "application/json"})
    response = connection.getresponse()
    text = response.read()
    if response.status != 200:
        raise SystemExit(f"{path} gave {response.status}: {text!r}")
    return json.loads(text)


emit("ready")
for i in range(count):
    time.sleep((i * STEP_MS % LOOP_MS) / 1000)
    key = base64.b64encode(f"lease-{i}".encode()).decode()
    asked = time.monotonic()
    lease = call("/v3/lease/grant", {"TTL": 1})
    granted = time.monotonic()
    call("/v3/kv/put", {"key": key, "value": key, "lease": lease["ID"]})
    while call("/v3/kv/range", {"key": key, "count_only": True}).get("count", "0") != "0":
        time.sleep(POLL)
    emit("lease", i=i, ttl=int(lease["TTL"]), request=round((granted - asked) * 1000, 3), end=round((time.monotonic() - granted) * 1000, 3))
emit("done", count=count)
