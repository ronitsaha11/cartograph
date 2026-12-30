/**
 * R-8 cut state: the expansion set, the breadcrumb and the figures the
 * Architecture view reads, on real `cartograph-serve` answers.
 */

import { describe, expect, it } from "vitest";

import type { CutResult, OverviewGroup } from "../../overview/types";
import {
  aggregatesAt,
  breadcrumb,
  canonical,
  collapseSet,
  conservation,
  CutModel,
  cutKey,
  endpointNames,
  ExpansionError,
  expandSet,
  expectedMembers,
  hiddenAt,
  isAncestorClosed,
  nearestVisible,
  requestFigures,
  sameSet,
  TreeModel,
  unclosed,
  unconnectedRequests,
} from "./model";
import { CUT_NAMES, idx, realCut, TREE } from "./testFixtures";

const MODEL = new TreeModel(TREE);

describe("the tree's structure comes from its parent links", () => {
  it("every group's parent is the group its `parent` id names", () => {
    for (const group of TREE.groups) {
      const p = MODEL.parent[group.index];
      if (group.parent === null) expect(p).toBe(-1);
      else expect(TREE.groups[p ?? -1]?.id).toBe(group.parent);
    }
  });

  it("ancestors end at the repository, nearest first", () => {
    expect(MODEL.ancestors(idx("/web/shop/src/cart.ts"))).toEqual([idx("/web/shop/src"), idx("/web/shop"), idx("/web"), 0]);
    expect(MODEL.ancestors(0)).toEqual([]);
  });

  it("does not guess from path prefixes: the unlocated group's parent is the repository", () => {
    // `<table>` has no path at all; its place comes only from `parent`.
    expect(breadcrumb(MODEL, idx("<table>")).map((c) => c.label)).toEqual([TREE.groups[0]?.label, "<Table>"]);
  });

  it("a breadcrumb runs from the repository to the group, through real parents", () => {
    const crumbs = breadcrumb(MODEL, idx("/services/orders/orders/views.py"));
    expect(crumbs.map((c) => c.index)).toEqual([0, idx("/services"), idx("/services/orders"), idx("/services/orders/orders"), idx("/services/orders/orders/views.py")]);
    expect(crumbs.map((c) => c.kind)).toEqual(["repository", "folder", "project", "folder", "file"]);
  });

  it("finds the enclosing project of a nested group", () => {
    expect(MODEL.enclosingProject(idx("/web/shop/src/cart.ts"))?.id).toBe("/web/shop");
    expect(MODEL.enclosingProject(idx("/web"))).toBeUndefined();
  });
});

describe("expansion sets stay ancestor-closed", () => {
  it("the server's own cuts and initial cut are ancestor-closed", () => {
    expect(isAncestorClosed(MODEL, canonical(TREE.initialCut.expanded))).toBe(true);
    for (const name of CUT_NAMES) {
      const cut = realCut(name, "exclude");
      expect(isAncestorClosed(MODEL, canonical(cut.expanded))).toBe(true);
    }
  });

  it("expanding adds one group whose parent is open", () => {
    const next = expandSet(MODEL, [], idx("/web"));
    expect(next).toEqual([idx("/web")]);
    expect(expandSet(MODEL, next, idx("/web/shop"))).toEqual([idx("/web"), idx("/web/shop")]);
  });

  it("refuses to expand a group whose parent is collapsed: nothing is sent", () => {
    expect(() => expandSet(MODEL, [], idx("/web/shop"))).toThrow(ExpansionError);
    expect(() => expandSet(MODEL, [], 9999)).toThrow(ExpansionError);
  });

  it("collapsing removes the group and everything expanded inside it", () => {
    const mixed = canonical(realCut("mixed", "exclude").expanded);
    const after = collapseSet(MODEL, mixed, idx("/services"));
    expect(after).toEqual([idx("/web"), idx("/web/shop"), idx("/web/shop/src"), idx("/web/shop/src/cart.ts")]);
    expect(isAncestorClosed(MODEL, after)).toBe(true);
    // Collapsing a sibling leaves the other branch as it was.
    expect(collapseSet(MODEL, mixed, idx("/web/shop/src"))).toEqual(mixed.filter((i) => i !== idx("/web/shop/src") && i !== idx("/web/shop/src/cart.ts")));
  });

  it("a set with an orphan is reported, not repaired", () => {
    expect(unclosed(MODEL, [idx("/web/shop")])).toEqual([idx("/web/shop")]);
    expect(isAncestorClosed(MODEL, [idx("/web/shop")])).toBe(false);
  });

  it("canonical sets are distinct, ascending and leave out the repository", () => {
    expect(canonical([7, 2, 2, 0, 6])).toEqual([2, 6, 7]);
    expect(sameSet([6, 2], [2, 6, 6])).toBe(true);
    expect(cutKey("exclude", [6, 2])).toBe("exclude|2,6");
    expect(cutKey("include", [2, 6])).not.toBe(cutKey("exclude", [2, 6]));
  });
});

describe("where a group is in a cut", () => {
  const mixed = new CutModel(realCut("mixed", "exclude"));

  it("shown, opened, or inside a collapsed group", () => {
    const g = (id: string) => MODEL.groupById(id) as OverviewGroup;
    expect(mixed.display(g("/web/admin"))).toBe("shown");
    expect(mixed.display(g("/web/shop"))).toBe("opened");
    expect(mixed.display(g("/web/admin/src/panel.ts"))).toBe("inside-collapsed");
  });

  it("a selection inside a collapsed group falls back to the nearest group on screen", () => {
    expect(nearestVisible(MODEL, mixed, idx("/web/admin/src/panel.ts"))).toBe(idx("/web/admin"));
    expect(nearestVisible(MODEL, mixed, idx("/web/shop"))).toBe(idx("/web/shop"));
    const start = new CutModel(realCut("start", "exclude"));
    expect(nearestVisible(MODEL, start, idx("/web/shop/src/cart.ts"))).toBe(idx("/web"));
  });
});

describe("figures are read from the payload", () => {
  it("request totals are the sum of the listed statuses; connected is exact + strong", () => {
    for (const group of TREE.groups) {
      const f = requestFigures(group.counts.requests);
      const listed = Object.values(group.counts.requests).reduce((s, c) => s + c.total, 0);
      expect(f.total.total).toBe(listed);
      expect(f.connected.total).toBe(group.counts.requests.exact.total + group.counts.requests.strong.total);
      expect(f.connected.total + f.unresolved.total).toBe(f.total.total);
    }
  });

  it("a shown group with requests and none connected is called out; connected ones are not", () => {
    const cut = new CutModel(realCut("start", "exclude"));
    expect(unconnectedRequests(MODEL, cut)).toEqual([]);
    // The same tree with the web group's decisions all refused.
    const web = MODEL.groupById("/web") as OverviewGroup;
    const refused = structuredClone(TREE);
    const w = refused.groups[web.index] as OverviewGroup;
    const all = w.counts.requests;
    w.counts.requests = {
      ...all,
      "no-match": { total: all.exact.total + all.strong.total, test: all.exact.test + all.strong.test, nonTest: all.exact.nonTest + all.strong.nonTest, unknown: 0 },
      exact: { total: 0, test: 0, nonTest: 0, unknown: 0 },
      strong: { total: 0, test: 0, nonTest: 0, unknown: 0 },
    };
    const out = unconnectedRequests(new TreeModel(refused), cut);
    expect(out.map((u) => u.group.id)).toEqual(["/web"]);
    expect(out[0]?.requests.total).toBe(7);
  });

  it("per-kind conservation holds on every real cut, under both filters", () => {
    for (const name of CUT_NAMES) {
      for (const tests of ["include", "exclude"] as const) {
        const check = conservation(realCut(name, tests));
        expect(check.holds).toBe(true);
        expect(check.kinds.length).toBeGreaterThan(0);
      }
    }
  });

  it("a cut whose totals do not add up is reported, and its figures are left as sent", () => {
    const cut: CutResult = structuredClone(realCut("start", "exclude"));
    const first = cut.summary.perKind[0];
    if (first === undefined) throw new Error("no kinds");
    first.total += 1;
    const check = conservation(cut);
    expect(check.holds).toBe(false);
    expect(check.kinds[0]?.total).toBe(first.total);
  });

  it("aggregates at an end are split into outgoing and incoming", () => {
    const cut = realCut("siblings", "exclude");
    const at = aggregatesAt(cut, { type: "group", id: "/web/admin" });
    expect(at.outgoing.map((a) => a.id).sort()).toEqual(["call|g/web/admin|g/web/shop", "http-call|g/web/admin|g/services"]);
    expect(at.incoming.map((a) => a.id)).toEqual(["call|g/web/shop|g/web/admin"]);
  });

  it("relationships the filter removed are found at their ends", () => {
    const cut = realCut("mixed", "exclude");
    for (const hidden of cut.hiddenRelationships) {
      expect(hiddenAt(cut, hidden.from)).toContainEqual(hidden);
    }
  });

  it("a member total is the aggregate's count under its own filter, count + hidden when tests are added", () => {
    const a = { count: 4, hidden: 1 };
    expect(expectedMembers(a, "exclude", "exclude")).toBe(4);
    expect(expectedMembers(a, "include", "include")).toBe(4);
    expect(expectedMembers(a, "exclude", "include")).toBe(5);
  });

  it("names ends from the tree and the analysis, never inventing one", () => {
    const names = endpointNames(MODEL, (id) => (id === 5 ? "loadCart" : undefined));
    expect(names.group("/web/shop")?.label).toBe("shop");
    expect(names.group("/nowhere")).toBeUndefined();
    expect(names.symbol(5)).toBe("loadCart");
    expect(names.symbol(6)).toBeUndefined();
  });
});
