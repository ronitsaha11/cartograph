// Visual evidence for the overview renderer (R-7.1): screenshots of fixed
// views, for side-by-side comparison of drawing backends.
//
//   node overview_visual.mjs --serve PATH/cartograph-serve.exe --assets DIR --browser PATH/msedge.exe
//        --repo REPO --out DIR --cuts initial,largest --dprs 1,1.25,2
//        --variants "canvas:overview-lab.html:backend=canvas;webgl:overview-lab.html:backend=webgl"
//        [--cameras "fit;0.42,0.55,0.35"]
//
// For every variant, cut, camera and device-pixel ratio it opens
// `PAGE?cut=CUT&camera=X,Y,RATIO&QUERY` in a fresh browser at a 1400×900
// window, with the ratio emulated (`Emulation.setDeviceMetricsOverride`),
// waits until the harness marks the view drawn (`data-ready`), and saves a
// screenshot of the canvas area at device resolution as
// `CUT-CAMERA-dprD-VARIANT.png`. A page without the cut and camera
// parameters (R-7's harness) shows its initial cut, fitted; use `fit` and
// `initial` for it. `index.json` lists every file with the renderer's state.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cdp, portFree, sleep, startServer } from "./overview_bench.mjs";

function args() {
  const out = {};
  const raw = process.argv.slice(2);
  for (let i = 0; i < raw.length; i += 2) out[raw[i].replace(/^--/, "")] = raw[i + 1];
  return out;
}

async function shoot(browser, server, page, query, dpr, file) {
  // R-7's harness has no `data-ready`; its status line says when the cut is drawn.
  const legacy = page !== "overview-lab.html";
  const port = 9343;
  if (!(await portFree(port))) throw new Error(`a browser still holds DevTools port ${port}`);
  const profile = mkdtempSync(join(tmpdir(), "cartograph-r71-visual-"));
  const child = spawn(
    browser,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--window-position=0,0",
      "--window-size=1400,900",
      "--new-window",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    let target = null;
    for (let i = 0; i < 100 && target === null; i++) {
      await sleep(200);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = targets.find((t) => t.type === "page") ?? null;
      } catch {
        // Not listening yet.
      }
    }
    if (target === null) throw new Error("the browser did not open");
    const session = await cdp(target.webSocketDebuggerUrl, 120000);
    await session.send("Page.enable");
    await session.send("Page.bringToFront");
    await session.send("Emulation.setDeviceMetricsOverride", { width: 1384, height: 800, deviceScaleFactor: dpr, mobile: false });
    await session.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/${page}?${query}#link=${await server.link()}` });
    let state = null;
    for (let i = 0; i < 600 && state === null; i++) {
      await sleep(250);
      const reply = await session.send("Runtime.evaluate", {
        expression: `(() => {
          const c = document.querySelector('.ov-canvas');
          const r = window.__overview;
          const ready = ${legacy} ? !!(r?.scene() && document.querySelector('[role=status]')?.textContent?.includes(' elements ·')) : c?.getAttribute('data-ready') === 'true';
          if (!ready || !r) return null;
          const b = c.getBoundingClientRect();
          return JSON.stringify({ rect: { x: b.x, y: b.y, width: b.width, height: b.height }, camera: r.cameraState(),
            backend: typeof r.backend === 'function' ? r.backend() : 'canvas (R-7)', elements: r.scene().graph.order,
            relationships: r.scene().relationships.length, dpr: devicePixelRatio, status: document.querySelector('[role=status]')?.textContent });
        })()`,
        returnByValue: true,
      });
      const value = reply.result?.result?.value;
      if (typeof value === "string") state = JSON.parse(value);
    }
    if (state === null) throw new Error("the view was not drawn");
    await sleep(Number(process.env.SETTLE_MS ?? 500));
    const shot = await session.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
      clip: { ...state.rect, scale: 1 },
    });
    writeFileSync(file, Buffer.from(shot.result.data, "base64"));
    // Stale-layer check: a settled view must not change when Sigma re-renders
    // it. The page is redrawn (sigma.refresh, two frames) and captured again;
    // the second capture is kept beside the first for comparison.
    const refreshed = await session.send("Runtime.evaluate", {
      expression:
        "new Promise((done) => { window.__overview.renderer().refresh(); requestAnimationFrame(() => requestAnimationFrame(() => done(document.visibilityState + ' ' + document.hasFocus()))); })",
      awaitPromise: true,
      returnByValue: true,
    });
    state.afterRefresh = refreshed.result?.result?.value ?? null;
    const again = await session.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
      clip: { ...state.rect, scale: 1 },
    });
    writeFileSync(file.replace(/\.png$/, "-refreshed.png"), Buffer.from(again.result.data, "base64"));
    const failures = await session.send("Runtime.evaluate", {
      expression: "typeof window.__overview.backendFailures === 'function' ? JSON.stringify(window.__overview.backendFailures()) : '[]'",
      returnByValue: true,
    });
    state.backendFailures = JSON.parse(failures.result?.result?.value ?? "[]");
    session.close();
    return state;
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
  const variants = a.variants.split(";").map((v) => {
    const [label, page, query] = v.split(":");
    return { label, page, query: query ?? "" };
  });
  const cuts = (a.cuts ?? "initial").split(",");
  const dprs = (a.dprs ?? "1.25").split(",").map(Number);
  const cameras = (a.cameras ?? "fit").split(";");
  const server = await startServer(a.serve, a.assets, a.repo);
  console.log(`analysed ${a.repo} in ${server.analysisMs} ms`);
  const index = [];
  try {
    for (const cut of cuts) {
      for (const [ci, camera] of cameras.entries()) {
        for (const dpr of dprs) {
          for (const v of variants) {
            const query = [`cut=${cut}`, camera === "fit" ? "" : `camera=${camera}`, v.query].filter(Boolean).join("&");
            for (let k = 1; k <= Number(a.repeat ?? 1); k++) {
            const suffix = Number(a.repeat ?? 1) > 1 ? `-r${k}` : "";
            const file = join(a.out, `${cut}-cam${ci}-dpr${dpr}-${v.label}${suffix}.png`);
            const state = await shoot(a.browser, server, v.page, query, dpr, file);
            index.push({ file, variant: v.label, page: v.page, query, cut, camera, dpr, state });
            console.log(`${file}: ${state.elements} elements, ${state.relationships} relationships, ${JSON.stringify(state.backend)}, dpr ${state.dpr}`);
            writeFileSync(join(a.out, "index.json"), JSON.stringify(index, null, 2));
            }
          }
        }
      }
    }
  } finally {
    server.child.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
