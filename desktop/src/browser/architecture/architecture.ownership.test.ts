/**
 * R-10.1-A: the Architecture controller's lifecycle across analyses.
 *
 * R-10 (B6) found every Re-scan kept the previous controller, `TreeModel`
 * and `NodeIndex` alive. These tests drive `ArchitectureOwner` (what the
 * Explorer's hook uses) through repeated new analyses, view switches and
 * late answers, and check, with the garbage collector where it matters, that
 * an old analysis's controller and data are released and can never act on
 * the analysis on screen. The browser check of the real app (heap snapshots
 * after repeated Re-scans) is in the R-10.1 report.
 */

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import type { OverviewHandle } from "../../overview/renderer";
import type { CutResult, OverviewTree, TestFilter } from "../../overview/types";
import { ApiError } from "../api";
import { ArchitectureController, type ControllerOptions } from "./controller";
import { ArchitectureOwner } from "./ownership";
import { cutFor, FakeClient, flush, TREE } from "./testFixtures";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/**
 * Collects until `refs` are all gone, or gives up after a few rounds. Each
 * round starts in a new task: `deref()` keeps its target alive until the
 * task it ran in ends, so collecting in that same task would prove nothing.
 */
async function collected(refs: readonly WeakRef<object>[]): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0));
    gc();
    if (refs.every((r) => r.deref() === undefined)) return true;
  }
  return false;
}

/** The fixture tree, as the tree of analysis `analysis`. */
const treeOf = (analysis: number): OverviewTree => ({ ...TREE, analysis, initialCut: { ...TREE.initialCut } });

/** Answers the newest cut request of `client` for `analysis`. */
function serveCut(client: FakeClient, analysis: number): CutResult {
  const call = client.last("cut");
  const cut = { ...cutFor((call.args[1] as { expanded: number[] }).expanded, call.args[2] as TestFilter), analysis };
  call.resolve(cut);
  return cut;
}

/** An owner whose controllers are recorded, with a client per analysis. */
function harness() {
  const made: ArchitectureController[] = [];
  const stale = vi.fn();
  const owner = new ArchitectureOwner(stale, (options: ControllerOptions) => {
    const c = new ArchitectureController(options);
    made.push(c);
    return c;
  });
  return { owner, made, stale };
}

/** Enters `controller` and shows its tree and initial cut. */
async function show(controller: ArchitectureController, client: FakeClient, analysis: number): Promise<void> {
  controller.enter();
  client.last("tree").resolve(treeOf(analysis));
  await flush();
  serveCut(client, analysis);
  await flush();
}

const handle = () => ({ fit: vi.fn(), zoom: vi.fn(), locate: vi.fn(), cameraState: vi.fn(), restoreCamera: vi.fn(), scene: vi.fn(), renderer: vi.fn(), setMarks: vi.fn() }) as unknown as OverviewHandle;

describe("repeated Re-scans (a new analysis each time)", () => {
  it("keeps one controller: each new analysis disposes the one before, which releases its tree, cut and caches", async () => {
    const { owner, made } = harness();
    const client = new FakeClient();
    for (const analysis of [1, 2, 3, 4, 5]) {
      const controller = owner.update(analysis, client);
      expect(controller).not.toBeNull();
      await show(controller as ArchitectureController, client, analysis);
      expect(controller?.getState().phase).toBe("ready");
      expect(controller?.getState().tree?.analysis).toBe(analysis);
    }
    expect(made).toHaveLength(5);
    // Four Re-scans: four disposed, one live, and only the live one holds anything.
    expect(made.map((c) => c.isDisposed())).toEqual([true, true, true, true, false]);
    for (const old of made.slice(0, 4)) {
      const state = old.getState();
      expect(state.tree).toBeNull();
      expect(state.model).toBeNull();
      expect(state.nodes).toBeNull();
      expect(state.shown).toBeNull();
      expect(state.history).toEqual([]);
    }
    expect(owner.controller()).toBe(made[4]);
  });

  it("lets the garbage collector take every earlier controller and its tree, model and node index", async () => {
    // Not `harness()`: its list of every controller made would itself keep them.
    const owner = new ArchitectureOwner(vi.fn());
    const client = new FakeClient();
    const controllers: WeakRef<object>[] = [];
    const data: WeakRef<object>[] = [];
    for (const analysis of [11, 12, 13, 14]) {
      const controller = owner.update(analysis, client) as ArchitectureController;
      await show(controller, client, analysis);
      const s = controller.getState();
      controllers.push(new WeakRef(controller));
      data.push(new WeakRef(s.tree as object), new WeakRef(s.model as object), new WeakRef(s.nodes as object));
    }
    // The fake client still holds its settled calls (and their trees); forget them.
    client.calls.length = 0;
    // Three Re-scans after the first analysis: only the fourth may remain.
    expect(await collected([...controllers.slice(0, 3), ...data.slice(0, 9)])).toBe(true);
    expect(controllers[3]?.deref()).toBe(owner.controller());
    expect((owner.controller() as ArchitectureController).getState().tree?.analysis).toBe(14);
  });

  it("releases an old analysis's tree even while something still refers to its disposed controller", async () => {
    const { owner } = harness();
    const client = new FakeClient();
    const first = owner.update(21, client) as ArchitectureController;
    await show(first, client, 21);
    first.attach(handle());
    const tree = new WeakRef(first.getState().tree as object);
    const model = new WeakRef(first.getState().model as object);
    const nodes = new WeakRef(first.getState().nodes as object);
    owner.update(22, client);
    client.calls.length = 0;
    // `first` is still held here, as a stray reference (a React fiber, a timer) might hold it.
    expect(first.isDisposed()).toBe(true);
    expect(await collected([tree, model, nodes])).toBe(true);
    // And it can no longer reach the renderer.
    expect(() => first.fit()).not.toThrow();
  });
});

describe("switching views and leaving Architecture", () => {
  it("keeps the same controller for the same analysis, so the view returns where it was", async () => {
    const { owner, made } = harness();
    const client = new FakeClient();
    const controller = owner.update(31, client) as ArchitectureController;
    await show(controller, client, 31);
    const shown = controller.getState().shown;
    // Report, Whole system, Architecture again: the Explorer asks again with the same analysis.
    for (let i = 0; i < 3; i++) expect(owner.update(31, client)).toBe(controller);
    controller.enter();
    expect(controller.getState().shown).toBe(shown);
    expect(made).toHaveLength(1);
    expect(client.count("tree")).toBe(1);
  });

  it("leaving drops the renderer handle: fit and zoom then reach nothing", async () => {
    const { owner } = harness();
    const client = new FakeClient();
    const controller = owner.update(32, client) as ArchitectureController;
    await show(controller, client, 32);
    const h = handle();
    controller.attach(h);
    controller.fit();
    expect(h.fit).toHaveBeenCalledTimes(1);
    // What ArchitectureView's onLeave does when the renderer is removed.
    controller.saveCamera({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
    controller.attach(null);
    controller.fit();
    controller.zoom("in");
    expect(h.fit).toHaveBeenCalledTimes(1);
    expect(h.zoom).not.toHaveBeenCalled();
  });

  it("closing the owner (the Explorer unmounts) disposes the controller", async () => {
    const { owner, made } = harness();
    const client = new FakeClient();
    await show(owner.update(33, client) as ArchitectureController, client, 33);
    owner.end();
    expect(made[0]?.isDisposed()).toBe(true);
    expect(made[0]?.getState().tree).toBeNull();
    expect(owner.controller()).toBeNull();
  });

  it("no analysis or no client: no controller, and the previous one is ended", async () => {
    const { owner, made } = harness();
    const client = new FakeClient();
    owner.update(34, client);
    expect(owner.update(null, client)).toBeNull();
    expect(made[0]?.isDisposed()).toBe(true);
    expect(owner.update(35, null)).toBeNull();
  });
});

describe("late answers from an old analysis", () => {
  it("a tree arriving after the analysis changed is ignored and reaches no listener", async () => {
    const { owner, stale } = harness();
    const client = new FakeClient();
    const old = owner.update(41, client) as ArchitectureController;
    const listener = vi.fn();
    old.subscribe(listener);
    old.enter();
    const pending = client.last("tree");
    owner.update(42, client);
    listener.mockClear();
    pending.resolve(treeOf(41));
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(old.getState().tree).toBeNull();
    expect(stale).not.toHaveBeenCalled();
  });

  it("a stale refusal arriving after disposal never reaches the Explorer", async () => {
    const { owner, stale } = harness();
    const client = new FakeClient();
    const old = owner.update(43, client) as ArchitectureController;
    await show(old, client, 43);
    old.expand(1);
    const cut = client.last("cut");
    old.query("trace", 1);
    const trace = client.last("trace");
    old.select({ type: "symbol", id: 1 });
    const current = owner.update(44, client) as ArchitectureController;
    await show(current, client, 44);
    const before = current.getState();
    cut.reject(new ApiError(409, "staleSelection", "Stale."));
    trace.reject(new ApiError(409, "staleSelection", "Stale."));
    await flush();
    expect(stale).not.toHaveBeenCalled();
    // The new analysis is untouched.
    expect(current.getState()).toBe(before);
  });

  it("a cut, TRACE or evidence answer for an old analysis does not change the new one", async () => {
    const { owner } = harness();
    const client = new FakeClient();
    const old = owner.update(45, client) as ArchitectureController;
    await show(old, client, 45);
    old.expand(1);
    const cut = client.last("cut");
    const current = owner.update(46, client) as ArchitectureController;
    await show(current, client, 46);
    const before = current.getState();
    serveCutFrom(cut, 45);
    await flush();
    expect(current.getState()).toBe(before);
    expect(old.getState().shown).toBeNull();
  });

  it("the current analysis's stale refusal is passed on, with its analysis", async () => {
    const { owner, stale } = harness();
    const client = new FakeClient();
    const controller = owner.update(47, client) as ArchitectureController;
    await show(controller, client, 47);
    controller.expand(1);
    const error = new ApiError(409, "staleSelection", "Stale.");
    client.last("cut").reject(error);
    await flush();
    expect(stale).toHaveBeenCalledTimes(1);
    expect(stale).toHaveBeenCalledWith(47, error);
  });

  it("a busy retry scheduled before disposal never fires a request", async () => {
    const timers: (() => void)[] = [];
    const client = new FakeClient();
    const controller = new ArchitectureController({
      analysis: 48,
      client,
      setTimer: (cb) => timers.push(cb),
      clearTimer: () => undefined,
    });
    controller.enter();
    client.last("tree").reject(new ApiError(503, "busy", "Busy."));
    await flush();
    expect(timers).toHaveLength(1);
    controller.dispose();
    const before = client.count("tree");
    for (const t of timers) t();
    await flush();
    expect(client.count("tree")).toBe(before);
  });
});

/** Resolves an already-taken cut call with the cut it asked for, of `analysis`. */
function serveCutFrom(call: ReturnType<FakeClient["last"]>, analysis: number): void {
  call.resolve({ ...cutFor((call.args[1] as { expanded: number[] }).expanded, call.args[2] as TestFilter), analysis });
}
