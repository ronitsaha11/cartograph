/**
 * Tests A and B: the overview builder.
 *
 * A. **Coordinates come from R-5, verbatim.** Compared with `toBe`, never a
 *    tolerance, for the reason `graph.test.ts` gives: a tolerance would pass a
 *    frontend transform, and a frontend transform is what 13.1 §5.3 forbids.
 *    The same holds whatever order the tree and the cut list things in, and
 *    across every cut: expanding or collapsing never moves a coordinate.
 *
 * B. **Mixed cuts.** The fixture's `mixed` cut, from the real server, has all
 *    four endpoint pairs. Only symbol→symbol is direct; every other pair is an
 *    aggregate; hidden relationships are never drawn; no two relationships are
 *    merged; relationships between one pair get separate lanes.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { edgeColor, edgeSize } from "../graph";
import {
  buildOverview,
  endpointKey,
  groupKey,
  locateRegion,
  symbolKey,
  TreeIndex,
  type OverviewScene,
} from "./build";
import { bboxFor } from "./camera";
import { parseCutResult, parseOverviewTree } from "./contract";
import { aggregateWidth } from "./presentation";
import type { AggregateEdge, CutResult, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const tree = (): OverviewTree => parseOverviewTree(read("tree.json"));
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult =>
  parseCutResult(read(`cut-${name}-${tests}.json`));
const ALL_CUTS = ["start", "mixed", "siblings", "files", "all"];

/** A deterministic shuffle (LCG), so a failure is reproducible. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** Re-indexes a shuffled group list so it is still a valid tree (`index == position`). */
function shuffleTree(source: OverviewTree, seed: number): OverviewTree {
  // Parents must precede children: shuffle within each depth, keep depth order.
  const byDepth = new Map<number, typeof source.groups>();
  for (const g of source.groups) {
    byDepth.set(g.depth, [...(byDepth.get(g.depth) ?? []), g]);
  }
  const groups = [...byDepth.keys()]
    .sort((a, b) => a - b)
    .flatMap((depth) => shuffled(byDepth.get(depth) ?? [], seed + depth))
    .map((g, index) => ({ ...g, index }));
  return { ...source, groups, nodes: shuffled(source.nodes, seed * 7 + 1) };
}

function coordinates(scene: OverviewScene): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  scene.graph.forEachNode((key, a) => out.set(key, [a.x, a.y]));
  return out;
}

// ── A. Coordinates ─────────────────────────────────────────────────────

describe("A. coordinates are R-5's, verbatim", () => {
  it("a group element is at its region's centre, bit for bit", () => {
    const t = tree();
    for (const name of ALL_CUTS) {
      const scene = buildOverview(t, cut(name));
      for (const element of cut(name).elements) {
        if (element.type !== "group") continue;
        const group = t.groups.find((g) => g.id === element.id);
        expect(group).toBeDefined();
        expect(scene.graph.getNodeAttribute(groupKey(element.id), "x")).toBe(group?.region.x);
        expect(scene.graph.getNodeAttribute(groupKey(element.id), "y")).toBe(group?.region.y);
      }
    }
  });

  it("a symbol is at its overview x and y, keeps its NodeId, bit for bit", () => {
    const t = tree();
    const scene = buildOverview(t, cut("all"));
    expect(scene.graph.order).toBe(t.nodes.length);
    for (const node of t.nodes) {
      const key = symbolKey(node.id);
      expect(scene.graph.getNodeAttribute(key, "x")).toBe(node.x);
      expect(scene.graph.getNodeAttribute(key, "y")).toBe(node.y);
      expect(scene.graph.getNodeAttribute(key, "nodeId")).toBe(node.id);
    }
  });

  it("every disc is the group's region object, radius included", () => {
    const t = tree();
    for (const name of ALL_CUTS) {
      for (const disc of buildOverview(t, cut(name)).discs) {
        const group = t.groups[disc.group.index];
        expect(disc.group.region.x).toBe(group?.region.x);
        expect(disc.group.region.y).toBe(group?.region.y);
        expect(disc.group.region.r).toBe(group?.region.r);
      }
    }
  });

  it("does not rescale, recentre or normalise: values that any arithmetic would disturb survive", () => {
    const t = tree();
    const awkward = 0.1 + 0.2; // 0.30000000000000004
    const big = 7_710.125_000_000_001;
    const first = t.nodes[0];
    if (first === undefined) throw new Error("fixture has nodes");
    first.x = awkward;
    first.y = -big;
    const scene = buildOverview(t, cut("all"));
    expect(scene.graph.getNodeAttribute(symbolKey(first.id), "x")).toBe(awkward);
    expect(scene.graph.getNodeAttribute(symbolKey(first.id), "y")).toBe(-big);
  });

  it("is independent of the order of the tree's groups, nodes and the cut's elements", () => {
    const base = tree();
    for (const name of ALL_CUTS) {
      const reference = coordinates(buildOverview(base, cut(name)));
      for (let seed = 1; seed <= 12; seed++) {
        const t = shuffleTree(base, seed);
        const c = cut(name);
        const shuffledCut: CutResult = {
          ...c,
          elements: shuffled(c.elements, seed),
          aggregates: shuffled(c.aggregates, seed + 100),
        };
        const scene = buildOverview(t, shuffledCut);
        expect(coordinates(scene)).toEqual(reference);
        for (const [key, [x, y]] of reference) {
          expect(scene.graph.getNodeAttribute(key, "x")).toBe(x);
          expect(scene.graph.getNodeAttribute(key, "y")).toBe(y);
        }
      }
    }
  });

  it("lanes do not depend on the order the server listed relationships in", () => {
    const t = tree();
    const reference = buildOverview(t, cut("siblings"));
    const lanes = (s: OverviewScene) =>
      new Map(s.relationships.map((r) => [r.edge.id, `${r.lane}/${r.lanes}/${r.orientation}`]));
    for (let seed = 1; seed <= 12; seed++) {
      const c = cut("siblings");
      const scene = buildOverview(t, { ...c, aggregates: shuffled(c.aggregates, seed) });
      expect(lanes(scene)).toEqual(lanes(reference));
    }
  });

  it("no cut moves anything: a key present in two cuts has the same coordinates in both", () => {
    const t = tree();
    const index = new TreeIndex(t);
    const seen = new Map<string, [number, number]>();
    for (const name of ALL_CUTS) {
      for (const tests of ["include", "exclude"] as const) {
        for (const [key, xy] of coordinates(buildOverview(index, cut(name, tests)))) {
          const before = seen.get(key);
          if (before !== undefined) {
            expect(xy[0]).toBe(before[0]);
            expect(xy[1]).toBe(before[1]);
          }
          seen.set(key, xy);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(20);
  });

  it("the tree is not modified by building", () => {
    const t = tree();
    const before = JSON.stringify(t);
    for (const name of ALL_CUTS) buildOverview(t, cut(name, "exclude"));
    expect(JSON.stringify(t)).toBe(before);
  });

  it("containment holds as drawn: a symbol lies inside its leaf disc and every container disc", () => {
    const t = tree();
    const scene = buildOverview(t, cut("mixed"));
    scene.graph.forEachNode((key, a) => {
      if (a.element !== "symbol") return;
      const leaf = t.groups.find((g) => g.id === a.group);
      expect(leaf).toBeDefined();
      for (const disc of scene.discs.filter((d) => d.role === "container")) {
        const inside = Math.hypot(a.x - disc.group.region.x, a.y - disc.group.region.y) <= disc.group.region.r;
        const isAncestor = new TreeIndex(t).ancestry(a.group).some((g) => g.id === disc.group.id);
        if (isAncestor) expect(inside, `${key} inside ${disc.group.id}`).toBe(true);
      }
    });
  });

  it("collapsed sibling discs do not overlap (I3, as drawn)", () => {
    const t = tree();
    for (const name of ALL_CUTS) {
      const collapsed = buildOverview(t, cut(name)).discs.filter((d) => d.role === "collapsed");
      for (let i = 0; i < collapsed.length; i++) {
        for (let j = i + 1; j < collapsed.length; j++) {
          const a = collapsed[i]?.group.region;
          const b = collapsed[j]?.group.region;
          if (a === undefined || b === undefined) continue;
          expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(a.r + b.r);
        }
      }
    }
  });

  it("the camera's bounding box is the tree's extent, the same for every cut", () => {
    const t = tree();
    expect(bboxFor(t.extent)).toEqual({ x: [-t.extent, t.extent], y: [-t.extent, t.extent] });
    for (const name of ALL_CUTS) {
      expect(buildOverview(t, cut(name)).extent).toBe(t.extent);
    }
  });
});

// ── B. Mixed cuts ──────────────────────────────────────────────────────

describe("B. a mixed cut, all four endpoint pairs", () => {
  const scene = buildOverview(tree(), cut("mixed"));
  const pairs = new Map<string, AggregateEdge[]>();
  for (const view of scene.relationships) {
    const pair = `${view.edge.from.type}>${view.edge.to.type}`;
    pairs.set(pair, [...(pairs.get(pair) ?? []), view.edge]);
  }

  it("has every endpoint pair", () => {
    expect([...pairs.keys()].sort()).toEqual(["group>group", "group>symbol", "symbol>group", "symbol>symbol"]);
  });

  it("only symbol→symbol is direct; everything else is an aggregate", () => {
    for (const view of scene.relationships) {
      const bothSymbols = view.edge.from.type === "symbol" && view.edge.to.type === "symbol";
      expect(view.edge.direct).toBe(bothSymbols);
    }
    expect(pairs.get("symbol>symbol")?.every((e) => e.direct)).toBe(true);
  });

  it("a direct relationship keeps Task 12's colour and width; an aggregate's width is from its count", () => {
    for (const view of scene.relationships) {
      expect(view.color).toBe(edgeColor(view.edge.kind));
      expect(view.width).toBe(view.edge.direct ? edgeSize(view.edge.kind) : aggregateWidth(view.edge.count));
    }
  });

  it("draws exactly one relationship per aggregate the server returned, never merged", () => {
    const c = cut("mixed");
    expect(scene.relationships.map((r) => r.edge.id)).toEqual(c.aggregates.map((a) => a.id));
    expect(new Set(scene.relationships.map((r) => r.edge.id)).size).toBe(c.aggregates.length);
  });

  it("each relationship joins the elements the server named", () => {
    for (const view of scene.relationships) {
      expect(view.source).toBe(endpointKey(view.edge.from));
      expect(view.target).toBe(endpointKey(view.edge.to));
      expect(scene.graph.hasNode(view.source)).toBe(true);
      expect(scene.graph.hasNode(view.target)).toBe(true);
    }
  });

  it("every element of the cut is drawn, as a group or as a symbol", () => {
    const c = cut("mixed");
    expect(scene.graph.order).toBe(c.elements.length);
    for (const element of c.elements) {
      expect(scene.graph.getNodeAttribute(endpointKey(element), "element")).toBe(element.type);
    }
    expect(scene.diagnostics).toEqual({ skippedElements: 0, skippedRelationships: 0, reasons: [] });
  });

  it("symbols are drawn inside their expanded file group, which is a container disc", () => {
    const containers = new Set(scene.discs.filter((d) => d.role === "container").map((d) => d.group.id));
    scene.graph.forEachNode((_key, a) => {
      if (a.element === "symbol") expect(containers.has(a.group)).toBe(true);
    });
    expect(containers.has("/")).toBe(true);
  });

  it("hidden relationships are listed and never drawn (AC4)", () => {
    const excluded = buildOverview(tree(), cut("mixed", "exclude"));
    expect(excluded.hidden.length).toBeGreaterThan(0);
    const drawn = new Set(excluded.relationships.map((r) => r.edge.id));
    for (const hidden of excluded.hidden) {
      expect(drawn.has(hidden.id)).toBe(false);
    }
  });

  it("the test filter changes what is drawn, never where", () => {
    const t = tree();
    const included = coordinates(buildOverview(t, cut("mixed", "include")));
    const excluded = coordinates(buildOverview(t, cut("mixed", "exclude")));
    expect(excluded).toEqual(included);
  });
});

describe("B. parallel relationships between one pair", () => {
  it("both directions between two projects get separate lanes on opposite sides", () => {
    const scene = buildOverview(tree(), cut("siblings"));
    const between = scene.relationships.filter(
      (r) => [r.source, r.target].sort().join() === [groupKey("/web/admin"), groupKey("/web/shop")].sort().join(),
    );
    expect(between).toHaveLength(2);
    expect(between.map((r) => r.lanes)).toEqual([2, 2]);
    expect(new Set(between.map((r) => r.lane))).toEqual(new Set([0, 1]));
    expect(new Set(between.map((r) => r.orientation))).toEqual(new Set([1, -1]));
  });

  it("several kinds one way are never folded into one line", () => {
    // The engine emits no second kind between one pair in the fixture
    // repository, so the case is built from a real aggregate: the same pair,
    // three kinds.
    const t = tree();
    const c = cut("siblings");
    const original = c.aggregates.find((a) => a.id === "call|g/web/admin|g/web/shop");
    expect(original).toBeDefined();
    if (original === undefined) return;
    const extra = (kind: AggregateEdge["kind"], count: number): AggregateEdge => ({
      ...original,
      id: `${kind}|g/web/admin|g/web/shop`,
      kind,
      count,
    });
    const scene = buildOverview(t, {
      ...c,
      aggregates: [...c.aggregates, extra("import", 40), extra("references", 3)],
    });
    const between = scene.relationships.filter(
      (r) => [r.source, r.target].sort().join() === [groupKey("/web/admin"), groupKey("/web/shop")].sort().join(),
    );
    expect(between.map((r) => r.edge.kind).sort()).toEqual(["call", "call", "import", "references"]);
    expect(new Set(between.map((r) => r.lane)).size).toBe(4);
    expect(between.every((r) => r.lanes === 4)).toBe(true);
    const widths = new Map(between.map((r) => [r.edge.kind + r.orientation, r.width]));
    expect(widths.get("import1") ?? widths.get("import-1")).toBe(aggregateWidth(40));
  });
});

describe("the builder never throws and reports what it skipped", () => {
  it("a cut for another analysis is refused whole", () => {
    const c = { ...cut("mixed"), analysis: 99 };
    const scene = buildOverview(tree(), c);
    expect(scene.graph.order).toBe(0);
    expect(scene.relationships).toEqual([]);
    expect(scene.diagnostics.reasons[0]).toMatch(/analysis 99/);
  });

  it("an element the tree does not have is skipped, and so is a relationship to it", () => {
    const c = cut("mixed");
    const broken: CutResult = {
      ...c,
      elements: [...c.elements, { type: "group", id: "/nowhere" }, { type: "symbol", id: 9999 }],
      aggregates: [
        ...c.aggregates,
        { ...(c.aggregates[0] as AggregateEdge), id: "call|g/nowhere|n9999", from: { type: "group", id: "/nowhere" }, to: { type: "symbol", id: 9999 } },
      ],
    };
    const scene = buildOverview(tree(), broken);
    expect(scene.diagnostics.skippedElements).toBe(2);
    expect(scene.diagnostics.skippedRelationships).toBe(1);
    expect(scene.graph.order).toBe(c.elements.length);
  });

  it("a coordinate Sigma cannot draw is skipped, not drawn at NaN", () => {
    const t = tree();
    const first = t.nodes[0];
    if (first === undefined) throw new Error("fixture has nodes");
    first.x = Number.NaN;
    const scene = buildOverview(t, cut("all"));
    expect(scene.graph.hasNode(symbolKey(first.id))).toBe(false);
    expect(scene.diagnostics.skippedElements).toBe(1);
  });
});

describe("locate finds a target's group region", () => {
  const t = tree();
  const index = new TreeIndex(t);

  it("a group: its own region", () => {
    const scene = buildOverview(index, cut("start"));
    expect(locateRegion(index, scene, { type: "group", id: "/web/shop" })).toBe(
      t.groups.find((g) => g.id === "/web/shop")?.region,
    );
  });

  it("a drawn symbol: its leaf group's region", () => {
    const scene = buildOverview(index, cut("mixed"));
    expect(locateRegion(index, scene, { type: "symbol", id: 5 })).toBe(
      t.groups.find((g) => g.id === "/web/shop/src/cart.ts")?.region,
    );
  });

  it("a symbol inside a collapsed group: that group's region", () => {
    const scene = buildOverview(index, cut("start"));
    expect(locateRegion(index, scene, { type: "symbol", id: 5 })).toBe(
      t.groups.find((g) => g.id === "/web")?.region,
    );
  });

  it("an unknown target: nothing", () => {
    const scene = buildOverview(index, cut("start"));
    expect(locateRegion(index, scene, { type: "symbol", id: 12345 })).toBeNull();
  });
});
