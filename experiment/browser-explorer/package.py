"""Builds a package of `cartograph-serve` and checks the packaged copy.

    python experiment/browser-explorer/package.py OUT [--repo FOLDER]

Builds the web interface and the server from this checkout, with the folders of
the machine that builds it taken out of the program; packs it with the licence
and the notes; unpacks that into an empty folder and checks the copy there.
Writes the archive, its checksum and `package.json`, the record of what was
built and what was checked, to OUT.

It builds for the machine it runs on: a program not run on its own platform is
no evidence for that platform. A checkout with changes not committed gives a
package marked `dirty`, which is for testing and not for release.

The same commit, built with the same tools in a folder of the same name, gives
the same archive. In another folder it does not: Cargo puts the folder's name
into the names it gives the compiled code.
"""

import argparse
import hashlib
import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SERVER = HERE / "server"
sys.path.insert(0, str(HERE / "verify"))
from session import LINK, redeem  # noqa: E402

WINDOWS = os.name == "nt"
PROGRAM = "cartograph-serve.exe" if WINDOWS else "cartograph-serve"


def out_of(command, cwd=ROOT):
    return subprocess.run(command, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def cargo_home():
    return pathlib.Path(os.environ.get("CARGO_HOME") or pathlib.Path.home() / ".cargo")


def build():
    """The built program. Its messages name source files as `cartograph/...`."""
    desktop = ROOT / "desktop"
    npx = shutil.which("npx") or sys.exit("npx is needed to build the web interface")
    config = ["vite", "build", "--config", "vite.browser.config.ts", "--logLevel", "warn"]
    subprocess.run([npx, "tsc", "--noEmit"], cwd=desktop, check=True)
    subprocess.run([npx, *config], cwd=desktop, check=True)
    flags = [f"--remap-path-prefix={cargo_home()}=cargo", f"--remap-path-prefix={ROOT}=cartograph"]
    if WINDOWS:
        # Without this the program needs Visual C++'s VCRUNTIME140.dll, which a
        # new Windows does not have. A machine that builds always has it, so
        # running the package there cannot show that it is missing.
        # /Brepro: the same input gives the same program, with no build time in it.
        flags += ["-Ctarget-feature=+crt-static", "-Clink-arg=/Brepro"]
    # Not RUSTFLAGS, which splits at spaces. A folder of its own, so a normal
    # build is not thrown away for one with other flags.
    env = {**os.environ, "CARGO_ENCODED_RUSTFLAGS": "\x1f".join(flags)}
    # The C in tree-sitter keeps its path for its assertions.
    trim = f"/d1trimfile:{cargo_home()}\\" if WINDOWS else f"-ffile-prefix-map={cargo_home()}=cargo"
    env |= {"CC_SHELL_ESCAPED_FLAGS": "1", "CFLAGS": f"{env.get('CFLAGS', '')} {shlex.quote(trim)}".strip()}
    target = SERVER / "target" / "package"
    command = ["cargo", "build", "--release", "--locked", "--target-dir", str(target)]
    subprocess.run(command, cwd=SERVER, env=env, check=True)
    return target / "release" / PROGRAM


def pack(program, out, target):
    """An archive of the program, its licence and its notes."""
    archive = out / f"cartograph-serve-{target}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        for path, name in (
            (program, PROGRAM),
            (ROOT / "LICENSE", "LICENSE"),
            (HERE / "PACKAGE-NOTES.md", "README.md"),
        ):
            # The same files always give the same archive.
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o755 if name == PROGRAM else 0o644) << 16
            z.writestr(info, path.read_bytes())
    return archive


def machine_paths(data):
    """Folders of the building machine that `data` names."""
    found = set()
    for folder in {ROOT, pathlib.Path.home(), cargo_home()}:
        for text in {str(folder), folder.as_posix(), str(folder).replace("\\", "\\\\")}:
            for encoded in (text.encode(), text.encode("utf-16-le")):
                if encoded.lower() in data.lower():
                    found.add(text)
    return sorted(found)


class Checks:
    def __init__(self):
        self.results = []

    def __call__(self, name, ok, detail=""):
        self.results.append({"check": name, "ok": bool(ok), **({"detail": detail} if detail else {})})
        print(("ok    " if ok else "FAIL  ") + name + (f": {detail}" if detail else ""))


def get(port, path, headers=None, method="GET"):
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def sample(folder):
    """A repository with one route and one call to it."""
    folder.mkdir()
    (folder / "api.py").write_text(
        "from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get('/orders')\ndef orders():\n    return []\n"
    )
    (folder / "page.ts").write_text("export function load() {\n  return fetch('/orders');\n}\n")
    return folder


def exercise(archive, repo, check):
    """Runs the packaged program in an empty folder, with a bare environment."""
    top = pathlib.Path(tempfile.mkdtemp(prefix="cartograph-package-")).resolve()
    repo = repo.resolve() if repo else sample(top / "sample")
    folder = top / "program"
    folder.mkdir()
    try:
        with zipfile.ZipFile(archive) as z:
            z.extractall(folder)
        program = folder / PROGRAM
        program.chmod(0o755)
        paths = machine_paths(program.read_bytes())
        check("the program names no folder of the machine that built it", not paths, ", ".join(paths))
        if WINDOWS:
            runtime = sorted(set(re.findall(rb"(?i)(?:vcruntime|msvcp|concrt)\w*\.dll", program.read_bytes())))
            check("it needs no Visual C++ runtime", not runtime, ", ".join(n.decode() for n in runtime))
        # Nothing of the building machine: no PATH, no home, no cargo.
        kept = ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR")
        env = {k: v for k, v in os.environ.items() if k.upper() in kept}
        # Not a pipe: what is printed is checked again after everything has run.
        printed = folder / "printed.txt"
        with open(printed, "w", encoding="utf-8") as log:
            server = subprocess.Popen(
                [str(program), str(repo)], cwd=folder, env=env, stdin=subprocess.PIPE, stdout=log, stderr=log, text=True
            )
        try:
            links = lambda: LINK.findall(printed.read_text(encoding="utf-8"))  # noqa: E731

            def until(ready, seconds):
                end = time.monotonic() + seconds
                while not ready() and time.monotonic() < end and server.poll() is None:
                    time.sleep(0.1)
                return ready()

            started = time.monotonic()
            if not until(links, 30):
                check("it starts and prints a link", False, printed.read_text(encoding="utf-8")[-300:])
                return
            check("it starts and prints a link", True, f"{time.monotonic() - started:.1f} s")
            port, code = int(links()[0][0]), links()[0][1]

            status, headers, page = get(port, "/")
            check("the page is served with no --assets", status == 200 and b'id="root"' in page, str(status))
            check("the page has its content security policy", "Content-Security-Policy" in headers)
            waiting, seen, bad = ["/"], {}, []
            while waiting:
                path = waiting.pop()
                status, headers, body = get(port, path)
                seen[path] = len(body)
                if status != 200:
                    bad.append(path)
                text = body.decode("utf-8", "replace") if path.endswith((".js", ".css", "/")) else ""
                named = re.findall(r"/assets/[\w.-]+", text)
                waiting += [n for n in dict.fromkeys(named) if n not in seen and n not in waiting]
                addresses = set(re.findall(r"https?://(?:localhost|127\.0\.0\.1)[^\s\"'`)]*", text))
                if addresses:
                    bad.append(f"{path} names {sorted(addresses)}")
            check("every file the interface names is in the package", not bad and len(seen) > 2,
                  "; ".join(bad) or f"{len(seen)} files, {sum(seen.values()):,} bytes")

            token = redeem(port, code)
            check("the link opens a session", re.fullmatch("[0-9a-f]{64}", token) and token != code)
            again = get(port, "/api/session", {"X-Cartograph-Link": code}, "POST")
            check("the link does not open a second one", again[0] == 401, str(again[0]))
            check("the API refuses a request without the token", get(port, "/api/status")[0] == 401)
            own = {"X-Cartograph-Session": token}
            foreign = get(port, "/api/status", {**own, "Origin": "http://example.com"})
            check("the API refuses another origin", foreign[0] == 403, str(foreign[0]))

            state = lambda: json.loads(get(port, "/api/status", own)[2])  # noqa: E731
            until(lambda: state()["phase"] in ("ready", "failed"), 300)
            check("the analysis finishes", state()["phase"] == "ready", state()["phase"])
            analysis = state().get("analysis") or 0
            edges = json.loads(get(port, "/api/analysis", own)[2])["scene"]["edges"]
            check("the graph has relationships", edges, str(len(edges)))
            tree = json.loads(get(port, f"/api/overview?analysis={analysis}", own)[2])
            check("the architecture overview is built", tree.get("groups"), str(len(tree.get("groups", []))))
            answers = b"".join(get(port, f"/api/{a}", own)[2] for a in ("status", "analysis", "report"))
            paths = machine_paths(answers) + [p for p in (str(repo), repo.as_posix()) if p.encode() in answers]
            check("no answer names a folder of this machine", not paths, ", ".join(paths))

            server.stdin.write("\n")
            server.stdin.flush()
            check("Enter gives another link", until(lambda: len(links()) == 2, 10))
            check("the second link works too", redeem(port, links()[-1][1]) == token)
            text = printed.read_text(encoding="utf-8")
            check("nothing printed holds the token", token not in text)
            check("it is still running", server.poll() is None)
        finally:
            # What Ctrl+C amounts to: it holds nothing that needs saving.
            server.terminate()
            server.wait(10)
        try:
            get(port, "/")
            check("the port is closed once it stops", False)
        except OSError:
            check("the port is closed once it stops", True)
        left = sorted(p.name for p in folder.iterdir())
        check("it wrote nothing beside itself", left == sorted([PROGRAM, "LICENSE", "README.md", "printed.txt"]), ", ".join(left))
    finally:
        shutil.rmtree(top, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("out", type=pathlib.Path)
    parser.add_argument("--repo", type=pathlib.Path, help="analyse this instead of a small sample")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    toolchain = out_of(["rustc", "-vV"], SERVER)
    target = re.search(r"^host: (.+)$", toolchain, re.M).group(1)
    commit, changed = out_of(["git", "rev-parse", "HEAD"]), out_of(["git", "status", "--porcelain"])
    archive = pack(build(), args.out, target)
    check = Checks()
    exercise(archive, args.repo, check)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (args.out / f"{archive.name}.sha256").write_text(f"{digest}  {archive.name}\n", newline="\n")
    record = {
        "archive": archive.name,
        "sha256": digest,
        "bytes": archive.stat().st_size,
        "commit": commit,
        "dirty": bool(changed),
        "target": target,
        "rustc": toolchain.split("\n", 1)[0],
        "node": out_of(["node", "--version"]),
        "command": "python experiment/browser-explorer/package.py OUT",
        "checks": check.results,
    }
    (args.out / "package.json").write_text(json.dumps(record, indent=2) + "\n", newline="\n")
    failed = [c for c in check.results if not c["ok"]]
    print(f"{archive} {digest}\n{len(check.results)} checks, {len(failed)} failed{', DIRTY checkout' if changed else ''}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
