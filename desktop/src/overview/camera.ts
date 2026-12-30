/**
 * The overview's camera rules (13.1 §5.3), apart from Sigma so they can be
 * tested without a GPU.
 *
 * 1. Fit on entering the view.
 * 2. Fit after "Collapse all".
 * 3. Fit after an explicit "Fit".
 * 4. **Never** fit after expanding one group.
 * 5. **Never** fit after collapsing one group.
 * 6. "Locate" pans and zooms to the target's group region.
 * 7. The test filter never moves the camera.
 *
 * The overview keeps its own camera; the flat views' camera is not touched.
 *
 * Rules 4, 5 and 7 also depend on the renderer: Sigma normalises graph
 * coordinates to the extent of the nodes it holds, so a cut with different
 * elements would move everything on screen without the camera moving. The
 * renderer pins that normalisation to the tree's `extent` (`setCustomBBox`),
 * so a cut change leaves every pixel where it was. `bboxFor` is that box.
 */

import { frameFor, type Frame } from "../readability";
import type { OverviewScene } from "./build";
import type { Region } from "./types";

/** Why the cut on screen changed. */
export type CutChange = "enter" | "collapse-all" | "expand" | "collapse" | "test-filter" | "locate";

/** Which cut changes fit the camera. Everything else leaves it alone. */
export const FITS_ON_CHANGE: Readonly<Record<CutChange, boolean>> = {
  enter: true,
  "collapse-all": true,
  expand: false,
  collapse: false,
  "test-filter": false,
  // R-9: Locate opens the target's ancestors without fitting; the view then
  // frames the target itself (`OverviewHandle.locate`, rule 6).
  locate: false,
};

/** The part of a renderer the camera needs. Sigma provides it; tests fake it. */
export interface CameraSurface {
  /** Overview (graph) coordinates to Sigma's framed space. */
  graphToFramed(point: { x: number; y: number }): { x: number; y: number };
  /** How much framed space the viewport shows at ratio 1. */
  visibleAtRatioOne(): { width: number; height: number };
  /** Moves the camera, animated when `duration` > 0. */
  moveTo(frame: Frame, duration: number): void;
  /** The viewport's size in CSS pixels, for a margin in pixels (R-10.1). */
  viewport?(): { width: number; height: number };
}

/**
 * R-10.1: the least room, in CSS pixels, a fit or Locate leaves between what
 * it frames and the viewport's edge, so a disc's outline (and its title just
 * outside a small disc) is never cut by the edge however small the map is.
 */
export const FRAME_MARGIN_PX = 28;

export interface CameraOptions {
  /** Animation length for fit and locate, in ms. 0 jumps. */
  duration?: number;
  /** Room around what is framed, as a multiple of its extent. */
  padding?: number;
}

/** Sigma's fixed bounding box for a tree: the R-5 extent on both axes. */
export function bboxFor(extent: number): { x: [number, number]; y: [number, number] } {
  return { x: [-extent, extent], y: [-extent, extent] };
}

/** The four extreme points of a disc, so a frame contains the whole circle. */
function discPoints(region: Region): { x: number; y: number }[] {
  return [
    { x: region.x - region.r, y: region.y },
    { x: region.x + region.r, y: region.y },
    { x: region.x, y: region.y - region.r },
    { x: region.x, y: region.y + region.r },
  ];
}

/**
 * Everything a fit must show: every disc drawn (each group element's and,
 * R-10.1, each container's: R-10 framed only the elements, so the outer
 * rings were cut by the edge) and each symbol.
 */
export function fitPoints(scene: OverviewScene): { x: number; y: number }[] {
  const points: { x: number; y: number }[] = [];
  for (const disc of scene.discs) {
    points.push(...discPoints(disc.group.region));
  }
  scene.graph.forEachNode((_key, attributes) => {
    if (attributes.element === "symbol") {
      points.push({ x: attributes.x, y: attributes.y });
    }
  });
  return points;
}

type Point = { x: number; y: number };
type CameraState = { x: number; y: number; ratio: number; angle: number };

/** The part of a Sigma instance the camera surface uses (structural: this module does not load Sigma). */
export interface SurfaceSigma {
  graphToViewport(point: Point, override?: { cameraState?: CameraState }): Point;
  viewportToFramedGraph(point: Point, override?: { cameraState?: CameraState }): Point;
  getDimensions(): { width: number; height: number };
  getCamera(): { setState(state: Frame): unknown; animate(state: Frame, options: { duration: number }): Promise<void> };
}

/** A fixed camera: framed coordinates do not depend on where the camera is. */
const UNIT_CAMERA: CameraState = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };

/**
 * The camera surface over a Sigma instance. Both conversions are given the
 * same fixed camera. Without one, Sigma's `graphToViewport` uses the matrix
 * of its last render while `viewportToFramedGraph` uses the live camera, so a
 * frame asked for after the camera moved and before the next render was
 * wrong: a Locate right after a new renderer restored the saved camera (R-9).
 */
export function sigmaSurface(sigma: SurfaceSigma): CameraSurface {
  return {
    graphToFramed: (point) =>
      sigma.viewportToFramedGraph(sigma.graphToViewport(point, { cameraState: UNIT_CAMERA }), { cameraState: UNIT_CAMERA }),
    visibleAtRatioOne: () => {
      const { width, height } = sigma.getDimensions();
      const a = sigma.viewportToFramedGraph({ x: 0, y: 0 }, { cameraState: UNIT_CAMERA });
      const b = sigma.viewportToFramedGraph({ x: width, y: height }, { cameraState: UNIT_CAMERA });
      return { width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
    },
    moveTo: (frame, duration) => {
      if (duration <= 0) {
        sigma.getCamera().setState(frame);
      } else {
        void sigma.getCamera().animate(frame, { duration });
      }
    },
    viewport: () => sigma.getDimensions(),
  };
}

/** The camera controller. One per overview view. */
export class OverviewCamera {
  private readonly surface: CameraSurface;
  private readonly duration: number;
  private readonly padding: number;

  constructor(surface: CameraSurface, options: CameraOptions = {}) {
    this.surface = surface;
    this.duration = options.duration ?? 300;
    this.padding = options.padding ?? 1.15;
  }

  /**
   * Applies the rules for a new cut. Returns the frame moved to, or `null`
   * when the camera was (correctly) left alone.
   */
  cutChanged(change: CutChange, scene: OverviewScene): Frame | null {
    return FITS_ON_CHANGE[change] ? this.frame(fitPoints(scene), 0.02, change === "enter" ? 0 : this.duration) : null;
  }

  /** An explicit "Fit" (rule 3). */
  fit(scene: OverviewScene): Frame | null {
    return this.frame(fitPoints(scene), 0.02, this.duration);
  }

  /** "Locate": pans and zooms to a group region (rule 6). */
  locate(region: Region): Frame | null {
    return this.frame(discPoints(region), 0.02, this.duration);
  }

  private frame(points: { x: number; y: number }[], minRatio: number, duration: number): Frame | null {
    const framed = points.map((p) => this.surface.graphToFramed(p));
    // At least FRAME_MARGIN_PX on every side, whatever the viewport's size.
    const view = this.surface.viewport?.();
    const margin = (side: number) => (side > 4 * FRAME_MARGIN_PX ? side / (side - 2 * FRAME_MARGIN_PX) : 2);
    const padding = view === undefined ? this.padding : Math.max(this.padding, margin(view.width), margin(view.height));
    const frame = frameFor(framed, this.surface.visibleAtRatioOne(), {
      padding,
      minRatio,
      maxRatio: 2,
    });
    if (frame !== null) {
      this.surface.moveTo(frame, duration);
    }
    return frame;
  }
}
