/**
 * R-10 validation measurements on live servers: B3 (payloads, parsing,
 * model conversion, scene construction), B5 (search and Locate preparation)
 * and the R-6 limits, for the four real repositories.
 *
 * Skipped unless `R10_SERVERS` names a JSON file mapping `readme`,
 * `autogpt`, `plane` and `airflow` to `{ port, token }` of running
 * `cartograph-serve` processes. Results are written to `R10_OUT` when set.
 * Nothing here changes a default or asks the server for anything the
 * Explorer would not ask for; the only non-default request is a tree with
 * explicit `budget` and `childThreshold`, which the contract allows and
 * never caches. Measures only: the assertions check that what was measured
 * is what was meant (the limits, verbatim coordinates, stable ids).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { buildOverview, TreeIndex } from "../../overview/build";
import { membersTarget } from "../../overview/client";
import { parseCutResult, parseMembersPage, parseOverviewTree } from "../../overview/contract";
import { largestWithin } from "../../overview/lab/select";
import type { CutResult, OverviewTree } from "../../overview/types";
import type { AnalysisPayload } from "../../session";
import { CutModel, TreeModel } from "./model";
import { locateSet, NodeIndex, parseQuery, searchGroups, searchSymbols } from "./navigation";

const SERVERS = process.env.R10_SERVERS;
const servers: Record<string, { port: number; token: string }> = SERVERS ? JSON.parse(readFileSync(SERVERS, "utf8")) : {};
const results: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  results[key] = value;
  if (process.env.R10_OUT) writeFileSync(process.env.R10_OUT, JSON.stringify(results, null, 2));
};
const TIMEOUT = 60 * 60 * 1000;
const NAMES = ["readme", "autogpt", "plane", "airflow"] as const;

/** The R-6 limits as the contract states them (experiment/api-contract.md). */
const R6_LIMITS = {
  maxCutElements: 2000,
  startSetCeiling: 5000,
  maxMembersPage: 500,
  maxCutRelationships: 10000,
  maxRequestTarget: 12288,
  maxTreeBytes: 33554432,
};

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] ?? 0;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, median: r(at(0.5)), p95: r(at(0.95)), min: r(s[0] ?? 0), max: r(s[s.length - 1] ?? 0) };
}

function timed(fn: () => unknown, reps: number, warm = 5): number[] {
  for (let i = 0; i < warm; i++) fn();
  const out: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    fn();
    out.push(performance.now() - t);
  }
  return out;
}

const gc = (globalThis as { gc?: () => void }).gc;
/** Heap retained by what `make` returns, in bytes, when the process exposes `gc` (else null). */
function retained(make: () => unknown): number | null {
  if (gc === undefined) return null;
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  const held = make();
  gc();
  gc();
  const after = process.memoryUsage().heapUsed;
  // Keep `held` alive until after the reading.
  if ((held as { length?: number }) === undefined) return null;
  return after - before;
}

interface Fetched {
  status: number;
  text: string;
  ms: number;
  encoding: string | null;
  contentLength: string | null;
}

class Live {
  readonly base: string;
  private readonly token: string;
  analysis!: AnalysisPayload;
  analysisId!: number;

  constructor(readonly name: string) {
    const s = servers[name];
    if (s === undefined) throw new Error(`no server ${name}`);
    this.base = `http://127.0.0.1:${s.port}`;
    this.token = s.token;
  }

  async get(path: string): Promise<Fetched> {
    const t = performance.now();
    const r = await fetch(this.base + path, { headers: { "X-Cartograph-Session": this.token, "Accept-Encoding": "gzip, br" } });
    const text = await r.text();
    return { status: r.status, text, ms: performance.now() - t, encoding: r.headers.get("content-encoding"), contentLength: r.headers.get("content-length") };
  }

  async load(): Promise<this> {
    const a = await this.get("/api/analysis");
    this.analysis = JSON.parse(a.text) as AnalysisPayload;
    this.analysisId = this.analysis.analysis;
    return this;
  }
}

function sizes(text: string) {
  const raw = Buffer.byteLength(text, "utf8");
  return { raw, gzip: gzipSync(text, { level: 6 }).length, brotli: brotliCompressSync(text).length };
}

function cutPath(analysis: number, expanded: readonly number[] | "all", tests: string): string {
  const sel = expanded === "all" ? "expandAll=true" : `expanded=${expanded.join(",")}`;
  return `/api/overview/cut?analysis=${analysis}&${sel}&tests=${tests}`;
}

/** The aggregate with the most members in a cut. */
function largestAggregate(cut: CutResult) {
  return [...cut.aggregates].sort((a, b) => b.count - a.count)[0];
}

describe.skipIf(SERVERS === undefined)("R-10 validation measurements", () => {
  const live = new Map<string, Live>();
  const trees = new Map<string, OverviewTree>();

  it("B3: tree, cut and members payloads, parse, conversion, scene construction; limits unchanged", { timeout: TIMEOUT }, async () => {
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const l = await new Live(name).load();
      live.set(name, l);
      const A = l.analysisId;
      const entry: Record<string, unknown> = { analysisNodes: l.analysis.scene.nodes.length, analysisEdges: l.analysis.scene.edges.length };

      // Tree: the first request on this server (built, then cached) and 30 cached ones.
      const first = await l.get(`/api/overview?analysis=${A}`);
      expect(first.status).toBe(200);
      const cached: number[] = [];
      for (let i = 0; i < 30; i++) cached.push((await l.get(`/api/overview?analysis=${A}`)).ms);
      const nonDefault: number[] = [];
      let nonDefaultBytes = 0;
      for (let i = 0; i < 10; i++) {
        const r = await l.get(`/api/overview?analysis=${A}&budget=30&childThreshold=8`);
        expect(r.status).toBe(200);
        nonDefault.push(r.ms);
        nonDefaultBytes = Buffer.byteLength(r.text);
      }
      const treeText = first.text;
      const tree = parseOverviewTree(JSON.parse(treeText));
      trees.set(name, tree);
      // The limits the server reports are R-6's.
      expect(tree.limits).toMatchObject(R6_LIMITS);
      const parse = timed(() => JSON.parse(treeText), 20, 3);
      const validate = timed(() => parseOverviewTree(JSON.parse(treeText)), 20, 3);
      const treeModel = timed(() => new TreeModel(tree), 20, 3);
      const nodeIndex = timed(() => new NodeIndex(new TreeModel(tree)), 20, 3);
      const treeIndex = timed(() => new TreeIndex(tree), 20, 3);
      entry.tree = {
        bytes: sizes(treeText),
        contentEncoding: first.encoding,
        firstRequestMs: Math.round(first.ms * 1000) / 1000,
        cachedMs: stats(cached),
        nonDefaultParamsMs: stats(nonDefault),
        nonDefaultBytes,
        groups: tree.groups.length,
        nodes: tree.nodes.length,
        limits: tree.limits,
        jsonParseMs: stats(parse),
        parseAndValidateMs: stats(validate),
        treeModelMs: stats(treeModel),
        treeModelPlusNodeIndexMs: stats(nodeIndex),
        treeIndexMs: stats(treeIndex),
        retainedBytes: {
          parsedTree: retained(() => JSON.parse(treeText)),
          treeModelAndNodeIndex: retained(() => new NodeIndex(new TreeModel(tree))),
          treeIndex: retained(() => new TreeIndex(tree)),
        },
      };

      // Cuts: initial, a representative step (the shown group with the most parts opened),
      // the largest within the element cap (as the R-7.1 bench chooses it), and everything.
      const index = new TreeIndex(tree);
      const model = new TreeModel(tree);
      const initial = tree.initialCut.expanded;
      const initialCut = parseCutResult(JSON.parse((await l.get(cutPath(A, initial, "exclude"))).text));
      const biggest = initialCut.elements
        .filter((e) => e.type === "group")
        .map((e) => model.tree.groups.find((g) => g.id === e.id))
        .filter((g) => g !== undefined)
        .filter((g) => (g?.counts.childGroups ?? 0) > 0)
        .sort((a, b) => (b?.counts.parts.total ?? 0) - (a?.counts.parts.total ?? 0) || (a?.index ?? 0) - (b?.index ?? 0))[0];
      const representative = biggest === undefined ? initial : [...initial, biggest.index];
      const largest = largestWithin(tree, tree.limits.maxCutElements).expanded;
      const forms: [string, readonly number[] | "all"][] = [
        ["start", []],
        ["initial", initial],
        ["representative", representative],
        ["largestWithinCap", largest],
        ["expandAll", "all"],
      ];
      const cuts: Record<string, unknown> = {};
      for (const [label, expanded] of forms) {
        for (const tests of ["exclude", "include"]) {
          const path = cutPath(A, expanded, tests);
          const firstCut = await l.get(path);
          if (firstCut.status !== 200) {
            const body = JSON.parse(firstCut.text) as { kind?: string };
            cuts[`${label}/${tests}`] = { status: firstCut.status, refused: body.kind, requestTargetBytes: path.length };
            continue;
          }
          const ms: number[] = [];
          for (let i = 0; i < 20; i++) ms.push((await l.get(path)).ms);
          const text = firstCut.text;
          const cut = parseCutResult(JSON.parse(text));
          const scene = buildOverview(index, cut);
          // I1: every element is drawn at the coordinates the server sent, verbatim.
          let moved = 0;
          scene.graph.forEachNode((_k, attrs) => {
            if (attrs.element === "group") {
              const g = index.groups.get(attrs.group);
              if (g === undefined || g.region.x !== attrs.x || g.region.y !== attrs.y) moved += 1;
            } else {
              const n = index.nodes.get(attrs.nodeId ?? -1);
              if (n === undefined || n.x !== attrs.x || n.y !== attrs.y) moved += 1;
            }
          });
          expect(moved).toBe(0);
          cuts[`${label}/${tests}`] = {
            status: 200,
            elements: cut.elements.length,
            aggregates: cut.aggregates.length,
            hidden: cut.hiddenRelationships.length,
            requestTargetBytes: path.length,
            bytes: sizes(text),
            requestMs: stats(ms),
            jsonParseMs: stats(timed(() => JSON.parse(text), 20, 3)),
            parseAndValidateMs: stats(timed(() => parseCutResult(JSON.parse(text)), 20, 3)),
            cutModelMs: stats(timed(() => new CutModel(cut), 20, 3)),
            buildOverviewMs: stats(timed(() => buildOverview(index, cut), 20, 3)),
            sceneGraphOrder: scene.graph.order,
            sceneRetainedBytes: retained(() => buildOverview(index, cut)),
            verbatimCoordinates: moved === 0,
          };
        }
      }
      entry.cuts = cuts;

      // Members: the largest aggregate of the initial cut and of the largest cut, one page of 500.
      const members: Record<string, unknown> = {};
      for (const [label, expanded] of [["initial", initial], ["largestWithinCap", largest]] as const) {
        const c = await l.get(cutPath(A, expanded, "exclude"));
        if (c.status !== 200) continue;
        const cut = parseCutResult(JSON.parse(c.text));
        const agg = largestAggregate(cut);
        if (agg === undefined) continue;
        const path = membersTarget(tree, { kind: agg.kind, from: agg.from, to: agg.to }, "exclude", 0, 500);
        const firstPage = await l.get(path);
        if (firstPage.status !== 200) {
          members[label] = { status: firstPage.status, body: firstPage.text.slice(0, 300) };
          continue;
        }
        const ms: number[] = [];
        for (let i = 0; i < 20; i++) ms.push((await l.get(path)).ms);
        const page = parseMembersPage(JSON.parse(firstPage.text), { key: { kind: agg.kind, from: agg.from, to: agg.to }, tests: "exclude", offset: 0, limit: 500 });
        members[label] = { aggregateCount: agg.count, rows: page.rows.length, total: page.total, bytes: sizes(firstPage.text), requestMs: stats(ms), jsonParseMs: stats(timed(() => JSON.parse(firstPage.text), 20, 3)) };
      }
      entry.members = members;
      out[name] = entry;
      record("b3", out);
    }
  });

  it("B5: symbol, group-path and combined search; duplicates; Locate preparation; stable ids; independent of the cut", { timeout: TIMEOUT }, async () => {
    const queries: Record<string, string[]> = {
      readme: ["placeOrder", "orders", "api", "models.py", "create_order api"],
      autogpt: ["callback", "get", "autogpt_platform/frontend", "router", "callback backend/api", "a"],
      plane: ["get", "get apps/api/plane/app", "apps/api", "notifications", "ProjectMember", "apps/web/services/issue", "views", "a"],
      airflow: ["setup_connections", "setup_connections providers/google", "airflow-core/src/airflow/models", "get", "Overview", "dag", "a"],
    };
    const out: Record<string, unknown> = {};
    for (const name of NAMES) {
      const l = live.get(name) ?? (await new Live(name).load());
      const tree = trees.get(name) ?? parseOverviewTree(JSON.parse((await l.get(`/api/overview?analysis=${l.analysisId}`)).text));
      const scene = l.analysis.scene.nodes;
      const model = new TreeModel(tree);
      const nodes = new NodeIndex(model);
      // A second, independent load of the same tree: ids and paths must not depend on it.
      const again = new NodeIndex(new TreeModel(parseOverviewTree(JSON.parse((await l.get(`/api/overview?analysis=${l.analysisId}`)).text))));
      const labels = new Map<string, number>();
      for (const n of scene) labels.set(n.label, (labels.get(n.label) ?? 0) + 1);
      const duplicateLabels = [...labels.values()].filter((c) => c > 1).length;
      const perQuery: Record<string, unknown> = {};
      for (const q of queries[name] ?? []) {
        const parsed = parseQuery(q);
        const sym = searchSymbols(scene, nodes, parsed);
        const grp = searchGroups(model, parsed);
        const symAgain = searchSymbols(scene, again, parsed);
        const grpAgain = searchGroups(again.model, parsed);
        const stable =
          JSON.stringify(sym.map((r) => [r.id, r.path, r.group])) === JSON.stringify(symAgain.map((r) => [r.id, r.path, r.group])) &&
          JSON.stringify(grp.map((r) => [r.id, r.index, r.path])) === JSON.stringify(grpAgain.map((r) => [r.id, r.index, r.path]));
        expect(stable, q).toBe(true);
        // Locate preparation for every result, from the initial expansion set.
        const targets = [...sym.map((r) => ({ type: "symbol" as const, id: r.id })), ...grp.map((r) => ({ type: "group" as const, index: r.index }))];
        const locate = targets.length === 0 ? [] : timed(() => { for (const t of targets) locateSet(nodes, tree.initialCut.expanded, t); }, 50, 3).map((ms) => ms / targets.length);
        const sameLabel = new Map<string, number>();
        for (const r of sym) sameLabel.set(r.label, (sameLabel.get(r.label) ?? 0) + 1);
        // Distinguishable: no two results with the same label share both group path and kind.
        const keys = sym.map((r) => `${r.label}|${r.path}|${r.kind}`);
        perQuery[q] = {
          symbols: sym.length,
          groups: grp.length,
          symbolsSameLabelMax: Math.max(0, ...sameLabel.values()),
          indistinguishableSymbolPairs: keys.length - new Set(keys).size,
          symbolMs: stats(timed(() => searchSymbols(scene, nodes, parsed), 200, 10)),
          groupMs: stats(timed(() => searchGroups(model, parsed), 200, 10)),
          combinedMs: stats(timed(() => { searchSymbols(scene, nodes, parsed); searchGroups(model, parsed); }, 200, 10)),
          locatePerTargetMs: stats(locate),
          stableAcrossLoads: stable,
        };
      }
      out[name] = { sceneNodes: scene.length, placedNodes: tree.nodes.length, groups: tree.groups.length, duplicateLabels, queries: perQuery };
      record("b5", out);
    }
  });
});
