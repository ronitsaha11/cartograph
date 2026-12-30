/**
 * B6 (memory growth), the page's half (R-7.1). `?bench=memory` installs
 * `window.__b6`, a set of steps that `overview_memory.mjs` drives one at a
 * time over the DevTools protocol, measuring the heap (after forced garbage
 * collection), DOM counters and process memory between steps:
 *
 * - `prepare`: the tree and three cuts (start, initial, largest), no renderer;
 * - `create`: a renderer showing the largest cut;
 * - `motion(n)`: n frames of camera motion (B4's camera path);
 * - `cycles(n)`: n expand/collapse cycles (largest → start set → largest);
 * - `recreate(n)`: n teardowns and recreations, each drawing a few frames;
 * - `small`: back to the small initial cut, in the live renderer;
 * - `kill`: the renderer torn down.
 *
 * Each step resolves after the frames it asked for have been drawn, and
 * returns what is on the page: canvases, and the renderer's backend.
 */

import { TreeIndex } from "../build";
import type { OverviewClient } from "../client";
import { OverviewRenderer, type OverlayBackend } from "../renderer";
import type { CutResult, OverviewTree } from "../types";
import { largestWithin } from "./select";

interface Inputs {
  tree: OverviewTree;
  index: TreeIndex;
  labels: Map<number, string>;
  client: OverviewClient;
}

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

async function frames(n: number, each?: (i: number) => void): Promise<void> {
  for (let i = 0; i < n; i++) {
    each?.(i);
    await frame();
  }
}

export function installMemoryBench(
  element: HTMLElement,
  load: () => Promise<Inputs>,
  backend: OverlayBackend | undefined,
): void {
  let inputs: Inputs | null = null;
  let cuts: { start: CutResult; initial: CutResult; largest: CutResult } | null = null;
  let renderer: OverviewRenderer | null = null;
  let t = 0;

  const state = () => ({
    canvases: document.querySelectorAll("canvas").length,
    renderer: renderer === null ? null : renderer.backend(),
    failures: renderer === null ? [] : renderer.backendFailures(),
    elements: renderer?.scene()?.graph.order ?? 0,
  });
  const need = <T>(value: T | null, what: string): T => {
    if (value === null) throw new Error(`B6: ${what} first`);
    return value;
  };
  const make = () => {
    const i = need(inputs, "prepare");
    return new OverviewRenderer(element, i.index, {
      overlayBackend: backend,
      cameraDuration: 0,
      symbolLabel: (id) => i.labels.get(id),
    });
  };
  const move = () => {
    t += 1 / 60;
    renderer?.renderer().getCamera().setState({
      x: 0.5 + Math.cos(t * 0.7) * 0.18,
      y: 0.5 + Math.sin(t * 0.9) * 0.18,
      ratio: 1.25 + Math.sin(t * 0.5) * 0.6,
      angle: 0,
    });
  };

  const steps = {
    async prepare() {
      inputs = await load();
      const { tree, client } = inputs;
      const largest = largestWithin(tree, tree.limits.maxCutElements);
      cuts = {
        start: await client.cut(tree, { expanded: [] }, "include"),
        initial: await client.cut(tree, { expanded: tree.initialCut.expanded }, "include"),
        largest: await client.cut(tree, { expanded: largest.expanded }, "include"),
      };
      return { ...state(), largestElements: cuts.largest.elements.length, initialElements: cuts.initial.elements.length };
    },
    async create() {
      renderer = make();
      renderer.setCut(need(cuts, "prepare").largest, "enter");
      await frames(5);
      return state();
    },
    async motion(n: number) {
      await frames(n, move);
      return state();
    },
    async cycles(n: number) {
      const c = need(cuts, "prepare");
      const r = need(renderer, "create");
      for (let i = 0; i < n; i++) {
        r.setCut(c.start, "collapse");
        await frames(2);
        r.setCut(c.largest, "expand");
        await frames(2);
      }
      return state();
    },
    async recreate(n: number) {
      const c = need(cuts, "prepare");
      for (let i = 0; i < n; i++) {
        renderer?.kill();
        renderer = make();
        renderer.setCut(c.largest, "enter");
        await frames(10, move);
      }
      return state();
    },
    async small() {
      need(renderer, "create").setCut(need(cuts, "prepare").initial, "collapse");
      await frames(10, move);
      return state();
    },
    async kill() {
      renderer?.kill();
      renderer = null;
      await frames(5);
      return state();
    },
  };
  (window as unknown as { __b6?: typeof steps }).__b6 = steps;
  document.title = "B6 ready";
}
