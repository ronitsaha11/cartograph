/**
 * Test E: the camera rules (13.1 §5.3), against a recording surface.
 *
 * 1. Fit on enter.            5. Never fit after an individual collapse.
 * 2. Fit after Collapse all.  6. Locate frames the target's group region.
 * 3. Fit after an explicit Fit.  7. The test filter never moves the camera.
 * 4. Never fit after an individual expand.
 *
 * The surface maps overview coordinates to Sigma's framed space the way the
 * renderer configures Sigma: a fixed bounding box of ±extent (`bboxFor`). That
 * box is the other half of rules 4, 5 and 7, so it is tested here too: with
 * it, an element's framed position is the same in every cut.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { Frame } from "../readability";
import { buildOverview, TreeIndex, type OverviewScene } from "./build";
import { bboxFor, FITS_ON_CHANGE, fitPoints, OverviewCamera, sigmaSurface, type CameraSurface, type CutChange, type SurfaceSigma } from "./camera";
import { parseCutResult, parseOverviewTree } from "./contract";
import type { CutResult, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE: OverviewTree = parseOverviewTree(read("tree.json"));
const INDEX = new TreeIndex(TREE);
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult =>
  parseCutResult(read(`cut-${name}-${tests}.json`));
const scene = (name: string, tests: "include" | "exclude" = "include"): OverviewScene =>
  buildOverview(INDEX, cut(name, tests));

/** Sigma's normalisation with a fixed box: [-extent, extent] → [0, 1]. */
function recordingSurface(extent: number) {
  const box = bboxFor(extent);
  const moves: { frame: Frame; duration: number }[] = [];
  const surface: CameraSurface = {
    graphToFramed: (p) => ({
      x: (p.x - box.x[0]) / (box.x[1] - box.x[0]),
      y: (p.y - box.y[0]) / (box.y[1] - box.y[0]),
    }),
    visibleAtRatioOne: () => ({ width: 1, height: 1 }),
    moveTo: (frame, duration) => moves.push({ frame, duration }),
  };
  return { surface, moves };
}

describe("E. which cut changes fit the camera", () => {
  it("only entering and Collapse all fit; expand, collapse, the test filter and Locate do not", () => {
    expect(FITS_ON_CHANGE).toEqual({
      enter: true,
      "collapse-all": true,
      expand: false,
      collapse: false,
      "test-filter": false,
      // R-9: Locate opens ancestors without fitting; it frames its target afterwards (rule 6).
      locate: false,
    });
  });

  it("R-9: a Locate cut leaves the camera where it is", () => {
    const recorder = recordingSurface(TREE.extent);
    const c = new OverviewCamera(recorder.surface, { duration: 250 });
    expect(c.cutChanged("locate", scene("siblings"))).toBeNull();
    expect(recorder.moves).toHaveLength(0);
  });
});

describe("E. the camera rules", () => {
  const camera = () => {
    const recorder = recordingSurface(TREE.extent);
    return { ...recorder, camera: new OverviewCamera(recorder.surface, { duration: 250 }) };
  };

  it("1. fits on entering the view, at once", () => {
    const { camera: c, moves } = camera();
    const frame = c.cutChanged("enter", scene("start"));
    expect(frame).not.toBeNull();
    expect(moves).toHaveLength(1);
    expect(moves[0]?.duration).toBe(0);
  });

  it("1. the fit shows every element: each disc and each symbol is inside the frame", () => {
    const { camera: c, moves, surface } = camera();
    for (const name of ["start", "mixed", "all"]) {
      moves.length = 0;
      const s = scene(name);
      c.cutChanged("enter", s);
      const frame = moves[0]?.frame;
      expect(frame).toBeDefined();
      if (frame === undefined) continue;
      for (const point of fitPoints(s)) {
        const f = surface.graphToFramed(point);
        expect(Math.abs(f.x - frame.x)).toBeLessThanOrEqual(frame.ratio / 2 + 1e-12);
        expect(Math.abs(f.y - frame.y)).toBeLessThanOrEqual(frame.ratio / 2 + 1e-12);
      }
    }
  });

  it("2. fits after Collapse all, animated", () => {
    const { camera: c, moves } = camera();
    c.cutChanged("collapse-all", scene("start"));
    expect(moves).toHaveLength(1);
    expect(moves[0]?.duration).toBe(250);
  });

  it("3. fits on an explicit Fit, whatever the cut", () => {
    const { camera: c, moves } = camera();
    c.fit(scene("mixed"));
    c.fit(scene("all"));
    expect(moves).toHaveLength(2);
  });

  it("4. never fits after expanding a group", () => {
    const { camera: c, moves } = camera();
    expect(c.cutChanged("expand", scene("siblings"))).toBeNull();
    expect(c.cutChanged("expand", scene("mixed"))).toBeNull();
    expect(c.cutChanged("expand", scene("all"))).toBeNull();
    expect(moves).toHaveLength(0);
  });

  it("5. never fits after collapsing a group", () => {
    const { camera: c, moves } = camera();
    expect(c.cutChanged("collapse", scene("mixed"))).toBeNull();
    expect(c.cutChanged("collapse", scene("siblings"))).toBeNull();
    expect(moves).toHaveLength(0);
  });

  it("6. Locate pans and zooms to the target's group region", () => {
    const { camera: c, moves, surface } = camera();
    const region = TREE.groups.find((g) => g.id === "/web/shop/src/cart.ts")?.region;
    expect(region).toBeDefined();
    if (region === undefined) return;
    c.locate(region);
    const frame = moves[0]?.frame;
    expect(frame).toBeDefined();
    if (frame === undefined) return;
    const centre = surface.graphToFramed(region);
    expect(frame.x).toBeCloseTo(centre.x, 12);
    expect(frame.y).toBeCloseTo(centre.y, 12);
    // It zooms in: the region fills the frame, much closer than a fit.
    c.cutChanged("enter", scene("start"));
    expect(frame.ratio).toBeLessThan(moves[1]?.frame.ratio ?? 0);
    const span = surface.graphToFramed({ x: region.x + region.r, y: region.y }).x - centre.x;
    expect(frame.ratio).toBeGreaterThanOrEqual(2 * span);
  });

  it("7. the test filter never moves the camera", () => {
    const { camera: c, moves } = camera();
    expect(c.cutChanged("test-filter", scene("mixed", "exclude"))).toBeNull();
    expect(c.cutChanged("test-filter", scene("mixed", "include"))).toBeNull();
    expect(moves).toHaveLength(0);
  });

  it("every cut change is one of the five, and each is decided", () => {
    const changes: CutChange[] = ["enter", "collapse-all", "expand", "collapse", "test-filter"];
    for (const change of changes) {
      const { camera: c, moves } = camera();
      c.cutChanged(change, scene("mixed"));
      expect(moves.length).toBe(FITS_ON_CHANGE[change] ? 1 : 0);
    }
  });
});

describe("E. the fixed bounding box: nothing moves on screen when the cut changes", () => {
  it("an element's framed position is the same in every cut and under either filter", () => {
    const { surface } = recordingSurface(TREE.extent);
    const seen = new Map<string, { x: number; y: number }>();
    for (const name of ["start", "mixed", "siblings", "files", "all"]) {
      for (const tests of ["include", "exclude"] as const) {
        scene(name, tests).graph.forEachNode((key, a) => {
          const framed = surface.graphToFramed(a);
          const before = seen.get(key);
          if (before !== undefined) {
            expect(framed.x).toBe(before.x);
            expect(framed.y).toBe(before.y);
          }
          seen.set(key, framed);
        });
      }
    }
  });

  it("the box does not depend on which elements a cut holds", () => {
    // Sigma's default box is the extent of the nodes it holds, which differs
    // between these two cuts; the overview's box is the tree's, so it does not.
    const extentOf = (s: OverviewScene) => {
      const xs: number[] = [];
      s.graph.forEachNode((_k, a) => xs.push(a.x));
      return [Math.min(...xs), Math.max(...xs)];
    };
    expect(extentOf(scene("start"))).not.toEqual(extentOf(scene("all")));
    expect(buildOverview(INDEX, cut("start")).extent).toBe(buildOverview(INDEX, cut("all")).extent);
  });
});

describe("R-9: the camera surface over Sigma", () => {
  type Camera = { x: number; y: number; ratio: number; angle: number };
  /**
   * Sigma's caching, as in sigma 3.0: without an override, graphToViewport
   * uses the matrix of the last render and viewportToFramedGraph the live
   * camera. The graph is already framed (normalisation is the identity).
   */
  function fakeSigma() {
    const size = { width: 1320, height: 448 };
    let live: Camera = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    let rendered: Camera = live;
    const toViewport = (p: { x: number; y: number }, c: Camera) => ({
      x: ((p.x - c.x) / c.ratio) * size.width + size.width / 2,
      y: ((c.y - p.y) / c.ratio) * size.width + size.height / 2,
    });
    const toFramed = (v: { x: number; y: number }, c: Camera) => ({
      x: ((v.x - size.width / 2) / size.width) * c.ratio + c.x,
      y: c.y - ((v.y - size.height / 2) / size.width) * c.ratio,
    });
    const sigma = {
      graphToViewport: (p: { x: number; y: number }, o: { cameraState?: Camera } = {}) => toViewport(p, o.cameraState ?? rendered),
      viewportToFramedGraph: (v: { x: number; y: number }, o: { cameraState?: Camera } = {}) => toFramed(v, o.cameraState ?? live),
      getDimensions: () => size,
      getCamera: () => ({ setState: (c: Camera) => (live = c) }),
    } as unknown as SurfaceSigma;
    return { sigma, move: (c: Camera) => (live = c), render: () => (rendered = live) };
  }

  it("a frame asked for after the camera moved and before Sigma renders is the same as after it renders", () => {
    // A new renderer restores the saved camera, then a Locate frames its target before the first render.
    const region = [{ x: 0.78, y: 0.5 }, { x: 0.79, y: 0.51 }];
    const fake = fakeSigma();
    const surface = sigmaSurface(fake.sigma);
    const before = region.map((p) => surface.graphToFramed(p));
    fake.move({ x: 0.78, y: 0.5, ratio: 0.045, angle: 0 });
    const unrendered = region.map((p) => surface.graphToFramed(p));
    fake.render();
    const rendered = region.map((p) => surface.graphToFramed(p));
    for (const [i, p] of region.entries()) {
      expect(unrendered[i]!.x).toBeCloseTo(p.x, 12);
      expect(unrendered[i]!.y).toBeCloseTo(p.y, 12);
      expect(rendered[i]).toEqual(unrendered[i]);
      expect(before[i]).toEqual(unrendered[i]);
    }
    // Without the shared camera the two conversions disagree in that moment (the R-9 defect).
    fake.move({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
    fake.render();
    fake.move({ x: 0.78, y: 0.5, ratio: 0.045, angle: 0 });
    // The region came out about 22 times too small, so the frame zoomed past it to the closest ratio allowed.
    const mixed = region.map((p) => fake.sigma.viewportToFramedGraph(fake.sigma.graphToViewport(p)));
    const width = (ps: { x: number }[]) => Math.abs(ps[1]!.x - ps[0]!.x);
    expect(width(mixed) / width(region)).toBeCloseTo(0.045, 6);
    expect(width(unrendered) / width(region)).toBeCloseTo(1, 12);
  });
});
