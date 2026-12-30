/**
 * R-10.2: the overlay's annotation layout, kept for as long as nothing it
 * depends on changes, so a frame drawn again (a hover name, a preview ring,
 * a deferred draw check) does not lay every title, marker and badge out
 * again. One entry only: never more than the last layout is held.
 *
 * The layout is laid out again when any of these change, and only then:
 * - the scene (`scene`: a serial the renderer increments on every new cut
 *   and every change of TRACE or BLAST marks);
 * - the camera (x, y, ratio, angle) or the view's size or device pixel ratio;
 * - the symbol sizing scale;
 * - the selection, or the symbol whose name is forced (a query's origin);
 * - the identification mode;
 * - the backend of any layer (WebGL or 2D after a fallback);
 * - whether the camera is moving (a reduced layout while it moves, the full
 *   one once it rests: see `MOTION_REST_MS` in the renderer).
 * Pointing at something (the hover name) and the key's preview ring are
 * drawn over the layout and are not part of it.
 */

/** Everything an annotation layout depends on. */
export interface LayoutInputs {
  scene: number;
  camera: { x: number; y: number; ratio: number; angle: number };
  width: number;
  height: number;
  pixelRatio: number;
  sizingScale: number;
  selection: string;
  forced: number | null;
  identify: string;
  backends: string;
  moving: boolean;
}

/** The key two layouts share exactly when every input is equal. */
export function layoutKey(i: LayoutInputs): string {
  return [i.scene, i.camera.x, i.camera.y, i.camera.ratio, i.camera.angle, i.width, i.height, i.pixelRatio, i.sizingScale, i.selection, i.forced ?? "", i.identify, i.backends, i.moving ? "m" : "r"].join("|");
}

/** How often a layout was computed or reused, and how long computing took. */
export interface LayoutTiming {
  layouts: number;
  reused: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
}

/** The last layout and its key; `get` computes a new one only when the key differs. */
export class LayoutMemo<T> {
  private key: string | null = null;
  private value: T | null = null;
  readonly timing: LayoutTiming = { layouts: 0, reused: 0, totalMs: 0, maxMs: 0, lastMs: 0 };

  constructor(private readonly now: () => number = () => performance.now()) {}

  get(inputs: LayoutInputs, compute: () => T): { value: T; fresh: boolean } {
    const key = layoutKey(inputs);
    if (this.value !== null && key === this.key) {
      this.timing.reused += 1;
      return { value: this.value, fresh: false };
    }
    const t0 = this.now();
    const value = compute();
    const ms = this.now() - t0;
    this.timing.layouts += 1;
    this.timing.totalMs += ms;
    this.timing.lastMs = ms;
    this.timing.maxMs = Math.max(this.timing.maxMs, ms);
    this.key = key;
    this.value = value;
    return { value, fresh: true };
  }

  /** The last layout, if any (for picking a badge under the pointer). */
  current(): T | null {
    return this.value;
  }

  clear(): void {
    this.key = null;
    this.value = null;
  }
}
