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
import ipaddress
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")


def _validated_nats_url(url: str) -> str:
    # The plane token is presented to this URL: refuse every non-loopback
    # host before any credential is read, so an env-influenced URL cannot
    # harvest the token at an attacker-controlled server.
    parsed = urlparse(url)
    if parsed.scheme not in ("nats", "tls"):
        raise RuntimeError(f"CONTINUUM_NATS_URL scheme must be nats/tls: {url!r}")
    host = (parsed.hostname or "").lower()
    if host == "localhost":
        return url
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        raise RuntimeError(f"CONTINUUM_NATS_URL must name a loopback host: {url!r}")
    return url


def _validated_path(raw: str, label: str, max_bytes: int = 65536) -> Path:
    path = Path(raw)
    if not path.is_absolute():
        raise RuntimeError(f"{label} path must be absolute: {raw!r}")
    path = path.resolve()
    if not path.is_file():
        raise RuntimeError(f"{label} path is not a regular file: {path}")
    if path.stat().st_size > max_bytes:
        raise RuntimeError(f"{label} file too large: {path}")
    return path


def _conf_path() -> Path:
    return _validated_path(
        os.environ.get("CONTINUUM_NATS_CONF", "/etc/omega-plane-nats/nats-server.conf"),
        "CONTINUUM_NATS_CONF",
    )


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
        return _validated_path(token_file, "CONTINUUM_NATS_TOKEN_FILE").read_text().strip()
    block = _authorization_block(_conf_path().read_text())
    # Quoted token first: it may itself contain commas/braces/quotes escapes.
    m = re.search(r'token\s*:\s*"((?:\\.|[^"\\])+)"', block)
    if m:
        return m.group(1).replace('\\"', '"').replace("\\\\", "\\")
    # Unquoted fallback: strip quoted strings first so a `token:` appearing
    # inside some other string value cannot win, then read up to a delimiter.
    scrubbed = re.sub(r'"(?:\\.|[^"\\])*"', '""', block)
    m = re.search(r"token\s*:\s*([^\s,;}{]+)", scrubbed)
    if not m:
        raise RuntimeError("no token found in nats-server.conf authorization block")
    return m.group(1).rstrip(".,;")


async def main() -> None:
    subject, raw_path = sys.argv[1], sys.argv[2]
    # Subjects are continuum.machine.<graph>/<node>: the node id's slash
    # separator is part of the subject, so it must be accepted here.
    if not re.fullmatch(r"[A-Za-z0-9._/-]+", subject):
        raise RuntimeError(f"invalid subject: {subject!r}")
    path = _validated_path(raw_path, "payload", 1048576)
    data = path.read_bytes()
    if len(data) > 1048576:
        raise RuntimeError("payload too large")
    import nats

    connect_opts = {"max_reconnect_attempts": 2, "connect_timeout": 10}
    _validated_nats_url(NATS_URL)
    connect_opts["token"] = extract_token()
    nc = await nats.connect(NATS_URL, **connect_opts)
    js = nc.jetstream()
    ack = await js.publish(subject, data)
    print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    await nc.close()


if __name__ == "__main__":
    asyncio.run(main())
