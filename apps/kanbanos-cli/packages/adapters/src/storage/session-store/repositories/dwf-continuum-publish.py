#!/usr/bin/env python3
"""JetStream publisher for the KanbanOS dwf continuum adapter (Wave 6).

Usage: dwf-continuum-publish.py <subject> <json-file>

Connects to the Texas plane JetStream (CONTINUUM_NATS_URL, default
tls://127.0.0.1:4422). The auth token is extracted at runtime from the
nats-server config's authorization block (/etc/omega-plane-nats/nats-server.conf)
or from the file named by CONTINUUM_NATS_TOKEN_FILE; it is never printed.
Prints the publish ack.
"""
import asyncio
import ipaddress
import os
import re
import stat
import sys
from pathlib import Path
from urllib.parse import urlparse

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "tls://127.0.0.1:4422")


def _validated_nats_url(url: str) -> str:
    # The plane token is presented to this URL: refuse every non-loopback
    # host before any credential is read, so an env-influenced URL cannot
    # harvest the token at an attacker-controlled server.
    parsed = urlparse(url)
    if parsed.scheme != "tls":
        # Plaintext nats:// presents the token in CONNECT to whatever
        # local process binds the loopback port while the real server is
        # down; loopback alone is no server authentication. TLS only.
        raise RuntimeError(f"CONTINUUM_NATS_URL scheme must be tls: {url!r}")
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


def _validated_bytes(raw: str, label: str, max_bytes: int = 65536, allow_system_owner: bool = False) -> bytes:
    # Open once with O_NOFOLLOW and validate/read from the fd: no
    # check-then-reopen TOCTOU window for token/conf/payload files.
    if not Path(raw).is_absolute():
        raise RuntimeError(f"{label} path must be absolute: {raw!r}")
    fd = os.open(raw, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"{label} path is not a regular file: {raw!r}")
        # Payloads must be owned by the euid. System token/conf files
        # (allow_system_owner) are commonly owned by a dedicated service
        # user or root (e.g. /etc/omega-plane-nats/), not the publisher's
        # euid, so ownership is not required there — but no
        # group/world-writable file is ever accepted: a writable file
        # could be replaced to harvest/redirect the presented token.
        if hasattr(os, "geteuid") and st.st_uid != os.geteuid() and not allow_system_owner:
            raise RuntimeError(f"{label} file is not owned by the current user: {raw!r}")
        if stat.S_IMODE(st.st_mode) & 0o022:
            raise RuntimeError(f"{label} file is group/world writable: {raw!r}")
        if st.st_size > max_bytes:
            raise RuntimeError(f"{label} file too large: {raw!r}")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError(f"{label} file too large: {raw!r}")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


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
        return _validated_bytes(token_file, "CONTINUUM_NATS_TOKEN_FILE", allow_system_owner=True).decode().strip()
    conf_raw = os.environ.get("CONTINUUM_NATS_CONF", "/etc/omega-plane-nats/nats-server.conf")
    block = _authorization_block(_validated_bytes(conf_raw, "CONTINUUM_NATS_CONF", allow_system_owner=True).decode())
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
    _token = r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*"
    if not re.fullmatch(rf"continuum\.machine\.{_token}/{_token}", subject):
        raise RuntimeError(f"invalid subject: {subject!r}")
    data = _validated_bytes(raw_path, "payload", 1048576)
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
