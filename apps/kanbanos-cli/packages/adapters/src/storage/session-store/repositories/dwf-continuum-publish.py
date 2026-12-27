#!/usr/bin/env python3
"""JetStream publisher for the KanbanOS dwf continuum adapter (Wave 6).

Usage: dwf-continuum-publish.py <subject> <json-file> [<msg-id>]

Connects to the Texas plane JetStream (CONTINUUM_NATS_URL, default
nats://127.0.0.1:4422). The auth token is extracted at runtime from the
nats-server config's authorization block (/etc/omega-plane-nats/nats-server.conf)
or from the file named by CONTINUUM_NATS_TOKEN_FILE; it is never printed.
Prints the publish ack.
"""
import asyncio
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")
CONF = Path("/etc/omega-plane-nats/nats-server.conf")


def extract_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if token_file:
        return Path(token_file).read_text().strip()
    if urlsplit(NATS_URL).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise RuntimeError("set CONTINUUM_NATS_TOKEN_FILE for a non-loopback server: this host's token stays here")
    text = CONF.read_text()
    m = re.search(r"authorization\s*\{(.*?)\n\}", text, re.S)
    block = m.group(1) if m else text
    m = re.search(r'token\s*:\s*"([^"]+)"', block) or re.search(r"token\s*:\s*(\S+)", block)
    if not m:
        raise RuntimeError("no token found in nats-server.conf authorization block")
    return m.group(1)


async def main() -> None:
    subject, path = sys.argv[1], sys.argv[2]
    # Nats-Msg-Id lets JetStream drop a retried publish inside its duplicate window.
    headers = {"Nats-Msg-Id": sys.argv[3]} if len(sys.argv) > 3 else None
    data = Path(path).read_bytes()
    import nats

    connect_opts = {"max_reconnect_attempts": 2, "connect_timeout": 10}
    connect_opts["token"] = extract_token()
    nc = await nats.connect(NATS_URL, **connect_opts)
    js = nc.jetstream()
    ack = await js.publish(subject, data, headers=headers)
    print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    await nc.close()


if __name__ == "__main__":
    asyncio.run(main())
