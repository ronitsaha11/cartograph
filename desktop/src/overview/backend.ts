/**
 * Which overlay layers draw with WebGL, and what happens when WebGL cannot
 * (R-7.1).
 *
 * Each of the two WebGL-capable layers (discs, relationships) has two
 * surfaces in Sigma's stack at the same place: a 2D canvas and a WebGL
 * canvas, exactly one of them shown. The annotations layer keeps its 2D
 * canvas for text and may add a WebGL canvas just above it for the count
 * badges (`badges`), stamped from the badge atlas; without it the badges are
 * stamped on the 2D canvas. WebGL is attached to its own canvas and
 * checked (every shader compiled, every program linked, every attribute and
 * uniform the drawing binds active, no WebGL error) before that layer is
 * committed to it. A layer whose WebGL fails, at set-up, in a draw (an
 * exception at once; a WebGL error when the check after the draw finds it,
 * off the frame: `drawCheck.ts`, R-10.1) or by losing its context later,
 * drops its WebGL canvas and shows its 2D canvas, which no WebGL context has
 * touched; the failure is kept, with its stage and the driver's log, for
 * `backendFailures()`.
 *
 * The choice is a pure function of the request and what attaching returns,
 * so it is tested without a GPU; attaching itself needs one and is checked
 * in the browser (R-7.1 report).
 */

import { OverlayGL, OverlayGLError, type GLLayer, type GLStage } from "./overlayGL";

/**
 * How the discs, relationships and count badges are drawn. `webgl` (the
 * default) draws all three with WebGL2; `webgl-relationships` only the
 * relationships; `canvas` none. `canvas-cpu` (2D canvases kept in CPU
 * memory) exists for the R-7.1 comparison only.
 */
export type OverlayBackend = "webgl" | "webgl-relationships" | "canvas" | "canvas-cpu";

export type { GLLayer } from "./overlayGL";

/** Why a layer is drawn on its 2D canvas although WebGL was asked for. */
export interface BackendFailure {
  layer: GLLayer;
  /** Set-up stages, then a failed first draw, then a context lost later. */
  stage: GLStage | "draw" | "context-lost";
  message: string;
}

/** What attaching WebGL to one layer produced. */
export type Attached<T> = { ok: T } | { failure: { stage: GLStage; message: string } };

/** The layers the request asks to draw with WebGL. */
export function webglLayers(requested: OverlayBackend): Record<GLLayer, boolean> {
  return {
    discs: requested === "webgl",
    relationships: requested === "webgl" || requested === "webgl-relationships",
    badges: requested === "webgl",
  };
}

/**
 * Attaches WebGL to each layer the request asks for (relationships, discs,
 * badges) and keeps the failures. A layer that is not asked for, or is in
 * `without`, is never attached; a layer whose attachment fails is `null`
 * (drawn on its 2D canvas). Layers are independent: one failing does not
 * stop another.
 */
export function selectBackends<T>(
  requested: OverlayBackend,
  attach: (layer: GLLayer) => Attached<T>,
  without: readonly GLLayer[] = [],
): { gl: Record<GLLayer, T | null>; failures: BackendFailure[] } {
  const wanted = webglLayers(requested);
  const gl: Record<GLLayer, T | null> = { discs: null, relationships: null, badges: null };
  const failures: BackendFailure[] = [];
  for (const layer of ["relationships", "discs", "badges"] as const) {
    if (!wanted[layer] || without.includes(layer)) continue;
    const attached = attach(layer);
    if ("ok" in attached) gl[layer] = attached.ok;
    else failures.push({ layer, ...attached.failure });
  }
  return { gl, failures };
}

/** The context attributes: no multisampling, since every shape antialiases itself, as a 2D canvas does. */
export const GL_CONTEXT: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  depth: false,
  stencil: false,
};

/**
 * WebGL drawing of `layer` on `canvas`, set up and checked (that layer's
 * programs only), or why not. On failure the context, if one was made, is
 * released; the canvas is then unusable for 2D drawing, which is why it is
 * never a layer's 2D canvas.
 */
export function attachGL(canvas: HTMLCanvasElement, layer: GLLayer): Attached<OverlayGL> {
  let context: WebGL2RenderingContext | null = null;
  try {
    context = canvas.getContext("webgl2", GL_CONTEXT);
  } catch (e) {
    return { failure: { stage: "context", message: `getContext("webgl2") threw: ${String(e)}` } };
  }
  if (context === null) return { failure: { stage: "context", message: "WebGL2 is unavailable" } };
  try {
    return { ok: new OverlayGL(context, layer) };
  } catch (e) {
    context.getExtension("WEBGL_lose_context")?.loseContext();
    if (e instanceof OverlayGLError) return { failure: { stage: e.stage, message: e.message } };
    return { failure: { stage: "resources", message: String(e) } };
  }
}
