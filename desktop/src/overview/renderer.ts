/**
 * The overview renderer: one Sigma instance, three overlay layers, one camera.
 *
 * Imperative, so the React component (`OverviewView`) and the B4 benchmark
 * drive exactly the same code. Separate from `GraphView` by design (13.1
 * §5.3): it has its own Sigma, lifecycle and camera, and shares only Sigma's
 * settings and the colour helpers. The desktop's `App.tsx` does not import it.
 *
 * - **One Sigma per tree.** A new cut replaces the graph (`setGraph`); Sigma is
 *   never rebuilt for a cut and no coordinate is recomputed.
 * - **A fixed bounding box.** Sigma normalises graph coordinates to the box
 *   of the nodes it holds unless given one. The renderer gives it the tree's
 *   extent (`setCustomBBox`), so changing the cut moves nothing on screen.
 * - **The camera rules** are `camera.ts`'s: fit on `enter` and `collapse-all`
 *   and on `fit()`, and nowhere else; `locate()` frames a group region.
 * - **Overlays.** Discs, relationships and annotations are drawn after every
 *   Sigma render on layers Sigma creates and stacks. Discs and relationships
 *   are drawn with WebGL (`overlayGL.ts`) where it can be set up and checked,
 *   otherwise on 2D canvases by `draw.ts`. Annotation text is always a 2D
 *   canvas; the count badges are stamped from the badge atlas with WebGL on
 *   a canvas just above it, or on it. `backend.ts` decides, and describes
 *   the fallback.
 */

import Sigma from "sigma";
import { LayoutMemo, type LayoutTiming } from "./layoutMemo";

import { SIGMA_SETTINGS } from "../sigmaSettings";
import {
  buildOverview,
  locateRegion,
  MARK_COLORS,
  SYMBOL_SIZE,
  TreeIndex,
  withMarks,
  type BuildOptions,
  type OverviewMarks,
  type OverviewNodeAttributes,
  type OverviewScene,
} from "./build";
import { bboxFor, OverviewCamera, sigmaSurface, type CameraSurface, type CutChange } from "./camera";
import {
  drawDisclosure,
  drawDiscs,
  drawHover,
  drawPreview,
  drawRelationships,
  layoutAnnotations,
  memoisedProjection,
  badgeAt,
  paintAnnotations,
  pickAt,
  relationshipCurves,
  stampBadges,
  TextCache,
  BadgeAtlas,
  type BadgeSlot,
  type Context2D,
  type Curve,
  type DrawStats,
  type Hit,
  type Projection,
  symbolPixels,
  type AnnotationLayout,
  type AnnotationStats,
  type GroupIdentity,
  type IdentifyMode,
  type OverviewSelection,
} from "./draw";
import { attachGL, selectBackends, type Attached, type BackendFailure, type GLLayer, type OverlayBackend } from "./backend";
import { DrawChecks, type CheckStats } from "./drawCheck";
import type { OverlayGL } from "./overlayGL";
import type { CutResult, Endpoint, OverviewTree } from "./types";

/** The Sigma instance the overview drives. */
export type OverviewSigma = Sigma<OverviewNodeAttributes>;

/** What R-8 (and the benchmark) can do with a mounted overview. */
export interface OverviewHandle {
  /** An explicit "Fit" (camera rule 3). */
  fit(): void;
  /** Frames the target's group region (rule 6). False when it cannot be found. */
  locate(target: Endpoint): boolean;
  /** The camera state. */
  cameraState(): { x: number; y: number; ratio: number; angle: number };
  /**
   * Puts the camera back where `cameraState()` said it was (R-8: returning
   * to the view). Moves the camera only, never an element.
   */
  restoreCamera(state: { x: number; y: number; ratio: number; angle: number }): void;
  /** One step of zoom about the centre, as the Explorer's zoom buttons do (R-8). */
  zoom(direction: "in" | "out"): void;
  /** The scene currently drawn. */
  scene(): OverviewScene | null;
  /**
   * R-9: shows a TRACE or BLAST result (null clears it). Rings and counts
   * groups, highlights symbols; moves nothing and keeps the camera. Kept
   * across cuts: each new cut shows the same marks on what it draws.
   */
  setMarks(marks: OverviewMarks | null): void;
  /**
   * R-10.1: rings the selected group, symbol or relationship (null clears
   * it) and always names it. A Locate selects its target, so the located
   * element is ringed too. Moves nothing and keeps the camera.
   */
  setSelection(selection: OverviewSelection | null): void;
  /** R-10.1: what the last frame named and left out (and disclosed). */
  annotationStats(): AnnotationStats | null;
  /**
   * R-10.2: how each group on screen is identified in the last frame (title,
   * leader line, number, selection, or none), with its number.
   */
  identification(): MapIdentification | null;
  /**
   * R-10.2: rings a group lightly while its map-key entry is pointed at or
   * focused (null clears it). Not a selection; moves nothing.
   */
  setPreview(group: string | null): void;
  /** The Sigma instance, for measurement only. */
  renderer(): OverviewSigma;
}

export type { AnnotationStats, GroupIdentity, IdentifyMode, OverviewSelection } from "./draw";

/**
 * R-10.2: the map key's content. Every group drawn on screen, how the map
 * identifies it, and its number in the cut (`groupNumbers`); `numbered` and
 * `unmarked` are the ones the key must name, in number order.
 */
export interface MapIdentification {
  groups: readonly GroupIdentity[];
  numbered: readonly GroupIdentity[];
  unmarked: readonly GroupIdentity[];
}

export type { LayoutTiming } from "./layoutMemo";

export interface RendererOptions extends BuildOptions {
  /** Camera animation length in ms; 0 jumps. */
  cameraDuration?: number;
  onHover?: (hit: Hit | null) => void;
  onSelect?: (hit: Hit | null) => void;
  /**
   * Measurement only (B4): `false` leaves the overlay layers empty, so the
   * cost of Sigma alone can be told apart from the overlay's. Default `true`.
   */
  drawOverlays?: boolean;
  /**
   * Measurement only (B4 attribution): which overlay layers to draw. The
   * others are left empty. Default all three.
   */
  layers?: readonly OverlayLayer[];
  /** After each overlay draw, with how long the three layers took. */
  onDraw?: (stats: DrawStats & { overlayMs: number }) => void;
  /**
   * How discs, relationships and count badges are drawn (`backend.ts`).
   * `webgl` (the default) draws all three with WebGL2, layer by layer
   * falling back to a 2D canvas where WebGL cannot be set up, fails a draw
   * (found off the frame, after the draw's fence signals: `drawCheck.ts`)
   * or loses its context. Annotation text is always a 2D canvas.
   */
  overlayBackend?: OverlayBackend;
  /**
   * Stamp count badges from an atlas (`BadgeAtlas`, the default) or draw
   * each directly; `false` exists for the R-7.1 comparison only.
   */
  badgeAtlas?: boolean;
  /**
   * R-10.2: how groups without room for a nearby title are identified.
   * `hybrid` (the default) is the product's; `leaders`, `markers` and `none`
   * exist for the R-10.2 prototype comparison only.
   */
  identify?: IdentifyMode;
  /** R-10.2: after a frame whose group identification differs from the last one's. */
  onIdentify?: (identification: MapIdentification) => void;
}

export type { BackendFailure, OverlayBackend } from "./backend";

/** A layer's WebGL surface: its own canvas in Sigma's stack, and the drawing on it. */
interface GLSurface {
  readonly id: string;
  readonly canvas: HTMLCanvasElement;
  readonly gl: OverlayGL;
  readonly lost: (event: Event) => void;
}

type GLIndex = 0 | 1 | 2;
const GL_INDEX: Record<GLLayer, GLIndex> = { discs: 0, relationships: 1, badges: 2 };
const GL_LAYERS: readonly GLLayer[] = ["discs", "relationships", "badges"];

const LAYERS = ["ov-discs", "ov-relationships", "ov-annotations"] as const;

/** The three overlay layers, bottom to top. */
export type OverlayLayer = "discs" | "relationships" | "annotations";

/** The camera surface over a Sigma instance (see `sigmaSurface`). */
function surfaceOf(sigma: OverviewSigma): CameraSurface {
  return sigmaSurface(sigma);
}

function projectionOf(sigma: OverviewSigma, symbolRadiusOf?: (attributes: OverviewNodeAttributes) => number): Projection {
  return {
    toViewport: (point) => sigma.graphToViewport(point),
    scale: sigma.getGraphToViewportRatio(),
    symbolRadius: sigma.scaleSize(SYMBOL_SIZE),
    ...(symbolRadiusOf === undefined ? {} : { symbolRadiusOf }),
  };
}

/**
 * R-10.1: the overview's own Sigma settings on top of the shared ones.
 * Symbol sizes do not grow when zooming in (Sigma's default grows them with
 * the square root of the zoom, so a packed cluster stayed a solid mass at any
 * zoom, R-10 B8); the renderer sizes each symbol by how closely it is packed
 * (`symbolPixels`). Symbol names are laid out with the group titles and
 * counts, so that none overlaps another (`layoutAnnotations`), not by
 * Sigma's label grid; Sigma still names the symbol under the pointer.
 */
export const OVERVIEW_SIGMA_SETTINGS = {
  zoomToSizeRatioFunction: () => 1,
  renderLabels: false,
} as const;

/** The size scale is updated (and symbols resized) when the zoom has changed by more than this factor. */
const RESIZE_STEP = 1.12;
/**
 * R-10.2 performance: the camera has rested once it has not changed for this
 * long; the annotations are then laid out in full (numbers off the rim on a
 * line, leader titles). While it moves, a reduced layout keeps each frame as
 * cheap as R-10.1's (`AnnotationExtras.moving`).
 */
export const MOTION_REST_MS = 150;

function emptyCut(tree: OverviewTree): CutResult {
  return {
    analysis: tree.analysis,
    expanded: [],
    expandAll: false,
    tests: "include",
    elements: [],
    contexts: [],
    aggregates: [],
    hiddenRelationships: [],
    summary: { perKind: [], internal: [] },
  };
}

/** R-10.2: the numbers drawn on the map in this layout (the map key's numbered entries), by group. */
const SHOWN_NUMBERS = new WeakMap<AnnotationLayout, ReadonlyMap<string, number>>();
function shownNumbers(layout: AnnotationLayout): ReadonlyMap<string, number> {
  let shown = SHOWN_NUMBERS.get(layout);
  if (shown === undefined) {
    shown = new Map(layout.identities.filter((i) => i.how === "marker").map((i) => [i.id, i.number]));
    SHOWN_NUMBERS.set(layout, shown);
  }
  return shown;
}

export class OverviewRenderer implements OverviewHandle {
  readonly index: TreeIndex;
  private readonly sigma: OverviewSigma;
  private readonly camera: OverviewCamera;
  private readonly options: RendererOptions;
  /** The three 2D canvases, bottom to top; a layer drawn with WebGL hides its own. */
  private readonly layers: HTMLCanvasElement[];
  /**
   * The WebGL surfaces, where used: discs and relationships (each in place
   * of its layer's 2D canvas) and badges (above the annotations' 2D canvas).
   */
  private readonly gl: [GLSurface | null, GLSurface | null, GLSurface | null] = [null, null, null];
  private readonly failures: BackendFailure[] = [];
  /**
   * R-10.1: each WebGL layer's drawing is checked for errors after its
   * fence signals, off the frame, never on the scene-change path
   * (`drawCheck.ts`). A layer that fails a check falls back and the map is
   * drawn again.
   */
  private readonly checks = new DrawChecks<WebGLSync>(3, (index, errors) => {
    this.fallBack(index as GLIndex, "draw", `WebGL error(s) ${errors.map((e) => `0x${e.toString(16)}`).join(", ")} found by the check after a draw`);
    this.sigma.refresh();
  });
  private readonly textCache = new TextCache();
  private badgeAtlas: BadgeAtlas | null;
  private current: OverviewScene | null = null;
  /** The scene as built, before marks (R-9). */
  private built: OverviewScene | null = null;
  private marks: OverviewMarks | null = null;
  private selection: OverviewSelection | null = null;
  private layout: AnnotationLayout | null = null;
  /** R-10.2: the serial of the scene drawn (a new cut or new marks), part of the layout's key (see `LayoutMemo`). */
  private sceneSerial = 0;
  private readonly memo = new LayoutMemo<AnnotationLayout>();
  private identitySignature = "";
  private identity: MapIdentification | null = null;
  private hover: { hit: Hit; at: { x: number; y: number } } | null = null;
  /** R-10.2 performance: the camera of the last layout, and the timer that lays out in full once it rests. */
  private lastCamera: { x: number; y: number; ratio: number; angle: number } | null = null;
  private restTimer: ReturnType<typeof setTimeout> | null = null;
  private preview: string | null = null;
  /** Pixels per overview unit the symbol sizes were computed for (R-10.1). */
  private sizingScale = 1;
  private resizeFrame: number | null = null;
  private readonly detach: () => void;

  constructor(container: HTMLElement, tree: OverviewTree | TreeIndex, options: RendererOptions = {}) {
    this.index = tree instanceof TreeIndex ? tree : new TreeIndex(tree);
    this.options = options;
    this.sigma = new Sigma<OverviewNodeAttributes>(buildOverview(this.index, emptyCut(this.index.tree)).graph, container, {
      ...SIGMA_SETTINGS,
      ...OVERVIEW_SIGMA_SETTINGS,
      allowInvalidContainer: true,
      // R-9: result symbols are drawn in the query's colour, at render time,
      // so marking and unmarking never touch the graph. R-10.1: so is each
      // symbol's size.
      nodeReducer: (_key, data) => this.markSymbol(data),
    });
    this.sigma.setCustomBBox(bboxFor(this.index.tree.extent));
    this.layers = [
      this.sigma.createCanvas(LAYERS[0], { beforeLayer: "edges" }),
      this.sigma.createCanvas(LAYERS[1], { afterLayer: "edges" }),
      this.sigma.createCanvas(LAYERS[2], { afterLayer: "labels" }),
    ];
    // Badges are stamped from the atlas: without one there is nothing for WebGL to stamp.
    const without: GLLayer[] = options.badgeAtlas === false ? ["badges"] : [];
    const selected = selectBackends(options.overlayBackend ?? "webgl", (layer) => this.attach(layer), without);
    this.gl[0] = selected.gl.discs;
    this.gl[1] = selected.gl.relationships;
    this.gl[2] = selected.gl.badges;
    for (const failure of selected.failures) this.report(failure);
    this.gl.forEach((surface, i) => {
      if (surface !== null) this.checks.attach(i, surface.gl);
    });
    this.badgeAtlas = options.badgeAtlas === false ? null : new BadgeAtlas();
    this.sigma.resize(true);
    this.camera = new OverviewCamera(surfaceOf(this.sigma), { duration: options.cameraDuration ?? 300 });

    const draw = () => this.draw();
    this.sigma.on("afterRender", draw);
    // Pointer events come from Sigma's mouse captor, not the DOM: its
    // coordinates are already relative to the stage, and its "click" is not
    // emitted at the end of a drag, so panning the camera never selects (or,
    // in a caller that expands on click, expands) whatever the pan ends over.
    // R-10.2: a count badge or pip picks the relationship it counts; anything else as before.
    const pointer = (coords: { x: number; y: number }) =>
      this.current === null
        ? null
        : ((this.layout === null ? null : badgeAt(this.current, this.layout.badges, coords)) ??
          pickAt(this.current, projectionOf(this.sigma, this.symbolRadiusOf), { x: coords.x, y: coords.y }));
    const captor = this.sigma.getMouseCaptor();
    const move = (coords: { x: number; y: number }) => {
      const hit = pointer(coords);
      this.hovered(hit, coords);
      this.options.onHover?.(hit);
    };
    const leave = () => {
      this.hovered(null, null);
      this.options.onHover?.(null);
    };
    const click = (coords: { x: number; y: number }) => this.options.onSelect?.(pointer(coords));
    captor.on("mousemove", move);
    captor.on("mouseleave", leave);
    captor.on("click", click);
    this.detach = () => {
      if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = null;
      if (this.restTimer !== null) clearTimeout(this.restTimer);
      this.restTimer = null;
      this.sigma.off("afterRender", draw);
      captor.off("mousemove", move);
      captor.off("mouseleave", leave);
      captor.off("click", click);
    };
  }

  /**
   * Shows `cut`. `change` says why, and decides whether the camera fits.
   * Returns the scene, with its diagnostics.
   */
  setCut(cut: CutResult, change: CutChange): OverviewScene {
    const built = buildOverview(this.index, cut, { symbolLabel: this.options.symbolLabel });
    this.built = built;
    const scene = withMarks(built, this.marks);
    this.current = scene;
    this.sceneSerial += 1;
    this.hover = null;
    this.textCache.clear();
    this.badgeAtlas?.clear();
    this.checks.sceneChanged();
    this.sigma.setGraph(scene.graph);
    this.camera.cutChanged(change, scene);
    // Symbol sizes for where the camera is (or, after a fit, is going).
    this.sizingScale = this.sigma.getGraphToViewportRatio() || this.sizingScale;
    this.sigma.refresh();
    return scene;
  }

  fit(): void {
    if (this.current !== null) this.camera.fit(this.current);
  }

  setMarks(marks: OverviewMarks | null): void {
    if (marks === this.marks) return;
    this.marks = marks;
    if (this.built === null) return;
    // A new scene object: the text cache and the WebGL disc buffer key on it.
    this.current = withMarks(this.built, marks);
    this.sceneSerial += 1;
    this.textCache.clear();
    this.checks.sceneChanged();
    this.sigma.refresh();
  }

  private markSymbol(data: OverviewNodeAttributes): Partial<OverviewNodeAttributes> & { forceLabel?: boolean } {
    if (data.element !== "symbol") return data;
    const size = this.symbolRadiusOf(data);
    const marks = this.marks;
    if (marks === null || data.nodeId === undefined) return size === data.size ? data : { ...data, size };
    if (data.nodeId === marks.origin) return { ...data, color: MARK_COLORS.origin, size, zIndex: 4, forceLabel: true };
    if (marks.symbols.has(data.nodeId)) return { ...data, color: MARK_COLORS[marks.kind], size, zIndex: 3 };
    return size === data.size ? data : { ...data, size };
  }

  /**
   * A symbol's drawn radius: by its packing at the current zoom (R-10.1),
   * larger for a TRACE or BLAST result (R-9) so results stand out.
   */
  private readonly symbolRadiusOf = (data: OverviewNodeAttributes): number => {
    const base = symbolPixels(data.spacing, this.sizingScale);
    const marks = this.marks;
    if (marks === null || data.nodeId === undefined) return base;
    if (data.nodeId === marks.origin) return Math.max(base * 2, SYMBOL_SIZE);
    if (marks.symbols.has(data.nodeId)) return Math.max(base * 1.75, SYMBOL_SIZE * 0.75);
    return base;
  };

  setSelection(selection: OverviewSelection | null): void {
    const same =
      selection === this.selection ||
      (selection !== null && this.selection !== null && selection.type === this.selection.type && selection.id === this.selection.id);
    if (same) return;
    this.selection = selection;
    this.sigma.scheduleRender();
  }

  annotationStats(): AnnotationStats | null {
    return this.layout === null ? null : { ...this.layout.stats };
  }

  identification(): MapIdentification | null {
    return this.identity;
  }

  setPreview(group: string | null): void {
    if (group === this.preview) return;
    this.preview = group;
    this.sigma.scheduleRender();
  }

  /** R-10.2: annotation layout time, and frames that reused a layout (measurement). */
  layoutTiming(): Readonly<LayoutTiming> {
    return { ...this.memo.timing };
  }

  /** The element under the pointer changed: name it on the map (drawn over the frame's layout, which is reused). */
  private hovered(hit: Hit | null, at: { x: number; y: number } | null): void {
    const same = (a: Hit | null, b: Hit | null) =>
      a === b ||
      (a !== null &&
        b !== null &&
        a.type === b.type &&
        (a.type === "group" ? a.disc.group.id === (b as typeof a).disc.group.id : a.type === "relationship" ? a.view.edge.id === (b as typeof a).view.edge.id : a.key === (b as typeof a).key));
    const previous = this.hover?.hit ?? null;
    // Symbols are named under the pointer by Sigma itself.
    const shown = hit !== null && hit.type !== "symbol" && at !== null ? { hit, at } : null;
    if (same(previous, shown?.hit ?? null)) {
      if (shown !== null) this.hover = shown;
      return;
    }
    this.hover = shown;
    this.sigma.scheduleRender();
  }

  /**
   * After a frame: if the zoom has moved on since the symbol sizes were
   * computed, recompute them (a Sigma refresh runs the reducer again) on the
   * next frame. A refresh is not a camera move and does not change the cut.
   */
  private resizeIfZoomed(scale: number): void {
    if (!(scale > 0) || this.resizeFrame !== null) return;
    const change = scale / this.sizingScale;
    if (change < RESIZE_STEP && change > 1 / RESIZE_STEP) return;
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = null;
      this.sizingScale = scale;
      this.sigma.refresh();
    });
  }

  locate(target: Endpoint): boolean {
    const region = this.current === null ? null : locateRegion(this.index, this.current, target);
    if (region === null) return false;
    this.camera.locate(region);
    return true;
  }

  cameraState(): { x: number; y: number; ratio: number; angle: number } {
    return this.sigma.getCamera().getState();
  }

  restoreCamera(state: { x: number; y: number; ratio: number; angle: number }): void {
    this.sigma.getCamera().setState(state);
  }

  zoom(direction: "in" | "out"): void {
    const camera = this.sigma.getCamera();
    void (direction === "in" ? camera.animatedZoom({ duration: 200 }) : camera.animatedUnzoom({ duration: 200 }));
  }

  scene(): OverviewScene | null {
    return this.current;
  }

  renderer(): OverviewSigma {
    return this.sigma;
  }

  /** Where an overview point is on screen now; for tests and validation. */
  toViewport(point: { x: number; y: number }): { x: number; y: number } {
    return this.sigma.graphToViewport(point);
  }

  kill(): void {
    this.checks.end();
    this.detach();
    this.gl.forEach((surface, i) => {
      if (surface === null) return;
      // Listener first: disposing loses the context, which would fire it.
      surface.canvas.removeEventListener("webglcontextlost", surface.lost);
      surface.gl.dispose();
      this.gl[i] = null;
    });
    this.sigma.kill();
    this.current = null;
    this.built = null;
    this.layout = null;
    this.memo.clear();
    this.identity = null;
    this.hover = null;
    this.textCache.clear();
    this.badgeAtlas = null;
  }

  /** The badge atlas's contents (R-7.1 measurement); null without one. */
  badgeAtlasUsage(): { badges: number; full: number } | null {
    return this.badgeAtlas?.usage() ?? null;
  }

  /** Which backend draws the discs, the relationships and the count badges now. */
  backend(): Record<GLLayer, "webgl" | "canvas"> {
    const of = (i: GLIndex) => (this.gl[i] === null ? "canvas" : "webgl");
    return { discs: of(0), relationships: of(1), badges: of(2) };
  }

  /** What the deferred WebGL checks have done (R-10.1 measurement). */
  drawChecks(): Readonly<CheckStats> {
    return { ...this.checks.stats };
  }

  /** Every WebGL failure so far, with its layer, stage and the driver's log. */
  backendFailures(): readonly BackendFailure[] {
    return [...this.failures];
  }

  /**
   * Sets up WebGL on a canvas of its own, placed just above the layer's 2D
   * canvas, and hides the 2D canvas (of discs and relationships; the
   * annotations' keeps the text) only once that succeeded. On failure the
   * WebGL canvas is removed from Sigma's stack; the 2D canvas is untouched.
   */
  private attach(layer: GLLayer): Attached<GLSurface> {
    const index = GL_INDEX[layer];
    const id = `${LAYERS[index]}-gl`;
    const canvas = this.sigma.createCanvas(id, { afterLayer: LAYERS[index] });
    const attached = attachGL(canvas, layer);
    if ("failure" in attached) {
      this.sigma.killLayer(id);
      return attached;
    }
    const lost = () => {
      this.fallBack(index, "context-lost", "the WebGL context was lost");
      this.sigma.refresh();
    };
    canvas.addEventListener("webglcontextlost", lost);
    if (index !== 2) (this.layers[index] as HTMLCanvasElement).style.display = "none";
    return { ok: { id, canvas, gl: attached.ok, lost } };
  }

  /** Draws `index`'s layer on its 2D canvas from now on, and says why. */
  private fallBack(index: GLIndex, stage: BackendFailure["stage"], message: string): void {
    const surface = this.gl[index];
    if (surface === null) return;
    this.gl[index] = null;
    this.checks.detach(index);
    surface.canvas.removeEventListener("webglcontextlost", surface.lost);
    if (stage !== "context-lost") surface.gl.dispose();
    this.sigma.killLayer(surface.id);
    (this.layers[index] as HTMLCanvasElement).style.display = "";
    this.report({ layer: GL_LAYERS[index] as GLLayer, stage, message });
  }

  private report(failure: BackendFailure): void {
    this.failures.push(failure);
    // Not hidden: the layer still draws, on its 2D canvas, but the reason is kept and logged.
    console.warn(`Overview: ${failure.layer} drawn on a 2D canvas: WebGL ${failure.stage}: ${failure.message}`);
  }

  /**
   * Draws layer `index` with WebGL. Nothing here waits for the GPU: the
   * draw's errors are read later, once its fence has signalled
   * (`DrawChecks`). A draw that throws falls the layer back at once, so it
   * is drawn on its 2D canvas in this same frame. True when drawn with WebGL.
   */
  private drawGL(index: GLIndex, draw: (surface: GLSurface) => void): boolean {
    const surface = this.gl[index];
    if (surface === null) return false;
    if (surface.gl.gl.isContextLost()) {
      // The context-lost event will say so; draw in 2D now rather than nothing.
      this.fallBack(index, "context-lost", "the WebGL context was lost");
      return false;
    }
    try {
      draw(surface);
    } catch (e) {
      this.fallBack(index, "draw", `the WebGL draw threw: ${String(e)}`);
      return false;
    }
    this.checks.drawn(index);
    return true;
  }

  /** Sizes a canvas's backing store for the device-pixel ratio. */
  private sizeCanvas(canvas: HTMLCanvasElement | undefined, size: { width: number; height: number }, ratio: number): HTMLCanvasElement | null {
    if (canvas === undefined) return null;
    const width = Math.round(size.width * ratio);
    const height = Math.round(size.height * ratio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return canvas;
  }

  /** A layer's 2D canvas, sized, with the CSS-pixel transform. */
  private prepare(index: number, size: { width: number; height: number }, ratio: number): Context2D | null {
    const canvas = this.sizeCanvas(this.layers[index], size, ratio);
    const cpu = this.options.overlayBackend === "canvas-cpu";
    const context = canvas?.getContext("2d", cpu ? { willReadFrequently: true } : undefined);
    if (context === null || context === undefined) return null;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    return context as unknown as Context2D;
  }

  private draw(): void {
    const scene = this.current;
    if (scene === null || this.options.drawOverlays === false) return;
    const started = performance.now();
    const size = this.sigma.getDimensions();
    const ratio = window.devicePixelRatio || 1;
    const base = projectionOf(this.sigma, this.symbolRadiusOf);
    this.resizeIfZoomed(base.scale);
    const projection = memoisedProjection(base);
    const layers = this.options.layers;
    const on = (layer: OverlayLayer) => layers === undefined || layers.includes(layer);
    const badgesGL = this.gl[2];
    let stats: DrawStats = { aggregates: 0, direct: 0 };
    // Computed once, for the relationships and their count badges.
    const curves: Curve[] = on("relationships") || on("annotations") ? relationshipCurves(scene, projection) : [];
    if (on("discs")) {
      const gl = this.drawGL(0, (s) => {
        this.sizeCanvas(s.canvas, size, ratio);
        s.gl.drawDiscs(scene, projection, size, ratio);
      });
      // A layer without WebGL (or whose WebGL draw threw) is drawn on its 2D canvas.
      if (!gl) {
        const discs = this.prepare(0, size, ratio);
        if (discs !== null) drawDiscs(discs, scene, projection, size);
      }
    }
    if (on("relationships")) {
      const gl = this.drawGL(1, (s) => {
        this.sizeCanvas(s.canvas, size, ratio);
        stats = s.gl.drawRelationships(scene, curves, ratio);
      });
      if (!gl) {
        const lines = this.prepare(1, size, ratio);
        if (lines !== null) stats = drawRelationships(lines, scene, projection, size, curves);
      }
    }
    if (on("annotations")) {
      const notes = this.prepare(2, size, ratio);
      if (notes !== null) {
        const atlas = this.badgeAtlas ?? undefined;
        const layout = this.annotationLayout(notes, scene, projection, size, ratio, curves);
        paintAnnotations(notes, layout, size);
        drawDisclosure(notes, layout, size, this.textCache);
        if (badgesGL === null || atlas === undefined) {
          stampBadges(notes, layout.badges, atlas, ratio);
        } else {
          const badges = layout.badges;
          const slots = badges.map((b) => atlas.slot(b.text, b.color, b.width, ratio, b.shape));
          // Every badge stamped with WebGL, or (when the atlas lacks one) every
          // badge on the 2D canvas, so that badges keep their paint order.
          const all = slots.every((slot) => slot !== null);
          const gl = this.drawGL(2, (s) => {
            this.sizeCanvas(s.canvas, size, ratio);
            s.gl.drawBadges(all ? (atlas.image() as TexImageSource | null) : null, atlas.version(), badges, slots as BadgeSlot[], ratio);
          });
          if (!all || !gl) stampBadges(notes, badges, atlas, ratio);
        }
        // R-10.2: on top of everything, the map-key entry pointed at, and the name of what is under the pointer.
        if (this.preview !== null) drawPreview(notes, scene, projection, this.preview);
        // Only a number drawn on the map (and so in the map key) is named: a group shown by its title or too
        // crowded to number gets no number here either (R-10.2 visual correction).
        if (this.hover !== null) drawHover(notes, this.hover.hit, this.hover.at, size, this.textCache, shownNumbers(layout));
      }
    }
    this.options.onDraw?.({ ...stats, overlayMs: performance.now() - started });
  }

  /**
   * The frame's annotation layout: the last one when nothing it depends on
   * has changed (`LayoutMemo`, which lists what that is), otherwise laid out again, timed, and its group
   * identification passed on when it differs from the last.
   */
  private annotationLayout(
    ctx: Context2D,
    scene: OverviewScene,
    projection: Projection,
    size: { width: number; height: number },
    ratio: number,
    curves: Curve[],
  ): AnnotationLayout {
    const camera = this.sigma.getCamera().getState();
    // R-10.2 performance: while the camera moves (it differs from the last frame's, or did less than
    // MOTION_REST_MS ago), a reduced layout; once it rests, one more frame with the full layout.
    const last = this.lastCamera;
    const moved = last !== null && (last.x !== camera.x || last.y !== camera.y || last.ratio !== camera.ratio || last.angle !== camera.angle);
    this.lastCamera = { x: camera.x, y: camera.y, ratio: camera.ratio, angle: camera.angle };
    if (moved) {
      if (this.restTimer !== null) clearTimeout(this.restTimer);
      this.restTimer = setTimeout(() => {
        this.restTimer = null;
        this.sigma.scheduleRefresh();
      }, MOTION_REST_MS);
    }
    const moving = this.restTimer !== null;
    const selection = this.selection === null ? "" : `${this.selection.type}:${String(this.selection.id)}`;
    const identify = this.options.identify ?? "hybrid";
    const forced = this.marks?.origin ?? null;
    const backends = this.gl.map((g) => (g === null ? "c" : "g")).join("");
    const inputs = { scene: this.sceneSerial, camera, width: size.width, height: size.height, pixelRatio: ratio, sizingScale: this.sizingScale, selection, forced, identify, backends, moving };
    const { value: layout, fresh } = this.memo.get(inputs, () =>
      layoutAnnotations(ctx, scene, projection, size, curves, this.textCache, { selection: this.selection, forced, identify, moving }),
    );
    this.layout = layout;
    // The map key follows the full layout only: it does not change while the map moves.
    if (!fresh || moving) return layout;
    const byNumber = (a: GroupIdentity, b: GroupIdentity) => a.number - b.number;
    const numbered = layout.identities.filter((g) => g.how === "marker").sort(byNumber);
    const unmarked = layout.identities.filter((g) => g.how === "unmarked").sort(byNumber);
    const signature = `${this.sceneSerial}|${layout.identities.map((g) => `${g.number}${g.how[0]}`).join(",")}`;
    if (signature !== this.identitySignature) {
      this.identitySignature = signature;
      this.identity = { groups: layout.identities, numbered, unmarked };
      this.options.onIdentify?.(this.identity);
    }
    return layout;
  }
}
