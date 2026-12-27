#!/usr/bin/env python3
"""JetStream publisher for the Ultrathink continuum adapter (Wave 3).

Usage: continuum-publish.py <subject> <json-file>

Connects to the Texas plane JetStream (CONTINUUM_NATS_URL, default
nats://127.0.0.1:4422). The auth token is read from the file named by
CONTINUUM_NATS_TOKEN_FILE and is never printed.
Prints the publish ack.
"""
import asyncio
import os
import sys
from pathlib import Path

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")

def read_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if not token_file:
        raise RuntimeError("CONTINUUM_NATS_TOKEN_FILE is not set")
    return Path(token_file).read_text().strip()


async def main() -> None:
    subject, path = sys.argv[1], sys.argv[2]
    data = Path(path).read_bytes()
    import nats

    connect_opts = {"max_reconnect_attempts": 2, "connect_timeout": 10}
    connect_opts["token"] = read_token()
    nc = await nats.connect(NATS_URL, **connect_opts)
    js = nc.jetstream()
    ack = await js.publish(subject, data)
    print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    await nc.close()


if __name__ == "__main__":
    asyncio.run(main())
