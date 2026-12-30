/**
 * R-10.1-B: WebGL drawing is checked for errors without waiting for the GPU
 * on the scene-change path (`drawCheck.ts`).
 *
 * R-10 traced 400–530 ms stalls on scene changes to the synchronous
 * `getError` the renderer made after each layer's first draw of every
 * scene. These tests pin the replacement down without a GPU: no error is
 * read while drawing; a burst of scene changes costs one read per layer,
 * made only after that layer's fence has signalled, one read per task; a pending fence is
 * polled again later, never waited for; a lost context and a failed layer
 * are handled per layer; and `OverlayGL` places and reads fences with
 * `fenceSync`, `flush` and `getSyncParameter`, never `getError`,
 * `clientWaitSync` or `finish`. That the GPU signals and that the browser
 * does not block is measured in the browser (R-10.1 report).
 */

import { describe, expect, it, vi } from "vitest";

import { CHECK_FIRST_MS, CHECK_MAX_MS, DrawChecks, type CheckedSurface, type Defer, type FenceStatus } from "./drawCheck";
import { OverlayGL } from "./overlayGL";

/** A layer's context under the test's control. */
class FakeSurface implements CheckedSurface<number> {
  status_: FenceStatus = "pending";
  errorsToReport: number[] = [];
  fences = 0;
  released: number[] = [];
  errorReads = 0;
  live = new Set<number>();
  lost = false;

  fence(previous: number | null): number | null {
    if (previous !== null) this.release(previous);
    if (this.lost) return null;
    const sync = ++this.fences;
    this.live.add(sync);
    return sync;
  }
  status(): FenceStatus {
    return this.lost ? "lost" : this.status_;
  }
  release(sync: number): void {
    this.released.push(sync);
    this.live.delete(sync);
  }
  errors(): number[] {
    this.errorReads += 1;
    const e = this.errorsToReport;
    this.errorsToReport = [];
    return e;
  }
}

/** Deferred callbacks run by the test, with the delay each asked for. */
class Later {
  queue: { run: () => void; ms: number; cancelled: boolean }[] = [];
  defer: Defer = (run, ms) => {
    const entry = { run, ms, cancelled: false };
    this.queue.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  /** Runs what is due now (not what that schedules). */
  step(): number[] {
    const due = this.queue.splice(0).filter((e) => !e.cancelled);
    for (const e of due) e.run();
    return due.map((e) => e.ms);
  }
  get waiting(): number {
    return this.queue.filter((e) => !e.cancelled).length;
  }
  /**
   * Runs what is due now, then each check it left to a task of its own (a
   * zero delay), one task at a time; `after` sees each task's effect.
   */
  settle(after: () => void = () => undefined): number {
    let tasks = 0;
    this.step();
    tasks += 1;
    after();
    while (this.queue.some((e) => !e.cancelled && e.ms === 0)) {
      const next = this.queue.findIndex((e) => !e.cancelled && e.ms === 0);
      const [entry] = this.queue.splice(next, 1);
      entry?.run();
      tasks += 1;
      after();
    }
    return tasks;
  }
}

function setup(n = 3) {
  const later = new Later();
  const failed = vi.fn();
  const checks = new DrawChecks<number>(n, failed, later.defer, () => 0);
  const surfaces = Array.from({ length: n }, () => new FakeSurface());
  surfaces.forEach((s, i) => checks.attach(i, s));
  return { later, failed, checks, surfaces };
}

describe("R-10.1-B: WebGL errors are read off the scene-change path", () => {
  it("drawing a new scene reads no error: it only places a fence after the draw and schedules a check", () => {
    const { checks, surfaces, later } = setup();
    checks.sceneChanged();
    for (let i = 0; i < 3; i++) checks.drawn(i);
    expect(surfaces.map((s) => s.errorReads)).toEqual([0, 0, 0]);
    expect(surfaces.map((s) => s.fences)).toEqual([1, 1, 1]);
    // One check for all layers, not one per layer or per frame.
    expect(later.waiting).toBe(1);
    expect(later.queue[0]?.ms).toBe(CHECK_FIRST_MS);
  });

  it("a burst of scene changes (expand, expand, filter, …) costs one error read per layer, after its last draw", () => {
    const { checks, surfaces, later } = setup();
    for (let scene = 0; scene < 25; scene++) {
      checks.sceneChanged();
      for (let i = 0; i < 3; i++) checks.drawn(i);
    }
    // Each new draw replaced the layer's fence: only the newest is live.
    for (const s of surfaces) {
      expect(s.fences).toBe(25);
      expect([...s.live]).toEqual([25]);
    }
    expect(surfaces.every((s) => s.errorReads === 0)).toBe(true);
    for (const s of surfaces) s.status_ = "signalled";
    // One error read per task: a slow read blocks the page once at a time, not once per layer in a row.
    const perTask: number[] = [];
    let before = 0;
    const tasks = later.settle(() => {
      const reads = surfaces.reduce((n, s) => n + s.errorReads, 0);
      perTask.push(reads - before);
      before = reads;
    });
    expect(tasks).toBe(3);
    expect(perTask).toEqual([1, 1, 1]);
    expect(surfaces.map((s) => s.errorReads)).toEqual([1, 1, 1]);
    expect(surfaces.every((s) => s.live.size === 0)).toBe(true);
    expect(checks.stats.checks).toBe(3);
    expect(later.waiting).toBe(0);
  });

  it("a fence still pending is polled again later, with a growing wait; errors are never read before it signals", () => {
    const { checks, surfaces, later } = setup(1);
    checks.drawn(0);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      waits.push(...later.step());
      expect(surfaces[0]?.errorReads).toBe(0);
    }
    expect(waits[0]).toBe(CHECK_FIRST_MS);
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1] as number);
    expect(Math.max(...waits)).toBe(CHECK_MAX_MS);
    (surfaces[0] as FakeSurface).status_ = "signalled";
    later.step();
    expect(surfaces[0]?.errorReads).toBe(1);
    expect(later.waiting).toBe(0);
  });

  it("a new scene drawn while a backed-off poll is outstanding is polled after the first wait, not the long one", () => {
    const { checks, surfaces, later } = setup(2);
    const [a, b] = surfaces as [FakeSurface, FakeSurface];
    // Layer 0's fence stays pending, so the poll backs off to the longest wait.
    checks.drawn(0);
    for (let i = 0; i < 8; i++) later.step();
    expect(later.queue.filter((e) => !e.cancelled).map((e) => e.ms)).toEqual([CHECK_MAX_MS]);
    // A new scene: layer 1 draws and must be checked soon.
    b.status_ = "signalled";
    checks.sceneChanged();
    checks.drawn(1);
    expect(later.queue.filter((e) => !e.cancelled).map((e) => e.ms)).toEqual([CHECK_FIRST_MS]);
    later.step();
    expect(b.errorReads).toBe(1);
    expect(a.errorReads).toBe(0);
    // Frames of an unchecked scene do not keep postponing the poll.
    checks.drawn(0);
    checks.drawn(0);
    expect(later.queue.filter((e) => !e.cancelled)).toHaveLength(1);
  });

  it("once a scene is checked, camera frames of that scene place no fence and read nothing", () => {
    const { checks, surfaces, later } = setup(1);
    checks.drawn(0);
    (surfaces[0] as FakeSurface).status_ = "signalled";
    later.step();
    for (let frame = 0; frame < 200; frame++) checks.drawn(0);
    expect(surfaces[0]?.fences).toBe(1);
    expect(surfaces[0]?.errorReads).toBe(1);
    expect(later.waiting).toBe(0);
    // The next scene is checked again.
    checks.sceneChanged();
    checks.drawn(0);
    later.step();
    expect(surfaces[0]?.errorReads).toBe(2);
  });

  it("a scene changed after the fence but not yet drawn stays unchecked, and its own draw is checked", () => {
    const { checks, surfaces, later } = setup(1);
    const s = surfaces[0] as FakeSurface;
    s.status_ = "signalled";
    checks.drawn(0); // scene A
    checks.sceneChanged(); // scene B, not drawn yet
    later.step(); // checks A's draw
    expect(s.errorReads).toBe(1);
    expect(checks.pending(0)).toBe(true);
    checks.drawn(0); // B drawn
    later.step();
    expect(s.errorReads).toBe(2);
    expect(checks.pending(0)).toBe(false);
  });

  it("a layer whose drawing raised errors is reported once and no longer checked; the others carry on", () => {
    const { checks, surfaces, later, failed } = setup();
    for (const s of surfaces) s.status_ = "signalled";
    (surfaces[1] as FakeSurface).errorsToReport = [0x502];
    for (let i = 0; i < 3; i++) checks.drawn(i);
    later.settle();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(1, [0x502]);
    checks.sceneChanged();
    for (let i = 0; i < 3; i++) checks.drawn(i);
    later.settle();
    expect(surfaces.map((s) => s.errorReads)).toEqual([2, 1, 2]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(checks.stats.failures).toBe(1);
  });

  it("a lost context reads no error (the context-lost event falls the layer back), and the other layers are still checked", () => {
    const { checks, surfaces, later, failed } = setup();
    (surfaces[0] as FakeSurface).lost = true;
    surfaces[1]!.status_ = "signalled";
    surfaces[2]!.status_ = "signalled";
    for (let i = 0; i < 3; i++) checks.drawn(i);
    later.settle();
    expect(surfaces.map((s) => s.errorReads)).toEqual([0, 1, 1]);
    expect(failed).not.toHaveBeenCalled();
    // Lost after the fence was placed: the fence is released, nothing is read.
    const { checks: c2, surfaces: s2, later: l2 } = setup(1);
    c2.drawn(0);
    (s2[0] as FakeSurface).lost = true;
    l2.step();
    expect(s2[0]?.errorReads).toBe(0);
    expect(s2[0]?.live.size).toBe(0);
  });

  it("ending (the renderer is killed) cancels the pending check and releases every fence", () => {
    const { checks, surfaces, later } = setup();
    for (let i = 0; i < 3; i++) checks.drawn(i);
    checks.end();
    for (const s of surfaces) s.status_ = "signalled";
    later.step();
    expect(surfaces.map((s) => s.errorReads)).toEqual([0, 0, 0]);
    expect(surfaces.every((s) => s.live.size === 0)).toBe(true);
    checks.sceneChanged();
    checks.drawn(0);
    expect(later.waiting).toBe(0);
  });

  it("a detached layer (fallen back) has its fence released and is not checked", () => {
    const { checks, surfaces, later } = setup(2);
    checks.drawn(0);
    checks.drawn(1);
    checks.detach(0);
    for (const s of surfaces) s.status_ = "signalled";
    later.step();
    expect(surfaces.map((s) => s.errorReads)).toEqual([0, 1]);
    expect(surfaces[0]?.live.size).toBe(0);
  });
});

describe("R-10.1-B: OverlayGL's fences wait for nothing", () => {
  /** A fake WebGL2 context recording every call; set-up succeeds. */
  function recorded() {
    const calls: string[] = [];
    const state = { lost: false, signalled: false };
    const target: Record<string, unknown> = {
      NO_ERROR: 0,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      SYNC_STATUS: 0x9114,
      SIGNALED: 0x9119,
      UNSIGNALED: 0x9118,
      isContextLost: () => state.lost,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getAttribLocation: () => 0,
      getUniformLocation: () => ({}),
      getSyncParameter: () => (state.signalled ? 0x9119 : 0x9118),
      getError: () => 0,
    };
    const gl = new Proxy(target, {
      get: (t, key: string) => {
        const value = key in t ? t[key] : () => ({});
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(key);
          return (value as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as unknown as WebGL2RenderingContext;
    return { gl, calls, state };
  }

  const BLOCKING = ["getError", "clientWaitSync", "finish", "readPixels", "getBufferSubData"];

  it("fence() is fenceSync and flush; status() is one getSyncParameter; neither reads errors or waits", () => {
    const { gl, calls, state } = recorded();
    const overlay = new OverlayGL(gl, "discs");
    calls.length = 0; // Set-up checks errors once, as before; not counted here.
    const sync = overlay.fence(null);
    expect(sync).not.toBeNull();
    expect(calls.filter((c) => c !== "isContextLost")).toEqual(["fenceSync", "flush"]);
    calls.length = 0;
    expect(overlay.status(sync as WebGLSync)).toBe("pending");
    state.signalled = true;
    expect(overlay.status(sync as WebGLSync)).toBe("signalled");
    expect(calls.filter((c) => c !== "isContextLost")).toEqual(["getSyncParameter", "getSyncParameter"]);
    calls.length = 0;
    const next = overlay.fence(sync);
    expect(calls).toContain("deleteSync");
    overlay.release(next as WebGLSync);
    expect(calls.some((c) => BLOCKING.includes(c))).toBe(false);
  });

  it("on a lost context no fence is placed and the status is 'lost'", () => {
    const { gl, calls, state } = recorded();
    const overlay = new OverlayGL(gl, "discs");
    const sync = overlay.fence(null) as WebGLSync;
    state.lost = true;
    calls.length = 0;
    expect(overlay.fence(sync)).toBeNull();
    expect(overlay.status(sync)).toBe("lost");
    expect(calls.filter((c) => c !== "isContextLost")).toEqual([]);
  });
});
