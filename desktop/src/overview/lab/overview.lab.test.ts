/**
 * The harness's cut selection against the real server's cuts.
 *
 * The harness and the B4 benchmark choose selections with `select.ts`. These
 * tests check its element prediction against every cut `cartograph-serve`
 * returned for the fixture, so the benchmark's "largest supported cut" is a
 * cut the server would actually serve.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseCutResult, parseOverviewTree } from "../contract";
import { collapse, everything, expand, largestWithin, predictElements, shapeOf } from "./select";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE = parseOverviewTree(read("tree.json"));
const SHAPE = shapeOf(TREE);
const indexOf = (id: string) => TREE.groups.find((g) => g.id === id)?.index ?? -1;

describe("element prediction matches the server", () => {
  it.each(["start", "mixed", "siblings", "files", "all"])("cut %s", (name) => {
    const cut = parseCutResult(read(`cut-${name}-include.json`));
    const expanded = cut.expandAll ? everything(TREE).expanded : cut.expanded;
    expect(predictElements(SHAPE, expanded)).toBe(cut.elements.length);
  });

  it("the tree's initial cut", () => {
    expect(predictElements(SHAPE, TREE.initialCut.expanded)).toBe(TREE.initialCut.elements);
  });
});

describe("expand and collapse keep a selection closed", () => {
  it("expanding a deep group expands its ancestors", () => {
    const out = expand(SHAPE, [], indexOf("/web/shop/src/cart.ts"));
    expect(out.map((i) => TREE.groups[i]?.id)).toEqual(["/web", "/web/shop", "/web/shop/src", "/web/shop/src/cart.ts"]);
  });

  it("collapsing a group removes it and its descendants", () => {
    const all = everything(TREE).expanded;
    const out = collapse(SHAPE, all, indexOf("/web/shop"));
    expect(out.some((i) => TREE.groups[i]?.id.startsWith("/web/shop"))).toBe(false);
    expect(out).toContain(indexOf("/web/admin"));
  });
});

describe("the largest selection within a cap", () => {
  it("never exceeds the cap and is predicted exactly", () => {
    for (const cap of [4, 5, 8, 12, 15]) {
      const { expanded, elements } = largestWithin(TREE, cap);
      expect(elements).toBeLessThanOrEqual(cap);
      expect(predictElements(SHAPE, expanded)).toBe(elements);
    }
  });

  it("when everything fits: every symbol, and the groups that hold nothing stay visible", () => {
    // `expandAll` expands a hollow group into nothing; the harness keeps it
    // collapsed, so it is still seen. Here: `docs`, `broken.ts`, `legacy.ts`.
    const { expanded, elements } = largestWithin(TREE, 2000);
    const empty = TREE.groups.filter((g) => g.parent !== null && (SHAPE.children[g.index]?.length ?? 0) === 0 && (SHAPE.symbols[g.index] ?? 0) === 0);
    expect(empty.map((g) => g.id).sort()).toEqual(["/docs", "/web/admin/src/broken.ts", "/web/admin/src/legacy.ts"]);
    expect(elements).toBe(TREE.nodes.length + empty.length);
    expect(expanded.some((i) => empty.some((g) => g.index === i))).toBe(false);
  });
});
