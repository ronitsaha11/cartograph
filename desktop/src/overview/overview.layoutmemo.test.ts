/**
 * R-10.2: the overlay's annotation layout is reused while nothing it
 * depends on changes, laid out again as soon as anything does, and only the
 * last one is ever held.
 */

import { describe, expect, it } from "vitest";

import { LayoutMemo, layoutKey, type LayoutInputs } from "./layoutMemo";

const BASE: LayoutInputs = {
  scene: 1,
  camera: { x: 0.5, y: 0.5, ratio: 1, angle: 0 },
  width: 800,
  height: 600,
  pixelRatio: 1.25,
  sizingScale: 1,
  selection: "",
  forced: null,
  identify: "hybrid",
  backends: "ggg",
  moving: false,
};

describe("R-10.2: the annotation layout memo", () => {
  it("reuses the layout while every input is the same (a hover, a preview, a redraw that moved nothing)", () => {
    const memo = new LayoutMemo<{ n: number }>();
    let computed = 0;
    const compute = () => ({ n: ++computed });
    const a = memo.get(BASE, compute);
    const b = memo.get({ ...BASE, camera: { ...BASE.camera } }, compute);
    expect(a.fresh).toBe(true);
    expect(b.fresh).toBe(false);
    expect(b.value).toBe(a.value);
    expect(computed).toBe(1);
    expect(memo.timing).toMatchObject({ layouts: 1, reused: 1 });
  });

  const changes: [string, Partial<LayoutInputs>][] = [
    ["a new scene (a cut, marks or a Re-scan)", { scene: 2 }],
    ["the camera's x", { camera: { ...BASE.camera, x: 0.51 } }],
    ["the camera's y", { camera: { ...BASE.camera, y: 0.49 } }],
    ["the camera's zoom", { camera: { ...BASE.camera, ratio: 0.5 } }],
    ["the camera's angle", { camera: { ...BASE.camera, angle: 0.1 } }],
    ["the map's width", { width: 400 }],
    ["the map's height", { height: 558 }],
    ["the device pixel ratio", { pixelRatio: 2 }],
    ["the symbol sizing scale", { sizingScale: 1.5 }],
    ["the selection", { selection: "group:/api" }],
    ["the forced name", { forced: 42 }],
    ["the identification mode", { identify: "markers" }],
    ["a layer's backend (a WebGL fall-back)", { backends: "gcg" }],
    ["the camera coming to rest (the full layout after the reduced one)", { moving: true }],
  ];
  for (const [what, change] of changes) {
    it(`lays out again when ${what} changes`, () => {
      const memo = new LayoutMemo<{ n: number }>();
      let computed = 0;
      const compute = () => ({ n: ++computed });
      memo.get(BASE, compute);
      const next = memo.get({ ...BASE, ...change }, compute);
      expect(next.fresh).toBe(true);
      expect(computed).toBe(2);
      expect(layoutKey({ ...BASE, ...change })).not.toBe(layoutKey(BASE));
    });
  }

  it("holds one layout only: going back to earlier inputs lays out again", () => {
    const memo = new LayoutMemo<{ n: number }>();
    let computed = 0;
    const compute = () => ({ n: ++computed });
    for (let i = 0; i < 50; i++) memo.get({ ...BASE, camera: { ...BASE.camera, ratio: 1 + i / 100 } }, compute);
    memo.get(BASE, compute);
    expect(computed).toBe(51);
    expect(memo.current()).toEqual({ n: 51 });
  });

  it("is emptied by clear (the renderer's kill)", () => {
    const memo = new LayoutMemo<{ n: number }>();
    memo.get(BASE, () => ({ n: 1 }));
    memo.clear();
    expect(memo.current()).toBeNull();
    expect(memo.get(BASE, () => ({ n: 2 })).fresh).toBe(true);
  });

  it("times each layout it computes", () => {
    let t = 0;
    const memo = new LayoutMemo<number>(() => (t += 3));
    memo.get(BASE, () => 1);
    memo.get({ ...BASE, scene: 2 }, () => 2);
    expect(memo.timing.layouts).toBe(2);
    expect(memo.timing.lastMs).toBe(3);
    expect(memo.timing.totalMs).toBe(6);
    expect(memo.timing.maxMs).toBe(3);
  });
});
