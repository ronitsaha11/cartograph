/**
 * R-10.1 C: readability of the overview map, without a browser.
 *
 * - Annotations never overlap: group titles, symbol names and count badges
 *   are placed so that no two boxes intersect, every one lies wholly in the
 *   viewport, no text lies over a symbol, and every text has a background,
 *   so a relationship line under it never runs through its letters.
 * - A small group is titled outside its disc where there is room (R-10
 *   drew it as an untitled dot), and what is left out is counted and
 *   disclosed on the map, never silently dropped.
 * - The selected or located element is ringed and named, however crowded.
 * - Dense clusters: symbols are sized by their spacing, so they do not
 *   overlap, and zooming in separates them (R-10: a solid mass at 3×).
 *   Positions never change.
 * - Fit and Locate frame every drawn disc, the outer rings included, with a
 *   margin in pixels, at every viewport size.
 * - A small symbol is still easy to pick.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { Frame } from "../readability";
import { assignSpacing, buildOverview, SYMBOL_COLORS, SYMBOL_SIZE, symbolKey, TreeIndex, type OverviewScene } from "./build";
import { bboxFor, FRAME_MARGIN_PX, fitPoints, OverviewCamera, type CameraSurface } from "./camera";
import { parseCutResult, parseOverviewTree } from "./contract";
import {
  badgeHalf,
  disclosureText,
  drawAnnotations,
  layoutAnnotations,
  PACKED_SPACING_PX,
  pickAt,
  SELECTION_COLOR,
  SYMBOL_MIN_PX,
  symbolPixels,
  TextCache,
  type Box,
  type Context2D,
  type Projection,
} from "./draw";
import type { CutResult, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE: OverviewTree = parseOverviewTree(read("tree.json"));
const INDEX = new TreeIndex(TREE);
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult =>
  parseCutResult(read(`cut-${name}-${tests}.json`));
const CUTS = ["start", "mixed", "siblings", "files", "all"] as const;
const SCENES: [string, OverviewScene][] = CUTS.flatMap((name) =>
  (["include", "exclude"] as const).map((tests): [string, OverviewScene] => [`${name}/${tests}`, buildOverview(INDEX, cut(name, tests))]),
);

type Call = { op: string; args: unknown[]; state: Record<string, unknown> };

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
  };
  const calls: Call[] = [];
  const log = (op: string) => (...args: unknown[]) => {
    calls.push({ op, args, state: { ...state } });
  };
  const ctx = {
    calls,
    setLineDash: log("setLineDash"),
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
    drawImage: log("drawImage"),
    setTransform: log("setTransform"),
    measureText: (text: string) => ({ width: text.length * (String(state.font).startsWith("11px") ? 6.5 : 6) }),
  };
  for (const key of Object.keys(state)) {
    Object.defineProperty(ctx, key, {
      get: () => state[key],
      set: (value: unknown) => {
        state[key] = value;
      },
    });
  }
  return ctx as unknown as Context2D & { calls: Call[] };
}

/** A projection `scale` px per overview unit, centred on `centre` (overview units) in a `size` viewport. */
function projection(scale: number, size = { width: 800, height: 600 }, centre = { x: 0, y: 0 }): Projection {
  return {
    toViewport: (p) => ({ x: size.width / 2 + (p.x - centre.x) * scale, y: size.height / 2 - (p.y - centre.y) * scale }),
    scale,
    symbolRadius: SYMBOL_SIZE,
    symbolRadiusOf: (a) => symbolPixels(a.spacing, scale),
  };
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * A scene with a dense cluster: `n` test symbols packed on a spiral inside
 * one file's disc (`spacing` overview units apart at most), as in Plane's
 * contract/app and Airflow's test_scheduler_job.py.
 */
function denseScene(n: number): { scene: OverviewScene; file: string } {
  const scene = buildOverview(INDEX, cut("all", "include"));
  const file = "/web/admin/src/panel.ts";
  const region = INDEX.groups.get(file)?.region;
  if (region === undefined) throw new Error("no file");
  for (let i = 0; i < n; i++) {
    const r = region.r * 0.9 * Math.sqrt((i + 0.5) / n);
    const t = i * 2.399963;
    scene.graph.addNode(symbolKey(100000 + i), {
      x: region.x + r * Math.cos(t),
      y: region.y + r * Math.sin(t),
      size: SYMBOL_SIZE,
      color: SYMBOL_COLORS.test,
      label: `test_scheduler_case_${i}`,
      zIndex: 2,
      element: "symbol",
      group: file,
      nodeId: 100000 + i,
    });
  }
  assignSpacing(scene.graph, scene.groups);
  return { scene, file };
}

/**
 * The dense scene with `n` counted relationships between its cluster's
 * symbols, so count badges crowd and are slid along their curves.
 */
function badgedScene(n: number): OverviewScene {
  // 60 symbols: room for badges at close zoom, so they crowd up to each other.
  const { scene } = denseScene(60);
  const template = scene.relationships.find((r) => !r.edge.direct) ?? scene.relationships[0];
  if (template === undefined) throw new Error("no relationship");
  const relationships = [...scene.relationships];
  for (let i = 0; i < n; i++) {
    relationships.push({
      ...template,
      edge: { ...template.edge, id: `synthetic-${i}`, count: 10 + i, direct: false },
      source: symbolKey(100000 + (i % 60)),
      target: symbolKey(100000 + ((i * 37 + 11) % 60)),
      lane: 0,
      lanes: 1,
      orientation: 1,
    });
  }
  return { ...scene, relationships };
}

describe("R-10.1 C: symbol spacing and size", () => {
  it("each symbol's spacing is the distance to its nearest neighbour in its group (checked against all pairs)", () => {
    const { scene } = denseScene(300);
    const byGroup = new Map<string, { key: string; x: number; y: number }[]>();
    scene.graph.forEachNode((key, a) => {
      if (a.element !== "symbol") return;
      byGroup.set(a.group, [...(byGroup.get(a.group) ?? []), { key, x: a.x, y: a.y }]);
    });
    for (const list of byGroup.values()) {
      if (list.length < 2) continue;
      for (const p of list) {
        const nearest = Math.min(...list.filter((q) => q !== p).map((q) => Math.hypot(q.x - p.x, q.y - p.y)));
        expect(scene.graph.getNodeAttribute(p.key, "spacing")).toBeCloseTo(nearest, 12);
      }
    }
  });

  it("spacing is a measure only: no symbol's coordinates change", () => {
    const scene = buildOverview(INDEX, cut("all", "include"));
    scene.graph.forEachNode((key, a) => {
      if (a.element !== "symbol" || a.nodeId === undefined) return;
      const node = TREE.nodes.find((n) => n.id === a.nodeId);
      expect([a.x, a.y], key).toEqual([node?.x, node?.y]);
    });
  });

  it("a symbol keeps its size where there is room and shrinks, never below the minimum, where packed", () => {
    expect(symbolPixels(undefined, 10)).toBe(SYMBOL_SIZE);
    expect(symbolPixels(10, 40)).toBe(SYMBOL_SIZE);
    expect(symbolPixels(0.001, 1)).toBe(SYMBOL_MIN_PX);
    let last = 0;
    for (const scale of [0.5, 1, 2, 4, 8, 16, 32, 64]) {
      const r = symbolPixels(0.2, scale);
      expect(r).toBeGreaterThanOrEqual(last);
      last = r;
    }
  });

  it("in a dense cluster no two symbols overlap unless both are at the minimum size, and zooming in separates them all", () => {
    const { scene, file } = denseScene(400);
    const cluster: { x: number; y: number; spacing: number }[] = [];
    scene.graph.forEachNode((_k, a) => {
      if (a.element === "symbol" && a.group === file) cluster.push({ x: a.x, y: a.y, spacing: a.spacing ?? 0 });
    });
    const minSpacing = Math.min(...cluster.map((c) => c.spacing));
    // Pairs that touch though one of them is above the minimum size: never.
    let bad = 0;
    const overlapping = (scale: number) => {
      let n = 0;
      for (let i = 0; i < cluster.length; i++) {
        for (let j = i + 1; j < cluster.length; j++) {
          const a = cluster[i]!;
          const b = cluster[j]!;
          const ra = symbolPixels(a.spacing, scale);
          const rb = symbolPixels(b.spacing, scale);
          if (Math.hypot(a.x - b.x, a.y - b.y) * scale < ra + rb) {
            if (ra !== SYMBOL_MIN_PX || rb !== SYMBOL_MIN_PX) bad += 1;
            n += 1;
          }
        }
      }
      return n;
    };
    // Zoomed out the cluster is packed: some pairs touch at the minimum size, and the map says so.
    const far = 2;
    expect(overlapping(far)).toBeGreaterThan(0);
    const farLayout = layoutAnnotations(recorder(), scene, projection(far), { width: 800, height: 600 }, undefined, new TextCache());
    expect(farLayout.stats.packedSymbols).toBeGreaterThan(0);
    // Zoomed in far enough, none touch and none is disclosed as packed (R-10: unchanged at 3×).
    const near = (2 * SYMBOL_MIN_PX + 1) / minSpacing + 1;
    expect(overlapping(near)).toBe(0);
    const region = INDEX.groups.get(file)!.region;
    const nearLayout = layoutAnnotations(recorder(), scene, projection(near, { width: 800, height: 600 }, region), { width: 800, height: 600 }, undefined, new TextCache());
    expect(nearLayout.stats.packedSymbols).toBe(0);
    expect(bad).toBe(0);
    expect(PACKED_SPACING_PX).toBe(2 * SYMBOL_MIN_PX + 1);
  });
});

describe("R-10.1 C: annotations never overlap", () => {
  const SIZE = { width: 800, height: 600 };
  const views: [string, Projection][] = [
    ["far", projection(8)],
    ["whole", projection(16)],
    ["near", projection(40)],
    ["panned", projection(40, SIZE, { x: -10, y: 2 })],
    ["deep", projection(160, SIZE, { x: -13.4, y: 0 })],
  ];
  const cases: [string, OverviewScene][] = [...SCENES, ["dense", denseScene(400).scene]];

  it("no two texts, badges or text and badge overlap; all lie in the viewport; none lies over a symbol", () => {
    // Collected, then asserted once: thousands of checks per case.
    const faults: string[] = [];
    let checked = 0;
    for (const [name, scene] of cases) {
      for (const [view, p] of views) {
        const layout = layoutAnnotations(recorder(), scene, p, SIZE, undefined, new TextCache());
        const boxes: [string, Box][] = [
          ...layout.texts.map((t): [string, Box] => [`"${t.text}"`, t.box]),
          ...layout.badges.map((b): [string, Box] => [`badge ${b.text}`, { x: b.x - b.width / 2, y: b.y - badgeHalf(b.shape), w: b.width, h: 2 * badgeHalf(b.shape) }]),
        ];
        boxes.forEach(([what, b], i) => {
          checked += 1;
          if (!(b.x >= 0 && b.y >= 0 && b.x + b.w <= SIZE.width && b.y + b.h <= SIZE.height)) faults.push(`${name} ${view}: ${what} out of view`);
          for (let j = i + 1; j < boxes.length; j++) {
            if (overlaps(b, boxes[j]![1])) faults.push(`${name} ${view}: ${what} and ${boxes[j]![0]}`);
          }
        });
        scene.graph.forEachNode((_k, a) => {
          if (a.element !== "symbol") return;
          const c = p.toViewport(a);
          const r = p.symbolRadiusOf?.(a) ?? p.symbolRadius;
          const disc = { x: c.x - r, y: c.y - r, w: 2 * r, h: 2 * r };
          for (const t of layout.texts) if (overlaps(disc, t.box)) faults.push(`${name} ${view}: "${t.text}" over symbol ${a.label}`);
        });
      }
    }
    expect(faults).toEqual([]);
    expect(checked).toBeGreaterThan(100);
  });

  it("stamped count badges, snapped to device pixels, still do not touch", () => {
    const faults: string[] = [];
    let badges = 0;
    const badged = badgedScene(300);
    const centre = INDEX.groups.get("/web/admin/src/panel.ts")!.region;
    const close: [string, Projection][] = [160, 240].map((scale): [string, Projection] => [`close ${scale}`, projection(scale, SIZE, centre)]);
    for (const [name, scene, list] of [
      ...cases.map(([n, sc]): [string, OverviewScene, [string, Projection][]] => [n, sc, views]),
      ["badged", badged, [...views, ...close]] as [string, OverviewScene, [string, Projection][]],
    ]) {
      for (const [view, p] of list) {
        const layout = layoutAnnotations(recorder(), scene, p, SIZE, undefined, new TextCache());
        for (const ratio of [1, 1.25, 1.5, 2]) {
          // As stampBadges and the atlas do: origin rounded, size rounded up, in device pixels.
          const boxes = layout.badges.map((b) => ({
            x: Math.round((b.x - b.width / 2) * ratio) / ratio,
            y: Math.round((b.y - badgeHalf(b.shape)) * ratio) / ratio,
            w: Math.ceil(b.width * ratio) / ratio,
            h: Math.ceil(2 * badgeHalf(b.shape) * ratio) / ratio,
          }));
          badges += boxes.length;
          boxes.forEach((b, i) => {
            for (let j = i + 1; j < boxes.length; j++) if (overlaps(b, boxes[j]!)) faults.push(`${name} ${view} @${ratio}: badges ${i} and ${j}`);
          });
        }
      }
    }
    expect(faults).toEqual([]);
    expect(badges).toBeGreaterThan(20);
  });

  it("every text is drawn on its background, so a line under it never runs through its letters", () => {
    for (const [name, scene] of cases) {
      const ctx = recorder();
      drawAnnotations(ctx, scene, projection(16), SIZE);
      const texts = ctx.calls.filter((c) => c.op === "fillText");
      for (const t of texts) {
        const i = ctx.calls.indexOf(t);
        const before = ctx.calls.slice(0, i).reverse().find((c) => c.op === "fillRect" || c.op === "fillText");
        expect(before?.op, `${name}: "${String(t.args[0])}"`).toBe("fillRect");
      }
    }
  });

  it("every on-screen name and count is drawn or counted as hidden, and what is hidden is disclosed on the map", () => {
    for (const [name, scene] of cases) {
      for (const [view, p] of views) {
        const ctx = recorder();
        const layout = layoutAnnotations(ctx, scene, p, SIZE, undefined, new TextCache());
        const onScreen = (c: { x: number; y: number }, r: number) => !(c.x + r < 0 || c.y + r < 0 || c.x - r > SIZE.width || c.y - r > SIZE.height);
        const collapsed = scene.discs.filter((d) => d.role === "collapsed" && d.group.region.r * p.scale >= 0.5 && onScreen(p.toViewport(d.group.region), d.group.region.r * p.scale));
        const { shown, hidden } = layout.stats.groupTitles;
        expect(shown + hidden, `${name} ${view}`).toBeGreaterThanOrEqual(collapsed.length);
        let symbols = 0;
        scene.graph.forEachNode((_k, a) => {
          if (a.element === "symbol" && a.label !== null && onScreen(p.toViewport(a), p.symbolRadiusOf?.(a) ?? 4)) symbols += 1;
        });
        expect(layout.stats.symbolLabels.shown + layout.stats.symbolLabels.hidden, `${name} ${view}`).toBe(symbols);
        const text = disclosureText(layout.stats);
        const anyHidden = hidden + layout.stats.symbolLabels.hidden + layout.stats.counts.hidden + layout.stats.packedSymbols > 0;
        expect(text !== null, `${name} ${view}`).toBe(anyHidden);
        if (text !== null) {
          const drawn = recorder();
          drawAnnotations(drawn, scene, p, SIZE);
          expect(drawn.calls.some((c) => c.op === "fillText" && String(c.args[0]).startsWith(text.slice(0, 20)))).toBe(true);
        }
      }
    }
  });

  it("the disclosure names what is hidden and how many", () => {
    expect(disclosureText({ groupTitles: { shown: 3, hidden: 0 }, groupMarkers: { shown: 0, unmarked: 0 }, leaders: 0, symbolLabels: { shown: 1, hidden: 0 }, counts: { shown: 2, hidden: 0 }, packedSymbols: 0, packedGroups: 0 })).toBeNull();
    expect(
      disclosureText({ groupTitles: { shown: 3, hidden: 2 }, groupMarkers: { shown: 0, unmarked: 2 }, leaders: 0, symbolLabels: { shown: 1, hidden: 1200 }, counts: { shown: 2, hidden: 1 }, packedSymbols: 409, packedGroups: 1 }),
    ).toBe(
      "Not labelled, to avoid overlap: 2 group names and 1,200 symbol names, 1 count. 409 symbols are too close together to tell apart here. Zoom in, or select one, to see it.",
    );
  });

  it("a small group gets its title outside its disc where there is room (R-10 drew an untitled dot)", () => {
    const scene = buildOverview(INDEX, cut("start", "include"));
    const p = projection(8);
    const small = scene.discs.filter((d) => d.role === "collapsed" && d.group.region.r * 8 < 18);
    expect(small.length).toBeGreaterThan(0);
    const layout = layoutAnnotations(recorder(), scene, p, { width: 800, height: 600 }, undefined, new TextCache());
    for (const d of small) {
      const c = p.toViewport(d.group.region);
      const r = d.group.region.r * 8;
      // The whole title, or a shorter form of it, whole: these names are short enough never to be cut off.
      const forms = new TextCache().lines(d).forms;
      const title = layout.texts.find((t) => t.group === d.group.id && forms.includes(t.text));
      expect(title, `${d.group.id}: ${forms[0]} in ${layout.texts.map((t) => t.text).join(" | ")}`).toBeDefined();
      // Outside the disc, beside it.
      const b = title!.box;
      const nearest = { x: Math.max(b.x, Math.min(c.x, b.x + b.w)), y: Math.max(b.y, Math.min(c.y, b.y + b.h)) };
      expect(Math.hypot(nearest.x - c.x, nearest.y - c.y)).toBeGreaterThanOrEqual(r - 0.5);
      expect(Math.hypot(nearest.x - c.x, nearest.y - c.y)).toBeLessThan(r + 16);
    }
  });
});

describe("R-10.1 C: the selection is ringed and named", () => {
  const SIZE = { width: 800, height: 600 };

  it("a selected group gets a ring just outside its disc, in the selection colour over a dark halo", () => {
    const scene = buildOverview(INDEX, cut("start", "include"));
    const p = projection(16);
    const ctx = recorder();
    drawAnnotations(ctx, scene, p, SIZE, undefined, new TextCache(), undefined, 1, { selection: { type: "group", id: "/docs" } });
    const c = p.toViewport(INDEX.groups.get("/docs")!.region);
    const rings = ctx.calls.filter((x) => x.op === "arc" && x.args[0] === c.x && x.args[1] === c.y);
    expect(rings.map((x) => x.args[2])).toEqual([16 + 3, 16 + 3]);
    const strokes = ctx.calls.filter((x) => x.op === "stroke").map((x) => x.state.strokeStyle);
    expect(strokes).toContain(SELECTION_COLOR);
  });

  it("a selected symbol in a dense cluster is ringed and named, though its neighbours' names are hidden", () => {
    const { scene } = denseScene(400);
    const p = projection(8);
    const layout = layoutAnnotations(recorder(), scene, p, SIZE, undefined, new TextCache(), { selection: { type: "symbol", id: 100123 } });
    expect(layout.selected?.type).toBe("symbol");
    expect(layout.texts.some((t) => t.text === "test_scheduler_case_123" && t.color === SELECTION_COLOR)).toBe(true);
    expect(layout.stats.symbolLabels.hidden).toBeGreaterThan(0);
  });

  it("a selected relationship is re-stroked over its line in the selection colour", () => {
    const scene = buildOverview(INDEX, cut("start", "include"));
    const id = scene.relationships[0]!.edge.id;
    const ctx = recorder();
    drawAnnotations(ctx, scene, projection(16), SIZE, undefined, new TextCache(), undefined, 1, { selection: { type: "aggregate", id } });
    expect(ctx.calls.some((x) => x.op === "quadraticCurveTo")).toBe(true);
    expect(ctx.calls.filter((x) => x.op === "stroke").some((x) => x.state.strokeStyle === SELECTION_COLOR)).toBe(true);
  });

  it("nothing selected draws no ring", () => {
    const scene = buildOverview(INDEX, cut("start", "include"));
    const ctx = recorder();
    drawAnnotations(ctx, scene, projection(16), SIZE);
    expect(ctx.calls.filter((x) => x.op === "stroke").some((x) => x.state.strokeStyle === SELECTION_COLOR)).toBe(false);
  });
});

describe("R-10.1 C: picking a small symbol", () => {
  it("a symbol drawn at the minimum size is picked within 6 px of its centre", () => {
    const { scene } = denseScene(400);
    const p = projection(2);
    const a = scene.graph.getNodeAttributes(symbolKey(100200));
    expect(p.symbolRadiusOf?.(a)).toBe(SYMBOL_MIN_PX);
    const c = p.toViewport(a);
    const hit = pickAt(scene, p, c);
    expect(hit?.type).toBe("symbol");
    // The nearest symbol wins, so a pick on a centre is that symbol.
    expect(hit?.type === "symbol" && hit.nodeId).toBe(100200);
  });
});

describe("R-10.1 C: Fit and Locate frame every disc with a margin", () => {
  function surface(extent: number, viewport: { width: number; height: number }) {
    const box = bboxFor(extent);
    const moves: Frame[] = [];
    // Sigma's framed space: at ratio 1 the box [0, 1] fills the shorter side, the aspect kept.
    const side = Math.min(viewport.width, viewport.height);
    const s: CameraSurface = {
      graphToFramed: (p) => ({ x: (p.x - box.x[0]) / (box.x[1] - box.x[0]), y: (p.y - box.y[0]) / (box.y[1] - box.y[0]) }),
      visibleAtRatioOne: () => ({ width: viewport.width / side, height: viewport.height / side }),
      moveTo: (frame) => moves.push(frame),
      viewport: () => viewport,
    };
    return { s, moves, side };
  }

  it("a fit includes the containers' discs, the outermost ring included (R-10 framed only the elements)", () => {
    const scene = buildOverview(INDEX, cut("files", "include"));
    const points = fitPoints(scene);
    const root = INDEX.groups.get("/")!.region;
    expect(points).toContainEqual({ x: root.x + root.r, y: root.y });
    expect(points).toContainEqual({ x: root.x, y: root.y - root.r });
  });

  it("at every viewport size the framed discs keep at least the margin from every edge", () => {
    for (const viewport of [
      { width: 665, height: 260 },
      { width: 400, height: 522 },
      { width: 753, height: 594 },
      { width: 1320, height: 448 },
      { width: 1600, height: 760 },
      { width: 300, height: 200 },
    ]) {
      for (const name of CUTS) {
        const scene = buildOverview(INDEX, cut(name, "include"));
        const { s, moves, side } = surface(TREE.extent, viewport);
        const frame = new OverviewCamera(s, { duration: 0 }).fit(scene);
        expect(frame).not.toBeNull();
        const f = moves[0]!;
        // Framed → viewport pixels for this frame.
        const toPx = (q: { x: number; y: number }) => {
          const g = s.graphToFramed(q);
          return { x: viewport.width / 2 + ((g.x - f.x) / f.ratio) * side, y: viewport.height / 2 + ((g.y - f.y) / f.ratio) * side };
        };
        for (const point of fitPoints(scene)) {
          const v = toPx(point);
          const where = `${name} ${viewport.width}×${viewport.height}`;
          expect(v.x, where).toBeGreaterThanOrEqual(FRAME_MARGIN_PX - 1e-6);
          expect(v.y, where).toBeGreaterThanOrEqual(FRAME_MARGIN_PX - 1e-6);
          expect(v.x, where).toBeLessThanOrEqual(viewport.width - FRAME_MARGIN_PX + 1e-6);
          expect(v.y, where).toBeLessThanOrEqual(viewport.height - FRAME_MARGIN_PX + 1e-6);
        }
      }
    }
  });

  it("Locate frames its group's disc with the same margin", () => {
    const viewport = { width: 665, height: 260 };
    const { s, moves, side } = surface(TREE.extent, viewport);
    const region = INDEX.groups.get("/web/admin")!.region;
    new OverviewCamera(s, { duration: 0 }).locate(region);
    const f = moves[0]!;
    const g = s.graphToFramed({ x: region.x, y: region.y + region.r });
    const top = viewport.height / 2 + ((g.y - f.y) / f.ratio) * side;
    expect(Math.min(top, viewport.height - top)).toBeGreaterThanOrEqual(FRAME_MARGIN_PX - 1e-6);
  });
});
