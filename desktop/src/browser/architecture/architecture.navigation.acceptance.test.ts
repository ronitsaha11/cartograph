/**
 * R-9 acceptance on real repositories, against running `cartograph-serve`
 * instances: search, Locate, TRACE and BLAST counted by group, and Gaps and
 * Diagnostics filtered to a group. Skipped unless `R8_SERVERS` names the
 * servers file `architecture_acceptance.py` writes (the same one the R-8
 * acceptance reads). `R9_OUT`, when set, receives the figures as JSON.
 *
 * The product code (`navigation.ts`, the controller) is checked against an
 * independent calculation, made here differently:
 *
 * - group membership is taken top-down, as the set of descendants of each
 *   group built from the tree's `parent` links, not by walking up from a node;
 * - a file group is matched to the report by its path (`/` + file);
 * - TRACE and BLAST results are read as Rust returned them, and their
 *   direction is checked against the analysis's own edges.
 *
 * The servers are only read: no analysis is started here.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";

import { OverviewClient } from "../../overview/client";
import type { OverviewTree, TestFilter } from "../../overview/types";
import type { AnalysisPayload, BlastResult, EvidenceRecord, SceneEdge } from "../../session";
import type { AnalysisReport, TraceHop, TraceResult } from "../api";
import { type ArchitectureClient, ArchitectureController, type ArchitectureState } from "./controller";
import { canonical, CutModel, requestFigures, TreeModel } from "./model";
import {
  blastDepths,
  decisionsIn,
  diagnosticsIn,
  type LocateTarget,
  locateSet,
  NodeIndex,
  parseQuery,
  projectOnCut,
  reachedNodes,
  revealing,
  searchGroups,
  searchSymbols,
  subtreeCounts,
  whereIn,
} from "./navigation";

const SERVERS = process.env.R8_SERVERS;
const servers: Record<string, { port: number; token: string }> = SERVERS ? JSON.parse(readFileSync(SERVERS, "utf8")) : {};
const results: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  results[key] = value;
  if (process.env.R9_OUT) writeFileSync(process.env.R9_OUT, JSON.stringify(results, null, 2));
};
const TIMEOUT = 30 * 60 * 1000;
const NAMES = ["readme", "autogpt", "plane", "airflow"] as const;

// ── Statistics ─────────────────────────────────────────────────────────

function stats(samples: number[]): { n: number; median: number; p95: number; max: number } {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? 0;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, median: r(at(0.5)), p95: r(at(0.95)), max: r(s[s.length - 1] ?? 0) };
}

/** `fn` timed `reps` times after `warm` unmeasured runs, in ms. */
function timed(fn: () => unknown, reps = 30, warm = 5): number[] {
  for (let i = 0; i < warm; i++) fn();
  const out: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    fn();
    out.push(performance.now() - t);
  }
  return out;
}

// ── A live dataset ─────────────────────────────────────────────────────

class Live {
  readonly base: string;
  readonly overview: OverviewClient;
  private readonly token: string;
  analysis!: AnalysisPayload;
  report!: AnalysisReport;
  tree!: OverviewTree;
  model!: TreeModel;
  nodes!: NodeIndex;
  /** Group index → every group index in its subtree (itself included), built top-down. */
  descendants!: Set<number>[];
  groupIndexById!: Map<string, number>;
  nodeGroup!: Map<number, number>;
  nodeTest!: Map<number, string>;
  edges!: Map<number, SceneEdge>;
  /** Server round trips, in ms, by route. */
  readonly network: Record<string, number[]> = {};

  constructor(readonly name: string) {
    const s = servers[name];
    if (s === undefined) throw new Error(`no server ${name}`);
    this.base = `http://127.0.0.1:${s.port}`;
    this.token = s.token;
    this.overview = new OverviewClient(s.token, this.base);
  }

  async json<T>(path: string, route = path.split("?")[0] ?? path): Promise<T> {
    const t = performance.now();
    const r = await fetch(this.base + path, { headers: { "X-Cartograph-Session": this.token } });
    const text = await r.text();
    (this.network[route] ??= []).push(performance.now() - t);
    if (!r.ok) throw new Error(`${path.split("?")[0]}: ${r.status} ${text}`);
    return JSON.parse(text) as T;
  }

  async load(): Promise<this> {
    this.analysis = await this.json("/api/analysis");
    this.report = await this.json("/api/report");
    this.tree = await this.overview.tree(this.analysis.analysis);
    this.model = new TreeModel(this.tree);
    this.nodes = new NodeIndex(this.model);
    this.groupIndexById = new Map(this.tree.groups.map((g) => [g.id, g.index]));
    const children: number[][] = this.tree.groups.map(() => []);
    for (const g of this.tree.groups) {
      if (g.parent !== null) children[this.groupIndexById.get(g.parent) ?? -1]?.push(g.index);
    }
    // Top-down: each group's subtree, by depth-first search from it.
    this.descendants = this.tree.groups.map((g) => {
      const out = new Set<number>();
      const stack = [g.index];
      while (stack.length > 0) {
        const i = stack.pop() as number;
        out.add(i);
        stack.push(...(children[i] ?? []));
      }
      return out;
    });
    this.nodeGroup = new Map(this.tree.nodes.map((n) => [n.id, this.groupIndexById.get(n.group) ?? -1]));
    this.nodeTest = new Map(this.tree.nodes.map((n) => [n.id, n.test]));
    this.edges = new Map(this.analysis.scene.edges.map((e) => [e.id, e]));
    return this;
  }

  /** The file group of a report path, read as `/` + path. */
  fileGroup(file: string): number | undefined {
    return this.groupIndexById.get(`/${file}`);
  }

  client(counter: Record<string, number> = {}, cuts: number[][] = []): ArchitectureClient {
    const bump = (k: string) => (counter[k] = (counter[k] ?? 0) + 1);
    return {
      tree: (a, o) => (bump("tree"), this.overview.tree(a, o)),
      cut: (t, sel, tests, o) => {
        bump("cut");
        if ("expanded" in sel) cuts.push([...sel.expanded]);
        const began = performance.now();
        return this.overview.cut(t, sel, tests, o).finally(() => (this.network["/api/overview/cut"] ??= []).push(performance.now() - began));
      },
      members: (t, k, tests, off, lim, o) => (bump("members"), this.overview.members(t, k, tests, off, lim, o)),
      evidence: (a, e) => (bump("evidence"), this.json<EvidenceRecord>(`/api/evidence?analysis=${a}&edge=${e}`)),
      trace: (a, n) => (bump("trace"), this.json<TraceResult>(`/api/trace?analysis=${a}&node=${n}`)),
      blast: (a, n) => (bump("blast"), this.json<BlastResult>(`/api/blast?analysis=${a}&node=${n}`)),
    };
  }
}

const datasets = new Map<string, Live>();
async function open(name: string): Promise<Live> {
  const known = datasets.get(name);
  if (known !== undefined) return known;
  const live = await new Live(name).load();
  datasets.set(name, live);
  return live;
}

/** Resolves when `pred` holds for the controller's state. */
function until(controller: ArchitectureController, pred: (s: ArchitectureState) => boolean, ms = 120000): Promise<ArchitectureState> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const s = controller.getState();
      if (pred(s)) {
        stop();
        clearTimeout(timer);
        resolve(s);
      }
    };
    const stop = controller.subscribe(check);
    const timer = setTimeout(() => {
      stop();
      reject(new Error("timed out waiting for the controller"));
    }, ms);
    check();
  });
}
const idle = (s: ArchitectureState) => s.shown !== null && s.pending === null;

async function ready(live: Live, counter: Record<string, number> = {}, cuts: number[][] = []) {
  const located: unknown[] = [];
  const fits: number[] = [];
  const controller = new ArchitectureController({ analysis: live.analysis.analysis, client: live.client(counter, cuts) });
  controller.attach({
    fit: () => fits.push(1),
    locate: (t: unknown) => (located.push(t), true),
    cameraState: () => ({ x: 0, y: 0, ratio: 1, angle: 0 }),
    restoreCamera: () => undefined,
    zoom: () => undefined,
    scene: () => null,
    setMarks: () => undefined,
    renderer: () => {
      throw new Error("not here");
    },
  } as never);
  controller.enter();
  await until(controller, idle);
  return { controller, located, fits };
}

// ── Independent counts ─────────────────────────────────────────────────

/** Per group, how many of `ids` are in its subtree (top-down sets), and how many of those are in test paths. */
function independentCounts(live: Live, ids: readonly number[]): { total: number[]; test: number[] } {
  const total = live.tree.groups.map(() => 0);
  const test = live.tree.groups.map(() => 0);
  const unique = [...new Set(ids)];
  live.tree.groups.forEach((g) => {
    const set = live.descendants[g.index] as Set<number>;
    for (const id of unique) {
      const leaf = live.nodeGroup.get(id);
      if (leaf !== undefined && set.has(leaf)) {
        total[g.index] = (total[g.index] ?? 0) + 1;
        if (live.nodeTest.get(id) === "test") test[g.index] = (test[g.index] ?? 0) + 1;
      }
    }
  });
  return { total, test };
}

function traceNodes(steps: readonly TraceHop[], out: number[] = []): number[] {
  for (const h of steps) {
    out.push(h.to);
    traceNodes(h.next, out);
  }
  return out;
}

/** Every hop follows an analysis edge from its parent to its node (dependent → dependency). */
function checkTraceDirection(live: Live, trace: TraceResult): number {
  let hops = 0;
  const walk = (from: number, steps: readonly TraceHop[], depth: number) => {
    for (const h of steps) {
      const e = live.edges.get(h.edge);
      expect(e, `edge ${h.edge}`).toBeDefined();
      expect(e?.source).toBe(from);
      expect(e?.target).toBe(h.to);
      expect(depth).toBeLessThanOrEqual(trace.maxDepth);
      hops += 1;
      walk(h.to, h.next, depth + 1);
    }
  };
  walk(trace.from, trace.steps, 1);
  return hops;
}

/** Every reached node depends on the target: its `via` edge leaves it towards the target, one depth nearer. */
function checkBlastDirection(live: Live, blast: BlastResult): void {
  const depth = new Map(blast.reached.map((r) => [r.node, r.depth]));
  expect(depth.has(blast.target)).toBe(false);
  for (const r of blast.reached) {
    expect(r.depth).toBeGreaterThanOrEqual(1);
    const e = live.edges.get(r.via);
    expect(e, `via ${r.via}`).toBeDefined();
    expect(e?.source).toBe(r.node);
    if (r.depth === 1) expect(e?.target).toBe(blast.target);
    else expect(depth.get(e?.target ?? -1)).toBe(r.depth - 1);
  }
}

/** Representative symbols: the most depended-on, the most depending, and two from the middle. */
function representatives(live: Live): number[] {
  const inDeg = new Map<number, number>();
  const outDeg = new Map<number, number>();
  for (const e of live.analysis.scene.edges) {
    inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);
    outDeg.set(e.source, (outDeg.get(e.source) ?? 0) + 1);
  }
  const placed = live.tree.nodes.map((n) => n.id);
  const by = (m: Map<number, number>) => [...placed].sort((a, b) => (m.get(b) ?? 0) - (m.get(a) ?? 0) || a - b);
  const mid = placed[Math.floor(placed.length / 2)] as number;
  const quarter = placed[Math.floor(placed.length / 4)] as number;
  return [...new Set([...by(inDeg).slice(0, 3), ...by(outDeg).slice(0, 3), mid, quarter])];
}

/** Every placed node, most edges in the query's direction first: where to look further for a spread result. */
function ranked(live: Live, kind: "trace" | "blast"): number[] {
  const deg = new Map<number, number>();
  for (const e of live.analysis.scene.edges) {
    const k = kind === "trace" ? e.source : e.target;
    deg.set(k, (deg.get(k) ?? 0) + 1);
  }
  return live.tree.nodes.map((n) => n.id).sort((a, b) => (deg.get(b) ?? 0) - (deg.get(a) ?? 0) || a - b);
}

/** Every result node is counted exactly once on a cut: by one shown group holding it, or drawn as a symbol. */
function placedOnce(live: Live, cut: CutModel, ids: readonly number[]): boolean {
  const shown = [...cut.shownGroups].map((id) => live.groupIndexById.get(id) as number);
  return ids.every((id) => {
    const leaf = live.nodeGroup.get(id) ?? -1;
    const holders = shown.filter((g) => live.descendants[g]?.has(leaf)).length;
    return holders + (cut.shownSymbols.has(id) ? 1 : 0) === 1;
  });
}

// ── The tests ──────────────────────────────────────────────────────────

describe.skipIf(SERVERS === undefined)("R-9 acceptance on real repositories", () => {
  it("every server answers the overview, analysis, report, TRACE and BLAST, for one analysis", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const live = await open(name);
      const node = live.tree.nodes[0]?.id ?? 0;
      const trace = await live.json<TraceResult>(`/api/trace?analysis=${live.analysis.analysis}&node=${node}`);
      const blast = await live.json<BlastResult>(`/api/blast?analysis=${live.analysis.analysis}&node=${node}`);
      expect(live.report.analysis).toBe(live.analysis.analysis);
      expect(live.tree.analysis).toBe(live.analysis.analysis);
      expect(trace.analysis).toBe(live.analysis.analysis);
      expect(blast.analysis).toBe(live.analysis.analysis);
      // The tree places every node of the analysis, and agrees with the report's file for it.
      expect(new Set(live.tree.nodes.map((n) => n.id))).toEqual(new Set(live.analysis.scene.nodes.map((n) => n.id)));
      for (const n of live.report.nodes) {
        if (n.file === undefined || n.file === null) continue;
        expect(live.model.group(live.nodeGroup.get(n.id) ?? -1)?.id, `node ${n.id}`).toBe(`/${n.file}`);
      }
      out[name] = {
        analysis: live.analysis.analysis,
        nodes: live.tree.nodes.length,
        groups: live.tree.groups.length,
        decisions: live.report.decisions.length,
        diagnostics: live.report.diagnostics.length,
        ormAmbiguous: live.report.ormAmbiguous.length,
        maxDepth: trace.maxDepth,
      };
    }
    record("servers", out);
  });

  // ── Search ───────────────────────────────────────────────────────────

  it("Plane: `get` lists the 64 declarations, each with its NodeId, group path, file and line", { timeout: TIMEOUT }, async () => {
    const live = await open("plane");
    const scene = live.analysis.scene.nodes;
    const results = searchSymbols(scene, live.nodes, parseQuery("get"));
    const gets = results.filter((r) => r.label === "get");
    expect(scene.filter((n) => n.label === "get")).toHaveLength(64);
    expect(gets).toHaveLength(64);
    // Exact names first (findNodes' ranking), then the rest.
    expect(results.slice(0, 64).every((r) => r.label === "get")).toBe(true);
    const where = new Map(live.report.nodes.map((n) => [n.id, n]));
    const lines = new Set<string>();
    for (const r of gets) {
      const n = where.get(r.id);
      expect(n?.file, `node ${r.id}`).toBeDefined();
      // Its group is the tree's, and the tree's group is the report's file.
      expect(r.group).toBe(live.nodeGroup.get(r.id));
      expect(live.model.group(r.group)?.id).toBe(`/${n?.file}`);
      expect(r.path).toBe(n?.file);
      lines.add(`${n?.file}:${n?.line}`);
    }
    expect(lines.size).toBe(64);
    expect(new Set(gets.map((r) => r.id)).size).toBe(64);
    const paths = new Set(gets.map((r) => r.path));

    // `get apps/api`: the same names, narrowed to paths containing `apps/api`.
    const narrowed = searchSymbols(scene, live.nodes, parseQuery("get apps/api")).filter((r) => r.label === "get");
    const expected = gets.filter((r) => (where.get(r.id)?.file ?? "").includes("apps/api")).map((r) => r.id).sort((a, b) => a - b);
    expect(narrowed.map((r) => r.id).sort((a, b) => a - b)).toEqual(expected);
    // Every Plane `get` is under apps/api: the path keeps all 64. Deeper paths narrow, by the same rule.
    expect(expected.length).toBe(64);
    const deeper: Record<string, number> = {};
    for (const q of ["apps/api/plane/app", "authentication", "plane/space", "apps/web"]) {
      const got = searchSymbols(scene, live.nodes, parseQuery(`get ${q}`)).filter((r) => r.label === "get").map((r) => r.id).sort((a, b) => a - b);
      const want = gets.filter((r) => (where.get(r.id)?.file ?? "").includes(q)).map((r) => r.id).sort((a, b) => a - b);
      expect(got, q).toEqual(want);
      deeper[q] = got.length;
    }
    expect(deeper["apps/api/plane/app"]).toBeLessThan(64);

    // `apps/api`: the project group, first; every group result's parent is its tree parent.
    const groups = searchGroups(live.model, parseQuery("apps/api"));
    expect(groups[0]).toMatchObject({ id: "/apps/api", kind: "project" });
    for (const g of groups) {
      const tg = live.model.group(g.index);
      const parent = tg?.parent === null || tg?.parent === undefined ? undefined : live.model.groupById(tg.parent);
      expect(g.parent).toBe(parent === undefined ? null : parent.path === "" ? parent.label : parent.path);
      expect(g.id).toBe(tg?.id);
    }
    // Locate from the first result: the request opens exactly its ancestors (and file for a symbol).
    const first = gets[0];
    if (first === undefined) throw new Error("no result");
    const needed = revealing(live.nodes, { type: "symbol", id: first.id }) ?? [];
    const indep = [...live.descendants.entries()].filter(([g, set]) => g !== 0 && set.has(first.group)).map(([g]) => g);
    expect(needed).toEqual(canonical(indep));
    record("planeGet", {
      results: results.length,
      exact: gets.length,
      distinctFiles: paths.size,
      distinctFileLines: lines.size,
      narrowedByAppsApi: narrowed.length,
      narrowedDeeper: deeper,
      appsApiFirst: groups[0]?.id,
      sample: gets.slice(0, 5).map((r) => ({ id: r.id, path: r.path, line: where.get(r.id)?.line })),
    });
  });

  it("all four: symbol and group-path search find what they name; timings", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const live = await open(name);
      const scene = live.analysis.scene.nodes;
      const placed = scene.filter((n) => live.nodeGroup.has(n.id));
      // Queries chosen deterministically: every k-th label and group path.
      const labels = placed.filter((_, i) => i % Math.max(1, Math.floor(placed.length / 10)) === 0).slice(0, 10).map((n) => n.label);
      const groups = live.tree.groups.filter((g) => g.path !== "");
      const paths = groups.filter((_, i) => i % Math.max(1, Math.floor(groups.length / 6)) === 0).slice(0, 6).map((g) => g.path);
      for (const label of labels) {
        const found = searchSymbols(scene, live.nodes, parseQuery(label));
        expect(found.some((r) => r.label === label), label).toBe(true);
      }
      for (const path of paths) {
        const found = searchGroups(live.model, parseQuery(path));
        expect(found[0]?.path, path).toBe(path);
      }
      const symbolQueries = [...labels, "get", "a", "se", ...labels.slice(0, 3).map((l, i) => `${l} ${(paths[i] ?? "").split("/")[0] ?? ""}`)];
      const groupQueries = [...paths, "src", "a", "/"];
      const sym = symbolQueries.flatMap((q) => timed(() => searchSymbols(scene, live.nodes, parseQuery(q))));
      const grp = groupQueries.flatMap((q) => timed(() => searchGroups(live.model, parseQuery(q))));
      out[name] = { symbolQueries: symbolQueries.length, groupQueries: groupQueries.length, symbolSearchMs: stats(sym), groupSearchMs: stats(grp), nodes: scene.length, groups: live.tree.groups.length };
    }
    record("search", out);
  });

  // ── Locate ───────────────────────────────────────────────────────────

  it("Locate opens only the target's ancestors (and file), selects it, frames it, never fits", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown[]> = {};
    for (const name of NAMES) {
      const live = await open(name);
      const groups = live.tree.groups;
      const deepest = (kind: string) => [...groups].filter((g) => g.kind === kind).sort((a, b) => b.depth - a.depth || a.index - b.index)[0];
      const project = [...groups].filter((g) => g.kind === "project").sort((a, b) => b.counts.parts.total - a.counts.parts.total || a.index - b.index)[0];
      const file = deepest("file");
      const folder = deepest("folder");
      const symbolInFile = live.tree.nodes.filter((n) => live.nodeGroup.get(n.id) === file?.index)[0] ?? live.tree.nodes[live.tree.nodes.length - 1];
      const targets: [string, LocateTarget][] = [];
      if (folder !== undefined) targets.push(["deep folder", { type: "group", index: folder.index }]);
      if (project !== undefined) targets.push(["project", { type: "group", index: project.index }]);
      if (file !== undefined) targets.push(["file", { type: "group", index: file.index }]);
      if (symbolInFile !== undefined) targets.push(["symbol", { type: "symbol", id: symbolInFile.id }]);
      out[name] = [];
      for (const [what, target] of targets) {
        const cuts: number[][] = [];
        const { controller, located, fits } = await ready(live, {}, cuts);
        const before = canonical(controller.getState().shown?.cut.expanded ?? []);
        const beforeCuts = cuts.length;
        const began = performance.now();
        controller.locate(target);
        const after = await until(controller, (s) => idle(s) && (s.locate === null || s.locate.ready));
        const ms = performance.now() - began;
        controller.frameLocated();
        // The independent expectation: the groups whose subtree holds the target, below the repository.
        const leaf = target.type === "group" ? target.index : (live.nodeGroup.get(target.id) as number);
        const ancestors = [...live.descendants.entries()].filter(([g, set]) => g !== 0 && set.has(leaf) && (target.type === "symbol" || g !== leaf)).map(([g]) => g);
        const want = canonical([...before, ...ancestors]);
        const requested = cuts.slice(beforeCuts);
        expect(requested.length, `${name} ${what}: requests`).toBeLessThanOrEqual(1);
        if (requested.length === 1) expect(canonical(requested[0] ?? [])).toEqual(want);
        expect(canonical(after.shown?.cut.expanded ?? [])).toEqual(want);
        expect(after.shown?.change === "locate" || requested.length === 0).toBe(true);
        // Siblings stay collapsed: nothing opened that is not an ancestor or was open before.
        const opened = canonical(after.shown?.cut.expanded ?? []).filter((g) => !before.includes(g));
        for (const g of opened) expect(ancestors).toContain(g);
        // The target: shown (a group stays collapsed) or drawn (a symbol), and selected.
        if (target.type === "group") {
          const g = live.model.group(target.index);
          if (g === undefined) throw new Error("no group");
          // Locate adds ancestors and closes nothing: a group the view had open stays open; otherwise it is shown collapsed.
          expect(after.shown?.model.display(g), `${name} ${what}`).toBe(before.includes(target.index) ? "opened" : "shown");
          expect(after.selection).toEqual({ type: "group", index: target.index });
        } else {
          expect(after.shown?.model.shownSymbols.has(target.id)).toBe(true);
          expect(after.selection).toEqual({ type: "symbol", id: target.id });
        }
        expect(located).toHaveLength(1);
        expect(fits).toHaveLength(0);
        out[name]?.push({ what, target, id: target.type === "group" ? live.model.group(target.index)?.id : undefined, wasOpen: target.type === "group" && before.includes(target.index), opened: opened.length, requests: requested.length, cutMs: Math.round(ms * 10) / 10, elements: after.shown?.cut.elements?.length ?? null });
        controller.dispose();
      }
    }
    record("locate", out);
  });

  it("Locate after Locate keeps the earlier expansions; Locate's set is computed in microseconds", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of ["plane", "airflow"] as const) {
      const live = await open(name);
      const { controller } = await ready(live);
      const files = live.tree.groups.filter((g) => g.kind === "file");
      const a = files[0];
      const b = files[files.length - 1];
      if (a === undefined || b === undefined) throw new Error("no files");
      controller.locate({ type: "group", index: a.index });
      await until(controller, (s) => idle(s) && (s.locate === null || s.locate.ready));
      controller.frameLocated();
      const first = canonical(controller.getState().shown?.cut.expanded ?? []);
      controller.locate({ type: "group", index: b.index });
      await until(controller, (s) => idle(s) && (s.locate === null || s.locate.ready));
      const second = canonical(controller.getState().shown?.cut.expanded ?? []);
      for (const g of first) expect(second).toContain(g);
      const sets = timed(() => locateSet(live.nodes, first, { type: "group", index: b.index }), 50);
      out[name] = { firstExpanded: first.length, secondExpanded: second.length, locateSetMs: stats(sets) };
      controller.dispose();
    }
    record("locateChain", out);
  });

  it("a refused Locate leaves the previous view, selection and camera", { timeout: TIMEOUT }, async () => {
    const live = await open("plane");
    // The cut for Locate is sent for an analysis the server does not hold; the server's refusal is real.
    const client = live.client();
    const stale: ArchitectureClient = { ...client, cut: (t, sel, tests, o) => client.cut({ ...t, analysis: t.analysis + 1000 }, sel, tests, o) };
    const stale_: unknown[] = [];
    const controller = new ArchitectureController({ analysis: live.analysis.analysis, client: { ...client }, onStale: (e) => stale_.push(e) });
    controller.enter();
    await until(controller, idle);
    const located: unknown[] = [];
    controller.attach({ locate: (t: unknown) => (located.push(t), true), fit: () => located.push("fit") } as never);
    const apps = live.groupIndexById.get("/apps/api") as number;
    controller.select({ type: "group", index: apps });
    const before = controller.getState();
    // Swap in the refusing client for the next request only.
    (controller as unknown as { client: ArchitectureClient }).client = stale;
    const target = live.tree.nodes[0]?.id ?? 0;
    controller.locate({ type: "symbol", id: target });
    const after = await until(controller, (s) => s.pending === null && s.locate === null);
    // A stale refusal hands over to the Explorer (which loads the newest analysis); nothing here changes.
    expect(stale_).toHaveLength(1);
    expect(after.shown).toBe(before.shown);
    expect(after.selection).toEqual({ type: "group", index: apps });
    expect(after.locate).toBeNull();
    controller.frameLocated();
    expect(located).toEqual([]);
    const e = stale_[0] as { status?: number; kind?: string };
    record("refusedLocate", { status: e.status, kind: e.kind, shownUnchanged: after.shown === before.shown, selection: after.selection });
    controller.dispose();
  });

  // ── TRACE and BLAST ──────────────────────────────────────────────────

  for (const kind of ["trace", "blast"] as const) {
    it(`${kind.toUpperCase()}: unique NodeIds counted per subtree, as an independent count finds them, on every cut`, { timeout: TIMEOUT }, async () => {
      const out: Record<string, unknown> = {};
      for (const name of ["autogpt", "plane", "airflow", "readme"] as const) {
        const live = await open(name);
        const rows: unknown[] = [];
        let multiBranch = 0;
        // The representatives, then (until a result spreads over sibling groups) the next most connected nodes, up to 200 queries.
        const queue = representatives(live);
        const more = ranked(live, kind).filter((x) => !queue.includes(x));
        for (let i = 0; i < queue.length; i++) {
          const node = queue[i] as number;
          const raw =
            kind === "trace"
              ? await live.json<TraceResult>(`/api/trace?analysis=${live.analysis.analysis}&node=${node}`)
              : await live.json<BlastResult>(`/api/blast?analysis=${live.analysis.analysis}&node=${node}`);
          expect(raw.analysis).toBe(live.analysis.analysis);
          let listed: number;
          if (kind === "trace") {
            const t = raw as TraceResult;
            expect(t.from).toBe(node);
            expect(t.maxDepth).toBe(10);
            listed = checkTraceDirection(live, t);
          } else {
            const b = raw as BlastResult;
            expect(b.target).toBe(node);
            checkBlastDirection(live, b);
            listed = b.reached.length;
          }
          const { origin, nodes } = reachedNodes(kind, raw as never);
          expect(origin).toBe(node);
          const independent = new Set(kind === "trace" ? traceNodes((raw as TraceResult).steps) : (raw as BlastResult).reached.map((r) => r.node));
          independent.delete(node);
          expect(nodes).toEqual([...independent].sort((a, b) => a - b));
          const counts = subtreeCounts(live.nodes, nodes);
          const ind = independentCounts(live, nodes);
          expect(Array.from(counts.total)).toEqual(ind.total);
          expect(Array.from(counts.test)).toEqual(ind.test);
          expect(counts.unplaced).toEqual([]);
          expect(counts.total[0]).toBe(nodes.length);
          // A group whose count is spread over two or more children.
          const spread = live.tree.groups.some((g) => (live.model.children[g.index] ?? []).filter((c) => (counts.total[c] ?? 0) > 0).length >= 2);
          if (spread) multiBranch += 1;
          // File groups agree with the report's files.
          const fileOf = new Map(live.report.nodes.map((n) => [n.id, n.file]));
          for (const id of nodes) {
            const f = fileOf.get(id);
            if (f !== undefined && f !== null) expect((counts.total[live.fileGroup(f) ?? -1] ?? 0) > 0).toBe(true);
          }
          if (kind === "blast") {
            const tally = new Map<number, number>();
            for (const r of (raw as BlastResult).reached) tally.set(r.depth, (tally.get(r.depth) ?? 0) + 1);
            expect(blastDepths(raw as BlastResult)).toEqual([...tally.entries()].sort((a, b) => a[0] - b[0]));
          }
          // Projection on cuts: the initial cut, the cut opening the busiest result group's ancestors, and expand-all where allowed.
          const busiest = live.tree.groups.filter((g) => g.kind !== "repository" && (counts.total[g.index] ?? 0) > 0).sort((a, b) => (counts.total[b.index] ?? 0) - (counts.total[a.index] ?? 0) || b.depth - a.depth)[0];
          const sets: number[][] = [live.tree.initialCut.expanded.slice()];
          if (busiest !== undefined) sets.push(canonical([...live.tree.initialCut.expanded, ...(revealing(live.nodes, { type: "group", index: busiest.index }) ?? []), busiest.index]));
          const cutRows: unknown[] = [];
          for (const expanded of sets) {
            for (const tests of ["exclude", "include"] as TestFilter[]) {
              const cut = new CutModel(await live.overview.cut(live.tree, { expanded }, tests));
              const projection = projectOnCut(live.nodes, cut, counts, nodes, tests);
              expect(projection.placed).toBe(nodes.length);
              expect(placedOnce(live, cut, nodes)).toBe(true);
              for (const g of projection.groups) {
                expect(g.total).toBe(ind.total[g.index]);
                expect(g.count).toBe(tests === "exclude" ? (ind.total[g.index] ?? 0) - (ind.test[g.index] ?? 0) : ind.total[g.index]);
              }
              const fromGroups = projection.groups.reduce((s, g) => s + g.total, 0);
              expect(fromGroups + projection.symbols.length).toBe(nodes.length);
              cutRows.push({ expanded: expanded.length, tests, groups: projection.groups.length, symbols: projection.symbols.length });
            }
          }
          rows.push({ node, label: live.analysis.scene.nodes.find((n) => n.id === node)?.label, listed, unique: nodes.length, test: counts.testSize, groupsCounted: ind.total.filter((x) => x > 0).length, spread, cuts: cutRows });
          if (i === queue.length - 1 && multiBranch === 0 && name !== "readme" && queue.length < 200) {
            const next = more.shift();
            if (next !== undefined) queue.push(next);
          }
        }
        if (name !== "readme") expect(multiBranch, `${name}: a result spread over sibling groups`).toBeGreaterThan(0);
        out[name] = { queries: rows.length, multiBranch, rows };
      }
      record(kind, out);
    });
  }

  it("TRACE and BLAST: the query runs once; cut and filter changes reproject without asking again", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of ["plane", "airflow", "autogpt"] as const) {
      const live = await open(name);
      const counter: Record<string, number> = {};
      const { controller } = await ready(live, counter);
      const node = representatives(live)[0] as number;
      for (const kind of ["trace", "blast"] as const) {
        controller.query(kind, node);
        controller.query(kind, node); // the same query, still on its way: not sent twice
        const s = await until(controller, (st) => st.query?.status === "ready" || st.query?.status === "failed");
        expect(s.query?.status).toBe("ready");
        const query = s.query;
        const sent = counter[kind];
        expect(sent).toBe(1);
        // Open two groups holding results, close one, flip the filter both ways.
        const holders = live.tree.groups.filter((g) => g.kind !== "repository" && g.counts.revealed > 0 && (query?.counts?.total[g.index] ?? 0) > 0).slice(0, 2);
        for (const g of holders) {
          controller.expand(g.index);
          await until(controller, idle);
        }
        if (holders[0] !== undefined) {
          controller.collapse(holders[0].index);
          await until(controller, idle);
        }
        controller.setTests("include");
        await until(controller, idle);
        controller.setTests("exclude");
        await until(controller, idle);
        expect(controller.getState().query).toBe(query);
        expect(counter[kind]).toBe(1);
        const shown = controller.getState().shown;
        if (shown === null || query?.counts === null || query === null) throw new Error("no state");
        expect(projectOnCut(live.nodes, shown.model, query.counts, query.nodes, shown.cut.tests).placed).toBe(query.nodes.length);
        const projMs = timed(() => projectOnCut(live.nodes, shown.model, query.counts as never, query.nodes, shown.cut.tests), 30);
        const countMs = timed(() => subtreeCounts(live.nodes, query.nodes), 30);
        out[`${name}-${kind}`] = { node, unique: query.nodes.length, requests: counter[kind], cutChanges: holders.length + 3, countMs: stats(countMs), projectMs: stats(projMs), serverMs: stats(live.network[`/api/${kind}`] ?? []) };
        controller.clearQuery();
        counter[kind] = 0;
      }
      // A new analysis is a new controller (BrowserApp keys it on the analysis id): it starts with no query.
      controller.dispose();
      const next = new ArchitectureController({ analysis: live.analysis.analysis + 1, client: live.client() });
      expect(next.getState().query).toBeNull();
      expect(next.getState().locate).toBeNull();
    }
    record("queryLifecycle", out);
  });

  it("an answer for another analysis is refused, and the server refuses a stale query", { timeout: TIMEOUT }, async () => {
    const live = await open("plane");
    const node = representatives(live)[0] as number;
    // The server's own answer to a query for an analysis it does not hold.
    const r = await fetch(`${live.base}/api/trace?analysis=${live.analysis.analysis + 1000}&node=${node}`, { headers: { "X-Cartograph-Session": servers.plane?.token ?? "" } });
    const body = (await r.json()) as { kind?: string };
    // The controller refuses a well-formed answer that names another analysis.
    const client = live.client();
    const controller = new ArchitectureController({
      analysis: live.analysis.analysis,
      client: { ...client, trace: async (a, n) => ({ ...(await client.trace(a, n)), analysis: a + 1 }) },
    });
    controller.enter();
    await until(controller, idle);
    controller.query("trace", node);
    const s = await until(controller, (st) => st.query?.status !== "loading");
    expect(s.query?.status).toBe("failed");
    expect(s.query?.counts).toBeNull();
    record("staleQuery", { serverStatus: r.status, serverKind: body.kind, controller: s.query?.status });
    controller.dispose();
  });

  // ── Gaps ─────────────────────────────────────────────────────────────

  it("Gaps: every group's decisions are those whose clientFile is in its subtree, and agree with R-6's counts", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const live = await open(name);
      const decisions = live.report.decisions;
      const refused = decisions.filter((d) => d.status !== "strong" && d.status !== "exact");
      let checked = 0;
      for (const g of live.tree.groups) {
        const set = live.descendants[g.index] as Set<number>;
        const mine = decisionsIn(live.nodes, g.index, decisions);
        const indep = decisions.filter((d) => set.has(live.fileGroup(d.clientFile) ?? -1));
        expect(mine.length, g.id).toBe(indep.length);
        expect(mine.every((d, i) => d === indep[i])).toBe(true);
        const figures = requestFigures(g.counts.requests);
        expect(mine.length, `${g.id} vs R-6`).toBe(figures.total.total);
        expect(decisionsIn(live.nodes, g.index, refused).length, `${g.id} gaps`).toBe(figures.total.total - figures.connected.total);
        checked += 1;
      }
      // A candidate's file never assigns a decision: decisions whose candidates are in a group but whose clientFile is not.
      const byCandidate = live.tree.groups.filter((g) => g.kind === "project").map((g) => {
        const set = live.descendants[g.index] as Set<number>;
        return decisions.filter((d) => !set.has(live.fileGroup(d.clientFile) ?? -1) && d.candidates.some((c) => set.has(live.fileGroup(c.file) ?? -1))).length;
      });
      out[name] = { groupsChecked: checked, decisions: decisions.length, refused: refused.length, decisionsOnlyByCandidateFile: byCandidate.reduce((a, b) => a + b, 0) };
    }
    record("gapsAll", out);
  });

  it("AutoGPT: the frontend keeps its 289 unconnected requests, 224 in test paths, by clientFile; folder and file narrow it", { timeout: TIMEOUT }, async () => {
    const live = await open("autogpt");
    const decisions = live.report.decisions;
    const refused = decisions.filter((d) => d.status !== "strong" && d.status !== "exact");
    const front = live.groupIndexById.get("/autogpt_platform/frontend") as number;
    const backend = live.groupIndexById.get("/autogpt_platform/backend") as number;
    const mine = decisionsIn(live.nodes, front, decisions);
    const gaps = decisionsIn(live.nodes, front, refused);
    const frontGroup = live.model.group(front);
    if (frontGroup === undefined) throw new Error("no frontend group");
    const figures = requestFigures(frontGroup.counts.requests);
    expect(mine).toHaveLength(289);
    expect(gaps).toHaveLength(289);
    expect(figures.connected.total).toBe(0);
    expect(figures.total.test).toBe(224);
    // Independent: by the report's path.
    expect(decisions.filter((d) => d.clientFile.startsWith("autogpt_platform/frontend/"))).toHaveLength(289);
    // Candidates stay inside their decision, unchanged.
    for (const d of gaps) expect(decisions).toContain(d);
    const candidateFiles = new Set(gaps.flatMap((d) => d.candidates.map((c) => c.file)));
    const candidatesInBackend = [...candidateFiles].filter((f) => live.descendants[backend]?.has(live.fileGroup(f) ?? -1)).length;
    // The backend's own list does not take the frontend's decisions through their candidates.
    const backendList = decisionsIn(live.nodes, backend, refused);
    expect(backendList.some((d) => gaps.includes(d))).toBe(false);
    // Narrower: the frontend's folder child with most gaps, then its file with most gaps.
    const childOf = (scope: number, kind?: string) =>
      (live.model.children[scope] ?? [])
        .filter((c) => kind === undefined || live.model.group(c)?.kind === kind)
        .map((c) => ({ c, n: decisionsIn(live.nodes, c, refused).length }))
        .sort((a, b) => b.n - a.n || a.c - b.c)[0];
    let folder = childOf(front, "folder");
    const chain: string[] = [];
    while (folder !== undefined && folder.n > 0) {
      chain.push(live.model.group(folder.c)?.id ?? "?");
      const deeper = childOf(folder.c, "folder");
      if (deeper === undefined || deeper.n === 0) break;
      folder = deeper;
    }
    const folderIdx = folder?.c as number;
    const folderList = decisionsIn(live.nodes, folderIdx, refused);
    const fileBest = live.tree.groups
      .filter((g) => g.kind === "file" && live.descendants[folderIdx]?.has(g.index))
      .map((g) => ({ g: g.index, n: decisionsIn(live.nodes, g.index, refused).length }))
      .sort((a, b) => b.n - a.n || a.g - b.g)[0];
    const fileList = decisionsIn(live.nodes, fileBest?.g ?? -1, refused);
    expect(folderList.length).toBeLessThanOrEqual(gaps.length);
    expect(fileList.length).toBeLessThanOrEqual(folderList.length);
    for (const d of folderList) expect(gaps).toContain(d);
    for (const d of fileList) expect(folderList).toContain(d);
    expect(fileList.every((d) => live.fileGroup(d.clientFile) === fileBest?.g)).toBe(true);
    // `where`: the labels between the scope and the file, from the top-down sets.
    const whereRows = [...new Set(gaps.map((d) => d.clientFile))].slice(0, 400).map((file) => {
      const fg = live.fileGroup(file) as number;
      const between = live.tree.groups
        .filter((g) => g.index !== front && g.index !== fg && live.descendants[front]?.has(g.index) && live.descendants[g.index]?.has(fg))
        .sort((a, b) => a.depth - b.depth)
        .map((g) => g.label)
        .join(" › ");
      expect(whereIn(live.nodes, front, file)).toBe(between);
      return file;
    });
    const tFront = timed(() => decisionsIn(live.nodes, front, refused), 30);
    const tRoot = timed(() => decisionsIn(live.nodes, 0, refused), 30);
    record("autogptGaps", {
      frontend: { requests: mine.length, unconnected: gaps.length, connected: figures.connected.total, inTestPaths: figures.total.test },
      candidateFiles: candidateFiles.size,
      candidateFilesInBackend: candidatesInBackend,
      backendGaps: backendList.length,
      folder: { id: live.model.group(folderIdx)?.id, chain, gaps: folderList.length },
      file: { id: live.model.group(fileBest?.g ?? -1)?.id, gaps: fileList.length },
      whereChecked: whereRows.length,
      filterMs: { frontend: stats(tFront), repository: stats(tRoot) },
    });
  });

  // ── Diagnostics ──────────────────────────────────────────────────────

  it("Diagnostics: every group's records are those whose file is in its subtree, and agree with R-6's counts", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const live = await open(name);
      const diags = live.report.diagnostics;
      for (const g of live.tree.groups) {
        const set = live.descendants[g.index] as Set<number>;
        const mine = diagnosticsIn(live.nodes, g.index, diags);
        const indep = diags.filter((d) => set.has(live.fileGroup(d.file) ?? -1));
        expect(mine.length, g.id).toBe(indep.length);
        expect(mine.every((d, i) => d === indep[i])).toBe(true);
        expect(mine.length, `${g.id} vs R-6`).toBe(g.counts.diagnostics.total);
      }
      // Project → folder → file, narrowing, on the group with the most records at each level.
      const best = (scope: number, kinds: string[]) =>
        live.tree.groups
          .filter((g) => kinds.includes(g.kind) && g.index !== scope && live.descendants[scope]?.has(g.index))
          .map((g) => ({ g, n: diagnosticsIn(live.nodes, g.index, diags).length }))
          .sort((a, b) => b.n - a.n || a.g.index - b.g.index)[0];
      const project = best(0, ["project"]);
      const folder = project === undefined || project.n === 0 ? undefined : best(project.g.index, ["folder"]);
      const file = (folder ?? project) === undefined ? undefined : best((folder ?? project)?.g.index ?? 0, ["file"]);
      const levels = [project, folder, file].filter((x) => x !== undefined && x.n > 0) as { g: { index: number; id: string }; n: number }[];
      for (let i = 1; i < levels.length; i++) {
        const outer = diagnosticsIn(live.nodes, levels[i - 1]?.g.index ?? 0, diags);
        for (const d of diagnosticsIn(live.nodes, levels[i]?.g.index ?? 0, diags)) expect(outer).toContain(d);
      }
      const withoutLine = diags.filter((d) => d.line === undefined || d.line === null).length;
      const t = timed(() => diagnosticsIn(live.nodes, project?.g.index ?? 0, diags), 30);
      out[name] = {
        diagnostics: diags.length,
        withoutLine,
        levels: levels.map((l) => ({ id: l.g.id, records: l.n })),
        sample: diagnosticsIn(live.nodes, levels[levels.length - 1]?.g.index ?? 0, diags).slice(0, 3).map((d) => ({ file: d.file, line: d.line ?? null, severity: d.severity, kind: d.kind })),
        filterMs: stats(t),
      };
    }
    record("diagnostics", out);
  });

  it("records the server round trips measured above", () => {
    const out: Record<string, unknown> = {};
    for (const [name, live] of datasets) out[name] = Object.fromEntries(Object.entries(live.network).map(([k, v]) => [k, stats(v)]));
    record("network", out);
  });
});
