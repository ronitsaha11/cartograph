"""Opens a session with a `cartograph-serve` started by a check."""

import json
import re
import urllib.request

LINK = re.compile(r"http://127\.0\.0\.1:(\d+)/#link=([0-9a-f]+)")


def redeem(port, code):
    """The session token for a link's code, as the page gets it."""
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/session",
        method="POST",
        headers={"X-Cartograph-Link": code},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)["token"]


def session(server, lines=40):
    """The port and session token of `server`, a `Popen` with its output piped."""
    for _ in range(lines):
        match = LINK.search(server.stdout.readline())
        if match:
            port = int(match.group(1))
            return port, redeem(port, match.group(2))
    return None
