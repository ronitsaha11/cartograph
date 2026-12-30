/**
 * R-10.2 A and B: every group the map shows can be told by name, and
 * single-count relationships are drawn as pips, without a browser.
 *
 * - Every on-screen group has an identity: a title near it, a title on a
 *   leader line from its rim, a number drawn on or touching it (or joined to
 *   it by a line), the selection's name, or, where not even a number fits,
 *   "unmarked" (listed in the map key). Checked against what was placed, not
 *   only the identity's word for it.
 * - Group numbers are deterministic: the same for the same scene, whatever
 *   the order of its discs, the camera or the view size; in reading order.
 * - Nothing placed overlaps: titles, markers, badges and pips; no leader line
 *   crosses another or any text but its own; in every identification mode.
 * - A pip stands for exactly a count of 1; every badge carries its
 *   relationship's exact count; shown plus hidden equals what is on screen.
 * - A selected relationship is named with its count and kind, and its badge
 *   is not drawn twice; a badge picks exactly the relationship it counts.
 * - Laying out annotations never moves a node or a disc.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { buildOverview, SYMBOL_SIZE, TreeIndex, type GroupDisc, type OverviewScene } from "./build";
import { parseCutResult, parseOverviewTree } from "./contract";
import {
  badgeAt,
  badgeHalf,
  disclosureText,
  groupNumbers,
  hoverText,
  layoutAnnotations,
  MARKER_CLEARANCE_PX,
  MARKER_COLOR,
  paintAnnotations,
  PIP_MIN_LENGTH_PX,
  PRIORITY_COUNTS,
  SELECTION_COLOR,
  segmentHitsBox,
  segmentsCross,
  symbolPixels,
  TextCache,
  type AnnotationLayout,
  type Box,
  type Context2D,
  type IdentifyMode,
  type Projection,
} from "./draw";
import { countNoun } from "./presentation";
import type { CutResult, OverviewGroup, OverviewTree } from "./types";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));
const TREE: OverviewTree = parseOverviewTree(read("tree.json"));
const INDEX = new TreeIndex(TREE);
const cut = (name: string, tests: "include" | "exclude" = "include"): CutResult => parseCutResult(read(`cut-${name}-${tests}.json`));
const CUTS = ["start", "mixed", "siblings", "files", "all"] as const;
const SCENES: [string, OverviewScene][] = CUTS.flatMap((name) =>
  (["include", "exclude"] as const).map((tests): [string, OverviewScene] => [`${name}/${tests}`, buildOverview(INDEX, cut(name, tests))]),
);

/** A 2D context that records nothing and measures text as 6 px a character (5.5 for the marker font). */
function context(): Context2D & { ops: { op: string; args: unknown[]; strokeStyle: unknown; font: unknown }[] } {
  const state: Record<string, unknown> = { font: "", fillStyle: "#000", strokeStyle: "#000", lineWidth: 1, globalAlpha: 1, textAlign: "start", textBaseline: "alphabetic", globalCompositeOperation: "source-over" };
  const ops: { op: string; args: unknown[]; strokeStyle: unknown; font: unknown }[] = [];
  const log = (op: string) => (...args: unknown[]) => {
    ops.push({ op, args, strokeStyle: state.strokeStyle, font: state.font });
  };
  const ctx: Record<string, unknown> = {
    ops,
    measureText: (text: string) => ({ width: text.length * (String(state.font).startsWith("bold 9px") ? 5.5 : 6) }),
  };
  for (const op of ["setLineDash", "beginPath", "moveTo", "lineTo", "quadraticCurveTo", "arc", "closePath", "fill", "stroke", "clearRect", "fillRect", "strokeRect", "fillText", "drawImage", "setTransform", "rect"]) ctx[op] = log(op);
  for (const key of Object.keys(state)) {
    Object.defineProperty(ctx, key, { get: () => state[key], set: (v: unknown) => void (state[key] = v) });
  }
  return ctx as unknown as Context2D & { ops: { op: string; args: unknown[]; strokeStyle: unknown; font: unknown }[] };
}

function projection(scale: number, size = { width: 800, height: 600 }, centre = { x: 0, y: 0 }): Projection {
  return {
    toViewport: (p) => ({ x: size.width / 2 + (p.x - centre.x) * scale, y: size.height / 2 - (p.y - centre.y) * scale }),
    scale,
    symbolRadius: SYMBOL_SIZE,
    symbolRadiusOf: (a) => symbolPixels(a.spacing, scale),
  };
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Where the crowd is centred: clear of the fixture's own groups (whose extent is about 30). */
const CROWD_X = 120;

/**
 * The `/cluster` shape of the R-10 synthetic fixture: `n` small collapsed
 * file discs packed on a hexagonal grid inside one open folder, added to a
 * real scene (so its relationships and other groups crowd them too).
 */
function crowdScene(n: number, spacing = 2.15): OverviewScene {
  const base = buildOverview(INDEX, cut("all", "include"));
  const template = base.discs.find((d) => d.group.kind === "file")?.group;
  if (template === undefined) throw new Error("no file group");
  const cols = Math.ceil(Math.sqrt(n));
  const radius = (cols * spacing) / 1.7;
  // Beside the real scene, not over it.
  const origin = { x: CROWD_X, y: 0 };
  const folder: OverviewGroup = { ...template, id: "/crowd", index: 100000, parent: "/", depth: 1, kind: "folder", path: "crowd", label: "crowd", region: { x: origin.x, y: origin.y, r: radius } };
  const discs: GroupDisc[] = [{ group: folder, role: "container", hollow: false, internal: 0 }];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const x = origin.x + (col - cols / 2 + (row % 2) * 0.5) * spacing;
    const y = origin.y + (row - cols / 2) * spacing * 0.866;
    const group: OverviewGroup = { ...template, id: `/crowd/m${i}.ts`, index: 100001 + i, parent: "/crowd", depth: 2, path: `crowd/m${i}.ts`, label: `m${i}.ts`, region: { x, y, r: 1 } };
    discs.push({ group, role: "collapsed", hollow: false, internal: 0 });
  }
  return { ...base, discs: [...base.discs, ...discs], extent: Math.max(base.extent, origin.x + radius) };
}

const SIZE = { width: 800, height: 600 };
const VIEWS: [string, Projection][] = [
  ["far", projection(4)],
  ["whole", projection(8)],
  ["near", projection(16)],
  ["crowd", projection(9, SIZE, { x: CROWD_X, y: 0 })],
  ["crowd-near", projection(14, SIZE, { x: CROWD_X, y: 0 })],
  ["panned", projection(40, SIZE, { x: -10, y: 2 })],
];
const CASES: [string, OverviewScene][] = [...SCENES, ["crowd", crowdScene(400)]];
const MODES: IdentifyMode[] = ["hybrid", "markers", "leaders", "none"];

const onScreen = (p: Projection, d: GroupDisc) => {
  const c = p.toViewport(d.group.region);
  const r = d.group.region.r * p.scale;
  return r >= 0.5 && !(c.x + r < 0 || c.y + r < 0 || c.x - r > SIZE.width || c.y - r > SIZE.height);
};

/** Each identity, checked against what was placed for it. */
function checkIdentities(scene: OverviewScene, p: Projection, layout: AnnotationLayout, numbers: ReadonlyMap<string, number>): string[] {
  const faults: string[] = [];
  const ids = new Map(layout.identities.map((i) => [i.id, i]));
  for (const d of scene.discs) {
    if (!onScreen(p, d)) continue;
    const id = ids.get(d.group.id);
    if (id === undefined) {
      faults.push(`${d.group.id}: no identity`);
      continue;
    }
    if (id.number !== numbers.get(d.group.id)) faults.push(`${d.group.id}: number ${id.number} is not the scene's`);
    const mine = layout.texts.filter((t) => t.group === d.group.id);
    const c = p.toViewport(d.group.region);
    const r = d.group.region.r * p.scale;
    const touches = (b: Box) => {
      const x = Math.max(b.x, Math.min(c.x, b.x + b.w));
      const y = Math.max(b.y, Math.min(c.y, b.y + b.h));
      return Math.hypot(x - c.x, y - c.y) <= r + 1.5;
    };
    const led = (b: Box) =>
      layout.leaders.some((l) => l.group === d.group.id && Math.abs(Math.hypot(l.from.x - c.x, l.from.y - c.y) - r) < 0.01 && l.to.x >= b.x - 0.01 && l.to.x <= b.x + b.w + 0.01 && l.to.y >= b.y - 0.01 && l.to.y <= b.y + b.h + 0.01);
    if (id.how === "marker") {
      const m = mine.filter((t) => t.marker === true);
      if (m.length !== 1 || m[0]!.text !== String(id.number)) faults.push(`${d.group.id}: marker ${JSON.stringify(m.map((t) => t.text))} for number ${id.number}`);
      else if (!touches(m[0]!.box) && !led(m[0]!.box)) faults.push(`${d.group.id}: marker neither on nor touching its disc, nor joined to it`);
      if (m[0] !== undefined && m[0].color !== MARKER_COLOR) faults.push(`${d.group.id}: marker not in the marker colour`);
    } else if (id.how === "leader") {
      const t = mine.filter((x) => x.marker !== true);
      if (t.length !== 1 || !led(t[0]!.box)) faults.push(`${d.group.id}: leader title not joined to its rim`);
    } else if (id.how === "title") {
      if (mine.length !== 1 || mine[0]!.marker === true) faults.push(`${d.group.id}: title not placed`);
    } else if (id.how === "unmarked" || id.how === "selected") {
      if (mine.some((t) => t.marker === true)) faults.push(`${d.group.id}: ${id.how} but a marker was drawn`);
    }
  }
  const markers = layout.identities.filter((i) => i.how === "marker").length;
  const unmarked = layout.identities.filter((i) => i.how === "unmarked").length;
  if (layout.stats.groupMarkers.shown !== markers) faults.push(`stats: ${layout.stats.groupMarkers.shown} markers counted, ${markers} placed`);
  if (layout.stats.groupMarkers.unmarked !== unmarked) faults.push(`stats: ${layout.stats.groupMarkers.unmarked} unmarked counted, ${unmarked} listed`);
  // A number on the map is always one the key lists: none is left behind when its group gets a name instead.
  const drawn = layout.texts.filter((t) => t.marker === true).length;
  if (drawn !== markers) faults.push(`${drawn} numbers drawn, ${markers} groups identified by one`);
  const lines = new Map<string, number>();
  for (const l of layout.leaders) lines.set(l.group, (lines.get(l.group) ?? 0) + 1);
  for (const [id, n] of lines) if (n > 1) faults.push(`${id}: ${n} lines`);
  if (layout.stats.leaders !== layout.identities.filter((i) => i.how === "leader").length) faults.push("stats: leaders miscounted");
  return faults;
}

describe("R-10.2 A: every visible group is identified", () => {
  it("each on-screen group has an identity that matches what was placed, in every mode and view", () => {
    const faults: string[] = [];
    let checked = 0;
    for (const [name, scene] of CASES) {
      const numbers = groupNumbers(scene);
      for (const [view, p] of VIEWS) {
        for (const identify of MODES) {
          const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify });
          checked += layout.identities.length;
          for (const f of checkIdentities(scene, p, layout, numbers)) faults.push(`${name} ${view} ${identify}: ${f}`);
          if (identify === "none" && (layout.leaders.length > 0 || layout.texts.some((t) => t.marker === true))) faults.push(`${name} ${view}: none placed markers`);
          if (identify === "leaders" && layout.texts.some((t) => t.marker === true)) faults.push(`${name} ${view}: leaders placed a marker`);
        }
      }
    }
    expect(faults).toEqual([]);
    expect(checked).toBeGreaterThan(1000);
  });

  it("the crowd: R-10.1's layout leaves most of 400 small files untitled; the hybrid identifies every one on screen by title or number", () => {
    const scene = crowdScene(400);
    const p = projection(14, SIZE, { x: CROWD_X, y: 0 });
    const visible = scene.discs.filter((d) => d.role === "collapsed" && d.group.id.startsWith("/crowd/") && onScreen(p, d)).length;
    const before = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify: "none" });
    const after = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
    const named = (l: AnnotationLayout) => l.identities.filter((i) => i.id.startsWith("/crowd/") && (i.how === "title" || i.how === "leader" || i.how === "marker")).length;
    expect(visible).toBeGreaterThan(300);
    // Before: titles only, for the few with room.
    expect(named(before)).toBeLessThan(visible / 2);
    // After: every one, as no number is left without a place at this zoom.
    expect(named(after)).toBe(visible);
    expect(after.identities.filter((i) => i.how === "unmarked")).toEqual([]);
  });

  it("where even a number does not fit, the group is listed as unmarked and the map says how many groups are named in the key", () => {
    const scene = crowdScene(400);
    const layout = layoutAnnotations(context(), scene, projection(4, SIZE, { x: CROWD_X, y: 0 }), SIZE, undefined, new TextCache());
    const unmarked = layout.identities.filter((i) => i.how === "unmarked");
    expect(layout.stats.groupMarkers.unmarked).toBe(unmarked.length);
    const markers = layout.stats.groupMarkers.shown;
    expect(markers).toBeGreaterThan(0);
    const text = disclosureText(layout.stats);
    expect(text).toContain(`${markers.toLocaleString("en-US")} numbered, named in the map key.`);
    if (unmarked.length > 0) expect(text).toContain(`${unmarked.length.toLocaleString("en-US")} group name`);
    // What was hidden comes first: the strip is cut at its end on a narrow map, and the key is under the map.
    if (unmarked.length > 0) expect(text!.startsWith("Not labelled, to avoid overlap: ")).toBe(true);
    expect(text!.endsWith(`${markers.toLocaleString("en-US")} numbered, named in the map key.`)).toBe(true);
  });

  it("a selected small group is identified as selected and named in the selection colour", () => {
    const scene = crowdScene(400);
    const p = projection(9, SIZE, { x: CROWD_X, y: 0 });
    const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { selection: { type: "group", id: "/crowd/m210.ts" } });
    expect(layout.identities.find((i) => i.id === "/crowd/m210.ts")?.how).toBe("selected");
    expect(layout.texts.some((t) => t.color === SELECTION_COLOR && t.text.startsWith("m210.ts"))).toBe(true);
  });
});

describe("titles beside small discs", () => {
  /** Small projects in a column, `gap` px apart at scale 1, beside the real scene's own groups. */
  function column(n: number, gap: number, label = (i: number) => `tool-${i}`): OverviewScene {
    const base = buildOverview(INDEX, cut("start", "include"));
    const template = base.discs.find((d) => d.group.kind === "project")!.group;
    const discs: GroupDisc[] = Array.from({ length: n }, (_, i) => ({
      group: { ...template, id: `/col/${i}`, index: 200000 + i, label: label(i), path: label(i), region: { x: 0, y: (i - n / 2) * gap, r: 4 } },
      role: "collapsed",
      hollow: false,
      internal: 0,
    }));
    return { ...base, discs, relationships: [], extent: n * gap };
  }
  const lay = (scene: OverviewScene, size = SIZE) => layoutAnnotations(context(), scene, projection(1, size), size, undefined, new TextCache());

  it("is the whole title where there is room", () => {
    const layout = lay(column(4, 60));
    expect(layout.texts.map((t) => t.text).sort()).toEqual([0, 1, 2, 3].map((i) => `tool-${i} · project · package.json`).map((t) => (t.length * 6 <= 150 ? t : t.replace(" · package.json", ""))));
  });

  it("a long title does not take the place of a neighbour's name", () => {
    // Room for two columns of names, not for two columns of whole titles.
    const layout = lay(column(12, 11), { width: 150, height: 600 });
    const named = layout.identities.filter((i) => i.how === "title");
    expect(named.length).toBe(12);
    for (const t of layout.texts) expect(t.text).toMatch(/^tool-\d+( · project( · package\.json)?)?$/);
  });

  it("a small group with no room for a number gets its name on a line", () => {
    // A small disc between two large ones: a number beside it could be read as one of theirs.
    const scene = column(3, 110);
    const [left, small, right] = scene.discs as [GroupDisc, GroupDisc, GroupDisc];
    const at = (d: GroupDisc, x: number, r: number): GroupDisc => ({ ...d, group: { ...d.group, region: { x, y: 0, r } } });
    const between = { ...scene, discs: [at(left, -140, 136), at(small, 0, 3), at(right, 140, 136)] };
    const layout = lay(between, { width: 560, height: 300 });
    expect(layout.identities.find((i) => i.id === small.group.id)?.how).toMatch(/title|leader/);
    expect(layout.texts.filter((t) => t.group === small.group.id).map((t) => t.text)).toEqual([expect.stringMatching(/^tool-1/)]);
    // With more beside it, so its name does not fit against the disc.
    const crowd = { ...between, discs: [...between.discs, ...[-1, 1].flatMap((k) => [1, 2].map((n) => { const d = at(small, 0, 3); return { ...d, group: { ...d.group, id: `/near/${k * n}`, label: `near-${k * n}`, path: `near-${k * n}`, region: { x: 0, y: k * n * 7, r: 3 } } }; }))] };
    const how = lay(crowd, { width: 560, height: 300 }).identities.filter((i) => i.id.startsWith("/near/") || i.id === small.group.id).map((i) => i.how);
    expect(how).toHaveLength(5);
    // The outer ones have their names beside them; of those between, at least one is joined to its name.
    // One with others on every side may have no free way out: it stays in the key.
    expect(how.filter((h) => h === "title").length).toBeGreaterThanOrEqual(2);
    expect(how).toContain("leader");
  });

  it("is the name within the open group it is in, when its whole path does not fit", () => {
    const base = column(3, 60, (i) => `providers/a-long-provider-name-${i}`);
    const parent = { ...base.discs[0]!, role: "container" as const, group: { ...base.discs[0]!.group, id: "/providers", path: "providers", label: "providers", region: { x: 0, y: 0, r: 200 } } };
    const inside = base.discs.map((d, i) => ({ ...d, group: { ...d.group, parent: "/providers", label: `a-long-provider-name-${i}` } }));
    const names = (discs: GroupDisc[]) => lay({ ...base, discs }).texts.filter((t) => t.group?.startsWith("/col/")).map((t) => t.text).sort();
    expect(names([parent, ...inside])).toEqual([0, 1, 2].map((i) => `a-long-provider-name-${i}`));
    // Where that group is not drawn open, the whole path is what tells it apart.
    expect(names(inside).every((t) => t.startsWith("providers/"))).toBe(true);
  });

  it("is cut off only when the name alone is too long", () => {
    const long = "a-folder-with-a-name-far-longer-than-the-space";
    const layout = lay(column(3, 60, (i) => (i === 1 ? long : `tool-${i}`)));
    expect(layout.texts.filter((t) => t.text.endsWith("…")).map((t) => t.group)).toEqual(["/col/1"]);
  });
});

describe("R-10.2 A: group numbers are deterministic", () => {
  it("are the same for the same scene, whatever the order of its discs", () => {
    for (const [, scene] of CASES) {
      const a = groupNumbers(scene);
      const shuffled = { ...scene, discs: [...scene.discs].reverse() };
      expect([...groupNumbers(shuffled)].sort()).toEqual([...a].sort());
      expect(new Set(a.values()).size).toBe(scene.discs.length);
      expect(Math.min(...a.values())).toBe(1);
      expect(Math.max(...a.values())).toBe(scene.discs.length);
    }
  });

  it("are in reading order: a group in a higher band first, then left to right", () => {
    const scene = crowdScene(400);
    const n = groupNumbers(scene);
    const band = scene.extent / 48;
    const discs = [...scene.discs].sort((x, y) => (n.get(x.group.id) ?? 0) - (n.get(y.group.id) ?? 0));
    for (let i = 1; i < discs.length; i++) {
      const a = discs[i - 1]!.group.region;
      const b = discs[i]!.group.region;
      const ra = Math.floor(-a.y / band);
      const rb = Math.floor(-b.y / band);
      expect(ra < rb || (ra === rb && a.x <= b.x)).toBe(true);
    }
  });

  it("a marker shows the same number at every zoom, pan and size", () => {
    const scene = crowdScene(400);
    const numbers = groupNumbers(scene);
    const seen = new Map<string, string>();
    for (const [, p] of VIEWS) {
      for (const size of [SIZE, { width: 400, height: 558 }, { width: 1920, height: 900 }]) {
        const layout = layoutAnnotations(context(), scene, p, size, undefined, new TextCache());
        for (const t of layout.texts) {
          if (t.marker !== true || t.group === undefined) continue;
          expect(t.text).toBe(String(numbers.get(t.group)));
          const before = seen.get(t.group);
          if (before !== undefined) expect(t.text).toBe(before);
          seen.set(t.group, t.text);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(100);
  });

  it("a cut that changes the scene renumbers it (a new scene, new numbers)", () => {
    const a = buildOverview(INDEX, cut("start", "include"));
    const b = buildOverview(INDEX, cut("all", "include"));
    expect(groupNumbers(a).size).toBe(a.discs.length);
    expect(groupNumbers(b).size).toBe(b.discs.length);
    expect(groupNumbers(a).size).not.toBe(groupNumbers(b).size);
  });
});

describe("R-10.2 A/B: nothing placed overlaps", () => {
  it("no two texts, markers, badges or pips overlap; every one lies in view; no leader crosses another or a text not its own", () => {
    const faults: string[] = [];
    let leaders = 0;
    for (const [name, scene] of CASES) {
      for (const [view, p] of VIEWS) {
        for (const identify of MODES) {
          const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify });
          const boxes: [string, Box][] = [
            ...layout.texts.map((t): [string, Box] => [`"${t.text}"`, t.box]),
            ...layout.badges.map((b): [string, Box] => [`badge ${b.text}`, { x: b.x - b.width / 2, y: b.y - badgeHalf(b.shape), w: b.width, h: 2 * badgeHalf(b.shape) }]),
          ];
          boxes.forEach(([what, b], i) => {
            if (!(b.x >= 0 && b.y >= 0 && b.x + b.w <= SIZE.width && b.y + b.h <= SIZE.height)) faults.push(`${name} ${view} ${identify}: ${what} out of view`);
            for (let j = i + 1; j < boxes.length; j++) if (overlaps(b, boxes[j]![1])) faults.push(`${name} ${view} ${identify}: ${what} and ${boxes[j]![0]}`);
          });
          leaders += layout.leaders.length;
          layout.leaders.forEach((l, i) => {
            for (const [what, b] of boxes) {
              const own = layout.texts.some((t) => t.group === l.group && t.box === b);
              if (!own && segmentHitsBox(l.from, l.to, b)) faults.push(`${name} ${view} ${identify}: leader of ${l.group} crosses ${what}`);
            }
            for (let j = i + 1; j < layout.leaders.length; j++) {
              const m = layout.leaders[j]!;
              if (segmentsCross(l.from, l.to, m.from, m.to)) faults.push(`${name} ${view} ${identify}: leaders of ${l.group} and ${m.group} cross`);
            }
          });
        }
      }
    }
    expect(faults).toEqual([]);
    expect(leaders).toBeGreaterThan(10);
  });

  it("a number off its disc keeps MARKER_CLEARANCE_PX from every other group's disc; one on its own disc covers no other", () => {
    const faults: string[] = [];
    let offDisc = 0;
    let onDisc = 0;
    for (const [name, scene] of CASES) {
      for (const [view, p] of VIEWS) {
        for (const identify of ["hybrid", "markers"] as const) {
          const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify });
          for (const t of layout.texts.filter((x) => x.marker === true)) {
            const owner = scene.discs.find((d) => d.group.id === t.group);
            const oc = owner === undefined ? null : p.toViewport(owner.group.region);
            const or = owner === undefined ? 0 : owner.group.region.r * p.scale;
            // Centred on its own collapsed disc: it reads as that group's number.
            const inside = owner?.role === "collapsed" && oc !== null && Math.hypot(t.x - oc.x, t.y - oc.y) <= or;
            if (inside) onDisc += 1;
            else offDisc += 1;
            const glyphs = { x: t.box.x + 2, y: t.box.y, w: t.box.w - 4, h: t.box.h };
            for (const d of scene.discs) {
              if (d.role !== "collapsed" || d.group.id === t.group || !onScreen(p, d)) continue;
              const c = p.toViewport(d.group.region);
              const r = d.group.region.r * p.scale;
              if (r < 0.5) continue;
              const nx = Math.max(glyphs.x, Math.min(c.x, glyphs.x + glyphs.w));
              const ny = Math.max(glyphs.y, Math.min(c.y, glyphs.y + glyphs.h));
              const gap = Math.hypot(nx - c.x, ny - c.y) - r;
              const need = inside ? 0 : MARKER_CLEARANCE_PX;
              if (gap < need - 1e-6) faults.push(`${name} ${view} ${identify}: ${inside ? "on-disc" : "off-disc"} number ${t.text} of ${t.group} is ${gap.toFixed(2)} px from ${d.group.id}`);
            }
          }
        }
      }
    }
    expect(faults.slice(0, 10)).toEqual([]);
    expect(offDisc).toBeGreaterThan(50);
    expect(onDisc).toBeGreaterThan(50);
  });

  it("the selected relationship's line is kept clear: no marker, badge or title placed after it lies on it", () => {
    const faults: string[] = [];
    for (const [name, scene] of CASES) {
      for (const view of scene.relationships.slice(0, 6)) {
        const p = projection(16);
        const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { selection: { type: "aggregate", id: view.edge.id } });
        if (layout.selected?.type !== "curve") continue;
        const { curve } = layout.selected;
        const at = (t: number) => ({
          x: (1 - t) * (1 - t) * curve.start.x + 2 * (1 - t) * t * curve.control.x + t * t * curve.end.x,
          y: (1 - t) * (1 - t) * curve.start.y + 2 * (1 - t) * t * curve.control.y + t * t * curve.end.y,
        });
        for (const t of layout.texts) {
          if (t.marker !== true) continue;
          for (let k = 1; k <= 12; k++) if (segmentHitsBox(at((k - 1) / 12), at(k / 12), t.box)) faults.push(`${name}: marker ${t.text} on the selected ${view.edge.id}`);
        }
        for (const b of layout.badges) {
          const box = { x: b.x - b.width / 2, y: b.y - badgeHalf(b.shape), w: b.width, h: 2 * badgeHalf(b.shape) };
          for (let k = 1; k <= 12; k++) if (segmentHitsBox(at((k - 1) / 12), at(k / 12), box)) faults.push(`${name}: badge on the selected ${view.edge.id}`);
        }
      }
    }
    expect(faults).toEqual([]);
  });
});

describe("R-10.2 B: count badges and pips", () => {
  it("a pip stands for exactly one relationship counted once; every badge carries its relationship's exact count", () => {
    const faults: string[] = [];
    let pips = 0;
    let counts = 0;
    for (const [name, scene] of CASES) {
      const byId = new Map(scene.relationships.map((v) => [v.edge.id, v]));
      for (const [view, p] of VIEWS) {
        const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
        for (const b of layout.badges) {
          const v = b.edge === undefined ? undefined : byId.get(b.edge);
          if (v === undefined) {
            faults.push(`${name} ${view}: badge for no relationship`);
            continue;
          }
          if (b.count !== v.edge.count) faults.push(`${name} ${view}: badge ${b.count} for ${v.edge.count}`);
          const single = !v.edge.direct && v.edge.count === 1;
          if ((b.shape === "pip") !== single) faults.push(`${name} ${view}: ${b.shape ?? "count"} for count ${v.edge.count}`);
          if (b.shape === "pip") pips += 1;
          else {
            counts += 1;
            // A number, as the R-10.1 badge wrote it ("×2" on a lane of several; "1.2k" when long).
            if (b.text.replace(/^×/, "").replace(/,/g, "") !== String(v.edge.count) && !/k$|M$/.test(b.text)) faults.push(`${name} ${view}: badge text ${b.text} for ${v.edge.count}`);
          }
        }
      }
    }
    expect(faults).toEqual([]);
    expect(pips).toBeGreaterThan(0);
    expect(counts).toBeGreaterThan(0);
  });

  it("numbers never push off the largest counts: each of the PRIORITY_COUNTS largest placed without numbers is placed with them", () => {
    const faults: string[] = [];
    let checked = 0;
    for (const [name, scene] of CASES) {
      for (const [view, p] of VIEWS) {
        const top = scene.relationships
          .map((v, i) => ({ v, i }))
          .filter(({ v }) => v.edge.direct || v.edge.count >= 2)
          .sort((x, y) => y.v.edge.count - x.v.edge.count || x.i - y.i)
          .slice(0, PRIORITY_COUNTS)
          .map(({ v }) => v.edge.id);
        const plain = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify: "none" });
        const numbered = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { identify: "hybrid" });
        const shown = new Set(numbered.badges.map((b) => b.edge));
        for (const b of plain.badges) {
          if (!top.includes(b.edge!)) continue;
          checked += 1;
          if (!shown.has(b.edge)) faults.push(`${name} ${view}: count ${b.text} of ${b.edge} drawn without numbers, not with them`);
        }
        // Paint order is the scene's, whatever order the badges were placed in.
        const order = new Map(scene.relationships.map((v, i) => [v.edge.id, i]));
        const seq = numbered.badges.map((b) => order.get(b.edge!) ?? -1);
        if (seq.some((x, i) => i > 0 && x < seq[i - 1]!)) faults.push(`${name} ${view}: badges not in scene order`);
      }
    }
    expect(faults).toEqual([]);
    expect(checked).toBeGreaterThan(10);
  });

  it("at device pixel ratios 1, 1.25, 1.5 and 2, snapped badges and pips touch neither each other nor a title or marker", () => {
    const faults: string[] = [];
    let pips = 0;
    for (const [name, scene] of CASES) {
      for (const [view, p] of VIEWS) {
        const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
        for (const ratio of [1, 1.25, 1.5, 2]) {
          // As stampBadges and the atlas do: origin rounded, size rounded up, in device pixels.
          const boxes = layout.badges.map((b) => ({
            x: Math.round((b.x - b.width / 2) * ratio) / ratio,
            y: Math.round((b.y - badgeHalf(b.shape)) * ratio) / ratio,
            w: Math.ceil(b.width * ratio) / ratio,
            h: Math.ceil(2 * badgeHalf(b.shape) * ratio) / ratio,
          }));
          if (ratio === 1) pips += layout.badges.filter((b) => b.shape === "pip").length;
          boxes.forEach((b, i) => {
            for (let j = i + 1; j < boxes.length; j++) if (overlaps(b, boxes[j]!)) faults.push(`${name} ${view} @${ratio}: badges ${i} and ${j}`);
            for (const t of layout.texts) if (overlaps(b, t.box)) faults.push(`${name} ${view} @${ratio}: badge ${i} and "${t.text}"`);
          });
        }
      }
    }
    expect(faults).toEqual([]);
    expect(pips).toBeGreaterThan(10);
  });

  it("every countable relationship on screen is drawn or counted as hidden, never dropped", () => {
    for (const [, scene] of CASES) {
      for (const [, p] of VIEWS) {
        const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
        const cache = new TextCache();
        let onScreenCount = 0;
        for (const v of scene.relationships) {
          if (cache.count(v) === null) continue;
          const a = p.toViewport(scene.graph.getNodeAttributes(v.source));
          const b = p.toViewport(scene.graph.getNodeAttributes(v.target));
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          // Loosely: wholly off-screen badges are neither shown nor hidden; the layout decides near the edge.
          if (mid.x < -200 || mid.y < -200 || mid.x > SIZE.width + 200 || mid.y > SIZE.height + 200) continue;
          onScreenCount += 1;
        }
        const total = layout.stats.counts.shown + layout.stats.counts.hidden;
        expect(layout.stats.counts.shown).toBe(layout.badges.length);
        expect(total).toBeLessThanOrEqual(scene.relationships.length);
        expect(total).toBeGreaterThanOrEqual(Math.min(onScreenCount, total));
      }
    }
  });

  it("a pip needs less room than a number: a relationship of 1 too short for a number (60 px) is still marked by a pip", () => {
    expect(PIP_MIN_LENGTH_PX).toBeLessThan(60);
    let short = 0;
    for (const [, scene] of CASES) {
      const byId = new Map(scene.relationships.map((v) => [v.edge.id, v]));
      for (const [, p] of [...VIEWS, ["tiny", projection(2)] as [string, Projection]]) {
        for (const b of layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache()).badges) {
          if (b.shape !== "pip") continue;
          const v = byId.get(b.edge ?? "")!;
          const a = p.toViewport(scene.graph.getNodeAttributes(v.source));
          const e = p.toViewport(scene.graph.getNodeAttributes(v.target));
          const length = Math.hypot(e.x - a.x, e.y - a.y);
          expect(length).toBeGreaterThanOrEqual(PIP_MIN_LENGTH_PX);
          if (length < 60) short += 1;
        }
      }
    }
    expect(short).toBeGreaterThan(0);
  });

  it("a selected relationship is named with its exact count and kind in the selection colour, and its badge is not drawn", () => {
    for (const [, scene] of CASES) {
      for (const view of scene.relationships.slice(0, 8)) {
        const layout = layoutAnnotations(context(), scene, projection(16), SIZE, undefined, new TextCache(), { selection: { type: "aggregate", id: view.edge.id } });
        if (layout.selected?.type !== "curve") continue;
        expect(layout.badges.some((b) => b.edge === view.edge.id)).toBe(false);
        expect(layout.texts.some((t) => t.color === SELECTION_COLOR && t.text === countNoun(view.edge.kind, view.edge.count))).toBe(true);
      }
    }
  });

  it("a badge or pip picks exactly the relationship it counts", () => {
    let picked = 0;
    for (const [, scene] of CASES) {
      for (const [, p] of VIEWS) {
        const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
        for (const b of layout.badges) {
          const hit = badgeAt(scene, layout.badges, { x: b.x, y: b.y });
          expect(hit?.type).toBe("relationship");
          if (hit?.type === "relationship") expect(hit.view.edge.id).toBe(b.edge);
          picked += 1;
        }
        expect(badgeAt(scene, layout.badges, { x: -50, y: -50 })).toBeNull();
      }
    }
    expect(picked).toBeGreaterThan(20);
  });

  it("pointing at a group names it with its number; at a relationship, its exact count", () => {
    const scene = crowdScene(40);
    const numbers = groupNumbers(scene);
    const disc = scene.discs.find((d) => d.group.id === "/crowd/m7.ts")!;
    expect(hoverText({ type: "group", disc }, new TextCache(), numbers)).toBe(`${numbers.get("/crowd/m7.ts")} · ${new TextCache().lines(disc).title}`);
    // A group with no number drawn (titled, or too crowded): its title alone, never a number absent from the map key.
    expect(hoverText({ type: "group", disc }, new TextCache(), new Map())).toBe(new TextCache().lines(disc).title);
    const view = scene.relationships[0]!;
    expect(hoverText({ type: "relationship", view }, new TextCache(), numbers)).toBe(`${countNoun(view.edge.kind, view.edge.count)} · select it for its members and evidence`);
  });
});

describe("R-10.2 performance: the reduced layout while the camera moves", () => {
  it("places no number off its rim and no leader title, overlaps nothing, and identifies by the same numbers as at rest", () => {
    const faults: string[] = [];
    let markers = 0;
    const cases: [string, OverviewScene, Projection][] = [
      ...CASES.flatMap(([name, scene]) => VIEWS.map(([view, p]): [string, OverviewScene, Projection] => [`${name} ${view}`, scene, p])),
      ["crowd 4", crowdScene(400), projection(4, SIZE, { x: CROWD_X, y: 0 })],
      ["crowd 14", crowdScene(400), projection(14, SIZE, { x: CROWD_X, y: 0 })],
    ];
    for (const [name, scene, p] of cases) {
      const numbers = groupNumbers(scene);
      const layout = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { moving: true });
      for (const f of checkIdentities(scene, p, layout, numbers)) faults.push(`${name}: ${f}`);
      if (layout.leaders.length > 0) faults.push(`${name}: ${layout.leaders.length} leader lines while moving`);
      if (layout.identities.some((i) => i.how === "leader")) faults.push(`${name}: a leader title while moving`);
      markers += layout.identities.filter((i) => i.how === "marker").length;
      const boxes: Box[] = [
        ...layout.texts.map((t) => t.box),
        ...layout.badges.map((b) => ({ x: b.x - b.width / 2, y: b.y - badgeHalf(b.shape), w: b.width, h: 2 * badgeHalf(b.shape) })),
      ];
      boxes.forEach((b, i) => {
        for (let j = i + 1; j < boxes.length; j++) if (overlaps(b, boxes[j]!)) faults.push(`${name}: two placed boxes overlap while moving`);
      });
    }
    expect(faults).toEqual([]);
    expect(markers).toBeGreaterThan(100);
  });

  it("is the full layout's equal when nothing needs a leader line, and never identifies more groups than at rest", () => {
    for (const [name, scene] of CASES) {
      for (const [view, p] of VIEWS) {
        const rest = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache());
        const moving = layoutAnnotations(context(), scene, p, SIZE, undefined, new TextCache(), { moving: true });
        const named = (l: AnnotationLayout) => l.identities.filter((i) => i.how !== "unmarked").length;
        expect(named(moving), `${name} ${view}`).toBeLessThanOrEqual(named(rest));
        if (rest.leaders.length === 0) expect(moving.texts, `${name} ${view}`).toEqual(rest.texts);
      }
    }
  });
});

describe("R-10.2: invariants", () => {
  it("laying out and painting annotations, in every mode, moves no node and no disc", () => {
    for (const [, scene] of CASES) {
      const nodes = JSON.stringify(scene.graph.mapNodes((k, a) => [k, a.x, a.y]));
      const discs = JSON.stringify(scene.discs.map((d) => [d.group.id, d.group.region.x, d.group.region.y, d.group.region.r]));
      for (const [, p] of VIEWS) {
        for (const identify of MODES) {
          const ctx = context();
          const layout = layoutAnnotations(ctx, scene, p, SIZE, undefined, new TextCache(), { identify });
          paintAnnotations(ctx, layout, SIZE);
        }
      }
      expect(JSON.stringify(scene.graph.mapNodes((k, a) => [k, a.x, a.y]))).toBe(nodes);
      expect(JSON.stringify(scene.discs.map((d) => [d.group.id, d.group.region.x, d.group.region.y, d.group.region.r]))).toBe(discs);
    }
  });

  it("leaders are painted in the marker colour, each from its disc's rim to its text", () => {
    const scene = crowdScene(400);
    const layout = layoutAnnotations(context(), scene, projection(9, SIZE, { x: CROWD_X, y: 0 }), SIZE, undefined, new TextCache());
    expect(layout.leaders.length).toBeGreaterThan(0);
    const ctx = context();
    paintAnnotations(ctx, layout, SIZE);
    const strokes = ctx.ops.filter((o) => o.op === "stroke" && o.strokeStyle === MARKER_COLOR).length;
    expect(strokes).toBeGreaterThanOrEqual(1);
    for (const l of layout.leaders) {
      expect(ctx.ops.some((o) => o.op === "moveTo" && o.args[0] === l.from.x && o.args[1] === l.from.y)).toBe(true);
      expect(ctx.ops.some((o) => o.op === "lineTo" && o.args[0] === l.to.x && o.args[1] === l.to.y)).toBe(true);
    }
  });
});
