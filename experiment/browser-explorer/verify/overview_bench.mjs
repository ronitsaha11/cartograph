// B4 for the overview renderer (R-7; ADR-0025 proposed): runs the harness's
// benchmark in a real browser window and collects the results.
//
//   node overview_bench.mjs --serve PATH/cartograph-serve.exe --assets desktop/dist-overview-lab
//        --browser PATH/msedge.exe --repo REPO --which start,initial,largest,all
//        [--runs 3] [--seconds 10] [--overlays off] [--layers discs,relationships,annotations] [--trace on]
//        [--query "backend=canvas"] [--out results.json] [--failures DIR]
//   node overview_bench.mjs --synth10k DIR       # writes the 10k-symbol repository
//
// For each run it starts a fresh browser process with a throwaway profile and
// the DevTools protocol on a local port, opens
// `/overview-lab.html?bench=WHICH#link=…`, and reads `#bench-result` when the
// page has written it. The page's CSP allows no other way out (connect-src
// 'self'). The window is a normal, visible top-level window, not an embedded
// preview, and background throttling is switched off so a covered window is
// still measured at its display's frame rate.
//
// `--trace on` is a diagnostic, not part of B4's figures: it records a
// DevTools trace of the run and adds, for the motion window only (between the
// page's `ov-motion-start` and `ov-motion-end` marks), each thread's busy time
// (top-level tasks) and the renderer main thread's time by event. Tracing
// costs time itself, so a traced run's frame intervals are not B4 figures.
//
// A run that fails (the browser exits, the page never reports, a DevTools
// call goes unanswered) is recorded in the output with its reason, with the
// page's text and a screenshot in `--failures DIR` when the page is still
// there, and is retried: each configuration collects `--runs` valid runs, in
// at most twice as many attempts (R-7.1). Before each launch the runner waits
// until no browser holds the DevTools port, so it never attaches to a
// previous run's browser.
//
// With `--trace on` the trace also carries V8's CPU samples
// (`disabled-by-default-v8.cpu_profiler`), summarised as self and inclusive
// time per function for the page's main thread in the motion window. Use an
// unminified build (`vite build --minify false`) for readable names.
//
// Node 22+ (built-in fetch and WebSocket); nothing to install.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { links, redeem } from "./session.mjs";

function args() {
  const out = {};
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) out[raw[i].replace(/^--/, "")] = raw[i + 1];
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A measured number, or "n/a" where the page had nothing to measure (JSON writes NaN as null). */
const ms = (x, digits = 1) => (typeof x === "number" ? x.toFixed(digits) : "n/a");

// ── The 10k-symbol repository ──────────────────────────────────────────

/**
 * A repository whose overview has about 10,000 symbols. `fixture_10k.rs`
 * builds a flat scene directly, which has no overview tree, so the overview's
 * 10k case has to be a repository the engine analyses. The engine keeps only
 * symbols with an architectural relationship (or on a call path to one), so
 * every function here makes an HTTP call: 120 TypeScript projects of 84
 * functions (10,080), each also calling the next function in its file, every
 * seventh calling into the next project, and 5 more projects with no
 * relationships at all (drawn hollow). 20 Python handlers are the targets.
 */
function synth10k(dir) {
  rmSync(dir, { recursive: true, force: true });
  const write = (rel, text) => {
    const path = join(dir, ...rel.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  const PROJECTS = 125;
  const FILES = 4;
  const FUNCTIONS = 21;
  const name = (p, f, k) => `f${p}_${f}_${k}`;
  const pad = (p) => String(p).padStart(3, "0");
  for (let p = 0; p < PROJECTS; p++) {
    const isolated = p >= PROJECTS - 5;
    write(`packages/p${pad(p)}/package.json`, "{}\n");
    for (let f = 0; f < FILES; f++) {
      const next = (p + 1) % PROJECTS;
      const lines = [];
      if (!isolated && next < PROJECTS - 5) {
        lines.push(`import { ${name(next, 0, 0)} } from '../../p${pad(next)}/src/m0';`, "");
      }
      for (let k = 0; k < FUNCTIONS; k++) {
        const body = [];
        if (!isolated && k + 1 < FUNCTIONS) body.push(`  ${name(p, f, k + 1)}();`);
        if (!isolated && next < PROJECTS - 5 && k % 7 === 3) body.push(`  ${name(next, 0, 0)}();`);
        if (!isolated) body.push(`  fetch('/api/items${(p * FUNCTIONS + k) % 20}/');`);
        body.push("  return 0;");
        lines.push(`export function ${name(p, f, k)}() {`, ...body, "}", "");
      }
      write(`packages/p${pad(p)}/src/m${f}.ts`, lines.join("\n"));
    }
  }
  write("services/api/pyproject.toml", "[project]\nname = 'api'\n");
  const routes = ["from fastapi import APIRouter", "", "router = APIRouter()", ""];
  for (let r = 0; r < 20; r++) {
    routes.push("", `@router.get('/api/items${r}/')`, `def items_${r}():`, "    return []", "");
  }
  write("services/api/api/views.py", routes.join("\n"));
  console.log(`wrote ${PROJECTS * FILES * FUNCTIONS} TypeScript functions (${(PROJECTS - 5) * FILES * FUNCTIONS} with relationships) under ${dir}`);
}

// ── The server ─────────────────────────────────────────────────────────

export async function startServer(exe, assets, repo) {
  const child = spawn(exe, ["--port", "0", "--assets", assets, repo], { stdio: ["pipe", "pipe", "inherit"] });
  const given = links(child);
  const first = await given.first();
  const address = { port: first.port, token: await redeem(first), link: async () => (await given.next()).code };
  const started = Date.now();
  for (;;) {
    const status = await (
      await fetch(`http://127.0.0.1:${address.port}/api/status`, { headers: { "X-Cartograph-Session": address.token } })
    ).json();
    if (status.phase === "ready") break;
    if (status.phase === "failed") throw new Error(`analysis failed: ${JSON.stringify(status.error)}`);
    await sleep(250);
  }
  return { child, ...address, analysisMs: Date.now() - started };
}

// ── The browser ────────────────────────────────────────────────────────

/**
 * A DevTools protocol session. A call rejects when the socket closes (the
 * browser went away) or after `timeoutMs` without an answer, so a run can
 * fail but never hang.
 */
export async function cdp(wsUrl, timeoutMs = 30000) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  let closed = false;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    } else if (message.method !== undefined) {
      for (const fn of listeners.get(message.method) ?? []) fn(message.params);
    }
  };
  ws.onclose = () => {
    closed = true;
    for (const { reject } of pending.values()) reject(new Error("the DevTools connection closed (the browser went away)"));
    pending.clear();
  };
  return {
    on: (method, fn) => listeners.set(method, [...(listeners.get(method) ?? []), fn]),
    send: (method, params = {}, timeout = timeoutMs) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("the DevTools connection closed (the browser went away)"));
          return;
        }
        id += 1;
        const callId = id;
        const timer = setTimeout(() => {
          if (pending.delete(callId)) reject(new Error(`no answer to ${method} in ${timeout} ms`));
        }, timeout);
        pending.set(callId, {
          resolve: (m) => (clearTimeout(timer), resolve(m)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        ws.send(JSON.stringify({ id: callId, method, params }));
      }),
    close: () => ws.close(),
  };
}

/** Waits until nothing answers on the DevTools port (a previous browser has gone). */
export async function portFree(port, ms = 60000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    } catch {
      return true;
    }
    await sleep(500);
  }
  return false;
}

const TRACE_CATEGORIES = [
  "toplevel",
  "devtools.timeline",
  "blink.user_timing",
  "gpu",
  "viz",
  "disabled-by-default-v8.cpu_profiler",
];

/** Busy time per thread, and the main thread's time by event, in the motion window. */
function summariseTrace(events, frames) {
  const processes = new Map();
  const threads = new Map();
  for (const e of events) {
    if (e.ph !== "M") continue;
    if (e.name === "process_name") processes.set(e.pid, e.args.name);
    if (e.name === "thread_name") threads.set(`${e.pid}:${e.tid}`, e.args.name);
  }
  const mark = (name) => events.find((e) => e.name === name && e.cat?.includes("blink.user_timing"));
  const start = mark("ov-motion-start");
  const end = mark("ov-motion-end");
  if (start === undefined || end === undefined) return { error: "motion marks not found in the trace" };
  const t0 = start.ts;
  const t1 = end.ts;
  const mainKey = `${start.pid}:${start.tid}`;
  const label = (key) =>
    `${processes.get(Number(key.split(":")[0])) ?? "?"}${key === mainKey ? " (the page)" : ""} / ${threads.get(key) ?? key}`;
  const overlap = (e) => Math.max(0, Math.min(e.ts + (e.dur ?? 0), t1) - Math.max(e.ts, t0));
  const gpuKey = [...threads.entries()].find(([, name]) => name === "CrGpuMain")?.[0];
  const busy = new Map();
  const main = new Map();
  const gpu = new Map();
  for (const e of events) {
    if (e.ph !== "X" || e.dur === undefined) continue;
    const o = overlap(e);
    if (o === 0) continue;
    const key = `${e.pid}:${e.tid}`;
    if (e.cat === "toplevel") {
      const list = busy.get(key) ?? [];
      list.push([Math.max(e.ts, t0), Math.min(e.ts + e.dur, t1)]);
      busy.set(key, list);
    }
    if (key === gpuKey) gpu.set(e.name, (gpu.get(e.name) ?? 0) + o);
    if (key === mainKey && e.cat?.includes("devtools.timeline")) main.set(e.name, (main.get(e.name) ?? 0) + o);
  }
  // Top-level events nest (RunTask inside RunTask), so a thread's busy time is
  // the union of their intervals, not their sum.
  const busyByName = new Map();
  const threadCount = new Map();
  for (const [key, list] of busy) {
    list.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let [from, to] = list[0];
    for (const [a, b] of list.slice(1)) {
      if (a > to) {
        total += to - from;
        [from, to] = [a, b];
      } else to = Math.max(to, b);
    }
    total += to - from;
    busyByName.set(label(key), (busyByName.get(label(key)) ?? 0) + total);
    threadCount.set(label(key), (threadCount.get(label(key)) ?? 0) + 1);
  }
  const perFrame = (us) => Math.round((us / 1000 / frames) * 100) / 100;
  const top = (map, n) =>
    Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, perFrame(v)]));
  return {
    windowMs: Math.round((t1 - t0) / 100) / 10,
    frames,
    note: "Wall time inside top-level tasks in the motion window, per frame (summed over threads of the same name). It includes time a task spends blocked (a GPU thread waiting on vsync or a present), so it is not CPU time. Threads run in parallel: rows do not add up to a frame interval. The by-event rows are inclusive and nest, so they do not add up either.",
    busyMsPerFrame: top(busyByName, 8),
    threadsPerName: Object.fromEntries([...threadCount.entries()].filter(([, n]) => n > 1)),
    mainThreadMsPerFrameByEvent: top(main, 8),
    gpuMainMsPerFrameByEvent: top(gpu, 12),
  };
}

async function runOnce(browser, url, debugPort, timeoutMs, trace = false, failures = undefined, label = "run", traceOut = undefined) {
  if (!(await portFree(debugPort))) throw new Error(`a browser still holds DevTools port ${debugPort}`);
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r7-bench-"));
  let exited = null;
  const child = spawn(
    browser,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${debugPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--window-position=0,0",
      "--window-size=1400,900",
      "--new-window",
      trace ? "about:blank" : url,
    ],
    { stdio: "ignore" },
  );
  child.on("exit", (code, signal) => {
    exited = `the browser process exited (code ${code}, signal ${signal})`;
  });
  try {
    let page = null;
    for (let i = 0; i < 100 && page === null; i++) {
      await sleep(200);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        page =
          targets.find((t) => t.type === "page" && (trace ? t.url === "about:blank" : t.url.includes("overview-lab.html"))) ??
          null;
      } catch {
        // Not listening yet.
      }
    }
    if (page === null) throw new Error("the browser did not open the page");
    const session = await cdp(page.webSocketDebuggerUrl);
    const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    const browserSession = await cdp(version.webSocketDebuggerUrl);
    const traceEvents = [];
    let traceDone = null;
    if (trace) {
      browserSession.on("Tracing.dataCollected", (params) => traceEvents.push(...params.value));
      traceDone = new Promise((resolve) => browserSession.on("Tracing.tracingComplete", resolve));
      await browserSession.send("Tracing.start", {
        traceConfig: {
          // `TRACE_EXTRA` (comma-separated): more categories, for a diagnostic run.
          includedCategories: [...TRACE_CATEGORIES, ...(process.env.TRACE_EXTRA ?? "").split(",").filter(Boolean)],
          recordMode: "recordContinuously",
        },
        transferMode: "ReportEvents",
      });
      await session.send("Page.navigate", { url });
    }
    // The window's state is part of the conditions: a minimised (hidden) page
    // draws nothing, and Windows gives the foreground window's threads
    // preference on a hybrid CPU. Bring it to the front, then sample the
    // page's visibility and focus and the window's state every second.
    await session.send("Page.bringToFront").catch(() => undefined);
    const window = await browserSession.send("Browser.getWindowForTarget", { targetId: page.id }).catch(() => null);
    const windowId = window?.result?.windowId;
    const conditions = { polls: 0, hidden: 0, unfocused: 0, minimized: 0, restored: 0 };
    const deadline = Date.now() + timeoutMs;
    let text = null;
    while (Date.now() < deadline && text === null) {
      await sleep(1000);
      const reply = await session.send("Runtime.evaluate", {
        expression:
          "JSON.stringify([document.getElementById('bench-result')?.textContent ?? null, document.visibilityState, document.hasFocus()])",
        returnByValue: true,
      });
      const [value, visibility, focus] = JSON.parse(reply.result?.result?.value ?? "[null,null,null]");
      text = value;
      conditions.polls += 1;
      if (visibility !== "visible") conditions.hidden += 1;
      if (focus !== true) conditions.unfocused += 1;
      if (windowId !== undefined && text === null) {
        const state = await browserSession.send("Browser.getWindowBounds", { windowId }).catch(() => null);
        if (state?.result?.bounds?.windowState === "minimized") {
          conditions.minimized += 1;
          // Restore it so the retry is not lost too; the run itself is invalid.
          await browserSession.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }).catch(() => undefined);
          conditions.restored += 1;
        }
      }
    }
    if (text === null && failures !== undefined) {
      // What the page showed when it gave up: its text and a screenshot.
      mkdirSync(failures, { recursive: true });
      const stamp = `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      try {
        const page = await session.send("Runtime.evaluate", {
          expression:
            "location.href + '\\nvisibility: ' + document.visibilityState + ', focus: ' + document.hasFocus() + '\\n' + document.body.innerText.slice(0, 4000)",
          returnByValue: true,
        });
        const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const target = targets.find((t) => t.type === "page");
        const win = target === undefined ? null : await browserSession.send("Browser.getWindowForTarget", { targetId: target.id });
        writeFileSync(join(failures, `${stamp}-window.json`), JSON.stringify(win?.result ?? null));
        writeFileSync(join(failures, `${stamp}-page.txt`), String(page.result?.result?.value ?? ""));
        const shot = await session.send("Page.captureScreenshot", { format: "png" });
        if (shot.result?.data) writeFileSync(join(failures, `${stamp}.png`), Buffer.from(shot.result.data, "base64"));
      } catch (e) {
        writeFileSync(join(failures, `${stamp}-error.txt`), `could not read the page: ${e}`);
      }
    }
    let traceSummary;
    if (trace) {
      await browserSession.send("Tracing.end");
      await traceDone;
    }
    await browserSession.send("Browser.close");
    session.close();
    browserSession.close();
    if (text === null) throw new Error(`timed out waiting for #bench-result (conditions ${JSON.stringify(conditions)})`);
    const result = JSON.parse(text);
    if (conditions.hidden > 0 || conditions.minimized > 0) {
      throw new Error(`the page was hidden or minimised during the run (conditions ${JSON.stringify(conditions)}); the run is not valid`);
    }
    if (trace && traceOut !== undefined) {
      mkdirSync(dirname(traceOut), { recursive: true });
      writeFileSync(traceOut, JSON.stringify(traceEvents));
    }
    if (trace) traceSummary = { ...summariseTrace(traceEvents, result.frames), profile: summariseProfile(traceEvents, result.frames) };
    return { ...result, conditions, browser: version.Browser, ...(trace ? { traced: true, trace: traceSummary } : {}) };
  } catch (e) {
    throw exited !== null ? new Error(`${exited}; ${e.message}`) : e;
  } finally {
    await sleep(1000);
    child.kill();
    // The browser's helper processes release the profile a little later.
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
  if (a.synth10k !== undefined) {
    synth10k(a.synth10k);
    return;
  }
  const runs = Number(a.runs ?? "3");
  const seconds = Number(a.seconds ?? "10");
  const which = (a.which ?? "start,initial,largest,all").split(",");
  const server = await startServer(a.serve, a.assets, a.repo);
  console.log(`analysed ${a.repo} in ${server.analysisMs} ms`);
  const results = { repository: a.repo, analysisMs: server.analysisMs, runs: [] };
  results.query = a.query ?? null;
  results.failed = [];
  try {
    for (const w of which) {
      let attempts = 0;
      for (let r = 0; r < runs; r++) {
        const extra =
          (a.overlays === "off" ? "&overlays=off" : "") +
          (a.layers !== undefined ? `&layers=${a.layers}` : "") +
          (a.query !== undefined ? `&${a.query}` : "");
        const url = `http://127.0.0.1:${server.port}/overview-lab.html?bench=${w}&seconds=${seconds}${extra}#link=${await server.link()}`;
        attempts += 1;
        let result;
        try {
          result = await runOnce(a.browser, url, 9340, (seconds + 240) * 1000, a.trace === "on", a.failures, `${w}-${r + 1}`, a["trace-out"]);
        } catch (e) {
          const failure = { which: w, run: r + 1, attempt: attempts, at: new Date().toISOString(), reason: String(e.message ?? e) };
          results.failed.push(failure);
          console.log(`${w} #${r + 1}: FAILED (attempt ${attempts}): ${failure.reason}`);
          if (a.out !== undefined) writeResults(a.out, results);
          if (attempts >= runs * 2) {
            console.log(`${w}: giving up after ${attempts} attempts`);
            break;
          }
          r -= 1;
          continue;
        }
        results.runs.push({ run: r + 1, attempt: attempts, ...result });
        const line = result.refused
          ? `${w} #${r + 1}: refused ${result.refused.status} ${result.refused.kind}`
          : result.error
            ? `${w} #${r + 1}: error ${result.error}`
            : w === "idle"
              ? `idle #${r + 1}: frame median ${ms(result.frameMs.median, 2)} ms p95 ${result.frameMs.p95.toFixed(2)} ms (no renderer)`
            : `${w} #${r + 1}: ${result.elements} elements, ${result.relationships} relationships, build ${ms(result.buildMs.median, 1)} ms, first frame ${ms(result.firstFrameMs, 1)} ms, expand ${ms(result.expandRebuildMs.median, 1)} ms, frame median ${ms(result.frameMs.median, 2)} ms p95 ${result.frameMs.p95.toFixed(2)} ms, overlay median ${ms(result.overlayMs.median, 2)} ms`;
        console.log(line);
        if (result.trace !== undefined) console.log(JSON.stringify(result.trace, null, 1));
        if (a.out !== undefined) writeResults(a.out, results);
        if (result.refused) break;
      }
    }
  } finally {
    server.child.kill();
  }
  if (a.out !== undefined) writeResults(a.out, results);
}

function summariseProfile(events, frames) {
  const mark = (name) => events.find((e) => e.name === name && e.cat?.includes("blink.user_timing"));
  const start = mark("ov-motion-start");
  const end = mark("ov-motion-end");
  if (start === undefined || end === undefined) return { error: "motion marks not found" };
  const [t0, t1] = [start.ts, end.ts];
  // Profile ids repeat across processes (each starts at 0x1): key by process too.
  const profiles = new Map(); // pid:id -> { pid, tid, time, nodes: Map, samples: [[node, ts]] }
  for (const e of events) {
    if (e.name === "Profile" && e.args?.data?.startTime !== undefined) {
      profiles.set(`${e.pid}:${e.id}`, { pid: e.pid, tid: e.tid, time: e.args.data.startTime, nodes: new Map(), samples: [] });
    }
  }
  for (const e of events) {
    if (e.name !== "ProfileChunk") continue;
    const p = profiles.get(`${e.pid}:${e.id}`);
    if (p === undefined) continue;
    const data = e.args.data;
    for (const n of data.cpuProfile?.nodes ?? []) p.nodes.set(n.id, n);
    const samples = data.cpuProfile?.samples ?? [];
    const deltas = data.timeDeltas ?? [];
    for (let i = 0; i < samples.length; i++) {
      p.time += deltas[i] ?? 0;
      p.samples.push([samples[i], p.time]);
    }
  }
  // The page's main thread: the profile on the thread that wrote the marks.
  const page = [...profiles.values()].find((p) => p.pid === start.pid && p.tid === start.tid);
  if (page === undefined) return { error: "no profile for the page's main thread" };
  const self = new Map();
  const inclusive = new Map();
  let sampled = 0;
  const nameOf = (n) => {
    const f = n.callFrame ?? {};
    const file = (f.url ?? "").split("/").pop();
    return f.functionName ? `${f.functionName}${file ? ` (${file})` : ""}` : `(${f.functionName || "anonymous"}${file ? ` ${file}:${f.lineNumber}` : ""})`;
  };
  for (let i = 0; i + 1 < page.samples.length; i++) {
    const [id, ts] = page.samples[i];
    if (ts < t0 || ts >= t1) continue;
    const dt = page.samples[i + 1][1] - ts;
    sampled += dt;
    let node = page.nodes.get(id);
    if (node === undefined) continue;
    self.set(nameOf(node), (self.get(nameOf(node)) ?? 0) + dt);
    const seen = new Set();
    while (node !== undefined) {
      const name = nameOf(node);
      if (!seen.has(name)) {
        inclusive.set(name, (inclusive.get(name) ?? 0) + dt);
        seen.add(name);
      }
      node = node.parent === undefined ? undefined : page.nodes.get(node.parent);
    }
  }
  const perFrame = (us) => Math.round((us / 1000 / frames) * 100) / 100;
  const top = (map, n) =>
    Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, perFrame(v)]));
  return {
    note: "V8 samples of the page's main thread in the motion window, ms per frame. Self: the function at the top of the stack. Inclusive: anywhere on the stack (counted once per sample). '(program)' and '(idle)' are V8's own buckets.",
    sampledMsPerFrame: perFrame(sampled),
    selfMsPerFrame: top(self, 25),
    inclusiveMsPerFrame: top(inclusive, 40),
  };
}

/** Writes the results, creating the directory. */
function writeResults(path, results) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(results, null, 2));
}

// Run only when executed, not when imported (overview_memory.mjs imports the helpers).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
