/**
 * WebGL2 drawing of the overlay's discs, relationships and count badges (R-7.1).
 *
 * R-7 drew both on 2D canvases. B4 showed that at about 2,000 elements the
 * browser spent 120–340 ms per frame rasterising those canvases in the GPU
 * process (R-7 report §6.4). Here the same shapes are drawn as instanced
 * triangles, so a frame costs one small buffer upload and a few draw calls.
 *
 * Nothing about *what* is drawn is decided here:
 *
 * - A relationship's curve is `relationshipCurve` (draw.ts), computed on the
 *   CPU every frame exactly as the 2D path computes it; the GPU only
 *   tessellates that quadratic curve and strokes it. Its arrowhead is
 *   `arrowheadPoints`. Its colour, width and kind are the scene's.
 * - A disc's colour, opacity, ring width and dash are `discStyle`; its centre
 *   and radius are the projection of its R-5 region; `discVisible` decides
 *   whether it is drawn.
 * - Paint order is `paintOrder`: aggregates, then direct relationships,
 *   batch by batch, as the 2D path paints them.
 * - A count badge is `countBadges`'s, stamped from the same `BadgeAtlas` the
 *   2D path stamps from, at the same snapped device pixels (`badgeOrigin`).
 *
 * Each WebGL context draws one layer and compiles only that layer's
 * programs (`LAYER_PROGRAMS`), so a shader one layer needs cannot stop
 * another layer drawing with WebGL.
 *
 * Aggregates are drawn as the 2D path draws them: every aggregate's full
 * stroke, then every aggregate's middle cut out (`destination-out`, here the
 * premultiplied blend ZERO, ONE_MINUS_SRC_ALPHA), which also cuts out any
 * other aggregate's line underneath, then their arrowheads. What differs,
 * by construction, is antialiasing: computed in the shader (box filter
 * across the stroke, distance to the arrowhead's sides) rather than by Skia.
 */

import type { GroupDisc, OverviewScene, RelationshipView } from "./build";
import type { CheckedSurface, FenceStatus } from "./drawCheck";
import {
  arrowSize,
  badgeOrigin,
  batchKey,
  type BadgeSlot,
  type CountBadge,
  discStyle,
  discVisible,
  paintOrder,
  type Curve,
  type DrawStats,
  type Projection,
} from "./draw";

/** The most segments a relationship's curve is tessellated into. */
export const CURVE_SEGMENTS = 24;
/**
 * How far, in device pixels, the tessellated centre line may stray from the
 * true curve. Each curve gets the fewest segments (at most
 * `CURVE_SEGMENTS`) that keep it this close: a straight line gets one.
 */
export const CURVE_TOLERANCE_PX = 0.1;

/**
 * The segments `CURVE_VERTEX` uses for `curve` at `ratio` device pixels per
 * CSS pixel. A quadratic's chord over a parameter step h strays at most
 * |start − 2·control + end|·h²/4 from it, so n segments are within
 * `CURVE_TOLERANCE_PX` when n ≥ √(bend / (4·tolerance)).
 */
export function curveSegments(curve: Curve, ratio: number): number {
  const bend =
    Math.hypot(curve.start.x - 2 * curve.control.x + curve.end.x, curve.start.y - 2 * curve.control.y + curve.end.y) * ratio;
  return Math.min(CURVE_SEGMENTS, Math.max(1, Math.ceil(Math.sqrt(bend / (4 * CURVE_TOLERANCE_PX)))));
}

/**
 * An arrowhead for drawing with analytic antialiasing: its triangle grown by
 * one device pixel on every side (scaled about its incentre), in device
 * pixels, and each grown corner's signed distance to the three sides of the
 * original triangle (positive inside). Interpolated, the distances give
 * each pixel its coverage, as a 2D canvas would.
 */
export function arrowheadCoverage(
  corners: readonly [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }],
  ratio: number,
): { corners: [number, number][]; distances: [number, number, number][] } {
  const p = corners.map((c) => [c.x * ratio, c.y * ratio] as [number, number]);
  // Side k is opposite corner k.
  const sides = [0, 1, 2].map((k) => {
    const a = p[(k + 1) % 3] as [number, number];
    const b = p[(k + 2) % 3] as [number, number];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let nx = -(b[1] - a[1]) / length;
    let ny = (b[0] - a[0]) / length;
    const o = p[k] as [number, number];
    if ((o[0] - a[0]) * nx + (o[1] - a[1]) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    return { a, nx, ny, length };
  });
  const distance = (x: number, y: number, k: number): number => {
    const s = sides[k] as (typeof sides)[number];
    return (x - s.a[0]) * s.nx + (y - s.a[1]) * s.ny;
  };
  const perimeter = sides.reduce((sum, s) => sum + s.length, 0) || 1;
  // The incentre: corners weighted by their opposite sides.
  const ix = sides.reduce((sum, s, k) => sum + s.length * (p[k] as [number, number])[0], 0) / perimeter;
  const iy = sides.reduce((sum, s, k) => sum + s.length * (p[k] as [number, number])[1], 0) / perimeter;
  const inradius = Math.max(distance(ix, iy, 0), 1e-6);
  const grow = (inradius + 1) / inradius;
  const grown = p.map(([x, y]) => [ix + (x - ix) * grow, iy + (y - iy) * grow] as [number, number]);
  return {
    corners: grown,
    distances: grown.map(([x, y]) => [distance(x, y, 0), distance(x, y, 1), distance(x, y, 2)] as [number, number, number]),
  };
}

/** `#rgb` or `#rrggbb` to linear 0–1 RGB. Anything else is grey. */
export function parseColor(color: string): [number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (hex === undefined) return [0.5, 0.5, 0.5];
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const n = Number.parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// ── Static per-scene data, testable without a GPU ──────────────────────

/** Floats per relationship that do not change with the camera. */
export const RELATIONSHIP_STATIC = 6; // r, g, b, width, aggregate, arrow size
/** Floats per relationship that do: start, control, end. */
export const RELATIONSHIP_DYNAMIC = 6;

export interface PackedRelationships {
  /** Indices into `scene.relationships`, in paint order. */
  order: number[];
  /** How many of `order` are aggregates (they come first). */
  aggregates: number;
  /**
   * The direct relationships' batches (one colour and width each), as
   * [first, count] ranges of `order`: the 2D path draws each batch's lines
   * and then its heads, so a later batch's lines cover an earlier batch's heads.
   */
  directBatches: [number, number][];
  statics: Float32Array;
}

/** Every relationship once, in paint order, with its colour, width and kind. */
export function packRelationships(scene: OverviewScene): PackedRelationships {
  const { aggregates, direct } = paintOrder(scene);
  const order = [...aggregates, ...direct];
  const statics = new Float32Array(order.length * RELATIONSHIP_STATIC);
  order.forEach((index, i) => {
    const view = scene.relationships[index] as RelationshipView;
    const [r, g, b] = parseColor(view.color);
    statics.set([r, g, b, view.width, view.edge.direct ? 0 : 1, arrowSize(view)], i * RELATIONSHIP_STATIC);
  });
  // paintOrder lists each batch's relationships together: a batch is a run of one key.
  const directBatches: [number, number][] = [];
  let key: string | null = null;
  direct.forEach((index, i) => {
    const k = batchKey(scene.relationships[index] as RelationshipView);
    const last = directBatches[directBatches.length - 1];
    if (k === key && last !== undefined) last[1] += 1;
    else directBatches.push([aggregates.length + i, 1]);
    key = k;
  });
  return { order, aggregates: aggregates.length, directBatches, statics };
}

/** Writes the curves of `order` into `out` (start, control, end per relationship). */
export function packCurves(order: readonly number[], curves: readonly Curve[], out: Float32Array): void {
  order.forEach((index, i) => {
    const c = curves[index] as Curve;
    const o = i * RELATIONSHIP_DYNAMIC;
    out[o] = c.start.x;
    out[o + 1] = c.start.y;
    out[o + 2] = c.control.x;
    out[o + 3] = c.control.y;
    out[o + 4] = c.end.x;
    out[o + 5] = c.end.y;
  });
}

/** Floats per disc that do not change with the camera. */
export const DISC_STATIC = 10; // fill r g b a, stroke r g b, line width, dash on, dash off
/** Floats per disc that do: centre and radius in CSS pixels. */
export const DISC_DYNAMIC = 3;

/** Every disc, in scene order (outermost first), with its style. */
export function packDiscs(discs: readonly GroupDisc[]): Float32Array {
  const statics = new Float32Array(discs.length * DISC_STATIC);
  discs.forEach((disc, i) => {
    const style = discStyle(disc);
    const fill = style.fill === null ? [0, 0, 0] : parseColor(style.fill);
    const stroke = parseColor(style.stroke);
    statics.set(
      [
        ...fill,
        style.fill === null ? 0 : style.fillAlpha,
        ...stroke,
        style.lineWidth,
        style.dash?.[0] ?? 0,
        style.dash?.[1] ?? 0,
      ],
      i * DISC_STATIC,
    );
  });
  return statics;
}

// ── Shaders ────────────────────────────────────────────────────────────

const CURVE_VERTEX = `#version 300 es
precision highp float;
in vec2 a_template;     // t along the curve, side (-1 or 1)
in vec2 a_start;
in vec2 a_control;
in vec2 a_end;
in vec3 a_color;
in vec3 a_style;        // width (CSS px), aggregate (0 or 1), arrow size
uniform vec2 u_buffer;  // the drawing buffer, device px
uniform float u_ratio;  // device pixels per CSS pixel (the 2D layers' transform)
uniform float u_cut;    // 1: the middle an aggregate's stroke has cut out (max(1, width - 2))
const float SEGMENTS = ${CURVE_SEGMENTS}.0;
const float TOLERANCE = ${CURVE_TOLERANCE_PX};
out vec3 v_color;
out float v_across;     // signed distance from the centre line, device px
out float v_half;       // half the stroke, device px
void main() {
  // The fewest segments within TOLERANCE of the curve (curveSegments); the
  // template's later vertices fold onto the end, as zero-area triangles.
  float bend = length(a_start - 2.0 * a_control + a_end) * u_ratio;
  float segments = clamp(ceil(sqrt(bend / (4.0 * TOLERANCE))), 1.0, SEGMENTS);
  float t = min(floor(a_template.x * SEGMENTS + 0.5), segments) / segments;
  float side = a_template.y;
  float u = 1.0 - t;
  vec2 p = u * u * a_start + 2.0 * u * t * a_control + t * t * a_end;
  vec2 d = 2.0 * u * (a_control - a_start) + 2.0 * t * (a_end - a_control);
  if (dot(d, d) < 1e-12) d = a_end - a_start;
  if (dot(d, d) < 1e-12) d = vec2(1.0, 0.0);
  vec2 n = normalize(vec2(-d.y, d.x));
  float halfWidth = 0.5 * (u_cut > 0.5 ? max(1.0, a_style.x - 2.0) : a_style.x) * u_ratio;
  float reach = halfWidth + 1.0;
  vec2 device = p * u_ratio + n * side * reach;
  vec2 clip = device / u_buffer * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = a_color;
  v_across = side * reach;
  v_half = halfWidth;
}`;

const CURVE_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_color;
in float v_across;
in float v_half;
out vec4 color;
// How much of a pixel at distance d from the centre line a band of half width h covers.
float cover(float d, float h) { return clamp(min(d + 0.5, h) - max(d - 0.5, -h), 0.0, 1.0); }
void main() {
  float d = abs(v_across);
  float a = cover(d, v_half);
  if (a <= 0.0) discard;
  color = vec4(v_color * a, a);
}`;

/**
 * One instance per relationship, three vertices: the arrowhead of
 * `arrowheadPoints` (from the curve's control point and end, and the
 * relationship's arrow size), grown by a device pixel about its incentre,
 * with each grown corner's distances to the three sides: exactly
 * `arrowheadCoverage`, which is the tested reference for this shader.
 */
const ARROW_VERTEX = `#version 300 es
precision highp float;
in float a_corner;      // 0 (tip), 1, 2
in vec2 a_control;
in vec2 a_end;
in vec3 a_color;
in vec3 a_style;        // width, aggregate, arrow size (CSS px)
uniform vec2 u_buffer;
uniform float u_ratio;
out vec3 v_color;
out vec3 v_edges;
vec2 perp(vec2 v) { return vec2(-v.y, v.x); }
void main() {
  v_color = a_color;
  v_edges = vec3(-1.0);
  vec2 u = a_end - a_control;
  float d = length(u);
  if (d < 1e-6) {
    // No direction: arrowheadPoints gives three coincident corners; nothing is drawn.
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  vec2 along = u / d;
  float size = a_style.z;
  float reach = max(6.0, size * 2.2);
  float halfBase = max(3.0, size * 1.1);
  vec2 base = a_end - along * reach;
  vec2 p0 = a_end * u_ratio;
  vec2 p1 = (base + perp(along) * halfBase) * u_ratio;
  vec2 p2 = (base - perp(along) * halfBase) * u_ratio;
  // Sides opposite each corner, directed along the winding; inward normals.
  float winding = sign((p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x));
  vec2 e0 = p2 - p1;
  vec2 e1 = p0 - p2;
  vec2 e2 = p1 - p0;
  float l0 = length(e0);
  float l1 = length(e1);
  float l2 = length(e2);
  vec2 n0 = winding * perp(e0) / l0;
  vec2 n1 = winding * perp(e1) / l1;
  vec2 n2 = winding * perp(e2) / l2;
  vec2 centre = (l0 * p0 + l1 * p1 + l2 * p2) / (l0 + l1 + l2);
  float inradius = max(dot(centre - p1, n0), 1e-6);
  vec2 p = a_corner < 0.5 ? p0 : (a_corner < 1.5 ? p1 : p2);
  vec2 grown = centre + (p - centre) * ((inradius + 1.0) / inradius);
  v_edges = vec3(dot(grown - p1, n0), dot(grown - p2, n1), dot(grown - p0, n2));
  vec2 clip = grown / u_buffer * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`;

const ARROW_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_color;
in vec3 v_edges;
out vec4 color;
// Coverage from the distance to the nearest side (arrowheadCoverage).
void main() {
  float a = clamp(min(min(v_edges.x, v_edges.y), v_edges.z) + 0.5, 0.0, 1.0);
  if (a <= 0.0) discard;
  color = vec4(v_color * a, a);
}`;

const DISC_VERTEX = `#version 300 es
precision highp float;
in vec2 a_corner;       // (-1, -1) to (1, 1)
in vec3 a_disc;         // centre x, y and radius, CSS px
in vec4 a_fill;         // rgb, alpha (0: hollow)
in vec3 a_stroke;
in vec3 a_line;         // ring width, dash on, dash off (CSS px)
uniform vec2 u_buffer;
uniform float u_ratio;
out vec2 v_offset;      // from the centre, CSS px
flat out float v_radius;
flat out vec4 v_fill;
flat out vec3 v_stroke;
flat out vec3 v_line;
void main() {
  float reach = a_disc.z + a_line.x + 2.0 / u_ratio;
  vec2 p = a_disc.xy + a_corner * reach;
  vec2 clip = p * u_ratio / u_buffer * 2.0 - 1.0;
  gl_Position = a_disc.z < 0.5 ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(clip.x, -clip.y, 0.0, 1.0);
  v_offset = a_corner * reach;
  v_radius = a_disc.z;
  v_fill = a_fill;
  v_stroke = a_stroke;
  v_line = a_line;
}`;

const DISC_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_offset;
flat in float v_radius;
flat in vec4 v_fill;
flat in vec3 v_stroke;
flat in vec3 v_line;
uniform float u_ratio;
out vec4 color;
float cover(float d, float h) { return clamp(min(d + 0.5, h) - max(d - 0.5, -h), 0.0, 1.0); }
void main() {
  // Distances in device pixels, so the antialiasing is one device pixel wide.
  float dist = length(v_offset) * u_ratio;
  float r = v_radius * u_ratio;
  float fill = clamp(r - dist + 0.5, 0.0, 1.0) * v_fill.a;
  float ring = cover(abs(dist - r), 0.5 * v_line.x * u_ratio);
  if (v_line.y > 0.0) {
    // Dashed from angle 0, clockwise on screen, as a 2D canvas dashes an arc.
    float angle = atan(v_offset.y, v_offset.x);
    if (angle < 0.0) angle += 6.283185307179586;
    float along = mod(angle * v_radius, v_line.y + v_line.z);
    if (along >= v_line.y) ring = 0.0;
  }
  float alpha = ring + fill * (1.0 - ring);
  if (alpha <= 0.0) discard;
  color = vec4(v_stroke * ring + v_fill.rgb * fill * (1.0 - ring), alpha);
}`;

/**
 * A count badge stamped from the badge atlas: a quad of the slot's size at
 * the badge's snapped device-pixel origin (`badgeOrigin`), each pixel
 * fetching exactly one atlas texel, as `drawImage` copies them on a 2D
 * canvas at that origin.
 */
const BADGE_VERTEX = `#version 300 es
precision highp float;
in vec2 a_corner;       // (0, 0) to (1, 1)
in vec4 a_badge;        // top-left x, y, then width, height: device px
in vec2 a_source;       // the slot's top-left in the atlas, px
uniform vec2 u_buffer;
out vec2 v_texel;
void main() {
  vec2 p = a_badge.xy + a_corner * a_badge.zw;
  vec2 clip = p / u_buffer * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_texel = a_source + a_corner * a_badge.zw;
}`;

const BADGE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_texel;
uniform sampler2D u_atlas;
out vec4 color;
void main() {
  color = texelFetch(u_atlas, ivec2(floor(v_texel)), 0);
}`;

/** Floats per stamped badge: origin x, y, width, height (device px), slot x, y. */
export const BADGE_FLOATS = 6;

/** The badges' quads, in paint order, for `drawBadges`: each badge at its snapped origin, the size of its slot. */
export function packBadges(badges: readonly CountBadge[], slots: readonly BadgeSlot[], ratio: number, out?: Float32Array): Float32Array {
  const quads = out !== undefined && out.length >= badges.length * BADGE_FLOATS ? out : new Float32Array(badges.length * BADGE_FLOATS);
  badges.forEach((badge, i) => {
    const slot = slots[i] as BadgeSlot;
    const origin = badgeOrigin(badge, ratio);
    quads.set([origin.x, origin.y, slot.width, slot.height, slot.x, slot.y], i * BADGE_FLOATS);
  });
  return quads;
}

// ── WebGL plumbing ─────────────────────────────────────────────────────

/** Where WebGL set-up failed: the context, a shader, the link, the program's interface, or a resource. */
export type GLStage = "context" | "compile" | "link" | "validate" | "resources";

/** A failure to set up WebGL drawing, with the stage it failed at and the driver's log. */
export class OverlayGLError extends Error {
  constructor(
    readonly stage: GLStage,
    message: string,
  ) {
    super(message);
    this.name = "OverlayGLError";
  }
}

/** A linked program with its attribute and uniform locations, looked up once. */
interface Program {
  readonly handle: WebGLProgram;
  readonly attributes: Readonly<Record<string, number>>;
  readonly uniforms: Readonly<Record<string, WebGLUniformLocation>>;
}

/**
 * Compiles and links `name`'s shaders, and checks that every attribute and
 * uniform the drawing code binds is active in the linked program. Throws an
 * `OverlayGLError` naming the stage and carrying the driver's log.
 */
function compile(
  gl: WebGL2RenderingContext,
  name: string,
  vertex: string,
  fragment: string,
  attributes: readonly string[],
  uniforms: readonly string[],
): Program {
  const program = gl.createProgram();
  if (program === null) throw new OverlayGLError("resources", `${name}: cannot create a program`);
  for (const [kind, type, source] of [
    ["vertex", gl.VERTEX_SHADER, vertex],
    ["fragment", gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (shader === null) throw new OverlayGLError("resources", `${name}: cannot create the ${kind} shader`);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? "";
      gl.deleteShader(shader);
      gl.deleteProgram(program);
      throw new OverlayGLError("compile", `${name} ${kind} shader did not compile: ${log.trim()}`);
    }
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "";
    gl.deleteProgram(program);
    throw new OverlayGLError("link", `${name} program did not link: ${log.trim()}`);
  }
  const attributeLocations: Record<string, number> = {};
  for (const a of attributes) {
    const location = gl.getAttribLocation(program, a);
    if (location < 0) {
      gl.deleteProgram(program);
      throw new OverlayGLError("validate", `${name} program has no active attribute ${a}`);
    }
    attributeLocations[a] = location;
  }
  const uniformLocations: Record<string, WebGLUniformLocation> = {};
  for (const u of uniforms) {
    const location = gl.getUniformLocation(program, u);
    if (location === null) {
      gl.deleteProgram(program);
      throw new OverlayGLError("validate", `${name} program has no active uniform ${u}`);
    }
    uniformLocations[u] = location;
  }
  return { handle: program, attributes: attributeLocations, uniforms: uniformLocations };
}

interface Attribute {
  name: string;
  size: number;
  /** Float offset within the buffer's stride. */
  offset: number;
}

function bindAttributes(
  gl: WebGL2RenderingContext,
  program: Program,
  buffer: WebGLBuffer,
  stride: number,
  attributes: readonly Attribute[],
  divisor: number,
  firstInstance = 0,
): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  for (const a of attributes) {
    const location = program.attributes[a.name] as number;
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, a.size, gl.FLOAT, false, stride * 4, (firstInstance * stride + a.offset) * 4);
    gl.vertexAttribDivisor(location, divisor);
  }
}

function buffer(gl: WebGL2RenderingContext): WebGLBuffer {
  const b = gl.createBuffer();
  if (b === null) throw new OverlayGLError("resources", "cannot create a buffer");
  return b;
}

/** The attributes each program's drawing code binds; set-up checks each is active. */
export const CURVE_ATTRIBUTES = ["a_template", "a_start", "a_control", "a_end", "a_color", "a_style"] as const;
export const ARROW_ATTRIBUTES = ["a_corner", "a_control", "a_end", "a_color", "a_style"] as const;
export const DISC_ATTRIBUTES = ["a_corner", "a_disc", "a_fill", "a_stroke", "a_line"] as const;
export const BADGE_ATTRIBUTES = ["a_corner", "a_badge", "a_source"] as const;

/** The production shaders, by program (exported for the interface test and in-browser diagnosis). */
export const SHADERS = {
  curve: { vertex: CURVE_VERTEX, fragment: CURVE_FRAGMENT },
  arrow: { vertex: ARROW_VERTEX, fragment: ARROW_FRAGMENT },
  disc: { vertex: DISC_VERTEX, fragment: DISC_FRAGMENT },
  badge: { vertex: BADGE_VERTEX, fragment: BADGE_FRAGMENT },
} as const;

type ProgramName = keyof typeof SHADERS;

/** The layers a WebGL context can draw. */
export type GLLayer = "discs" | "relationships" | "badges";

/** Each program's attributes and uniforms, all checked active at set-up. */
const PROGRAMS: Record<ProgramName, { attributes: readonly string[]; uniforms: readonly string[] }> = {
  curve: { attributes: CURVE_ATTRIBUTES, uniforms: ["u_buffer", "u_ratio", "u_cut"] },
  arrow: { attributes: ARROW_ATTRIBUTES, uniforms: ["u_buffer", "u_ratio"] },
  disc: { attributes: DISC_ATTRIBUTES, uniforms: ["u_buffer", "u_ratio"] },
  badge: { attributes: BADGE_ATTRIBUTES, uniforms: ["u_buffer", "u_atlas"] },
};

/** The programs each layer draws with. */
export const LAYER_PROGRAMS: Record<GLLayer, readonly ProgramName[]> = {
  discs: ["disc"],
  relationships: ["curve", "arrow"],
  badges: ["badge"],
};

/**
 * A WebGL2 overlay layer: draws its discs, relationships or count badges.
 * Its drawing is checked for errors later, off the frame (`drawCheck.ts`).
 */
export class OverlayGL implements CheckedSurface<WebGLSync> {
  readonly gl: WebGL2RenderingContext;
  /** The layer this context draws; only its programs are compiled. */
  readonly layer: GLLayer;
  private readonly programs: Partial<Record<ProgramName, Program>> = {};
  private readonly curveTemplate: WebGLBuffer;
  private readonly discTemplate: WebGLBuffer;
  private readonly relStatic: WebGLBuffer;
  private readonly relDynamic: WebGLBuffer;
  private readonly arrowTemplate: WebGLBuffer;
  private readonly discStatic: WebGLBuffer;
  private readonly discDynamic: WebGLBuffer;
  private readonly curveVao: WebGLVertexArrayObject;
  private readonly arrowVao: WebGLVertexArrayObject;
  private readonly discVao: WebGLVertexArrayObject;
  private readonly badgeVao: WebGLVertexArrayObject;
  private readonly badgeTemplate: WebGLBuffer;
  private readonly badgeBuffer: WebGLBuffer;
  private readonly atlas: WebGLTexture;
  /** The badge atlas version the texture holds (-1: none yet). */
  private atlasVersion = -1;
  private badges: Float32Array = new Float32Array(0);
  private scene: OverviewScene | null = null;
  private packed: PackedRelationships | null = null;
  private curves = new Float32Array(0);
  private discs = new Float32Array(0);
  private discCount = 0;

  constructor(gl: WebGL2RenderingContext, layer: GLLayer) {
    this.gl = gl;
    this.layer = layer;
    if (gl.isContextLost()) throw new OverlayGLError("context", "the WebGL context is lost");
    // Only this layer's programs: a shader another layer needs cannot stop this one.
    try {
      for (const name of LAYER_PROGRAMS[layer]) {
        const p = PROGRAMS[name];
        this.programs[name] = compile(gl, name, SHADERS[name].vertex, SHADERS[name].fragment, p.attributes, p.uniforms);
      }
    } catch (e) {
      for (const program of Object.values(this.programs)) gl.deleteProgram(program.handle);
      throw e;
    }
    // One vertex array per program, so one program's attributes never stay
    // enabled while another draws.
    const vao = () => {
      const v = gl.createVertexArray();
      if (v === null) throw new OverlayGLError("resources", "cannot create a vertex array");
      return v;
    };
    this.curveVao = vao();
    this.arrowVao = vao();
    this.discVao = vao();
    this.badgeVao = vao();

    // A triangle strip along t = 0..1, both sides of the centre line.
    const strip: number[] = [];
    for (let i = 0; i <= CURVE_SEGMENTS; i++) strip.push(i / CURVE_SEGMENTS, -1, i / CURVE_SEGMENTS, 1);
    this.curveTemplate = buffer(gl);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.curveTemplate);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(strip), gl.STATIC_DRAW);
    this.discTemplate = buffer(gl);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.discTemplate);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.relStatic = buffer(gl);
    this.relDynamic = buffer(gl);
    // An arrowhead's three corners, by index.
    this.arrowTemplate = buffer(gl);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.arrowTemplate);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 2]), gl.STATIC_DRAW);
    this.discStatic = buffer(gl);
    this.discDynamic = buffer(gl);
    this.badgeTemplate = buffer(gl);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.badgeTemplate);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.badgeBuffer = buffer(gl);
    const texture = gl.createTexture();
    if (texture === null) throw new OverlayGLError("resources", "cannot create a texture");
    this.atlas = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // The atlas is a 2D canvas, premultiplied like this context: copied as is.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const error = gl.getError();
    if (error !== gl.NO_ERROR) throw new OverlayGLError("resources", `WebGL error 0x${error.toString(16)} during set-up`);
  }

  /** One of this layer's programs; drawing another layer's shapes here is a programming error. */
  private program(name: ProgramName): Program {
    const program = this.programs[name];
    if (program === undefined) throw new Error(`the ${this.layer} WebGL layer has no ${name} program`);
    return program;
  }

  /**
   * A fence after everything drawn so far, flushed so that it can signal;
   * `previous` is deleted. Null when the context is lost. Waits for nothing.
   */
  fence(previous: WebGLSync | null): WebGLSync | null {
    const gl = this.gl;
    if (previous !== null && !gl.isContextLost()) gl.deleteSync(previous);
    if (gl.isContextLost()) return null;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return sync;
  }

  /** Whether the GPU has passed the fence, read without waiting (WebGL 2 §5.27). */
  status(sync: WebGLSync): FenceStatus {
    const gl = this.gl;
    if (gl.isContextLost()) return "lost";
    return gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED ? "signalled" : "pending";
  }

  release(sync: WebGLSync): void {
    if (!this.gl.isContextLost()) this.gl.deleteSync(sync);
  }

  /**
   * The WebGL errors raised since the last call: none after a good draw.
   * A synchronous round trip to the GPU process: called at set-up, and
   * after a draw only once its fence has signalled (`drawCheck.ts`).
   */
  errors(): number[] {
    const gl = this.gl;
    const found: number[] = [];
    for (let e = gl.getError(); e !== gl.NO_ERROR && found.length < 8; e = gl.getError()) found.push(e);
    return found;
  }

  /** Uploads what does not change with the camera. Call when the scene changes. */
  private load(scene: OverviewScene): void {
    const gl = this.gl;
    this.scene = scene;
    this.packed = packRelationships(scene);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.relStatic);
    gl.bufferData(gl.ARRAY_BUFFER, this.packed.statics, gl.STATIC_DRAW);
    this.curves = new Float32Array(this.packed.order.length * RELATIONSHIP_DYNAMIC);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.discStatic);
    gl.bufferData(gl.ARRAY_BUFFER, packDiscs(scene.discs), gl.STATIC_DRAW);
    this.discs = new Float32Array(scene.discs.length * DISC_DYNAMIC);
    this.discCount = scene.discs.length;
  }

  private begin(): void {
    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Clears the layer and draws every disc, outermost first. */
  drawDiscs(scene: OverviewScene, projection: Projection, size: { width: number; height: number }, ratio: number): void {
    if (this.scene !== scene) this.load(scene);
    const gl = this.gl;
    this.begin();
    scene.discs.forEach((disc, i) => {
      const c = projection.toViewport(disc.group.region);
      const r = disc.group.region.r * projection.scale;
      const o = i * DISC_DYNAMIC;
      this.discs[o] = c.x;
      this.discs[o + 1] = c.y;
      // A radius under half a pixel is not drawn; nor is a disc off screen.
      this.discs[o + 2] = discVisible(c, r, size) ? r : 0;
    });
    gl.bindVertexArray(this.discVao);
    gl.useProgram(this.program("disc").handle);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.discDynamic);
    gl.bufferData(gl.ARRAY_BUFFER, this.discs, gl.STREAM_DRAW);
    bindAttributes(gl, this.program("disc"), this.discTemplate, 2, [{ name: "a_corner", size: 2, offset: 0 }], 0);
    bindAttributes(gl, this.program("disc"), this.discDynamic, DISC_DYNAMIC, [{ name: "a_disc", size: 3, offset: 0 }], 1);
    bindAttributes(
      gl,
      this.program("disc"),
      this.discStatic,
      DISC_STATIC,
      [
        { name: "a_fill", size: 4, offset: 0 },
        { name: "a_stroke", size: 3, offset: 4 },
        { name: "a_line", size: 3, offset: 7 },
      ],
      1,
    );
    gl.uniform2f(this.program("disc").uniforms.u_buffer as WebGLUniformLocation, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1f(this.program("disc").uniforms.u_ratio as WebGLUniformLocation, ratio);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.discCount);
  }

  /** Clears the layer and draws every relationship from its precomputed curve. */
  drawRelationships(scene: OverviewScene, curves: readonly Curve[], ratio: number): DrawStats {
    if (this.scene !== scene) this.load(scene);
    const packed = this.packed as PackedRelationships;
    const gl = this.gl;
    this.begin();
    packCurves(packed.order, curves, this.curves);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.relDynamic);
    gl.bufferData(gl.ARRAY_BUFFER, this.curves, gl.STREAM_DRAW);

    const total = packed.order.length;
    // Aggregates (all lines, all their middles cut out, all heads), then
    // direct relationships batch by batch (lines, heads): the 2D path's order.
    const ranges: (readonly [number, number, boolean])[] = [
      [0, packed.aggregates, true],
      ...packed.directBatches.map(([first, count]) => [first, count, false] as const),
    ];
    for (const [first, count, aggregates] of ranges) {
      if (count === 0) continue;
      gl.bindVertexArray(this.curveVao);
      gl.useProgram(this.program("curve").handle);
      bindAttributes(gl, this.program("curve"), this.curveTemplate, 2, [{ name: "a_template", size: 2, offset: 0 }], 0);
      bindAttributes(
        gl,
        this.program("curve"),
        this.relDynamic,
        RELATIONSHIP_DYNAMIC,
        [
          { name: "a_start", size: 2, offset: 0 },
          { name: "a_control", size: 2, offset: 2 },
          { name: "a_end", size: 2, offset: 4 },
        ],
        1,
        first,
      );
      bindAttributes(
        gl,
        this.program("curve"),
        this.relStatic,
        RELATIONSHIP_STATIC,
        [
          { name: "a_color", size: 3, offset: 0 },
          { name: "a_style", size: 3, offset: 3 },
        ],
        1,
        first,
      );
      gl.uniform2f(this.program("curve").uniforms.u_buffer as WebGLUniformLocation, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform1f(this.program("curve").uniforms.u_ratio as WebGLUniformLocation, ratio);
      const cut = this.program("curve").uniforms.u_cut as WebGLUniformLocation;
      gl.uniform1f(cut, 0);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (CURVE_SEGMENTS + 1) * 2, count);
      if (aggregates) {
        // destination-out: the destination keeps (1 - coverage) of itself.
        gl.uniform1f(cut, 1);
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (CURVE_SEGMENTS + 1) * 2, count);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }

      gl.bindVertexArray(this.arrowVao);
      gl.useProgram(this.program("arrow").handle);
      bindAttributes(gl, this.program("arrow"), this.arrowTemplate, 1, [{ name: "a_corner", size: 1, offset: 0 }], 0);
      bindAttributes(
        gl,
        this.program("arrow"),
        this.relDynamic,
        RELATIONSHIP_DYNAMIC,
        [
          { name: "a_control", size: 2, offset: 2 },
          { name: "a_end", size: 2, offset: 4 },
        ],
        1,
        first,
      );
      bindAttributes(
        gl,
        this.program("arrow"),
        this.relStatic,
        RELATIONSHIP_STATIC,
        [
          { name: "a_color", size: 3, offset: 0 },
          { name: "a_style", size: 3, offset: 3 },
        ],
        1,
        first,
      );
      gl.uniform2f(this.program("arrow").uniforms.u_buffer as WebGLUniformLocation, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform1f(this.program("arrow").uniforms.u_ratio as WebGLUniformLocation, ratio);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, count);
    }
    return { aggregates: packed.aggregates, direct: total - packed.aggregates };
  }

  /**
   * Clears the layer and stamps `badges` from the atlas `image`, whose slots
   * are `slots` (one per badge). The atlas is uploaded only when its
   * `version` changed. With no badges the layer is only cleared.
   */
  drawBadges(image: TexImageSource | null, version: number, badges: readonly CountBadge[], slots: readonly BadgeSlot[], ratio: number): void {
    const gl = this.gl;
    this.begin();
    const count = badges.length;
    if (count === 0 || image === null) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    if (version !== this.atlasVersion) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.atlasVersion = version;
    }
    this.badges = packBadges(badges, slots, ratio, this.badges);
    gl.bindVertexArray(this.badgeVao);
    gl.useProgram(this.program("badge").handle);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.badgeBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.badges.subarray(0, count * BADGE_FLOATS), gl.STREAM_DRAW);
    bindAttributes(gl, this.program("badge"), this.badgeTemplate, 2, [{ name: "a_corner", size: 2, offset: 0 }], 0);
    bindAttributes(
      gl,
      this.program("badge"),
      this.badgeBuffer,
      BADGE_FLOATS,
      [
        { name: "a_badge", size: 4, offset: 0 },
        { name: "a_source", size: 2, offset: 4 },
      ],
      1,
    );
    gl.uniform2f(this.program("badge").uniforms.u_buffer as WebGLUniformLocation, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1i(this.program("badge").uniforms.u_atlas as WebGLUniformLocation, 0);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
  }

  /** Frees the GPU resources and the context. */
  dispose(): void {
    const gl = this.gl;
    for (const b of [
      this.curveTemplate,
      this.discTemplate,
      this.relStatic,
      this.relDynamic,
      this.arrowTemplate,
      this.discStatic,
      this.discDynamic,
      this.badgeTemplate,
      this.badgeBuffer,
    ]) {
      gl.deleteBuffer(b);
    }
    gl.bindVertexArray(null);
    for (const v of [this.curveVao, this.arrowVao, this.discVao, this.badgeVao]) gl.deleteVertexArray(v);
    gl.deleteTexture(this.atlas);
    for (const program of Object.values(this.programs)) gl.deleteProgram(program.handle);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.scene = null;
    this.packed = null;
  }
}
