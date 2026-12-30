// Visual and lifecycle evidence for R-9 (Architecture search, Locate, TRACE
// and BLAST projection, group-filtered Gaps and Diagnostics): the real
// Explorer, served by a running `cartograph-serve`, driven through its own
// controls in Edge, with a screenshot after each step.
//
//   node navigation_visual.mjs --servers servers.json --name plane --browser PATH/msedge.exe
//        --out DIR --scenario plane --viewports 1920x1080,400x900
//
// `servers.json` maps a name to `{ port, token }` for a running server; the
// token is read from it and never printed or written. Each step acts on a
// real control (the search box, a result, an inspector button, a banner),
// waits until the page is quiet and saves `VIEWPORT-NN-STEP.png`. `index.json`
// records what the page showed and every check made, per step:
//
// - the search list, the inspector, the breadcrumb, the query panel, the
//   filter banner and the listed files;
// - from the renderer the view already holds (read through React's own
//   links, never changed): the camera, how many times it fitted, where the
//   selected target is on the canvas, and the TRACE/BLAST marks on the discs;
// - the API requests the page made, by route (never their headers);
// - console errors and uncaught exceptions.
//
// Some lifecycle steps hold a request with the DevTools Fetch domain (to
// answer it late, or fail it, or answer `503 busy` once); each such step says
// so in its name. The exit code is 1 if any check failed.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveFacts, resolveSymbols, sym } from "./live_facts.mjs";
import { cdp, portFree, sleep } from "./overview_bench.mjs";
import { signIn } from "./session.mjs";

function args() {
  const out = {};
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) out[raw[i].replace(/^--/, "")] = raw[i + 1];
  return out;
}

// ── Page helpers (evaluated in the page) ───────────────────────────────

const PAGE_HELPERS = `
window.__r9 = {
  fits: 0,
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
  // Counts the camera's fits on the renderer now drawn (a new one after each return to the view).
  instrument() {
    const r = __r9.renderer();
    if (!r || r.__r9) return;
    r.__r9 = true;
    const fit = r.camera.fit.bind(r.camera);
    r.camera.fit = (...a) => { __r9.fits += 1; return fit(...a); };
  },
  button(text, within) {
    const root = within ? document.querySelector(within) : document;
    if (!root) return null;
    return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text || b.textContent.trim().startsWith(text)) ?? null;
  },
  nav(label) {
    return [...document.querySelectorAll('.bx-nav-item')].find((b) => b.textContent.startsWith(label)) ?? null;
  },
  where(target) {
    const r = __r9.renderer();
    const el = document.querySelector('.bx-arch .ov-canvas');
    if (!r || !el || !target) return null;
    const box = el.getBoundingClientRect();
    let x, y, rad = 0;
    if (target.type === 'group') {
      const disc = r.current?.discs.find((d) => d.group.id === target.id);
      if (!disc) return { missing: true };
      const reg = disc.group.region;
      const c = r.sigma.graphToViewport({ x: reg.x, y: reg.y });
      const e = r.sigma.graphToViewport({ x: reg.x + reg.r, y: reg.y });
      x = c.x; y = c.y; rad = Math.hypot(e.x - c.x, e.y - c.y);
    } else {
      const g = r.sigma.getGraph();
      const key = g.findNode((k, a) => a.nodeId === target.id && a.element === 'symbol');
      if (key === undefined) return { missing: true };
      const a = g.getNodeAttributes(key);
      const c = r.sigma.graphToViewport({ x: a.x, y: a.y });
      x = c.x; y = c.y;
    }
    const round = (v) => Math.round(v * 1000) / 1000;
    return { cx: round(x / box.width), cy: round(y / box.height), radius: round(rad / Math.min(box.width, box.height)) };
  },
  marks() {
    const r = __r9.renderer();
    if (!r || !r.current) return null;
    const discs = r.current.discs.filter((d) => d.mark);
    const shown = discs.filter((d) => !d.mark.container);
    const g = r.sigma.getGraph();
    const syms = r.marks ? g.filterNodes((k, a) => a.element === 'symbol' && r.marks.symbols.has(a.nodeId)).length : 0;
    return {
      kind: r.marks?.kind ?? null,
      groups: shown.map((d) => ({ id: d.group.id, count: d.mark.count, more: d.mark.more })),
      containers: discs.length - shown.length,
      groupTotal: shown.reduce((s, d) => s + d.mark.count + d.mark.more, 0),
      symbolsDrawn: syms,
    };
  },
  state() {
    const arch = document.querySelector('.bx-arch');
    const insp = document.querySelector('.bx-arch-inspector, .bx-inspector-empty');
    const q = document.querySelector('.bx-arch-query');
    const r = __r9.renderer();
    const sel = insp?.getAttribute('data-kind') === 'group' ? { type: 'group', id: insp.getAttribute('data-group') } : null;
    return {
      view: document.querySelector('.bx-nav-current > span:first-child')?.textContent ?? null,
      busy: arch?.getAttribute('aria-busy') ?? null,
      archReady: !!document.querySelector('.bx-arch .ov-canvas') && !!document.querySelector('.bx-arch-summary'),
      search: {
        value: document.querySelector('#bx-search-input')?.value ?? '',
        rows: [...document.querySelectorAll('.bx-search-results li[data-result]')].map((li) => ({ type: li.getAttribute('data-result'), id: li.getAttribute('data-node') ?? li.getAttribute('data-group'), text: li.textContent })).slice(0, 120),
        flatRows: document.querySelectorAll('.bx-search-results:not(.bx-arch-search) li button').length,
        count: document.querySelector('#bx-search-count')?.textContent ?? null,
      },
      inspector: insp ? { kind: insp.getAttribute('data-kind'), group: insp.getAttribute('data-group'), heading: insp.querySelector('h2')?.textContent ?? null } : null,
      crumbs: [...document.querySelectorAll('.bx-arch-crumbs li')].map((li) => li.textContent),
      query: q ? { status: q.getAttribute('data-status'), kind: q.getAttribute('data-kind'), total: Number(q.getAttribute('data-total')), placed: Number(q.getAttribute('data-placed')), holds: q.querySelector('[data-holds]')?.getAttribute('data-holds') ?? null, headline: q.querySelector('p')?.textContent ?? null, groups: [...q.querySelectorAll('li[data-group]')].map((li) => li.getAttribute('data-group')).slice(0, 40) } : null,
      figure: document.querySelector('.bx-arch-inspector .bx-arch-query-figure')?.textContent ?? null,
      scope: document.querySelector('.bx-arch-scope') ? { group: document.querySelector('.bx-arch-scope').getAttribute('data-scope'), text: document.querySelector('.bx-arch-scope').textContent } : null,
      lede: document.querySelector('.bx-list-view [role=status]')?.textContent ?? null,
      gapFiles: [...document.querySelectorAll('.bx-gap-file')].map((li) => ({ file: li.querySelector('.bx-path')?.textContent, where: li.querySelector('.bx-arch-where')?.getAttribute('data-where') ?? null })).slice(0, 60),
      gapFileCount: document.querySelectorAll('.bx-gap-file').length,
      diagFiles: [...document.querySelectorAll('.bx-diag-files > li')].map((li) => ({ file: li.querySelector('.bx-path')?.textContent, where: li.querySelector('.bx-arch-where')?.getAttribute('data-where') ?? null, rows: li.querySelectorAll('tbody tr').length })),
      alerts: [...document.querySelectorAll('[role=alert]')].map((a) => a.textContent),
      retrying: document.querySelector('.bx-arch')?.textContent.match(/[Tt]rying again in \\d+/)?.[0] ?? null,
      camera: r ? r.sigma.getCamera().getState() : null,
      fits: __r9.fits,
      marks: __r9.marks(),
      selected: sel,
    };
  },
};
`;

async function evaluate(session, expression) {
  const reply = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (reply.result?.exceptionDetails) throw new Error(`page: ${JSON.stringify(reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails)}`);
  return reply.result?.result?.value;
}
const state = async (s) => JSON.parse(await evaluate(s, "JSON.stringify(__r9.state())"));

async function click(session, finder, what) {
  const ok = await evaluate(session, `(() => { const b = ${finder}; if (!b || b.disabled) return false; b.scrollIntoView({block:'center'}); b.click(); return true; })()`);
  if (!ok) throw new Error(`no enabled control: ${what}`);
}

/** Types `text` into the search box as a person would (React sees input events). */
async function type(session, text, { clear = true, perKey = 0 } = {}) {
  await evaluate(session, `(() => { const i = document.querySelector('#bx-search-input'); i.focus(); ${clear ? "i.select();" : ""} return true; })()`);
  if (clear) await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }), await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  if (perKey > 0) {
    for (const ch of text) {
      await session.send("Input.insertText", { text: ch });
      await sleep(perKey);
    }
  } else {
    await session.send("Input.insertText", { text });
  }
}

async function enter(session) {
  await evaluate(session, "document.querySelector('#bx-search-input').focus()");
  for (const t of ["keyDown", "keyUp"]) await session.send("Input.dispatchKeyEvent", { type: t, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(t === "keyDown" ? { text: "\r" } : {}) });
}

async function settle(session, ms = 700) {
  for (let i = 0; i < 400; i++) {
    const s = await state(session);
    const loading = s.query?.status === "loading";
    if (s.busy !== "true" && !loading && (s.view !== "Architecture" || s.archReady)) {
      await sleep(ms);
      await evaluate(session, "__r9.instrument()");
      return state(session);
    }
    await sleep(150);
  }
  throw new Error("the page stayed busy");
}

// ── Steps ──────────────────────────────────────────────────────────────
// A step: { name, run(ctx), check(ctx, before, after) → string[] of failures }.

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const sameCamera = (a, b) => a !== null && b !== null && near(a.x, b.x) && near(a.y, b.y) && near(a.ratio, b.ratio);
const framed = (w) => w !== null && !w.missing && w.cx > 0.3 && w.cx < 0.7 && w.cy > 0.3 && w.cy < 0.7;

const step = (name, run, check = () => []) => ({ name, run, check });

const searchFor = (text, expect) =>
  step(`search ${text}`, (c) => type(c.s, text), (c, b, a) => {
    const f = [];
    if (a.search.value !== text) f.push(`search box holds ${JSON.stringify(a.search.value)}`);
    if (a.search.flatRows !== 0) f.push("the flat list is shown in Architecture");
    if (expect?.minSymbols !== undefined && a.search.rows.filter((r) => r.type === "symbol").length < expect.minSymbols) f.push(`fewer than ${expect.minSymbols} parts listed`);
    if (expect?.firstGroup !== undefined && a.search.rows.find((r) => r.type === "group")?.id !== expect.firstGroup) f.push(`first group is not ${expect.firstGroup}`);
    if (expect?.countText !== undefined && !(a.search.count ?? "").includes(expect.countText)) f.push(`count text lacks ${expect.countText}: ${a.search.count}`);
    if (expect?.exact !== undefined) {
      const exact = a.search.rows.filter((r) => r.type === "symbol" && r.text.startsWith(expect.exact.label)).filter((r) => r.text.slice(expect.exact.label.length).match(/^[A-Z ]|^function|^class|^method/i));
      void exact;
    }
    return f;
  });

/** Chooses a result (by node id or group id) and checks the Locate that follows. */
const pick = (kind, id, opts = {}) =>
  step(`choose ${kind} ${id}${opts.label ? ` (${opts.label})` : ""}`, async (c) => {
    c.mem.fitsBefore = (await state(c.s)).fits;
    await click(c.s, `document.querySelector('.bx-arch-search li[data-${kind === "symbol" ? "node" : "group"}=${JSON.stringify(String(id))}] button')`, `${kind} result ${id}`);
  }, (c, b, a) => checkLocated(c, a, { type: kind, id }, opts));

async function whereOf(c, target) {
  return JSON.parse(await evaluate(c.s, `JSON.stringify(__r9.where(${JSON.stringify(target)}))`));
}

function checkLocated(c, a, target, opts = {}) {
  const f = [];
  if (a.view !== "Architecture") f.push(`view is ${a.view}`);
  if (a.search.value !== "") f.push("the search box was not cleared");
  if (target.type === "group" && (a.inspector?.kind !== "group" || a.inspector.group !== target.id)) f.push(`inspector shows ${JSON.stringify(a.inspector)}`);
  if (target.type === "symbol" && a.inspector?.kind !== "symbol") f.push(`inspector shows ${JSON.stringify(a.inspector)}`);
  if (opts.heading !== undefined && a.inspector?.heading !== opts.heading) f.push(`inspector heading ${a.inspector?.heading}`);
  if (!framed(c.mem.where)) f.push(`target not framed: ${JSON.stringify(c.mem.where)}`);
  if (opts.noFit !== false && c.mem.fitsBefore !== undefined && a.fits !== c.mem.fitsBefore) f.push(`camera fitted ${a.fits - c.mem.fitsBefore} times`);
  if (opts.crumbs !== undefined && a.crumbs.join("/") !== opts.crumbs) f.push(`crumbs ${a.crumbs.join("/")}`);
  return f;
}

const inspectorButton = (text, check) => step(`inspector: ${text}`, (c) => click(c.s, `__r9.button(${JSON.stringify(text)}, '.bx-inspector')`, text), check);

const queryChecks = (kind, opts = {}) => (c, b, a) => {
  const f = [];
  if (a.query?.status !== "ready") f.push(`query ${a.query?.status}`);
  if (a.query?.kind !== kind) f.push(`query kind ${a.query?.kind}`);
  if (a.query?.holds !== "true") f.push("not every result is placed");
  if (a.query && a.query.placed !== a.query.total) f.push(`placed ${a.query.placed} of ${a.query.total}`);
  // What the map draws: each result once, in a shown group's count or as a drawn symbol.
  if (a.marks === null || a.marks.kind !== kind) f.push(`marks ${JSON.stringify(a.marks?.kind)}`);
  else if (a.marks.groupTotal + a.marks.symbolsDrawn !== a.query?.total) f.push(`map holds ${a.marks.groupTotal} in groups + ${a.marks.symbolsDrawn} symbols, total ${a.query?.total}`);
  if (opts.total !== undefined && a.query?.total !== opts.total) f.push(`total ${a.query?.total}, expected ${opts.total}`);
  if (opts.requests !== undefined && (c.net[`/api/${kind}`] ?? 0) !== opts.requests) f.push(`/api/${kind} sent ${c.net[`/api/${kind}`]} times`);
  if (opts.sameCamera && !sameCamera(b.camera, a.camera)) f.push("the camera moved");
  return f;
};

const keepsQuery = (kind, requests) => (c, b, a) => {
  const f = queryChecks(kind, { requests })(c, b, a);
  if (!sameCamera(b.camera, a.camera)) f.push("the camera moved on an ordinary expand, collapse or filter change");
  if (a.fits !== b.fits) f.push("the camera fitted");
  return f;
};

const expandResultGroup = (kind, requests) =>
  step("expand a group holding results (ordinary expand)", async (c) => {
    const id = await evaluate(c.s, `(() => { for (const li of document.querySelectorAll('.bx-arch-query li[data-group]')) { const g = li.getAttribute('data-group'); const row = document.querySelector('.bx-arch-outline li[data-group="' + CSS.escape(g) + '"]'); const b = row && [...row.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Expand'); if (b) { b.click(); return g; } } return null; })()`);
    if (id === null) throw new Error("no result group to expand");
    c.mem.expanded = id;
  }, keepsQuery(kind, requests));

const filter = (which, kind, requests) =>
  step(`${which} test paths`, (c) => click(c.s, `document.querySelectorAll('.bx-arch-filter input')[${which === "include" ? 1 : 0}]`, which), kind === null ? (c, b, a) => (sameCamera(b.camera, a.camera) ? [] : ["the camera moved"]) : keepsQuery(kind, requests));

const clearQuery = step("clear the query", (c) => click(c.s, "__r9.button('Clear', '.bx-arch-query')", "Clear"), (c, b, a) => {
  const f = [];
  if (a.query !== null) f.push("the panel is still there");
  if (a.marks?.groups.length || a.marks?.kind) f.push("marks remain on the map");
  if (!sameCamera(b.camera, a.camera)) f.push("the camera moved");
  return f;
});

const collapseAll = step("collapse all (collapsed projection)", (c) => click(c.s, "__r9.button('Collapse all')", "Collapse all"), (c, b, a) => (a.query ? queryChecks(a.query.kind)(c, b, a) : []));

const listLink = (prefix, view, expect) =>
  step(`inspector: ${prefix}`, (c) => click(c.s, `__r9.button(${JSON.stringify(prefix)}, '.bx-inspector')`, prefix), (c, b, a) => {
    const f = [];
    if (a.view !== view) f.push(`view ${a.view}`);
    if (a.scope === null || a.scope.group !== expect.group) f.push(`banner ${JSON.stringify(a.scope)}`);
    if (expect.text !== undefined && !a.scope?.text.includes(expect.text)) f.push(`banner text: ${a.scope?.text}`);
    if (view === "Gaps in the map" && a.gapFiles.some((g) => g.where === null)) f.push("a file without its place in the group");
    if (expect.files !== undefined && (view === "Gaps in the map" ? a.gapFileCount : a.diagFiles.length) !== expect.files) f.push(`${view === "Gaps in the map" ? a.gapFileCount : a.diagFiles.length} files listed, expected ${expect.files}`);
    if (expect.rows !== undefined && a.diagFiles.reduce((s, d) => s + d.rows, 0) !== expect.rows) f.push(`diagnostic rows ${a.diagFiles.reduce((s, d) => s + d.rows, 0)}`);
    return f;
  });

const showAll = (noun, expect) =>
  step(`show all ${noun}`, (c) => click(c.s, `__r9.button(${JSON.stringify(`Show all ${noun}`)}, '.bx-arch-scope')`, "Show all"), (c, b, a) => {
    const f = [];
    if (a.scope !== null) f.push("the banner is still there");
    if (expect.files !== undefined && (noun === "diagnostics" ? a.diagFiles.length : a.gapFileCount) < expect.files) f.push("fewer files than the whole list");
    if (a.gapFiles.some((g) => g.where !== null) || a.diagFiles.some((g) => g.where !== null)) f.push("a 'where' remains on the unfiltered list");
    return f;
  });

const showInArchitecture = (group) =>
  step("Show it in Architecture (Locate from another view)", async (c) => {
    await click(c.s, "__r9.button('Show it in Architecture', '.bx-arch-scope')", "Show it in Architecture");
  }, (c, b, a) => {
    // The renderer is new (the view was left): its mount fits, restores the saved camera, attaches; then Locate frames.
    const f = [];
    if (a.view !== "Architecture") f.push(`view ${a.view}`);
    if (a.inspector?.kind !== "group" || a.inspector.group !== group) f.push(`inspector ${JSON.stringify(a.inspector)}`);
    if (!framed(c.mem.where)) f.push(`target not framed after the renderer attached: ${JSON.stringify(c.mem.where)}`);
    return f;
  });

const navTo = (label) => step(`go to ${label}`, (c) => click(c.s, `__r9.nav(${JSON.stringify(label)})`, label), (c, b, a) => {
  const f = [];
  if (a.view !== label) f.push(`view ${a.view}`);
  if (a.scope !== null) f.push("a group filter survived navigation");
  return f;
});

const archRoundTrip = step("go to Whole system and back to Architecture", async (c) => {
  c.mem.camera = (await state(c.s)).camera;
  await click(c.s, "__r9.nav('Whole system')", "Whole system");
  await sleep(1200);
  const mid = await state(c.s);
  if (mid.search.rows.length !== 0) c.mem.extra = ["Architecture results shown in another view"];
  await click(c.s, "__r9.nav('Architecture')", "Architecture");
}, (c, b, a) => {
  const f = [...(c.mem.extra ?? [])];
  if (!sameCamera(c.mem.camera, a.camera)) f.push("the camera was not restored");
  if (a.query && a.query.status !== "ready") f.push("the query was lost");
  return f;
});

/** Runs after a Locate-producing step: records the target's place once the camera has finished. */
const locateStep = (s, target) => ({
  ...s,
  after: async (c) => {
    await sleep(500);
    c.mem.where = await whereOf(c, target);
  },
});

// ── Scenarios ──────────────────────────────────────────────────────────

/**
 * The scenarios of one repository. `n` holds its symbols' NodeIds, and `total`,
 * `gaps` and `diagnostics` the figures the page must show, all read from the
 * server under test (live_facts.mjs).
 */
const scenarios = ({ n, total, gaps, diagnostics }) => ({
  plane: [
    step("initial", async () => undefined),
    searchFor("get", { minSymbols: 64, countText: "Repeated names" }),
    searchFor("get apps/api/plane/app", { minSymbols: 37 }),
    searchFor("apps/api", { firstGroup: "/apps/api" }),
    locateStep(pick("group", "/apps/api"), { type: "group", id: "/apps/api" }),
    searchFor("get issue.py"),
    locateStep(pick("symbol", n.getIssue, { label: "get, apps/api/plane/api/views/issue.py", heading: "get" }), { type: "symbol", id: n.getIssue }),
    inspectorButton("Follow from here", queryChecks("trace", { requests: 1 })),
    searchFor("notifications"),
    locateStep(pick("symbol", n.notifications, { label: "notifications, bgtasks/notification_task.py" }), { type: "symbol", id: n.notifications }),
    inspectorButton("Follow from here", queryChecks("trace", { requests: 2, total: total.notifications })),
    expandResultGroup("trace", 2),
    filter("include", "trace", 2),
    filter("exclude", "trace", 2),
    collapseAll,
    clearQuery,
    searchFor("ProjectMember"),
    locateStep(pick("symbol", n.projectMember, { label: "ProjectMember, db/models/project.py" }), { type: "symbol", id: n.projectMember }),
    inspectorButton("What depends on this?", queryChecks("blast", { requests: 1, total: total.projectMember })),
    collapseAll,
    expandResultGroup("blast", 1),
    archRoundTrip,
    clearQuery,
    searchFor("apps/api/plane/app/views/analytic"),
    locateStep(pick("group", "/apps/api/plane/app/views/analytic", { label: "deep folder" }), { type: "group", id: "/apps/api/plane/app/views/analytic" }),
    searchFor("apps/web/services/issue"),
    locateStep(pick("group", "/apps/web/services/issue"), { type: "group", id: "/apps/web/services/issue" }),
    listLink("Gaps here", "Gaps in the map", { group: "/apps/web/services/issue", text: gaps("/apps/web/services/issue") }),
    locateStep(showInArchitecture("/apps/web/services/issue"), { type: "group", id: "/apps/web/services/issue" }),
    searchFor("apps/live"),
    locateStep(pick("group", "/apps/live"), { type: "group", id: "/apps/live" }),
    listLink("Unreadable code here", "Unreadable code", { group: "/apps/live", text: diagnostics("/apps/live").text, files: 1, rows: diagnostics("/apps/live").rows }),
    showAll("diagnostics", { files: 2 }),
    navTo("Architecture"),
  ],
  autogpt: [
    step("initial", async () => undefined),
    searchFor("autogpt_platform/frontend", { firstGroup: "/autogpt_platform/frontend" }),
    locateStep(pick("group", "/autogpt_platform/frontend"), { type: "group", id: "/autogpt_platform/frontend" }),
    listLink("Gaps here", "Gaps in the map", { group: "/autogpt_platform/frontend", text: gaps("/autogpt_platform/frontend") }),
    locateStep(showInArchitecture("/autogpt_platform/frontend"), { type: "group", id: "/autogpt_platform/frontend" }),
    searchFor("OnboardingWelcomeDialog/__tests__"),
    locateStep(pick("group", "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__"), { type: "group", id: "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__" }),
    listLink("Gaps here", "Gaps in the map", { group: "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__", text: gaps("/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__") }),
    navTo("Architecture"),
    searchFor("connect-flow.test.tsx"),
    locateStep(pick("group", "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__/connect-flow.test.tsx"), { type: "group", id: "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__/connect-flow.test.tsx" }),
    listLink("Gaps here", "Gaps in the map", { group: "/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__/connect-flow.test.tsx", text: gaps("/autogpt_platform/frontend/src/app/(platform)/copilot/components/OnboardingWelcomeDialog/__tests__/connect-flow.test.tsx"), files: 1 }),
    showAll("requests not connected", { files: 2 }),
    navTo("Architecture"),
    searchFor("autogpt_platform/frontend"),
    locateStep(pick("group", "/autogpt_platform/frontend"), { type: "group", id: "/autogpt_platform/frontend" }),
    listLink("Unreadable code here", "Unreadable code", { group: "/autogpt_platform/frontend", text: diagnostics("/autogpt_platform/frontend").text }),
    navTo("Architecture"),
    searchFor("useCopilotStream.test.tsx"),
    locateStep(pick("group", "/autogpt_platform/frontend/src/app/(platform)/copilot/__tests__/useCopilotStream.test.tsx"), { type: "group", id: "/autogpt_platform/frontend/src/app/(platform)/copilot/__tests__/useCopilotStream.test.tsx" }),
    listLink("Unreadable code here", "Unreadable code", { group: "/autogpt_platform/frontend/src/app/(platform)/copilot/__tests__/useCopilotStream.test.tsx", text: diagnostics("/autogpt_platform/frontend/src/app/(platform)/copilot/__tests__/useCopilotStream.test.tsx").text, files: 1, rows: diagnostics("/autogpt_platform/frontend/src/app/(platform)/copilot/__tests__/useCopilotStream.test.tsx").rows }),
    showAll("diagnostics", { files: 2 }),
    navTo("Architecture"),
    searchFor("downloadArtifact"),
    locateStep(pick("symbol", n.downloadArtifact, { label: "downloadArtifact, ArtifactPanel/downloadArtifact.ts" }), { type: "symbol", id: n.downloadArtifact }),
    inspectorButton("What depends on this?", queryChecks("blast", { requests: 1, total: total.downloadArtifact })),
    collapseAll,
    searchFor("usePushNotifications"),
    locateStep(pick("symbol", n.pushNotifications, { label: "usePushNotifications" }), { type: "symbol", id: n.pushNotifications }),
    inspectorButton("Follow from here", queryChecks("trace", { requests: 1 })),
  ],
  airflow: [
    step("initial", async () => undefined),
    searchFor("setup_connections", { minSymbols: 78, countText: "Repeated names" }),
    searchFor("airflow-core/src/airflow/models", { firstGroup: "/airflow-core/src/airflow/models" }),
    locateStep(pick("group", "/airflow-core/src/airflow/models"), { type: "group", id: "/airflow-core/src/airflow/models" }),
    searchFor("Overview Dag/Overview"),
    locateStep(pick("symbol", n.overview, { label: "Overview, ui/src/pages/Dag/Overview/Overview.tsx" }), { type: "symbol", id: n.overview }),
    inspectorButton("Follow from here", queryChecks("trace", { requests: 1, total: total.overview })),
    collapseAll,
    clearQuery,
    searchFor("Connection airflow/models"),
    locateStep(pick("symbol", n.connection, { label: "Connection, airflow/models/connection.py" }), { type: "symbol", id: n.connection }),
    inspectorButton("What depends on this?", queryChecks("blast", { requests: 1, total: total.connection })),
    collapseAll,
    expandResultGroup("blast", 1),
    clearQuery,
    searchFor("airflow-core"),
    locateStep(pick("group", "/airflow-core"), { type: "group", id: "/airflow-core" }),
    listLink("Unreadable code here", "Unreadable code", { group: "/airflow-core", text: diagnostics("/airflow-core").text }),
    showAll("diagnostics", { files: 3 }),
  ],
  readme: [
    step("initial", async () => undefined),
    searchFor("models.py"),
    locateStep(pick("group", "/api/models.py"), { type: "group", id: "/api/models.py" }),
    searchFor("placeOrder"),
    locateStep(pick("symbol", 0, { label: "placeOrder, web/checkout.ts:3" }), { type: "symbol", id: 0 }),
    inspectorButton("Follow from here", queryChecks("trace", { requests: 1, total: 3 })),
    collapseAll,
    clearQuery,
    searchFor("orders"),
    locateStep(pick("symbol", 3, { label: "orders (table)" }), { type: "symbol", id: 3 }),
    inspectorButton("What depends on this?", queryChecks("blast", { requests: 1, total: 3 })),
  ],
});

// ── Lifecycle scenarios: requests held, failed or answered busy ────────

/** Holds the next request whose URL contains `fragment`; returns a function that releases it (continue, fail or fulfil). */
async function hold(c, fragment) {
  await c.s.send("Fetch.enable", { patterns: [{ urlPattern: `*${fragment}*`, requestStage: "Request" }] });
  const next = new Promise((resolve) => {
    c.paused = (p) => {
      c.paused = null;
      resolve({
        id: p.requestId,
        go: () => c.s.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined),
        fail: () => c.s.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "ConnectionRefused" }).catch(() => undefined),
        busy: () =>
          c.s.send("Fetch.fulfillRequest", {
            requestId: p.requestId,
            responseCode: 503,
            responseHeaders: [{ name: "Retry-After", value: "1" }, { name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ kind: "busy", message: "Cartograph is busy with other overview requests. Try again in a moment.", reason: "queue-full" })).toString("base64"),
          }),
      });
    };
  });
  return { next };
}
async function unhold(c) {
  await c.s.send("Fetch.disable");
}

async function newAnalysis(c) {
  await click(c.s, "__r9.button('Re-scan')", "Re-scan");
  // The Explorer loads the new analysis on its own; wait for the analysis requests to come back.
  const start = c.net["/api/analysis"] ?? 0;
  for (let i = 0; i < 400 && (c.net["/api/analysis"] ?? 0) === start; i++) await sleep(150);
  await sleep(1500);
}

const lifecycle = ({ n }) => ({
  // README: re-scans give new analyses quickly.
  "readme-lifecycle": [
    step("initial", async () => undefined),
    step("search orders, then a new analysis (Re-scan) with the list open", async (c) => {
      await type(c.s, "orders");
      await sleep(400);
      c.mem.rowsBefore = (await state(c.s)).search.rows.length;
      await newAnalysis(c);
    }, (c, b, a) => {
      const f = [];
      if (a.search.value !== "orders") f.push("the query text was lost");
      if (a.search.rows.length === 0) f.push("no results for the new analysis");
      return f;
    }),
    locateStep(pick("symbol", 3, { label: "orders, chosen from the new analysis's list" }), { type: "symbol", id: 3 }),
    step("TRACE held, a new analysis, then its late answer (held request)", async (c) => {
      const held = await hold(c, "/api/trace");
      await click(c.s, "__r9.button('Follow from here', '.bx-inspector') ?? __r9.button('What depends on this?', '.bx-inspector')", "Follow");
      const h = await held.next;
      await newAnalysis(c);
      await h.go();
      await unhold(c);
      await sleep(800);
    }, (c, b, a) => {
      const f = [];
      if (a.query !== null) f.push(`a query panel after the analysis changed: ${JSON.stringify(a.query)}`);
      if (a.marks?.kind) f.push("marks from the old analysis");
      return f;
    }),
    searchFor("orders"),
    locateStep(pick("symbol", 3, { label: "orders" }), { type: "symbol", id: 3 }),
    step("BLAST held, a new analysis, then its late answer (held request)", async (c) => {
      const held = await hold(c, "/api/blast");
      await click(c.s, "__r9.button('What depends on this?', '.bx-inspector')", "What depends");
      const h = await held.next;
      await newAnalysis(c);
      await h.go();
      await unhold(c);
      await sleep(800);
    }, (c, b, a) => {
      const f = [];
      if (a.query !== null) f.push("a query panel after the analysis changed");
      if (a.marks?.kind) f.push("marks from the old analysis");
      return f;
    }),
    step("rapid search: o, or, ord, orde, order (no waits)", (c) => type(c.s, "order", { perKey: 0.0001 }), (c, b, a) => {
      const f = [];
      if (a.search.value !== "order") f.push(`box holds ${a.search.value}`);
      if (!a.search.rows.every((r) => r.text.toLowerCase().includes("order"))) f.push("a row from an earlier query");
      return f;
    }),
  ],
  "plane-lifecycle": [
    step("initial", async () => undefined),
    step("rapid Locate: two results chosen while the first cut is held (held request)", async (c) => {
      const held = await hold(c, "/api/overview/cut");
      await type(c.s, "get issue.py");
      await sleep(300);
      await click(c.s, `document.querySelector('.bx-arch-search li[data-node="${n.getIssue}"] button')`, "get issue.py");
      const h = await held.next;
      // The second Locate's cut is not held (only the first paused request is kept).
      await type(c.s, "apps/api/plane/app/views/analytic");
      await sleep(300);
      await click(c.s, "document.querySelector('.bx-arch-search li[data-group=\"/apps/api/plane/app/views/analytic\"] button')", "analytic");
      await sleep(1500);
      await h.go();
      await unhold(c);
      c.mem.target = { type: "group", id: "/apps/api/plane/app/views/analytic" };
    }, (c, b, a) => {
      const f = [];
      if (a.inspector?.kind !== "group" || a.inspector.group !== "/apps/api/plane/app/views/analytic") f.push(`selected ${JSON.stringify(a.inspector)}`);
      if (!framed(c.mem.where)) f.push(`not framed: ${JSON.stringify(c.mem.where)}`);
      return f;
    }),
    step("a Locate whose cut fails (failed request): the view stays", async (c) => {
      c.mem.before = await state(c.s);
      const held = await hold(c, "/api/overview/cut");
      await type(c.s, "notifications");
      await sleep(300);
      await click(c.s, `document.querySelector('.bx-arch-search li[data-node="${n.notifications}"] button')`, "notifications");
      const h = await held.next;
      await h.fail();
      await unhold(c);
      await sleep(600);
    }, (c, b, a) => {
      const f = [];
      if (a.alerts.length === 0) f.push("no message about the failure");
      if (a.inspector?.group !== c.mem.before.inspector?.group) f.push("the selection changed");
      if (!sameCamera(c.mem.before.camera, a.camera)) f.push("the camera moved");
      if (a.crumbs.join("/") !== c.mem.before.crumbs.join("/")) f.push("the breadcrumb changed");
      return f;
    }),
    step("a Locate answered 503 busy once (answered by the test), then served", async (c) => {
      const held = await hold(c, "/api/overview/cut");
      await type(c.s, "notifications");
      await sleep(300);
      await click(c.s, `document.querySelector('.bx-arch-search li[data-node="${n.notifications}"] button')`, "notifications");
      const h = await held.next;
      await h.busy();
      await unhold(c);
      await sleep(300);
      c.mem.retrying = (await state(c.s)).retrying;
      await sleep(2500);
      c.mem.target = { type: "symbol", id: n.notifications };
    }, (c, b, a) => {
      const f = [];
      if (a.inspector?.kind !== "symbol") f.push(`selected ${JSON.stringify(a.inspector)}`);
      if (!framed(c.mem.where)) f.push(`not framed: ${JSON.stringify(c.mem.where)}`);
      return f;
    }),
    step("real queue overload: 40 distinct cuts sent at once beside a Locate", async (c) => {
      // Uncached, distinct selections, so each is real work for the server's two heavy slots and eight places in line.
      const sets = await c.flood();
      // A group not opened so far in this scenario, so its Locate needs a cut of its own and queues with the flood.
      await type(c.s, "apps/web/services/issue");
      await sleep(300);
      c.mem.cutsBefore = c.net["/api/overview/cut"] ?? 0;
      // Each body is read in full: an unread response body left by many concurrent fetches crashed Node's HTTP client here.
      const flood = sets.map((u) => fetch(u.url, { headers: u.headers }).then(async (r) => (await r.arrayBuffer(), r.status)).catch(() => 0));
      await click(c.s, "document.querySelector('.bx-arch-search li[data-group=\"/apps/web/services/issue\"] button')", "issue");
      const statuses = await Promise.all(flood);
      c.mem.flood = statuses.reduce((m, s) => ((m[s] = (m[s] ?? 0) + 1), m), {});
      await sleep(5000);
      c.mem.target = { type: "group", id: "/apps/web/services/issue" };
    }, (c, b, a) => {
      const f = [];
      c.report.flood = { sent: Object.values(c.mem.flood).reduce((x, y) => x + y, 0), statuses: c.mem.flood, locateCuts: (c.net["/api/overview/cut"] ?? 0) - c.mem.cutsBefore };
      if (c.report.flood.sent !== 40) f.push(`only ${c.report.flood.sent} flood requests`);
      if (Object.keys(c.mem.flood).some((s) => s !== "200" && s !== "503")) f.push(`flood statuses ${JSON.stringify(c.mem.flood)}: not a real overload`);
      if (c.report.flood.locateCuts < 1) f.push("the Locate sent no cut of its own");
      if (a.inspector?.group !== "/apps/web/services/issue") f.push(`selected ${JSON.stringify(a.inspector)}`);
      if (!framed(c.mem.where)) f.push(`not framed: ${JSON.stringify(c.mem.where)}`);
      return f;
    }),
    step("move this tab to another repository's Explorer", async (c) => {
      await type(c.s, "get");
      await c.s.send("Page.navigate", { url: c.other });
      for (let i = 0; i < 400; i++) {
        await sleep(250);
        // A new page: the helpers are gone and the other Explorer has drawn its list of views.
        if (await evaluate(c.s, "typeof window.__r9 === 'undefined' && !!document.querySelector('.bx-nav-current')").catch(() => false)) break;
      }
      await evaluate(c.s, PAGE_HELPERS);
      await click(c.s, "__r9.nav('Architecture')", "Architecture");
    }, (c, b, a) => {
      const f = [];
      if (a.search.value !== "") f.push("the search survived");
      if (a.query !== null) f.push("a query survived");
      if (a.inspector?.kind && a.inspector.kind !== "none" && a.inspector.group !== null) f.push(`a selection survived: ${JSON.stringify(a.inspector)}`);
      return f;
    }),
  ],
});

// ── Runner ─────────────────────────────────────────────────────────────

/** The symbols each repository's scenarios use, and the queries whose totals they check. */
const SYMBOLS = {
  plane: { getIssue: sym("get", "apps/api/plane/api/views/issue.py"), notifications: sym("notifications", "apps/api/plane/bgtasks/notification_task.py"), projectMember: sym("ProjectMember", "apps/api/plane/db/models/project.py") },
  autogpt: { downloadArtifact: sym("downloadArtifact", "autogpt_platform/frontend/src/app/(platform)/copilot/components/ArtifactPanel/downloadArtifact.ts"), pushNotifications: sym("usePushNotifications", "autogpt_platform/frontend/src/services/push-notifications/usePushNotifications.ts") },
  airflow: { overview: sym("Overview", "airflow-core/src/airflow/ui/src/pages/Dag/Overview/Overview.tsx"), connection: sym("Connection", "airflow-core/src/airflow/models/connection.py") },
};
const TOTALS = { notifications: "trace", overview: "trace", projectMember: "blast", downloadArtifact: "blast", connection: "blast" };

async function expectations(server, name) {
  const facts = await liveFacts(server);
  const n = resolveSymbols(SYMBOLS[name] ?? {}, facts);
  const total = {};
  for (const [key, kind] of Object.entries(TOTALS)) if (n[key] !== undefined) total[key] = await (kind === "trace" ? facts.traceTotal(n[key]) : facts.blastTotal(n[key]));
  return { n, total, gaps: facts.gaps, diagnostics: facts.diagnostics };
}

async function run(browser, servers, name, scenario, viewport, out) {
  const server = servers[name];
  const [width, height] = viewport.split("x").map(Number);
  const port = 9345;
  if (!(await portFree(port))) throw new Error(`a browser still holds DevTools port ${port}`);
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r9-visual-"));
  const child = spawn(
    browser,
    [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions",
      // The checks read the map's last render. A covered window stops rendering without these, and a finished Locate
      // then reads as "not framed" (R-10 §11.2). The page is emulated, so the window can stay within the screen.
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--disable-features=CalculateNativeWinOcclusion", "--window-position=0,0",
      `--window-size=${Math.min(Math.max(width, 500) + 16, 1500)},${Math.min(height + 100, 880)}`, "--new-window", "about:blank"],
    { stdio: "ignore" },
  );
  const steps = [];
  try {
    let target = null;
    for (let i = 0; i < 100 && target === null; i++) {
      await sleep(200);
      try {
        target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page") ?? null;
      } catch {
        // Not listening yet.
      }
    }
    if (target === null) throw new Error("the browser did not open");
    const session = await cdp(target.webSocketDebuggerUrl, 120000);
    const errors = [];
    const net = {};
    const ctx = { s: session, mem: {}, net, paused: null, report: {} };
    session.on("Runtime.exceptionThrown", (p) => errors.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`));
    session.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error" || p.type === "warning") errors.push(`${p.type}: ${p.args.map((a) => a.value ?? a.description).join(" ")}`);
    });
    session.on("Network.requestWillBeSent", (p) => {
      try {
        const u = new URL(p.request.url);
        if (u.pathname.startsWith("/api/")) net[u.pathname] = (net[u.pathname] ?? 0) + 1;
      } catch {
        // Not a URL.
      }
    });
    session.on("Fetch.requestPaused", (p) => {
      if (ctx.paused) ctx.paused(p);
      else session.send("Fetch.continueRequest", { requestId: p.requestId });
    });
    await session.send("Runtime.enable");
    await session.send("Page.enable");
    await session.send("Network.enable");
    await session.send("Page.bringToFront");
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    const base = `http://127.0.0.1:${server.port}`;
    // Another repository's Explorer, for the tab move (its token never leaves this process).
    const otherName = name === "plane" ? "autogpt" : "plane";
    if (servers[otherName]) ctx.other = `http://127.0.0.1:${servers[otherName].port}/`;
    // 40 valid, distinct cuts: each opens one deep group and every group above it (the server refuses
    // a group expanded without its ancestors), from the tree's parent links, alternating the test filter.
    ctx.flood = async () => {
      const headers = { "X-Cartograph-Session": server.token };
      const tree = await (await fetch(`${base}/api/overview?analysis=${ctx.analysis}`, { headers })).json();
      const byId = new Map(tree.groups.map((g) => [g.id, g]));
      const deep = tree.groups.filter((g) => g.depth >= 3).sort((a, b) => a.index - b.index);
      const out = [];
      for (let i = 0; i < 40 && i < deep.length; i++) {
        const g = deep[Math.floor((i * deep.length) / 40)];
        const open = [];
        for (let p = byId.get(g.parent); p !== undefined && p.index !== 0; p = byId.get(p.parent)) open.push(p.index);
        open.push(g.index);
        const expanded = [...new Set(open)].sort((a, b) => a - b);
        out.push({ url: `${base}/api/overview/cut?analysis=${ctx.analysis}&expanded=${expanded.join(",")}&tests=${i % 2 ? "include" : "exclude"}`, headers });
      }
      return out;
    };
    await signIn(session, [server, servers[otherName]].filter(Boolean));
    await session.send("Page.navigate", { url: `${base}/` });
    for (let i = 0; i < 400; i++) {
      await sleep(250);
      const has = await evaluate(session, "!!document.querySelector('.bx-nav-current') && [...document.querySelectorAll('.bx-nav-item')].some((b) => b.textContent.startsWith('Architecture'))");
      if (has) break;
    }
    ctx.analysis = (await (await fetch(`${base}/api/status`, { headers: { "X-Cartograph-Session": server.token } })).json()).analysis;
    await evaluate(session, PAGE_HELPERS);
    await click(session, "__r9.nav('Architecture')", "Architecture");
    const live = await expectations(server, name);
    const list = scenarios(live)[scenario] ?? lifecycle(live)[scenario];
    let failed = 0;
    let captureRetries = 0;
    for (const [i, st] of list.entries()) {
      const errorsBefore = errors.length;
      const before = await settle(session, 200).catch(() => null);
      ctx.mem = { ...ctx.mem, where: null, extra: undefined };
      if (before !== null) ctx.mem.fitsBefore = before.fits;
      let failures = [];
      try {
        await st.run(ctx);
      } catch (e) {
        failures.push(`action failed: ${e.message}`);
      }
      let after = await settle(session);
      if (st.after) {
        await st.after(ctx);
        after = await state(session);
      } else if (ctx.mem.target) {
        await sleep(500);
        ctx.mem.where = await whereOf(ctx, ctx.mem.target);
        ctx.mem.target = undefined;
      }
      if (failures.length === 0) failures = await st.check(ctx, before ?? after, after);
      const file = join(out, `${viewport}-${String(i).padStart(2, "0")}-${st.name.replace(/[^a-z0-9]+/gi, "-").replace(/-+$/, "").slice(0, 70)}.png`);
      const metrics = await session.send("Page.getLayoutMetrics");
      const full = metrics.result.cssContentSize;
      // Capture after the page has drawn a frame. A capture asked for between frames can wait for one
      // indefinitely in this setup (seen here; the page's script stayed responsive), so it is bounded and retried once.
      const capture = async () => {
        await Promise.race([evaluate(session, "new Promise((r) => requestAnimationFrame(() => r(1)))"), sleep(2000)]);
        return session.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: width < 820,
          clip: width < 820 ? { x: 0, y: 0, width, height: Math.min(full.height, 6000), scale: 1 } : { x: 0, y: 0, width, height, scale: 1 },
        }, 30000);
      };
      const shot = await capture().catch(async () => {
        captureRetries += 1;
        return capture();
      });
      writeFileSync(file, Buffer.from(shot.result.data, "base64"));
      const stepErrors = errors.slice(errorsBefore);
      if (stepErrors.length > 0) failures.push(...stepErrors.map((e) => `console: ${e}`));
      failed += failures.length > 0 ? 1 : 0;
      steps.push({ step: i, name: st.name, file, where: ctx.mem.where, failures, network: { ...net }, report: { ...ctx.report }, state: after });
      console.log(`${viewport} ${String(i).padStart(2, "0")} ${st.name}: ${failures.length === 0 ? "ok" : "FAILED " + failures.join("; ")}`);
    }
    session.close();
    return { viewport, steps, failed, captureRetries };
  } finally {
    // Edge may hand over to another process, which `child.kill()` does not reach: ask the browser itself to close.
    try {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const whole = await cdp(version.webSocketDebuggerUrl, 10000);
      await whole.send("Browser.close").catch(() => undefined);
      whole.close();
    } catch {
      // Already gone.
    }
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
}

async function main() {
  const a = args();
  mkdirSync(a.out, { recursive: true });
  const servers = JSON.parse(readFileSync(a.servers, "utf8"));
  if (servers[a.name] === undefined) throw new Error(`no server named ${a.name}`);
  const index = [];
  let failed = 0;
  for (const viewport of (a.viewports ?? "1920x1080").split(",")) {
    const r = await run(a.browser, servers, a.name, a.scenario ?? a.name, viewport, a.out);
    failed += r.failed;
    index.push(r);
    writeFileSync(join(a.out, "index.json"), JSON.stringify(index, null, 2));
  }
  console.log(`${failed} step(s) failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
