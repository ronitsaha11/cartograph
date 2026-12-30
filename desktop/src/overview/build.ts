/**
 * Builds what the overview renderer draws from one tree and one cut (R-7).
 *
 * # Coordinates are R-5's, verbatim
 *
 * A group element sits at `region.x`, `region.y`; its disc has radius
 * `region.r`. A symbol sits at its overview `x`, `y` and keeps its `NodeId`.
 * Nothing is normalised, rescaled, recentred, snapped or recomputed here, and
 * nothing comes from the flat scene: the flat layout's coordinates are a
 * different coordinate system (13.1 §5.3), and only the symbol's *label* may
 * be borrowed from it. `overview.build.test.ts` checks this with `toBe`, as
 * `graph.test.ts` does for the flat view, because a tolerance would pass a
 * transform.
 *
 * Expanding or collapsing never recomputes anything: the geometry is the
 * tree's (I6), and a cut only chooses which of it is shown.
 *
 * # What is built
 *
 * - `graph`: a Graphology graph with one node per cut element. Group elements
 *   are keyed `g:<group id>`, symbols `n:<NodeId>`. Sigma draws the symbols;
 *   a group node is an anchor for labels and events, and its disc is drawn by
 *   the overlay.
 * - `discs`: every group to draw, the cut's collapsed groups and every group
 *   that contains an element, outermost first.
 * - `relationships`: one per aggregate the cut returned, never merged. Two
 *   relationships between the same two elements (two kinds, or both
 *   directions) get separate lanes, so distinct evidence is never drawn as one
 *   line.
 * - `hidden`: the keys the test filter removed. They are listed, never drawn
 *   (AC4).
 *
 * Like `buildGraph`, this never throws on malformed input: an element or
 * relationship it cannot place is skipped and reported in `diagnostics`.
 */

import Graph from "graphology";

import { edgeColor, edgeSize } from "../graph";
import type { EdgeKind } from "../session";
import { aggregateWidth, isHollow } from "./presentation";
import {
  EDGE_KINDS,
  type AggregateEdge,
  type CutResult,
  type Endpoint,
  type GroupKind,
  type HiddenRelationship,
  type OverviewGroup,
  type OverviewNode,
  type OverviewTree,
  type Region,
} from "./types";

/** The attributes of a graph node. */
export type OverviewNodeAttributes = {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string | null;
  zIndex: number;
  element: "group" | "symbol";
  /** Group elements: the group id. Symbols: the leaf group's id. */
  group: string;
  /** Symbols only. */
  nodeId?: number;
  /**
   * Symbols only (R-10.1): the distance, in overview units, to the nearest
   * other symbol of the same leaf group; the leaf group's diameter for a
   * lone symbol. The renderer sizes symbols by it so they stay apart. A
   * measure of the layout, not a change to it.
   */
  spacing?: number;
};

/** One group circle to draw. */
export interface GroupDisc {
  group: OverviewGroup;
  /** `collapsed`: a cut element. `container`: holds elements. */
  role: "collapsed" | "container";
  hollow: boolean;
  /** Internal relationships of a collapsed group, from the cut's summary. */
  internal: number;
  /**
   * R-9: a TRACE or BLAST result counted in this group's subtree. Set by
   * the renderer from `OverviewMarks`; never by `buildOverview`.
   */
  mark?: DiscMark;
}

/** A query result on one disc: what the ring and the badge say. */
export interface DiscMark {
  kind: "trace" | "blast";
  /** Result symbols in the subtree under the filter (all of them under `include`). */
  count: number;
  /** Under `exclude`, those in test paths; else 0. */
  more: number;
  /** An expanded group: outlined only, because its parts carry the counts. */
  container: boolean;
}

/**
 * R-9: a TRACE or BLAST result to show on the map, by group id and `NodeId`.
 * Keyed over the whole tree, so a new cut needs no new query: the renderer
 * applies the marks of whatever groups and symbols the cut shows.
 */
export interface OverviewMarks {
  kind: "trace" | "blast";
  /** Group id → its figures, for every group whose subtree holds a result symbol. */
  groups: ReadonlyMap<string, { count: number; more: number }>;
  /** Result symbols, highlighted where drawn. */
  symbols: ReadonlySet<number>;
  /** The queried symbol (TRACE's start, BLAST's target). */
  origin: number;
}

/** The ring and symbol colours of each query kind, and of the queried symbol. */
export const MARK_COLORS = { trace: "#5ec8f2", blast: "#f2a65e", origin: "#ffffff" } as const;

/**
 * `scene` with `marks` on its discs: a new scene (and new disc objects), so
 * every layer that keys on the scene or a disc draws it afresh. The graph,
 * relationships and coordinates are the same objects; nothing moves.
 */
export function withMarks(scene: OverviewScene, marks: OverviewMarks | null): OverviewScene {
  if (marks === null) return scene;
  return {
    ...scene,
    discs: scene.discs.map((disc) => {
      const figures = marks.groups.get(disc.group.id);
      return figures === undefined ? disc : { ...disc, mark: { kind: marks.kind, ...figures, container: disc.role === "container" } };
    }),
  };
}

/** One relationship to draw. */
export interface RelationshipView {
  edge: AggregateEdge;
  source: string;
  target: string;
  /** 0-based lane among the relationships between the same two elements. */
  lane: number;
  lanes: number;
  /** +1 when `source` < `target` by key, else -1: lanes stay apart in both directions. */
  orientation: 1 | -1;
  color: string;
  /** Drawn width in pixels. */
  width: number;
}

export interface OverviewDiagnostics {
  skippedElements: number;
  skippedRelationships: number;
  reasons: string[];
}

export interface OverviewScene {
  graph: Graph<OverviewNodeAttributes>;
  discs: GroupDisc[];
  relationships: RelationshipView[];
  hidden: HiddenRelationship[];
  tests: CutResult["tests"];
  extent: number;
  diagnostics: OverviewDiagnostics;
  /** The group each element key belongs to; symbols map to their leaf group. */
  groups: ReadonlyMap<string, OverviewGroup>;
}

export interface BuildOptions {
  /** A symbol's label, e.g. from the flat scene. Never its coordinates. */
  symbolLabel?: (id: number) => string | undefined;
}

/** A group element's graph key. */
export function groupKey(id: string): string {
  return `g:${id}`;
}

/** A symbol's graph key. */
export function symbolKey(id: number): string {
  return `n:${id}`;
}

/** The graph key of a cut endpoint. */
export function endpointKey(end: Endpoint): string {
  return end.type === "group" ? groupKey(end.id) : symbolKey(end.id);
}

/** Group fill colours, by kind. Presentation only. */
export const GROUP_COLORS: Record<GroupKind, string> = {
  repository: "#1b1f27",
  project: "#34507a",
  folder: "#3a4150",
  file: "#2f3a4a",
  unlocated: "#6b4f2a",
};

/** Symbol colours, by path-test class. */
export const SYMBOL_COLORS = {
  "non-test": "#c8ccd4",
  test: "#c9a46a",
  unknown: "#8d93a0",
} as const;

/** A symbol's drawn size, in Sigma's screen units. */
export const SYMBOL_SIZE = 4;
/** A group anchor's size: small, the disc is what shows. */
export const ANCHOR_SIZE = 2;

function finite(region: { x: number; y: number }): boolean {
  return Number.isFinite(region.x) && Number.isFinite(region.y);
}

function kindOrder(kind: EdgeKind): number {
  const index = EDGE_KINDS.indexOf(kind);
  return index < 0 ? EDGE_KINDS.length : index;
}

/** Indexes a tree once; reused across cuts, since the tree does not change. */
export class TreeIndex {
  readonly tree: OverviewTree;
  readonly groups = new Map<string, OverviewGroup>();
  readonly nodes = new Map<number, OverviewNode>();

  constructor(tree: OverviewTree) {
    this.tree = tree;
    for (const group of tree.groups) {
      this.groups.set(group.id, group);
    }
    for (const node of tree.nodes) {
      this.nodes.set(node.id, node);
    }
  }

  /** The group and its ancestors, innermost first. */
  ancestry(id: string): OverviewGroup[] {
    const chain: OverviewGroup[] = [];
    let current = this.groups.get(id);
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parent === null ? undefined : this.groups.get(current.parent);
    }
    return chain;
  }
}

/** Builds the scene for `cut` over `tree` (or a prebuilt `TreeIndex`). */
export function buildOverview(
  treeOrIndex: OverviewTree | TreeIndex,
  cut: CutResult,
  options: BuildOptions = {},
): OverviewScene {
  const index = treeOrIndex instanceof TreeIndex ? treeOrIndex : new TreeIndex(treeOrIndex);
  const { tree } = index;
  const graph = new Graph<OverviewNodeAttributes>({ multi: true, type: "directed" });
  const reasons: string[] = [];
  let skippedElements = 0;
  let skippedRelationships = 0;
  const elementGroups = new Map<string, OverviewGroup>();

  const empty = (reason: string): OverviewScene => ({
    graph,
    discs: [],
    relationships: [],
    hidden: [],
    tests: cut.tests,
    extent: tree.extent,
    diagnostics: { skippedElements: cut.elements.length, skippedRelationships: cut.aggregates.length, reasons: [reason] },
    groups: elementGroups,
  });
  if (cut.analysis !== tree.analysis) {
    return empty(`the cut is for analysis ${cut.analysis}, the tree for analysis ${tree.analysis}`);
  }

  // Internal relationship counts, per element.
  const internal = new Map<string, number>();
  for (const entry of cut.summary.internal) {
    const key = endpointKey(entry.element);
    internal.set(key, (internal.get(key) ?? 0) + entry.count);
  }

  // Elements: verbatim coordinates.
  const containers = new Map<string, OverviewGroup>();
  const collapsed: GroupDisc[] = [];
  for (const element of cut.elements) {
    if (element.type === "group") {
      const group = index.groups.get(element.id);
      if (group === undefined || !finite(group.region) || !Number.isFinite(group.region.r)) {
        skippedElements += 1;
        reasons.push(`group element ${element.id} is not in the tree or has no usable region`);
        continue;
      }
      const key = groupKey(group.id);
      if (graph.hasNode(key)) {
        skippedElements += 1;
        reasons.push(`group element ${group.id} appears twice`);
        continue;
      }
      graph.addNode(key, {
        x: group.region.x,
        y: group.region.y,
        size: ANCHOR_SIZE,
        color: GROUP_COLORS[group.kind] ?? GROUP_COLORS.folder,
        label: null,
        zIndex: 1,
        element: "group",
        group: group.id,
      });
      elementGroups.set(key, group);
      collapsed.push({
        group,
        role: "collapsed",
        hollow: isHollow(group),
        internal: internal.get(key) ?? 0,
      });
      for (const ancestor of index.ancestry(group.id).slice(1)) {
        containers.set(ancestor.id, ancestor);
      }
    } else {
      const node = index.nodes.get(element.id);
      const leaf = node === undefined ? undefined : index.groups.get(node.group);
      if (node === undefined || leaf === undefined || !finite(node)) {
        skippedElements += 1;
        reasons.push(`symbol element ${element.id} is not in the tree or has no usable position`);
        continue;
      }
      const key = symbolKey(node.id);
      if (graph.hasNode(key)) {
        skippedElements += 1;
        reasons.push(`symbol element ${node.id} appears twice`);
        continue;
      }
      graph.addNode(key, {
        x: node.x,
        y: node.y,
        size: SYMBOL_SIZE,
        color: SYMBOL_COLORS[node.test] ?? SYMBOL_COLORS.unknown,
        label: options.symbolLabel?.(node.id) ?? `#${node.id}`,
        zIndex: 2,
        element: "symbol",
        group: leaf.id,
        nodeId: node.id,
      });
      elementGroups.set(key, leaf);
      for (const ancestor of index.ancestry(leaf.id)) {
        containers.set(ancestor.id, ancestor);
      }
    }
  }

  assignSpacing(graph, elementGroups);

  // Discs, outermost first, so inner ones draw on top. Ties keep tree order.
  const discs: GroupDisc[] = [
    ...[...containers.values()].map(
      (group): GroupDisc => ({ group, role: "container", hollow: isHollow(group), internal: 0 }),
    ),
    ...collapsed,
  ].sort((a, b) => a.group.depth - b.group.depth || a.group.index - b.group.index);

  // Relationships: one per aggregate, laned per unordered pair of elements.
  const byPair = new Map<string, { edge: AggregateEdge; source: string; target: string }[]>();
  const seenIds = new Set<string>();
  for (const edge of cut.aggregates) {
    const source = endpointKey(edge.from);
    const target = endpointKey(edge.to);
    if (!graph.hasNode(source) || !graph.hasNode(target)) {
      skippedRelationships += 1;
      reasons.push(`relationship ${edge.id} names an end that is not a drawn element`);
      continue;
    }
    if (source === target) {
      skippedRelationships += 1;
      reasons.push(`relationship ${edge.id} starts and ends at one element; internal relationships are counted, not drawn`);
      continue;
    }
    if (seenIds.has(edge.id)) {
      skippedRelationships += 1;
      reasons.push(`relationship ${edge.id} appears twice`);
      continue;
    }
    seenIds.add(edge.id);
    const pair = source < target ? `${source}\u0000${target}` : `${target}\u0000${source}`;
    const list = byPair.get(pair) ?? [];
    list.push({ edge, source, target });
    byPair.set(pair, list);
  }

  const relationships: RelationshipView[] = [];
  for (const list of byPair.values()) {
    list.sort(
      (a, b) =>
        kindOrder(a.edge.kind) - kindOrder(b.edge.kind) ||
        Number(a.source > a.target) - Number(b.source > b.target) ||
        (a.edge.id < b.edge.id ? -1 : a.edge.id > b.edge.id ? 1 : 0),
    );
    list.forEach(({ edge, source, target }, lane) => {
      relationships.push({
        edge,
        source,
        target,
        lane,
        lanes: list.length,
        orientation: source < target ? 1 : -1,
        color: edgeColor(edge.kind),
        width: edge.direct ? edgeSize(edge.kind) : aggregateWidth(edge.count),
      });
    });
  }
  // Server order, so drawing order is deterministic and independent of lanes.
  const order = new Map(cut.aggregates.map((edge, i) => [edge.id, i]));
  relationships.sort((a, b) => (order.get(a.edge.id) ?? 0) - (order.get(b.edge.id) ?? 0));

  return {
    graph,
    discs,
    relationships,
    hidden: cut.hiddenRelationships,
    tests: cut.tests,
    extent: tree.extent,
    diagnostics: { skippedElements, skippedRelationships, reasons },
    groups: elementGroups,
  };
}

/**
 * Sets each symbol's `spacing`: the distance to its nearest neighbour among
 * the symbols of its leaf group (a sweep over x: about k log k for k
 * symbols spread over the group). A lone symbol gets its group's diameter.
 */
export function assignSpacing(graph: Graph<OverviewNodeAttributes>, groups: ReadonlyMap<string, OverviewGroup>): void {
  const byGroup = new Map<string, { key: string; x: number; y: number }[]>();
  graph.forEachNode((key, a) => {
    if (a.element !== "symbol") return;
    const list = byGroup.get(a.group) ?? [];
    list.push({ key, x: a.x, y: a.y });
    byGroup.set(a.group, list);
  });
  for (const list of byGroup.values()) {
    if (list.length === 1) {
      const only = list[0] as { key: string };
      const r = groups.get(only.key)?.region.r;
      graph.setNodeAttribute(only.key, "spacing", r !== undefined && Number.isFinite(r) && r > 0 ? 2 * r : undefined);
      continue;
    }
    list.sort((a, b) => a.x - b.x);
    // Each point scans left and right in x order, and stops once the x gap
    // alone is at least the nearest distance it has found.
    const best = list.map((p, i) => {
      let d = Infinity;
      for (const step of [-1, 1]) {
        for (let j = i + step; j >= 0 && j < list.length; j += step) {
          const q = list[j] as { x: number; y: number };
          const dx = Math.abs(q.x - p.x);
          if (dx >= d) break;
          d = Math.min(d, Math.hypot(dx, q.y - p.y));
        }
      }
      return d;
    });
    list.forEach((p, i) => graph.setNodeAttribute(p.key, "spacing", Number.isFinite(best[i]!) && best[i]! > 0 ? best[i] : undefined));
  }
}

/** The region to frame for a camera "Locate". */
export function locateRegion(
  index: TreeIndex,
  scene: OverviewScene,
  target: Endpoint,
): Region | null {
  if (target.type === "group") {
    return index.groups.get(target.id)?.region ?? null;
  }
  // A symbol is located by its group's region: the leaf group when the symbol
  // is drawn, otherwise the collapsed group that currently holds it.
  const node = index.nodes.get(target.id);
  if (node === undefined) {
    return null;
  }
  if (scene.graph.hasNode(symbolKey(node.id))) {
    return index.groups.get(node.group)?.region ?? null;
  }
  for (const group of index.ancestry(node.group)) {
    if (scene.graph.hasNode(groupKey(group.id))) {
      return group.region;
    }
  }
  return null;
}
