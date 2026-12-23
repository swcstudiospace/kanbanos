#!/usr/bin/env python3
"""JetStream publisher for the KanbanOS dwf continuum adapter (Wave 6).

Usage: dwf-continuum-publish.py <subject> <json-file>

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

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")
CONF = Path(os.environ.get("CONTINUUM_NATS_CONF", "/etc/omega-plane-nats/nats-server.conf"))


def _authorization_block(text: str) -> str:
    m = re.search(r"authorization\s*\{", text)
    if not m:
        return text
    start = m.end()
    depth = 1
    in_str = False
    escaped = False
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start:i]
    return text[start:]


def extract_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if token_file:
        return Path(token_file).read_text().strip()
    block = _authorization_block(CONF.read_text())
    m = re.search(r'token\s*:\s*"([^"]+)"', block)
    if m:
        return m.group(1)
    m = re.search(r"token\s*:\s*([^\s,}]+)", block)
    if not m:
        raise RuntimeError("no token found in nats-server.conf authorization block")
    return m.group(1).rstrip(".,;")


async def main() -> None:
    subject, path = sys.argv[1], sys.argv[2]
    data = Path(path).read_bytes()
    import nats

    connect_opts = {"max_reconnect_attempts": 2, "connect_timeout": 10}
    connect_opts["token"] = extract_token()
    nc = await nats.connect(NATS_URL, **connect_opts)
    js = nc.jetstream()
    ack = await js.publish(subject, data)
    print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    await nc.close()


if __name__ == "__main__":
    asyncio.run(main())
