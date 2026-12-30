/**
 * Test F (R-7.1): the faster drawing paths draw what R-7's drawing drew.
 *
 * R-7.1 changed how the overlay is drawn, not what: the 2D path now projects
 * each point once per frame, computes each curve once per frame and keeps
 * measured text between frames, and discs and relationships can be drawn
 * with WebGL from packed buffers. These tests pin that:
 *
 * - the memoised projection returns the projection's own values;
 * - precomputed curves, and a text cache reused across frames, leave every
 *   recorded 2D call unchanged;
 * - a count badge is skipped when it lies wholly outside the viewport; on
 *   screen it is drawn wholly inside the view, apart from every other badge,
 *   or counted as hidden (R-10.1, replacing R-7.1's "skipped only off screen");
 * - the WebGL packing holds every relationship and every disc exactly once,
 *   in the 2D path's paint order, with the scene's colour, width, kind,
 *   arrowhead and curve, and every disc's style;
 * - the WebGL tessellation stays within its tolerance of every curve, and an
 *   arrowhead's coverage is full inside it and falls to zero a pixel out;
 * - count badges stamped from the atlas are the badges the 2D path draws, in
 *   the same order and colours, each placed within half a device pixel, and
 *   a badge that does not fit is drawn directly.
 *
 * The shaders themselves need a GPU; they are checked in the browser
 * (R-7.1 report §10).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { buildOverview, TreeIndex, type OverviewScene } from "./build";
import { parseCutResult, parseOverviewTree } from "./contract";
import {
  arrowheadPoints,
  arrowSize,
  batchKey,
  BadgeAtlas,
  badgeHalf,
  countBadge,
  drawDisclosure,
  PIP_MIN_LENGTH_PX,
  curveMidpoint,
  discStyle,
  countBadges,
  drawAnnotations,
  drawTitles,
  drawDiscs,
  layoutAnnotations,
  drawRelationships,
  memoisedProjection,
  paintOrder,
  relationshipCurve,
  relationshipCurves,
  COUNT_BADGE_MIN_LENGTH_PX,
  HOLLOW_DASH,
  TextCache,
  type AtlasSurface,
  type BadgeSlot,
  type Context2D,
  type Curve,
  type Projection,
} from "./draw";
import {
  arrowheadCoverage,
  CURVE_SEGMENTS,
  CURVE_TOLERANCE_PX,
  curveSegments,
  BADGE_FLOATS,
  DISC_STATIC,
  OverlayGL,
  packBadges,
  packCurves,
  packDiscs,
  packRelationships,
  parseColor,
  RELATIONSHIP_DYNAMIC,
  RELATIONSHIP_STATIC,
} from "./overlayGL";
import type { CutResult, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE: OverviewTree = parseOverviewTree(read("tree.json"));
const INDEX = new TreeIndex(TREE);
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult =>
  parseCutResult(read(`cut-${name}-${tests}.json`));
const CUTS = ["start", "mixed", "siblings", "files", "all"] as const;
const SCENES: [string, OverviewScene][] = CUTS.flatMap((name) =>
  (["include", "exclude"] as const).map((tests): [string, OverviewScene] => [
    `${name}/${tests}`,
    buildOverview(INDEX, cut(name, tests)),
  ]),
);

type Call = { op: string; args: unknown[]; state: Record<string, unknown> };

/** A 2D context that records every call with the state in force. */
function recorder(): Context2D & { calls: Call[]; measured: string[] } {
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
  const measured: string[] = [];
  const log =
    (op: string) =>
    (...args: unknown[]) => {
      calls.push({ op, args, state: { ...state } });
    };
  const ctx = {
    calls,
    measured,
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
    drawImage: log("drawImage"),
    setTransform: log("setTransform"),
    measureText: (text: string) => {
      measured.push(`${String(state.font)}|${text}`);
      // Depends on the font, as a real context's does.
      return { width: text.length * (String(state.font).startsWith("11px") ? 6.5 : 6) };
    },
  };
  for (const key of ["globalCompositeOperation", "globalAlpha", "fillStyle", "strokeStyle", "lineWidth", "font", "textAlign", "textBaseline"]) {
    Object.defineProperty(ctx, key, {
      get: () => state[key],
      set: (value: unknown) => {
        state[key] = value;
      },
    });
  }
  return ctx as unknown as Context2D & { calls: Call[]; measured: string[] };
}

/** 40 px per overview unit, centred on 400,400, as the drawing tests use. */
const PROJECTION: Projection = {
  toViewport: (p) => ({ x: 400 + p.x * 40, y: 400 - p.y * 40 }),
  scale: 40,
  symbolRadius: 4,
};
const SIZE = { width: 800, height: 800 };

/** The same scale, panned so that only part of the scene is on screen. */
const PANNED: Projection = {
  toViewport: (p) => ({ x: 60 + p.x * 40, y: 120 - p.y * 40 }),
  scale: 40,
  symbolRadius: 4,
};

/** R-7's count badges, without the viewport test, for comparison. */
/** Every count with room for its badge (R-10.2: a count of 1 is a pip, which needs less), at its curve's middle. */
function unculledBadges(scene: OverviewScene, projection: Projection): { text: string; x: number; y: number; pip: boolean }[] {
  const out: { text: string; x: number; y: number; pip: boolean }[] = [];
  for (const view of scene.relationships) {
    const text = countBadge(view);
    if (text === null) continue;
    const pip = !view.edge.direct && view.edge.count === 1;
    const a = projection.toViewport(scene.graph.getNodeAttributes(view.source));
    const b = projection.toViewport(scene.graph.getNodeAttributes(view.target));
    if (Math.hypot(b.x - a.x, b.y - a.y) < (pip ? PIP_MIN_LENGTH_PX : COUNT_BADGE_MIN_LENGTH_PX)) continue;
    const m = curveMidpoint(relationshipCurve(scene, view, projection));
    out.push({ text, x: m.x, y: m.y, pip });
  }
  return out;
}

/** How many recorded calls the titles and the disclosure take: the badges come after them. */
function titleCalls(scene: OverviewScene, projection: Projection): number {
  const notes = recorder();
  const cache = new TextCache();
  const layout = drawTitles(notes, scene, projection, SIZE, cache);
  drawDisclosure(notes, layout, SIZE, cache);
  return notes.calls.length;
}

/**
 * The badge paints among recorded calls (after the titles): a stamp
 * (`drawImage`), a count drawn directly (its rectangle and text) or a pip
 * drawn directly (R-10.2: two filled discs).
 */
function badgePaints(calls: readonly Call[]): { kind: "stamp" | "count" | "pip"; calls: Call[] }[] {
  const out: { kind: "stamp" | "count" | "pip"; calls: Call[] }[] = [];
  for (let i = 0; i < calls.length; ) {
    const op = (calls[i] as Call).op;
    if (op === "drawImage") {
      out.push({ kind: "stamp", calls: calls.slice(i, i + 1) });
      i += 1;
    } else if (op === "fillRect") {
      out.push({ kind: "count", calls: calls.slice(i, i + 2) });
      i += 2;
    } else if (op === "beginPath") {
      out.push({ kind: "pip", calls: calls.slice(i, i + 6) });
      i += 6;
    } else throw new Error(`unexpected ${op} among the badges`);
  }
  return out;
}

describe("F. R-7.1 drawing paths", () => {
  it("the memoised projection returns the projection's values, projecting each point once", () => {
    let calls = 0;
    const counting: Projection = { ...PROJECTION, toViewport: (p) => ((calls += 1), PROJECTION.toViewport(p)) };
    const memo = memoisedProjection(counting);
    expect(memo.scale).toBe(PROJECTION.scale);
    expect(memo.symbolRadius).toBe(PROJECTION.symbolRadius);
    for (const [, scene] of SCENES) {
      calls = 0;
      const points: object[] = [];
      scene.graph.forEachNode((_k, a) => {
        points.push(a);
        expect(memo.toViewport(a)).toEqual(PROJECTION.toViewport(a));
        expect(memo.toViewport(a)).toEqual(PROJECTION.toViewport(a));
      });
      expect(calls).toBe(points.length);
    }
  });

  it("every curve computed once per frame equals the curve computed per relationship", () => {
    for (const [, scene] of SCENES) {
      const memo = memoisedProjection(PROJECTION);
      const curves = relationshipCurves(scene, memo);
      expect(curves).toHaveLength(scene.relationships.length);
      scene.relationships.forEach((view, i) => {
        expect(curves[i]).toEqual(relationshipCurve(scene, view, PROJECTION));
      });
    }
  });

  it("precomputed curves and a memoised projection leave every recorded 2D call unchanged", () => {
    for (const [, scene] of SCENES) {
      const plain = recorder();
      const fast = recorder();
      drawRelationships(plain, scene, PROJECTION, SIZE);
      const memo = memoisedProjection(PROJECTION);
      drawRelationships(fast, scene, memo, SIZE, relationshipCurves(scene, memo));
      expect(fast.calls).toEqual(plain.calls);

      const discs = recorder();
      const discsFast = recorder();
      drawDiscs(discs, scene, PROJECTION, SIZE);
      drawDiscs(discsFast, scene, memoisedProjection(PROJECTION), SIZE);
      expect(discsFast.calls).toEqual(discs.calls);
    }
  });

  it("a text cache reused across frames draws exactly what a fresh measurement draws, and measures each string once", () => {
    for (const [, scene] of SCENES) {
      const fresh = recorder();
      drawAnnotations(fresh, scene, PROJECTION, SIZE);
      const cache = new TextCache();
      const first = recorder();
      drawAnnotations(first, scene, PROJECTION, SIZE, relationshipCurves(scene, PROJECTION), cache);
      const second = recorder();
      drawAnnotations(second, scene, PROJECTION, SIZE, relationshipCurves(scene, PROJECTION), cache);
      expect(first.calls).toEqual(fresh.calls);
      expect(second.calls).toEqual(fresh.calls);
      expect(new Set(first.measured).size).toBe(first.measured.length);
      expect(second.measured).toEqual([]);
    }
  });

  it("a count badge off screen is skipped; on screen it is drawn wholly inside the view, apart from the others, or counted hidden (R-10.1)", () => {
    let skipped = 0;
    for (const [name, scene] of SCENES) {
      for (const projection of [PROJECTION, PANNED]) {
        const ctx = recorder();
        const cache = new TextCache();
        const layout = layoutAnnotations(ctx, scene, projection, SIZE, undefined, cache);
        const all = unculledBadges(scene, projection);
        const onScreen = all.filter((b) => {
          const w = b.pip ? 8 : b.text.length * 6 + 8;
          const h = b.pip ? 4 : 7;
          return !(b.x + w / 2 < 0 || b.y + h < 0 || b.x - w / 2 > SIZE.width || b.y - h > SIZE.height);
        });
        // Every count on screen is drawn or disclosed as hidden; none is lost.
        expect(layout.stats.counts.shown + layout.stats.counts.hidden, name).toBe(onScreen.length);
        expect(layout.badges).toHaveLength(layout.stats.counts.shown);
        // Each drawn badge is a real count, wholly in view, and overlaps no other badge or text.
        const boxes = layout.badges.map((b) => ({ x: b.x - b.width / 2, y: b.y - badgeHalf(b.shape), w: b.width, h: 2 * badgeHalf(b.shape) }));
        boxes.forEach((b, i) => {
          expect(scene.relationships.some((v) => countBadge(v) === layout.badges[i]?.text)).toBe(true);
          expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= SIZE.width && b.y + b.h <= SIZE.height, `${name} badge ${i}`).toBe(true);
          for (let j = i + 1; j < boxes.length; j++) {
            const o = boxes[j]!;
            expect(b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h, `${name} badges ${i} and ${j}`).toBe(false);
          }
          for (const t of layout.texts) {
            const o = t.box;
            expect(b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h, `${name} badge ${i} and "${t.text}"`).toBe(false);
          }
        });
        skipped += all.length - onScreen.length;
      }
    }
    // The panned projection does move badges off screen, so the rule is exercised.
    expect(skipped).toBeGreaterThan(0);
  });

  it("paint order is the 2D path's order: aggregates, then direct, batch by batch", () => {
    for (const [, scene] of SCENES) {
      const ctx = recorder();
      drawRelationships(ctx, scene, PROJECTION, SIZE);
      const curves = relationshipCurves(scene, PROJECTION);
      // The 2D path's outer strokes (aggregates) and direct strokes, in call order.
      const recorded = ctx.calls
        .filter((c) => c.op === "quadraticCurveTo" && c.state.globalCompositeOperation === "source-over")
        .map((c) => c.args.join(","));
      const { aggregates, direct } = paintOrder(scene);
      const expected = [...aggregates, ...direct].map((i) => {
        const c = curves[i] as Curve;
        return [c.control.x, c.control.y, c.end.x, c.end.y].join(",");
      });
      expect(recorded).toEqual(expected);
      expect([...aggregates, ...direct].sort((a, b) => a - b)).toEqual(scene.relationships.map((_v, i) => i));
      for (const i of aggregates) expect(scene.relationships[i]?.edge.direct).toBe(false);
      for (const i of direct) expect(scene.relationships[i]?.edge.direct).toBe(true);
    }
  });

  it("the WebGL packing holds every relationship once, with its colour, width, kind and arrowhead", () => {
    let aggregates = 0;
    let direct = 0;
    for (const [, scene] of SCENES) {
      const packed = packRelationships(scene);
      expect(packed.order).toHaveLength(scene.relationships.length);
      expect(new Set(packed.order).size).toBe(scene.relationships.length);
      expect(packed.statics).toHaveLength(scene.relationships.length * RELATIONSHIP_STATIC);
      packed.order.forEach((index, i) => {
        const view = scene.relationships[index];
        if (view === undefined) throw new Error("index");
        const s = Array.from(packed.statics.slice(i * RELATIONSHIP_STATIC, (i + 1) * RELATIONSHIP_STATIC));
        const f = Math.fround;
        expect(s).toEqual([...parseColor(view.color).map(f), f(view.width), view.edge.direct ? 0 : 1, f(arrowSize(view))]);
        expect(i < packed.aggregates).toBe(!view.edge.direct);
      });
      aggregates += packed.aggregates;
      direct += packed.order.length - packed.aggregates;
    }
    // Both kinds occur in the fixture.
    expect(aggregates).toBeGreaterThan(0);
    expect(direct).toBeGreaterThan(0);
  });

  it("the WebGL curves are the 2D path's curves, verbatim to float precision", () => {
    for (const [, scene] of SCENES) {
      const packed = packRelationships(scene);
      const curves = relationshipCurves(scene, PROJECTION);
      const out = new Float32Array(packed.order.length * RELATIONSHIP_DYNAMIC);
      packCurves(packed.order, curves, out);
      packed.order.forEach((index, i) => {
        const c = curves[index] as Curve;
        const f = Math.fround;
        expect(Array.from(out.slice(i * 6, i * 6 + 6))).toEqual(
          [c.start.x, c.start.y, c.control.x, c.control.y, c.end.x, c.end.y].map(f),
        );
      });
    }
  });

  it("arrowheads are the 2D path's arrowheads", () => {
    for (const [, scene] of SCENES) {
      const ctx = recorder();
      drawRelationships(ctx, scene, PROJECTION, SIZE);
      const heads = ctx.calls.filter((c) => c.op === "moveTo" || c.op === "lineTo");
      const curves = relationshipCurves(scene, PROJECTION);
      const { aggregates, direct } = paintOrder(scene);
      // The 2D path records each curve's moveTo, then each head's moveTo, lineTo, lineTo.
      const expected = [...aggregates, ...direct].flatMap((i) => {
        const view = scene.relationships[i];
        if (view === undefined) throw new Error("index");
        return arrowheadPoints(curves[i] as Curve, arrowSize(view)).map((p) => [p.x, p.y]);
      });
      const recorded = heads.filter((c, k) => !(c.op === "moveTo" && heads[k + 1]?.op !== "lineTo")).map((c) => c.args);
      expect(recorded).toEqual(expected);
    }
  });

  it("the WebGL disc packing carries every disc's style; a hollow disc has no fill and the 5/4 dash", () => {
    let hollow = 0;
    for (const [, scene] of SCENES) {
      const statics = packDiscs(scene.discs);
      expect(statics).toHaveLength(scene.discs.length * DISC_STATIC);
      scene.discs.forEach((disc, i) => {
        const style = discStyle(disc);
        const s = Array.from(statics.slice(i * DISC_STATIC, (i + 1) * DISC_STATIC));
        const f = Math.fround;
        const fill = style.fill === null ? [0, 0, 0] : parseColor(style.fill);
        expect(s).toEqual(
          [...fill, style.fill === null ? 0 : style.fillAlpha, ...parseColor(style.stroke), style.lineWidth, style.dash?.[0] ?? 0, style.dash?.[1] ?? 0].map(f),
        );
        if (disc.hollow) {
          hollow += 1;
          expect(style.fill).toBeNull();
          expect(style.dash).toEqual(HOLLOW_DASH);
          expect(s[3]).toBe(0);
        }
      });
      // The 2D path draws each visible disc with the same style.
      const ctx = recorder();
      drawDiscs(ctx, scene, PROJECTION, SIZE);
      const strokes = ctx.calls.filter((c) => c.op === "stroke");
      const visible = scene.discs.filter((d) => {
        const c = PROJECTION.toViewport(d.group.region);
        const r = d.group.region.r * PROJECTION.scale;
        return !(r < 0.5 || c.x + r < 0 || c.y + r < 0 || c.x - r > SIZE.width || c.y - r > SIZE.height);
      });
      expect(strokes).toHaveLength(visible.length);
      strokes.forEach((call, k) => {
        const style = discStyle(visible[k] as (typeof visible)[number]);
        expect(call.state.strokeStyle).toBe(style.stroke);
        expect(call.state.lineWidth).toBe(style.lineWidth);
        expect(call.state.dash).toEqual(style.dash === null ? [] : [...style.dash]);
      });
    }
    expect(hollow).toBeGreaterThan(0);
  });

  it("colours parse to the canvas's own values", () => {
    expect(parseColor("#ff8000")).toEqual([1, 128 / 255, 0]);
    expect(parseColor("#fff")).toEqual([1, 1, 1]);
    expect(parseColor("#6F8FC4")).toEqual([0x6f / 255, 0x8f / 255, 0xc4 / 255]);
    expect(parseColor("rebeccapurple")).toEqual([0.5, 0.5, 0.5]);
  });

  it("each curve's tessellation stays within the tolerance, with the fewest segments that do", () => {
    const point = (c: Curve, t: number) => {
      const u = 1 - t;
      return {
        x: u * u * c.start.x + 2 * u * t * c.control.x + t * t * c.end.x,
        y: u * u * c.start.y + 2 * u * t * c.control.y + t * t * c.end.y,
      };
    };
    // Largest distance from the curve to its n-segment chord polyline, in device pixels.
    const stray = (c: Curve, n: number, ratio: number) => {
      let worst = 0;
      for (let k = 0; k < n; k++) {
        const a = point(c, k / n);
        const b = point(c, (k + 1) / n);
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        for (let j = 1; j < 16; j++) {
          const q = point(c, (k + j / 16) / n);
          const d =
            length === 0
              ? Math.hypot(q.x - a.x, q.y - a.y)
              : Math.abs((b.x - a.x) * (a.y - q.y) - (a.x - q.x) * (b.y - a.y)) / length;
          worst = Math.max(worst, d * ratio);
        }
      }
      return worst;
    };
    let curves = 0;
    let straight = 0;
    for (const [, scene] of SCENES) {
      for (const projection of [PROJECTION, PANNED]) {
        for (const c of relationshipCurves(scene, projection)) {
          for (const ratio of [1, 1.25, 2]) {
            const n = curveSegments(c, ratio);
            expect(n).toBeGreaterThanOrEqual(1);
            expect(n).toBeLessThanOrEqual(CURVE_SEGMENTS);
            if (n < CURVE_SEGMENTS) {
              expect(stray(c, n, ratio)).toBeLessThanOrEqual(CURVE_TOLERANCE_PX + 1e-9);
              if (n > 1) expect(stray(c, n - 1, ratio)).toBeGreaterThan(CURVE_TOLERANCE_PX * 0.25);
            }
            if (n === 1) straight += 1;
            curves += 1;
          }
        }
      }
    }
    expect(curves).toBeGreaterThan(100);
    // A straight relationship is one segment; the lanes bend the rest.
    expect(straight).toBeGreaterThan(0);
    expect(straight).toBeLessThan(curves);
  });

  it("an arrowhead's coverage is full inside it, half on its sides and none a pixel beyond them", () => {
    const scene = (SCENES.find(([name]) => name === "all/include") as [string, OverviewScene])[1];
    const curves = relationshipCurves(scene, PROJECTION);
    for (const ratio of [1, 1.25, 2]) {
      scene.relationships.forEach((view, i) => {
        const tri = arrowheadPoints(curves[i] as Curve, arrowSize(view));
        const head = arrowheadCoverage(tri, ratio);
        // Linear interpolation of the corners' distances, as the rasteriser does.
        const at = (x: number, y: number) => {
          const [a, b, c] = head.corners as [[number, number], [number, number], [number, number]];
          const det = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
          const wa = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / det;
          const wb = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / det;
          const wc = 1 - wa - wb;
          const d = [0, 1, 2].map(
            (k) => wa * (head.distances[0] as number[])[k]! + wb * (head.distances[1] as number[])[k]! + wc * (head.distances[2] as number[])[k]!,
          );
          return Math.min(1, Math.max(0, Math.min(...d) + 0.5));
        };
        const p = tri.map((q) => [q.x * ratio, q.y * ratio] as [number, number]);
        const centre = [(p[0]![0] + p[1]![0] + p[2]![0]) / 3, (p[0]![1] + p[1]![1] + p[2]![1]) / 3] as const;
        expect(at(centre[0], centre[1])).toBe(1);
        // Every grown corner is a pixel beyond the nearest side.
        for (const d of head.distances) expect(Math.min(...d)).toBeCloseTo(-1, 6);
        // Midpoints of the sides: half covered.
        for (let k = 0; k < 3; k++) {
          const a = p[k]!;
          const b = p[(k + 1) % 3]!;
          expect(at((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)).toBeCloseTo(0.5, 6);
        }
      });
    }
  });

  /** An atlas surface over a recorder, `size` by `height` device pixels. */
  const surface = (size: number, height = size) => {
    const context = recorder();
    const s: AtlasSurface & { context: ReturnType<typeof recorder> } = {
      image: { atlas: true },
      width: size,
      height,
      context: context as AtlasSurface["context"] & ReturnType<typeof recorder>,
    };
    return s;
  };

  it("badges stamped from the atlas are the badges drawn directly, in order and colour, within half a device pixel", () => {
    let pips = 0;
    let counts = 0;
    for (const [name, scene] of SCENES) {
      for (const projection of [PROJECTION, PANNED]) {
        const prefix = titleCalls(scene, projection);
        const layout = layoutAnnotations(recorder(), scene, projection, SIZE, undefined, new TextCache());
        for (const ratio of [1, 1.25, 2]) {
          const direct = recorder();
          const drawn = drawAnnotations(direct, scene, projection, SIZE);
          const atlasSurface = surface(1024);
          const atlas = new BadgeAtlas(() => atlasSurface);
          const stamped = recorder();
          const count = drawAnnotations(stamped, scene, projection, SIZE, undefined, new TextCache(), atlas, ratio);
          expect(count, name).toBe(drawn);
          expect(drawn, name).toBe(layout.badges.length);
          // Titles are unchanged: every call before the first badge.
          expect(stamped.calls.slice(0, prefix)).toEqual(direct.calls.slice(0, prefix));
          const paints = badgePaints(direct.calls.slice(prefix));
          const stamps = badgePaints(stamped.calls.slice(prefix));
          expect(paints.length, name).toBe(drawn);
          expect(stamps.every((p) => p.kind === "stamp"), name).toBe(true);
          expect(stamps.length, name).toBe(drawn);
          layout.badges.forEach((badge, k) => {
            const half = badgeHalf(badge.shape);
            const x = badge.x - badge.width / 2;
            const y = badge.y - half;
            const paint = paints[k]!;
            expect(paint.kind).toBe(badge.shape === "pip" ? "pip" : "count");
            if (paint.kind === "pip") pips += 1;
            else counts += 1;
            // Each stamp covers its badge's rectangle, snapped to the device grid.
            const [, sx, sy, sw, sh, dx, dy, dw, dh] = stamps[k]!.calls[0]!.args as number[];
            expect(Math.abs(dx! - x) * ratio).toBeLessThanOrEqual(0.5 + 1e-9);
            expect(Math.abs(dy! - y) * ratio).toBeLessThanOrEqual(0.5 + 1e-9);
            expect(sw).toBe(Math.ceil(badge.width * ratio));
            expect(sh).toBe(Math.ceil(2 * half * ratio));
            expect(dw! * ratio).toBeCloseTo(sw!, 9);
            expect(dh! * ratio).toBeCloseTo(sh!, 9);
            expect(sx! + sw!).toBeLessThanOrEqual(1024);
            expect(sy! + sh!).toBeLessThanOrEqual(1024);
            // What the atlas holds there is this badge's drawing, call for call, moved to the slot's corner.
            const slotDraws = atlasSurface.context.calls;
            const at = slotDraws.findIndex((c, j) => c.op === "setTransform" && c.args[4] === sx && c.args[5] === sy && slotDraws[j + 1]?.op !== "clearRect");
            expect(at, `${name}: badge ${k}`).toBeGreaterThanOrEqual(0);
            const inSlot = slotDraws.slice(at + 1, at + 1 + paint.calls.length);
            expect(inSlot.map((c) => c.op)).toEqual(paint.calls.map((c) => c.op));
            inSlot.forEach((c, j) => {
              const d = paint.calls[j]!;
              const moved = (args: unknown[], from: number) =>
                args.map((v, i) => (i === from ? (v as number) - x : i === from + 1 ? (v as number) - y : v));
              if (c.op === "fillRect" || c.op === "arc") expect(c.args.map((v) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v))).toEqual(moved(d.args, 0).map((v) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v)));
              if (c.op === "fillText") expect(c.args.map((v) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v))).toEqual(moved(d.args, 1).map((v) => (typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v)));
              if (c.op === "fill" || c.op === "fillRect" || c.op === "fillText") expect(c.state.fillStyle).toBe(d.state.fillStyle);
              if (c.op === "fillText") expect(c.state.font).toBe(d.state.font);
            });
          });
        }
      }
    }
    // Both shapes are exercised.
    expect(pips).toBeGreaterThan(0);
    expect(counts).toBeGreaterThan(0);
  });

  it("WebGL badge quads are the 2D stamps: same badges, order, atlas slot and device-pixel origin", () => {
    for (const [name, scene] of SCENES) {
      for (const projection of [PROJECTION, PANNED]) {
        for (const ratio of [1, 1.25, 2]) {
          const atlasSurface = surface(1024);
          const atlas = new BadgeAtlas(() => atlasSurface);
          const stamped = recorder();
          drawAnnotations(stamped, scene, projection, SIZE, undefined, new TextCache(), atlas, ratio);
          const stamps = stamped.calls.filter((c) => c.op === "drawImage").map((c) => c.args as number[]);

          // The WebGL path: titles, the badge list, slots from the same atlas, quads.
          const notes = recorder();
          const cache = new TextCache();
          drawTitles(notes, scene, projection, SIZE, cache);
          const badges = countBadges(notes, scene, projection, SIZE, undefined, cache);
          const slots = badges.map((b) => atlas.slot(b.text, b.color, b.width, ratio, b.shape));
          expect(slots.every((slot) => slot !== null), name).toBe(true);
          const quads = packBadges(badges, slots as BadgeSlot[], ratio);
          expect(badges.length, name).toBe(stamps.length);
          stamps.forEach(([, sx, sy, sw, sh, dx, dy], k) => {
            const q = Array.from(quads.subarray(k * BADGE_FLOATS, (k + 1) * BADGE_FLOATS));
            // Origin: the stamp's destination in device pixels (an integer); size and source: the slot.
            expect(q[0]).toBeCloseTo(dx! * ratio, 9);
            expect(q[1]).toBeCloseTo(dy! * ratio, 9);
            expect(Number.isInteger(q[0]) && Number.isInteger(q[1])).toBe(true);
            expect(q.slice(2)).toEqual([sw, sh, sx, sy]);
          });
          // The titles drawn first are the 2D path's, call for call.
          expect(notes.calls).toEqual(stamped.calls.slice(0, notes.calls.length));
        }
      }
    }
  });

  /** The fixture scene that draws the most count badges at `PROJECTION`. */
  const badgeScene = (): OverviewScene =>
    SCENES.map(([, scene]) => scene).reduce((best, scene) =>
      drawAnnotations(recorder(), scene, PROJECTION, SIZE) > drawAnnotations(recorder(), best, PROJECTION, SIZE) ? scene : best,
    );

  it("the atlas draws each badge once; a full atlas draws the rest directly; a new ratio starts it again", () => {
    const scene = badgeScene();
    const atlasSurface = surface(1024);
    const atlas = new BadgeAtlas(() => atlasSurface);
    const cache = new TextCache();
    const first = recorder();
    const badges = drawAnnotations(first, scene, PROJECTION, SIZE, undefined, cache, atlas, 1);
    expect(badges).toBeGreaterThan(0);
    // One slot drawn per new badge: a transform to its corner (a reset is a transform then a clear).
    const slotPaints = () => atlasSurface.context.calls.filter((c, j, all) => c.op === "setTransform" && all[j + 1]?.op !== "clearRect").length;
    const drawnOnce = slotPaints();
    expect(drawnOnce).toBe(atlas.usage().badges);
    expect(drawnOnce).toBeLessThanOrEqual(badges);
    drawAnnotations(recorder(), scene, PANNED, SIZE, undefined, cache, atlas, 1);
    drawAnnotations(recorder(), scene, PROJECTION, SIZE, undefined, cache, atlas, 1);
    expect(slotPaints()).toBeGreaterThanOrEqual(drawnOnce);
    expect(slotPaints()).toBe(atlas.usage().badges);
    expect(atlas.usage().full).toBe(0);
    const again = recorder();
    drawAnnotations(again, scene, PROJECTION, SIZE, undefined, cache, atlas, 1);
    expect(again.calls).toEqual(first.calls);

    // Room for one count badge only (24 × 16 px, or a few pips): the rest are drawn directly, every frame alike.
    const tinySurface = surface(24, 16);
    const tiny = new BadgeAtlas(() => tinySurface);
    const one = recorder();
    const n = drawAnnotations(one, scene, PROJECTION, SIZE, undefined, new TextCache(), tiny, 1);
    expect(n).toBe(badges);
    expect(tiny.usage().badges).toBeGreaterThanOrEqual(1);
    expect(tiny.usage().full).toBeGreaterThan(0);
    // Every badge is drawn exactly once: stamped where the atlas has it, directly otherwise.
    const paints = badgePaints(one.calls.slice(titleCalls(scene, PROJECTION)));
    expect(paints.length).toBe(badges);
    const stamps = paints.filter((p) => p.kind === "stamp").length;
    expect(stamps).toBeGreaterThan(0);
    expect(badges - stamps).toBeGreaterThan(0);
    const twice = recorder();
    drawAnnotations(twice, scene, PROJECTION, SIZE, undefined, new TextCache(), tiny, 1);
    expect(twice.calls).toEqual(one.calls);

    // A new device-pixel ratio empties the atlas and draws at the new scale.
    const before = atlasSurface.context.calls.length;
    drawAnnotations(recorder(), scene, PROJECTION, SIZE, undefined, cache, atlas, 2);
    const after = atlasSurface.context.calls.slice(before);
    expect(after[0]?.op).toBe("setTransform");
    expect(after[1]?.op).toBe("clearRect");
    expect(after.find((c) => c.op === "setTransform" && c.args[0] === 2)).toBeDefined();
  });

  it("with no atlas surface, badges are drawn directly", () => {
    const scene = badgeScene();
    expect(drawAnnotations(recorder(), scene, PROJECTION, SIZE)).toBeGreaterThan(0);
    const direct = recorder();
    drawAnnotations(direct, scene, PROJECTION, SIZE);
    const none = recorder();
    drawAnnotations(none, scene, PROJECTION, SIZE, undefined, new TextCache(), new BadgeAtlas(() => null), 1.25);
    expect(none.calls).toEqual(direct.calls);
  });

  it("WebGL paints as the 2D path does: aggregate strokes, every middle cut out, heads; then each direct batch's lines and heads", () => {
    // Which program draws, with what blend and cut, in order. A fake context
    // records the calls; that the GPU draws them correctly is checked in the
    // browser (R-7.1 report).
    const log: string[] = [];
    const state = { program: "", blend: "normal", cut: 0 };
    const programs = new Map<object, string>();
    let compiled = 0;
    const names = ["curve", "arrow"];
    const methods: Record<string, (...args: unknown[]) => unknown> = {
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      isContextLost: () => false,
      getError: () => 0,
      getAttribLocation: () => 0,
      createProgram: () => {
        const handle = {};
        programs.set(handle, names[compiled++] as string);
        return handle;
      },
      getUniformLocation: (_program, name) => ({ name }),
      useProgram: (handle) => (state.program = programs.get(handle as object) ?? "?"),
      blendFunc: (src, dst) => (state.blend = src === 0 ? "destination-out" : dst === 771 ? "normal" : `${String(src)},${String(dst)}`),
      uniform1f: (location, value) => {
        if ((location as { name: string }).name === "u_cut") state.cut = value as number;
      },
      drawArraysInstanced: (_mode, _first, _count, instances) =>
        log.push(`${state.program}${state.program === "curve" && state.cut === 1 ? " cut" : ""} ${state.blend} x${String(instances)}`),
    };
    const target: Record<string, unknown> = { ZERO: 0, ONE: 1, ONE_MINUS_SRC_ALPHA: 771, NO_ERROR: 0, ...methods };
    const gl = new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : () => ({})) }) as unknown as WebGL2RenderingContext;
    const overlay = new OverlayGL(gl, "relationships");
    // The 2D path's direct batches: one per colour and width, in first-seen order.
    const directBatches = (scene: OverviewScene) => {
      const sizes = new Map<string, number>();
      for (const v of scene.relationships) if (v.edge.direct) sizes.set(batchKey(v), (sizes.get(batchKey(v)) ?? 0) + 1);
      return [...sizes.values()];
    };
    const mixed = SCENES.filter(([, s]) => s.relationships.some((v) => !v.edge.direct)).sort(
      ([, a], [, b]) => directBatches(b).length - directBatches(a).length,
    )[0];
    // Every other direct relationship recoloured, so the direct ones form two interleaved batches.
    const base = (mixed as [string, OverviewScene])[1];
    let k = 0;
    const scene: OverviewScene = {
      ...base,
      relationships: base.relationships.map((v) => (v.edge.direct && k++ % 2 === 1 ? { ...v, color: "#ff8800" } : v)),
    };
    const aggregates = scene.relationships.filter((v) => !v.edge.direct).length;
    const batches = directBatches(scene);
    expect(aggregates).toBeGreaterThan(0);
    expect(batches.length).toBeGreaterThan(1);
    expect(packRelationships(scene).directBatches.map(([, count]) => count)).toEqual(batches);
    overlay.drawRelationships(scene, relationshipCurves(scene, PROJECTION), 1.25);
    expect(log).toEqual([
      `curve normal x${String(aggregates)}`,
      `curve cut destination-out x${String(aggregates)}`,
      `arrow normal x${String(aggregates)}`,
      ...batches.flatMap((n) => [`curve normal x${String(n)}`, `arrow normal x${String(n)}`]),
    ]);
  });
});
