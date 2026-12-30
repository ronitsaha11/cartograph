"""Run the R-8 Architecture acceptance test against real repositories.

    python -I architecture_acceptance.py [--navigation NAV_JSON] SERVE_EXE DESKTOP_DIR OUT_JSON NAME=REPO [NAME=REPO ...]

NAME is one of readme, autogpt, plane, airflow; REPO is the repository to
analyse. For each, `cartograph-serve` is started on a free port (read-only
use of the repository), and the script waits until its analysis is ready.
The ports and session tokens go to a `servers.json` in a temporary directory
that is removed afterwards; they are never printed. Then

    npx vitest run src/browser/architecture/architecture.acceptance.test.ts

runs in DESKTOP_DIR with R8_SERVERS pointing at that file and R8_OUT at
OUT_JSON, which receives the figures. With `--navigation NAV_JSON`, the same
run also takes the R-9 navigation acceptance test
(architecture.navigation.acceptance.test.ts), with R9_OUT at NAV_JSON; it only
reads from the servers. Every server started here is stopped when the run
ends, whatever its outcome. The exit code is vitest's.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

from session import session

NAMES = ("readme", "autogpt", "plane", "airflow")


def status(port, token):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/status", headers={"X-Cartograph-Session": token}
    )
    with urllib.request.urlopen(request) as response:
        return json.loads(response.read())


def start(exe, repo):
    assets = tempfile.mkdtemp(prefix="cartograph-r8-assets-")
    server = subprocess.Popen(
        [exe, "--port", "0", "--assets", assets, repo], stdout=subprocess.PIPE, text=True
    )
    opened = session(server)
    if opened is None:
        server.kill()
        sys.exit(f"the server for {repo} did not print its address")
    return server, *opened, assets


def main():
    argv = sys.argv[1:]
    navigation = None
    if argv[:1] == ["--navigation"]:
        if len(argv) < 2:
            sys.exit(__doc__)
        navigation, argv = argv[1], argv[2:]
    if len(argv) < 4:
        sys.exit(__doc__)
    exe, desktop, out = argv[:3]
    wanted = {}
    for pair in argv[3:]:
        name, _, repo = pair.partition("=")
        if name not in NAMES or repo == "":
            sys.exit(f"expected NAME=REPO with NAME one of {', '.join(NAMES)}: {pair}")
        wanted[name] = repo
    work = tempfile.mkdtemp(prefix="cartograph-r8-acceptance-")
    started = []
    try:
        servers = {}
        for name, repo in wanted.items():
            server, port, token, assets = start(exe, repo)
            started.append((server, assets))
            servers[name] = {"port": port, "token": token}
        for name, s in servers.items():
            began = time.monotonic()
            while True:
                st = status(s["port"], s["token"])
                if st["phase"] == "ready":
                    break
                if st["phase"] == "failed":
                    sys.exit(f"the analysis of {name} failed: {st.get('error')}")
                time.sleep(0.5)
            print(f"{name}: analysis {st['analysis']} ready after {time.monotonic() - began:.1f} s more")
        path = os.path.join(work, "servers.json")
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(servers, f)
        env = dict(os.environ, R8_SERVERS=path, R8_OUT=os.path.abspath(out))
        files = ["src/browser/architecture/architecture.acceptance.test.ts"]
        if navigation is not None:
            env["R9_OUT"] = os.path.abspath(navigation)
            files.append("src/browser/architecture/architecture.navigation.acceptance.test.ts")
        npx = shutil.which("npx") or "npx"
        result = subprocess.run(
            [npx, "vitest", "run", *files],
            cwd=desktop,
            env=env,
        )
        return result.returncode
    finally:
        for server, assets in started:
            server.kill()
            server.wait()
            shutil.rmtree(assets, ignore_errors=True)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
