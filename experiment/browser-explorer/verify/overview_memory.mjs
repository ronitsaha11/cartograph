// B6 for the overview renderer (R-7.1): memory growth over repeated use.
//
//   node overview_memory.mjs --serve PATH/cartograph-serve.exe --assets DIR --browser PATH/msedge.exe
//        --repo REPO [--query "backend=webgl"] [--blocks 3] [--cycles 20] [--recreate 10]
//        [--snapshots on] [--out results.json]
//
// Opens `/overview-lab.html?bench=memory` (lab/memory.ts) in a fresh browser
// and drives its steps over the DevTools protocol. After every step it
// records:
//
// - the JS heap *before* garbage collection (`Runtime.getHeapUsage`): what
//   the step left allocated, temporary garbage included;
// - the JS heap *after* two forced collections (`HeapProfiler.collectGarbage`):
//   what is retained;
// - DOM counters (`Memory.getDOMCounters`): documents, nodes and JS event
//   listeners, so detached canvases or listeners that outlive a renderer show;
// - private memory of the renderer and GPU processes (Windows, via
//   `Get-Process`): canvas backing stores and WebGL buffers live in the GPU
//   process, outside the JS heap;
// - with `--snapshots on`, a heap snapshot after the recreation blocks and
//   after the final teardown, counted by constructor for the renderer's
//   objects, with detached DOM nodes counted separately.
//
// Expansion/collapse and teardown/recreation are run in `--blocks` repeated
// blocks so a trend can be told from one reading. Console warnings (such as
// Chromium's "Too many active WebGL contexts") are collected.

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cdp, portFree, sleep, startServer } from "./overview_bench.mjs";

function args() {
  const out = {};
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) out[raw[i].replace(/^--/, "")] = raw[i + 1];
  return out;
}

/** Private bytes of the given process ids, in MB (Windows). */
function privateMb(ids) {
  if (ids.length === 0) return {};
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64)" }`,
      ],
      { encoding: "utf8" },
    );
    return Object.fromEntries(
      out
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [id, bytes] = line.trim().split(" ");
          return [id, Math.round((Number(bytes) / 1048576) * 10) / 10];
        }),
    );
  } catch {
    return {};
  }
}

/** Counts a heap snapshot's objects by constructor, for the names that matter here. */
function countSnapshot(json) {
  const snapshot = JSON.parse(json);
  const fields = snapshot.snapshot.meta.node_fields;
  const types = snapshot.snapshot.meta.node_types[0];
  const width = fields.length;
  const at = (name) => fields.indexOf(name);
  const [iType, iName, iSize, iDetached] = [at("type"), at("name"), at("self_size"), at("detachedness")];
  const strings = snapshot.strings;
  const nodes = snapshot.nodes;
  const wanted = [
    "OverviewRenderer",
    "OverlayGL",
    "TextCache",
    "Sigma",
    "Graph",
    "WebGL2RenderingContext",
    "WebGLRenderingContext",
    "CanvasRenderingContext2D",
    "HTMLCanvasElement",
    "WebGLBuffer",
    "WebGLProgram",
  ];
  const counts = Object.fromEntries(wanted.map((n) => [n, 0]));
  let detached = 0;
  const detachedByName = {};
  let totalSize = 0;
  for (let i = 0; i < nodes.length; i += width) {
    const type = types[nodes[i + iType]];
    const name = strings[nodes[i + iName]];
    totalSize += nodes[i + iSize];
    if ((type === "object" || type === "native") && name in counts) counts[name] += 1;
    if (iDetached >= 0 && nodes[i + iDetached] === 2) {
      detached += 1;
      detachedByName[name] = (detachedByName[name] ?? 0) + 1;
    }
  }
  const topDetached = Object.fromEntries(
    Object.entries(detachedByName)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10),
  );
  return { counts, detachedNodes: detached, topDetached, selfSizeMb: Math.round((totalSize / 1048576) * 10) / 10 };
}

async function main() {
  const a = args();
  const blocks = Number(a.blocks ?? "3");
  const cycles = Number(a.cycles ?? "20");
  const recreate = Number(a.recreate ?? "10");
  const server = await startServer(a.serve, a.assets, a.repo);
  console.log(`analysed ${a.repo} in ${server.analysisMs} ms`);
  const port = 9342;
  if (!(await portFree(port))) throw new Error(`a browser still holds DevTools port ${port}`);
  const url = `http://127.0.0.1:${server.port}/overview-lab.html?bench=memory${a.query ? `&${a.query}` : ""}#link=${await server.link()}`;
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r71-b6-"));
  const child = spawn(
    a.browser,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--window-position=0,0",
      "--window-size=1400,900",
      "--new-window",
      url,
    ],
    { stdio: "ignore" },
  );
  const results = { repository: a.repo, query: a.query ?? null, analysisMs: server.analysisMs, steps: [], console: [] };
  try {
    let page = null;
    for (let i = 0; i < 100 && page === null; i++) {
      await sleep(200);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        page = targets.find((t) => t.type === "page" && t.url.includes("bench=memory")) ?? null;
      } catch {
        // Not listening yet.
      }
    }
    if (page === null) throw new Error("the browser did not open the page");
    const session = await cdp(page.webSocketDebuggerUrl, 600000);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const browserSession = await cdp(version.webSocketDebuggerUrl);
    results.browser = version.Browser;
    session.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "warning" || p.type === "error") {
        results.console.push({ type: p.type, text: p.args.map((x) => x.value ?? x.description ?? "").join(" ") });
      }
    });
    session.on("Log.entryAdded", (p) => {
      if (p.entry.level === "warning" || p.entry.level === "error") {
        results.console.push({ type: p.entry.level, source: p.entry.source, text: p.entry.text });
      }
    });
    await session.send("Runtime.enable");
    await session.send("Log.enable");
    await session.send("HeapProfiler.enable");
    for (let i = 0; i < 100; i++) {
      const ready = await session.send("Runtime.evaluate", { expression: "typeof window.__b6", returnByValue: true });
      if (ready.result?.result?.value === "object") break;
      await sleep(200);
    }

    const snapshot = async () => {
      const chunks = [];
      const listener = (p) => chunks.push(p.chunk);
      session.on("HeapProfiler.addHeapSnapshotChunk", listener);
      await session.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false, captureNumericValue: false }, 600000);
      return countSnapshot(chunks.join(""));
    };

    const step = async (label, expression, withSnapshot = false) => {
      const t = Date.now();
      const reply = await session.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, 600000);
      if (reply.result?.exceptionDetails) {
        throw new Error(`${label}: ${reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails.text}`);
      }
      const ms = Date.now() - t;
      const before = (await session.send("Runtime.getHeapUsage")).result;
      await session.send("HeapProfiler.collectGarbage");
      await session.send("HeapProfiler.collectGarbage");
      const after = (await session.send("Runtime.getHeapUsage")).result;
      const dom = (await session.send("Memory.getDOMCounters")).result;
      const processes = (await browserSession.send("SystemInfo.getProcessInfo")).result?.processInfo ?? [];
      const ids = processes.filter((p) => p.type === "renderer" || p.type === "GPU").map((p) => p.id);
      const memory = privateMb(ids);
      const proc = processes
        .filter((p) => p.type === "renderer" || p.type === "GPU")
        .map((p) => ({ type: p.type, id: p.id, privateMb: memory[String(p.id)] ?? null }));
      const record = {
        step: label,
        ms,
        page: reply.result?.result?.value ?? null,
        heapBeforeGcMb: Math.round((before.usedSize / 1048576) * 100) / 100,
        heapAfterGcMb: Math.round((after.usedSize / 1048576) * 100) / 100,
        dom,
        processes: proc,
        ...(withSnapshot && a.snapshots === "on" ? { snapshot: await snapshot() } : {}),
      };
      results.steps.push(record);
      console.log(
        `${label.padEnd(22)} heap ${record.heapBeforeGcMb.toFixed(2)} -> ${record.heapAfterGcMb.toFixed(2)} MB after GC, ` +
          `nodes ${dom.nodes}, listeners ${dom.jsEventListeners}, canvases ${record.page?.canvases ?? "?"}, ` +
          proc.map((p) => `${p.type} ${p.privateMb} MB`).join(", ") +
          (record.snapshot ? `, snapshot ${JSON.stringify(record.snapshot.counts)} detached ${record.snapshot.detachedNodes}` : ""),
      );
      if (a.out !== undefined) writeFileSync(a.out, JSON.stringify(results, null, 2));
    };

    await step("loaded (no renderer)", "Promise.resolve({ canvases: document.querySelectorAll('canvas').length })");
    await step("prepare", "window.__b6.prepare()");
    await step("create", "window.__b6.create()");
    await step("motion 600", "window.__b6.motion(600)");
    for (let b = 1; b <= blocks; b++) await step(`cycles ${cycles} #${b}`, `window.__b6.cycles(${cycles})`);
    for (let b = 1; b <= blocks; b++) {
      await step(`recreate ${recreate} #${b}`, `window.__b6.recreate(${recreate})`, b === blocks);
    }
    await step("motion 600 again", "window.__b6.motion(600)");
    await step("small initial cut", "window.__b6.small()");
    await step("kill", "window.__b6.kill()", true);
    await browserSession.send("Browser.close").catch(() => undefined);
    session.close();
    browserSession.close();
  } finally {
    await sleep(1000);
    child.kill();
    server.child.kill();
    for (let i = 0; i < 20; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
  }
  if (a.out !== undefined) writeFileSync(a.out, JSON.stringify(results, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
