"""Writes the R-7 renderer fixture: real `cartograph-serve` overview responses.

EXPERIMENTAL (R-7; ADR-0025 proposed).

The renderer tests in `desktop/src/overview/` read a tree and several cuts
from `desktop/src/overview/__fixtures__/`. They are not hand-written: this
script writes a small repository, runs the real server on it and saves what
the server answered, so the TypeScript contract tests compare against the
Rust serialiser's actual output.

    python -B overview_fixture.py path/to/cartograph-serve.exe WORKDIR OUTDIR

WORKDIR receives the repository (`WORKDIR/overview-fixture`, replaced if it
exists); OUTDIR receives `tree.json` and `cut-<name>-<include|exclude>.json`,
the R-8 members, evidence and error responses, and (R-9) the Explorer's
`/api/analysis`, `/api/report` and every node's `/api/trace` and `/api/blast`.

The repository is shaped to give every case the renderer must draw:

- projects in two languages, a hollow project (`docs`: a file read, nothing
  mapped), a file with a parse diagnostic (`web/admin/src/broken.ts`) and a
  file that cannot be read at all (`web/admin/src/legacy.ts`, not UTF-8);
- a test file (`cart.test.ts`) so the test filter hides a relationship;
- an unlocated `<Table>` group;
- in the `mixed` cut, relationships with all four endpoint pairs
  (group→group, group→symbol, symbol→group, symbol→symbol) and internal
  relationships;
- in the `siblings` cut, two relationships between one pair of projects, one
  each way (`web/admin` and `web/shop` call each other);
- in the `files` cut, two collapsed file groups joined by an aggregate.

Relationships of two kinds between one pair are not produced by this
repository (the engine emits no inheritance edge for it); the renderer tests
build that case from these responses instead.

R-8 adds the members route and the evidence it opens:

- `members-mixed-<include|exclude>.json`: for every aggregate of the `mixed`
  cut, every page of its members at `limit=1` (so paging is exercised on
  real responses), keyed by the request target;
- `evidence-mixed.json`: `/api/evidence` for every edge those pages list;
- `errors.json`: real refusals (status, `Retry-After` and body) for an
  invalid cut, an unknown group, a members page beyond its total, a page
  over the row limit, an over-long request target and a stale analysis.

Uses only the standard library.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from session import session

FILES = {
    "services/orders/pyproject.toml": "[project]\nname = 'orders'\n",
    "services/orders/orders/models.py": (
        "from django.db import models\n\n\n"
        "class Order(models.Model):\n"
        "    class Meta:\n"
        "        db_table = 'orders'\n\n\n"
        "def recent_orders():\n"
        "    return Order.objects.all()\n"
    ),
    "services/orders/orders/views.py": (
        "from fastapi import APIRouter\n"
        "from orders.models import Order, recent_orders\n\n"
        "router = APIRouter()\n\n\n"
        "@router.get('/api/orders/')\n"
        "def list_orders():\n"
        "    recent_orders()\n"
        "    return Order.objects.all()\n\n\n"
        "@router.get('/api/orders/{order_id}/')\n"
        "def get_order(order_id: int):\n"
        "    return Order.objects.get(id=order_id)\n"
    ),
    "services/billing/pyproject.toml": "[project]\nname = 'billing'\n",
    "services/billing/billing/views.py": (
        "from fastapi import APIRouter\n\n"
        "router = APIRouter()\n\n\n"
        "@router.get('/api/invoices/')\n"
        "def list_invoices():\n"
        "    return []\n"
    ),
    "web/shop/package.json": "{}\n",
    "web/shop/src/cart.ts": (
        "export function loadCart() {\n"
        "  fetch('/api/orders/');\n"
        "  return fetch('/api/orders/');\n"
        "}\n"
        "export function loadOrder(id: number) {\n"
        "  return fetch(`/api/orders/${id}/`);\n"
        "}\n"
        "export function loadInvoices() {\n"
        "  return fetch('/api/invoices/');\n"
        "}\n"
    ),
    "web/shop/src/cart.test.ts": (
        "export function probeCart() {\n"
        "  return fetch('/api/orders/');\n"
        "}\n"
    ),
    "web/admin/package.json": "{}\n",
    "web/admin/src/panel.ts": (
        "export function showOrders() {\n"
        "  return fetch('/api/orders/');\n"
        "}\n"
        "export function showInvoices() {\n"
        "  return fetch('/api/invoices/');\n"
        "}\n"
        "export function showEverything() {\n"
        "  showOrders();\n"
        "  return showInvoices();\n"
        "}\n"
    ),
    "web/admin/src/broken.ts": "export function (\n",
    "web/admin/src/views.ts": (
        "import { loadCart } from '../../shop/src/cart';\n\n"
        "export function showCart() {\n"
        "  return loadCart();\n"
        "}\n"
    ),
    "web/shop/src/links.ts": (
        "import { showOrders } from '../../admin/src/panel';\n\n"
        "export function openAdmin() {\n"
        "  return showOrders();\n"
        "}\n"
    ),
    "docs/package.json": "{}\n",
    "docs/index.ts": "export const title = 'docs';\n",
}

# Files that are not valid UTF-8, so the engine cannot read them.
BINARY = {
    "web/admin/src/legacy.ts": b"export const banner = '\xff\xfe\xfd';\n",
}

# Cuts by group id; `None` is `expandAll=true`. The root is always open.
CUTS = {
    "start": [],
    "mixed": [
        "/web",
        "/web/shop",
        "/web/shop/src",
        "/web/shop/src/cart.ts",
        "/services",
        "/services/orders",
        "/services/orders/orders",
        "/services/orders/orders/views.py",
    ],
    "siblings": ["/web"],
    "files": ["/services", "/services/orders", "/services/orders/orders"],
    "all": None,
}


def write_repository(root):
    if os.path.isdir(root):
        shutil.rmtree(root)
    for rel, text in FILES.items():
        path = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
    for rel, data in BINARY.items():
        path = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)


def get(port, token, path):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", headers={"X-Cartograph-Session": token}
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def save(out, name, body):
    # Indented for review. Key order is the server's, and Python's float repr
    # is the shortest round-trip form, as serde_json's is, so every number
    # reads back as the same double.
    value = json.loads(body)
    with open(os.path.join(out, name), "w", encoding="utf-8", newline="\n") as f:
        json.dump(value, f, indent=2, ensure_ascii=False)
        f.write("\n")
    return value


def write_json(out, name, value):
    with open(os.path.join(out, name), "w", encoding="utf-8", newline="\n") as f:
        json.dump(value, f, indent=2, ensure_ascii=False)
        f.write("\n")


def get_full(port, token, path):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", headers={"X-Cartograph-Session": token}
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, response.headers.get("Retry-After"), response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("Retry-After"), error.read()


def end(index, endpoint):
    return f"g{index[endpoint['id']]}" if endpoint["type"] == "group" else f"n{endpoint['id']}"


def write_members(out, port, token, analysis, tree, index):
    """R-8: every members page of the `mixed` cut's aggregates, and their evidence."""
    selection = ",".join(str(index[g]) for g in CUTS["mixed"])
    edges = set()
    for tests in ("include", "exclude"):
        code, body = get(port, token, f"/api/overview/cut?analysis={analysis}&expanded={selection}&tests={tests}")
        cut = json.loads(body)
        pages = {}
        for aggregate in cut["aggregates"]:
            base = (
                f"/api/overview/members?analysis={analysis}&kind={aggregate['kind']}"
                f"&from={end(index, aggregate['from'])}&to={end(index, aggregate['to'])}&tests={tests}"
            )
            offset = 0
            while True:
                path = f"{base}&offset={offset}&limit=1"
                code, body = get(port, token, path)
                if code != 200:
                    sys.exit(f"{path} answered {code}: {body!r}")
                page = json.loads(body)
                pages[path] = page
                edges.update(row["edge"] for row in page["rows"])
                offset += 1
                if offset > page["total"]:
                    break
        write_json(out, f"members-mixed-{tests}.json", pages)
        print(f"members-mixed-{tests}.json: {len(pages)} pages of {len(cut['aggregates'])} aggregates")
    evidence = {}
    for edge in sorted(edges):
        code, body = get(port, token, f"/api/evidence?analysis={analysis}&edge={edge}")
        if code != 200:
            sys.exit(f"evidence {edge} answered {code}: {body!r}")
        evidence[str(edge)] = json.loads(body)
    write_json(out, "evidence-mixed.json", evidence)
    print(f"evidence-mixed.json: {len(evidence)} records")

    leaf = index["/web/shop/src/cart.ts"]
    shop = index["/web/shop"]
    services = index["/services"]
    probes = {
        "invalidCut": f"/api/overview/cut?analysis={analysis}&expanded={leaf}&tests=exclude",
        "unknownGroup": f"/api/overview/cut?analysis={analysis}&expanded=9999&tests=exclude",
        "membersBeyondTotal": (
            f"/api/overview/members?analysis={analysis}&kind=http-call&from=g{shop}&to=g{services}"
            f"&tests=include&offset=9999&limit=1"
        ),
        "membersOverLimit": (
            f"/api/overview/members?analysis={analysis}&kind=http-call&from=g{shop}&to=g{services}"
            f"&tests=include&offset=0&limit=501"
        ),
        "selectionTooLong": f"/api/overview/cut?analysis={analysis}&expanded=" + ",".join(["1"] * 6200) + "&tests=exclude",
        "staleSelection": f"/api/overview/cut?analysis={analysis + 1000}&expanded=&tests=exclude",
        "badRequest": f"/api/overview/cut?analysis={analysis}&expanded=&tests=maybe",
    }
    errors = {}
    for name, path in probes.items():
        code, retry, body = get_full(port, token, path)
        errors[name] = {"status": code, "retryAfter": retry, "body": json.loads(body)}
        print(f"errors.json: {name} -> {code} {errors[name]['body'].get('kind')}")
    write_json(out, "errors.json", errors)


def write_explorer(out, port, token, analysis):
    """R-9: the Explorer's own answers for the same analysis.

    `explorer-analysis.json` (`/api/analysis`: the scene's labels and kinds),
    `explorer-report.json` (`/api/report`: request decisions and
    diagnostics with their files), and `queries.json`: `/api/trace` and
    `/api/blast` from every node, unchanged.
    """
    responses = {}
    for name, path in (("analysis", "/api/analysis"), ("report", "/api/report")):
        code, body = get(port, token, path)
        if code != 200:
            sys.exit(f"{path} answered {code}: {body!r}")
        responses[name] = json.loads(body)
        write_json(out, f"explorer-{name}.json", responses[name])
    queries = {"trace": {}, "blast": {}}
    for node in responses["analysis"]["scene"]["nodes"]:
        for kind in ("trace", "blast"):
            path = f"/api/{kind}?analysis={analysis}&node={node['id']}"
            code, body = get(port, token, path)
            if code != 200:
                sys.exit(f"{path} answered {code}: {body!r}")
            queries[kind][str(node["id"])] = json.loads(body)
    write_json(out, "queries.json", queries)
    print(f"queries.json: TRACE and BLAST from {len(queries['trace'])} nodes")


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    exe, work, out = sys.argv[1:]
    repo = os.path.join(work, "overview-fixture")
    write_repository(repo)
    os.makedirs(out, exist_ok=True)
    assets = tempfile.mkdtemp()
    server = subprocess.Popen(
        [exe, "--port", "0", "--assets", assets, repo], stdout=subprocess.PIPE, text=True
    )
    try:
        opened = session(server)
        if opened is None:
            sys.exit("the server did not print its address")
        port, token = opened
        while True:
            status = json.loads(get(port, token, "/api/status")[1])
            if status["phase"] == "ready":
                break
            if status["phase"] == "failed":
                sys.exit(f"analysis failed: {status}")
            time.sleep(0.1)
        analysis = status["analysis"]
        code, body = get(port, token, f"/api/overview?analysis={analysis}")
        if code != 200:
            sys.exit(f"/api/overview answered {code}: {body!r}")
        tree = save(out, "tree.json", body)
        index = {g["id"]: g["index"] for g in tree["groups"]}
        for name, groups in CUTS.items():
            if groups is None:
                selection = "expandAll=true"
            else:
                selection = "expanded=" + ",".join(str(index[g]) for g in groups)
            for tests in ("include", "exclude"):
                path = f"/api/overview/cut?analysis={analysis}&{selection}&tests={tests}"
                code, body = get(port, token, path)
                if code != 200:
                    sys.exit(f"{path} answered {code}: {body!r}")
                cut = save(out, f"cut-{name}-{tests}.json", body)
                print(
                    f"cut-{name}-{tests}.json: {len(cut['elements'])} elements, "
                    f"{len(cut['aggregates'])} drawn, {len(cut['hiddenRelationships'])} hidden"
                )
        print(f"tree.json: {len(tree['groups'])} groups, {len(tree['nodes'])} nodes")
        write_members(out, port, token, analysis, tree, index)
        write_explorer(out, port, token, analysis)
    finally:
        server.terminate()
        server.wait()


if __name__ == "__main__":
    main()
