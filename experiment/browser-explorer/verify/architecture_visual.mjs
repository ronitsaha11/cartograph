// Visual evidence for the Explorer's Architecture view (R-8): the real
// Explorer, served by a running `cartograph-serve`, driven through its own
// controls, with a screenshot after each step.
//
//   node architecture_visual.mjs --servers servers.json --name plane --browser PATH/msedge.exe
//        --out DIR --scenario plane --viewports 1920x1080,1280x800,400x900
//
// `servers.json` maps a name to `{ port, token }` for a server that is
// already running; the token is read from it and never printed. For each
// viewport the script opens a fresh browser profile, opens the page, picks
// "Architecture" in the navigation and runs the scenario's steps. Each step
// clicks a real control (a button found by its text or its list row), waits
// until the view is not busy, and saves `VIEWPORT-NN-STEP.png` (the whole
// page). `index.json` records, per step, what the page said: the summary,
// the breadcrumb, the inspector's kind and group, the filter, any alert, and
// every console error or uncaught exception.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
window.__r8 = {
  button(text, within) {
    const root = within ? document.querySelector(within) : document;
    if (!root) return null;
    return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text) ?? null;
  },
  rowButton(group, text) {
    const li = document.querySelector('.bx-arch-outline li[data-group="' + CSS.escape(group) + '"]');
    if (!li) return null;
    return [...li.querySelectorAll('button')].find((b) => b.textContent.trim() === text) ?? null;
  },
  firstRow(kindWord, text) {
    for (const li of document.querySelectorAll('.bx-arch-outline li[data-group]')) {
      const label = li.querySelector('.bx-link')?.textContent ?? '';
      const b = [...li.querySelectorAll('button')].find((x) => x.textContent.trim() === text);
      if (label.endsWith(' · ' + kindWord) && b) return b;
    }
    return null;
  },
  state() {
    const arch = document.querySelector('.bx-arch');
    const insp = document.querySelector('.bx-arch-inspector, .bx-inspector-empty');
    return {
      busy: arch?.getAttribute('aria-busy') ?? null,
      ready: !!document.querySelector('.bx-arch .ov-canvas') && !!document.querySelector('.bx-arch-summary'),
      summary: document.querySelector('.bx-arch-summary > p')?.textContent ?? null,
      crumbs: [...document.querySelectorAll('.bx-arch-crumbs li')].map((li) => li.textContent),
      filter: document.querySelector('.bx-arch-toolbar [role=status]')?.textContent ?? null,
      inspector: insp ? { kind: insp.getAttribute('data-kind'), group: insp.getAttribute('data-group'), aggregate: insp.getAttribute('data-aggregate'), edge: insp.getAttribute('data-edge') } : null,
      members: document.querySelector('.bx-arch-members [role=status]')?.textContent ?? null,
      memberRows: [...document.querySelectorAll('.bx-arch-member-list li')].map((tr) => Number(tr.getAttribute('data-edge'))),
      alerts: [...document.querySelectorAll('.bx-arch [role=alert], .bx-inspector [role=alert]')].map((a) => a.textContent),
      callouts: [...document.querySelectorAll('.bx-arch-summary .bx-callout')].map((c) => c.getAttribute('data-group')),
      elements: document.querySelectorAll('.bx-arch-outline li[data-group]').length,
      back: !(__r8.button('← Previous view')?.disabled ?? true),
      view: document.querySelector('.bx-nav-current')?.textContent ?? null,
    };
  },
};
`;

async function evaluate(session, expression) {
  const reply = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (reply.result?.exceptionDetails) throw new Error(`page: ${JSON.stringify(reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails)}`);
  return reply.result?.result?.value;
}

async function click(session, finder, what) {
  const ok = await evaluate(session, `(() => { const b = ${finder}; if (!b || b.disabled) return false; b.scrollIntoView({block:'center'}); b.click(); return true; })()`);
  if (!ok) throw new Error(`no enabled control: ${what}`);
}

async function settle(session, ms = 600) {
  for (let i = 0; i < 400; i++) {
    const s = JSON.parse(await evaluate(session, "JSON.stringify(__r8.state())"));
    if (s.ready && s.busy !== "true" && (s.members === null || !s.members.includes("Loading"))) {
      await sleep(ms);
      return JSON.parse(await evaluate(session, "JSON.stringify(__r8.state())"));
    }
    await sleep(150);
  }
  throw new Error("the view stayed busy");
}

// ── Scenarios ──────────────────────────────────────────────────────────
// Each step: [name, action(session) or null].

const select = (group) => [`select ${group}`, (s) => click(s, `document.querySelector('.bx-arch-outline li[data-group="${group}"] .bx-link')`, group)];
const expand = (group) => [`expand ${group}`, (s) => click(s, `__r8.rowButton(${JSON.stringify(group)}, 'Expand')`, `Expand ${group}`)];
const firstAggregate = ["select the first outgoing aggregate", (s) => click(s, "document.querySelector('.bx-arch-inspector .bx-arch-rels .bx-link')", "an aggregate in the inspector")];
const nextPage = ["next members page", (s) => click(s, "[...document.querySelectorAll('.bx-arch-pager button')].find((b) => b.textContent.startsWith('Next'))", "Next page")];
const evidence = ["open a member's evidence", (s) => click(s, "document.querySelector('.bx-arch-member-list button')", "Evidence")];
const backToList = ["back to the line's relationships", (s) => click(s, "__r8.button('← Back to the line\\u2019s relationships') ?? [...document.querySelectorAll('.bx-arch-inspector button')].find((b) => b.textContent.startsWith('← Back'))", "Back to list")];
const include = ["include test paths", (s) => click(s, "document.querySelectorAll('.bx-arch-filter input')[1]", "Include")];
const exclude = ["exclude test paths", (s) => click(s, "document.querySelectorAll('.bx-arch-filter input')[0]", "Exclude")];
const collapseAll = ["collapse all", (s) => click(s, "__r8.button('Collapse all')", "Collapse all")];
const back = ["previous view", (s) => click(s, "__r8.button('← Previous view')", "Previous view")];
const expandFirstFile = ["expand the first file", async (s) => {
  // Folders are opened, first listed first, until a file is on the map.
  for (let i = 0; i < 6; i++) {
    if (await evaluate(s, "!!__r8.firstRow('file', 'Expand')")) break;
    await click(s, "__r8.firstRow('folder', 'Expand') ?? __r8.firstRow('folder (structural)', 'Expand')", "a folder's Expand");
    await settle(s, 200);
  }
  await click(s, "__r8.firstRow('file', 'Expand')", "a file's Expand");
}];
const expandFirstFolder = ["expand the first folder", (s) => click(s, "__r8.firstRow('folder', 'Expand') ?? __r8.firstRow('folder (structural)', 'Expand')", "a folder's Expand")];
const canvasClick = ["click the middle of the map", async (s) => {
  const r = await evaluate(s, "(() => { const b = document.querySelector('.bx-arch .ov-canvas').getBoundingClientRect(); return JSON.stringify(b); })()");
  const b = JSON.parse(r);
  for (const [fx, fy] of [[0.5, 0.5], [0.45, 0.5], [0.55, 0.5], [0.5, 0.45], [0.5, 0.55], [0.4, 0.4], [0.6, 0.6]]) {
    const x = b.x + b.width * fx;
    const y = b.y + b.height * fy;
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await s.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    await sleep(300);
    const st = JSON.parse(await evaluate(s, "JSON.stringify(__r8.state())"));
    if (st.inspector?.kind !== null && st.inspector?.kind !== undefined) return;
  }
}];
const selectCrumb = ["select the breadcrumb's parent", (s) => click(s, "[...document.querySelectorAll('.bx-arch-crumbs button')].at(-1)", "a breadcrumb ancestor")];
const selectFirstFileInOutline = ["select the first file", (s) => click(s, "[...document.querySelectorAll('.bx-arch-outline li[data-group]')].find((li) => li.querySelector('.bx-link').textContent.endsWith(' · file'))?.querySelector('.bx-link')", "a file row")];

const roundTrip = ["switch to Whole system and back", async (s) => {
  await click(s, "[...document.querySelectorAll('.bx-nav-item')].find((b) => b.textContent.startsWith('Whole system'))", "Whole system");
  await sleep(1200);
  await click(s, "[...document.querySelectorAll('.bx-nav-item')].find((b) => b.textContent.startsWith('Architecture'))", "Architecture");
}];

const SCENARIOS = {
  readme: [["initial", null], canvasClick, include, exclude, collapseAll],
  autogpt: [["initial", null], select("/autogpt_platform/frontend"), include, exclude, collapseAll],
  airflow: [["initial", null], collapseAll],
  plane: [
    ["initial", null],
    select("/apps/admin"),
    select("/apps/space"),
    expand("/apps/api"),
    expandFirstFolder,
    expandFirstFile,
    roundTrip,
    selectFirstFileInOutline,
    selectCrumb,
    back,
    select("/apps/web"),
    firstAggregate,
    nextPage,
    evidence,
    backToList,
    include,
    exclude,
    canvasClick,
    collapseAll,
  ],
};

async function run(browser, server, scenario, viewport, out) {
  const [width, height] = viewport.split("x").map(Number);
  const port = 9344;
  if (!(await portFree(port))) throw new Error(`a browser still holds DevTools port ${port}`);
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r8-visual-"));
  const child = spawn(
    browser,
    [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--window-position=0,0", `--window-size=${Math.max(width, 500) + 16},${height + 100}`, "--new-window", "about:blank"],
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
    session.on("Runtime.exceptionThrown", (p) => errors.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`));
    session.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error" || p.type === "warning") errors.push(`${p.type}: ${p.args.map((a) => a.value ?? a.description).join(" ")}`);
    });
    await session.send("Runtime.enable");
    await session.send("Page.enable");
    await session.send("Page.bringToFront");
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await signIn(session, [server]);
    await session.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });
    // The Explorer opens on its default view; Architecture is picked from the navigation.
    for (let i = 0; i < 400; i++) {
      await sleep(250);
      const has = await evaluate(session, "!!document.querySelector('.bx-nav-current') && [...document.querySelectorAll('.bx-nav-item')].some((b) => b.textContent.startsWith('Architecture'))");
      if (has) break;
    }
    const defaultView = await evaluate(session, "document.querySelector('.bx-nav-current')?.textContent ?? null");
    await evaluate(session, PAGE_HELPERS);
    await click(session, "[...document.querySelectorAll('.bx-nav-item')].find((b) => b.textContent.startsWith('Architecture'))", "Architecture");
    const list = SCENARIOS[scenario];
    for (const [i, [name, action]] of list.entries()) {
      const errorsBefore = errors.length;
      if (action !== null) await action(session);
      const state = await settle(session);
      const file = join(out, `${viewport}-${String(i).padStart(2, "0")}-${name.replace(/[^a-z0-9]+/gi, "-").replace(/-+$/, "")}.png`);
      const metrics = await session.send("Page.getLayoutMetrics");
      const full = metrics.result.cssContentSize;
      const shot = await session.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: width < 820,
        clip: width < 820 ? { x: 0, y: 0, width, height: Math.min(full.height, 6000), scale: 1 } : { x: 0, y: 0, width, height, scale: 1 },
      });
      writeFileSync(file, Buffer.from(shot.result.data, "base64"));
      steps.push({ step: i, name, file, state, errors: errors.slice(errorsBefore) });
      console.log(`${viewport} ${String(i).padStart(2, "0")} ${name}: ${state.inspector?.kind ?? "-"} ${state.inspector?.group ?? state.inspector?.aggregate ?? ""} ${state.members ?? ""} crumbs=${state.crumbs.join("/")} errors=${errors.length - errorsBefore}`);
    }
    session.close();
    return { viewport, defaultView, steps };
  } finally {
    child.kill();
    await sleep(1500);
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
  const server = JSON.parse(readFileSync(a.servers, "utf8"))[a.name];
  if (server === undefined) throw new Error(`no server named ${a.name}`);
  const index = [];
  for (const viewport of (a.viewports ?? "1920x1080").split(",")) {
    index.push(await run(a.browser, server, a.scenario ?? a.name, viewport, a.out));
    writeFileSync(join(a.out, "index.json"), JSON.stringify(index, null, 2));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
