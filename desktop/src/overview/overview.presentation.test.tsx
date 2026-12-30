/**
 * Test C: what the overview shows and says, without a browser.
 *
 * - Wording (13 §5.3, 13.1 §2.3): "Aggregate: N … Not a direct dependency
 *   between the two."; the test filter stated on every aggregate; a project
 *   called a project, with its manifest basis; never "depends on", never
 *   "application".
 * - Confidence as a histogram of (provenance, value) buckets, never one number.
 * - Path classes, `unknown` included.
 * - Groups: hollow distinct from unreadable and from parse diagnostics;
 *   badges for unresolved requests and unreadable files; internal counts.
 * - Drawing, through a recording 2D context: a hidden relationship draws
 *   nothing; an aggregate is double-stroked (the middle is cut out), a direct
 *   relationship is not; parallel relationships do not overlap; a hollow
 *   group is a dashed ring with no fill; count badges carry the count.
 *
 * Readouts are rendered with `react-dom/server`, as `panels.test.tsx` does.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { buildOverview, groupKey, TreeIndex, type OverviewScene } from "./build";
import { parseCutResult, parseOverviewTree } from "./contract";
import {
  countBadge,
  curveMidpoint,
  drawAnnotations,
  drawDiscs,
  drawRelationships,
  pickAt,
  relationshipCurve,
  COUNT_BADGE_MIN_LENGTH_PX,
  type Context2D,
  type Projection,
} from "./draw";
import {
  THICKNESS_LEGEND,
  UNCALIBRATED_NOTE,
  aggregateWidth,
  classRows,
  confidenceHistogram,
  groupBadges,
  groupTitle,
  hiddenSentence,
  isHollow,
  isHollowProject,
  relationshipSentence,
  testFilterSentence,
  type EndpointNames,
} from "./presentation";
import { GroupReadout, HiddenSummary, RelationshipReadout } from "./Readout";
import type { AggregateEdge, CutResult, OverviewGroup, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE: OverviewTree = parseOverviewTree(read("tree.json"));
const INDEX = new TreeIndex(TREE);
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult =>
  parseCutResult(read(`cut-${name}-${tests}.json`));
const group = (id: string): OverviewGroup => {
  const g = TREE.groups.find((x) => x.id === id);
  if (g === undefined) throw new Error(`no group ${id}`);
  return g;
};
const aggregate = (c: CutResult, id: string): AggregateEdge => {
  const a = c.aggregates.find((x) => x.id === id);
  if (a === undefined) throw new Error(`no aggregate ${id}`);
  return a;
};

const LABELS: Record<number, string> = { 1: "list_orders", 5: "loadCart", 6: "loadOrder", 7: "get_order", 8: "loadInvoices" };
const NAMES: EndpointNames = {
  group: (id) => INDEX.groups.get(id),
  symbol: (id) => LABELS[id],
};

// ── Wording ────────────────────────────────────────────────────────────

describe("C. relationship wording", () => {
  const start = cut("start");
  const mixed = cut("mixed");

  it("a group-level relationship is an aggregate, never a dependency", () => {
    const text = relationshipSentence(aggregate(start, "http-call|g/web|g/services"), NAMES);
    expect(text).toBe(
      "Aggregate: 7 HTTP calls from code in `web` to handlers in `services`. Not a direct dependency between the two.",
    );
  });

  it("a mixed relationship (group to symbol, symbol to group) is an aggregate", () => {
    expect(relationshipSentence(aggregate(mixed, "http-call|g/web/admin|n1"), NAMES)).toBe(
      "Aggregate: 1 HTTP call from code in `web/admin` to `list_orders`. Not a direct dependency between the two.",
    );
    expect(relationshipSentence(aggregate(mixed, "orm-access|n1|g/services/orders/orders/models.py"), NAMES)).toBe(
      "Aggregate: 1 ORM access from `list_orders` to code in `services/orders/orders/models.py`. Not a direct dependency between the two.",
    );
  });

  it("only symbol to symbol is direct", () => {
    expect(relationshipSentence(aggregate(mixed, "http-call|n5|n1"), NAMES)).toBe(
      "Direct: 2 HTTP calls from `loadCart` to `list_orders`.",
    );
  });

  it("an unlocated group is named by its label", () => {
    expect(
      relationshipSentence(aggregate(mixed, "queries|g/services/orders/orders/models.py|g%3Ctable%3E"), NAMES),
    ).toBe(
      "Aggregate: 1 table query from code in `services/orders/orders/models.py` to <Table> parts. Not a direct dependency between the two.",
    );
  });

  it("no sentence anywhere says 'depends on'", () => {
    for (const name of ["start", "mixed", "siblings", "files", "all"]) {
      for (const tests of ["include", "exclude"] as const) {
        const c = cut(name, tests);
        for (const a of c.aggregates) {
          expect(relationshipSentence(a, NAMES)).not.toMatch(/depends on|dependency of/i);
        }
        for (const h of c.hiddenRelationships) {
          expect(hiddenSentence(h, NAMES)).not.toMatch(/depends on/i);
        }
      }
    }
  });

  it("every aggregate states the test filter in force", () => {
    const included = aggregate(cut("siblings", "include"), "http-call|g/web/shop|g/services");
    expect(testFilterSentence("include", included)).toBe(
      "Includes test paths: 1 of 5 relationships involves one.",
    );
    const excluded = aggregate(cut("siblings", "exclude"), "http-call|g/web/shop|g/services");
    expect(testFilterSentence("exclude", excluded)).toBe(`Excludes ${excluded.hidden} relationship${excluded.hidden === 1 ? "" : "s"} involving test paths.`);
    expect(excluded.hidden).toBe(1);
    const none = aggregate(cut("mixed", "include"), "http-call|g/web/admin|n1");
    expect(testFilterSentence("include", none)).toBe("Includes test paths: 0 of 1 relationship involve one.");
  });

  it("a hidden relationship is stated, with its count, as not drawn", () => {
    const h = cut("mixed", "exclude").hiddenRelationships[0];
    expect(h).toBeDefined();
    if (h === undefined) return;
    expect(hiddenSentence(h, NAMES)).toBe(
      "Not drawn: 1 HTTP call from code in `web/shop/src/cart.test.ts` to `list_orders`, all involving test paths, are excluded by the test filter.",
    );
  });
});

describe("C. confidence is a histogram, never one number", () => {
  const edge = aggregate(cut("start"), "http-call|g/web|g/services");

  it("keeps every (provenance, value) bucket with its count", () => {
    expect(confidenceHistogram(edge.confidence)).toEqual([
      { provenance: "route-matcher", value: "0.784", deterministic: true, count: 6 },
      { provenance: "route-matcher", value: "0.64", deterministic: true, count: 1 },
    ]);
    const total = confidenceHistogram(edge.confidence).reduce((n, r) => n + r.count, 0);
    expect(total).toBe(edge.count);
  });

  it("is a histogram even with one bucket", () => {
    const one = aggregate(cut("start"), "queries|g/services|g%3Ctable%3E");
    expect(one.confidence).toHaveLength(1);
    const html = renderToStaticMarkup(
      <RelationshipReadout view={buildOverview(INDEX, cut("start")).relationships[1] ?? (undefined as never)} tests="include" calibrated={false} names={NAMES} />,
    );
    expect(html).toContain("Confidence histogram");
    expect(html).toContain("<td>0.8</td><td>1</td>");
  });

  it("the readout never shows an average, a maximum or a single confidence figure", () => {
    for (const view of buildOverview(INDEX, cut("start")).relationships) {
      const html = renderToStaticMarkup(
        <RelationshipReadout view={view} tests="include" calibrated={false} names={NAMES} />,
      );
      expect(html).not.toMatch(/average|mean|max(imum)?|overall confidence|confidence:\s*0/i);
      const rows = html.match(/<tr>/g)?.length ?? 0;
      expect(rows).toBe(view.edge.confidence.length + classRows(view.edge.classes).length);
    }
  });

  it("says confidence is uncalibrated while it is", () => {
    expect(TREE.calibrated).toBe(false);
    const view = buildOverview(INDEX, cut("start")).relationships[0];
    if (view === undefined) throw new Error("a relationship");
    const html = renderToStaticMarkup(<RelationshipReadout view={view} tests="include" calibrated={false} names={NAMES} />);
    expect(html).toContain(UNCALIBRATED_NOTE);
  });
});

describe("C. path classes", () => {
  it("lists every non-zero source → target cell, unknown included", () => {
    const edge = aggregate(cut("mixed"), "queries|g/services/orders/orders/models.py|g%3Ctable%3E");
    expect(classRows(edge.classes)).toEqual([{ key: "non-test>unknown", label: "non-test → unknown", count: 1 }]);
    const testEdge = aggregate(cut("mixed"), "http-call|g/web/shop/src/cart.test.ts|n1");
    expect(classRows(testEdge.classes)).toEqual([{ key: "test>non-test", label: "test → non-test", count: 1 }]);
  });
});

describe("C. readout markup", () => {
  it("an aggregate shows the headline, the filter, the legend and both tables", () => {
    const scene = buildOverview(INDEX, cut("siblings", "exclude"));
    const view = scene.relationships.find((r) => r.edge.id === "http-call|g/web/shop|g/services");
    if (view === undefined) throw new Error("relationship");
    const html = renderToStaticMarkup(<RelationshipReadout view={view} tests="exclude" calibrated={false} names={NAMES} />);
    expect(html).toContain('data-kind="aggregate"');
    expect(html).toContain("Aggregate: 4 HTTP calls from code in `web/shop` to handlers in `services`.");
    expect(html).toContain("Not a direct dependency between the two.");
    expect(html).toContain("Excludes 1 relationship involving test paths.");
    expect(html).toContain(THICKNESS_LEGEND);
    expect(html).toContain("from 3 sources to 3 targets (3 distinct pairs)");
  });

  it("a direct relationship shows no aggregate legend", () => {
    const view = buildOverview(INDEX, cut("mixed")).relationships.find((r) => r.edge.direct);
    if (view === undefined) throw new Error("direct");
    const html = renderToStaticMarkup(<RelationshipReadout view={view} tests="include" calibrated={false} names={NAMES} />);
    expect(html).toContain('data-kind="direct"');
    expect(html).not.toContain("Not a direct dependency");
    expect(html).not.toContain(THICKNESS_LEGEND);
  });

  it("the hidden summary appears only when tests are excluded and something was hidden", () => {
    const excluded = cut("mixed", "exclude");
    const html = renderToStaticMarkup(<HiddenSummary hidden={excluded.hiddenRelationships} tests="exclude" names={NAMES} />);
    expect(html).toContain("1 relationship in 1 connection not drawn");
    expect(renderToStaticMarkup(<HiddenSummary hidden={excluded.hiddenRelationships} tests="include" names={NAMES} />)).toBe("");
    expect(renderToStaticMarkup(<HiddenSummary hidden={[]} tests="exclude" names={NAMES} />)).toBe("");
  });
});

// ── Groups ─────────────────────────────────────────────────────────────

describe("C. groups: labels, hierarchy, hollow, badges", () => {
  it("a project carries its manifest basis and is called a project", () => {
    expect(groupTitle(group("/web/shop"))).toBe("web/shop · project · package.json");
    expect(groupTitle(group("/services/orders"))).toBe("services/orders · project · pyproject.toml");
    for (const g of TREE.groups) {
      expect(groupTitle(g)).not.toMatch(/application|service\b|app\b/i);
    }
  });

  it("each kind is named by the API's own word", () => {
    expect(groupTitle(group("/"))).toBe("overview-fixture · repository");
    expect(groupTitle(group("/services"))).toBe("services · folder");
    expect(groupTitle(group("/web/shop/src/cart.ts"))).toBe("cart.ts · file");
    expect(groupTitle(group("<table>"))).toBe("<Table> · unlocated");
  });

  it("hollow (nothing mapped) is distinct from unreadable and from a parse diagnostic", () => {
    // docs: a project, a file read, nothing named in it, nothing wrong (D11).
    expect(isHollow(group("/docs"))).toBe(true);
    expect(isHollowProject(group("/docs"))).toBe(true);
    expect(groupBadges(group("/docs"), 0)).toEqual(["hollow project: nothing named, 1 file read"]);
    // broken.ts: read, a parse diagnostic, nothing mapped; not unreadable, and
    // not a hollow project (R-8: only a project is called hollow).
    expect(isHollowProject(group("/web/admin/src/broken.ts"))).toBe(false);
    expect(groupBadges(group("/web/admin/src/broken.ts"), 0)).toEqual(["0 parts mapped, 1 file read"]);
    // legacy.ts: could not be read at all.
    expect(groupBadges(group("/web/admin/src/legacy.ts"), 0)).toEqual([
      "0 parts mapped, 1 file read",
      "1 unreadable file",
    ]);
    // A mapped project with an unreadable file and internal relationships.
    expect(groupBadges(group("/web/admin"), 2)).toEqual(["4 parts", "2 internal", "1 unreadable file"]);
  });

  it("the group readout says hollow, and its coverage", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const docs = scene.discs.find((d) => d.group.id === "/docs");
    if (docs === undefined) throw new Error("docs");
    const html = renderToStaticMarkup(<GroupReadout disc={docs} />);
    expect(html).toContain('data-hollow="true"');
    expect(html).toContain("hollow project: nothing named, 1 file read");
    expect(html).toContain("1 files read, 0 with mapped parts, 0 unreadable.");
  });

  it("internal relationship counts come from the cut's summary", () => {
    const scene = buildOverview(INDEX, cut("siblings"));
    const admin = scene.discs.find((d) => d.group.id === "/web/admin");
    expect(admin?.internal).toBe(2);
    expect(scene.discs.find((d) => d.group.id === "/services")?.internal).toBe(4);
  });

  it("nested groups are drawn outermost first, collapsed groups over their containers", () => {
    const scene = buildOverview(INDEX, cut("mixed"));
    const depths = scene.discs.map((d) => d.group.depth);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
    expect(scene.discs[0]?.group.id).toBe("/");
    expect(scene.discs.filter((d) => d.role === "collapsed").map((d) => d.group.id).sort()).toEqual(
      cut("mixed").elements.filter((e) => e.type === "group").map((e) => String(e.id)).sort(),
    );
  });

  it("an expanded file group holds its symbols and is drawn as a container", () => {
    const scene = buildOverview(INDEX, cut("mixed"));
    const cart = scene.discs.find((d) => d.group.id === "/web/shop/src/cart.ts");
    expect(cart?.role).toBe("container");
    let inside = 0;
    scene.graph.forEachNode((_k, a) => {
      if (a.group === "/web/shop/src/cart.ts") inside += 1;
    });
    expect(inside).toBe(3);
  });
});

// ── Drawing ────────────────────────────────────────────────────────────

type Call = { op: string; args: unknown[]; state: Record<string, unknown> };

/** A 2D context that records every call with the state in force. */
function recorder(): Context2D & { calls: Call[] } {
  const state: Record<string, unknown> = {
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    dash: [] as number[],
  };
  const calls: Call[] = [];
  const log = (op: string) => (...args: unknown[]) => {
    calls.push({ op, args, state: { ...state } });
  };
  const ctx = {
    calls,
    setLineDash: (segments: number[]) => {
      state.dash = segments;
    },
    beginPath: log("beginPath"),
    moveTo: log("moveTo"),
    lineTo: log("lineTo"),
    quadraticCurveTo: log("quadraticCurveTo"),
    arc: log("arc"),
    closePath: log("closePath"),
    fill: log("fill"),
    stroke: log("stroke"),
    clearRect: log("clearRect"),
    fillRect: log("fillRect"),
    fillText: log("fillText"),
    measureText: (text: string) => ({ width: text.length * 6 }),
  };
  for (const key of ["globalCompositeOperation", "globalAlpha", "fillStyle", "strokeStyle", "lineWidth", "font", "textAlign", "textBaseline"]) {
    Object.defineProperty(ctx, key, {
      get: () => state[key],
      set: (value: unknown) => {
        state[key] = value;
      },
    });
  }
  return ctx as unknown as Context2D & { calls: Call[] };
}

/** An identity-like projection: 40 px per overview unit, centred on 400,400. */
const PROJECTION: Projection = {
  toViewport: (p) => ({ x: 400 + p.x * 40, y: 400 - p.y * 40 }),
  scale: 40,
  symbolRadius: 4,
};
const SIZE = { width: 800, height: 800 };

function draw(scene: OverviewScene) {
  const discs = recorder();
  const lines = recorder();
  const notes = recorder();
  drawDiscs(discs, scene, PROJECTION, SIZE);
  const stats = drawRelationships(lines, scene, PROJECTION, SIZE);
  drawAnnotations(notes, scene, PROJECTION, SIZE);
  return { discs, lines, notes, stats };
}

describe("C. drawing", () => {
  it("draws every drawable relationship and nothing for a hidden one (AC4)", () => {
    const scene = buildOverview(INDEX, cut("mixed", "exclude"));
    const { lines, stats } = draw(scene);
    expect(stats.aggregates + stats.direct).toBe(scene.relationships.length);
    const curves = lines.calls.filter((c) => c.op === "quadraticCurveTo" && c.state.globalCompositeOperation === "source-over");
    expect(curves).toHaveLength(scene.relationships.length);
    // The hidden relationship's ends are both drawn elements; no curve joins them.
    const hidden = scene.hidden[0];
    if (hidden === undefined) throw new Error("hidden");
    const from = PROJECTION.toViewport(scene.graph.getNodeAttributes(groupKey("/web/shop/src/cart.test.ts")));
    const shown = scene.relationships.map((r) => relationshipCurve(scene, r, PROJECTION));
    expect(shown.some((c) => Math.hypot(c.start.x - from.x, c.start.y - from.y) <= 41)).toBe(false);
  });

  it("an aggregate is double-stroked: a full stroke, then its middle cut out", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const { lines } = draw(scene);
    const strokes = lines.calls.filter((c) => c.op === "stroke");
    const outer = strokes.filter((c) => c.state.globalCompositeOperation === "source-over");
    const inner = strokes.filter((c) => c.state.globalCompositeOperation === "destination-out");
    expect(outer.length).toBeGreaterThan(0);
    expect(inner).toHaveLength(outer.length);
    outer.forEach((o, i) => {
      expect(inner[i]?.state.lineWidth).toBe(Math.max(1, (o.state.lineWidth as number) - 2));
    });
  });

  it("a direct relationship is single-stroked in Task 12's colour", () => {
    const scene = buildOverview(INDEX, cut("all"));
    expect(scene.relationships.every((r) => r.edge.direct)).toBe(true);
    const { lines } = draw(scene);
    expect(lines.calls.some((c) => c.state.globalCompositeOperation === "destination-out")).toBe(false);
  });

  it("thickness grows with log(count), never with confidence", () => {
    expect(aggregateWidth(1)).toBe(3);
    expect(aggregateWidth(10)).toBeCloseTo(4.5, 12);
    expect(aggregateWidth(100)).toBeCloseTo(6, 12);
    expect(aggregateWidth(1e9)).toBe(9);
    const a = aggregate(cut("start"), "http-call|g/web|g/services");
    const lowConfidence: AggregateEdge = { ...a, confidence: [{ ...a.confidence[0]!, value: 0.01 }] };
    const view = buildOverview(INDEX, { ...cut("start"), aggregates: [lowConfidence] }).relationships[0];
    expect(view?.width).toBe(aggregateWidth(a.count));
  });

  it("parallel relationships between one pair are drawn apart", () => {
    const scene = buildOverview(INDEX, cut("siblings"));
    const between = scene.relationships.filter((r) => r.lanes === 2);
    expect(between).toHaveLength(2);
    const [a, b] = between.map((r) => curveMidpoint(relationshipCurve(scene, r, PROJECTION)));
    expect(Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0))).toBeGreaterThanOrEqual(11.9);
  });

  it("a lone relationship is straight", () => {
    const scene = buildOverview(INDEX, cut("start"));
    for (const r of scene.relationships) {
      const c = relationshipCurve(scene, r, PROJECTION);
      const cross = (c.control.x - c.start.x) * (c.end.y - c.start.y) - (c.control.y - c.start.y) * (c.end.x - c.start.x);
      expect(Math.abs(cross)).toBeLessThan(1e-6);
    }
  });

  it("a relationship ends at the edge of a group's disc, not at its centre", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const r = scene.relationships.find((x) => x.edge.id === "http-call|g/web|g/services");
    if (r === undefined) throw new Error("relationship");
    const c = relationshipCurve(scene, r, PROJECTION);
    const target = group("/services").region;
    const centre = PROJECTION.toViewport(target);
    expect(Math.hypot(c.end.x - centre.x, c.end.y - centre.y)).toBeCloseTo(target.r * 40, 6);
  });

  it("both ends of every relationship sit on their element's edge, in every cut", () => {
    // Two large sibling discs (Collapse all's /web and /services) once left a
    // relationship starting at a disc's centre, across the disc and its title.
    for (const name of ["start", "mixed", "siblings", "files", "all"] as const) {
      const scene = buildOverview(INDEX, cut(name));
      for (const r of scene.relationships) {
        const c = relationshipCurve(scene, r, PROJECTION);
        for (const [key, point] of [
          [r.source, c.start],
          [r.target, c.end],
        ] as const) {
          const attributes = scene.graph.getNodeAttributes(key);
          const centre = PROJECTION.toViewport(attributes);
          const expected =
            attributes.element === "symbol"
              ? PROJECTION.symbolRadius + 1
              : (scene.groups.get(key)?.region.r ?? Number.NaN) * PROJECTION.scale;
          expect(Math.hypot(point.x - centre.x, point.y - centre.y), `${name} ${r.edge.id} ${key}`).toBeCloseTo(expected, 6);
        }
      }
    }
  });

  it("no relationship is drawn across one of its own ends", () => {
    // Another element's relationship may cross a disc (lines are drawn over
    // discs); a relationship's own line never reaches its ends' centres.
    for (const name of ["start", "mixed", "siblings", "files"] as const) {
      const scene = buildOverview(INDEX, cut(name));
      for (const disc of scene.discs.filter((d) => d.role === "collapsed")) {
        const key = groupKey(disc.group.id);
        const hit = pickAt(scene, PROJECTION, PROJECTION.toViewport(disc.group.region));
        const own = hit?.type === "relationship" && (hit.view.source === key || hit.view.target === key);
        expect(own, `${name} ${disc.group.id}`).toBe(false);
      }
    }
    // Collapse all's two large siblings, where the defect was.
    const start = buildOverview(INDEX, cut("start"));
    const web = pickAt(start, PROJECTION, PROJECTION.toViewport(group("/web").region));
    expect(web?.type === "group" && web.disc.group.id).toBe("/web");
  });

  it("a hollow group is a dashed ring with no fill", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const { discs } = draw(scene);
    const docs = group("/docs").region;
    const c = PROJECTION.toViewport(docs);
    const arcIndex = discs.calls.findIndex((x) => x.op === "arc" && x.args[0] === c.x && x.args[1] === c.y);
    expect(arcIndex).toBeGreaterThanOrEqual(0);
    const next = discs.calls.slice(arcIndex + 1, discs.calls.findIndex((x, i) => i > arcIndex && x.op === "beginPath"));
    expect(next.some((x) => x.op === "fill")).toBe(false);
    const stroke = next.find((x) => x.op === "stroke");
    expect(stroke?.state.dash).toEqual([5, 4]);
  });

  it("a mapped collapsed group is filled", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const { discs } = draw(scene);
    const web = PROJECTION.toViewport(group("/web").region);
    const arcIndex = discs.calls.findIndex((x) => x.op === "arc" && x.args[0] === web.x && x.args[1] === web.y);
    expect(discs.calls[arcIndex + 1]?.op).toBe("fill");
  });

  it("a count badge sits in the gap between two packed siblings, and only when the pair is legible", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const view = scene.relationships.find((r) => r.edge.id === "http-call|g/web|g/services");
    if (view === undefined) throw new Error("relationship");
    // Rim to rim the line is short (20 px here); the badge still shows, at its middle.
    const c = relationshipCurve(scene, view, PROJECTION);
    expect(Math.hypot(c.end.x - c.start.x, c.end.y - c.start.y)).toBeLessThan(COUNT_BADGE_MIN_LENGTH_PX);
    const notes = recorder();
    drawAnnotations(notes, scene, PROJECTION, SIZE);
    const badge = notes.calls.find((x) => x.op === "fillText" && x.args[0] === "7");
    const m = curveMidpoint(c);
    expect([badge?.args[1], badge?.args[2]]).toEqual([m.x, m.y]);
    // Zoomed out until the two centres are under 60 px apart, it is not drawn.
    const far: Projection = { ...PROJECTION, toViewport: (p) => ({ x: 400 + p.x * 2, y: 400 - p.y * 2 }), scale: 2 };
    const a = far.toViewport(group("/web").region);
    const b = far.toViewport(group("/services").region);
    expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeLessThan(COUNT_BADGE_MIN_LENGTH_PX);
    const quiet = recorder();
    drawAnnotations(quiet, scene, far, SIZE);
    expect(quiet.calls.filter((x) => x.op === "fillText").map((x) => String(x.args[0]))).not.toContain("7");
  });

  it("titles and badges are written on large enough discs; the count badge carries the count", () => {
    const scene = buildOverview(INDEX, cut("start"));
    const { notes } = draw(scene);
    const texts = notes.calls.filter((c) => c.op === "fillText").map((c) => String(c.args[0]));
    expect(texts).toContain("web · folder");
    expect(texts).toContain("9 parts");
    expect(texts).toContain("7");
    expect(countBadge(scene.relationships[0]!)).toBe("7");
  });

  it("a direct relationship's badge appears only when it counts more than one", () => {
    const scene = buildOverview(INDEX, cut("mixed"));
    const direct = scene.relationships.filter((r) => r.edge.direct);
    expect(direct.map((r) => countBadge(r)).sort()).toEqual(["×2", null].sort());
  });
});

describe("C. picking", () => {
  const scene = buildOverview(INDEX, cut("mixed"));

  it("a symbol under the pointer wins", () => {
    const at = PROJECTION.toViewport(scene.graph.getNodeAttributes("n:5"));
    expect(pickAt(scene, PROJECTION, at)).toEqual({ type: "symbol", key: "n:5", nodeId: 5 });
  });

  it("a relationship is picked near its curve", () => {
    const view = scene.relationships.find((r) => r.edge.id === "http-call|g/web/admin|g/services/billing");
    if (view === undefined) throw new Error("relationship");
    const m = curveMidpoint(relationshipCurve(scene, view, PROJECTION));
    const hit = pickAt(scene, PROJECTION, m);
    expect(hit?.type).toBe("relationship");
  });

  it("otherwise the innermost disc that contains the point", () => {
    const docs = PROJECTION.toViewport(group("/docs").region);
    const hit = pickAt(scene, PROJECTION, docs);
    expect(hit?.type === "group" && hit.disc.group.id).toBe("/docs");
    expect(pickAt(scene, PROJECTION, { x: -5000, y: -5000 })).toBeNull();
  });
});
