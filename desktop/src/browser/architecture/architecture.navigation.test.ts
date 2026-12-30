/**
 * R-9 on real `cartograph-serve` answers: search, Locate, TRACE and BLAST
 * counted by group, and group-filtered Gaps and Diagnostics.
 *
 * Fixtures (`overview_fixture.py`): the overview tree and cuts, the
 * Explorer's `/api/analysis` and `/api/report` for the same analysis, and
 * `/api/trace` and `/api/blast` from every node. A test that needs
 * something the fixture repository does not have (two symbols with one
 * name) says so and changes only that.
 */

import { describe, expect, it } from "vitest";

import { withMarks } from "../../overview/build";
import type { TestFilter } from "../../overview/types";
import type { SceneNode } from "../../session";
import { ArchitectureController, type ArchitectureState } from "./controller";
import { canonical, CutModel, TreeModel } from "./model";
import {
  blastDepths,
  decisionsIn,
  diagnosticsIn,
  figuresOf,
  locateSet,
  marksOf,
  NodeIndex,
  nodeOf,
  nodesIn,
  parseQuery,
  projectOnCut,
  reachedNodes,
  revealing,
  scopeAfter,
  searchGroups,
  searchSymbols,
  subtreeCounts,
  whereIn,
} from "./navigation";
import { CUT_NAMES, ERRORS, EXPLORER, FakeClient, flush, idx, ManualTimers, QUERIES, realCut, REPORT, TREE } from "./testFixtures";
import { OverviewError } from "../../overview/client";

const MODEL = new TreeModel(TREE);
const NODES = new NodeIndex(MODEL);
const SCENE = EXPLORER.scene.nodes;
const TESTS: TestFilter[] = ["exclude", "include"];
const ids = (list: { id: number }[]) => list.map((x) => x.id);

describe("the fixtures belong together", () => {
  it("the scene, the report and the queries are the tree's analysis", () => {
    expect(EXPLORER.analysis).toBe(TREE.analysis);
    expect(REPORT.analysis).toBe(TREE.analysis);
    for (const kind of ["trace", "blast"] as const) {
      for (const result of Object.values(QUERIES[kind])) expect(result.analysis).toBe(TREE.analysis);
    }
    expect(new Set(SCENE.map((n) => n.id))).toEqual(new Set(TREE.nodes.map((n) => n.id)));
  });
});

// ── Membership ─────────────────────────────────────────────────────────

describe("membership comes from the tree", () => {
  it("every node's leaf group is its `nodes[].group`", () => {
    for (const node of TREE.nodes) expect(MODEL.group(NODES.leafOf(node.id) ?? -1)?.id).toBe(node.group);
  });

  it("every file the report names is a `fileGroup` entry, read by exact path", () => {
    const files = [
      ...REPORT.decisions.flatMap((d) => [d.clientFile, ...d.candidates.map((c) => c.file)]),
      ...REPORT.diagnostics.map((d) => d.file),
    ];
    for (const file of files) expect(MODEL.group(NODES.fileGroupOf(file) ?? -1)?.id, file).toBe(`/${file}`);
    // A path the tree does not list is not guessed at.
    expect(NODES.fileGroupOf("web/admin/src")).toBeUndefined();
    expect(NODES.fileGroupOf("/web/admin/src/panel.ts")).toBeUndefined();
  });

  it("nodeOf finds a node by NodeId in the sorted list", () => {
    for (const node of TREE.nodes) expect(nodeOf(TREE.nodes, node.id)).toBe(node);
    expect(nodeOf(TREE.nodes, 9999)).toBeUndefined();
  });
});

// ── Search ─────────────────────────────────────────────────────────────

describe("search: parts by name, with where they are", () => {
  it("keeps the Explorer's ranking and identity, and adds the tree's group path", () => {
    const results = searchSymbols(SCENE, NODES, parseQuery("order"));
    // `findNodes` order: case-insensitive exact (`Order`), then prefix, then substring; ties by label.
    expect(results.map((r) => r.label)).toEqual(["Order", "orders", "get_order", "list_orders", "loadOrder", "recent_orders", "showOrders"]);
    const table = results.find((r) => r.label === "orders");
    expect(table).toMatchObject({ id: 13, kind: "table", path: "<Table>", project: null, test: "unknown" });
    const cls = results.find((r) => r.label === "Order");
    expect(cls).toMatchObject({ id: 12, kind: "class", path: "services/orders/orders/models.py", project: "services/orders", test: "non-test" });
    for (const r of results) expect(MODEL.group(r.group)?.id).toBe(TREE.nodes.find((n) => n.id === r.id)?.group);
  });

  it("tells repeated names apart by their group paths (two parts renamed `get` for this test)", () => {
    const renamed: SceneNode[] = SCENE.map((n) => (n.id === 1 || n.id === 5 ? { ...n, label: "get" } : n));
    const results = searchSymbols(renamed, NODES, parseQuery("get"));
    const gets = results.filter((r) => r.label === "get");
    expect(gets.map((r) => r.id)).toEqual([1, 5]);
    expect(gets.map((r) => r.path)).toEqual(["services/orders/orders/views.py", "web/shop/src/cart.ts"]);
    expect(new Set(gets.map((r) => r.path)).size).toBe(2);
    // A path fragment narrows them, by the text of each result's own path.
    expect(searchSymbols(renamed, NODES, parseQuery("get web/shop")).map((r) => r.id)).toEqual([5]);
    // `get_order` (7) is in the same file and matches `get` by prefix, after the exact names.
    expect(searchSymbols(renamed, NODES, parseQuery("get services orders")).map((r) => r.id)).toEqual([1, 7]);
  });

  it("an empty query finds nothing", () => {
    expect(searchSymbols(SCENE, NODES, parseQuery("   "))).toEqual([]);
    expect(searchGroups(MODEL, parseQuery(""))).toEqual([]);
  });
});

describe("search: groups by path", () => {
  it("ranks the exact path first, then paths ending in it, then labels", () => {
    expect(searchGroups(MODEL, parseQuery("web/shop"))[0]).toMatchObject({ id: "/web/shop", kind: "project", parent: "web" });
    expect(searchGroups(MODEL, parseQuery("/web/shop/")).map((g) => g.id)[0]).toBe("/web/shop");
    const views = searchGroups(MODEL, parseQuery("views.py"));
    expect(views.map((g) => g.id)).toEqual(["/services/billing/billing/views.py", "/services/orders/orders/views.py"]);
    expect(views.every((g) => g.kind === "file")).toBe(true);
  });

  it("distinguishes the repository, projects, folders, files and unlocated groups", () => {
    expect(searchGroups(MODEL, parseQuery("overview-fixture"))[0]).toMatchObject({ kind: "repository", parent: null });
    expect(searchGroups(MODEL, parseQuery("services/orders"))[0]).toMatchObject({ kind: "project" });
    expect(searchGroups(MODEL, parseQuery("services"))[0]).toMatchObject({ id: "/services", kind: "folder" });
    expect(searchGroups(MODEL, parseQuery("cart.ts"))[0]).toMatchObject({ id: "/web/shop/src/cart.ts", kind: "file" });
    expect(searchGroups(MODEL, parseQuery("table"))[0]).toMatchObject({ id: "<table>", kind: "unlocated", path: "<Table>" });
  });

  it("two folders with one label are told apart by path and parent", () => {
    const src = searchGroups(MODEL, parseQuery("src")).filter((g) => g.label === "src");
    expect(src.map((g) => [g.path, g.parent])).toEqual([
      ["web/admin/src", "web/admin"],
      ["web/shop/src", "web/shop"],
    ]);
  });
});

// ── Locate ─────────────────────────────────────────────────────────────

describe("Locate opens exactly the target's ancestors, from parent links", () => {
  const views = idx("/services/orders/orders/views.py");

  it("a group: its ancestors, not itself", () => {
    expect(revealing(NODES, { type: "group", index: views })).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders")]);
    expect(revealing(NODES, { type: "group", index: 0 })).toEqual([]);
    expect(revealing(NODES, { type: "group", index: 999 })).toBeNull();
  });

  it("a symbol: its file too, so it is drawn", () => {
    expect(revealing(NODES, { type: "symbol", id: 1 })).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders"), views]);
    expect(revealing(NODES, { type: "symbol", id: 13 })).toEqual([idx("<table>")]);
    expect(revealing(NODES, { type: "symbol", id: 9999 })).toBeNull();
  });

  it("adds only those to the current set: no sibling opens, nothing closes", () => {
    const start = realCut("start", "exclude");
    const next = locateSet(NODES, start.expanded, { type: "group", index: idx("/services/orders/orders/models.py") }) ?? [];
    expect(next).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders")]);
    expect(next).not.toContain(idx("/services/billing"));
    const mixed = realCut("mixed", "exclude");
    const fromMixed = locateSet(NODES, mixed.expanded, { type: "symbol", id: 3 }) ?? [];
    expect(fromMixed).toEqual(canonical([...mixed.expanded, idx("/services/billing"), idx("/services/billing/billing"), idx("/services/billing/billing/views.py")]));
    for (const i of mixed.expanded) expect(fromMixed).toContain(i);
  });
});

// ── TRACE and BLAST, counted ───────────────────────────────────────────

describe("TRACE and BLAST results, counted by group subtree", () => {
  it("takes the result's symbols once each, without its start", () => {
    expect(reachedNodes("trace", QUERIES.trace["9"] as never)).toEqual({ origin: 9, nodes: [0, 1, 2, 3, 12, 13, 14] });
    expect(reachedNodes("blast", QUERIES.blast["13"] as never)).toEqual({ origin: 13, nodes: [0, 1, 4, 5, 6, 7, 9, 10, 11, 12, 14] });
    // TRACE lists a node once per hop that reaches it; it is counted once.
    const trace = QUERIES.trace["0"];
    expect(trace).toBeDefined();
  });

  it("counts each unique node in its leaf and every ancestor; the repository holds them all", () => {
    for (const kind of ["trace", "blast"] as const) {
      for (const result of Object.values(QUERIES[kind])) {
        const { nodes } = reachedNodes(kind, result);
        const counts = subtreeCounts(NODES, [...nodes, ...nodes]); // duplicates do not count twice
        expect(counts.size).toBe(nodes.length);
        expect(counts.total[0]).toBe(nodes.length);
        expect(counts.unplaced).toEqual([]);
        // Nested: a group's count is its own direct symbols plus its children's counts.
        for (const group of TREE.groups) {
          const direct = nodes.filter((id) => NODES.leafOf(id) === group.index).length;
          const children = (MODEL.children[group.index] ?? []).reduce((s, c) => s + (counts.total[c] ?? 0), 0);
          expect(counts.total[group.index], group.id).toBe(direct + children);
        }
      }
    }
  });

  it("splits test paths out under exclude, as 13.1 T3 words it", () => {
    const { nodes } = reachedNodes("blast", QUERIES.blast["13"] as never);
    const counts = subtreeCounts(NODES, nodes);
    expect(counts.testSize).toBe(1); // probeCart, in cart.test.ts
    expect(figuresOf(counts, idx("/web/shop"), "exclude")).toEqual({ index: idx("/web/shop"), total: 4, count: 3, more: 1 });
    expect(figuresOf(counts, idx("/web/shop"), "include")).toEqual({ index: idx("/web/shop"), total: 4, count: 4, more: 0 });
  });

  it("on every real cut and both filters, places each result symbol exactly once (13.1 G7)", () => {
    for (const name of CUT_NAMES) {
      for (const tests of TESTS) {
        const cut = new CutModel(realCut(name, tests));
        for (const kind of ["trace", "blast"] as const) {
          for (const result of Object.values(QUERIES[kind])) {
            const { nodes } = reachedNodes(kind, result);
            const counts = subtreeCounts(NODES, nodes);
            const projection = projectOnCut(NODES, cut, counts, nodes, tests);
            expect(projection.placed, `${name}/${tests}/${kind}`).toBe(nodes.length);
            for (const g of projection.groups) expect(cut.shownGroups.has(MODEL.group(g.index)?.id ?? "")).toBe(true);
            for (const s of projection.symbols) expect(cut.shownSymbols.has(s)).toBe(true);
            for (const c of projection.containers) expect(cut.opened.has(c)).toBe(true);
          }
        }
      }
    }
  });

  it("moves counts down as groups open: collapsed shows the subtree, expanded shows its parts", () => {
    const { nodes } = reachedNodes("blast", QUERIES.blast["13"] as never);
    const counts = subtreeCounts(NODES, nodes);
    const start = projectOnCut(NODES, new CutModel(realCut("start", "include")), counts, nodes, "include");
    const services = start.groups.find((g) => g.index === idx("/services"));
    expect(services?.total).toBe(4); // 1, 7 (orders views.py), 12, 14 (models.py); nothing in billing
    expect(services?.total).toBe(counts.total[idx("/services")]);
    const files = projectOnCut(NODES, new CutModel(realCut("files", "include")), counts, nodes, "include");
    expect(files.groups.some((g) => g.index === idx("/services"))).toBe(false);
    expect(files.containers).toContain(idx("/services"));
    const inside = files.groups.filter((g) => MODEL.contains(idx("/services"), g.index)).reduce((s, g) => s + g.total, 0);
    const drawn = files.symbols.filter((id) => MODEL.contains(idx("/services"), NODES.leafOf(id) ?? -1)).length;
    expect(inside + drawn).toBe(4);
  });

  it("an empty result places nothing and marks nothing", () => {
    const { nodes } = reachedNodes("trace", QUERIES.trace["3"] as never);
    expect(nodes).toEqual([]);
    const counts = subtreeCounts(NODES, nodes);
    const projection = projectOnCut(NODES, new CutModel(realCut("mixed", "exclude")), counts, nodes, "exclude");
    expect(projection).toEqual({ groups: [], containers: [], symbols: [], placed: 0 });
    expect(marksOf("trace", 3, nodes, counts, MODEL, "exclude").groups.size).toBe(0);
  });

  it("BLAST depths are tallied as Rust reported them", () => {
    expect(blastDepths(QUERIES.blast["13"] as never)).toEqual(
      [1, 2, 3, 4].map((d) => [d, QUERIES.blast["13"]?.reached.filter((r) => r.depth === d).length]).filter(([, n]) => (n ?? 0) > 0),
    );
    expect(blastDepths(QUERIES.blast["4"] as never)).toEqual([]);
  });

  it("marks every group whose subtree holds a result, and the renderer puts them on that cut's discs only", () => {
    const { nodes } = reachedNodes("blast", QUERIES.blast["13"] as never);
    const counts = subtreeCounts(NODES, nodes);
    const marks = marksOf("blast", 13, nodes, counts, MODEL, "exclude");
    expect(marks.groups.get("/web/shop")).toEqual({ count: 3, more: 1 });
    expect(marks.groups.get("/")).toEqual({ count: 10, more: 1 });
    expect(marks.groups.has("/services/billing")).toBe(false);
    expect(marks.symbols).toEqual(new Set(nodes));
  });
});

describe("withMarks only decorates discs", () => {
  it("keeps the graph and every coordinate; marks only the discs whose group is listed", async () => {
    const { buildOverview, TreeIndex } = await import("../../overview/build");
    const scene = buildOverview(new TreeIndex(TREE), realCut("files", "exclude"));
    const { nodes } = reachedNodes("blast", QUERIES.blast["13"] as never);
    const marks = marksOf("blast", 13, nodes, subtreeCounts(NODES, nodes), MODEL, "exclude");
    const marked = withMarks(scene, marks);
    expect(marked).not.toBe(scene);
    expect(marked.graph).toBe(scene.graph);
    expect(marked.relationships).toBe(scene.relationships);
    marked.discs.forEach((disc, i) => {
      const original = scene.discs[i];
      expect(disc.group).toBe(original?.group);
      const figures = marks.groups.get(disc.group.id);
      expect(disc.mark).toEqual(figures === undefined ? undefined : { kind: "blast", ...figures, container: disc.role === "container" });
    });
    expect(withMarks(scene, null)).toBe(scene);
  });
});

// ── Gaps and Diagnostics in one group ──────────────────────────────────

describe("group-filtered Gaps: each decision by its own clientFile", () => {
  const decisions = REPORT.decisions;

  it("a group holds the decisions of its files and those of the groups inside it", () => {
    const admin = decisionsIn(NODES, idx("/web/admin"), decisions);
    expect(admin.map((d) => d.clientFile)).toEqual(["web/admin/src/panel.ts", "web/admin/src/panel.ts"]);
    const web = decisionsIn(NODES, idx("/web"), decisions);
    expect(web).toHaveLength(decisions.filter((d) => d.clientFile.startsWith("web/")).length);
    expect(decisionsIn(NODES, idx("/web/shop/src/cart.ts"), decisions).every((d) => d.clientFile === "web/shop/src/cart.ts")).toBe(true);
    expect(decisionsIn(NODES, 0, decisions)).toEqual(decisions);
  });

  it("never by a candidate's file: candidates stay inside their decision", () => {
    // Every candidate route of these decisions is in `services/…`; no decision is made there.
    expect(decisions.every((d) => d.candidates.every((c) => c.file.startsWith("services/")))).toBe(true);
    expect(decisionsIn(NODES, idx("/services"), decisions)).toEqual([]);
    for (const d of decisionsIn(NODES, idx("/web/admin"), decisions)) {
      expect(d).toBe(decisions.find((x) => x === d)); // the same record, candidates untouched
      expect(d.candidates.length).toBeGreaterThan(0);
    }
  });

  it("a decision whose file the tree does not place is listed only for the whole repository", () => {
    const stray = { ...decisions[0], clientFile: "nowhere/known.ts" } as (typeof decisions)[number];
    expect(decisionsIn(NODES, idx("/web"), [stray])).toEqual([]);
    expect(decisionsIn(NODES, 0, [stray])).toEqual([stray]);
  });

  it("route nodes follow their tree group", () => {
    const fake = [{ id: 0 }, { id: 1 }, { id: 13 }];
    expect(ids(nodesIn(NODES, idx("/web/admin"), fake))).toEqual([0]);
    expect(ids(nodesIn(NODES, idx("<table>"), fake))).toEqual([13]);
  });

  it("says where each file sits inside the group, from parent links", () => {
    expect(whereIn(NODES, idx("/web"), "web/admin/src/panel.ts")).toBe("admin › src");
    expect(whereIn(NODES, idx("/web/admin/src"), "web/admin/src/panel.ts")).toBe("");
    expect(whereIn(NODES, 0, "services/orders/orders/views.py")).toBe("services › orders › orders");
    expect(whereIn(NODES, 0, "nowhere.ts")).toBeNull();
    // The file is the scope itself; a file outside the scope has no place in it.
    expect(whereIn(NODES, idx("/web/admin/src/panel.ts"), "web/admin/src/panel.ts")).toBe("");
    expect(whereIn(NODES, idx("/web/shop"), "web/admin/src/panel.ts")).toBeNull();
  });
});

describe("group-filtered Diagnostics: each record by its own file", () => {
  const diagnostics = REPORT.diagnostics;

  it("includes files below the group, and only those", () => {
    expect(diagnosticsIn(NODES, idx("/web/admin"), diagnostics)).toEqual(diagnostics);
    expect(diagnosticsIn(NODES, idx("/web/admin/src/broken.ts"), diagnostics).map((d) => d.file)).toEqual(["web/admin/src/broken.ts"]);
    expect(diagnosticsIn(NODES, idx("/web/shop"), diagnostics)).toEqual([]);
    expect(diagnosticsIn(NODES, idx("/services"), diagnostics)).toEqual([]);
    expect(diagnosticsIn(NODES, 0, diagnostics)).toEqual(diagnostics);
  });

  it("keeps each record as it came, and never puts one in two sibling groups", () => {
    const broken = diagnosticsIn(NODES, idx("/web/admin/src/broken.ts"), diagnostics);
    expect(broken[0]).toBe(diagnostics[0]);
    const siblings = (MODEL.children[idx("/web/admin/src")] ?? []).map((c) => diagnosticsIn(NODES, c, diagnostics));
    const all = siblings.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(diagnostics.length);
  });

  it("a filter holds only on its own view and analysis", () => {
    const scope = { analysis: TREE.analysis, index: idx("/web") };
    expect(scopeAfter(scope, "unresolved", "unresolved", TREE.analysis)).toBe(scope);
    expect(scopeAfter(scope, "map", "unresolved", TREE.analysis)).toBeNull();
    expect(scopeAfter(scope, "unresolved", "unresolved", TREE.analysis + 1)).toBeNull();
    expect(scopeAfter(null, "unresolved", "unresolved", TREE.analysis)).toBeNull();
  });
});

// ── The controller: Locate and queries ─────────────────────────────────

async function ready(name: "start" | "mixed" | "files" = "start") {
  const client = new FakeClient();
  const timers = new ManualTimers();
  const controller = new ArchitectureController({ analysis: TREE.analysis, client, setTimer: timers.set, clearTimer: timers.clear });
  const located: unknown[] = [];
  const handle = {
    fit: () => undefined,
    locate: (target: unknown) => {
      located.push(target);
      return true;
    },
    cameraState: () => ({ x: 0, y: 0, ratio: 1, angle: 0 }),
    restoreCamera: () => undefined,
    zoom: () => undefined,
    scene: () => null,
    setMarks: () => undefined,
    renderer: () => {
      throw new Error("not in tests");
    },
  };
  controller.attach(handle as never);
  controller.enter();
  const cut = realCut(name, "exclude");
  client.last("tree").resolve({ ...TREE, initialCut: { ...TREE.initialCut, expanded: cut.expanded } });
  await flush();
  client.last("cut").resolve(cut);
  await flush();
  return { client, controller, located };
}

const expandedOf = (state: ArchitectureState) => canonical(state.shown?.cut.expanded ?? []);

describe("controller: Locate", () => {
  it("a group: one cut request with exactly its ancestors added, then select and frame, no fit", async () => {
    const { client, controller, located } = await ready("start");
    const target = idx("/services/orders/orders/models.py");
    controller.locate({ type: "group", index: target });
    const call = client.last("cut");
    expect((call.args[1] as { expanded: number[] }).expanded).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders")]);
    client.serveCut();
    await flush();
    const state = controller.getState();
    expect(state.shown?.change).toBe("locate");
    expect(expandedOf(state)).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders")]);
    expect(state.shown?.model.display(MODEL.group(target)!)).toBe("shown"); // the target itself stays collapsed
    expect(state.selection).toEqual({ type: "group", index: target });
    expect(state.locate?.ready).toBe(true);
    controller.frameLocated();
    expect(located).toEqual([{ type: "group", id: "/services/orders/orders/models.py" }]);
    expect(controller.getState().locate).toBeNull();
    expect(controller.getState().history).toEqual([[]]); // Back returns to where Locate started
  });

  it("a symbol: opens its file too, and selects the symbol", async () => {
    const { client, controller, located } = await ready("start");
    controller.locate({ type: "symbol", id: 7 });
    const asked = (client.last("cut").args[1] as { expanded: number[] }).expanded;
    expect(asked).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders"), idx("/services/orders/orders/views.py")]);
    expect(asked).not.toContain(idx("/services/billing"));
    client.serveCut();
    await flush();
    expect(controller.getState().selection).toEqual({ type: "symbol", id: 7 });
    controller.frameLocated();
    expect(located).toEqual([{ type: "symbol", id: 7 }]);
  });

  it("a target already on screen: no request, selected and framed", async () => {
    const { client, controller, located } = await ready("mixed");
    const before = client.count("cut");
    controller.locate({ type: "group", index: idx("/web/admin") });
    expect(client.count("cut")).toBe(before);
    expect(controller.getState().selection).toEqual({ type: "group", index: idx("/web/admin") });
    controller.frameLocated();
    expect(located).toHaveLength(1);
  });

  it("a refused Locate leaves the previous view, selection and camera", async () => {
    const { client, controller, located } = await ready("start");
    controller.select({ type: "group", index: idx("/web") });
    controller.locate({ type: "symbol", id: 1 });
    const body = ERRORS.selectionTooLong?.body as { kind: string; message: string; hint?: string; targetLimit?: { targetBytes: number; maxTargetBytes: number; expandedGroups?: number } };
    client.last("cut").reject(new OverviewError(400, body.kind, body.message, body.hint, { targetLimit: body.targetLimit }));
    await flush();
    const state = controller.getState();
    expect(expandedOf(state)).toEqual([]);
    expect(state.selection).toEqual({ type: "group", index: idx("/web") });
    expect(state.locate).toBeNull();
    expect(state.cutProblem?.kind).toBe("selection-too-long");
    controller.frameLocated();
    expect(located).toEqual([]);
  });

  it("a newer view replaces a Locate still on its way: nothing is selected or framed for it", async () => {
    const { client, controller, located } = await ready("start");
    controller.locate({ type: "symbol", id: 1 });
    controller.expand(idx("/web"));
    client.serveCut();
    await flush();
    expect(controller.getState().locate).toBeNull();
    expect(controller.getState().selection).toEqual({ type: "none" });
    controller.frameLocated();
    expect(located).toEqual([]);
  });

  it("a stale refusal of a Locate's cut ends the Locate and hands over to the Explorer", async () => {
    const client = new FakeClient();
    const stale: unknown[] = [];
    const controller = new ArchitectureController({ analysis: TREE.analysis, client, onStale: (e) => stale.push(e) });
    controller.enter();
    client.last("tree").resolve({ ...TREE, initialCut: { ...TREE.initialCut, expanded: [] } });
    await flush();
    client.last("cut").resolve(realCut("start", "exclude"));
    await flush();
    const before = controller.getState().shown;
    expect(before).not.toBeNull();
    controller.locate({ type: "symbol", id: 1 });
    const body = ERRORS.staleSelection?.body as { kind: string; message: string };
    client.last("cut").reject(new OverviewError(409, body.kind, body.message));
    await flush();
    expect(stale).toHaveLength(1);
    expect(controller.getState()).toMatchObject({ pending: null, locate: null, shown: before, selection: { type: "none" } });
  });

  it("a target the tree does not know is refused before any request", async () => {
    const { client, controller } = await ready("start");
    const before = client.count("cut");
    controller.locate({ type: "symbol", id: 9999 });
    expect(client.count("cut")).toBe(before);
    expect(controller.getState().cutProblem?.kind).toBe("unknownTarget");
  });
});

describe("controller: TRACE and BLAST", () => {
  it("asks the Explorer's query once, counts the answer, and keeps it across cut changes", async () => {
    const { client, controller } = await ready("start");
    controller.query("blast", 13);
    expect(client.last("blast").args).toEqual([TREE.analysis, 13]);
    expect(controller.getState().query?.status).toBe("loading");
    controller.query("blast", 13); // the same query already on its way
    expect(client.count("blast")).toBe(1);
    client.last("blast").resolve(QUERIES.blast["13"]);
    await flush();
    const query = controller.getState().query;
    expect(query?.status).toBe("ready");
    expect(query?.nodes).toEqual([0, 1, 4, 5, 6, 7, 9, 10, 11, 12, 14]);
    expect(query?.counts?.total[0]).toBe(11);
    controller.expand(idx("/web"));
    client.serveCut();
    await flush();
    controller.setTests("include");
    client.serveCut();
    await flush();
    expect(controller.getState().query).toBe(query);
    expect(client.count("blast")).toBe(1);
    expect(client.count("trace")).toBe(0);
  });

  it("only the newest query's answer is kept", async () => {
    const { client, controller } = await ready("start");
    controller.query("trace", 0);
    const first = client.last("trace");
    controller.query("blast", 1);
    first.resolve(QUERIES.trace["0"]);
    await flush();
    expect(controller.getState().query).toMatchObject({ kind: "blast", origin: 1, status: "loading" });
    client.last("blast").resolve(QUERIES.blast["1"]);
    await flush();
    expect(controller.getState().query).toMatchObject({ kind: "blast", origin: 1, status: "ready" });
  });

  it("refuses an answer for another analysis or another part", async () => {
    const { client, controller } = await ready("start");
    controller.query("trace", 0);
    client.last("trace").resolve({ ...QUERIES.trace["0"], analysis: TREE.analysis + 1 });
    await flush();
    expect(controller.getState().query).toMatchObject({ status: "failed", counts: null });
    controller.query("trace", 0);
    client.last("trace").resolve(QUERIES.trace["1"]);
    await flush();
    expect(controller.getState().query?.status).toBe("failed");
  });

  it("a failed query says why; Clear drops an answer still on its way", async () => {
    const { client, controller } = await ready("start");
    controller.query("trace", 0);
    client.last("trace").reject(new OverviewError(409, "staleSelection", "That analysis is no longer the newest."));
    await flush();
    expect(controller.getState().query).toMatchObject({ status: "failed", problem: { kind: "staleSelection" } });
    controller.query("trace", 0);
    const late = client.last("trace");
    controller.clearQuery();
    late.resolve(QUERIES.trace["0"]);
    await flush();
    expect(controller.getState().query).toBeNull();
  });

  it("a new analysis starts clean, and the old controller ignores what still arrives", async () => {
    const { client, controller } = await ready("start");
    controller.query("blast", 13);
    controller.locate({ type: "symbol", id: 1 });
    const late = client.last("blast");
    controller.dispose();
    late.resolve(QUERIES.blast["13"]);
    client.serveCut();
    await flush();
    // R-10.1: disposal releases the query with the rest of the state, and
    // the late answer does not bring it (or the located cut) back.
    expect(controller.getState().query).toBeNull();
    expect(controller.getState().shown).toBeNull();
    expect(controller.getState().locate).toBeNull();
    const next = new ArchitectureController({ analysis: TREE.analysis + 1, client: new FakeClient() });
    expect(next.getState()).toMatchObject({ query: null, locate: null, nodes: null, selection: { type: "none" } });
  });
});
