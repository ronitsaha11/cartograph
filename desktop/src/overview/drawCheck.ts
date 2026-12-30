/**
 * Checking a WebGL layer's drawing for errors without waiting for the GPU
 * (R-10.1-B).
 *
 * R-7.1 checked each WebGL layer's first draw of every new scene with
 * `getError`, in the frame that drew it, so that a layer whose drawing
 * failed fell back to its 2D canvas at once. `getError` is a synchronous
 * round trip to the GPU process: it returns only once the GPU process has
 * worked through every command queued before it. In R-10's session S2 that
 * took 400–530 ms, on 211 of 825 scene changes, and froze the page each
 * time (`getError` self time 1.2–1.5 s per run).
 *
 * Here no WebGL error is read on the scene-change path. Instead:
 *
 * 1. After a layer draws a scene not yet checked, it places a fence
 *    (`fenceSync`) after that draw and flushes. Each later draw of the same
 *    unchecked layer replaces the fence, so the fence always follows the
 *    layer's newest draw. A burst of scene changes therefore needs one
 *    check, not one per scene.
 * 2. Outside the frame (an idle callback, or a timer where there is none),
 *    the fence's status is read with `getSyncParameter`, which returns a
 *    cached value and never waits (WebGL 2 §5.27; Chromium answers it from
 *    a query it does not flush).
 * 3. Only once the fence has signalled — the GPU has finished every command
 *    this context issued, and none was issued after it — are the layer's
 *    errors read. That read waits for nothing of this context's own.
 * 4. A layer that raised an error falls back to its 2D canvas, the failure
 *    is recorded with the errors, and the map is drawn again.
 *
 * What is unchanged: a lost context falls back when the browser says so
 * (`webglcontextlost`), set-up is checked as before (compile, link, active
 * attributes and uniforms, errors), once per renderer, and each layer is
 * checked and falls back on its own.
 *
 * What this cannot do: a layer whose draw raised an error is detected once
 * its fence signals and the browser is idle, not in the frame that drew it.
 * Until then that layer shows whatever the failed draw left (possibly
 * nothing); then it is drawn in 2D. Detection still needs one `getError`
 * per check: WebGL has no asynchronous way to read errors. It is made only
 * when it has nothing of this context's to wait for, but the GPU process
 * may still be busy with other work at that moment (another tab, the
 * compositor). That residual cost is measured, not assumed away
 * (`DrawChecks.stats`), and bounded: one read per task, so a slow answer
 * blocks the page once, after the scene's first frame, never once per
 * layer in a row and never before the frame.
 *
 * Pure scheduling: the GPU calls are behind `CheckedSurface`, so this is
 * tested without a GPU.
 */

/** What a fence's status read says. */
export type FenceStatus = "signalled" | "pending" | "lost";

/** The GPU calls a check needs, on one layer's context. */
export interface CheckedSurface<Sync> {
  /** Places a fence after everything drawn so far and flushes; deletes `previous`. Null when the context is lost. */
  fence(previous: Sync | null): Sync | null;
  /** The fence's status, without waiting. */
  status(sync: Sync): FenceStatus;
  /** Deletes the fence. */
  release(sync: Sync): void;
  /** The WebGL errors raised so far (each read clears it). */
  errors(): number[];
}

/** Runs `callback` later, outside the frame; returns a cancel. */
export type Defer = (callback: () => void, delayMs: number) => () => void;

/**
 * An idle callback where the browser has one (with a timeout, so a busy page
 * still checks), else a timer. A zero delay is a plain task: it continues
 * work already begun (the next layer's check), so it runs as soon as the
 * browser has handled what is queued before it (input, a frame), without
 * waiting for idle time a busy page may not have for up to a second.
 */
export const defaultDefer: Defer = (callback, delayMs) => {
  if (delayMs > 0 && typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    let idle: number | null = null;
    const timer = window.setTimeout(() => {
      idle = window.requestIdleCallback(() => {
        idle = null;
        callback();
      }, { timeout: 1000 });
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      if (idle !== null) window.cancelIdleCallback(idle);
    };
  }
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};

/** First wait before reading a fence, and the longest between reads. */
export const CHECK_FIRST_MS = 32;
export const CHECK_MAX_MS = 500;

interface Slot<Sync> {
  surface: CheckedSurface<Sync>;
  /** A scene was drawn since the last check, or is about to be. */
  unchecked: boolean;
  /** The fence after this layer's newest unchecked draw. */
  fence: Sync | null;
  /** The scene that fence's draw showed (`DrawChecks.scene`). */
  fenceScene: number;
}

/** What the checks have done, for measurement. */
export interface CheckStats {
  /** Fences placed (one per draw of an unchecked layer). */
  fences: number;
  /** Fence status reads. */
  polls: number;
  /** Error reads (`getError` round trips), each after a signalled fence. */
  checks: number;
  /** The longest error read, in ms. */
  longestCheckMs: number;
  /** Layers that failed a check. */
  failures: number;
}

/**
 * The deferred error checks of up to `n` WebGL layers. `failed(index,
 * errors)` is called (outside any frame) for a layer whose drawing raised
 * errors; the caller falls it back and redraws.
 */
export class DrawChecks<Sync> {
  private readonly slots: (Slot<Sync> | null)[];
  private readonly defer: Defer;
  private readonly failed: (index: number, errors: number[]) => void;
  private readonly now: () => number;
  private cancel: (() => void) | null = null;
  private wait = CHECK_FIRST_MS;
  /** The delay the outstanding check was scheduled with. */
  private scheduledWait = 0;
  private ended = false;
  /** Counts scene changes, so a check of an older scene's draw does not clear a newer one. */
  private scene = 0;
  readonly stats: CheckStats = { fences: 0, polls: 0, checks: 0, longestCheckMs: 0, failures: 0 };

  constructor(
    n: number,
    failed: (index: number, errors: number[]) => void,
    defer: Defer = defaultDefer,
    now: () => number = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  ) {
    this.slots = Array.from({ length: n }, () => null);
    this.failed = failed;
    this.defer = defer;
    this.now = now;
  }

  /** Starts checking `surface` as layer `index`; its first draw will be checked. */
  attach(index: number, surface: CheckedSurface<Sync>): void {
    this.detach(index);
    this.slots[index] = { surface, unchecked: true, fence: null, fenceScene: this.scene };
  }

  /** Stops checking layer `index` (it fell back, or the renderer ended). */
  detach(index: number): void {
    const slot = this.slots[index];
    if (slot === null || slot === undefined) return;
    if (slot.fence !== null) slot.surface.release(slot.fence);
    this.slots[index] = null;
  }

  /** The scene changed: every layer's next draw is to be checked. */
  sceneChanged(): void {
    this.scene += 1;
    for (const slot of this.slots) if (slot !== null) slot.unchecked = true;
  }

  /** True while layer `index` has a draw no check has covered yet. */
  pending(index: number): boolean {
    return this.slots[index]?.unchecked === true;
  }

  /**
   * Layer `index` has just drawn. If its scene is unchecked, a fence goes
   * after the draw (replacing the last) and a check is scheduled. Cheap:
   * nothing here waits for the GPU.
   */
  drawn(index: number): void {
    const slot = this.slots[index];
    if (slot === null || slot === undefined || !slot.unchecked || this.ended) return;
    slot.fence = slot.surface.fence(slot.fence);
    slot.fenceScene = this.scene;
    this.stats.fences += 1;
    if (slot.fence === null) return; // Lost: the context-lost event falls the layer back.
    this.schedule(true);
  }

  /** Ends every check; nothing runs afterwards. */
  end(): void {
    this.ended = true;
    this.cancel?.();
    this.cancel = null;
    for (let i = 0; i < this.slots.length; i++) this.detach(i);
  }

  private schedule(fresh: boolean): void {
    if (this.ended) return;
    if (fresh) {
      this.wait = CHECK_FIRST_MS;
      // A new draw to check while a backed-off poll is outstanding: poll soon, not after the long wait.
      if (this.cancel !== null && this.scheduledWait > CHECK_FIRST_MS) {
        this.cancel();
        this.cancel = null;
      }
    }
    if (this.cancel !== null) return;
    this.scheduledWait = this.wait;
    this.cancel = this.defer(() => {
      this.cancel = null;
      this.run();
    }, this.wait);
  }

  /**
   * Reads waiting fences and checks at most one layer whose fence has
   * signalled; another layer ready to check is left to a task of its own.
   * Should the GPU process be slow to answer an error read, the page is then
   * blocked by one read at a time, with the browser free to handle input and
   * draw frames between them, not by one per layer in a row.
   */
  private run(): void {
    if (this.ended) return;
    let waiting = false;
    let checked = false;
    let more = false;
    this.slots.forEach((slot, index) => {
      if (slot === null || slot.fence === null) return;
      if (checked) {
        more = true;
        return;
      }
      this.stats.polls += 1;
      const status = slot.surface.status(slot.fence);
      if (status === "pending") {
        waiting = true;
        return;
      }
      slot.surface.release(slot.fence);
      slot.fence = null;
      if (status === "lost") return; // The context-lost event falls the layer back.
      // Every command this layer issued is done, and nothing was issued after
      // the fence: reading its errors waits for nothing of its own. A scene
      // that changed since that draw is checked after its own draw.
      slot.unchecked = slot.fenceScene !== this.scene;
      const started = this.now();
      const errors = slot.surface.errors();
      const took = this.now() - started;
      checked = true;
      this.stats.checks += 1;
      this.stats.longestCheckMs = Math.max(this.stats.longestCheckMs, took);
      if (errors.length > 0) {
        this.stats.failures += 1;
        this.detach(index);
        this.failed(index, errors);
      }
    });
    if (more && !this.ended && this.cancel === null) {
      // The next layer in a later task, without backing off: its fence may already have signalled.
      this.scheduledWait = 0;
      this.cancel = this.defer(() => {
        this.cancel = null;
        this.run();
      }, 0);
      return;
    }
    if (waiting) {
      this.wait = Math.min(CHECK_MAX_MS, this.wait * 2);
      this.schedule(false);
    }
  }
}
