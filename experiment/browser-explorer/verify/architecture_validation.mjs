// R-10 validation of the Architecture experience (ADR-0024 and ADR-0025
// proposed): the real Explorer, served by a running `cartograph-serve`,
// driven through its own controls in Edge over the DevTools protocol.
//
//   node architecture_validation.mjs --mode MODE --servers servers.json --name NAME
//        --browser PATH/msedge.exe --out DIR [mode options]
//
// Modes:
//
// - `firstscreen` (B7): the first screen under candidate K/N values. The
//   page's own `GET /api/overview` is rewritten in flight (DevTools Fetch) to
//   add `budget=N&childThreshold=K`, so the real engine computes each
//   candidate's initial cut; nothing in the product changes. Candidates that
//   give the same cut are drawn once. Per viewport: a screenshot with the
//   default (WebGL) overlay, then a second load with the overlay forced onto
//   its documented Canvas fallback, whose 2D calls are recorded to measure
//   label collisions, badge overlaps and relationship crossings exactly as
//   drawn. `--candidates 8:30,12:30,…` (K:N), `--viewports 1280x800,…`.
// - `interact` (B4 in the app, B5 in the browser): entry to first frame,
//   sustained camera motion, expand/collapse, test filter, TRACE/BLAST marks,
//   search latency, Locate. `--runs 3` independent browser runs.
// - `dense` (B8): a dense group opened through the outline, file by file,
//   with timings, frame intervals, heap, camera checks and screenshots.
//   `--group ID` (repeatable as a comma list), `--maxSteps 400` expansions at most.
//   `--budget P95:MAX` (ms, click to first frame): a run over either is FAILED.
// - `memory` (B6): repeated R-8/R-9 interactions with heap readings, DOM
//   counters, process memory and heap snapshots. Use an unminified bundle
//   for readable constructor names.
// - `glfail` (R-10.1-B): one WebGL failure per browser run (a shader that
//   does not compile, a program that does not link, a WebGL error raised by
//   a layer's draws, a lost context), then scene changes; records which
//   layers draw with WebGL, which 2D canvases show pixels, the failures,
//   the synchronous GPU queries, and a screenshot. `--cases a,b,…`.
// - `interact --canvas 1`: the same interactions on the Canvas fallback.
// - `visual` (R-10.1-C/D): the scenarios of `VISUAL` at four viewports
//   (`--viewports`), each with a screenshot, the page layout (map size,
//   overflow, spills, clipped text) and the map (discs cut by its edge);
//   `--canvas 1` also records what the 2D overlay drew (text collisions,
//   badge overlaps, text crossed by unbacked lines, untitled groups).
// - `errors` (Part 11): error and retry states, injected with the DevTools
//   Fetch domain (a failed request, `503 busy`, the contract's own refusal
//   bodies) or produced for real (a re-analysis from another client gives a
//   real `staleSelection`), each with a screenshot.
//
// `servers.json` maps a name to `{ port, token }`; tokens are read from it
// and never printed or written. Node 22+, nothing to install.

import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cdp, portFree, sleep } from "./overview_bench.mjs";
import { liveFacts, resolveSymbols, sym } from "./live_facts.mjs";
import { signIn } from "./session.mjs";

function args() {
  const out = {};
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) out[raw[i].replace(/^--/, "")] = raw[i + 1];
  return out;
}

// ── Statistics ─────────────────────────────────────────────────────────

const round = (x, d = 3) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
/** Median, nearest-rank p95, min, max and n of `values`. */
export function summary(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, median: null, p95: null, min: null, max: null };
  const median = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  const p95 = v[Math.min(v.length, Math.max(1, Math.ceil(0.95 * v.length))) - 1];
  return { n: v.length, median: round(median), p95: round(p95), min: round(v[0]), max: round(v[v.length - 1]) };
}

// ── Scripts run in the page ────────────────────────────────────────────

/**
 * Installed before the page's own script (Page.addScriptToEvaluateOnNewDocument):
 * times every JSON.parse of a large string (the API bodies), for B3/B4.
 */
const PRELOAD_TIMING = `
(() => {
  const parse = JSON.parse;
  window.__r10parse = [];
  JSON.parse = function (text, reviver) {
    const t = performance.now();
    const out = parse.call(this, text, reviver);
    if (typeof text === 'string' && text.length > 2000) window.__r10parse.push({ at: t, ms: performance.now() - t, chars: text.length });
    return out;
  };
})();
`;

/**
 * R-10.1: counts and times every WebGL call that can wait for the GPU
 * process (\`getError\`, \`finish\`, \`clientWaitSync\`, \`readPixels\`,
 * \`getBufferSubData\`), and the non-blocking fence reads
 * (\`getSyncParameter\`), on WebGL 1 and 2 contexts; and records long
 * tasks (over 50 ms). \`window.__r10gl.calls\` holds \`{ name, at, ms }\`.
 */
const PRELOAD_GL = `
(() => {
  const gl = (window.__r10gl = { calls: [], long: [] });
  const names = ['getError', 'finish', 'clientWaitSync', 'readPixels', 'getBufferSubData', 'getSyncParameter', 'fenceSync'];
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C) continue;
    for (const name of names) {
      const original = C.prototype[name];
      if (typeof original !== 'function') continue;
      C.prototype[name] = function (...a) {
        const t = performance.now();
        const out = original.apply(this, a);
        gl.calls.push({ name, at: t, ms: performance.now() - t });
        return out;
      };
    }
  }
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) gl.long.push({ at: e.startTime, ms: e.duration }); }).observe({ type: 'longtask', buffered: true });
  } catch {}
})();
`;

/**
 * R-10.1-B, pessimistic simulation of R-10's session S2: every getError on an
 * overview overlay layer blocks the page for \`ms\` (a busy wait), as if the
 * GPU process took that long to answer. It is pessimistic for the remediated
 * renderer, whose deferred read comes only after its fence has signalled and
 * so should not wait at all; it shows where the wait lands, not how long a
 * real one is. Installed before PRELOAD_GL, whose timing wrapper then counts the wait.
 */
const PRELOAD_SLOW_GL = (ms) => `
(() => {
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C) continue;
    const original = C.prototype.getError;
    C.prototype.getError = function () {
      if (/^sigma-ov-.*-gl$/.test((this.canvas && this.canvas.className) || '')) { const end = performance.now() + ${ms}; while (performance.now() < end) {} }
      return original.call(this);
    };
  }
})();
`;

/**
 * Forces the overview's three WebGL overlay layers onto their Canvas
 * fallback (R-7.1 §4.2: a layer whose context cannot be created draws in 2D),
 * and records what the 2D overlay and Sigma's label layer draw while
 * \`__r10rec.on\` is true. Coordinates are mapped through each context's
 * current transform and divided by the device-pixel ratio: CSS pixels.
 */
const PRELOAD_CANVAS = `
(() => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (/^sigma-ov-.*-gl$/.test(this.className || '') && (type === 'webgl2' || type === 'webgl')) return null;
    return getContext.call(this, type, attrs);
  };
  const rec = (window.__r10rec = { on: false, text: [], images: [], curves: [], arcs: [] });
  const P = CanvasRenderingContext2D.prototype;
  const layer = (ctx) => {
    const c = (ctx.canvas && ctx.canvas.className) || '';
    if (c.includes('sigma-ov-annotations')) return 'annotations';
    if (c.includes('sigma-ov-relationships')) return 'relationships';
    if (c.includes('sigma-ov-discs')) return 'discs';
    if (c.includes('sigma-labels')) return 'labels';
    return null;
  };
  const map = (ctx, x, y) => {
    const m = ctx.getTransform();
    const r = window.devicePixelRatio || 1;
    return { x: (m.a * x + m.c * y + m.e) / r, y: (m.b * x + m.d * y + m.f) / r, s: Math.hypot(m.a, m.b) / r };
  };
  const paths = new WeakMap();
  const wrap = (name, fn) => {
    const original = P[name];
    P[name] = function (...a) {
      if (rec.on) {
        const l = layer(this);
        if (l !== null) fn(this, l, a);
      }
      return original.apply(this, a);
    };
  };
  wrap('beginPath', (ctx) => paths.set(ctx, { subs: [], segs: [], at: null }));
  wrap('moveTo', (ctx, l, [x, y]) => { const p = paths.get(ctx); if (p) p.at = map(ctx, x, y); });
  // R-10.2: straight segments (leader lines and marker outlines on the annotations layer).
  wrap('lineTo', (ctx, l, [x, y]) => { const p = paths.get(ctx); if (p && p.at) { const end = map(ctx, x, y); p.segs.push({ from: p.at, to: end }); p.at = end; } });
  wrap('quadraticCurveTo', (ctx, l, [cx, cy, x, y]) => {
    const p = paths.get(ctx);
    if (p && p.at) { const end = map(ctx, x, y); p.subs.push({ start: p.at, control: map(ctx, cx, cy), end }); p.at = end; }
  });
  wrap('stroke', (ctx, l) => {
    const p = paths.get(ctx);
    if (l === 'relationships' && p && ctx.globalCompositeOperation === 'source-over') {
      for (const s of p.subs) rec.curves.push({ ...s, width: ctx.lineWidth, color: String(ctx.strokeStyle) });
    }
    if (l === 'annotations' && p) {
      (rec.rings = rec.rings || []);
      if (p.ring) rec.rings.push({ ...p.ring, color: String(ctx.strokeStyle), width: ctx.lineWidth });
      for (const s of p.subs) rec.rings.push({ curve: s, color: String(ctx.strokeStyle), width: ctx.lineWidth });
      // R-10.2: leader lines (open paths of single segments) and outlines (closed boxes).
      (rec.lines = rec.lines || []);
      for (const s of p.segs) rec.lines.push({ ...s, color: String(ctx.strokeStyle), width: ctx.lineWidth });
    }
  });
  wrap('arc', (ctx, l, [x, y, r]) => {
    if (l === 'discs') { const c = map(ctx, x, y); rec.arcs.push({ x: c.x, y: c.y, r: r * c.s }); }
    // R-10.1: rings on the annotations layer (the selection), with the stroke that follows.
    if (l === 'annotations') { const c = map(ctx, x, y); const p = paths.get(ctx); if (p) p.ring = { x: c.x, y: c.y, r: r * c.s }; }
  });
  // R-10.1: backgrounds drawn behind annotation text (a line under a backed label does not cross the text).
  wrap('fillRect', (ctx, l, [x, y, w, h]) => { if (l === 'annotations') { const a = map(ctx, x, y); (rec.rects = rec.rects || []).push({ x: a.x, y: a.y, w: w * a.s, h: h * a.s }); } });
  wrap('fillText', (ctx, l, [text, x, y]) => {
    if (l !== 'annotations' && l !== 'labels') return;
    const c = map(ctx, x, y);
    const w = P.measureText.call(ctx, text).width * c.s;
    const size = Number((/(\\d+(?:\\.\\d+)?)px/.exec(ctx.font) || [0, 10])[1]) * c.s;
    rec.text.push({ layer: l, text: String(text), x: c.x, y: c.y, w, h: size, align: ctx.textAlign, baseline: ctx.textBaseline, font: ctx.font, color: String(ctx.fillStyle) });
  });
  wrap('drawImage', (ctx, l, a) => {
    if (l !== 'annotations' || a.length !== 9) return;
    const [, , , , , dx, dy, dw, dh] = a;
    const p = map(ctx, dx, dy);
    rec.images.push({ x: p.x, y: p.y, w: dw * p.s, h: dh * p.s });
  });
})();
`;

/** Helpers evaluated in the page after it loads. */
const PAGE_HELPERS = `
window.__r10 = {
  log: [],
  renderer() {
    const el = document.querySelector('.bx-arch .ov-canvas');
    if (!el) return null;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    for (let f = el[key], i = 0; f && i < 12; f = f.return, i++) {
      for (let h = f.memoizedState; h; h = h.next) {
        const v = h.memoizedState;
        if (v && v.current && typeof v.current.setMarks === 'function' && v.current.sigma) return v.current;
      }
    }
    return null;
  },
  frame() { return new Promise((r) => requestAnimationFrame(() => r(performance.now()))); },
  /** Times the renderer's own work (setCut, setMarks) and the frame after it. Re-run after a new renderer is mounted. */
  instrument() {
    const r = __r10.renderer();
    if (!r || r.__r10) return !!r;
    r.__r10 = true;
    // R-10.2: every overlay draw (discs, relationships, annotation layout and paint, badges), timed, in both builds.
    __r10.drawMs = [];
    const draw = r.draw;
    r.draw = function (...a) { const t = performance.now(); const out = draw.apply(this, a); __r10.drawMs.push(performance.now() - t); return out; };
    for (const name of ['setCut', 'setMarks']) {
      const original = r[name].bind(r);
      r[name] = (...a) => {
        const t0 = performance.now();
        const out = original(...a);
        const t1 = performance.now();
        const entry = { op: name, t0, t1, ms: t1 - t0, elements: name === 'setCut' ? a[0]?.elements?.length : undefined, change: name === 'setCut' ? a[1] : undefined };
        __r10.log.push(entry);
        requestAnimationFrame((t) => { entry.frame = performance.now(); entry.frameTs = t; });
        return out;
      };
    }
    return true;
  },
  button(text, within) {
    const root = within ? document.querySelector(within) : document;
    if (!root) return null;
    return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text || b.textContent.trim().startsWith(text) || b.getAttribute('aria-label') === text) ?? null;
  },
  nav(label) { return [...document.querySelectorAll('.bx-nav-item')].find((b) => b.textContent.startsWith(label)) ?? null; },
  rowButton(group, text) {
    const li = document.querySelector('.bx-arch-outline li[data-group="' + CSS.escape(group) + '"]');
    if (!li) return null;
    return [...li.querySelectorAll(':scope > div button, :scope > button, button')].find((b) => b.textContent.trim() === text) ?? null;
  },
  /** Clicks and returns the page time just before the click. */
  clickAt(el) { if (!el || el.disabled) return null; el.scrollIntoView({ block: 'center' }); const t = performance.now(); el.click(); return t; },
  state() {
    const arch = document.querySelector('.bx-arch');
    const insp = document.querySelector('.bx-arch-inspector, .bx-inspector-empty');
    const q = document.querySelector('.bx-arch-query');
    const r = __r10.renderer();
    return {
      view: document.querySelector('.bx-nav-current > span:first-child')?.textContent ?? null,
      busy: arch?.getAttribute('aria-busy') ?? null,
      archReady: !!document.querySelector('.bx-arch .ov-canvas') && !!document.querySelector('.bx-arch-summary'),
      pending: document.querySelector('.bx-arch-toolbar [role=status]')?.textContent ?? null,
      inspector: insp ? { kind: insp.getAttribute('data-kind'), group: insp.getAttribute('data-group'), aggregate: insp.getAttribute('data-aggregate'), edge: insp.getAttribute('data-edge'), heading: insp.querySelector('h2')?.textContent ?? null } : null,
      crumbs: [...document.querySelectorAll('.bx-arch-crumbs li')].map((li) => li.textContent),
      query: q ? { status: q.getAttribute('data-status'), kind: q.getAttribute('data-kind'), total: Number(q.getAttribute('data-total')) } : null,
      search: { value: document.querySelector('#bx-search-input')?.value ?? '', rows: document.querySelectorAll('.bx-search-results li[data-result]').length, count: document.querySelector('#bx-search-count')?.textContent ?? null },
      alerts: [...document.querySelectorAll('[role=alert]')].map((a) => ({ kind: a.getAttribute('data-kind'), text: a.textContent.trim().slice(0, 400) })),
      members: document.querySelector('.bx-arch-members [role=status]')?.textContent ?? null,
      memberRows: document.querySelectorAll('.bx-arch-member-list li').length,
      summary: document.querySelector('.bx-arch-summary')?.textContent?.trim().slice(0, 1500) ?? null,
      outline: document.querySelectorAll('.bx-arch-outline li[data-group]').length,
      camera: r ? r.sigma.getCamera().getState() : null,
      elements: r && r.current ? r.current.graph.order : null,
    };
  },
  /** What the first screen shows, from the scene the renderer holds and its own projection. */
  scene() {
    const r = __r10.renderer();
    if (!r || !r.current) return null;
    const scene = r.current;
    const size = r.sigma.getDimensions();
    const p = (pt) => r.sigma.graphToViewport({ x: pt.x, y: pt.y });
    const scale = (() => { const a = p({ x: 0, y: 0 }); const b = p({ x: 1, y: 0 }); return Math.hypot(b.x - a.x, b.y - a.y); })();
    const visible = (c, rad) => c.x + rad >= 0 && c.y + rad >= 0 && c.x - rad <= size.width && c.y - rad <= size.height;
    const discs = scene.discs.map((d) => {
      const c = p(d.group.region);
      const rad = d.group.region.r * scale;
      return { id: d.group.id, label: d.group.label, parent: d.group.parent, kind: d.group.kind, role: d.role, hollow: d.hollow, x: c.x, y: c.y, r: rad, visible: visible(c, rad), title: rad >= 18 && visible(c, rad), badges: rad >= 34 && visible(c, rad) };
    });
    const g = scene.graph;
    let symbols = 0, symbolsVisible = 0;
    g.forEachNode((k, a) => { if (a.element === 'symbol') { symbols += 1; const c = p(a); if (visible(c, 0)) symbolsVisible += 1; } });
    const groupElements = discs.filter((d) => d.role === 'collapsed');
    const containers = discs.filter((d) => d.role === 'container');
    // Fan-out: displayed children of each open group (the root included).
    const fan = new Map();
    for (const d of groupElements) fan.set(d.parent ?? '/', (fan.get(d.parent ?? '/') ?? 0) + 1);
    g.forEachNode((k, a) => { if (a.element === 'symbol') fan.set(a.group, (fan.get(a.group) ?? 0) + 1); });
    // Share of the canvas inside any group's disc, sampled every 4 px.
    let inside = 0, total = 0;
    const tops = discs.filter((d) => d.visible);
    for (let y = 2; y < size.height; y += 4) for (let x = 2; x < size.width; x += 4) {
      total += 1;
      for (const d of tops) { if ((x - d.x) ** 2 + (y - d.y) ** 2 <= d.r * d.r) { inside += 1; break; } }
    }
    const rel = scene.relationships.map((v) => ({ kind: v.edge.kind, from: v.edge.from, to: v.edge.to, count: v.edge.count, direct: !!v.edge.direct, source: v.source, target: v.target }));
    return {
      size, scale, camera: r.sigma.getCamera().getState(),
      elements: g.order, groupElements: groupElements.length, containers: containers.length, symbols, symbolsVisible,
      groupsVisible: groupElements.filter((d) => d.visible).length,
      hollow: groupElements.filter((d) => d.hollow).map((d) => d.id),
      hollowVisible: groupElements.filter((d) => d.hollow && d.visible).length,
      titlesDrawn: discs.filter((d) => d.title).length, badgeDiscs: discs.filter((d) => d.badges && d.role === 'collapsed').length,
      aggregates: rel.filter((x) => !x.direct).length, direct: rel.filter((x) => x.direct).length, hidden: scene.hidden.length,
      maxFanOut: Math.max(0, ...fan.values()), fanOut: Object.fromEntries(fan),
      occupancy: total ? inside / total : 0,
      discs, relationships: rel,
    };
  },
};
`;

// ── Geometry of what was drawn (from the Canvas recording) ─────────────

function boxOfText(t) {
  const x = t.align === "center" ? t.x - t.w / 2 : t.align === "right" || t.align === "end" ? t.x - t.w : t.x;
  const y = t.baseline === "middle" ? t.y - t.h / 2 : t.baseline === "top" ? t.y : t.y - t.h * 0.8;
  return { x, y, w: t.w, h: t.h, text: t.text, layer: t.layer };
}
const overlap = (a, b, pad = 0) => a.x < b.x + b.w - pad && b.x < a.x + a.w - pad && a.y < b.y + b.h - pad && b.y < a.y + a.h - pad;
const inView = (b, size) => b.x + b.w > 0 && b.y + b.h > 0 && b.x < size.width && b.y < size.height;

function sampleCurve(c, n = 16) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    pts.push({ x: u * u * c.start.x + 2 * u * t * c.control.x + t * t * c.end.x, y: u * u * c.start.y + 2 * u * t * c.control.y + t * t * c.end.y });
  }
  return pts;
}
function segX(p1, p2, p3, p4) {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
  return t > 0 && t < 1 && u > 0 && u < 1 ? { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) } : null;
}

/** Collisions, overlaps and crossings in what the 2D overlay drew. */
export function drawnGeometry(rec, size) {
  // A curve drawn twice (stroke, then the aggregate's cut-out) is one relationship.
  const seen = new Set();
  const curves = [];
  for (const c of rec.curves) {
    const key = [c.start.x, c.start.y, c.control.x, c.control.y, c.end.x, c.end.y].map((v) => Math.round(v * 10)).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    curves.push(c);
  }
  const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) < 4;
  let crossings = 0;
  const pairs = new Set();
  const sampled = curves.map((c) => sampleCurve(c));
  for (let i = 0; i < curves.length; i++) {
    for (let j = i + 1; j < curves.length; j++) {
      const a = sampled[i];
      const b = sampled[j];
      let here = 0;
      for (let s = 0; s + 1 < a.length; s++) {
        for (let t = 0; t + 1 < b.length; t++) {
          const x = segX(a[s], a[s + 1], b[t], b[t + 1]);
          if (x === null) continue;
          // Not where they share an end (two relationships of one element meet there by construction).
          if ([curves[i].start, curves[i].end, curves[j].start, curves[j].end].some((e) => near(e, x))) continue;
          if (x.x < 0 || x.y < 0 || x.x > size.width || x.y > size.height) continue;
          here += 1;
        }
      }
      if (here > 0) {
        crossings += here;
        pairs.add(`${i}:${j}`);
      }
    }
  }
  const texts = rec.text.map(boxOfText).filter((b) => inView(b, size));
  // R-10.1: text a relationship line passes through, and of those, text with no background behind it.
  const inside = (p, b) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;
  const crossed = texts.filter((b) => sampled.some((pts) => pts.some((p) => inside(p, b))));
  const rects = rec.rects ?? [];
  const backed = (b) => rects.some((r) => r.x <= b.x + 0.5 && r.y <= b.y + 0.5 && r.x + r.w >= b.x + b.w - 0.5 && r.y + r.h >= b.y + b.h - 0.5);
  const titles = texts.filter((b) => b.layer === "annotations");
  const labels = texts.filter((b) => b.layer === "labels");
  const badges = rec.images.map((b) => ({ ...b, text: "badge" })).filter((b) => inView(b, size));
  const count = (list, other = null) => {
    let n = 0;
    const examples = [];
    for (let i = 0; i < list.length; i++) {
      const from = other === null ? i + 1 : 0;
      const against = other ?? list;
      for (let j = from; j < against.length; j++) {
        if (overlap(list[i], against[j], 0.5)) {
          n += 1;
          if (examples.length < 6) examples.push([list[i].text, against[j].text]);
        }
      }
    }
    return { n, examples };
  };
  return {
    relationshipsDrawn: curves.length,
    crossings,
    crossingPairs: pairs.size,
    titleLines: titles.length,
    titleCollisions: count(titles),
    symbolLabels: labels.length,
    symbolLabelCollisions: count(labels),
    labelTitleCollisions: count(labels, titles),
    countBadges: badges.length,
    badgeOverlaps: count(badges),
    badgeTitleOverlaps: count(badges, titles),
    discsDrawn: rec.arcs.length,
    textsCrossedByLines: crossed.length,
    textsCrossedUnbacked: crossed.filter((b) => !backed(b)).length,
  };
}

// ── Browser ────────────────────────────────────────────────────────────

let DIAGNOSE = false;

/**
 * R-10.1: what the page was doing when an evaluation got no answer in 120 s.
 * Whether the main thread still answers a plain expression; if it does, whether
 * frames are still produced (a pending promise); if not, the JavaScript stack
 * (with --diagnose 1, the debugger is already on and can pause a running loop).
 */
async function diagnoseHang(session, expression) {
  const out = { expression: expression.slice(0, 160) };
  try {
    const r = await session.send("Runtime.evaluate", { expression: "performance.now()", returnByValue: true }, 5000);
    out.mainThread = "answers";
    out.pageTime = r.result?.result?.value;
    try {
      out.state = (await session.send("Runtime.evaluate", { expression: "JSON.stringify({ visibility: document.visibilityState, focus: document.hasFocus(), alerts: [...document.querySelectorAll('[role=alert]')].map((a) => a.textContent.slice(0, 120)), status: document.querySelector('.bx-filter-summary')?.textContent ?? null })", returnByValue: true }, 5000)).result?.result?.value;
    } catch {}
    try {
      await session.send("Runtime.evaluate", { expression: "new Promise((r) => requestAnimationFrame(() => r(1)))", awaitPromise: true, returnByValue: true }, 5000);
      out.frames = "produced";
    } catch {
      out.frames = "no frame in 5 s";
    }
  } catch {
    out.mainThread = "does not answer in 5 s";
    if (DIAGNOSE) {
      try {
        const paused = new Promise((resolve) => session.on("Debugger.paused", resolve));
        await session.send("Debugger.pause", {}, 5000);
        const p = await Promise.race([paused, sleep(5000).then(() => null)]);
        out.stack = p === null ? "did not pause in 5 s" : p.callFrames.slice(0, 16).map((f) => `${f.functionName || "(anonymous)"} ${f.url.split("/").pop()}:${f.location.lineNumber + 1}:${(f.location.columnNumber ?? 0) + 1}`);
        await session.send("Debugger.resume", {}, 5000).catch(() => undefined);
      } catch (e) {
        out.stack = String(e);
      }
    }
  }
  return JSON.stringify(out);
}

async function evaluate(session, expression) {
  let reply;
  try {
    reply = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, 120000);
  } catch (e) {
    if (/no answer to Runtime\.evaluate/.test(String(e))) throw new Error(`${e.message}; hang diagnosis ${await diagnoseHang(session, expression)}`);
    throw e;
  }
  if (reply.result?.exceptionDetails) throw new Error(`page: ${JSON.stringify(reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails.text)}`);
  return reply.result?.result?.value;
}
const json = async (s, expr) => JSON.parse(await evaluate(s, `JSON.stringify(${expr})`));

async function launch(browser, { width, height, emulate = true, preload = [], port = 9346 }) {
  if (!(await portFree(port))) throw new Error(`a browser still holds DevTools port ${port}`);
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r10-"));
  // With emulated metrics the page renders at width x height whatever the window's size. R-10.1: windows larger
  // than the screen (1536x960 logical here) were the runs where the page went hidden and stopped producing frames,
  // so an emulated run's window stays within it.
  const winW = emulate ? Math.min(Math.max(width, 500) + 16, 1500) : width;
  const winH = emulate ? Math.min(height + 100, 880) : height;
  const child = spawn(
    browser,
    [
      `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      // R-10.1: Windows' occlusion tracking marked the page hidden when another window covered it or the display
      // went off during unattended runs; requestAnimationFrame then stopped and the harness waited 120 s.
      "--disable-features=CalculateNativeWinOcclusion",
      "--window-position=0,0", `--window-size=${winW},${winH}`, "--new-window", "about:blank",
    ],
    { stdio: "ignore" },
  );
  let target = null;
  for (let i = 0; i < 100 && target === null; i++) {
    await sleep(200);
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page") ?? null;
    } catch {
      // Not listening yet.
    }
  }
  if (target === null) {
    child.kill();
    throw new Error("the browser did not open");
  }
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const s = await cdp(target.webSocketDebuggerUrl, 120000);
  const b = await cdp(version.webSocketDebuggerUrl, 120000);
  const errors = [];
  const ctx = { s, b, errors, paused: null, port, browser: version.Browser, pid: child.pid };
  s.on("Runtime.exceptionThrown", (p) => errors.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`));
  s.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error" || p.type === "warning") errors.push(`${p.type}: ${p.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 500));
  });
  s.on("Fetch.requestPaused", (p) => {
    if (ctx.paused) ctx.paused(p);
    else s.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
  });
  await s.send("Runtime.enable");
  await s.send("Page.enable");
  await s.send("Network.enable");
  await s.send("Page.bringToFront");
  // --diagnose 1: the debugger is on from the start, so a page stuck in a loop can be paused and its stack read.
  if (DIAGNOSE) {
    await s.send("Debugger.enable");
  }
  if (emulate) await s.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  for (const source of [PRELOAD_TIMING, ...preload]) await s.send("Page.addScriptToEvaluateOnNewDocument", { source });
  ctx.close = async () => {
    try {
      await b.send("Browser.close").catch(() => undefined);
      s.close();
      b.close();
    } finally {
      await sleep(1000);
      child.kill();
      await sleep(500);
      for (let i = 0; i < 20; i++) {
        try {
          rmSync(profile, { recursive: true, force: true });
          break;
        } catch {
          await sleep(500);
        }
      }
    }
  };
  return ctx;
}

async function click(s, finder, what) {
  const t = await evaluate(s, `__r10.clickAt(${finder})`);
  if (t === null || t === undefined) throw new Error(`no enabled control: ${what}`);
  return t;
}

async function settle(s, quiet = 400, limitMs = 60000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const st = await json(s, "__r10.state()");
    const loading = st.query?.status === "loading" || (st.members ?? "").includes("Loading") || (st.pending ?? "").startsWith("Loading");
    if (st.busy !== "true" && !loading && (st.view !== "Architecture" || st.archReady)) {
      await sleep(quiet);
      await evaluate(s, "__r10.instrument()");
      return json(s, "__r10.state()");
    }
    await sleep(100);
  }
  throw new Error("the page stayed busy");
}

/** Opens the Explorer, then Architecture. `rewrite` adds K and N to the page's tree request. */
async function openApp(ctx, server, { rewrite = null, architecture = true } = {}) {
  const { s } = ctx;
  if (rewrite !== null) {
    await s.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/overview?*", requestStage: "Request" }] });
    ctx.paused = (p) => {
      const u = new URL(p.request.url);
      if (u.pathname === "/api/overview") {
        u.searchParams.set("budget", String(rewrite.N));
        u.searchParams.set("childThreshold", String(rewrite.K));
        ctx.rewritten = (ctx.rewritten ?? 0) + 1;
        s.send("Fetch.continueRequest", { requestId: p.requestId, url: u.toString() }).catch(() => undefined);
      } else s.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
    };
  }
  const base = `http://127.0.0.1:${server.port}`;
  await signIn(s, [server]);
  await s.send("Page.navigate", { url: `${base}/` });
  for (let i = 0; i < 600; i++) {
    await sleep(200);
    const has = await evaluate(s, "!!document.querySelector('.bx-nav-current') && [...document.querySelectorAll('.bx-nav-item')].some((b) => b.textContent.startsWith('Architecture'))").catch(() => false);
    if (has) break;
  }
  await evaluate(s, PAGE_HELPERS);
  if (!architecture) return null;
  const t0 = await click(s, "__r10.nav('Architecture')", "Architecture");
  // First frame with the scene drawn, timed in the page from the click.
  const first = await evaluate(s, `(async () => { for (let i = 0; i < 6000; i++) { const t = await __r10.frame(); const r = __r10.renderer(); if (r && r.current && document.querySelector('.bx-arch-summary')) return t; } return null; })()`);
  const st = await settle(s);
  const resources = await json(s, "performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/')).map((e) => ({ path: new URL(e.name).pathname, start: e.startTime, responseStart: e.responseStart, end: e.responseEnd, bytes: e.transferSize, decoded: e.decodedBodySize }))");
  const parses = await json(s, "window.__r10parse");
  return { clickToFirstFrame: first === null ? null : first - t0, t0, resources: resources.filter((r) => r.start >= t0 - 1), parses: parses.filter((p) => p.at >= t0 - 1), state: st };
}

async function screenshot(ctx, file, width, height) {
  const capture = async () => {
    await Promise.race([evaluate(ctx.s, "new Promise((r) => requestAnimationFrame(() => r(1)))"), sleep(2000)]);
    // The clip is in page coordinates: follow the page's scroll (R-10.1: narrow layouts scroll the page).
    const at = await evaluate(ctx.s, "({ x: scrollX, y: scrollY })").catch(() => ({ x: 0, y: 0 }));
    return ctx.s.send("Page.captureScreenshot", { format: "png", clip: { x: at.x, y: at.y, width, height, scale: 1 } }, 30000);
  };
  const shot = await capture().catch(() => capture());
  writeFileSync(file, Buffer.from(shot.result.data, "base64"));
}

const sameCamera = (a, b) => a && b && Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9 && Math.abs(a.ratio - b.ratio) < 1e-9;

// ── B7: the first screen under K/N candidates ──────────────────────────

const DATASET_CHECKS = {
  plane: (sc) => {
    const admin = sc.discs.find((d) => d.id === "/apps/admin");
    return { appsAdminShown: !!admin && admin.role === "collapsed", appsAdminHollow: admin?.hollow ?? null, appsAdminVisible: admin?.visible ?? null, appsAdminTitled: admin?.title ?? null };
  },
  autogpt: (sc, st) => {
    const fe = "/autogpt_platform/frontend";
    const be = "/autogpt_platform/backend";
    const falseLine = sc.relationships.filter((r) => r.kind === "http-call" && ((r.from.id ?? "").startsWith(fe) && (r.to.id ?? "").startsWith(be)));
    return { frontendToBackendHttpAggregates: falseLine.length, summaryMentions289: (st.summary ?? "").includes("289"), summary: st.summary };
  },
  airflow: (sc, st) => ({ summary: st.summary }),
  readme: () => ({}),
};

async function firstscreen(a, servers) {
  const server = servers[a.name];
  const headers = { "X-Cartograph-Session": server.token };
  const base = `http://127.0.0.1:${server.port}`;
  const analysis = (await (await fetch(`${base}/api/status`, { headers })).json()).analysis;
  const candidates = (a.candidates ?? "12:30").split(",").map((c) => {
    const [K, N] = c.split(":").map(Number);
    return { K, N };
  });
  // The engine's initial cut for each candidate, from the same route the page uses.
  const groups = new Map();
  const engine = [];
  for (const c of candidates) {
    const t = await (await fetch(`${base}/api/overview?analysis=${analysis}&budget=${c.N}&childThreshold=${c.K}`, { headers })).json();
    const ic = t.initialCut;
    engine.push({ ...c, elements: ic.elements, floor: ic.floor, overBudget: ic.overBudget, step: ic.step, expanded: ic.expanded.length });
    const key = JSON.stringify(ic.expanded);
    if (!groups.has(key)) groups.set(key, { candidates: [], initialCut: { ...ic, expanded: ic.expanded.map((i) => t.groups[i].id) } });
    groups.get(key).candidates.push(c);
  }
  const results = { dataset: a.name, engine, screens: [] };
  for (const [, g] of groups) {
    const rep = g.candidates[0];
    const label = g.candidates.map((c) => `K${c.K}N${c.N}`).join("_");
    for (const vp of (a.viewports ?? "1280x800,1920x1080").split(",")) {
      const [width, height] = vp.split("x").map(Number);
      const screen = { candidates: g.candidates, initialCut: g.initialCut, viewport: vp };
      for (const backend of ["webgl", "canvas"]) {
        const ctx = await launch(a.browser, { width, height, preload: backend === "canvas" ? [PRELOAD_CANVAS] : [] });
        try {
          const opened = await openApp(ctx, server, { rewrite: rep });
          await sleep(900);
          const st = await json(ctx.s, "__r10.state()");
          const sc = await json(ctx.s, "__r10.scene()");
          const file = join(a.out, `${a.name}-${vp}-${backend}-${label.length > 60 ? `K${rep.K}N${rep.N}-and-${g.candidates.length - 1}-more` : label}.png`);
          await screenshot(ctx, file, width, height);
          const entry = { file, rewritten: ctx.rewritten ?? 0, clickToFirstFrame: opened.clickToFirstFrame, errors: ctx.errors.filter((e) => backend === "webgl" || !e.includes("WebGL") ), state: { ...st, camera: undefined } };
          if (backend === "webgl") {
            entry.scene = { ...sc, discs: undefined, relationships: undefined, fanOut: undefined };
            entry.checks = DATASET_CHECKS[a.name]?.(sc, st) ?? {};
            entry.groupsShown = sc.discs.filter((d) => d.role === "collapsed").map((d) => ({ id: d.id, kind: d.kind, hollow: d.hollow, visible: d.visible, titled: d.title, rPx: round(d.r, 1) }));
          } else {
            await evaluate(ctx.s, "(() => { __r10rec.on = true; __r10rec.text.length = 0; __r10rec.images.length = 0; __r10rec.curves.length = 0; __r10rec.arcs.length = 0; __r10.renderer().sigma.refresh(); __r10rec.on = false; return 1; })()");
            const rec = await json(ctx.s, "__r10rec");
            entry.drawn = drawnGeometry(rec, sc.size);
            entry.backendFailures = await json(ctx.s, "__r10.renderer().backendFailures().map((f) => f.layer + ':' + f.stage)");
          }
          screen[backend] = entry;
          console.log(`${a.name} ${vp} ${backend} ${label}: elements ${sc.elements}, groups ${sc.groupElements}, symbols ${sc.symbols}, aggregates ${sc.aggregates}${entry.drawn ? `, crossings ${entry.drawn.crossings}, title collisions ${entry.drawn.titleCollisions.n}, badge overlaps ${entry.drawn.badgeOverlaps.n}` : ""}, errors ${entry.errors.length}`);
        } finally {
          await ctx.close();
        }
      }
      results.screens.push(screen);
      writeFileSync(join(a.out, `firstscreen-${a.name}.json`), JSON.stringify(results, null, 2));
    }
  }
  return results;
}

// ── B4 in the app and B5 in the browser ────────────────────────────────

/** Sustained camera motion, as Benchmark.tsx and the R-7.1 lab bench move it, after a 30-frame warm-up. */
const MOTION = (seconds) => `(async () => {
  const r = __r10.renderer();
  const camera = r.sigma.getCamera();
  const saved = camera.getState();
  const intervals = [];
  let frame = 0, previous = performance.now();
  const started = performance.now();
  await new Promise((resolve) => {
    const step = () => {
      const now = performance.now();
      const delta = now - previous;
      previous = now;
      frame += 1;
      if (frame > 30) intervals.push(delta);
      const t = (now - started) / 1000;
      camera.setState({ x: 0.5 + Math.cos(t * 0.7) * 0.18, y: 0.5 + Math.sin(t * 0.9) * 0.18, ratio: 1.25 + Math.sin(t * 0.5) * 0.6, angle: 0 });
      if (now - started < ${seconds} * 1000) requestAnimationFrame(step); else resolve();
    };
    requestAnimationFrame(step);
  });
  camera.setState(saved);
  return { intervals, visibility: document.visibilityState, focus: document.hasFocus(), viewport: { width: r.sigma.getDimensions().width, height: r.sigma.getDimensions().height, dpr: window.devicePixelRatio } };
})()`;

/** Times one action: the page time of the click, then the renderer's work and the API requests that followed it. */
async function timed(ctx, finder, what, { settleMs = 250 } = {}) {
  // A hidden page draws no frame: wait for it rather than time a page that is not drawing (R-10.2).
  await waitVisible(ctx);
  await evaluate(ctx.s, "(__r10.log.length = 0, performance.clearResourceTimings(), window.__r10parse.length = 0, window.__r10gl && (__r10gl.calls.length = 0, __r10gl.long.length = 0), 1)");
  const t0 = await click(ctx.s, finder, what);
  const st = await settle(ctx.s, settleMs);
  await evaluate(ctx.s, "__r10.frame()");
  const log = await json(ctx.s, "__r10.log");
  const res = await json(ctx.s, "performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/')).map((e) => ({ path: new URL(e.name).pathname, start: e.startTime, end: e.responseEnd, decoded: e.decodedBodySize }))");
  const parses = await json(ctx.s, "window.__r10parse");
  const gl = await json(ctx.s, "window.__r10gl ?? null");
  const last = log.filter((l) => l.t0 >= t0).at(-1);
  const req = res.filter((r) => r.start >= t0 - 1);
  // R-10.1: what of the time to the first frame came after the last response
  // (the page's own work, the renderer included), and the synchronous GPU
  // queries and long tasks in this interaction's window.
  const lastEnd = req.length ? Math.max(...req.map((r) => r.end)) : t0;
  const waits = gl ? gl.calls.filter((c) => c.at >= t0 && c.name !== "getSyncParameter" && c.name !== "fenceSync") : [];
  const fenceReads = gl ? gl.calls.filter((c) => c.at >= t0 && c.name === "getSyncParameter") : [];
  return {
    afterResponseMs: last?.frame ? round(last.frame - Math.max(t0, lastEnd)) : null,
    gpuWaits: gl ? { n: waits.length, byName: waits.reduce((m, c) => ((m[c.name] = (m[c.name] ?? 0) + 1), m), {}), totalMs: round(waits.reduce((x, c) => x + c.ms, 0)), maxMs: round(Math.max(0, ...waits.map((c) => c.ms))), beforeFrame: last?.frame ? waits.filter((c) => c.at <= last.frame).length : null } : null,
    fenceReads: gl ? { n: fenceReads.length, maxMs: round(Math.max(0, ...fenceReads.map((c) => c.ms))) } : null,
    longTasks: gl ? gl.long.filter((l) => l.at + l.ms >= t0).map((l) => round(l.ms)) : null,
    what,
    requests: req.map((r) => ({ path: r.path, ms: round(r.end - r.start), bytes: r.decoded })),
    requestMs: req.length ? round(req.reduce((s, r) => s + (r.end - r.start), 0)) : 0,
    parseMs: round(parses.filter((p) => p.at >= t0).reduce((s, p) => s + p.ms, 0)),
    rendererOp: last?.op ?? null,
    rendererMs: last ? round(last.ms) : null,
    elements: last?.elements ?? st.elements,
    toFirstFrameMs: last?.frame ? round(last.frame - t0) : null,
    camera: st.camera,
    state: st,
  };
}

/** Search latency in the page: from the input event to the first frame after React rendered the list. */
const SEARCH = (text) => `(async () => {
  const input = document.querySelector('#bx-search-input');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  input.focus();
  setter.call(input, '');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await __r10.frame();
  await __r10.frame();
  const t0 = performance.now();
  setter.call(input, ${JSON.stringify(text)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const sync = performance.now() - t0;
  const frame = (await __r10.frame()) - t0;
  const rows = [...document.querySelectorAll('.bx-arch-search li[data-result]')].map((li) => ({ type: li.getAttribute('data-result'), id: li.getAttribute('data-node') ?? li.getAttribute('data-group'), text: li.textContent.trim().slice(0, 160) }));
  return { sync, frame, rows, count: document.querySelector('#bx-search-count')?.textContent ?? null };
})()`;

const PLANS = {
  plane: {
    expand: ["/apps/api", "/apps/web", "/packages"],
    trace: { query: "notifications", node: sym("notifications", "apps/api/plane/bgtasks/notification_task.py") },
    blast: { query: "ProjectMember", node: sym("ProjectMember", "apps/api/plane/db/models/project.py") },
    searches: ["get", "get apps/api/plane/app", "apps/api", "notifications", "issue", "ProjectMember", "setup", "apps/web/services/issue", "views"],
    locate: [["group", "/apps/api/plane/app/views/analytic", "apps/api/plane/app/views/analytic"], ["symbol", sym("get", "apps/api/plane/api/views/issue.py"), "get issue.py"], ["group", "/apps/web/services/issue", "apps/web/services/issue"]],
  },
  airflow: {
    expand: ["/airflow-core", "/providers", "/task-sdk"],
    trace: { query: "Overview Dag/Overview", node: sym("Overview", "airflow-core/src/airflow/ui/src/pages/Dag/Overview/Overview.tsx") },
    blast: { query: "Overview Dag/Overview", node: sym("Overview", "airflow-core/src/airflow/ui/src/pages/Dag/Overview/Overview.tsx") },
    searches: ["setup_connections", "airflow-core/src/airflow/models", "get", "Overview", "providers/google", "dag", "execute"],
    locate: [["group", "/airflow-core/src/airflow/models", "airflow-core/src/airflow/models"], ["symbol", sym("Overview", "airflow-core/src/airflow/ui/src/pages/Dag/Overview/Overview.tsx"), "Overview Dag/Overview"]],
  },
  autogpt: {
    expand: ["/autogpt_platform/backend", "/autogpt_platform/frontend", "/classic"],
    trace: { query: "downloadArtifact", node: sym("downloadArtifact", "autogpt_platform/frontend/src/app/(platform)/copilot/components/ArtifactPanel/downloadArtifact.ts") },
    blast: { query: "downloadArtifact", node: sym("downloadArtifact", "autogpt_platform/frontend/src/app/(platform)/copilot/components/ArtifactPanel/downloadArtifact.ts") },
    searches: ["downloadArtifact", "autogpt_platform/frontend", "get", "connect-flow.test.tsx", "router", "useSupabase"],
    locate: [["group", "/autogpt_platform/frontend", "autogpt_platform/frontend"], ["symbol", sym("downloadArtifact", "autogpt_platform/frontend/src/app/(platform)/copilot/components/ArtifactPanel/downloadArtifact.ts"), "downloadArtifact"]],
  },
  readme: {
    expand: [],
    trace: { query: "placeOrder", node: null },
    blast: { query: "create_order", node: null },
    searches: ["placeOrder", "orders", "models.py", "api"],
    locate: [["group", "/api/models.py", "models.py"], ["symbol", null, "placeOrder"]],
  },
  synth10k: {
    expand: ["/packages", "/packages/p000", "/services/api"],
    trace: { query: "f0_0_0", node: null },
    blast: { query: "items_0", node: null },
    searches: ["f0_0_0", "packages/p042", "items_1", "m0.ts", "f1"],
    locate: [["group", "/packages/p042", "packages/p042"]],
  },
};

/**
 * R-10.2: wait while the page is hidden (a locked or sleeping display stops frames; a
 * measurement taken then would be wrong). Each wait is logged and recorded on the context.
 */
async function waitVisible(ctx, limitMs = Number(process.env.R10_HIDDEN_WAIT_MIN ?? "30") * 60 * 1000) {
  const start = Date.now();
  let warned = false;
  while ((await evaluate(ctx.s, "document.visibilityState")) !== "visible") {
    if (!warned) { console.log(`page hidden; waiting for it to be visible (up to ${limitMs / 60000} min)`); warned = true; }
    if (Date.now() - start > limitMs) throw new Error("page stayed hidden");
    await sleep(2000);
  }
  if (warned) { (ctx.hiddenWaits = ctx.hiddenWaits || []).push(Date.now() - start); await sleep(1500); }
}

async function pickResult(ctx, kind, id, query) {
  await waitVisible(ctx);
  await evaluate(ctx.s, SEARCH(query));
  await sleep(150);
  let target = id;
  if (target === null) target = await evaluate(ctx.s, "document.querySelector('.bx-arch-search li[data-result=symbol]')?.getAttribute('data-node') ?? null");
  const sel = kind === "symbol" ? `li[data-node="${target}"]` : `li[data-group="${target}"]`;
  return timed(ctx, `document.querySelector('.bx-arch-search ${sel} button')`, `Locate ${kind} ${target}`, { settleMs: 500 });
}

async function interact(a, servers) {
  const server = servers[a.name];
  const plan = PLANS[a.name];
  const runs = Number(a.runs ?? "3");
  const seconds = Number(a.seconds ?? "10");
  const out = { dataset: a.name, runs: [] };
  for (let run = 1; run <= runs; run++) {
    const ctx = await launch(a.browser, { width: 1400, height: 900, emulate: false, preload: [...(a["slow-gl"] ? [PRELOAD_SLOW_GL(Number(a["slow-gl"]))] : []), ...(a.canvas === "1" ? [PRELOAD_GL, PRELOAD_CANVAS] : [PRELOAD_GL])] });
    const r = { run, browser: ctx.browser, startedAt: new Date().toISOString(), slowGlMs: a["slow-gl"] ? Number(a["slow-gl"]) : undefined };
    try {
      const opened = await openApp(ctx, server);
      r.enter = { clickToFirstFrameMs: round(opened.clickToFirstFrame), resources: opened.resources.map((x) => ({ path: x.path, ms: round(x.end - x.start), bytes: x.decoded })), parses: opened.parses.map((p) => ({ ms: round(p.ms), chars: p.chars })), elements: opened.state.elements };
      await evaluate(ctx.s, "__r10.instrument()");
      if (a.identify) await evaluate(ctx.s, `(() => { const r = __r10.renderer(); r.options.identify = ${JSON.stringify(a.identify)}; r.sigma.refresh(); return 1; })()`);
      // Sustained motion at the initial cut.
      await waitVisible(ctx);
      const m = await evaluate(ctx.s, MOTION(seconds));
      r.motionInitial = { frameMs: summary(m.intervals), frames: m.intervals.length, visibility: m.visibility, viewport: m.viewport, elements: opened.state.elements };
      // Expand and collapse, ten times each (or as many targets as exist).
      r.expand = [];
      r.collapse = [];
      for (let i = 0; i < 10 && plan.expand.length > 0; i++) {
        const g = plan.expand[i % plan.expand.length];
        const has = await evaluate(ctx.s, `!!__r10.rowButton(${JSON.stringify(g)}, 'Expand')`);
        if (!has) continue;
        const cam = (await json(ctx.s, "__r10.state()")).camera;
        const e = await timed(ctx, `__r10.rowButton(${JSON.stringify(g)}, 'Expand')`, `expand ${g}`);
        e.cameraKept = sameCamera(cam, e.camera);
        r.expand.push({ ...e, state: undefined, camera: undefined });
        const c = await timed(ctx, `__r10.rowButton(${JSON.stringify(g)}, 'Collapse') ?? __r10.button('Collapse all')`, `collapse ${g}`);
        r.collapse.push({ ...c, state: undefined, camera: undefined });
      }
      // Test filter, ten changes each way.
      r.filter = [];
      // `--profile FILE`: a CPU profile of the filter changes (run number appended), to explain slow ones.
      if (a.profile) {
        await ctx.s.send("Profiler.enable");
        await ctx.s.send("Profiler.setSamplingInterval", { interval: 200 });
        await ctx.s.send("Profiler.start");
      }
      for (let i = 0; i < 10; i++) {
        for (const which of [1, 0]) {
          const f = await timed(ctx, `document.querySelectorAll('.bx-arch-filter input')[${which}]`, which ? "include" : "exclude");
          r.filter.push({ ...f, state: undefined, camera: undefined });
        }
      }
      if (a.profile) {
        const stopped = await ctx.s.send("Profiler.stop");
        writeFileSync(`${a.profile}-run${run}.cpuprofile`, JSON.stringify(stopped.result.profile));
      }
      // Search (B5 in the browser): each query 3 warm-ups, then 20 timed.
      r.search = {};
      for (const q of plan.searches) {
        const times = [];
        const frames = [];
        let last = null;
        for (let i = 0; i < 23; i++) {
          const v = await evaluate(ctx.s, SEARCH(q));
          if (i >= 3) {
            times.push(v.sync);
            frames.push(v.frame);
          }
          last = v;
        }
        r.search[q] = { syncMs: summary(times), toFrameMs: summary(frames), rows: last.rows.length, count: last.count, ids: last.rows.map((x) => `${x.type}:${x.id}`) };
      }
      await evaluate(ctx.s, SEARCH(""));
      // Locate from a search result.
      r.locate = [];
      for (const [kind, id, query] of plan.locate) {
        await click(ctx.s, "__r10.button('Collapse all')", "Collapse all").catch(() => undefined);
        await settle(ctx.s);
        const cam = (await json(ctx.s, "__r10.state()")).camera;
        const l = await pickResult(ctx, kind, id, query);
        await sleep(600);
        const after = await json(ctx.s, "__r10.state()");
        r.locate.push({ ...l, state: undefined, camera: undefined, cameraMoved: !sameCamera(cam, after.camera), selected: after.inspector });
      }
      // Search independence from the displayed cut: the same queries now (expanded, include) as at the start.
      await click(ctx.s, "document.querySelectorAll('.bx-arch-filter input')[1]", "include");
      await settle(ctx.s);
      r.searchCutIndependent = {};
      for (const q of plan.searches) {
        const v = await evaluate(ctx.s, SEARCH(q));
        r.searchCutIndependent[q] = JSON.stringify(v.rows.map((x) => `${x.type}:${x.id}`)) === JSON.stringify(r.search[q].ids);
      }
      await click(ctx.s, "document.querySelectorAll('.bx-arch-filter input')[0]", "exclude");
      await settle(ctx.s);
      await evaluate(ctx.s, SEARCH(""));
      // TRACE and BLAST: the marks drawn on the map.
      r.marks = [];
      for (const [kind, spec, button] of [["trace", plan.trace, "Follow from here"], ["blast", plan.blast, "What depends on this?"]]) {
        await pickResult(ctx, "symbol", spec.node, spec.query);
        for (let i = 0; i < 5; i++) {
          const cam = (await json(ctx.s, "__r10.state()")).camera;
          const q = await timed(ctx, `__r10.button(${JSON.stringify(button)}, '.bx-inspector')`, `${kind}`, { settleMs: 300 });
          r.marks.push({ ...q, kind, total: q.state.query?.total ?? null, status: q.state.query?.status ?? null, cameraKept: sameCamera(cam, q.camera), state: undefined, camera: undefined });
          const c = await timed(ctx, "__r10.button('Clear', '.bx-arch-query')", `clear ${kind}`);
          r.marks.push({ ...c, kind: `clear-${kind}`, state: undefined, camera: undefined });
        }
      }
      // Sustained motion again, at the cut the interactions left, with a TRACE shown.
      await pickResult(ctx, "symbol", plan.trace.node, plan.trace.query);
      await timed(ctx, "__r10.button('Follow from here', '.bx-inspector')", "trace for motion", { settleMs: 300 });
      await waitVisible(ctx);
      const m2 = await evaluate(ctx.s, MOTION(seconds));
      const st2 = await json(ctx.s, "__r10.state()");
      r.motionAfter = { frameMs: summary(m2.intervals), frames: m2.intervals.length, visibility: m2.visibility, viewport: m2.viewport, elements: st2.elements, marks: st2.query?.kind ?? null };
      // R-10.1: the renderer's own record of its deferred checks, and its fallbacks (none expected).
      r.drawChecks = await json(ctx.s, "(__r10.renderer()?.drawChecks?.() ?? null)");
      // R-10.2: every overlay draw of the run, timed in both builds; the layout's own timing (remediated build).
      r.overlayDrawMs = summary(await json(ctx.s, "(__r10.drawMs ?? [])"));
      r.layoutTiming = await json(ctx.s, "(__r10.renderer()?.layoutTiming?.() ?? null)");
      r.backendFailures = await json(ctx.s, "__r10.renderer()?.backendFailures?.().map((f) => f.layer + ':' + f.stage) ?? null");
      r.errors = ctx.errors;
    } catch (e) {
      r.failed = String(e.stack ?? e);
      r.errors = ctx.errors;
    } finally {
      await ctx.close();
    }
    out.runs.push(r);
    console.log(`${a.name} run ${run}: ${r.failed ? `FAILED ${r.failed.split("\n")[0]}` : `enter ${r.enter.clickToFirstFrameMs} ms, motion ${r.motionInitial.frameMs.median}/${r.motionInitial.frameMs.p95} ms, expand ${summary(r.expand.map((x) => x.toFirstFrameMs)).median} ms, filter ${summary(r.filter.map((x) => x.toFirstFrameMs)).median} ms, errors ${r.errors.length}`}`);
    writeFileSync(a.out, JSON.stringify(out, null, 2));
  }
  return out;
}

// ── R-10.1-C/D: the same scenarios at four viewports, before and after ──

/**
 * The readability and layout scenarios of R-10.1, per dataset: the first
 * screen; groups and symbols located from search (selected, framed); groups
 * opened; the dense clusters opened file by file, framed and zoomed 3×.
 * `open` lists groups expanded after the Locate; `deep` opens every group
 * inside, breadth first, up to `deep` expansions.
 */
const VISUAL = {
  readme: [{ name: "symbol-placeOrder", kind: "symbol", query: "placeOrder" }, { name: "group-models", kind: "group", id: "/api/models.py", query: "models.py" }],
  autogpt: [
    { name: "frontend", kind: "group", id: "/autogpt_platform/frontend", query: "autogpt_platform/frontend", open: true },
    { name: "autogpt_libs", kind: "group", id: null, query: "autogpt_libs", open: true },
    { name: "symbol-downloadArtifact", kind: "symbol", id: sym("downloadArtifact", "autogpt_platform/frontend/src/app/(platform)/copilot/components/ArtifactPanel/downloadArtifact.ts"), query: "downloadArtifact" },
  ],
  plane: [
    { name: "apps-admin", kind: "group", id: "/apps/admin", query: "apps/admin", open: true },
    // R-10.2: the brief's apps/api/plane, opened.
    { name: "apps-api-plane", kind: "group", id: "/apps/api/plane", query: "apps/api/plane", open: true },
    { name: "dense-contract-app", kind: "group", id: "/apps/api/plane/tests/contract/app", query: "apps/api/plane/tests/contract/app", deep: 80 },
  ],
  airflow: [
    { name: "providers", kind: "group", id: "/providers", query: "providers", open: true },
    { name: "dense-test_scheduler_job", kind: "group", id: "/airflow-core/tests/unit/jobs", query: "airflow-core/tests/unit/jobs", open: true, then: "/airflow-core/tests/unit/jobs/test_scheduler_job.py" },
  ],
  synth10k: [{ name: "p042", kind: "group", id: "/packages/p042", query: "packages/p042", open: true }],
  dense: [{ name: "dense-cluster", kind: "group", id: "/cluster", query: "cluster", deep: 80 }],
};

/** Page layout facts: the map's size, horizontal overflow, and elements that spill out of the viewport. */
const LAYOUT_STATE = `(() => {
  const W = document.documentElement.clientWidth;
  const map = document.querySelector('.bx-arch .ov-canvas');
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
  const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
  const spill = [];
  for (const el of document.querySelectorAll('.bx-app *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > W + 1 || r.left < -1) spill.push({ el: name(el), right: Math.round(r.right), left: Math.round(r.left), text: (el.textContent || '').trim().slice(0, 60) });
    if (spill.length > 40) break;
  }
  // Text cut off inside its own box (overflow hidden and wider than it shows), outside the map.
  const clippedText = [];
  for (const el of document.querySelectorAll('.bx-app button, .bx-app a, .bx-app li, .bx-app span, .bx-app dd, .bx-app td, .bx-app p, .bx-app h2, .bx-app h3')) {
    if (el.closest('.ov-canvas')) continue;
    const cs = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'visible' && cs.textOverflow !== 'ellipsis' && el.clientWidth > 0) clippedText.push({ el: name(el), text: (el.textContent || '').trim().slice(0, 60) });
    if (clippedText.length > 40) break;
  }
  const toolbar = document.querySelector('.bx-arch-toolbar');
  const area = document.querySelector('.bx-arch');
  return {
    viewport: { width: W, height: document.documentElement.clientHeight, dpr: window.devicePixelRatio },
    pageScroll: { x: document.documentElement.scrollWidth > W, width: document.documentElement.scrollWidth },
    map: map ? box(map) : null,
    archArea: area ? box(area) : null,
    toolbarTop: toolbar && area ? Math.round(toolbar.getBoundingClientRect().top - area.getBoundingClientRect().top) : null,
    nav: (() => { const n = document.querySelector('.bx-nav'); return n ? { ...box(n), scrollW: n.scrollWidth, clientW: n.clientWidth } : null; })(),
    inspector: (() => { const n = document.querySelector('.bx-inspector, .bx-arch-inspector'); return n ? { ...box(n), scrollW: n.scrollWidth, clientW: n.clientWidth } : null; })(),
    spill,
    clippedText,
  };
})()`;

/** What the map shows now: discs cut by the map's edge, visible groups without a title, the hidden-label disclosure. */
async function mapFacts(ctx) {
  const sc = await json(ctx.s, "__r10.scene()");
  if (sc === null) return null;
  const W = sc.size.width;
  const H = sc.size.height;
  const clipped = sc.discs.filter((d) => d.visible && d.r >= 2 && (d.x - d.r < -1 || d.y - d.r < -1 || d.x + d.r > W + 1 || d.y + d.r > H + 1));
  return {
    size: sc.size,
    elements: sc.elements,
    groupsVisible: sc.groupsVisible,
    symbols: sc.symbols,
    symbolsVisible: sc.symbolsVisible,
    clippedDiscs: clipped.length,
    clippedExamples: clipped.slice(0, 6).map((d) => `${d.id} (${d.role})`),
    smallGroups: sc.discs.filter((d) => d.role === "collapsed" && d.visible && d.r < 18).length,
    stats: await json(ctx.s, "(__r10.renderer()?.annotationStats?.() ?? null)"),
    camera: sc.camera,
  };
}

/**
 * Whether a text on the map can be the title of this group: its name or its
 * name within its parent, whole; or the start of one, when the text is cut
 * off inside the name.
 */
function canName(raw, d) {
  const cutOff = raw.endsWith("…");
  const parts = raw.replace(/…$/, "").split(" · ");
  const stem = parts[0];
  if (stem === "") return false;
  const names = [d.label, d.id.replace(/^\//, "")];
  return names.some((n) => (cutOff && parts.length === 1 ? n.startsWith(stem) : n === stem));
}

/**
 * R-10.2: how each visible group is identified, checked against what the 2D
 * overlay drew and what the map key lists (not taken from the renderer's
 * word for it): a title near its disc (R-10.1's test), a title joined to its
 * rim by a recorded leader line, or its number drawn as a marker on or
 * touching its disc (or joined to it by a line) with a key entry giving that
 * number for that group. A group with none of these but listed in the key's
 * "too crowded" list is `keyOnly`; with nothing at all, `none`.
 */
function identificationFacts(rec, sc, key, named) {
  const texts = rec.text.filter((t) => t.layer === "annotations").map((t) => ({ ...boxOfText(t), raw: t.text, font: t.font, color: t.color }));
  const lines = (rec.lines ?? []).filter((l) => String(l.color).toLowerCase() === "#9cc3ff" && Math.hypot(l.to.x - l.from.x, l.to.y - l.from.y) > 0.5);
  // The layout's text boxes are 2 px wider each side than the glyphs recorded here: tolerances allow for it.
  const near = (p, b, pad = 2.6) => p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;
  const onRim = (p, d) => Math.abs(Math.hypot(p.x - d.x, p.y - d.y) - d.r) <= 1.6;
  const joined = (d, t) => lines.some((l) => (onRim(l.from, d) && near(l.to, t)) || (onRim(l.to, d) && near(l.from, t)));
  const boxDist = (d, t) => { const x = Math.max(t.x, Math.min(d.x, t.x + t.w)); const y = Math.max(t.y, Math.min(d.y, t.y + t.h)); return Math.hypot(x - d.x, y - d.y) - d.r; };
  const prefix = (d, t) => !/^\d+$/.test(t.raw) && canName(t.raw, d);
  const keyed = new Map((key ?? []).map((k) => [k.id, k]));
  const out = { title: 0, leader: 0, marker: 0, keyOnly: 0, none: 0, noneExamples: [], markerWithoutKey: 0, numberNearOther: 0, unmarkedIds: [] };
  const groups = sc.discs.filter((d) => d.role === "collapsed" && d.visible && d.x >= 0 && d.y >= 0 && d.x <= sc.size.width && d.y <= sc.size.height);
  for (const d of groups) {
    if (named(d)) { out.title += 1; continue; }
    if (texts.some((t) => prefix(d, t) && joined(d, t))) { out.leader += 1; continue; }
    const k = keyed.get(d.id);
    const markers = texts.filter((t) => /bold/.test(t.font) && /^\d+$/.test(t.raw) && (boxDist(d, t) <= 3.6 || joined(d, t)));
    const marked = markers.some((t) => k !== undefined && k.numbered && Number(t.raw) === k.number);
    if (marked) { out.marker += 1; continue; }
    if (markers.length > 0 && (k === undefined || !k.numbered)) out.markerWithoutKey += 1;
    // Another group's number drawn off its own disc and close to this one (the layout keeps 3 px; glyph boxes
    // recorded here differ from the layout's by up to about 0.6 px, so under 2.4 px is a real fault).
    if (k === undefined || !k.numbered) {
      for (const t of texts) {
        if (!/bold/.test(t.font) || !/^\d+$/.test(t.raw)) continue;
        const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
        if (groups.some((o) => o.id !== d.id && Math.hypot(cx - o.x, cy - o.y) <= o.r)) continue;
        const gap = boxDist(d, t);
        if (gap < 2.4) { out.numberNearOther += 1; out.numberNearOtherMinGap = Math.min(out.numberNearOtherMinGap ?? Infinity, gap); break; }
      }
    }
    out.unmarkedIds.push(d.id);
    if (k !== undefined && !k.numbered) { out.keyOnly += 1; continue; }
    out.none += 1;
    if (out.noneExamples.length < 8) out.noneExamples.push(d.id);
  }
  out.visible = groups.length;
  // Leader lines that cross a text box other than the one they lead to, or each other.
  let crossText = 0;
  let crossLines = 0;
  const hits = (a, b, o) => { let t0 = 0, t1 = 1; const dx = b.x - a.x, dy = b.y - a.y; const e = 0.5; for (const [p, q] of [[-dx, a.x - (o.x + e)], [dx, o.x + o.w - e - a.x], [-dy, a.y - (o.y + e)], [dy, o.y + o.h - e - a.y]]) { if (p === 0) { if (q <= 0) return false; continue; } const t = q / p; if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; } } return t1 - t0 > 1e-6; };
  const leaderLines = lines.filter((l) => !(texts.some((t) => /bold/.test(t.font) && near(l.from, t, 3.5) && near(l.to, t, 3.5))));
  for (const l of leaderLines) {
    for (const t of texts) if (hits(l.from, l.to, t) && !near(l.to, t) && !near(l.from, t)) crossText += 1;
  }
  for (let i = 0; i < leaderLines.length; i++) for (let j = i + 1; j < leaderLines.length; j++) { const A = leaderLines[i], B = leaderLines[j]; const x = segX(A.from, A.to, B.from, B.to); if (x !== null) crossLines += 1; }
  out.leaderLines = leaderLines.length;
  out.leaderCrossText = crossText;
  out.leaderCrossLines = crossLines;
  out.markersDrawn = texts.filter((t) => /bold/.test(t.font) && /^\d+$/.test(t.raw)).length;
  // Clutter: annotation text drawn (count and area, px²) and leader ink (total length, px).
  out.annotationTexts = texts.length;
  out.annotationTextArea = Math.round(texts.reduce((n, t) => n + t.w * t.h, 0));
  out.leaderLength = Math.round(leaderLines.reduce((n, l) => n + Math.hypot(l.to.x - l.from.x, l.to.y - l.from.y), 0));
  return out;
}

/** R-10.2: count badges as laid out: by shape, the text they carry, their area, and whether each states its relationship's count. */
const BADGE_FACTS = `(() => {
  const r = __r10.renderer();
  const l = r && r.layout;
  if (!l || !r.current) return null;
  const rels = new Map(r.current.relationships.map((v) => [v.edge.id, v]));
  const b = l.badges;
  const pip = (x) => x.shape === 'pip';
  const half = (x) => (pip(x) ? 4 : 7);
  let mismatched = 0;
  for (const x of b) { if (x.edge !== undefined) { const v = rels.get(x.edge); if (!v || v.edge.count !== x.count || (pip(x) !== (!v.edge.direct && v.edge.count === 1))) mismatched += 1; } }
  return {
    drawn: b.length,
    pips: b.filter(pip).length,
    numericOnes: b.filter((x) => !pip(x) && x.text === '1').length,
    numeric: b.filter((x) => !pip(x)).length,
    glyphs: b.filter((x) => !pip(x)).reduce((n, x) => n + x.text.length, 0),
    inkArea: Math.round(b.reduce((n, x) => n + x.width * 2 * half(x), 0)),
    hidden: l.stats.counts.hidden,
    shownStat: l.stats.counts.shown,
    countOneRelationships: r.current.relationships.filter((v) => !v.edge.direct && v.edge.count === 1).length,
    relationships: r.current.relationships.length,
    mismatched,
    selectedLabel: l.texts.filter((t) => t.color === '#ffe08a').map((t) => t.text),
  };
})()`;

/** R-10.2: the map key as the page shows it. */
const KEY_STATE = `(() => { for (const b of document.querySelectorAll('.bx-arch-key .bx-showmore button')) if (/^Show all/.test(b.textContent)) b.click(); return 1; })(), new Promise((r) => setTimeout(r, 120)).then(() => [...document.querySelectorAll('.bx-arch-key li[data-group]')].map((li) => ({ id: li.getAttribute('data-group'), number: Number(li.getAttribute('data-number')), numbered: !!li.querySelector('.bx-arch-key-number'), current: !!li.querySelector('[aria-current]') })))`;

/** R-10.2: a mouse click on the map at map coordinates (x, y), through the browser's input, as a user's. */
async function clickMap(ctx, x, y) {
  const at = await evaluate(ctx.s, `(() => { const m = document.querySelector('.bx-arch .ov-canvas'); m.scrollIntoView({ block: 'nearest' }); const r = m.getBoundingClientRect(); return { x: r.x + ${x}, y: r.y + ${y} }; })()`);
  await sleep(150);
  await ctx.s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await ctx.s.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
  await ctx.s.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
  // The pointer leaves the map, so its hover name (a transient tooltip) is not in the measured frame.
  // (At 400 px the map fills the top of the viewport once scrolled to, so the corner is not enough.)
  const away = await evaluate(ctx.s, `(() => { const r = document.querySelector('.bx-arch .ov-canvas').getBoundingClientRect(); const H = innerHeight, W = innerWidth; if (r.bottom + 6 < H) return { x: 4, y: r.bottom + 4 }; if (r.top > 6) return { x: 4, y: r.top - 4 }; if (r.right + 6 < W) return { x: r.right + 4, y: 4 }; return { x: 4, y: H - 2 }; })()`);
  await ctx.s.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: away.x, y: away.y });
}

async function visual(a, servers) {
  const server = servers[a.name];
  const plan = VISUAL[a.name] ?? [];
  const viewports = (a.viewports ?? "400x900,768x1024,1280x800,1920x1080").split(",");
  const canvas = a.canvas === "1";
  const out = { dataset: a.name, backend: canvas ? "canvas" : "webgl", label: a.label ?? null, viewports: [] };
  mkdirSync(a.out, { recursive: true });
  for (const vp of viewports) {
    const [width, height] = vp.split("x").map(Number);
    const ctx = await launch(a.browser, { width, height, preload: canvas ? [PRELOAD_CANVAS] : [] });
    const v = { viewport: vp, shots: [] };
    const shot = async (name) => {
      await waitVisible(ctx);
      if (a.identify) await evaluate(ctx.s, `(() => { const r = __r10.renderer(); if (r && r.options.identify !== ${JSON.stringify(a.identify)}) { r.options.identify = ${JSON.stringify(a.identify)}; r.sigma.refresh(); } return 1; })()`);
      await sleep(700);
      // R-10.1: the Architecture column scrolls. Record whether the map was in view, then bring it in.
      const mapInView = await json(ctx.s, "(() => { const m = document.querySelector('.bx-arch-canvas'); if (!m) return null; const r = m.getBoundingClientRect(); const ok = r.top >= -1 && r.bottom <= innerHeight + 1; m.scrollIntoView({ block: 'nearest' }); return ok; })()");
      await sleep(250);
      const file = join(a.out, `${a.name}-${vp}-${canvas ? "canvas" : "webgl"}-${name}.png`);
      await screenshot(ctx, file, width, height);
      const entry = { name, file, mapInView, layout: await evaluate(ctx.s, LAYOUT_STATE), map: await mapFacts(ctx), state: await json(ctx.s, "(() => { const s = __r10.state(); return { inspector: s.inspector, alerts: s.alerts, crumbs: s.crumbs }; })()") };
      // R-10.2: the map key, the count badges as laid out, the layout's timing (the remediated build only).
      entry.key = await evaluate(ctx.s, KEY_STATE);
      entry.badges = await json(ctx.s, BADGE_FACTS);
      entry.timing = await json(ctx.s, "(__r10.renderer()?.layoutTiming?.() ?? null)");
      entry.identification = await json(ctx.s, "(() => { const i = __r10.renderer()?.identification?.(); return i ? { numbered: i.numbered.length, unmarked: i.unmarked.length, groups: i.groups.length } : null; })()");
      // R-10.2: each group's identity as laid out, with its on-screen radius (for diagnosis; checked against the drawing above).
      entry.identities = await json(ctx.s, "(() => { const r = __r10.renderer(); const l = r?.layout; if (!l || !l.identities || !r.current) return null; const ids = new Map(l.identities.map((x) => [x.id, x])); const out = []; for (const d of r.current.discs) { const i = ids.get(d.group.id); if (!i) continue; const v = r.sigma.graphToViewport({ x: d.group.region.x, y: d.group.region.y }); const e = r.sigma.graphToViewport({ x: d.group.region.x + d.group.region.r, y: d.group.region.y }); out.push([i.id, i.how, i.number, i.role, Math.round(Math.hypot(e.x - v.x, e.y - v.y) * 10) / 10, Math.round(v.x), Math.round(v.y)]); } return out; })()");
      entry.inspectorText = await evaluate(ctx.s, "(document.querySelector('.bx-arch-inspector h2, .bx-inspector-empty')?.textContent ?? '').slice(0, 240)");
      if (canvas) {
        await evaluate(ctx.s, "(() => { __r10rec.on = true; __r10rec.text.length = 0; __r10rec.images.length = 0; __r10rec.curves.length = 0; __r10rec.arcs.length = 0; __r10rec.rects = []; __r10rec.rings = []; __r10rec.lines = []; __r10.renderer().sigma.refresh(); __r10rec.on = false; return 1; })()");
        const rec = await json(ctx.s, "__r10rec");
        entry.drawn = drawnGeometry(rec, entry.map?.size ?? { width, height });
        // Visible groups with no title anywhere near them (a dot with no name).
        const sc = await json(ctx.s, "__r10.scene()");
        const texts = rec.text.filter((t) => t.layer === "annotations" || t.layer === "labels").map((t) => ({ ...boxOfText(t), raw: t.text }));
        // Each text names one group: of those it can name, the one whose rim is nearest its box, within 14 px.
        // (Until 2026-12-25 any group whose name began with the text's first six letters counted, so one
        // "providers/…" named every neighbour and too few groups were reported as named only in the key.)
        const owners = new Set();
        for (const t of texts) {
          let best = null;
          for (const d of sc.discs) {
            if (!d.visible || !canName(t.raw, d)) continue;
            const nx = Math.max(t.x, Math.min(d.x, t.x + t.w));
            const ny = Math.max(t.y, Math.min(d.y, t.y + t.h));
            const gap = Math.max(0, Math.hypot(nx - d.x, ny - d.y) - d.r);
            if (gap <= 14 && (best === null || gap < best.gap || (gap === best.gap && d.r < best.d.r))) best = { d, gap };
          }
          if (best !== null) owners.add(best.d.id);
        }
        const named = (d) => owners.has(d.id);
        const vis = sc.discs.filter((d) => d.role === "collapsed" && d.visible && d.x >= 0 && d.y >= 0 && d.x <= sc.size.width && d.y <= sc.size.height);
        entry.untitledGroups = vis.filter((d) => !named(d)).length;
        entry.visibleGroups = vis.length;
        entry.untitledExamples = vis.filter((d) => !named(d)).slice(0, 8).map((d) => d.id);
        // R-10.1: the selection ring (the selection colour, #ffe08a) drawn on the map, if any.
        entry.selectionRings = (rec.rings ?? []).filter((r) => r.color.toLowerCase() === '#ffe08a').map((r) => (r.curve ? { curve: true } : { x: Math.round(r.x), y: Math.round(r.y), r: Math.round(r.r) }));
        entry.disclosure = rec.text.filter((t) => t.layer === 'annotations' && /^(Not labelled|\d[\d,]* (symbols? (is|are) too close|numbered))/.test(t.text)).map((t) => t.text);
        entry.identified = identificationFacts(rec, sc, entry.key, named);
        // Where this reading of the drawing and the layout's own word for it differ on whether a group has a mark.
        const said = new Map((entry.identities ?? []).map((i) => [i[0], i[1]]));
        entry.disagreements = vis.filter((d) => said.has(d.id) && (said.get(d.id) === "unmarked") !== entry.identified.unmarkedIds.includes(d.id)).map((d) => [d.id, said.get(d.id)]);
        entry.identified.unmarkedIds = undefined;
      }
      v.shots.push(entry);
      console.log(`${a.name} ${vp} ${name}: map ${entry.layout.map ? `${entry.layout.map.w}x${entry.layout.map.h}` : "none"}, page scroll ${entry.layout.pageScroll.x}, spill ${entry.layout.spill.length}, clipped discs ${entry.map?.clippedDiscs ?? "-"}${entry.drawn ? `, text collisions ${entry.drawn.titleCollisions.n + entry.drawn.symbolLabelCollisions.n + entry.drawn.labelTitleCollisions.n}, badge overlaps ${entry.drawn.badgeOverlaps.n + entry.drawn.badgeTitleOverlaps.n}, crossed unbacked ${entry.drawn.textsCrossedUnbacked}, untitled ${entry.untitledGroups}/${entry.visibleGroups}, identified t${entry.identified.title}/l${entry.identified.leader}/m${entry.identified.marker}/k${entry.identified.keyOnly}/none${entry.identified.none}, disagreements ${entry.disagreements.length}` : ""}${entry.badges ? `, badges ${entry.badges.numeric}+${entry.badges.pips}p hidden ${entry.badges.hidden}` : ""}`);
    };
    try {
      await openApp(ctx, server);
      await settle(ctx.s, 800);
      // The top of the page as it opens (navigation, toolbar), before any shot scrolls the map into view.
      await evaluate(ctx.s, "(scrollTo(0, 0), document.querySelector('.bx-arch.bx-canvas-area')?.scrollTo(0, 0), 1)");
      await sleep(200);
      await screenshot(ctx, join(a.out, `${a.name}-${vp}-${canvas ? "canvas" : "webgl"}-page-top.png`), width, height);
      v.pageTop = await evaluate(ctx.s, "(() => { const n = document.querySelector('.bx-nav'); const r = n?.getBoundingClientRect(); const items = [...document.querySelectorAll('.bx-nav-item')].map((e) => e.getBoundingClientRect()); return { nav: r ? { x: r.x, y: r.y, w: r.width, h: r.height, scrollW: n.scrollWidth, clientW: n.clientWidth } : null, itemsOutside: items.filter((b) => b.right > innerWidth + 0.5 || b.left < -0.5).length, items: items.length, docScrollW: document.documentElement.scrollWidth, innerWidth }; })()");
      await shot("initial");
      for (const step of plan) {
        await click(ctx.s, "__r10.button('Collapse all')", "Collapse all").catch(() => undefined);
        await settle(ctx.s, 600);
        if (step.kind === "symbol") {
          await pickResult(ctx, "symbol", step.id ?? null, step.query);
          await settle(ctx.s, 600);
          await shot(`${step.name}-located`);
          continue;
        }
        let id = step.id;
        if (id === null) {
          await evaluate(ctx.s, SEARCH(step.query));
          await sleep(200);
          id = await evaluate(ctx.s, "document.querySelector('.bx-arch-search li[data-result=group]')?.getAttribute('data-group') ?? null");
          if (id === null) { v.shots.push({ name: step.name, failed: "no group result" }); continue; }
        }
        await pickResult(ctx, "group", id, step.query);
        await settle(ctx.s, 600);
        await shot(`${step.name}-located`);
        if (step.open || step.deep) {
          const b = await evaluate(ctx.s, `!!__r10.rowButton(${JSON.stringify(id)}, 'Expand')`);
          if (b) { await click(ctx.s, `__r10.rowButton(${JSON.stringify(id)}, 'Expand')`, `expand ${id}`); await settle(ctx.s, 600); }
          for (let i = 0; i < (step.deep ?? 0); i++) {
            const next = await evaluate(ctx.s, `(() => { for (const li of document.querySelectorAll('.bx-arch-outline li[data-group]')) { const g = li.getAttribute('data-group'); if (g !== ${JSON.stringify(id)} && !g.startsWith(${JSON.stringify(id + "/")})) continue; const b = __r10.rowButton(g, 'Expand'); if (b && !b.disabled) return g; } return null; })()`);
            if (next === null) break;
            await click(ctx.s, `__r10.rowButton(${JSON.stringify(next)}, 'Expand')`, `expand ${next}`);
            await settle(ctx.s, 300);
            if ((await json(ctx.s, "__r10.state()")).alerts.some((x) => x.kind === "cutTooLarge" || x.kind === "cutTooDense")) break;
          }
          if (step.then) {
            const t = await evaluate(ctx.s, `!!__r10.rowButton(${JSON.stringify(step.then)}, 'Expand')`);
            if (t) { await click(ctx.s, `__r10.rowButton(${JSON.stringify(step.then)}, 'Expand')`, `expand ${step.then}`); await settle(ctx.s, 600); }
          }
          const target = step.then ?? id;
          // Framed again from search (selects and frames what is now open).
          await pickResult(ctx, "group", target, target.replace(/^\//, ""));
          await settle(ctx.s, 600);
          await shot(`${step.name}-opened-framed`);
          if (step.deep || step.then) {
            await evaluate(ctx.s, "(() => { const r = __r10.renderer(); const s = r.sigma.getCamera().getState(); r.sigma.getCamera().setState({ ...s, ratio: s.ratio / 3 }); return 1; })()");
            await shot(`${step.name}-zoomed-3x`);
          }
          await click(ctx.s, "__r10.button('Fit')", "Fit");
          await sleep(500);
          await shot(`${step.name}-fit`);
        }
      }
      if (a.extras !== "0") {
        // R-10.2: a relationship selected on the map (a count-1 one where there is one), by a click on its badge or pip.
        const target = await json(ctx.s, "(() => { const l = __r10.renderer()?.layout; if (!l) return null; const b = [...l.badges].sort((x, y) => Number(y.shape === 'pip') - Number(x.shape === 'pip') || Number(x.text === '1' ? 0 : 1) - Number(y.text === '1' ? 0 : 1))[0]; return b ? { x: b.x, y: b.y, text: b.text, shape: b.shape ?? 'count', edge: b.edge ?? null } : null; })()");
        if (target !== null) {
          await clickMap(ctx, target.x, target.y);
          await settle(ctx.s, 500);
          await shot("relationship-selected");
          v.shots[v.shots.length - 1].clicked = target;
        }
        // R-10.2: a symbol selected on the map by a click, where one is on screen.
        const sym = await json(ctx.s, "(() => { const r = __r10.renderer(); if (!r || !r.current) return null; const d = r.sigma.getDimensions(); let best = null; r.current.graph.forEachNode((k, a) => { if (a.element !== 'symbol' || best) return; const v = r.sigma.graphToViewport(a); if (v.x > 30 && v.y > 30 && v.x < d.width - 30 && v.y < d.height - 30) best = { x: v.x, y: v.y, id: a.nodeId }; }); return best; })()");
        if (sym !== null) {
          await clickMap(ctx, sym.x, sym.y);
          await settle(ctx.s, 500);
          await shot("symbol-clicked");
          v.shots[v.shots.length - 1].clicked = sym;
        }
        // R-10.2: a map-key entry chosen: the group is selected and framed.
        const entryId = await evaluate(ctx.s, "document.querySelector('.bx-arch-key li[data-group] button')?.closest('li')?.getAttribute('data-group') ?? null");
        if (entryId !== null) {
          await click(ctx.s, `document.querySelector('.bx-arch-key li[data-group="' + CSS.escape(${JSON.stringify(entryId)}) + '"] button')`, "map key entry");
          await settle(ctx.s, 600);
          await shot("key-entry-located");
          v.shots[v.shots.length - 1].keyEntry = entryId;
        }
      }
      v.errors = ctx.errors;
    } catch (e) {
      v.failed = String(e.stack ?? e);
      v.errors = ctx.errors;
    } finally {
      await ctx.close();
    }
    out.viewports.push(v);
    writeFileSync(join(a.out, `visual-${a.name}-${canvas ? "canvas" : "webgl"}.json`), JSON.stringify(out, null, 2));
    if (v.failed) console.log(`${a.name} ${vp}: FAILED ${v.failed.split("\n")[0]}`);
  }
  return out;
}

// ── R-10.1-B: WebGL failure injection ──────────────────────────────────

/**
 * Injects one WebGL failure into one overlay layer of the real Explorer,
 * chosen by its canvas class (\`sigma-ov-<layer>-gl\`): a shader that does
 * not compile, a program that does not link (both at set-up), or a WebGL
 * error raised by the layer's draws once \`__r10inject.armed\` is set (one
 * real INVALID_ENUM from an invalid \`bindBuffer\` target after the draw).
 */
const PRELOAD_INJECT = (layer, kind) => `
(() => {
  const inject = (window.__r10inject = { layer: ${JSON.stringify(layer)}, kind: ${JSON.stringify(kind)}, armed: false, raised: 0, raisedAt: null, fellBackAt: null });
  // The renderer logs each fallback (console.warn "Overview: …"): its time is when the failure was found.
  const warn = console.warn;
  console.warn = function (...a) {
    if (inject.fellBackAt === null && String(a[0]).startsWith('Overview:')) inject.fellBackAt = performance.now();
    return warn.apply(this, a);
  };
  const mine = (gl) => ((gl.canvas && gl.canvas.className) || '').includes('sigma-ov-' + inject.layer + '-gl');
  const P = WebGL2RenderingContext.prototype;
  const shaderParameter = P.getShaderParameter;
  P.getShaderParameter = function (shader, pname) {
    if (inject.kind === 'compile' && pname === this.COMPILE_STATUS && mine(this)) return false;
    return shaderParameter.call(this, shader, pname);
  };
  const shaderLog = P.getShaderInfoLog;
  P.getShaderInfoLog = function (shader) { return inject.kind === 'compile' && mine(this) ? 'ERROR: injected by R-10.1' : shaderLog.call(this, shader); };
  const programParameter = P.getProgramParameter;
  P.getProgramParameter = function (program, pname) {
    if (inject.kind === 'link' && pname === this.LINK_STATUS && mine(this)) return false;
    return programParameter.call(this, program, pname);
  };
  const programLog = P.getProgramInfoLog;
  P.getProgramInfoLog = function (program) { return inject.kind === 'link' && mine(this) ? 'injected by R-10.1' : programLog.call(this, program); };
  for (const name of ['drawArraysInstanced', 'drawArrays', 'drawElements', 'drawElementsInstanced']) {
    const original = P[name];
    P[name] = function (...a) {
      const out = original.apply(this, a);
      if (inject.kind === 'draw' && inject.armed && mine(this)) {
        this.bindBuffer(0xdead, null);
        inject.raised += 1;
        if (inject.raisedAt === null) inject.raisedAt = performance.now();
      }
      return out;
    };
  }
})();
`;

/** Which overlay layers draw with WebGL now, whether each 2D fallback canvas shows pixels, and the failures recorded. */
const LAYERS_STATE = `(() => {
  const r = __r10.renderer();
  const painted = (sel) => {
    const c = document.querySelector('.bx-arch canvas.' + sel);
    if (!c || c.style.display === 'none' || !c.width || !c.height) return { shown: !!c && c.style.display !== 'none', painted: 0 };
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 16) if (d[i] > 0) n += 1;
    return { shown: true, painted: n };
  };
  return {
    gl: ['discs', 'relationships', 'annotations'].map((l) => !!document.querySelector('.bx-arch canvas.sigma-ov-' + l + '-gl')),
    twoD: { discs: painted('sigma-ov-discs'), relationships: painted('sigma-ov-relationships'), annotations: painted('sigma-ov-annotations') },
    failures: r ? r.backendFailures().map((f) => ({ layer: f.layer, stage: f.stage, message: f.message.slice(0, 200) })) : null,
    checks: r && r.drawChecks ? r.drawChecks() : null,
    elements: r && r.current ? r.current.graph.order : null,
  };
})()`;

/** A few scene changes: the test filter both ways and the first expandable group, opened and closed. */
async function sceneChanges(ctx, plan, n = 3) {
  const out = [];
  for (let i = 0; i < n; i++) {
    for (const which of [1, 0]) out.push(await timed(ctx, `document.querySelectorAll('.bx-arch-filter input')[${which}]`, which ? "include" : "exclude"));
    const g = plan.expand.find(Boolean);
    if (g && (await evaluate(ctx.s, `!!__r10.rowButton(${JSON.stringify(g)}, 'Expand')`))) {
      out.push(await timed(ctx, `__r10.rowButton(${JSON.stringify(g)}, 'Expand')`, `expand ${g}`));
      out.push(await timed(ctx, `__r10.rowButton(${JSON.stringify(g)}, 'Collapse') ?? __r10.button('Collapse all')`, `collapse ${g}`));
    }
  }
  return out.map((x) => ({ what: x.what, toFirstFrameMs: x.toFirstFrameMs, afterResponseMs: x.afterResponseMs, gpuWaits: x.gpuWaits, elements: x.elements }));
}

async function glfail(a, servers) {
  const server = servers[a.name];
  const plan = PLANS[a.name];
  const out = { dataset: a.name, cases: [] };
  const cases = (a.cases ?? "normal,compile-relationships,link-discs,compile-badges,draw-discs,draw-relationships,draw-annotations,lose-discs,lose-all").split(",");
  for (const name of cases) {
    const [kind, layer] = name.split("-");
    const preload = [PRELOAD_GL];
    if (kind === "compile" || kind === "link" || kind === "draw") preload.push(PRELOAD_INJECT(layer === "badges" ? "annotations" : layer, kind));
    const ctx = await launch(a.browser, { width: 1400, height: 900, emulate: false, preload });
    const c = { case: name, browser: ctx.browser };
    try {
      await openApp(ctx, server);
      await settle(ctx.s, 800);
      c.atEntry = await evaluate(ctx.s, LAYERS_STATE);
      if (kind === "draw") {
        // Armed once the first scene's checks are done: the failure comes from a later scene.
        await sleep(1500);
        await evaluate(ctx.s, "(__r10inject.armed = true, 1)");
        const t = await timed(ctx, "document.querySelectorAll('.bx-arch-filter input')[1]", "include (failure armed)");
        // Wait for the deferred check to find it (bounded), then record when.
        const found = await evaluate(ctx.s, `(async () => { for (let i = 0; i < 200; i++) { const f = __r10.renderer().backendFailures().find((x) => x.stage === 'draw'); if (f) return { afterRaisedMs: __r10inject.fellBackAt - __r10inject.raisedAt, framesDrawnWithError: __r10inject.raised }; await new Promise((r) => setTimeout(r, 25)); } return null; })()`);
        c.injected = { raised: await evaluate(ctx.s, "__r10inject.raised"), firstFrameMs: t.toFirstFrameMs, gpuWaitsInInteraction: t.gpuWaits, detected: found };
      }
      if (kind === "lose") {
        const which = layer === "all" ? ["discs", "relationships", "annotations"] : [layer];
        await evaluate(ctx.s, `(window.__r10lose = ${JSON.stringify(which)}.map((l) => document.querySelector('.bx-arch canvas.sigma-ov-' + l + '-gl').getContext('webgl2').getExtension('WEBGL_lose_context')), __r10lose.forEach((x) => x.loseContext()), 1)`);
        await sleep(300);
        c.afterLoss = await evaluate(ctx.s, LAYERS_STATE);
        await evaluate(ctx.s, "(__r10lose.forEach((x) => { try { x.restoreContext(); } catch (e) {} }), 1)");
        await sleep(500);
        c.afterRestore = await evaluate(ctx.s, LAYERS_STATE);
      }
      c.interactions = await sceneChanges(ctx, plan);
      await sleep(800);
      c.after = await evaluate(ctx.s, LAYERS_STATE);
      await screenshot(ctx, join(a.out, `glfail-${a.name}-${name}.png`), 1400, 900);
      if (kind === "lose") {
        // A new renderer (leave Architecture and return) draws with WebGL again.
        await click(ctx.s, "__r10.nav('Report')", "Report");
        await sleep(800);
        await click(ctx.s, "__r10.nav('Architecture')", "Architecture");
        await settle(ctx.s, 800);
        await evaluate(ctx.s, "__r10.instrument()");
        c.reentered = await evaluate(ctx.s, LAYERS_STATE);
      }
      c.errors = ctx.errors.filter((e) => !e.startsWith("warning: Overview:"));
      c.warnings = ctx.errors.filter((e) => e.startsWith("warning: Overview:")).map((e) => e.slice(0, 240));
    } catch (e) {
      c.failed = String(e.stack ?? e);
      c.errors = ctx.errors;
    } finally {
      await ctx.close();
    }
    out.cases.push(c);
    const f = (c.after?.failures ?? []).map((x) => `${x.layer}:${x.stage}`).join(" ") || "none";
    console.log(`${a.name} ${name}: ${c.failed ? `FAILED ${c.failed.split("\n")[0]}` : `GL ${JSON.stringify(c.after.gl)}, failures ${f}, 2D painted ${JSON.stringify(Object.fromEntries(Object.entries(c.after.twoD).map(([k, v]) => [k, v.shown ? v.painted : "hidden"])))}${c.injected ? `, detected ${c.injected.detected ? Math.round(c.injected.detected.afterRaisedMs) + " ms after the error" : "NO"}` : ""}${c.reentered ? `, re-entered GL ${JSON.stringify(c.reentered.gl)}` : ""}, errors ${c.errors.length}`}`);
    writeFileSync(join(a.out, `glfail-${a.name}.json`), JSON.stringify(out, null, 2));
  }
  return out;
}

// ── B8: a dense group, opened file by file ─────────────────────────────

async function dense(a, servers) {
  const server = servers[a.name];
  const out = { dataset: a.name, groups: [] };
  mkdirSync(a.out, { recursive: true });
  for (const group of a.group.split(",")) {
    const ctx = await launch(a.browser, { width: 1400, height: 900, emulate: false });
    const g = { group, steps: [] };
    try {
      await openApp(ctx, server);
      const heap = async () => {
        await ctx.s.send("HeapProfiler.collectGarbage");
        await ctx.s.send("HeapProfiler.collectGarbage");
        return round((await ctx.s.send("Runtime.getHeapUsage")).result.usedSize / 1048576, 2);
      };
      g.heapInitialMb = await heap();
      // `--tests include`: relationships with an end in a test path drawn too (a cluster of tests has no others).
      if (a.tests === "include") {
        await click(ctx.s, "document.querySelectorAll('.bx-arch-filter input')[1]", "include test paths");
        await settle(ctx.s, 500);
        g.tests = "include";
      }
      const tag = group.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(-50) + (a.tests === "include" ? "-include" : "");
      // Locate the group: its ancestors open, it is selected and framed.
      const loc = await pickResult(ctx, "group", group, group.replace(/^\//, ""));
      g.locate = { ...loc, state: undefined };
      await sleep(600);
      // Open it, then every group inside it, breadth first, until none is left or the server refuses.
      const opened = [];
      let refused = null;
      for (let i = 0; i < Number(a.maxSteps ?? "400"); i++) {
        const next = await evaluate(ctx.s, `(() => {
          const prefix = ${JSON.stringify(group)};
          for (const li of document.querySelectorAll('.bx-arch-outline li[data-group]')) {
            const id = li.getAttribute('data-group');
            if (id !== prefix && !id.startsWith(prefix + '/')) continue;
            const b = __r10.rowButton(id, 'Expand');
            if (b && !b.disabled) return id;
          }
          return null;
        })()`);
        if (next === null) break;
        const cam = (await json(ctx.s, "__r10.state()")).camera;
        const e = await timed(ctx, `__r10.rowButton(${JSON.stringify(next)}, 'Expand')`, `expand ${next}`);
        const alerts = e.state.alerts;
        g.steps.push({ group: next, requestMs: e.requestMs, parseMs: e.parseMs, rendererMs: e.rendererMs, toFirstFrameMs: e.toFirstFrameMs, elements: e.elements, cameraKept: sameCamera(cam, e.camera), alerts });
        opened.push(next);
        const refusal = alerts.find((x) => x.kind === "cutTooLarge" || x.kind === "cutTooDense");
        if (refusal) {
          refused = refusal;
          await screenshot(ctx, join(a.out, `${a.name}-${tag}-refused.png`), 1400, 900).catch(() => undefined);
          break;
        }
      }
      g.refused = refused;
      const st = await json(ctx.s, "__r10.state()");
      g.finalElements = st.elements;
      g.heapAfterMb = await heap();
      const sc = await json(ctx.s, "__r10.scene()");
      g.scene = { ...sc, discs: undefined, relationships: undefined, fanOut: undefined };
      await screenshot(ctx, join(a.out, `${a.name}-${tag}-opened-current-camera.png`), 1400, 900);
      // Frame the cluster again (Locate from search keeps what is open), then look and move.
      const loc2 = await pickResult(ctx, "group", group, group.replace(/^\//, ""));
      await sleep(800);
      g.relocate = { toFirstFrameMs: loc2.toFirstFrameMs, elements: loc2.elements };
      await screenshot(ctx, join(a.out, `${a.name}-${tag}-framed.png`), 1400, 900);
      const zoom = await json(ctx.s, "(() => { const r = __r10.renderer(); const s = r.sigma.getCamera().getState(); r.sigma.getCamera().setState({ ...s, ratio: s.ratio / 3 }); return s; })()");
      await sleep(500);
      await screenshot(ctx, join(a.out, `${a.name}-${tag}-zoomed-3x.png`), 1400, 900);
      await evaluate(ctx.s, `(() => { __r10.renderer().sigma.getCamera().setState(${JSON.stringify(zoom)}); return 1; })()`);
      await waitVisible(ctx);
      const m = await evaluate(ctx.s, MOTION(Number(a.seconds ?? "10")));
      g.motion = { frameMs: summary(m.intervals), frames: m.intervals.length, viewport: m.viewport, elements: st.elements, visibility: m.visibility };
      g.hiddenWaits = ctx.hiddenWaits ?? [];
      // Selection and evidence: the first relationship in the inspector, its members, one evidence record.
      const sel = await click(ctx.s, `document.querySelector('.bx-arch-outline li[data-group="${group.replace(/"/g, '\\"')}"] .bx-link')`, "select the group").then(() => true).catch(() => false);
      if (sel) {
        await settle(ctx.s);
        let agg = await evaluate(ctx.s, "!!document.querySelector('.bx-arch-inspector .bx-arch-rels .bx-link')");
        // An expanded group is the end of no line (its contents are): try the groups inside it, in list order, for one that is.
        const inside = agg ? [] : await json(ctx.s, `[...document.querySelectorAll('.bx-arch-outline li[data-group]')].map((li) => li.dataset.group).filter((id) => id.startsWith(${JSON.stringify(group + "/")})).slice(0, 40)`);
        for (const child of inside) {
          await click(ctx.s, `document.querySelector('.bx-arch-outline li[data-group="${child.replace(/"/g, '\\"')}"] .bx-link')`, "select a group inside").catch(() => undefined);
          await settle(ctx.s);
          agg = await evaluate(ctx.s, "!!document.querySelector('.bx-arch-inspector .bx-arch-rels .bx-link')");
          if (agg) { g.selected = child; break; }
        }
        if (agg) {
          const t = await timed(ctx, "document.querySelector('.bx-arch-inspector .bx-arch-rels .bx-link')", "select a relationship");
          g.members = { requestMs: t.requestMs, rows: t.state.memberRows, status: t.state.members };
          const ev = await evaluate(ctx.s, "!!document.querySelector('.bx-arch-member-list button')");
          if (ev) {
            const e = await timed(ctx, "document.querySelector('.bx-arch-member-list button')", "open evidence");
            g.evidence = { requestMs: e.requestMs, inspector: e.state.inspector };
          }
        }
        await screenshot(ctx, join(a.out, `${a.name}-${tag}-evidence.png`), 1400, 900);
      }
      g.heapEndMb = await heap();
      g.errors = ctx.errors;
    } catch (e) {
      g.failed = String(e.stack ?? e);
      g.errors = ctx.errors;
    } finally {
      await ctx.close();
    }
    const first = summary(g.steps.map((x) => x.toFirstFrameMs).filter((x) => typeof x === "number"));
    g.toFirstFrameMs = first;
    if (!g.failed && a.budget !== undefined) {
      const [p95, max] = a.budget.split(":").map(Number);
      g.budget = { p95, max, met: first.n > 0 && first.p95 <= p95 && first.max <= max };
      console.log(`${a.name} ${group}: ${g.budget.met ? "within" : "FAILED: over"} the budget of p95 ${p95} ms and max ${max} ms: p50 ${first.median}, p95 ${first.p95}, max ${first.max} ms`);
    }
    out.groups.push(g);
    console.log(`${a.name} ${group}: ${g.failed ? `FAILED ${g.failed.split("\n")[0]}` : `${g.steps.length} expansions, ${g.finalElements} elements, refused ${g.refused ? g.refused.kind : "no"}, motion ${g.motion.frameMs.median}/${g.motion.frameMs.p95} ms`}`);
    writeFileSync(join(a.out, `dense-${a.name}.json`), JSON.stringify(out, null, 2));
  }
  return out;
}

// ── B6: memory over the complete interactions ──────────────────────────

/** Private bytes of the given process ids, in MB (Windows). */
function privateMb(ids) {
  if (ids.length === 0) return {};
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64)" }`], { encoding: "utf8" });
    return Object.fromEntries(out.trim().split(/\r?\n/).filter(Boolean).map((l) => { const [id, b] = l.trim().split(" "); return [id, round(Number(b) / 1048576, 1)]; }));
  } catch {
    return {};
  }
}

function countSnapshot(text) {
  const snapshot = JSON.parse(text);
  const fields = snapshot.snapshot.meta.node_fields;
  const types = snapshot.snapshot.meta.node_types[0];
  const width = fields.length;
  const at = (n) => fields.indexOf(n);
  const [iType, iName, iSize, iDetached] = [at("type"), at("name"), at("self_size"), at("detachedness")];
  const wanted = ["OverviewRenderer", "OverviewCamera", "OverlayGL", "TextCache", "BadgeAtlas", "TreeIndex", "TreeModel", "NodeIndex", "ArchitectureController", "OverviewClient", "Sigma", "Graph", "DirectedNodeData", "EdgeData", "WebGL2RenderingContext", "CanvasRenderingContext2D", "HTMLCanvasElement", "WebGLProgram", "WebGLBuffer", "WebGLTexture", "AbortController", "MutationObserver", "ResizeObserver"];
  const counts = Object.fromEntries(wanted.map((n) => [n, 0]));
  let detached = 0;
  const detachedByName = {};
  let size = 0;
  for (let i = 0; i < snapshot.nodes.length; i += width) {
    const type = types[snapshot.nodes[i + iType]];
    const name = snapshot.strings[snapshot.nodes[i + iName]];
    size += snapshot.nodes[i + iSize];
    if ((type === "object" || type === "native") && name in counts) counts[name] += 1;
    if (iDetached >= 0 && snapshot.nodes[i + iDetached] === 2) {
      detached += 1;
      detachedByName[name] = (detachedByName[name] ?? 0) + 1;
    }
  }
  return { counts, detachedNodes: detached, topDetached: Object.fromEntries(Object.entries(detachedByName).sort((x, y) => y[1] - x[1]).slice(0, 12)), selfSizeMb: round(size / 1048576, 2) };
}

async function memory(a, servers) {
  const server = servers[a.name];
  const plan = PLANS[a.name];
  const ctx = await launch(a.browser, { width: 1400, height: 900, emulate: false });
  const out = { dataset: a.name, steps: [], snapshots: {} };
  const s = ctx.s;
  await s.send("HeapProfiler.enable");
  const browserPids = () => {
    try {
      const txt = execFileSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*remote-debugging-port=${ctx.port}*' -or $_.CommandLine -like '*cartograph-r10-*' } | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`], { encoding: "utf8" });
      const rows = txt.trim().split(/\r?\n/).filter(Boolean).map((l) => { const i = l.indexOf("|"); return { id: l.slice(0, i), cmd: l.slice(i + 1) }; });
      return { gpu: rows.filter((r) => r.cmd.includes("--type=gpu-process")).map((r) => r.id), renderer: rows.filter((r) => r.cmd.includes("--type=renderer") && !r.cmd.includes("extension")).map((r) => r.id) };
    } catch {
      return { gpu: [], renderer: [] };
    }
  };
  const reading = async (label) => {
    const before = (await s.send("Runtime.getHeapUsage")).result.usedSize;
    await s.send("HeapProfiler.collectGarbage");
    await s.send("HeapProfiler.collectGarbage");
    const after = (await s.send("Runtime.getHeapUsage")).result.usedSize;
    const dom = (await s.send("Memory.getDOMCounters")).result;
    const canvases = await evaluate(s, "document.querySelectorAll('canvas').length");
    const pids = browserPids();
    const proc = privateMb([...pids.gpu, ...pids.renderer]);
    const entry = {
      step: label, heapBeforeGcMb: round(before / 1048576, 2), heapAfterGcMb: round(after / 1048576, 2),
      documents: dom.documents, nodes: dom.nodes, listeners: dom.jsEventListeners, canvases,
      gpuMb: pids.gpu.map((p) => proc[p] ?? null), rendererMb: pids.renderer.map((p) => proc[p] ?? null),
    };
    out.steps.push(entry);
    console.log(`${label}: heap ${entry.heapBeforeGcMb} → ${entry.heapAfterGcMb} MB, nodes ${entry.nodes}, listeners ${entry.listeners}, canvases ${canvases}, gpu ${entry.gpuMb.join("/")} MB`);
    writeFileSync(join(a.out, `memory-${a.name}.json`), JSON.stringify(out, null, 2));
  };
  const snapshot = async (label) => {
    await s.send("HeapProfiler.collectGarbage");
    const chunks = [];
    const listener = (p) => chunks.push(p.chunk);
    s.on("HeapProfiler.addHeapSnapshotChunk", listener);
    await s.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false }, 600000);
    const counted = countSnapshot(chunks.join(""));
    chunks.length = 0;
    out.snapshots[label] = counted;
    console.log(`snapshot ${label}: ${JSON.stringify(counted.counts)} detached ${counted.detachedNodes}`);
  };
  const cycle = async (n) => {
    for (let i = 0; i < n; i++) {
      for (const g of plan.expand) {
        if (await evaluate(s, `!!__r10.rowButton(${JSON.stringify(g)}, 'Expand')`)) {
          await click(s, `__r10.rowButton(${JSON.stringify(g)}, 'Expand')`, `expand ${g}`);
          await settle(s, 50);
          await click(s, `__r10.rowButton(${JSON.stringify(g)}, 'Collapse') ?? __r10.button('Collapse all')`, `collapse ${g}`);
          await settle(s, 50);
          break;
        }
      }
    }
  };
  try {
    await openApp(ctx, server, { architecture: false });
    await sleep(1500);
    await reading("0 Explorer loaded (Report view), no Architecture yet");
    await snapshot("0-before-architecture");
    await click(s, "__r10.nav('Architecture')", "Architecture");
    await settle(s, 800);
    await reading("1 Architecture: tree and renderer built");
    await snapshot("1-architecture");
    const deep = plan.locate.find((l) => l[0] === "group");
    if (deep) await pickResult(ctx, "group", deep[1], deep[2]);
    await settle(s, 500);
    await reading("2 a deep group located (ancestors expanded)");
    for (let b = 1; b <= 3; b++) {
      await cycle(20);
      await reading(`3.${b} after 20 expand/collapse cycles (block ${b})`);
    }
    await evaluate(s, MOTION(10));
    await reading("4 after 10 s of camera motion");
    for (let i = 0; i < 10; i++) {
      await click(s, "document.querySelectorAll('.bx-arch-filter input')[1]", "include");
      await settle(s, 50);
      await click(s, "document.querySelectorAll('.bx-arch-filter input')[0]", "exclude");
      await settle(s, 50);
    }
    await reading("5 after 10 test-filter round trips");
    for (let i = 0; i < 5; i++) {
      for (const [spec, button] of [[plan.trace, "Follow from here"], [plan.blast, "What depends on this?"]]) {
        await pickResult(ctx, "symbol", spec.node, spec.query);
        await click(s, `__r10.button(${JSON.stringify(button)}, '.bx-inspector')`, button);
        await settle(s, 100);
        await click(s, "__r10.button('Clear', '.bx-arch-query')", "Clear");
        await settle(s, 50);
      }
    }
    await reading("6 after 5 TRACE and 5 BLAST queries, each cleared");
    for (let b = 1; b <= 3; b++) {
      for (let i = 0; i < 10; i++) {
        await click(s, "__r10.nav('Whole system')", "Whole system");
        await sleep(400);
        await click(s, "__r10.nav('Architecture')", "Architecture");
        await settle(s, 100);
      }
      await reading(`7.${b} after 10 renderer teardowns and recreations (block ${b})`);
    }
    await snapshot("7-after-30-recreations");
    // A new analysis of the same repository (Re-scan): the old tree, cuts and queries must go.
    const before = await evaluate(s, "document.querySelector('.bx-nav-current')?.textContent ?? ''");
    void before;
    await click(s, "__r10.button('Re-scan')", "Re-scan");
    for (let i = 0; i < 600; i++) {
      await sleep(500);
      const ready = await evaluate(s, "!!document.querySelector('.bx-arch .ov-canvas') || !!__r10.nav('Architecture')").catch(() => false);
      const running = await evaluate(s, "!!(__r10.button('Re-scan')?.disabled)").catch(() => true);
      if (ready && !running) break;
    }
    await sleep(1500);
    if (!(await evaluate(s, "!!document.querySelector('.bx-arch .ov-canvas')"))) await click(s, "__r10.nav('Architecture')", "Architecture").catch(() => undefined);
    await settle(s, 800);
    await reading("8 after Re-scan (a new analysis), Architecture shown again");
    await snapshot("8-after-new-analysis");
    await click(s, "__r10.nav('Whole system')", "Whole system");
    await sleep(1500);
    await reading("9 Architecture left (renderer torn down)");
    await snapshot("9-after-teardown");
    out.errors = ctx.errors;
  } catch (e) {
    out.failed = String(e.stack ?? e);
    out.errors = ctx.errors;
  } finally {
    await ctx.close();
  }
  writeFileSync(join(a.out, `memory-${a.name}.json`), JSON.stringify(out, null, 2));
  return out;
}

/**
 * B6 follow-up: repeated Re-scans. After each new analysis Architecture is
 * shown again and the heap is counted; `--rescans N` (default 3). The last
 * snapshot is also written whole (`rescan-NAME.heapsnapshot`) so the
 * retainers of anything kept from an earlier analysis can be read.
 */
async function rescan(a, servers) {
  const server = servers[a.name];
  const ctx = await launch(a.browser, { width: 1400, height: 900, emulate: false });
  const s = ctx.s;
  const out = { dataset: a.name, steps: [] };
  await s.send("HeapProfiler.enable");
  const take = async (label, keep) => {
    await s.send("HeapProfiler.collectGarbage");
    await s.send("HeapProfiler.collectGarbage");
    const heap = round((await s.send("Runtime.getHeapUsage")).result.usedSize / 1048576, 2);
    const chunks = [];
    const listener = (p) => chunks.push(p.chunk);
    s.on("HeapProfiler.addHeapSnapshotChunk", listener);
    await s.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false }, 600000);
    const text = chunks.join("");
    if (keep) writeFileSync(join(a.out, `rescan-${a.name}.heapsnapshot`), text);
    const counted = countSnapshot(text);
    const entry = { step: label, heapAfterGcMb: heap, counts: counted.counts, detachedNodes: counted.detachedNodes };
    out.steps.push(entry);
    console.log(`${label}: heap ${heap} MB, TreeModel ${counted.counts.TreeModel}, NodeIndex ${counted.counts.NodeIndex}, ArchitectureController ${counted.counts.ArchitectureController}, OverviewRenderer ${counted.counts.OverviewRenderer}, Sigma ${counted.counts.Sigma}, OverlayGL ${counted.counts.OverlayGL}, canvases ${counted.counts.HTMLCanvasElement}, detached ${counted.detachedNodes}`);
    writeFileSync(join(a.out, `rescan-${a.name}.json`), JSON.stringify(out, null, 2));
  };
  // R-10.1: `--views 1` also switches Report → Whole system → Architecture
  // after each Re-scan, and Re-scans once more from another view at the end.
  const views = a.views === "1";
  const cycleViews = async () => {
    for (const v of ["Report", "Whole system", "Architecture"]) {
      await click(s, `__r10.nav(${JSON.stringify(v)})`, v);
      await sleep(v === "Architecture" ? 300 : 800);
    }
    await settle(s, 800);
  };
  try {
    await openApp(ctx, server);
    await settle(s, 800);
    await take("analysis 1, Architecture", false);
    const n = Number(a.rescans ?? "3");
    for (let i = 1; i <= n; i++) {
      await click(s, "__r10.button('Re-scan')", "Re-scan");
      for (let k = 0; k < 600; k++) {
        await sleep(500);
        const running = await evaluate(s, "!!(__r10.button('Re-scan')?.disabled)").catch(() => true);
        const ready = await evaluate(s, "!!document.querySelector('.bx-arch .ov-canvas') || !!__r10.nav('Architecture')").catch(() => false);
        if (ready && !running) break;
      }
      await sleep(1500);
      if (!(await evaluate(s, "!!document.querySelector('.bx-arch .ov-canvas')"))) await click(s, "__r10.nav('Architecture')", "Architecture").catch(() => undefined);
      await settle(s, 800);
      if (views) await cycleViews();
      await take(`after Re-scan ${i}${views ? " and Report → Whole system → Architecture" : ""}, Architecture`, i === n && !views);
    }
    await click(s, "__r10.nav('Whole system')", "Whole system");
    await sleep(1500);
    await take("Architecture left", false);
    if (views) {
      // A Re-scan while another view is shown, then Architecture never entered again.
      await click(s, "__r10.button('Re-scan')", "Re-scan");
      for (let k = 0; k < 600; k++) {
        await sleep(500);
        if (!(await evaluate(s, "!!(__r10.button('Re-scan')?.disabled)").catch(() => true))) break;
      }
      await sleep(2000);
      await take("Re-scan from Whole system, Architecture not entered", false);
      // R-10.1: and once more, 10 s later, to tell what is kept from what is still settling.
      await sleep(10000);
      await take("Re-scan from Whole system, 10 s later", true);
    }
    out.errors = ctx.errors;
  } catch (e) {
    out.failed = String(e.stack ?? e);
    out.errors = ctx.errors;
  } finally {
    await ctx.close();
  }
  writeFileSync(join(a.out, `rescan-${a.name}.json`), JSON.stringify(out, null, 2));
  return out;
}

// ── Part 11: error and retry states ────────────────────────────────────

/** Holds the next request whose URL contains `fragment` (Request stage) and returns controls for it. */
async function hold(ctx, fragment) {
  await ctx.s.send("Fetch.enable", { patterns: [{ urlPattern: `*${fragment}*`, requestStage: "Request" }] });
  return new Promise((resolve) => {
    ctx.paused = (p) => {
      ctx.paused = null;
      const id = p.requestId;
      const s = ctx.s;
      const fulfil = (status, body, extra = []) =>
        s.send("Fetch.fulfillRequest", { requestId: id, responseCode: status, responseHeaders: [{ name: "Content-Type", value: "application/json" }, ...extra], body: Buffer.from(JSON.stringify(body)).toString("base64") }).catch(() => undefined);
      resolve({ url: p.request.url, go: () => s.send("Fetch.continueRequest", { requestId: id }).catch(() => undefined), fail: () => s.send("Fetch.failRequest", { requestId: id, errorReason: "ConnectionRefused" }).catch(() => undefined), fulfil });
    };
  });
}
async function unhold(ctx) {
  ctx.paused = null;
  await ctx.s.send("Fetch.disable").catch(() => undefined);
}

const BODIES = {
  busy: { kind: "busy", message: "Cartograph is busy with other overview requests. Try again in a moment.", reason: "queue-full" },
  overviewTooLarge: { kind: "overviewTooLarge", message: "This repository's overview is larger than 32 MiB.", hint: "Analyse one of its folders instead.", treeLimit: { bytesAtLeast: 33554433, maxBytes: 33554432, groups: 900000, nodes: 4000000 } },
  repositoryTooWide: { kind: "repositoryTooWide", message: "This repository has 5,001 top-level groups. The overview can show at most 5,000 at once.", hint: "Analyse one of its folders instead.", cutLimit: { requestedElements: 5001, maxElements: 5000, form: "startSet" } },
  cutTooLarge: { kind: "cutTooLarge", message: "This view would show 2,431 elements. The most one view can show is 2,000.", hint: "Collapse a group, or expand a smaller one.", cutLimit: { requestedElements: 2431, maxElements: 2000, form: "expanded" } },
  cutTooDense: { kind: "cutTooDense", message: "This view has more than 10,000 relationships. The most one view can carry is 10,000.", hint: "Collapse a group, or expand a smaller one.", relationshipLimit: { relationshipsAtLeast: 10001, maxRelationships: 10000, form: "expanded" } },
};

async function errors(a, servers) {
  const server = servers[a.name];
  const [width, height] = (a.viewport ?? "1280x800").split("x").map(Number);
  const out = { dataset: a.name, viewport: `${width}x${height}`, steps: [] };
  mkdirSync(a.out, { recursive: true });
  let n = 0;
  const record = async (ctx, name, checks) => {
    await sleep(500);
    const st = await json(ctx.s, "__r10.state()");
    const file = join(a.out, `${a.name}-${String(n).padStart(2, "0")}-${name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}.png`);
    n += 1;
    await screenshot(ctx, file, width, height);
    const failures = checks(st);
    out.steps.push({ name, file, alerts: st.alerts, view: st.view, elements: st.elements, inspector: st.inspector, failures });
    console.log(`${name}: ${failures.length ? "FAILED " + failures.join("; ") : "ok"} ${JSON.stringify(st.alerts.map((x) => x.kind))}`);
    writeFileSync(join(a.out, `errors-${a.name}.json`), JSON.stringify(out, null, 2));
    return st;
  };
  const alertOf = (st, kind) => st.alerts.find((x) => (kind === null ? true : x.kind === kind));
  const tryAgain = "[...document.querySelectorAll('[role=alert] button')].find((b) => b.textContent.trim() === 'Try again')";

  // 1–4: the tree request.
  for (const [name, act, kind, final] of [
    ["tree request fails (network)", (h) => h.fail(), null, false],
    ["tree answered 409 overviewTooLarge", (h) => h.fulfil(409, BODIES.overviewTooLarge), "overviewTooLarge", true],
    ["tree answered 409 repositoryTooWide", (h) => h.fulfil(409, BODIES.repositoryTooWide), "repositoryTooWide", true],
  ]) {
    const ctx = await launch(a.browser, { width, height });
    try {
      await openApp(ctx, server, { architecture: false });
      const held = hold(ctx, "/api/overview?");
      await evaluate(ctx.s, "__r10.clickAt(__r10.nav('Architecture'))");
      const h = await held;
      await act(h);
      await unhold(ctx);
      await sleep(800);
      const st = await record(ctx, name, (st) => {
        const f = [];
        const al = alertOf(st, kind);
        if (!al) f.push("no alert");
        const retry = st.alerts.some((x) => /Try again/.test(x.text));
        if (final && retry) f.push("a final refusal offers Try again");
        if (!final && !retry) f.push("no Try again");
        if (final && !st.alerts.some((x) => /Retrying cannot change this/.test(x.text))) f.push("the final refusal does not say retrying cannot help");
        return f;
      });
      if (!final) {
        await click(ctx.s, tryAgain, "Try again");
        await settle(ctx.s, 600);
        await record(ctx, `${name}: Try again succeeds`, (st) => (st.archReady && st.alerts.length === 0 ? [] : ["the view did not load after Try again"]));
      }
      void st;
      out.steps.at(-1).errors = ctx.errors;
    } finally {
      await ctx.close();
    }
  }
  // 4: the tree answered busy until the client's retries run out.
  {
    const ctx = await launch(a.browser, { width, height });
    try {
      await openApp(ctx, server, { architecture: false });
      await ctx.s.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/overview?*", requestStage: "Request" }] });
      let busy = 0;
      ctx.paused = (p) => {
        busy += 1;
        ctx.s.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 503, responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Retry-After", value: "1" }], body: Buffer.from(JSON.stringify(BODIES.busy)).toString("base64") }).catch(() => undefined);
      };
      await evaluate(ctx.s, "__r10.clickAt(__r10.nav('Architecture'))");
      await sleep(400);
      await record(ctx, "tree busy: while the client retries", () => []);
      await sleep(6000);
      const st = await record(ctx, `tree busy ${busy} times: retries exhausted`, (st) => {
        const f = [];
        if (!alertOf(st, "busy")) f.push("no busy alert");
        if (!st.alerts.some((x) => /Try again/.test(x.text))) f.push("no Try again");
        return f;
      });
      void st;
      out.steps.at(-1).requests = busy;
      await unhold(ctx);
      await click(ctx.s, tryAgain, "Try again");
      await settle(ctx.s, 600);
      await record(ctx, "tree busy: Try again after the server is free", (st) => (st.archReady && st.alerts.length === 0 ? [] : ["did not load"]));
    } finally {
      await ctx.close();
    }
  }
  // 5–9: a cut (expand), members and evidence, TRACE.
  {
    const ctx = await launch(a.browser, { width, height });
    try {
      await openApp(ctx, server);
      const plan = PLANS[a.name];
      const target = plan.expand[0];
      const cutCase = async (name, act, kind, final, recoverWith) => {
        const before = await json(ctx.s, "__r10.state()");
        const held = hold(ctx, "/api/overview/cut");
        await click(ctx.s, `__r10.rowButton(${JSON.stringify(target)}, 'Expand')`, `Expand ${target}`);
        const h = await held;
        await act(h);
        await unhold(ctx);
        await sleep(700);
        await record(ctx, name, (st) => {
          const f = [];
          if (!alertOf(st, kind)) f.push(`no ${kind ?? "any"} alert`);
          if (st.elements !== before.elements) f.push("the last view was not kept");
          if (!sameCamera(before.camera, st.camera)) f.push("the camera moved");
          const retry = st.alerts.some((x) => /Try again/.test(x.text));
          if (final && retry) f.push("a final refusal offers Try again");
          if (!st.alerts.some((x) => /last one the server sent/.test(x.text))) f.push("does not say the view below is the last one sent");
          return f;
        });
        // R-10.1-E: a size refusal is deterministic. It names the server's reason and limits,
        // offers a different view instead of the same one, and each offer works.
        if (final) {
          const banner = await json(ctx.s, `(() => { const a = document.querySelector('[role=alert][data-kind]'); return a === null ? null : { deterministic: a.getAttribute('data-deterministic'), text: a.textContent, buttons: [...a.querySelectorAll('button')].map((b) => ({ recovery: b.getAttribute('data-recovery'), label: b.textContent.trim() })) }; })()`);
          const f = [];
          const body = BODIES[kind];
          if (banner === null) f.push("no banner");
          else {
            if (banner.deterministic !== "true") f.push("not marked deterministic");
            if (!banner.text.includes(body.message)) f.push("the server's message is not shown verbatim");
            if (!/same answer/.test(banner.text)) f.push("does not say asking again gives the same answer");
            if (banner.buttons.some((b) => b.label === "Try again")) f.push("offers Try again");
            if (!banner.buttons.some((b) => b.recovery === "keep")) f.push("no Keep this view");
            // Collapse all is offered only when the view shown is not already the initial one.
            if (!banner.buttons.some((b) => b.recovery === "openOnly" || b.recovery === "details")) f.push("no smaller view offered");
          }
          out.steps.at(-1).recovery = { banner, failures: f };
          console.log(`${name}: recovery offers ${JSON.stringify(banner?.buttons.map((b) => b.label))}: ${f.length ? "FAILED " + f.join("; ") : "ok"}`);
          // The smaller view offered depends on where the refused group sits: Open only (nested) or Show what it holds (top level).
          const offered = (banner?.buttons ?? []).map((b) => b.recovery);
          const choice = recoverWith === undefined ? "keep" : offered.includes(recoverWith) ? recoverWith : (offered.find((r) => r === "openOnly" || r === "details") ?? "keep");
          const at = await json(ctx.s, "__r10.state()");
          await click(ctx.s, `document.querySelector('[role=alert] button[data-recovery=${choice}]')`, `recovery ${choice}`);
          await settle(ctx.s, 600);
          await record(ctx, `${name}: recovery ${choice}`, (st) => {
            const g = [];
            if (st.alerts.length !== 0) g.push("the banner stayed");
            if (choice === "keep" && st.elements !== at.elements) g.push("Keep this view changed the view");
            if (choice === "keep" && !sameCamera(at.camera, st.camera)) g.push("Keep this view moved the camera");
            if (choice !== "keep" && !st.archReady) g.push("no view after the recovery");
            if (choice === "details" && st.inspector?.kind !== "group") g.push("the refused group is not selected in the inspector");
            return g;
          });
          if (choice !== "keep") {
            // Back to the initial view for the cases that follow.
            await click(ctx.s, "__r10.button('Collapse all')", "Collapse all");
            await settle(ctx.s, 600);
          }
        } else {
          await click(ctx.s, "[...document.querySelectorAll('[role=alert] button')].find((b) => b.textContent.trim() === 'Dismiss')", "Dismiss").catch(() => undefined);
          await settle(ctx.s, 300);
        }
      };
      await cutCase("expand: cut request fails (network)", (h) => h.fail(), null, false);
      await cutCase("expand: cut answered 400 cutTooLarge", (h) => h.fulfil(400, BODIES.cutTooLarge), "cutTooLarge", true);
      await cutCase("expand: cut answered 400 cutTooDense", (h) => h.fulfil(400, BODIES.cutTooDense), "cutTooDense", true, "openOnly");
      // Busy beyond the client's three retries.
      {
        const before = await json(ctx.s, "__r10.state()");
        await ctx.s.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/overview/cut*", requestStage: "Request" }] });
        let busy = 0;
        ctx.paused = (p) => {
          busy += 1;
          ctx.s.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 503, responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Retry-After", value: "1" }], body: Buffer.from(JSON.stringify(BODIES.busy)).toString("base64") }).catch(() => undefined);
        };
        await click(ctx.s, `__r10.rowButton(${JSON.stringify(target)}, 'Expand')`, `Expand ${target}`);
        await sleep(300);
        await record(ctx, "expand: busy, retry countdown in the toolbar", (st) => ((st.pending ?? "").includes("busy") ? [] : [`toolbar says ${st.pending}`]));
        await sleep(6000);
        await record(ctx, `expand: busy ${busy} times, retries exhausted`, (st) => {
          const f = [];
          if (!alertOf(st, "busy")) f.push("no busy alert");
          if (st.elements !== before.elements) f.push("the last view was not kept");
          return f;
        });
        out.steps.at(-1).requests = busy;
        await unhold(ctx);
        await click(ctx.s, tryAgain, "Try again");
        await settle(ctx.s, 600);
        // R-10 compared element counts, which do not change when the group has one child; ask the outline instead.
        const expanded = await evaluate(ctx.s, `!!__r10.rowButton(${JSON.stringify(target)}, 'Collapse')`).catch(() => false);
        await record(ctx, "expand: Try again once the server is free", (st) => (expanded && st.alerts.length === 0 ? [] : ["the expansion did not happen"]));
      }
      // Members of a relationship.
      if (a.name === "plane") {
        await click(ctx.s, `document.querySelector('.bx-arch-outline li[data-group="/apps/web"] .bx-link')`, "select /apps/web");
        await settle(ctx.s);
        const held = hold(ctx, "/api/overview/members");
        await click(ctx.s, "document.querySelector('.bx-arch-inspector .bx-arch-rels .bx-link')", "a relationship");
        const h = await held;
        await h.fail();
        await unhold(ctx);
        await sleep(700);
        await record(ctx, "members request fails", (st) => (st.alerts.length > 0 ? [] : ["no alert in the inspector"]));
        const retried = await evaluate(ctx.s, `__r10.clickAt(${tryAgain})`);
        if (retried !== null) {
          await settle(ctx.s, 500);
          await record(ctx, "members: Try again", (st) => (st.memberRows > 0 ? [] : ["no member rows"]));
        }
        const heldE = hold(ctx, "/api/evidence");
        const opened = await evaluate(ctx.s, "__r10.clickAt(document.querySelector('.bx-arch-member-list button'))");
        if (opened !== null) {
          const he = await heldE;
          await he.fail();
          await unhold(ctx);
          await sleep(700);
          await record(ctx, "evidence request fails", (st) => (st.alerts.length > 0 ? [] : ["no alert"]));
        } else await unhold(ctx);
      }
      // TRACE fails.
      {
        await pickResult(ctx, "symbol", plan.trace.node, plan.trace.query);
        const held = hold(ctx, "/api/trace");
        await click(ctx.s, "__r10.button('Follow from here', '.bx-inspector')", "Follow from here");
        const h = await held;
        await h.fail();
        await unhold(ctx);
        await sleep(700);
        await record(ctx, "TRACE request fails", (st) => (st.alerts.length > 0 || st.query?.status === "failed" ? [] : ["no message"]));
      }
      // A real staleSelection: another client starts a new analysis; the page's next cut is refused.
      {
        await evaluate(ctx.s, SEARCH(""));
        await click(ctx.s, "__r10.button('Collapse all')", "Collapse all").catch(() => undefined);
        await settle(ctx.s, 300);
        const headers = { "X-Cartograph-Session": server.token, Origin: `http://127.0.0.1:${server.port}` };
        const base = `http://127.0.0.1:${server.port}`;
        const startedAt = (await (await fetch(`${base}/api/status`, { headers })).json()).analysis;
        // The page learns of a new analysis from its status poll (5 s idle).
        // So that its next cut reaches the server first, the page's status
        // requests fail while the other client's analysis runs; then a group
        // whose cut this page has never requested is expanded.
        let blocked = 0;
        await ctx.s.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/status*", requestStage: "Request" }] });
        ctx.paused = (p) => { blocked += 1; ctx.s.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionRefused" }).catch(() => undefined); };
        await fetch(`${base}/api/analyze`, { method: "POST", headers });
        for (let i = 0; i < 600; i++) {
          await sleep(500);
          const st = await (await fetch(`${base}/api/status`, { headers })).json();
          if (st.phase === "ready" && st.analysis !== startedAt) break;
        }
        await unhold(ctx);
        const fresh = await evaluate(ctx.s, `[...document.querySelectorAll('.bx-arch-outline li[data-group]')].map((li) => li.dataset.group).find((g) => g !== ${JSON.stringify(target)} && !!__r10.rowButton(g, 'Expand')) ?? null`);
        out.stale = { statusRequestsFailed: blocked, expanded: fresh };
        await evaluate(ctx.s, `__r10.clickAt(__r10.rowButton(${JSON.stringify(fresh)}, 'Expand'))`);
        await sleep(2500);
        await record(ctx, "a new analysis started by another client (real staleSelection)", (st) => (st.alerts.length > 0 || /refreshed elsewhere/.test(JSON.stringify(st)) ? [] : ["no message about the new analysis"]));
        await sleep(3000);
        await record(ctx, "after the page picks up the new analysis", (st) => (st.view !== null ? [] : ["no view"]));
      }
      out.errors = ctx.errors;
    } finally {
      await ctx.close();
    }
  }
  return out;
}

// ── Main ───────────────────────────────────────────────────────────────

async function main() {
  const a = args();
  DIAGNOSE = a.diagnose === "1";
  const servers = JSON.parse(readFileSync(a.servers, "utf8"));
  if (servers[a.name] === undefined) throw new Error(`no server named ${a.name}`);
  if (a.mode !== "interact") mkdirSync(a.out, { recursive: true });
  const modes = { firstscreen, interact, dense, memory, rescan, errors, glfail, visual };
  const facts = await liveFacts(servers[a.name]);
  for (const plans of [PLANS, VISUAL]) if (plans[a.name] !== undefined) plans[a.name] = resolveSymbols(plans[a.name], facts);
  const fn = modes[a.mode];
  if (fn === undefined) throw new Error(`unknown mode ${a.mode}`);
  await fn(a, servers);
}

if (process.argv[1] && process.argv[1].endsWith("architecture_validation.mjs")) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
