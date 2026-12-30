/**
 * The overlay drawing: group discs, relationships and their annotations.
 *
 * Sigma draws the symbols. What Sigma 3 cannot draw without a new dependency
 * or a custom WebGL program is drawn here on 2D canvases that Sigma creates,
 * stacks and sizes in CSS pixels (`createCanvas`); the renderer sizes their
 * backing store for the device-pixel ratio. They are redrawn on every Sigma
 * `afterRender`:
 *
 * - **Discs** at their R-5 radius, so containment is visible. A hollow group
 *   (no mapped parts) is a dashed ring with no fill; a container is a faint
 *   ring; a collapsed group is filled.
 * - **Relationships** as curves with one lane per relationship between the
 *   same two elements, so two kinds, or both directions, never overlap into
 *   one line. A direct relationship (symbol to symbol) keeps Task 12's style:
 *   a thin line in the kind's colour with an arrowhead. An aggregate is
 *   double-stroked, its width from log(count), with a count badge.
 * - **Annotations**: group titles and badges, and count badges.
 *
 * Every function takes a `Projection` (graph to viewport) and a minimal 2D
 * context, so the drawing rules can be tested in Node with a recording
 * context. Nothing here changes a coordinate: positions go through the same
 * projection Sigma uses for its nodes.
 */

import { MARK_COLORS, SYMBOL_SIZE, type OverviewNodeAttributes, type OverviewScene, type RelationshipView, type GroupDisc } from "./build";
import { countNoun, groupBadges, groupTitleForms, markText } from "./presentation";

/** Graph (overview) coordinates to viewport pixels, as Sigma projects them. */
export interface Projection {
  toViewport(point: { x: number; y: number }): { x: number; y: number };
  /** Pixels per overview unit at the current camera. */
  scale: number;
  /** A symbol's drawn radius in pixels at the current camera. */
  symbolRadius: number;
  /**
   * R-10.1: one symbol's drawn radius, when symbols are sized by how closely
   * they are packed (`symbolPixels`); `symbolRadius` for all when absent.
   */
  symbolRadiusOf?: (attributes: OverviewNodeAttributes) => number;
}

/**
 * R-10.1: a symbol's drawn radius in pixels. Symbols keep their size
 * (`SYMBOL_SIZE`) where there is room, and shrink to stay apart where they
 * are packed closely (`spacing`, the distance to the nearest symbol of the
 * same group, in overview units, times the pixels per unit), down to
 * `SYMBOL_MIN_PX`. Sizes no longer grow when zooming in, so zooming in
 * always separates them. Positions are never changed.
 */
export const SYMBOL_MIN_PX = 1.5;
/** A symbol's radius may take this share of the distance to its nearest neighbour. */
export const SYMBOL_SPACING_SHARE = 0.42;
export function symbolPixels(spacing: number | undefined, scale: number): number {
  if (spacing === undefined || !Number.isFinite(spacing) || spacing <= 0) return SYMBOL_SIZE;
  return Math.max(SYMBOL_MIN_PX, Math.min(SYMBOL_SIZE, SYMBOL_SPACING_SHARE * spacing * scale));
}

/**
 * Symbols closer than this on screen (centre to centre) cannot be told
 * apart even at their smallest size: they are disclosed as packed.
 */
export const PACKED_SPACING_PX = 2 * SYMBOL_MIN_PX + 1;

/** The part of `CanvasRenderingContext2D` the overlay uses. */
export interface Context2D {
  globalCompositeOperation: string;
  globalAlpha: number;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  setLineDash(segments: number[]): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
  drawImage(
    image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

/** Pixels between neighbouring lanes. */
export const LANE_PX = 12;
/** A group's title is drawn only when its disc is at least this many pixels across. */
export const TITLE_MIN_RADIUS_PX = 18;
/** Badges are drawn only on discs at least this large. */
export const BADGE_MIN_RADIUS_PX = 34;
/**
 * A count badge is drawn only when its two elements' centres are at least
 * this far apart on screen. Measured between centres, not along the drawn
 * line: tightly packed siblings leave only a short line between their rims,
 * and the badge in that gap is then the visible sign of the relationship.
 */
export const COUNT_BADGE_MIN_LENGTH_PX = 60;

const FONT = "11px ui-sans-serif, system-ui, sans-serif";
const SMALL_FONT = "10px ui-sans-serif, system-ui, sans-serif";
/** A count badge's half height, and the padding either side of its text. */
const COUNT_BADGE_HALF_HEIGHT = 7;
const COUNT_BADGE_PADDING = 8;
/**
 * R-10.2: a relationship of count 1 is marked by a pip (a dot in its kind's
 * colour on a dark ring) instead of a "1" badge: this half size, and drawn
 * where its ends are at least `PIP_MIN_LENGTH_PX` apart.
 */
export const PIP_HALF = 4;
export const PIP_MIN_LENGTH_PX = 28;

/** How a count is drawn: a number on a badge, or (count 1) a pip. */
export type BadgeShape = "count" | "pip";

/** Half the height of a badge of `shape`. */
export function badgeHalf(shape: BadgeShape | undefined): number {
  return shape === "pip" ? PIP_HALF : COUNT_BADGE_HALF_HEIGHT;
}

interface Point {
  x: number;
  y: number;
}

/** A relationship's curve in viewport pixels. */
export interface Curve {
  start: Point;
  control: Point;
  end: Point;
}

function radiusOf(scene: OverviewScene, key: string, projection: Projection): number {
  const attributes = scene.graph.getNodeAttributes(key);
  if (attributes.element === "symbol") {
    return (projection.symbolRadiusOf?.(attributes) ?? projection.symbolRadius) + 1;
  }
  const group = scene.groups.get(key);
  return group === undefined ? 0 : group.region.r * projection.scale;
}

/** How far round its element a lane's end may move from the centre line. */
const MAX_END_ANGLE = Math.PI / 6;

/**
 * The curve of one relationship: from the edge of its source to the edge of
 * its target, bowed sideways by its lane. A lone relationship is straight.
 *
 * Each end is on its element's edge (a disc's rim, or just outside a symbol),
 * turned round the element towards the lane's side by the lane's offset, so
 * two lanes between the same pair neither share an end nor cross the
 * element. Elements of one cut never overlap, so the ends are always in
 * order; if they were not (`rs + rt` at least the distance between centres),
 * the curve would join the centres instead.
 */
export function relationshipCurve(
  scene: OverviewScene,
  view: RelationshipView,
  projection: Projection,
): Curve {
  const s = scene.graph.getNodeAttributes(view.source);
  const t = scene.graph.getNodeAttributes(view.target);
  const a = projection.toViewport(s);
  const b = projection.toViewport(t);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  // The normal of the canonical direction (lower key to higher), so the
  // lanes of A→B and B→A are on different sides.
  const nx = -uy * view.orientation;
  const ny = ux * view.orientation;
  const offset = (view.lane - (view.lanes - 1) / 2) * LANE_PX;
  const rs = radiusOf(scene, view.source, projection);
  const rt = radiusOf(scene, view.target, projection);
  const rim = (centre: Point, r: number, along: 1 | -1): Point => {
    if (r <= 0) return centre;
    const angle = Math.max(-MAX_END_ANGLE, Math.min(MAX_END_ANGLE, offset / r));
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return {
      x: centre.x + r * (along * ux * cos + nx * sin),
      y: centre.y + r * (along * uy * cos + ny * sin),
    };
  };
  const separate = rs + rt < length;
  const start = separate ? rim(a, rs, 1) : a;
  const end = separate ? rim(b, rt, -1) : b;
  const control = {
    x: (start.x + end.x) / 2 + nx * offset * 2,
    y: (start.y + end.y) / 2 + ny * offset * 2,
  };
  return { start, control, end };
}

/** The point halfway along a quadratic curve. */
export function curveMidpoint(curve: Curve): Point {
  return {
    x: 0.25 * curve.start.x + 0.5 * curve.control.x + 0.25 * curve.end.x,
    y: 0.25 * curve.start.y + 0.5 * curve.control.y + 0.25 * curve.end.y,
  };
}

/** The size parameter of a relationship's arrowhead. */
export function arrowSize(view: RelationshipView): number {
  return view.edge.direct ? view.width * 2 : view.width * 0.6;
}

/** A relationship's arrowhead: its tip (the curve's end) and the two corners. */
export function arrowheadPoints(curve: Curve, width: number): [Point, Point, Point] {
  const ux = curve.end.x - curve.control.x;
  const uy = curve.end.y - curve.control.y;
  const d = Math.hypot(ux, uy) || 1;
  const length = Math.max(6, width * 2.2);
  const half = Math.max(3, width * 1.1);
  const bx = curve.end.x - (ux / d) * length;
  const by = curve.end.y - (uy / d) * length;
  return [
    { x: curve.end.x, y: curve.end.y },
    { x: bx + (-uy / d) * half, y: by + (ux / d) * half },
    { x: bx - (-uy / d) * half, y: by - (ux / d) * half },
  ];
}

function arrowhead(ctx: Context2D, curve: Curve, width: number): void {
  const [tip, left, right] = arrowheadPoints(curve, width);
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(left.x, left.y);
  ctx.lineTo(right.x, right.y);
  ctx.closePath();
}

/** How one disc is drawn. Shared by the 2D and WebGL paths. */
export interface DiscStyle {
  /** Fill colour, or `null` for a hollow group (no fill). */
  fill: string | null;
  /** The fill's opacity. */
  fillAlpha: number;
  stroke: string;
  /** Ring width in CSS pixels. */
  lineWidth: number;
  /** The ring's dash pattern in CSS pixels, or `null` for a solid ring. */
  dash: readonly [number, number] | null;
}

/** The dash of a hollow group's ring: 5 px on, 4 px off. */
export const HOLLOW_DASH: readonly [number, number] = [5, 4];

export function discStyle(disc: GroupDisc): DiscStyle {
  return {
    fill: disc.hollow ? null : disc.group.kind === "repository" ? "#151820" : colorOf(disc),
    fillAlpha: disc.role === "collapsed" ? 0.55 : 0.18,
    // R-9: a group holding TRACE or BLAST results is ringed in the query's colour.
    stroke: disc.mark === undefined ? discStroke(disc) : MARK_COLORS[disc.mark.kind],
    lineWidth: disc.mark === undefined ? (disc.role === "collapsed" ? 1.5 : 1) : disc.mark.container ? 2 : 3,
    dash: disc.hollow ? HOLLOW_DASH : null,
  };
}

/** A disc is drawn only when at least half a pixel across and on screen. */
export function discVisible(c: Point, r: number, size: { width: number; height: number }): boolean {
  return !(r < 0.5 || c.x + r < 0 || c.y + r < 0 || c.x - r > size.width || c.y - r > size.height);
}

/** Draws every group disc, outermost first. */
export function drawDiscs(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
): void {
  ctx.clearRect(0, 0, size.width, size.height);
  for (const disc of scene.discs) {
    const c = projection.toViewport(disc.group.region);
    const r = disc.group.region.r * projection.scale;
    if (!discVisible(c, r, size)) {
      continue;
    }
    const style = discStyle(disc);
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = style.lineWidth;
    if (style.fill === null) {
      ctx.setLineDash([...(style.dash ?? [])]);
    } else {
      ctx.setLineDash([]);
      ctx.fillStyle = style.fill;
      ctx.globalAlpha = style.fillAlpha;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

function colorOf(disc: GroupDisc): string {
  switch (disc.group.kind) {
    case "project":
      return "#34507a";
    case "file":
      return "#2f3a4a";
    case "unlocated":
      return "#6b4f2a";
    case "repository":
      return "#1b1f27";
    default:
      return "#3a4150";
  }
}

function discStroke(disc: GroupDisc): string {
  if (disc.hollow) return "#8d93a0";
  if (disc.group.kind === "project") return "#6f8fc4";
  if (disc.group.kind === "unlocated") return "#b08a52";
  return disc.role === "collapsed" ? "#6b7385" : "#4a5162";
}

/**
 * A projection that projects each point object once. A frame projects the
 * same node attributes and regions many times (every relationship projects
 * both ends, and the badges again); the points do not change within a frame,
 * so the result is the same, computed once. Make a new one per frame.
 */
export function memoisedProjection(projection: Projection): Projection {
  const cache = new Map<object, { x: number; y: number }>();
  return {
    scale: projection.scale,
    symbolRadius: projection.symbolRadius,
    ...(projection.symbolRadiusOf === undefined ? {} : { symbolRadiusOf: projection.symbolRadiusOf }),
    toViewport: (point) => {
      let v = cache.get(point);
      if (v === undefined) {
        v = projection.toViewport(point);
        cache.set(point, v);
      }
      return v;
    },
  };
}

/** Every relationship's curve, in `scene.relationships` order. */
export function relationshipCurves(scene: OverviewScene, projection: Projection): Curve[] {
  return scene.relationships.map((view) => relationshipCurve(scene, view, projection));
}

/** Relationships sharing a colour and width are drawn as one batch. */
export function batchKey(view: RelationshipView): string {
  return `${view.color}|${view.width}`;
}

/**
 * The order relationships are painted in: aggregates before direct ones; in
 * each, batch by batch in the order each batch first appears, and in scene
 * order within a batch. Indices into `scene.relationships`.
 */
export function paintOrder(scene: OverviewScene): { aggregates: number[]; direct: number[] } {
  const group = (direct: boolean) => {
    const batches = new Map<string, number[]>();
    scene.relationships.forEach((view, i) => {
      if (view.edge.direct !== direct) return;
      const key = batchKey(view);
      const batch = batches.get(key) ?? [];
      batch.push(i);
      batches.set(key, batch);
    });
    return [...batches.values()].flat();
  };
  return { aggregates: group(false), direct: group(true) };
}

/** What a draw pass did, for tests and the benchmark. */
export interface DrawStats {
  aggregates: number;
  direct: number;
}

/**
 * Draws every relationship. Aggregates first, double-stroked: a full stroke in
 * the kind's colour, then the middle cut out so two rails remain. Direct
 * relationships last, single-stroked, so they stay legible where they cross.
 */
export function drawRelationships(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
  curves?: readonly Curve[],
): DrawStats {
  ctx.clearRect(0, 0, size.width, size.height);
  const all = curves ?? relationshipCurves(scene, projection);
  const items = scene.relationships.map((view, i) => ({ view, curve: all[i] as Curve }));
  const aggregates = items.filter((c) => !c.view.edge.direct);
  const direct = items.filter((c) => c.view.edge.direct);
  type Item = (typeof items)[number];

  const batches = (list: Item[]) => {
    const map = new Map<string, Item[]>();
    for (const item of list) {
      const key = batchKey(item.view);
      const batch = map.get(key) ?? [];
      batch.push(item);
      map.set(key, batch);
    }
    return map;
  };

  const strokeBatch = (batch: Item[], width: number) => {
    ctx.beginPath();
    for (const { curve } of batch) {
      ctx.moveTo(curve.start.x, curve.start.y);
      ctx.quadraticCurveTo(curve.control.x, curve.control.y, curve.end.x, curve.end.y);
    }
    ctx.lineWidth = width;
    ctx.stroke();
  };

  // Aggregates: outer stroke, then cut the middle out, then the heads.
  const aggregateBatches = batches(aggregates);
  for (const batch of aggregateBatches.values()) {
    const first = batch[0];
    if (first === undefined) continue;
    ctx.strokeStyle = first.view.color;
    strokeBatch(batch, first.view.width);
  }
  ctx.globalCompositeOperation = "destination-out";
  for (const batch of aggregateBatches.values()) {
    const first = batch[0];
    if (first === undefined) continue;
    ctx.strokeStyle = "#000";
    strokeBatch(batch, Math.max(1, first.view.width - 2));
  }
  ctx.globalCompositeOperation = "source-over";
  for (const batch of aggregateBatches.values()) {
    const first = batch[0];
    if (first === undefined) continue;
    ctx.fillStyle = first.view.color;
    ctx.beginPath();
    for (const { curve } of batch) arrowhead(ctx, curve, arrowSize(first.view));
    ctx.fill();
  }

  // Direct relationships: Task 12's colour and width, one line, one head.
  for (const batch of batches(direct).values()) {
    const first = batch[0];
    if (first === undefined) continue;
    ctx.strokeStyle = first.view.color;
    strokeBatch(batch, first.view.width);
    ctx.fillStyle = first.view.color;
    ctx.beginPath();
    for (const { curve } of batch) arrowhead(ctx, curve, arrowSize(first.view));
    ctx.fill();
  }

  return { aggregates: aggregates.length, direct: direct.length };
}

/** The text of a relationship's count badge: "143", or "×2" on a direct edge. */
export function countBadge(view: RelationshipView): string | null {
  if (view.edge.direct) {
    return view.edge.count > 1 ? `×${view.edge.count.toLocaleString("en-US")}` : null;
  }
  return view.edge.count.toLocaleString("en-US");
}

/**
 * Text measured once per font and string, and the strings a scene's
 * annotations are made of, built once per disc and relationship. Widths
 * depend only on the font and the text, so a cached width is the width
 * `measureText` returns. One per renderer; `clear()` when the scene changes.
 */
export class TextCache {
  private readonly widths = new Map<string, number>();
  private readonly discLines = new Map<GroupDisc, { title: string; forms: string[]; badges: string[] }>();
  private readonly counts = new Map<RelationshipView, string | null>();
  private numbering: { scene: OverviewScene; numbers: Map<string, number> } | null = null;

  /** R-10.2: the scene's group numbers (`groupNumbers`), computed once per scene. */
  numbers(scene: OverviewScene): ReadonlyMap<string, number> {
    if (this.numbering === null || this.numbering.scene !== scene) this.numbering = { scene, numbers: groupNumbers(scene) };
    return this.numbering.numbers;
  }

  measure(ctx: Context2D, font: string, text: string): number {
    const key = `${font}\u0000${text}`;
    let width = this.widths.get(key);
    if (width === undefined) {
      // Measured in the font it is keyed by, whatever the caller last set (R-10.1).
      ctx.font = font;
      width = ctx.measureText(text).width;
      this.widths.set(key, width);
    }
    return width;
  }

  /** A group's title, the same title from its longest form to its shortest, and its figures. */
  lines(disc: GroupDisc): { title: string; forms: string[]; badges: string[] } {
    let lines = this.discLines.get(disc);
    if (lines === undefined) {
      const badges = groupBadges(disc.group, disc.internal);
      // R-9: a query count comes first, so it survives when space is short.
      const forms = groupTitleForms(disc.group);
      lines = { title: forms[0] as string, forms, badges: disc.mark === undefined || disc.mark.container ? badges : [markText(disc.mark), ...badges] };
      this.discLines.set(disc, lines);
    }
    return lines;
  }

  count(view: RelationshipView): string | null {
    let text = this.counts.get(view);
    if (text === undefined) {
      text = countBadge(view);
      this.counts.set(view, text);
    }
    return text;
  }

  clear(): void {
    this.widths.clear();
    this.discLines.clear();
    this.counts.clear();
    this.numbering = null;
  }
}

/**
 * R-10.2: a number for every group drawn as a disc in a scene (collapsed
 * groups and open containers), for the numbered markers and the map key.
 * In reading order of the server's coordinates: top to bottom in bands,
 * left to right within a band, then by id. It depends on the scene only,
 * never on the camera, so moving, zooming or selecting never renumbers; a
 * new cut (expand, collapse, filter, Re-scan) numbers its own groups.
 */
export function groupNumbers(scene: OverviewScene): Map<string, number> {
  const band = Math.max(scene.extent / 48, 1e-9);
  const discs = scene.discs.map((d) => ({ id: d.group.id, row: Math.floor(-d.group.region.y / band), x: d.group.region.x }));
  discs.sort((a, b) => a.row - b.row || a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const numbers = new Map<string, number>();
  discs.forEach((d, i) => numbers.set(d.id, i + 1));
  return numbers;
}

/** A badge's place in a badge atlas, in device pixels. */
export interface BadgeSlot {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a badge atlas draws into: a 2D context over an image of a fixed size. */
export interface AtlasSurface {
  /** What `drawImage` stamps from. */
  readonly image: unknown;
  readonly width: number;
  readonly height: number;
  readonly context: Context2D & {
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  };
}

/** The atlas's side, in device pixels: 4 MB, a few hundred badges at ratio 2. */
export const BADGE_ATLAS_SIZE = 1024;
const BADGE_BACKGROUND = "#11141a";

function createAtlasSurface(): AtlasSurface | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = BADGE_ATLAS_SIZE;
  canvas.height = BADGE_ATLAS_SIZE;
  const context = canvas.getContext("2d");
  if (context === null) return null;
  return { image: canvas, width: canvas.width, height: canvas.height, context: context as unknown as AtlasSurface["context"] };
}

/**
 * Count badges drawn once into an atlas and stamped from it every frame
 * (R-7.1). A badge is a background rectangle with its count on it; the atlas
 * keys it by text and colour and draws it at the device-pixel ratio. Drawn
 * directly, every badge costs a rectangle and a run of text per frame, in
 * alternating colours that the canvas cannot batch; stamps from one image
 * batch. A stamp is placed on the device-pixel grid, so it moves by at most
 * half a device pixel from where the direct drawing puts it.
 *
 * Deterministic: a badge that does not fit in the atlas is drawn directly,
 * as before, and the atlas is emptied only by `clear()` (a new cut) or a
 * change of ratio.
 */
export class BadgeAtlas {
  private surface: AtlasSurface | null | undefined = undefined;
  private ratio = 0;
  private readonly slots = new Map<string, BadgeSlot | null>();
  private x = 0;
  private y = 0;
  private row = 0;
  private changes = 0;

  constructor(private readonly create: () => AtlasSurface | null = createAtlasSurface) {}

  /** The image to stamp from; null when no atlas could be made. */
  image(): unknown {
    return this.surface?.image ?? null;
  }

  /** Changes whenever the atlas's pixels do (a copy of them, such as a texture, is then stale). */
  version(): number {
    return this.changes;
  }

  /** How many badges are in the atlas, and how many did not fit. */
  usage(): { badges: number; full: number } {
    let full = 0;
    for (const slot of this.slots.values()) if (slot === null) full += 1;
    return { badges: this.slots.size - full, full };
  }

  /**
   * Where the badge `text` in `color`, `width` CSS pixels wide, is in the
   * atlas, drawing it there first if it is new. Null when there is no atlas
   * or no room: the caller then draws it directly.
   */
  slot(text: string, color: string, width: number, ratio: number, shape: BadgeShape = "count"): BadgeSlot | null {
    if (this.surface === undefined) this.surface = this.create();
    const surface = this.surface;
    if (surface === null) return null;
    if (ratio !== this.ratio) this.reset(ratio);
    const key = `${shape}\0${color}\0${text}`;
    const known = this.slots.get(key);
    if (known !== undefined) return known;
    const half = badgeHalf(shape);
    const slot = this.place(Math.ceil(width * ratio), Math.ceil(2 * half * ratio));
    this.slots.set(key, slot);
    if (slot === null) return null;
    this.changes += 1;
    const ctx = surface.context;
    ctx.setTransform(ratio, 0, 0, ratio, slot.x, slot.y);
    paintBadge(ctx, { text, color, width, shape }, width / 2, half);
    return slot;
  }

  /** Empties the atlas. */
  clear(): void {
    this.reset(this.ratio);
  }

  private reset(ratio: number): void {
    this.ratio = ratio;
    this.changes += 1;
    this.slots.clear();
    this.x = 0;
    this.y = 0;
    this.row = 0;
    const surface = this.surface;
    if (surface !== null && surface !== undefined) {
      surface.context.setTransform(1, 0, 0, 1, 0, 0);
      surface.context.clearRect(0, 0, surface.width, surface.height);
    }
  }

  /** Shelf packing, with a pixel between neighbours. */
  private place(width: number, height: number): BadgeSlot | null {
    const surface = this.surface as AtlasSurface;
    if (width > surface.width || height > surface.height) return null;
    if (this.x + width > surface.width) {
      this.x = 0;
      this.y += this.row + 1;
      this.row = 0;
    }
    if (this.y + height > surface.height) return null;
    const slot = { x: this.x, y: this.y, width, height };
    this.x += width + 1;
    this.row = Math.max(this.row, height);
    return slot;
  }
}

/**
 * Paints one badge centred at (x, y): a count on its background, or a pip
 * (R-10.2): a dot in the relationship's colour on a dark ring.
 */
function paintBadge(ctx: Context2D, badge: Pick<CountBadge, "text" | "color" | "width" | "shape">, x: number, y: number): void {
  if (badge.shape === "pip") {
    ctx.beginPath();
    ctx.arc(x, y, PIP_HALF - 0.25, 0, Math.PI * 2);
    ctx.fillStyle = BADGE_BACKGROUND;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, PIP_HALF - 1.5, 0, Math.PI * 2);
    ctx.fillStyle = badge.color;
    ctx.fill();
    return;
  }
  const h = COUNT_BADGE_HALF_HEIGHT;
  ctx.fillStyle = BADGE_BACKGROUND;
  ctx.fillRect(x - badge.width / 2, y - h, badge.width, 2 * h);
  ctx.font = SMALL_FONT;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = badge.color;
  ctx.fillText(badge.text, x, y);
}

/** `ctx.font` must already be `font`. */
function truncate(ctx: Context2D, cache: TextCache, font: string, text: string, max: number): string {
  if (cache.measure(ctx, font, text) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (cache.measure(ctx, font, `${text.slice(0, mid)}…`) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo === 0 ? "" : `${text.slice(0, lo)}…`;
}


/**
 * Group titles and badges, symbol names, then relationship count badges,
 * placed so that none overlaps another (`layoutAnnotations`). `curves`, when
 * given, are `relationshipCurves(scene, projection)`; `cache` keeps text
 * between frames. With an `atlas`, count badges are stamped from it
 * (`BadgeAtlas`); `ratio` is the device-pixel ratio of `ctx`. Returns how
 * many count badges were drawn.
 */
export function drawAnnotations(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
  curves?: readonly Curve[],
  cache: TextCache = new TextCache(),
  atlas?: BadgeAtlas,
  ratio = 1,
  extras: AnnotationExtras = {},
): number {
  const layout = drawTitles(ctx, scene, projection, size, cache, curves, extras);
  // The disclosure's strip is kept clear of badges; badges are drawn last.
  drawDisclosure(ctx, layout, size, cache);
  return stampBadges(ctx, layout.badges, atlas, ratio);
}

/**
 * Clears the annotations layer, lays out every annotation, and draws the
 * selection and the text (the count badges are left to `stampBadges`, so
 * they can be stamped with WebGL). Leaves `ctx.font` the count badges' font.
 */
export function drawTitles(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
  cache: TextCache,
  curves?: readonly Curve[],
  extras: AnnotationExtras = {},
): AnnotationLayout {
  const layout = layoutAnnotations(ctx, scene, projection, size, curves, cache, extras);
  paintAnnotations(ctx, layout, size);
  return layout;
}

/**
 * R-10.2: draws a frame already laid out (`layoutAnnotations`): clears the
 * layer, then the selection, the leader lines and the text, in that order,
 * so every text sits on its background over the lines. The renderer reuses
 * a layout while nothing it depends on has changed. Leaves `ctx.font` the
 * count badges' font.
 */
export function paintAnnotations(ctx: Context2D, layout: AnnotationLayout, size: { width: number; height: number }): void {
  ctx.clearRect(0, 0, size.width, size.height);
  drawSelection(ctx, layout.selected);
  drawLeaders(ctx, layout.leaders);
  drawTexts(ctx, layout.texts);
  ctx.font = SMALL_FONT;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
}

/** A relationship's count badge: its text and colour, centred at (x, y), `width` CSS px wide. */
export interface CountBadge {
  text: string;
  color: string;
  x: number;
  y: number;
  width: number;
  /** R-10.2: a number (the default) or, for a count of 1, a pip. */
  shape?: BadgeShape;
  /** R-10.2: the relationship it counts (`AggregateEdge.id`). */
  edge?: string;
  /** R-10.2: the count it stands for, exactly as the relationship has it. */
  count?: number;
}

/**
 * The count badges to draw, in paint order, placed so that none overlaps
 * another or any text (`layoutAnnotations`).
 */
export function countBadges(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
  curves: readonly Curve[] | undefined,
  cache: TextCache,
): CountBadge[] {
  return layoutAnnotations(ctx, scene, projection, size, curves, cache).badges;
}

// ── R-10.1: annotation layout ──────────────────────────────────────────

/** What is selected, as the renderer draws it: a group, a symbol or a relationship. */
export type OverviewSelection = { type: "group"; id: string } | { type: "symbol"; id: number } | { type: "aggregate"; id: string };

/**
 * R-10.2: how a visible group with no room for its title beside its disc is
 * identified. `hybrid` (the product's): its title away from the disc, joined
 * by a leader line, for a few of the largest where there is whitespace;
 * every other one a numbered marker, named in the map key. `leaders` and
 * `markers` are the two prototypes it was chosen over, kept for the
 * comparison; `none` is R-10.1 (a title beside the disc, or nothing).
 */
export type IdentifyMode = "hybrid" | "leaders" | "markers" | "none";
export const DEFAULT_IDENTIFY: IdentifyMode = "hybrid";
/** In `hybrid`, at most this many leader-line titles per frame; the rest are numbered. */
export const HYBRID_LEADERS = 12;
/**
 * In `hybrid`, this many of the largest groups with no room even for a number
 * are tried for a name on a line. A bound on the work of a frame, not only on
 * the lines drawn.
 */
export const HYBRID_LAST_LEADERS = 24;
/** R-10.2: this many of the largest counts are placed before group numbers. */
export const PRIORITY_COUNTS = 8;

/** What a frame's annotations depend on besides the scene. */
export interface AnnotationExtras {
  /** Ringed, and named whatever else is on screen. */
  selection?: OverviewSelection | null;
  /** A symbol whose name is always shown (a TRACE or BLAST origin). */
  forced?: number | null;
  /** R-10.2: how groups without room for a nearby title are identified (`hybrid` by default). */
  identify?: IdentifyMode;
  /**
   * R-10.2 performance: the camera is moving. A number is tried on its disc,
   * inside its open group or touching its rim only (not off the rim on a
   * line), and no title is moved onto a leader line: the frame stays as
   * cheap as R-10.1's while the map moves. Nothing placed overlaps either way;
   * the renderer lays out in full once the camera rests (`MOTION_REST_MS`).
   */
  moving?: boolean;
}

/** A box in viewport pixels. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One line of text, placed: where it is drawn, how, and the box it reserves (its background). */
export interface PlacedText {
  text: string;
  x: number;
  y: number;
  font: string;
  color: string;
  align: "center" | "left" | "right";
  box: Box;
  /** How opaque its background is (0: none). */
  backing: number;
  /** R-10.2: the group it names or numbers, when it is a group's title or marker. */
  group?: string;
  /** R-10.2: a numbered group marker (drawn outlined, so it is not read as a count). */
  marker?: boolean;
}

/** R-10.2: a leader line from a group's disc (`from`, on its rim) to its title or marker (`to`, on the text's box). */
export interface Leader {
  from: Point;
  to: Point;
  group: string;
}

/**
 * R-10.2: how one group drawn on screen is identified in a frame: `title`,
 * named beside or inside its disc; `leader`, named away from it and joined
 * to it by a line; `marker`, numbered on the map and named in the map key;
 * `selected`, named as the selection; `unmarked`, none of these fits here
 * (it is still listed in the map key, and named when pointed at or selected).
 */
export interface GroupIdentity {
  id: string;
  how: "title" | "leader" | "marker" | "selected" | "unmarked";
  /** The group's number in the scene (`groupNumbers`). */
  number: number;
  role: "collapsed" | "container";
}

/** How many annotations were drawn and how many were left out to avoid overlap, this frame. */
export interface AnnotationStats {
  /** Groups named (beside, inside, by a leader, or as the selection) and not. */
  groupTitles: { shown: number; hidden: number };
  /** R-10.2: of the groups not named, those numbered and those with no room even for a number. */
  groupMarkers: { shown: number; unmarked: number };
  /** R-10.2: titles joined to their disc by a leader line. */
  leaders: number;
  symbolLabels: { shown: number; hidden: number };
  counts: { shown: number; hidden: number };
  /** Symbols too close together on screen to tell apart at this zoom, and the groups holding them. */
  packedSymbols: number;
  packedGroups: number;
}

/** What `drawSelection` rings. */
export type SelectedShape =
  | { type: "disc"; x: number; y: number; r: number }
  | { type: "symbol"; x: number; y: number; r: number }
  | { type: "curve"; curve: Curve; width: number }
  | null;

export interface AnnotationLayout {
  texts: PlacedText[];
  badges: CountBadge[];
  selected: SelectedShape;
  stats: AnnotationStats;
  /** R-10.2: leader lines, drawn under the text. */
  leaders: Leader[];
  /** R-10.2: every group drawn on screen and how it is identified, in layout order. */
  identities: GroupIdentity[];
}

/** The selection's ring: a dark halo under a light ring, so it reads on any fill. */
export const SELECTION_COLOR = "#ffe08a";
const SELECTION_HALO = "#0b0d12";
const TEXT_BACKGROUND = "#11141a";
/** R-10.2: group markers and leader lines, in a colour no count, kind or selection uses. */
export const MARKER_COLOR = "#9cc3ff";
const MARKER_BACKGROUND = "#17233a";
/** How far a number may overhang its disc's rim on each side and still be drawn on the disc (R-10.2). */
const MARKER_OVERHANG_PX = 2;
/** Small enough that a three-digit number fits on an 18 px disc (a packed file at a fit, R-10.2). */
const MARKER_FONT = "bold 9px ui-sans-serif, system-ui, sans-serif";
/** The longest a title outside its disc, or a symbol's name, may be on screen. */
const OUTSIDE_TITLE_MAX_PX = 150;
const SYMBOL_LABEL_MAX_PX = 170;
/** At most this many symbols on screen are considered for a name, per frame. */
const SYMBOL_LABEL_CANDIDATES = 1500;
const CELL_PX = 48;

interface Segment {
  a: Point;
  b: Point;
}

/** True when segment a→b passes through the inside of box `o` (Liang–Barsky). */
export function segmentHitsBox(a: Point, b: Point, o: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  // Strictly inside: a segment along an edge, or ending on it, does not hit.
  const e = 1e-6;
  if (!clip(-dx, a.x - (o.x + e))) return false;
  if (!clip(dx, o.x + o.w - e - a.x)) return false;
  if (!clip(-dy, a.y - (o.y + e))) return false;
  if (!clip(dy, o.y + o.h - e - a.y)) return false;
  return t1 - t0 > 1e-9;
}

/** True when segments a→b and c→d cross (touching at an end does not count). */
export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const cross = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/**
 * Boxes (and, R-10.2, lines) placed so far, in a grid, to test a new box or
 * line against its neighbours only.
 */
export class Occupancy {
  private readonly cells = new Map<number, Box[]>();
  private readonly lines = new Map<number, Segment[]>();

  constructor(readonly width: number, readonly height: number) {}

  private each(b: Box, visit: (key: number) => boolean | void): void {
    const x0 = Math.floor(b.x / CELL_PX) + 512;
    const x1 = Math.floor((b.x + b.w) / CELL_PX) + 512;
    const y0 = Math.floor(b.y / CELL_PX) + 512;
    const y1 = Math.floor((b.y + b.h) / CELL_PX) + 512;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (visit(x * 4096 + y) === false) return;
  }

  /**
   * True when `b` lies wholly in the viewport and overlaps nothing placed
   * (but `ignore`, a group's own disc for its marker) and no line.
   */
  free(b: Box, ignore: Box | null = null): boolean {
    if (b.x < 0 || b.y < 0 || b.x + b.w > this.width || b.y + b.h > this.height) return false;
    // Inlined (no closure, no allocation): this runs for every candidate place of every label (R-10.2 performance).
    const bx1 = b.x + b.w;
    const by1 = b.y + b.h;
    const x0 = Math.floor(b.x / CELL_PX) + 512;
    const x1 = Math.floor(bx1 / CELL_PX) + 512;
    const y0 = Math.floor(b.y / CELL_PX) + 512;
    const y1 = Math.floor(by1 / CELL_PX) + 512;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = x * 4096 + y;
        const boxes = this.cells.get(key);
        if (boxes !== undefined) {
          for (let i = 0; i < boxes.length; i++) {
            const o = boxes[i] as Box;
            if (o !== ignore && b.x < o.x + o.w && o.x < bx1 && b.y < o.y + o.h && o.y < by1) return false;
          }
        }
        const segments = this.lines.get(key);
        if (segments !== undefined) {
          for (let i = 0; i < segments.length; i++) {
            const g = segments[i] as Segment;
            if (segmentHitsBox(g.a, g.b, b)) return false;
          }
        }
      }
    }
    return true;
  }

  add(b: Box): void {
    this.each(b, (key) => {
      const list = this.cells.get(key);
      if (list === undefined) this.cells.set(key, [b]);
      else list.push(b);
    });
  }

  /** R-10.2: takes back a box placed with `add` (the same object). */
  remove(b: Box): void {
    this.each(b, (key) => {
      const list = this.cells.get(key);
      const i = list?.indexOf(b) ?? -1;
      if (list !== undefined && i >= 0) list.splice(i, 1);
    });
  }

  /** R-10.2: true when the line a→b crosses no placed box (but `ignore`) and no placed line. */
  segmentFree(a: Point, b: Point, ignore: Box | null = null): boolean {
    const r = segmentBox(a, b);
    const x0 = Math.floor(r.x / CELL_PX) + 512;
    const x1 = Math.floor((r.x + r.w) / CELL_PX) + 512;
    const y0 = Math.floor(r.y / CELL_PX) + 512;
    const y1 = Math.floor((r.y + r.h) / CELL_PX) + 512;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = x * 4096 + y;
        const boxes = this.cells.get(key);
        if (boxes !== undefined) {
          for (let i = 0; i < boxes.length; i++) {
            const o = boxes[i] as Box;
            if (o !== ignore && segmentHitsBox(a, b, o)) return false;
          }
        }
        const segments = this.lines.get(key);
        if (segments !== undefined) {
          for (let i = 0; i < segments.length; i++) {
            const g = segments[i] as Segment;
            if (segmentsCross(a, b, g.a, g.b)) return false;
          }
        }
      }
    }
    return true;
  }

  /** R-10.2: a line nothing placed later may cover or cross. */
  addSegment(a: Point, b: Point): Segment {
    const s = { a, b };
    this.each(segmentBox(a, b), (key) => {
      const list = this.lines.get(key);
      if (list === undefined) this.lines.set(key, [s]);
      else list.push(s);
    });
    return s;
  }

  /** Takes back a line placed with `addSegment` (what it returned). */
  removeSegment(s: Segment): void {
    this.each(segmentBox(s.a, s.b), (key) => {
      const list = this.lines.get(key);
      const i = list?.indexOf(s) ?? -1;
      if (list !== undefined && i >= 0) list.splice(i, 1);
    });
  }

  /** Puts back a line taken with `removeSegment`. */
  restoreSegment(s: Segment): void {
    this.each(segmentBox(s.a, s.b), (key) => void this.lines.get(key)?.push(s));
  }
}

function segmentBox(a: Point, b: Point): Box {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

const LINE_HEIGHT = { [FONT]: 14, [SMALL_FONT]: 13, [MARKER_FONT]: 12 } as Record<string, number>;

function boxFor(x: number, y: number, width: number, font: string, align: PlacedText["align"]): Box {
  const h = LINE_HEIGHT[font] ?? 13;
  const left = align === "center" ? x - width / 2 : align === "left" ? x : x - width;
  return { x: left - 2, y: y - h / 2, w: width + 4, h };
}

/** The point of box `b` nearest to `p`. */
function nearestOnBox(b: Box, p: Point): Point {
  return { x: Math.max(b.x, Math.min(p.x, b.x + b.w)), y: Math.max(b.y, Math.min(p.y, b.y + b.h)) };
}

/** The point at `t` along a quadratic curve. */
function curveAt(curve: Curve, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * curve.start.x + 2 * u * t * curve.control.x + t * t * curve.end.x,
    y: u * u * curve.start.y + 2 * u * t * curve.control.y + t * t * curve.end.y,
  };
}

/** Where along its curve a count badge may go: the middle first, then either side of it. */
const BADGE_POSITIONS = [0.5, 0.38, 0.62, 0.28, 0.72];
/** A pip is small: it may also go nearer the ends. */
const PIP_POSITIONS = [0.5, 0.38, 0.62, 0.28, 0.72, 0.2, 0.8];

/** Eight directions, sideways first (a title reads along the line), then up and down, then diagonals. */
const DIRECTIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [Math.SQRT1_2, Math.SQRT1_2],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [Math.SQRT1_2, -Math.SQRT1_2],
  [-Math.SQRT1_2, -Math.SQRT1_2],
];
/** Gaps between a disc's rim and a leader-line title, nearest first. */
const LEADER_GAPS = [14, 26, 42, 64];
/** The same for a group with no number either: a longer line is better than nothing on the map. */
const LAST_LEADER_GAPS = [...LEADER_GAPS, 90, 120, 160];
/** Gaps between a disc's rim and a marker joined to it by a line. */
const MARKER_GAPS = [8, 16, 28, 44, 64, 90];
/**
 * A number placed off its disc (touching the rim, or joined to it by a line)
 * keeps this far from every other group's disc (R-10.2 visual correction: in
 * the browser matrix a number touching its own disc could sit flush against a
 * neighbour's, which read as the neighbour's number). So does a number inside
 * its own open group (it could otherwise sit on a child's disc). A number
 * centred on its own collapsed disc reads as that group's and is exempt; it
 * may come near another disc but never onto it.
 */
export const MARKER_CLEARANCE_PX = 3;
/**
 * Sixteen directions for the farther markers (R-10.2 visual correction: on
 * Airflow's providers at a fit, a quarter of the small discs round a folder's
 * rim found no free place within 44 px in eight directions, beside open
 * whitespace a little further out).
 */
const DIRECTIONS16: readonly (readonly [number, number])[] = [
  ...DIRECTIONS,
  ...[1, 3, 5, 7, 9, 11, 13, 15].map((k): readonly [number, number] => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]),
];

/**
 * Lays out every annotation of a frame so that no two overlap and none is
 * cut by the viewport's edge, in priority order:
 *
 * 1. the selected element's name (always, beside its ring; for a
 *    relationship, its count and kind at its middle, R-10.2);
 * 2. group titles, largest group first: inside the disc when it is large
 *    enough (with its figures when larger still), otherwise outside it,
 *    below, above, right or left, whichever is free (R-10 drew no title on a
 *    small disc at all); then the containers' titles;
 * 3. R-10.2: every group still without a title is identified
 *    (`IdentifyMode`): by its title away from the disc joined by a leader
 *    line, or by its number (`groupNumbers`) on or beside the disc, joined
 *    by a short line when it cannot touch it; the map key names the number;
 * 4. relationship count badges, at the middle of their curve or slid along
 *    it to a free place; a count of 1 is a pip (R-10.2);
 * 5. symbol names, beside the symbol, result symbols first.
 *
 * Symbols, and discs too small to hold a title, are obstacles: no text is
 * placed over them, and no leader line crosses them. Every text gets a
 * background, so a line under it never runs through its letters. What does
 * not fit is left out and counted (`AnnotationStats`), and the count is
 * disclosed on the map (`drawDisclosure`). Nothing here moves an element.
 */
export function layoutAnnotations(
  ctx: Context2D,
  scene: OverviewScene,
  projection: Projection,
  size: { width: number; height: number },
  curves: readonly Curve[] | undefined,
  cache: TextCache,
  extras: AnnotationExtras = {},
): AnnotationLayout {
  const selection = extras.selection ?? null;
  const identify = extras.identify ?? DEFAULT_IDENTIFY;
  const moving = extras.moving === true;
  const occupied = new Occupancy(size.width, size.height);
  const texts: PlacedText[] = [];
  const leaders: Leader[] = [];
  const identities = new Map<string, GroupIdentity>();
  const numbers = cache.numbers(scene);
  const stats: AnnotationStats = {
    groupTitles: { shown: 0, hidden: 0 },
    groupMarkers: { shown: 0, unmarked: 0 },
    leaders: 0,
    symbolLabels: { shown: 0, hidden: 0 },
    counts: { shown: 0, hidden: 0 },
    packedSymbols: 0,
    packedGroups: 0,
  };
  const onScreen = (c: Point, r: number) => !(c.x + r < 0 || c.y + r < 0 || c.x - r > size.width || c.y - r > size.height);
  const measure = (font: string, text: string) => cache.measure(ctx, font, text);
  const place = (
    text: string,
    x: number,
    y: number,
    font: string,
    color: string,
    align: PlacedText["align"],
    backing: number,
    force = false,
    group?: string,
  ): boolean => {
    ctx.font = font;
    const box = boxFor(x, y, measure(font, text), font, align);
    if (!force && !occupied.free(box)) return false;
    occupied.add(box);
    texts.push({ text, x, y, font, color, align, box, backing, ...(group === undefined ? {} : { group }) });
    return true;
  };
  const fitted = (font: string, text: string, max: number) => {
    ctx.font = font;
    return truncate(ctx, cache, font, text, max);
  };
  const open = new Set(scene.discs.filter((d) => d.role === "container").map((d) => d.group.id));
  /**
   * A group's title from its longest form to its shortest. Inside its open
   * parent, whose ring is drawn, the shortest is its name within that parent:
   * "google" in "providers", where every "providers/…" cut off reads the same.
   */
  const formsOf = (disc: GroupDisc): readonly string[] => {
    const { forms } = cache.lines(disc);
    const { parent, label } = disc.group;
    return parent !== null && open.has(parent) && !forms.includes(label) ? [...forms, label] : forms;
  };
  /** The longest form of a title that fits whole; the name cut off when even that is too long. */
  const fittedForm = (font: string, forms: readonly string[], max: number) =>
    forms.find((form) => measure(font, form) <= max) ?? fitted(font, forms[forms.length - 1] ?? "", max);
  const identified = (disc: GroupDisc, how: GroupIdentity["how"]) => {
    identities.set(disc.group.id, { id: disc.group.id, how, number: numbers.get(disc.group.id) ?? 0, role: disc.role });
  };

  // The disclosure's strip, bottom left, is kept clear.
  occupied.add({ x: 0, y: size.height - 18, w: Math.min(size.width, 560), h: 18 });

  // Symbols are obstacles, and some are packed too closely to tell apart.
  const symbols: { key: string; attributes: OverviewNodeAttributes; c: Point; r: number }[] = [];
  const packedIn = new Set<string>();
  scene.graph.forEachNode((key, attributes) => {
    if (attributes.element !== "symbol") return;
    const c = projection.toViewport(attributes);
    const r = projection.symbolRadiusOf?.(attributes) ?? projection.symbolRadius;
    if (!onScreen(c, r)) return;
    symbols.push({ key, attributes, c, r });
    const spacing = (attributes as { spacing?: number }).spacing;
    if (spacing !== undefined && spacing * projection.scale < PACKED_SPACING_PX) {
      stats.packedSymbols += 1;
      packedIn.add(attributes.group);
    }
  });
  stats.packedGroups = packedIn.size;
  for (const s of symbols) occupied.add({ x: s.c.x - s.r - 1, y: s.c.y - s.r - 1, w: 2 * s.r + 2, h: 2 * s.r + 2 });

  // Discs, projected once; small ones are obstacles too (each keeps its box, so its own marker may cover it).
  const discs = scene.discs.map((disc) => ({ disc, c: projection.toViewport(disc.group.region), r: disc.group.region.r * projection.scale }));
  const discBox = new Map<string, Box>();
  // Each visible collapsed disc, widened by MARKER_CLEARANCE_PX: a number may not fall in another group's.
  const clearance = new Occupancy(size.width, size.height);
  const clearOf = new Map<string, Box>();
  // The same discs unwidened: a number centred on its own disc may come near another, never onto it.
  const bare = new Occupancy(size.width, size.height);
  const bareOf = new Map<string, Box>();
  for (const d of discs) {
    if (d.disc.role === "collapsed" && d.r >= 0.5 && d.r < TITLE_MIN_RADIUS_PX && onScreen(d.c, d.r)) {
      const box = { x: d.c.x - d.r, y: d.c.y - d.r, w: 2 * d.r, h: 2 * d.r };
      discBox.set(d.disc.group.id, box);
      occupied.add(box);
    }
    if (d.disc.role === "collapsed" && d.r >= 0.5 && onScreen(d.c, d.r)) {
      const k = MARKER_CLEARANCE_PX;
      const wide = { x: d.c.x - d.r - k, y: d.c.y - d.r - k, w: 2 * (d.r + k), h: 2 * (d.r + k) };
      clearOf.set(d.disc.group.id, wide);
      clearance.add(wide);
      const box = { x: d.c.x - d.r, y: d.c.y - d.r, w: 2 * d.r, h: 2 * d.r };
      bareOf.set(d.disc.group.id, box);
      bare.add(box);
    }
  }

  // 1. The selection: its ring, and its name beside it, always.
  let selected: SelectedShape = null;
  let selectedEdge: string | null = null;
  if (selection !== null) {
    if (selection.type === "group") {
      const d = discs.find((x) => x.disc.group.id === selection.id);
      if (d !== undefined && d.r >= 0.5 && onScreen(d.c, d.r)) {
        selected = { type: "disc", x: d.c.x, y: d.c.y, r: d.r };
        const forms = formsOf(d.disc);
        if (d.r < TITLE_MIN_RADIUS_PX || d.disc.role === "container") {
          // Its title is placed below with the others; here it is forced, so it is never left out.
          const text = fittedForm(SMALL_FONT, forms, OUTSIDE_TITLE_MAX_PX);
          const below = d.disc.role === "container" ? d.c.y - d.r - 9 : d.c.y + d.r + 9;
          if (text !== "") place(text, d.c.x, Math.max(8, Math.min(size.height - 26, below)), SMALL_FONT, SELECTION_COLOR, "center", 0.85, true, d.disc.group.id);
          identified(d.disc, "selected");
        }
      }
    } else if (selection.type === "symbol") {
      const s = symbols.find((x) => x.attributes.nodeId === selection.id);
      if (s !== undefined) {
        selected = { type: "symbol", x: s.c.x, y: s.c.y, r: s.r };
        const label = s.attributes.label;
        if (label !== null) {
          const text = fitted(SMALL_FONT, label, SYMBOL_LABEL_MAX_PX);
          const right = s.c.x + s.r + 6 + measure(SMALL_FONT, text) <= size.width;
          place(text, right ? s.c.x + s.r + 6 : s.c.x - s.r - 6, s.c.y, SMALL_FONT, SELECTION_COLOR, right ? "left" : "right", 0.85, true);
        }
      }
    } else {
      const i = scene.relationships.findIndex((v) => v.edge.id === selection.id);
      const view = scene.relationships[i];
      if (view !== undefined) {
        const curve = curves?.[i] ?? relationshipCurve(scene, view, projection);
        selected = { type: "curve", curve, width: view.width };
        selectedEdge = view.edge.id;
        // R-10.2: its exact count and kind, at its middle, always (a pip or badge says less).
        const m = curveMidpoint(curve);
        if (onScreen(m, 0)) {
          const text = countNoun(view.edge.kind, view.edge.count);
          const w = measure(SMALL_FONT, text);
          const x = Math.max(w / 2 + 3, Math.min(size.width - w / 2 - 3, m.x));
          const y = Math.max(9, Math.min(size.height - 27, m.y));
          place(text, x, y, SMALL_FONT, SELECTION_COLOR, "center", 0.9, true);
          stats.counts.shown += 1;
        }
      }
    }
  }
  const selectedGroup = selection?.type === "group" ? selection.id : null;

  // 2. Group titles: collapsed groups, largest first; then containers.
  const collapsed = discs
    .filter((d) => d.disc.role === "collapsed" && d.r >= 0.5 && onScreen(d.c, d.r))
    .sort((a, b) => b.r - a.r);
  const untitled: typeof discs = [];
  /** Names placed beside small discs, lengthened to their whole title at the end where there is room. */
  const names: { placed: PlacedText; forms: readonly string[] }[] = [];
  for (const entry of collapsed) {
    const { disc, c, r } = entry;
    const lines = { ...cache.lines(disc), forms: formsOf(disc) };
    if (r >= TITLE_MIN_RADIUS_PX) {
      const width = r * 1.6;
      const counted = disc.mark !== undefined && !disc.mark.container;
      const wanted = r >= BADGE_MIN_RADIUS_PX ? [lines.title, ...lines.badges] : counted ? [lines.title, lines.badges[0] ?? ""] : [lines.title];
      // The block shrinks from the bottom until it fits; the title is the last to go.
      let shown = false;
      for (let n = wanted.length; n >= 1 && !shown; n--) {
        const block = wanted.slice(0, n);
        // 14 px a line: the title's box is 14 px high, a figure's 13, so no two touch.
        const top = c.y - ((block.length - 1) * 14) / 2;
        const items = block.map((line, i) => {
          const font = i === 0 ? FONT : SMALL_FONT;
          const text = i === 0 ? fittedForm(font, lines.forms, width) : fitted(font, line, width);
          const color = i === 0 ? "#e6e8ec" : counted && i === 1 && disc.mark !== undefined ? MARK_COLORS[disc.mark.kind] : "#b7bdc8";
          return { text, font, color, y: top + i * 14 };
        });
        if (items[0]?.text === "") break;
        const boxes = items.map((it) => {
          ctx.font = it.font;
          return boxFor(c.x, it.y, measure(it.font, it.text), it.font, "center");
        });
        if (boxes.every((b) => occupied.free(b))) {
          items.forEach((it, i) => {
            occupied.add(boxes[i] as Box);
            texts.push({ text: it.text, x: c.x, y: it.y, font: it.font, color: it.color, align: "center", box: boxes[i] as Box, backing: 0.55, ...(i === 0 ? { group: disc.group.id } : {}) });
          });
          shown = true;
        }
      }
      if (!shown && disc.group.id === selectedGroup) {
        // The selection is always named: its title alone, on its disc, if that lies in view.
        const text = fittedForm(FONT, lines.forms, width);
        ctx.font = FONT;
        const box = boxFor(c.x, c.y, measure(FONT, text), FONT, "center");
        if (text !== "" && box.x >= 0 && box.y >= 0 && box.x + box.w <= size.width && box.y + box.h <= size.height) {
          place(text, c.x, c.y, FONT, SELECTION_COLOR, "center", 0.85, true, disc.group.id);
          stats.groupTitles.shown += 1;
          identified(disc, "selected");
          continue;
        }
      }
      if (shown) {
        stats.groupTitles.shown += 1;
        identified(disc, "title");
      } else untitled.push(entry);
      continue;
    }
    if (disc.group.id === selectedGroup) {
      stats.groupTitles.shown += 1;
      continue;
    }
    // A small disc: its name outside it, where there is room. The rest of its title is added at the end
    // where it still fits, so one group's long title never takes the place of its neighbours' names.
    const text = fitted(SMALL_FONT, lines.forms[lines.forms.length - 1] ?? "", OUTSIDE_TITLE_MAX_PX);
    const w = measure(SMALL_FONT, text);
    const candidates: [number, number, PlacedText["align"]][] = [
      [c.x, c.y + r + 9, "center"],
      [c.x, c.y - r - 9, "center"],
      [c.x + r + 5, c.y, "left"],
      [c.x - r - 5, c.y, "right"],
    ];
    const ok = text !== "" && w > 0 && candidates.some(([x, y, align]) => place(text, x, y, SMALL_FONT, "#d4d8df", align, 0.8, false, disc.group.id));
    if (ok) {
      stats.groupTitles.shown += 1;
      identified(disc, "title");
      names.push({ placed: texts[texts.length - 1] as PlacedText, forms: lines.forms });
    } else untitled.push(entry);
  }
  const openUntitled: typeof discs = [];
  for (const entry of discs) {
    const { disc, c, r } = entry;
    if (disc.role !== "container" || r < 0.5 || !onScreen(c, r) || disc.group.id === selectedGroup) continue;
    if (r < TITLE_MIN_RADIUS_PX) {
      // R-10.2: an open group too small for a title inside its rim is identified below, like a small collapsed one.
      openUntitled.push(entry);
      continue;
    }
    // A container's title sits just inside its top edge (or, off screen, at the top of the view).
    const text = fittedForm(SMALL_FONT, formsOf(disc), r * 1.6);
    const y = Math.max(9, c.y - r + 10);
    if (text !== "" && place(text, c.x, y, SMALL_FONT, "#9aa3b2", "center", 0.5, false, disc.group.id)) {
      stats.groupTitles.shown += 1;
      identified(disc, "title");
    } else openUntitled.push(entry);
  }

  // The selected relationship stays visible: nothing placed from here on covers or crosses it.
  if (selected !== null && selected.type === "curve") {
    let prev = selected.curve.start;
    for (let k = 1; k <= 12; k++) {
      const next = curveAt(selected.curve, k / 12);
      occupied.addSegment(prev, next);
      prev = next;
    }
  }

  // 3. R-10.2: every group still unnamed is identified: a title on a leader line, or a number.
  /** The numbers placed, each with its line when it is off its disc: the hybrid may replace one by a title. */
  const markerOf = new Map<string, { text: PlacedText; line: { leader: Leader; segment: Segment } | null }>();
  const leaderTitle = (entry: (typeof discs)[number], gaps: readonly number[] = LEADER_GAPS, directions = DIRECTIONS, short = false): boolean => {
    const { disc, c, r } = entry;
    const forms = formsOf(disc);
    const text = fittedForm(SMALL_FONT, short ? forms.slice(-1) : forms, OUTSIDE_TITLE_MAX_PX);
    if (text === "") return false;
    const w = measure(SMALL_FONT, text);
    const own = discBox.get(disc.group.id) ?? null;
    const marked = markerOf.get(disc.group.id);
    if (marked !== undefined) {
      // Promoting a marker: the line may start on the disc under it, so the marker's box is lifted first.
      occupied.remove(marked.text.box);
      if (marked.line !== null) occupied.removeSegment(marked.line.segment);
    }
    for (const gap of gaps) {
      for (const [ux, uy] of directions) {
        const ax = c.x + (r + gap) * ux;
        const ay = c.y + (r + gap) * uy;
        const align: PlacedText["align"] = ux > 0.3 ? "left" : ux < -0.3 ? "right" : "center";
        const y = Math.abs(uy) > 0.9 ? ay + Math.sign(uy) * 7 : ay;
        const box = boxFor(ax, y, w, SMALL_FONT, align);
        if (!occupied.free(box)) continue;
        const from = { x: c.x + r * ux, y: c.y + r * uy };
        const to = nearestOnBox(box, from);
        if (!occupied.segmentFree(from, to, own)) continue;
        occupied.add(box);
        occupied.addSegment(from, to);
        texts.push({ text, x: ax, y, font: SMALL_FONT, color: "#d4d8df", align, box, backing: 0.8, group: disc.group.id });
        leaders.push({ from, to, group: disc.group.id });
        if (marked !== undefined) {
          // The number and its line go: the key lists only the numbers of groups without a name on the map.
          texts.splice(texts.indexOf(marked.text), 1);
          if (marked.line !== null) leaders.splice(leaders.indexOf(marked.line.leader), 1);
          markerOf.delete(disc.group.id);
        }
        return true;
      }
    }
    if (marked !== undefined) {
      occupied.add(marked.text.box);
      if (marked.line !== null) occupied.restoreSegment(marked.line.segment);
    }
    return false;
  };
  const numberMarker = (entry: (typeof discs)[number]): boolean => {
    const { disc, c, r } = entry;
    const text = String(numbers.get(disc.group.id) ?? 0);
    const tw = measure(MARKER_FONT, text);
    const w = tw + 4;
    const h = LINE_HEIGHT[MARKER_FONT] as number;
    const own = discBox.get(disc.group.id) ?? null;
    const at = (x: number, y: number) => boxFor(x, y, tw, MARKER_FONT, "center");
    const mine = clearOf.get(disc.group.id) ?? null;
    const clear = (box: Box): boolean => {
      const glyphs = { x: box.x + 2, y: box.y, w: Math.max(0, box.w - 4), h: box.h };
      return clearance.free(glyphs, mine);
    };
    const touchesNoOther = (box: Box): boolean => {
      const glyphs = { x: box.x + 2, y: box.y, w: Math.max(0, box.w - 4), h: box.h };
      return bare.free(glyphs, bareOf.get(disc.group.id) ?? null);
    };
    const accept = (x: number, y: number, box: Box, from: Point | null): void => {
      occupied.add(box);
      const placed: PlacedText = { text, x, y, font: MARKER_FONT, color: MARKER_COLOR, align: "center", box, backing: 0.92, group: disc.group.id, marker: true };
      texts.push(placed);
      if (from === null) {
        markerOf.set(disc.group.id, { text: placed, line: null });
        return;
      }
      const to = nearestOnBox(box, from);
      const leader = { from, to, group: disc.group.id };
      leaders.push(leader);
      markerOf.set(disc.group.id, { text: placed, line: { leader, segment: occupied.addSegment(from, to) } });
    };
    // On the disc, when the marker is no more than 2 px wider than it each side (a collapsed group:
    // nothing inside it is drawn; its neighbours' boxes are obstacles, so the overhang never covers one).
    if (disc.role === "collapsed" && 2 * r + MARKER_OVERHANG_PX * 2 >= w && 2 * r + 2 >= h) {
      const box = at(c.x, c.y);
      if (occupied.free(box, own) && touchesNoOther(box)) {
        accept(c.x, c.y, box, null);
        return true;
      }
    }
    // An open group: inside its rim, where none of its symbols is (they are obstacles).
    if (disc.role === "container" && 2 * r >= Math.max(w, h) + 4) {
      const inner = r - Math.hypot(w / 2, h / 2) - 1;
      const spots: [number, number][] = [[0, 0]];
      if (inner > 0) for (const [ux, uy] of DIRECTIONS) spots.push([ux * inner, uy * inner]);
      for (const [dx, dy] of spots) {
        const box = at(c.x + dx, c.y + dy);
        if (occupied.free(box) && clear(box)) {
          accept(c.x + dx, c.y + dy, box, null);
          return true;
        }
      }
    }
    // Touching its rim: the box's nearest edge or corner 1 px off the rim, in each of eight directions.
    for (const [ux, uy] of DIRECTIONS) {
      const x = c.x + (r + 1) * ux + Math.sign(ux) * (w / 2);
      const y = c.y + (r + 1) * uy + Math.sign(uy) * (h / 2);
      const box = at(x, y);
      if (occupied.free(box, own) && clear(box)) {
        accept(x, y, box, null);
        return true;
      }
    }
    // A little way off, joined to the rim by a line (not while the camera moves).
    if (moving) return false;
    for (const gap of MARKER_GAPS) {
      for (const [ux, uy] of gap >= 28 ? DIRECTIONS16 : DIRECTIONS) {
        const reach = r + gap + Math.abs(ux) * (w / 2) + Math.abs(uy) * (h / 2);
        const x = c.x + reach * ux;
        const y = c.y + reach * uy;
        const box = at(x, y);
        if (!occupied.free(box) || !clear(box)) continue;
        const from = { x: c.x + r * ux, y: c.y + r * uy };
        if (!occupied.segmentFree(from, nearestOnBox(box, from), own)) continue;
        accept(x, y, box, from);
        return true;
      }
    }
    return false;
  };
  // 4. Count badges, slid along their curve to a free place; a count of 1 is a pip (R-10.2).
  const badges: CountBadge[] = [];
  const badgeIndex = new Map<CountBadge, number>();
  const badgeTried = new Set<number>();
  const placeBadge = (view: RelationshipView, i: number): void => {
    badgeTried.add(i);
    if (view.edge.id === selectedEdge) return;
    const text = cache.count(view);
    if (text === null) return;
    const pip = !view.edge.direct && view.edge.count === 1;
    const h = pip ? PIP_HALF : COUNT_BADGE_HALF_HEIGHT;
    const a = projection.toViewport(scene.graph.getNodeAttributes(view.source));
    const b = projection.toViewport(scene.graph.getNodeAttributes(view.target));
    const curve = curves?.[i] ?? relationshipCurve(scene, view, projection);
    const mid = curveMidpoint(curve);
    const w = pip ? 2 * PIP_HALF : cache.measure(ctx, SMALL_FONT, text) + COUNT_BADGE_PADDING;
    // Wholly off screen: nothing to show, nothing hidden.
    if (mid.x + w / 2 < 0 || mid.y + h < 0 || mid.x - w / 2 > size.width || mid.y - h > size.height) return;
    if (Math.hypot(b.x - a.x, b.y - a.y) < (pip ? PIP_MIN_LENGTH_PX : COUNT_BADGE_MIN_LENGTH_PX)) {
      stats.counts.hidden += 1;
      return;
    }
    // The structural kinds' colours are too dark to read on the badge.
    const color = view.color === "#454b55" || view.color === "#3a3f47" ? "#c8ccd4" : view.color;
    for (const t of pip ? PIP_POSITIONS : BADGE_POSITIONS) {
      const m = t === 0.5 ? mid : curveAt(curve, t);
      // A 1 px gutter: a stamped badge is snapped to device pixels and may grow by up to one.
      const box = { x: m.x - w / 2 - 1, y: m.y - h - 1, w: w + 2, h: 2 * h + 2 };
      if (occupied.free(box)) {
        occupied.add(box);
        const badge: CountBadge = { text, color, x: m.x, y: m.y, width: w, shape: pip ? "pip" : "count", edge: view.edge.id, count: view.edge.count };
        badges.push(badge);
        badgeIndex.set(badge, i);
        stats.counts.shown += 1;
        return;
      }
    }
    stats.counts.hidden += 1;
  };

  // R-10.2 visual correction: the PRIORITY_COUNTS largest counts (2 or more) are placed before any number,
  // so numbers never push the most significant counts off the map (in the browser matrix, Airflow's
  // test_scheduler_job at a fit drew none of its 5 counts after numbering). Paint order stays the scene's.
  scene.relationships
    .map((view, i) => ({ view, i }))
    .filter(({ view }) => view.edge.direct || view.edge.count >= 2)
    .sort((x, y) => y.view.edge.count - x.view.edge.count || x.i - y.i)
    .slice(0, PRIORITY_COUNTS)
    .forEach(({ view, i }) => placeBadge(view, i));

  // Prototype A titles every group it can by a leader line, before the counts; B and the hybrid number them.
  const unnamed = [...untitled, ...openUntitled];
  for (const entry of unnamed) {
    if (identify === "leaders" && leaderTitle(entry)) {
      identified(entry.disc, "leader");
    } else if ((identify === "markers" || identify === "hybrid") && numberMarker(entry)) {
      identified(entry.disc, "marker");
    } else {
      identified(entry.disc, "unmarked");
    }
  }

  // The other counts and the pips, in scene order, where the numbers left room.
  scene.relationships.forEach((view, i) => {
    if (!badgeTried.has(i)) placeBadge(view, i);
  });
  badges.sort((x, y) => (badgeIndex.get(x) ?? 0) - (badgeIndex.get(y) ?? 0));

  // The hybrid: a few of the largest numbered groups get their title instead, on a leader line,
  // where the counts left room (so a title never displaces a count). Their numbers stay in the map key.
  if (identify === "hybrid" && !moving) {
    // First the groups with no room for a number: their name, on a line. A number is kept off every other
    // group's disc, because it could be read as that group's; a name joined to its own disc cannot.
    let last = HYBRID_LAST_LEADERS;
    for (const entry of unnamed) {
      if (last === 0) break;
      if (identities.get(entry.disc.group.id)?.how !== "unmarked") continue;
      last -= 1;
      if (leaderTitle(entry, LAST_LEADER_GAPS, DIRECTIONS16, true)) identified(entry.disc, "leader");
    }
    let budget = HYBRID_LEADERS;
    for (const entry of unnamed) {
      if (budget === 0) break;
      if (identities.get(entry.disc.group.id)?.how !== "marker") continue;
      if (leaderTitle(entry)) {
        budget -= 1;
        identified(entry.disc, "leader");
      }
    }
  }
  for (const entry of unnamed) {
    const how = identities.get(entry.disc.group.id)?.how;
    if (how === "leader") {
      stats.groupTitles.shown += 1;
      stats.leaders += 1;
      continue;
    }
    stats.groupTitles.hidden += 1;
    if (how === "marker") stats.groupMarkers.shown += 1;
    else stats.groupMarkers.unmarked += 1;
  }

  // Names beside small discs grow to the longest form of their title that fits whole where the name is.
  for (const { placed, forms } of names) {
    occupied.remove(placed.box);
    for (const form of forms) {
      const w = measure(SMALL_FONT, form);
      if (form === placed.text || w > OUTSIDE_TITLE_MAX_PX) continue;
      const box = boxFor(placed.x, placed.y, w, SMALL_FONT, placed.align);
      if (box.w <= placed.box.w || !occupied.free(box)) continue;
      placed.text = form;
      placed.box = box;
      break;
    }
    occupied.add(placed.box);
  }

  // 5. Symbol names: the forced one, then the larger (result symbols are drawn larger), then in scene order.
  const ordered = symbols.filter((s) => !(selection?.type === "symbol" && s.attributes.nodeId === selection.id));
  ordered.sort((a, b) => Number(b.attributes.nodeId === extras.forced) - Number(a.attributes.nodeId === extras.forced) || b.r - a.r);
  let tried = 0;
  for (const s of ordered) {
    const label = s.attributes.label;
    if (label === null) continue;
    if (tried >= SYMBOL_LABEL_CANDIDATES) {
      stats.symbolLabels.hidden += 1;
      continue;
    }
    tried += 1;
    const text = label.length > 40 ? `${label.slice(0, 39)}…` : label;
    const w = measure(SMALL_FONT, text);
    if (w > SYMBOL_LABEL_MAX_PX) {
      stats.symbolLabels.hidden += 1;
      continue;
    }
    const gap = s.r + 3;
    const candidates: [number, number, PlacedText["align"]][] = [
      [s.c.x + gap, s.c.y, "left"],
      [s.c.x - gap, s.c.y, "right"],
      [s.c.x, s.c.y + gap + 6, "center"],
      [s.c.x, s.c.y - gap - 6, "center"],
    ];
    const forced = s.attributes.nodeId !== undefined && s.attributes.nodeId === extras.forced;
    if (candidates.some(([x, y, align]) => place(text, x, y, SMALL_FONT, "#c8ccd4", align, 0.75)) || (forced && place(text, s.c.x + gap, s.c.y, SMALL_FONT, "#ffffff", "left", 0.85, true))) {
      stats.symbolLabels.shown += 1;
    } else stats.symbolLabels.hidden += 1;
  }

  return { texts, badges, selected, stats, leaders, identities: [...identities.values()] };
}

/** R-10.2: leader lines, thin, in the marker colour, with a dot where each meets its disc. */
export function drawLeaders(ctx: Context2D, leaders: readonly Leader[]): void {
  if (leaders.length === 0) return;
  ctx.setLineDash([]);
  ctx.beginPath();
  for (const l of leaders) {
    ctx.moveTo(l.from.x, l.from.y);
    ctx.lineTo(l.to.x, l.to.y);
  }
  ctx.strokeStyle = MARKER_COLOR;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.85;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = MARKER_COLOR;
  ctx.beginPath();
  for (const l of leaders) {
    ctx.moveTo(l.from.x + 1.75, l.from.y);
    ctx.arc(l.from.x, l.from.y, 1.75, 0, Math.PI * 2);
  }
  ctx.fill();
}

/** Draws placed text, each line on its background; a group marker also outlined (R-10.2). */
export function drawTexts(ctx: Context2D, texts: readonly PlacedText[]): void {
  ctx.textBaseline = "middle";
  for (const t of texts) {
    if (t.backing > 0) {
      ctx.globalAlpha = t.backing;
      ctx.fillStyle = t.marker === true ? MARKER_BACKGROUND : TEXT_BACKGROUND;
      ctx.fillRect(t.box.x, t.box.y, t.box.w, t.box.h);
      ctx.globalAlpha = 1;
    }
    if (t.marker === true) {
      const b = t.box;
      ctx.beginPath();
      ctx.moveTo(b.x + 0.5, b.y + 0.5);
      ctx.lineTo(b.x + b.w - 0.5, b.y + 0.5);
      ctx.lineTo(b.x + b.w - 0.5, b.y + b.h - 0.5);
      ctx.lineTo(b.x + 0.5, b.y + b.h - 0.5);
      ctx.closePath();
      ctx.strokeStyle = MARKER_COLOR;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.font = t.font;
    ctx.textAlign = t.align;
    ctx.fillStyle = t.color;
    ctx.fillText(t.text, t.x, t.y);
  }
}

/** The selection's ring (or, for a relationship, its curve drawn over in the selection colour). */
export function drawSelection(ctx: Context2D, selected: SelectedShape): void {
  if (selected === null) return;
  ctx.setLineDash([]);
  if (selected.type === "curve") {
    const { curve } = selected;
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(curve.start.x, curve.start.y);
      ctx.quadraticCurveTo(curve.control.x, curve.control.y, curve.end.x, curve.end.y);
    };
    trace();
    ctx.strokeStyle = SELECTION_HALO;
    ctx.lineWidth = selected.width + 6;
    ctx.stroke();
    trace();
    ctx.strokeStyle = SELECTION_COLOR;
    ctx.lineWidth = Math.max(2, selected.width + 1);
    ctx.stroke();
    return;
  }
  const r = selected.type === "symbol" ? selected.r + 5 : selected.r + 3;
  for (const [color, width] of [
    [SELECTION_HALO, 5],
    [SELECTION_COLOR, 2.5],
  ] as const) {
    ctx.beginPath();
    ctx.arc(selected.x, selected.y, r, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }
}

/**
 * What the layout left out, said on the map (bottom left), so that a
 * missing name or count is never silent: how many group names, symbol names
 * and counts are not shown here, and how many symbols are packed too
 * closely to tell apart at this zoom.
 */
export function disclosureText(stats: AnnotationStats): string | null {
  const parts: string[] = [];
  // R-10.2: a numbered group is identified (the map key names it); only a group with no room even for a number is unlabelled.
  const groups = stats.groupMarkers.unmarked;
  const hiddenNames = groups + stats.symbolLabels.hidden;
  if (hiddenNames > 0) {
    const names = [
      groups > 0 ? `${groups.toLocaleString("en-US")} group ${groups === 1 ? "name" : "names"}` : "",
      stats.symbolLabels.hidden > 0 ? `${stats.symbolLabels.hidden.toLocaleString("en-US")} symbol ${stats.symbolLabels.hidden === 1 ? "name" : "names"}` : "",
    ].filter(Boolean);
    parts.push(names.join(" and "));
  }
  if (stats.counts.hidden > 0) parts.push(`${stats.counts.hidden.toLocaleString("en-US")} ${stats.counts.hidden === 1 ? "count" : "counts"}`);
  const hidden = parts.length > 0 ? `Not labelled, to avoid overlap: ${parts.join(", ")}.` : "";
  const packed =
    stats.packedSymbols > 0
      ? ` ${stats.packedSymbols.toLocaleString("en-US")} ${stats.packedSymbols === 1 ? "symbol is" : "symbols are"} too close together to tell apart here.`
      : "";
  const numbered = stats.groupMarkers.shown;
  // Short, and last (R-10.2 visual corrections): at 400 px the strip is cut at its end, and what was
  // hidden matters more than what the map key, shown under the map, already lists.
  const key = numbered > 0 ? `${numbered.toLocaleString("en-US")} numbered, named in the map key.` : "";
  const text = `${hidden}${packed}`.trim();
  if (text === "") return key === "" ? null : key;
  return `${text} Zoom in, or select one, to see it.${key === "" ? "" : ` ${key}`}`;
}

/** Draws `disclosureText` in the strip the layout kept clear. */
export function drawDisclosure(ctx: Context2D, layout: AnnotationLayout, size: { width: number; height: number }, cache: TextCache): void {
  const text = disclosureText(layout.stats);
  if (text === null) return;
  ctx.font = SMALL_FONT;
  const shown = truncate(ctx, cache, SMALL_FONT, text, Math.min(size.width, 560) - 12);
  const w = cache.measure(ctx, SMALL_FONT, shown);
  ctx.globalAlpha = 0.85;
  ctx.fillStyle = TEXT_BACKGROUND;
  ctx.fillRect(0, size.height - 18, w + 12, 18);
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#b7bdc8";
  ctx.fillText(shown, 6, size.height - 9);
  ctx.textAlign = "center";
}

/**
 * R-10.2: the name of what is under the pointer, drawn over the frame (not
 * laid out with the rest: it follows the pointer and is gone when it
 * leaves). A group: its full title, and its number when one is drawn for it
 * (the renderer passes only those, so the map key always lists it). A
 * relationship: its exact count and kind, and where its evidence is. Symbols
 * are named under the pointer by Sigma.
 */
export function hoverText(hit: Hit, cache: TextCache, numbers: ReadonlyMap<string, number>): string | null {
  if (hit.type === "group") {
    const n = numbers.get(hit.disc.group.id);
    return `${n === undefined ? "" : `${n} · `}${cache.lines(hit.disc).title}`;
  }
  if (hit.type === "relationship") return `${countNoun(hit.view.edge.kind, hit.view.edge.count)} · select it for its members and evidence`;
  return null;
}

export function drawHover(
  ctx: Context2D,
  hit: Hit,
  at: Point,
  size: { width: number; height: number },
  cache: TextCache,
  numbers: ReadonlyMap<string, number>,
): void {
  const full = hoverText(hit, cache, numbers);
  if (full === null) return;
  ctx.font = SMALL_FONT;
  const text = truncate(ctx, cache, SMALL_FONT, full, Math.max(60, Math.min(420, size.width - 16)));
  const w = cache.measure(ctx, SMALL_FONT, text) + 10;
  const h = 18;
  const x = Math.max(2, Math.min(size.width - w - 2, at.x + 12));
  const y = Math.max(2, Math.min(size.height - h - 2, at.y - h - 8));
  ctx.globalAlpha = 0.95;
  ctx.fillStyle = TEXT_BACKGROUND;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#e6e8ec";
  ctx.fillText(text, x + 5, y + h / 2);
  ctx.textAlign = "center";
}

/** R-10.2: a light dashed ring round the group whose map-key entry is pointed at or focused. */
export function drawPreview(ctx: Context2D, scene: OverviewScene, projection: Projection, id: string): void {
  const disc = scene.discs.find((d) => d.group.id === id);
  if (disc === undefined) return;
  const c = projection.toViewport(disc.group.region);
  const r = Math.max(disc.group.region.r * projection.scale, 2) + 4;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
  ctx.strokeStyle = MARKER_COLOR;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.setLineDash([]);
}

/** Where a badge's top-left corner lands, in device pixels: snapped, so a stamp copies the atlas pixel for pixel. */
export function badgeOrigin(badge: CountBadge, ratio: number): { x: number; y: number } {
  return {
    x: Math.round((badge.x - badge.width / 2) * ratio),
    y: Math.round((badge.y - badgeHalf(badge.shape)) * ratio),
  };
}

/**
 * Draws the count badges on a 2D layer (after `drawTitles`): stamped from the
 * `atlas` where it has them, otherwise drawn. Returns how many.
 */
export function stampBadges(ctx: Context2D, badges: readonly CountBadge[], atlas: BadgeAtlas | undefined, ratio: number): number {
  for (const badge of badges) {
    const slot = atlas?.slot(badge.text, badge.color, badge.width, ratio, badge.shape) ?? null;
    if (slot !== null) {
      const origin = badgeOrigin(badge, ratio);
      ctx.drawImage(
        atlas?.image(),
        slot.x,
        slot.y,
        slot.width,
        slot.height,
        origin.x / ratio,
        origin.y / ratio,
        slot.width / ratio,
        slot.height / ratio,
      );
    } else {
      paintBadge(ctx, badge, badge.x, badge.y);
    }
  }
  return badges.length;
}

// ── Picking ────────────────────────────────────────────────────────────

/** What is under the pointer. */
export type Hit =
  | { type: "symbol"; key: string; nodeId: number }
  | { type: "relationship"; view: RelationshipView }
  | { type: "group"; disc: GroupDisc };

function distanceToCurve(p: Point, curve: Curve): number {
  let best = Infinity;
  let prev = curve.start;
  const steps = 16;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const q = {
      x: u * u * curve.start.x + 2 * u * t * curve.control.x + t * t * curve.end.x,
      y: u * u * curve.start.y + 2 * u * t * curve.control.y + t * t * curve.end.y,
    };
    const sx = q.x - prev.x;
    const sy = q.y - prev.y;
    const len2 = sx * sx + sy * sy;
    const k = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - prev.x) * sx + (p.y - prev.y) * sy) / len2));
    best = Math.min(best, Math.hypot(p.x - (prev.x + k * sx), p.y - (prev.y + k * sy)));
    prev = q;
  }
  return best;
}

/**
 * R-10.2: the relationship whose count badge or pip (as last laid out) is
 * under a viewport point, so choosing a badge selects exactly the
 * relationship it counts, never a neighbouring curve.
 */
export function badgeAt(scene: OverviewScene, badges: readonly CountBadge[], point: Point): Hit | null {
  for (let i = badges.length - 1; i >= 0; i--) {
    const b = badges[i] as CountBadge;
    const half = badgeHalf(b.shape);
    if (b.edge === undefined || Math.abs(point.x - b.x) > b.width / 2 + 1 || Math.abs(point.y - b.y) > half + 1) continue;
    const view = scene.relationships.find((v) => v.edge.id === b.edge);
    if (view !== undefined) return { type: "relationship", view };
  }
  return null;
}

/**
 * The element under a viewport point: a symbol first, then the nearest
 * relationship within reach, then the innermost disc that contains the point.
 */
export function pickAt(scene: OverviewScene, projection: Projection, point: Point): Hit | null {
  let symbol: { key: string; nodeId: number; d: number } | null = null;
  scene.graph.forEachNode((key, attributes) => {
    if (attributes.element !== "symbol" || attributes.nodeId === undefined) return;
    const v = projection.toViewport(attributes);
    const d = Math.hypot(v.x - point.x, v.y - point.y);
    // R-10.1: a small symbol is still easy to hit.
    const reach = Math.max(6, (projection.symbolRadiusOf?.(attributes) ?? projection.symbolRadius) + 3);
    if (d <= reach && (symbol === null || d < symbol.d)) {
      symbol = { key, nodeId: attributes.nodeId, d };
    }
  });
  if (symbol !== null) {
    const found: { key: string; nodeId: number } = symbol;
    return { type: "symbol", key: found.key, nodeId: found.nodeId };
  }

  let relationship: { view: RelationshipView; d: number } | null = null;
  for (const view of scene.relationships) {
    const d = distanceToCurve(point, relationshipCurve(scene, view, projection));
    if (d <= Math.max(4, view.width / 2 + 3) && (relationship === null || d < relationship.d)) {
      relationship = { view, d };
    }
  }
  if (relationship !== null) {
    return { type: "relationship", view: (relationship as { view: RelationshipView }).view };
  }

  let disc: GroupDisc | null = null;
  for (const candidate of scene.discs) {
    const c = projection.toViewport(candidate.group.region);
    const r = candidate.group.region.r * projection.scale;
    if (Math.hypot(c.x - point.x, c.y - point.y) <= r) {
      // Discs are outermost first; the last that contains the point is innermost.
      disc = candidate;
    }
  }
  return disc === null ? null : { type: "group", disc };
}
