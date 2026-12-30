/**
 * R-9: finding, locating and projecting, over the R-6 tree.
 *
 * Pure functions. Every fact comes from a payload the Explorer already
 * holds:
 *
 * - **Membership** is the tree's: a symbol belongs to `nodes[].group`, a
 *   request decision, route candidate or diagnostic to
 *   `fileGroup[file]`, and a group to its ancestors through `parent`. No
 *   path is classified here, and no hierarchy is read from a path prefix.
 * - **Names and kinds** of symbols come from the analysis's scene, through
 *   the Explorer's existing label search (`search.ts`), so a search result
 *   carries the same `NodeId` a click on the flat map would.
 * - **TRACE and BLAST** results are Rust's. They are only counted here:
 *   unique `NodeId`s, by the group subtree that holds them, then placed on
 *   whatever the cut shows. Nothing is traversed.
 *
 * What a path fragment in a search does: it narrows the list by the text of
 * the result's own group path, as a reader would by eye. It never decides
 * where anything sits; Locate uses parent links only.
 */

import type { OverviewMarks } from "../../overview/build";
import { findNodes } from "../../search";
import type { OverviewGroup, OverviewNode, PathClass, TestFilter } from "../../overview/types";
import type { NodeKind, SceneNode } from "../../session";
import type { BlastResult } from "../../session";
import type { FileDiagnostic, RequestDecision, TraceHop, TraceResult } from "../api";
import { canonical, type CutModel, type TreeModel } from "./model";

// ── The node index ─────────────────────────────────────────────────────

/** Each overview node's leaf group and test class, by `NodeId`. Built once per tree. */
export class NodeIndex {
  private readonly leaf = new Map<number, number>();
  private readonly test = new Map<number, PathClass>();
  private readonly fileGroups: ReadonlyMap<string, number>;

  constructor(readonly model: TreeModel) {
    for (const node of model.tree.nodes) {
      const index = model.indexOf(node.group);
      if (index !== undefined) this.leaf.set(node.id, index);
      this.test.set(node.id, node.test);
    }
    const files = new Map<string, number>();
    for (const [path, id] of model.tree.fileGroup) {
      const index = model.indexOf(id);
      if (index !== undefined) files.set(path, index);
    }
    this.fileGroups = files;
  }

  /** The group a node is declared in (its file, or `<Kind>`); undefined when the tree does not list it. */
  leafOf(node: number): number | undefined {
    return this.leaf.get(node);
  }

  testOf(node: number): PathClass | undefined {
    return this.test.get(node);
  }

  /** The file group of a file the analysis names (`fileGroup`); undefined when it names none. */
  fileGroupOf(file: string): number | undefined {
    return this.fileGroups.get(file);
  }

  /** True when `group` is `scope` or lies inside it, by parent links. */
  within(scope: number, group: number): boolean {
    return scope === 0 || scope === group || this.model.contains(scope, group);
  }
}

// ── Search ─────────────────────────────────────────────────────────────

/** A search, split into a name and the path fragments that narrow it. */
export interface SearchQuery {
  /** The first word: matched against symbol names, as the Explorer's search does. */
  name: string;
  /** Any further words: each must occur in the result's group path. */
  where: string[];
  /** The whole query, for group-path search. */
  text: string;
}

export function parseQuery(query: string): SearchQuery {
  const words = query.trim().split(/\s+/).filter((w) => w !== "");
  return { name: words[0] ?? "", where: words.slice(1).map((w) => w.toLowerCase()), text: words.join(" ") };
}

/** A symbol result: the scene's identity, with where the tree puts it. */
export interface SymbolResult {
  type: "symbol";
  id: number;
  label: string;
  kind: NodeKind;
  /** Its leaf group (file or `<Kind>`), by index. */
  group: number;
  /** The leaf group's path as the tree gives it; `<Kind>` groups have none, so their label. */
  path: string;
  /** The nearest enclosing project's path, when there is one. */
  project: string | null;
  test: PathClass;
}

/** A group result. */
export interface GroupResult {
  type: "group";
  index: number;
  id: string;
  label: string;
  kind: OverviewGroup["kind"];
  /** The group's path as the tree gives it ("" for the repository and `<Kind>` groups). */
  path: string;
  /** The parent group's path, for context. */
  parent: string | null;
}

export function groupPath(group: OverviewGroup): string {
  return group.path === "" ? group.label : group.path;
}

/**
 * Symbols whose name matches `query.name`, ranked by the Explorer's own
 * label search (exact, then case-insensitive, prefix, substring; ties by
 * name then id), narrowed to those whose group path contains every
 * `query.where` fragment. Symbols the tree does not place are left out,
 * because Locate could not show them.
 */
export function searchSymbols(scene: readonly SceneNode[], nodes: NodeIndex, query: SearchQuery): SymbolResult[] {
  if (query.name === "") return [];
  const out: SymbolResult[] = [];
  for (const match of findNodes(scene, query.name)) {
    const group = nodes.leafOf(match.id);
    const g = group === undefined ? undefined : nodes.model.group(group);
    if (group === undefined || g === undefined) continue;
    const path = groupPath(g);
    const lower = path.toLowerCase();
    if (!query.where.every((w) => lower.includes(w))) continue;
    out.push({
      type: "symbol",
      id: match.id,
      label: match.label,
      kind: match.kind,
      group,
      path,
      project: projectPath(nodes.model, group),
      test: nodes.testOf(match.id) ?? "unknown",
    });
  }
  return out;
}

function projectPath(model: TreeModel, index: number): string | null {
  const own = model.group(index);
  if (own?.kind === "project") return own.path;
  return model.enclosingProject(index)?.path ?? null;
}

/**
 * How well a group's path answers the query. Lower sorts first: the exact
 * path, then a path ending in the query as whole segments, then a label
 * equal to it, then a path starting with it, then containing it.
 */
function groupRank(group: OverviewGroup, query: string): number | null {
  const q = query.toLowerCase().replace(/^\/+/, "").replace(/\/+$/, "");
  if (q === "") return null;
  const path = groupPath(group).toLowerCase();
  const label = group.label.toLowerCase();
  if (path === q) return 0;
  if (path.endsWith(`/${q}`)) return 1;
  if (label === q) return 2;
  if (path.startsWith(q)) return 3;
  if (path.includes(q) || label.includes(q)) return 4;
  return null;
}

/** Groups whose path (or label) matches the whole query, best first; ties by path. */
export function searchGroups(model: TreeModel, query: SearchQuery): GroupResult[] {
  if (query.text === "") return [];
  const scored: { result: GroupResult; rank: number }[] = [];
  for (const group of model.tree.groups) {
    const rank = groupRank(group, query.text);
    if (rank === null) continue;
    const parent = model.group(model.parent[group.index] ?? -1);
    scored.push({
      rank,
      result: {
        type: "group",
        index: group.index,
        id: group.id,
        label: group.label,
        kind: group.kind,
        path: groupPath(group),
        parent: parent === undefined ? null : groupPath(parent),
      },
    });
  }
  scored.sort((a, b) => a.rank - b.rank || (a.result.path < b.result.path ? -1 : a.result.path > b.result.path ? 1 : a.result.index - b.result.index));
  return scored.map((s) => s.result);
}

// ── Locate ─────────────────────────────────────────────────────────────

export type LocateTarget = { type: "group"; index: number } | { type: "symbol"; id: number };

/**
 * The groups that must be open for `target` to be on screen: a group's
 * ancestors (not the group itself); a symbol's leaf group and its
 * ancestors. From parent links only. The repository is always open, so it
 * is never listed. Null when the tree does not know the target.
 */
export function revealing(nodes: NodeIndex, target: LocateTarget): number[] | null {
  const model = nodes.model;
  if (target.type === "group") {
    if (model.group(target.index) === undefined) return null;
    return canonical(model.ancestors(target.index));
  }
  const leaf = nodes.leafOf(target.id);
  if (leaf === undefined) return null;
  return canonical([leaf, ...model.ancestors(leaf)]);
}

/** `expanded` with exactly the groups `target` needs added; nothing else opens or closes. */
export function locateSet(nodes: NodeIndex, expanded: readonly number[], target: LocateTarget): number[] | null {
  const needed = revealing(nodes, target);
  return needed === null ? null : canonical([...expanded, ...needed]);
}

// ── TRACE and BLAST, counted by group ──────────────────────────────────

export type QueryKind = "trace" | "blast";

/**
 * The symbols a Rust result names, once each, without its starting symbol:
 * for TRACE every hop's `to` (the start is shown as the origin, even when a
 * cycle returns to it); for BLAST every `reached[].node` (Rust never lists
 * the target).
 */
export function reachedNodes(kind: QueryKind, result: TraceResult | BlastResult): { origin: number; nodes: number[] } {
  if (kind === "trace") {
    const trace = result as TraceResult;
    const seen = new Set<number>();
    const visit = (hops: readonly TraceHop[]) => {
      for (const hop of hops) {
        seen.add(hop.to);
        visit(hop.next);
      }
    };
    visit(trace.steps);
    seen.delete(trace.from);
    return { origin: trace.from, nodes: [...seen].sort((a, b) => a - b) };
  }
  const blast = result as BlastResult;
  const seen = new Set<number>();
  for (const r of blast.reached) seen.add(r.node);
  seen.delete(blast.target);
  return { origin: blast.target, nodes: [...seen].sort((a, b) => a - b) };
}

/** Counts by group subtree: `total[i]` and `test[i]` symbols of the result lie in group `i` or below. */
export interface SubtreeCounts {
  total: Int32Array;
  test: Int32Array;
  /** Result symbols the tree does not place (none on the four datasets); counted at no group. */
  unplaced: number[];
  /** Unique symbols counted: `nodes.length` of the result. */
  size: number;
  /** Of those, in test paths (`path-test/1`, from the tree). */
  testSize: number;
}

/** Counts each unique node once in its leaf group and once in every ancestor. O(nodes × depth). */
export function subtreeCounts(nodes: NodeIndex, ids: readonly number[]): SubtreeCounts {
  const model = nodes.model;
  const n = model.tree.groups.length;
  const total = new Int32Array(n);
  const test = new Int32Array(n);
  const unplaced: number[] = [];
  let testSize = 0;
  const unique = new Set(ids);
  for (const id of unique) {
    const leaf = nodes.leafOf(id);
    if (leaf === undefined) {
      unplaced.push(id);
      continue;
    }
    const isTest = nodes.testOf(id) === "test";
    if (isTest) testSize += 1;
    for (let g = leaf; g >= 0; g = model.parent[g] ?? -1) {
      total[g] = (total[g] ?? 0) + 1;
      if (isTest) test[g] = (test[g] ?? 0) + 1;
    }
  }
  return { total, test, unplaced, size: unique.size, testSize };
}

/** What a group shows: its count under the filter, and the test-path rest beside it. */
export interface Projected {
  index: number;
  /** All result symbols in the subtree. */
  total: number;
  /** Under `exclude`, those outside test paths; under `include`, all of them. */
  count: number;
  /** Under `exclude`, those in test paths ("more in test paths"); else 0. */
  more: number;
}

export function figuresOf(counts: SubtreeCounts, index: number, tests: TestFilter): Projected {
  const total = counts.total[index] ?? 0;
  const test = counts.test[index] ?? 0;
  return tests === "exclude" ? { index, total, count: total - test, more: test } : { index, total, count: total, more: 0 };
}

/** A result placed on one cut. */
export interface CutProjection {
  /** Collapsed groups on screen holding result symbols, most first. */
  groups: Projected[];
  /** Expanded groups holding result symbols (drawn as containers; outlined, not counted again). */
  containers: number[];
  /** Result symbols drawn as symbols. */
  symbols: number[];
  /** Σ over `groups` of `total` + `symbols.length`: every placed result symbol exactly once (13.1 G7). */
  placed: number;
}

/**
 * Places counts on `cut`. A cut covers every node exactly once, by a shown
 * group or a shown symbol (13.1 G7), so `placed` equals the result's placed
 * size on every cut; the tests assert it. Only shown groups and opened
 * groups are visited: never the whole tree.
 */
export function projectOnCut(nodes: NodeIndex, cut: CutModel, counts: SubtreeCounts, ids: readonly number[], tests: TestFilter): CutProjection {
  const model = nodes.model;
  const groups: Projected[] = [];
  let placed = 0;
  for (const id of cut.shownGroups) {
    const index = model.indexOf(id);
    if (index === undefined) continue;
    const figures = figuresOf(counts, index, tests);
    if (figures.total > 0) {
      groups.push(figures);
      placed += figures.total;
    }
  }
  groups.sort((a, b) => b.total - a.total || a.index - b.index);
  const containers: number[] = [];
  for (const index of cut.opened) {
    if (index !== 0 && (counts.total[index] ?? 0) > 0) containers.push(index);
  }
  containers.sort((a, b) => a - b);
  const symbols = [...new Set(ids)].filter((id) => cut.shownSymbols.has(id)).sort((a, b) => a - b);
  placed += symbols.length;
  return { groups, containers, symbols, placed };
}

/**
 * What the renderer draws for a counted result: every group whose subtree
 * holds a result symbol, with its figures under `tests`, and the symbols
 * themselves. Keyed over the whole tree, so any cut can show it.
 */
export function marksOf(
  kind: QueryKind,
  origin: number,
  ids: readonly number[],
  counts: SubtreeCounts,
  model: TreeModel,
  tests: TestFilter,
): OverviewMarks {
  const groups = new Map<string, { count: number; more: number }>();
  counts.total.forEach((total, index) => {
    if (total === 0) return;
    const group = model.group(index);
    if (group === undefined) return;
    const figures = figuresOf(counts, index, tests);
    groups.set(group.id, { count: figures.count, more: figures.more });
  });
  return { kind, groups, symbols: new Set(ids), origin };
}

/** BLAST's `depth` field, tallied as Rust reported it: hops from the target, 1 up. */
export function blastDepths(blast: BlastResult): [depth: number, count: number][] {
  const by = new Map<number, number>();
  const seen = new Set<number>();
  for (const r of blast.reached) {
    if (seen.has(r.node) || r.node === blast.target) continue;
    seen.add(r.node);
    by.set(r.depth, (by.get(r.depth) ?? 0) + 1);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]);
}

// ── Gaps and Diagnostics in one group ──────────────────────────────────

/** A group filter on a list view, for one analysis. */
export interface GroupScope {
  analysis: number;
  index: number;
}

/**
 * A group filter outlives nothing: it holds only on its own list view and
 * for the analysis it was made in. Anything else ends it.
 */
export function scopeAfter(scope: GroupScope | null, view: string, own: string, analysis: number | null): GroupScope | null {
  return scope !== null && view === own && scope.analysis === analysis ? scope : null;
}

/**
 * The request decisions of a group: those whose `clientFile` is a file the
 * tree places in the group or below. A decision keeps all its candidates,
 * wherever their routes are: a candidate is part of its decision, not a
 * relationship of its own. A decision whose file the tree does not place
 * is listed only at the repository.
 */
export function decisionsIn<T extends Pick<RequestDecision, "clientFile">>(nodes: NodeIndex, scope: number, decisions: readonly T[]): T[] {
  if (scope === 0) return [...decisions];
  return decisions.filter((d) => {
    const g = nodes.fileGroupOf(d.clientFile);
    return g !== undefined && nodes.within(scope, g);
  });
}

/** The diagnostics of a group, by each record's own `file`, the same way. */
export function diagnosticsIn(nodes: NodeIndex, scope: number, diagnostics: readonly FileDiagnostic[]): FileDiagnostic[] {
  if (scope === 0) return [...diagnostics];
  return diagnostics.filter((d) => {
    const g = nodes.fileGroupOf(d.file);
    return g !== undefined && nodes.within(scope, g);
  });
}

/** Symbols of the scene the tree places in the group or below (route nodes in Gaps). */
export function nodesIn<T extends { id: number }>(nodes: NodeIndex, scope: number, list: readonly T[]): T[] {
  if (scope === 0) return [...list];
  return list.filter((n) => {
    const g = nodes.leafOf(n.id);
    return g !== undefined && nodes.within(scope, g);
  });
}

/**
 * Where a file sits inside the scope, from parent links: the labels of the
 * groups between the scope and the file, e.g. "core › services". Empty when
 * the file is directly in the scope; null when the tree does not place it.
 */
export function whereIn(nodes: NodeIndex, scope: number, file: string): string | null {
  const g = nodes.fileGroupOf(file);
  // Not placed, or not inside the scope: there is no "where in it" to say.
  if (g === undefined || !nodes.within(scope, g)) return null;
  if (g === scope) return "";
  const chain: string[] = [];
  for (const a of nodes.model.ancestors(g)) {
    if (a === scope) break;
    const group = nodes.model.group(a);
    if (group !== undefined && group.kind !== "repository") chain.push(group.label);
  }
  return chain.reverse().join(" › ");
}

/** The overview nodes of a tree by id: for a symbol's test class and leaf in the inspector. */
export function nodeOf(nodes: readonly OverviewNode[], id: number): OverviewNode | undefined {
  // Nodes are sorted by NodeId (13.1 §3.2), so a binary search suffices.
  let lo = 0;
  let hi = nodes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const node = nodes[mid];
    if (node === undefined) return undefined;
    if (node.id === id) return node;
    if (node.id < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}
