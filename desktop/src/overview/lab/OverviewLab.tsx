/**
 * The overview renderer's development harness and B4 benchmark (R-7).
 *
 * **Not the R-8 Architecture experience.** It exists to show the renderer's
 * semantics on real analyses and to measure it. It has its own entry
 * (`overview-lab.html`, built by `vite.overview-lab.config.ts` into
 * `dist-overview-lab/`); neither the browser explorer's bundle nor the
 * desktop's includes it.
 *
 * Served by `cartograph-serve --assets desktop/dist-overview-lab` and opened
 * at `/overview-lab.html#link=…`.
 *
 * Interactive: click a collapsed group to expand it, an expanded group to
 * collapse it; Fit, Collapse all, the test filter and Locate are buttons.
 * Hover shows the readout beside (never over) the canvas.
 *
 * `?bench=start|initial|largest|all[&seconds=N]` runs B4 instead (see
 * `runBenchmark`) and writes one JSON line to `#bench-result` and the console.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { Api, ApiError, sessionToken } from "../../browser/api";
import { buildOverview, TreeIndex } from "../build";
import type { CutChange } from "../camera";
import { OverviewClient, type CutSelection } from "../client";
import type { Hit } from "../draw";
import { THICKNESS_LEGEND, type EndpointNames } from "../presentation";
import { GroupReadout, HiddenSummary, RelationshipReadout, SymbolReadout } from "../Readout";
import { SHADERS } from "../overlayGL";
import { OverviewRenderer, type OverlayBackend, type OverlayLayer } from "../renderer";
import type { CutResult, OverviewTree, TestFilter } from "../types";
import { installMemoryBench } from "./memory";
import { collapse, expand, largestWithin, shapeOf } from "./select";

interface Loaded {
  tree: OverviewTree;
  index: TreeIndex;
  labels: Map<number, string>;
  client: OverviewClient;
}

async function load(setStatus: (s: string) => void): Promise<Loaded> {
  const token = sessionToken();
  if (token === null) {
    throw new Error("No session. Open a new link from cartograph-serve, with overview-lab.html before #link=.");
  }
  const api = new Api(token);
  setStatus("Waiting for the analysis…");
  let status = await api.status();
  while (status.phase !== "ready") {
    if (status.phase === "failed" || status.phase === "idle") {
      throw new Error(`The analysis is ${status.phase}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    status = await api.status();
  }
  const analysis = status.analysis ?? 0;
  setStatus("Loading the overview…");
  const client = new OverviewClient(token);
  const tree = await client.tree(analysis);
  // Labels only: the flat scene's coordinates are never used here.
  const payload = await api.analysis();
  const labels = new Map(payload.scene.nodes.map((n) => [n.id, n.label]));
  return { tree, index: new TreeIndex(tree), labels, client };
}

export default function OverviewLab() {
  const params = new URLSearchParams(window.location.search);
  const bench = params.get("bench");
  if (bench === "memory") return <Memory />;
  return bench === null ? <Interactive /> : <Bench which={bench} seconds={Number(params.get("seconds") ?? "10")} />;
}

/** B6: installs the steps `overview_memory.mjs` drives (see `memory.ts`). */
function Memory() {
  const container = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (container.current === null) return;
    installMemoryBench(container.current, () => load(() => undefined), backendParam());
  }, []);
  return (
    <div className="ov-lab">
      <header className="ov-lab-bar">
        <strong>B6: overview renderer memory</strong>
      </header>
      <main className="ov-lab-main">
        <div ref={container} className="ov-canvas" />
      </main>
    </div>
  );
}

// ── Interactive ────────────────────────────────────────────────────────

function Interactive() {
  const container = useRef<HTMLDivElement | null>(null);
  const renderer = useRef<OverviewRenderer | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [status, setStatus] = useState("Starting…");
  const [cut, setCut] = useState<CutResult | null>(null);
  const [expanded, setExpanded] = useState<number[]>([]);
  const [tests, setTests] = useState<TestFilter>("include");
  const [hover, setHover] = useState<Hit | null>(null);
  const [selected, setSelected] = useState<Hit | null>(null);
  const [locate, setLocate] = useState("");
  const state = useRef({ expanded, tests });
  state.current = { expanded, tests };

  useEffect(() => {
    load(setStatus).then(setLoaded, (e: unknown) => setStatus(String(e instanceof Error ? e.message : e)));
  }, []);

  const show = useCallback(
    async (next: number[], filter: TestFilter, change: CutChange) => {
      if (loaded === null || renderer.current === null) return;
      try {
        const result = await loaded.client.cut(loaded.tree, { expanded: next }, filter);
        const scene = renderer.current.setCut(result, change);
        setExpanded(next);
        setTests(filter);
        setCut(result);
        setStatus(
          `${result.elements.length} elements · ${scene.relationships.length} relationships drawn · ${result.hiddenRelationships.length} hidden by the test filter · camera ${change === "enter" || change === "collapse-all" ? "fitted" : "unchanged"} (${change})`,
        );
      } catch (e) {
        setStatus(e instanceof ApiError ? `Refused: ${e.kind}: ${e.message}` : String(e));
      }
    },
    [loaded],
  );

  useEffect(() => {
    if (loaded === null || container.current === null) return;
    const shape = shapeOf(loaded.tree);
    const instance = new OverviewRenderer(container.current, loaded.index, {
      overlayBackend: backendParam(),
      badgeAtlas: badgesParam(),
      symbolLabel: (id) => loaded.labels.get(id),
      onHover: setHover,
      onSelect: (hit) => {
        setSelected(hit);
        if (hit?.type !== "group") return;
        const { group } = hit.disc;
        const reveals = (shape.children[group.index]?.length ?? 0) + (shape.symbols[group.index] ?? 0) > 0;
        if (hit.disc.role === "collapsed" && reveals) {
          void show(expand(shape, state.current.expanded, group.index), state.current.tests, "expand");
        } else if (hit.disc.role === "container" && group.parent !== null) {
          void show(collapse(shape, state.current.expanded, group.index), state.current.tests, "collapse");
        }
      },
    });
    renderer.current = instance;
    (window as unknown as { __overview?: OverviewRenderer }).__overview = instance;
    // The production shaders, for compiling them in the browser's console (R-7.1 diagnosis).
    (window as unknown as { __overlayShaders?: typeof SHADERS }).__overlayShaders = SHADERS;
    // `?cut=start|initial|largest` and `?camera=x,y,ratio`: a fixed view, for
    // visual comparison and screenshots (R-7.1). `data-ready` is set on the
    // canvas once that view has been drawn.
    const params = new URLSearchParams(window.location.search);
    const which = params.get("cut");
    const first =
      which === "start"
        ? []
        : which === "largest"
          ? largestWithin(loaded.tree, loaded.tree.limits.maxCutElements).expanded
          : loaded.tree.initialCut.expanded;
    void show(first, "include", "enter").then(() => {
      const camera = params.get("camera")?.split(",").map(Number);
      if (camera !== undefined && camera.length === 3 && camera.every(Number.isFinite)) {
        const [x, y, ratio] = camera as [number, number, number];
        instance.renderer().getCamera().setState({ x, y, ratio, angle: 0 });
      }
      requestAnimationFrame(() =>
        requestAnimationFrame(() => container.current?.setAttribute("data-ready", "true")),
      );
    });
    return () => {
      instance.kill();
      renderer.current = null;
    };
  }, [loaded, show]);

  const names: EndpointNames | null =
    loaded === null ? null : { group: (id) => loaded.index.groups.get(id), symbol: (id) => loaded.labels.get(id) };
  const readout = (hit: Hit | null) => {
    if (hit === null || names === null || loaded === null || cut === null) return null;
    if (hit.type === "relationship") {
      // The filter of the scene on screen, which is the one the relationship came from.
      const tests = renderer.current?.scene()?.tests ?? cut.tests;
      return <RelationshipReadout view={hit.view} tests={tests} calibrated={loaded.tree.calibrated} names={names} />;
    }
    if (hit.type === "group") return <GroupReadout disc={hit.disc} />;
    const node = loaded.index.nodes.get(hit.nodeId);
    return node === undefined ? null : <SymbolReadout node={node} label={loaded.labels.get(hit.nodeId) ?? `#${hit.nodeId}`} />;
  };

  return (
    <div className="ov-lab">
      <header className="ov-lab-bar">
        <strong>Overview renderer harness (R-7, not the R-8 view)</strong>
        <button type="button" onClick={() => renderer.current?.fit()}>
          Fit
        </button>
        <button type="button" onClick={() => void show([], tests, "collapse-all")}>
          Collapse all
        </button>
        <button type="button" onClick={() => void show(expanded, tests === "include" ? "exclude" : "include", "test-filter")}>
          Tests: {tests === "include" ? "included" : "excluded"}
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const target = locate.startsWith("#")
              ? ({ type: "symbol", id: Number(locate.slice(1)) } as const)
              : ({ type: "group", id: locate } as const);
            setStatus(renderer.current?.locate(target) === true ? `Located ${locate}` : `Cannot locate ${locate}`);
          }}
        >
          <input value={locate} onChange={(e) => setLocate(e.target.value)} placeholder="/group/path or #NodeId" aria-label="Locate" />
          <button type="submit">Locate</button>
        </form>
      </header>
      <main className="ov-lab-main">
        <div ref={container} className="ov-canvas" data-testid="overview-canvas" />
        <aside className="ov-lab-side">
          <p className="ov-status" role="status">
            {status}
          </p>
          <p className="ov-note">{THICKNESS_LEGEND}</p>
          {cut !== null && names !== null && <HiddenSummary hidden={cut.hiddenRelationships} tests={cut.tests} names={names} />}
          <h2>Hover</h2>
          {readout(hover)}
          <h2>Selected</h2>
          {readout(selected)}
        </aside>
      </main>
    </div>
  );
}

// ── B4 ─────────────────────────────────────────────────────────────────

const WARMUP_FRAMES = 30;
const BUDGET_MS = 1000 / 60;
const REBUILD_ROUNDS = 10;

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? Number.NaN;
}

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: values.length,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? Number.NaN,
    mean: values.reduce((a, b) => a + b, 0) / (values.length || 1),
  };
}

/** `?backend=webgl|webgl-relationships|canvas|canvas-cpu`: which overlay backend (R-7.1 comparison). */
/** `?badges=direct`: count badges drawn directly, not from the atlas (R-7.1 comparison). */
function badgesParam(): boolean | undefined {
  return new URLSearchParams(window.location.search).get("badges") === "direct" ? false : undefined;
}

function backendParam(): OverlayBackend | undefined {
  const value = new URLSearchParams(window.location.search).get("backend");
  return value === "webgl" || value === "webgl-relationships" || value === "canvas" || value === "canvas-cpu"
    ? value
    : undefined;
}

const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

/**
 * B4 (Task 13 §10), following `Benchmark.tsx`: build, init, first frame and
 * sustained camera motion with a 30-frame warm-up, plus the rebuild time of
 * a cut change ("per expansion"). The renderer and data path are the ones the
 * view uses; the fetch is timed separately and excluded from the rest.
 */
async function runBenchmark(which: string, seconds: number, element: HTMLElement, setStatus: (s: string) => void) {
  if (which === "idle") {
    // The control: the same loop with nothing to render, so the frame
    // interval it reports is the browser's own cadence on this display.
    const intervals: number[] = [];
    let frame = 0;
    let previous = performance.now();
    const started = performance.now();
    await new Promise<void>((resolve) => {
      const step = () => {
        const now = performance.now();
        frame += 1;
        if (frame > WARMUP_FRAMES) intervals.push(now - previous);
        previous = now;
        if (now - started < seconds * 1000) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    const frames = summary(intervals);
    return { which, frames: intervals.length, frameMs: frames, medianFps: 1000 / frames.median, environment: navigator.userAgent };
  }
  const loaded = await load(setStatus);
  const { tree, index, client } = loaded;
  const treeBytes = new Blob([JSON.stringify(tree)]).size;

  let selection: CutSelection;
  let predicted: number | null = null;
  if (which === "start") selection = { expanded: [] };
  else if (which === "initial") selection = { expanded: tree.initialCut.expanded };
  else if (which === "largest") {
    const best = largestWithin(tree, tree.limits.maxCutElements);
    selection = { expanded: best.expanded };
    predicted = best.elements;
  } else selection = { expandAll: true };

  setStatus(`Fetching the ${which} cut…`);
  let cut: CutResult;
  const fetchStart = performance.now();
  try {
    cut = await client.cut(tree, selection, "include");
  } catch (e) {
    if (e instanceof ApiError) {
      return { which, refused: { status: e.status, kind: e.kind, message: e.message }, groups: tree.groups.length, nodes: tree.nodes.length };
    }
    throw e;
  }
  const fetchMs = performance.now() - fetchStart;
  const start = await client.cut(tree, { expanded: [] }, "include");

  // Build, on its own.
  const builds: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    buildOverview(index, cut, { symbolLabel: (id) => loaded.labels.get(id) });
    builds.push(performance.now() - t);
  }

  // Init: Sigma and the overlay layers.
  element.innerHTML = "";
  const draws: number[] = [];
  let resolveDraw: (() => void) | null = null;
  const initStart = performance.now();
  const query = new URLSearchParams(window.location.search);
  const overlays = query.get("overlays") !== "off";
  // `?layers=discs,annotations`: a measurement-only subset (attribution).
  const layers = query.get("layers")?.split(",") as OverlayLayer[] | undefined;
  const renderer = new OverviewRenderer(element, index, {
    overlayBackend: backendParam(),
    badgeAtlas: badgesParam(),
    cameraDuration: 0,
    drawOverlays: overlays,
    layers,
    symbolLabel: (id) => loaded.labels.get(id),
    onDraw: (stats) => {
      draws.push(stats.overlayMs);
      resolveDraw?.();
      resolveDraw = null;
    },
  });
  const initMs = performance.now() - initStart;

  const untilDrawn = (run: () => void) =>
    new Promise<number>((resolve) => {
      const t = performance.now();
      resolveDraw = () => resolve(performance.now() - t);
      run();
    });

  // First frame: from showing the cut to the first completed draw (with the
  // overlays off, to Sigma's first render).
  const sigma = renderer.renderer();
  if (!overlays) sigma.on("afterRender", () => { resolveDraw?.(); resolveDraw = null; });
  const firstFrameMs = await untilDrawn(() => renderer.setCut(cut, "enter"));
  const scene = renderer.scene();
  await nextFrame();

  // Rebuild per cut change: start set → target ("expand") and back ("collapse").
  const expandMs: number[] = [];
  const collapseMs: number[] = [];
  for (let i = 0; i < REBUILD_ROUNDS; i++) {
    collapseMs.push(await untilDrawn(() => renderer.setCut(start, "collapse")));
    await nextFrame();
    expandMs.push(await untilDrawn(() => renderer.setCut(cut, "expand")));
    await nextFrame();
  }
  renderer.fit();
  await nextFrame();

  // Sustained motion: the camera moves every frame, as in Benchmark.tsx.
  setStatus(`Measuring for ${seconds} s of continuous motion…`);
  draws.length = 0;
  const camera = sigma.getCamera();
  const intervals: number[] = [];
  let frame = 0;
  let previous = performance.now();
  const started = performance.now();
  // For a DevTools trace (overview_bench.mjs --trace): the motion window.
  performance.mark("ov-motion-start");
  await new Promise<void>((resolve) => {
    const step = () => {
      const now = performance.now();
      const delta = now - previous;
      previous = now;
      frame += 1;
      if (frame > WARMUP_FRAMES) intervals.push(delta);
      const t = (now - started) / 1000;
      camera.setState({
        x: 0.5 + Math.cos(t * 0.7) * 0.18,
        y: 0.5 + Math.sin(t * 0.9) * 0.18,
        ratio: 1.25 + Math.sin(t * 0.5) * 0.6,
        angle: 0,
      });
      if (now - started < seconds * 1000) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
  performance.mark("ov-motion-end");
  const durationMs = performance.now() - started;
  const frames = summary(intervals);
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  const result = {
    which,
    overlays,
    layers: layers ?? null,
    backendRequested: backendParam() ?? "default",
    badgeAtlas: renderer.badgeAtlasUsage(),
    backend: renderer.backend(),
    analysis: tree.analysis,
    groups: tree.groups.length,
    nodes: tree.nodes.length,
    treeBytes,
    cutBytes: new Blob([JSON.stringify(cut)]).size,
    predictedElements: predicted,
    elements: cut.elements.length,
    symbolElements: cut.elements.filter((e) => e.type === "symbol").length,
    groupElements: cut.elements.filter((e) => e.type === "group").length,
    discs: scene?.discs.length ?? 0,
    relationships: scene?.relationships.length ?? 0,
    direct: scene?.relationships.filter((r) => r.edge.direct).length ?? 0,
    hidden: cut.hiddenRelationships.length,
    skipped: scene?.diagnostics.skippedElements ?? 0,
    fetchMs,
    buildMs: summary(builds),
    initMs,
    firstFrameMs,
    expandRebuildMs: summary(expandMs),
    collapseRebuildMs: summary(collapseMs),
    frames: intervals.length,
    durationMs,
    frameMs: frames,
    medianFps: 1000 / frames.median,
    minFps: 1000 / frames.max,
    framesOverBudget: intervals.filter((d) => d > BUDGET_MS).length,
    overlayMs: summary(draws),
    memoryMb: memory === undefined ? null : Math.round((memory.usedJSHeapSize / 1024 / 1024) * 10) / 10,
    viewport: { width: element.clientWidth, height: element.clientHeight, devicePixelRatio: window.devicePixelRatio },
    hardwareConcurrency: navigator.hardwareConcurrency,
    environment: navigator.userAgent,
  };
  renderer.kill();
  return result;
}

function Bench(props: { which: string; seconds: number }) {
  const container = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState("Starting…");
  const [result, setResult] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current || container.current === null) return;
    started.current = true;
    runBenchmark(props.which, props.seconds, container.current, setStatus).then(
      (r) => {
        const json = JSON.stringify(r);
        console.log(`CARTOGRAPH_OVERVIEW_BENCHMARK ${json}`);
        setResult(json);
        setStatus("Complete.");
      },
      (e: unknown) => {
        const json = JSON.stringify({ which: props.which, error: String(e instanceof Error ? e.message : e) });
        setResult(json);
        setStatus("Failed.");
      },
    );
  }, [props.which, props.seconds]);

  return (
    <div className="ov-lab">
      <header className="ov-lab-bar">
        <strong>B4: overview renderer ({props.which})</strong>
        <span role="status">{status}</span>
      </header>
      <main className="ov-lab-main">
        <div ref={container} className="ov-canvas" />
      </main>
      {result !== null && <pre id="bench-result">{result}</pre>}
    </div>
  );
}
