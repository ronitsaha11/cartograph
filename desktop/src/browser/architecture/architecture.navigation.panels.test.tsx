/**
 * R-9 panels, rendered to static markup from a controller holding real
 * `cartograph-serve` answers: the search list, the TRACE/BLAST panel and
 * group figures, the inspector's actions, and Gaps and Diagnostics filtered
 * to one group. No browser: what is checked is what the reader is told.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { RequestDecision } from "../api";
import DiagnosticsView from "../DiagnosticsView";
import GapsView from "../GapsView";
import ArchitectureInspector from "./ArchitectureInspector";
import { GroupListLinks, groupGapCounts, QueryPanel, ScopeBanner } from "./ArchitectureQuery";
import { ArchitectureSearchList, architectureResults, firstResult, targetOf } from "./ArchitectureSearch";
import { ArchitectureController } from "./controller";
import { endpointNames, requestFigures, TreeModel } from "./model";
import { decisionsIn, diagnosticsIn, NodeIndex, whereIn } from "./navigation";
import { EVIDENCE, EXPLORER, FakeClient, flush, idx, ManualTimers, QUERIES, realCut, REPORT, TREE } from "./testFixtures";

const MODEL = new TreeModel(TREE);
const NODES = new NodeIndex(MODEL);
const SCENE = EXPLORER.scene.nodes;
const LABELS = new Map(SCENE.map((n) => [n.id, n.label]));
const symbolLabel = (id: number) => LABELS.get(id);
const names = endpointNames(MODEL, symbolLabel);
const noop = () => undefined;
const count = (html: string, needle: string) => html.split(needle).length - 1;

async function at(name: "start" | "mixed" | "files" = "start") {
  const client = new FakeClient();
  const timers = new ManualTimers();
  const controller = new ArchitectureController({ analysis: TREE.analysis, client, setTimer: timers.set, clearTimer: timers.clear });
  controller.enter();
  const cut = realCut(name, "exclude");
  client.last("tree").resolve({ ...TREE, initialCut: { ...TREE.initialCut, expanded: cut.expanded } });
  await flush();
  client.last("cut").resolve(cut);
  await flush();
  return { client, controller };
}

const panel = (controller: ArchitectureController) =>
  renderToStaticMarkup(<QueryPanel controller={controller} state={controller.getState()} names={names} onOpenFull={noop} />);
const inspector = (controller: ArchitectureController, extra: { gaps?: boolean } = {}) =>
  renderToStaticMarkup(
    <ArchitectureInspector
      controller={controller}
      symbolLabel={symbolLabel}
      canPreview={() => true}
      onSource={noop}
      onOpenGaps={extra.gaps === false ? undefined : noop}
      onOpenDiagnostics={extra.gaps === false ? undefined : noop}
    />,
  );

// ── The search box ─────────────────────────────────────────────────────

describe("the search box in Architecture", () => {
  it("lists parts with their kind and file line, and groups with their path and parent", async () => {
    const { controller } = await at();
    const results = architectureResults(TREE.analysis, SCENE, controller.getState(), "order");
    expect(results).not.toBeNull();
    if (results === null) return;
    const where = (id: number) => {
      const n = REPORT.nodes.find((x) => x.id === id);
      return n === undefined ? undefined : { file: n.file ?? undefined, line: n.line ?? undefined };
    };
    const html = renderToStaticMarkup(<ArchitectureSearchList results={results} onPick={noop} where={where} />);
    expect(count(html, 'data-result="symbol"')).toBe(results.symbols.length);
    expect(html).toContain('data-node="12"');
    // The file and its line are one text (R-10.1 splits them so the line is never cut off).
    expect(html.replace(/<[^>]+>/g, "")).toMatch(/services\/orders\/orders\/models\.py:\d+/);
    expect(html).toMatch(/<span class="bx-arch-search-line">:\d+/);
    expect(count(html, 'data-result="group"')).toBe(Math.min(results.groups.length, 8));
    expect(html).toContain('data-group="/services/orders"');
    expect(html).toMatch(/groups? and 7 parts/);
    // Parts first for a name, groups first for a path.
    expect(html.indexOf('data-result="symbol"')).toBeLessThan(html.indexOf('data-result="group"'));
    const byPath = architectureResults(TREE.analysis, SCENE, controller.getState(), "web/shop");
    expect(byPath?.groupsFirst).toBe(true);
    expect(byPath === null ? undefined : firstResult(byPath)).toMatchObject({ type: "group", id: "/web/shop" });
  });

  it("repeated names stay apart by where they are, with a hint to narrow them (two parts renamed `get` for this test)", async () => {
    const { controller } = await at();
    const renamed = SCENE.map((n) => (n.id === 1 || n.id === 5 ? { ...n, label: "get" } : n));
    const results = architectureResults(TREE.analysis, renamed, controller.getState(), "get");
    if (results === null) throw new Error("no results");
    const html = renderToStaticMarkup(<ArchitectureSearchList results={results} onPick={noop} />);
    expect(html).toContain("services/orders/orders/views.py");
    expect(html).toContain("web/shop/src/cart.ts");
    expect(html).toContain("Repeated names differ by where they are");
  });

  it("a result becomes a Locate target by identity, never by label", () => {
    expect(targetOf({ type: "symbol", id: 7, label: "get_order", kind: "function", group: 9, path: "x", project: null, test: "non-test" })).toEqual({ type: "symbol", id: 7 });
    expect(targetOf({ type: "group", index: 17, id: "/web/shop", label: "shop", kind: "project", path: "web/shop", parent: "web" })).toEqual({ type: "group", index: 17 });
  });

  it("gives nothing for another analysis's tree, before the tree, or for an empty query", async () => {
    const { controller } = await at();
    expect(architectureResults(TREE.analysis + 1, SCENE, controller.getState(), "order")).toBeNull();
    expect(architectureResults(TREE.analysis, SCENE, controller.getState(), "  ")).toBeNull();
    const fresh = new ArchitectureController({ analysis: TREE.analysis, client: new FakeClient() });
    expect(architectureResults(TREE.analysis, SCENE, fresh.getState(), "order")).toBeNull();
    expect(architectureResults(TREE.analysis, null, controller.getState(), "order")).toBeNull();
  });

  it("says so when nothing matches", async () => {
    const { controller } = await at();
    const results = architectureResults(TREE.analysis, SCENE, controller.getState(), "zzz-nothing");
    if (results === null) throw new Error("no results");
    expect(renderToStaticMarkup(<ArchitectureSearchList results={results} onPick={noop} />)).toContain("No group path or part of the map is named like that.");
  });
});

// ── TRACE and BLAST ────────────────────────────────────────────────────

describe("the TRACE and BLAST panel", () => {
  it("says what is being asked while the answer is on its way", async () => {
    const { controller } = await at();
    controller.query("trace", 9);
    const html = panel(controller);
    expect(html).toContain('data-status="loading"');
    expect(html).toContain("showEverything");
  });

  it("TRACE: names the start, the number reached, where they are, and that every one is placed", async () => {
    const { client, controller } = await at("files");
    controller.query("trace", 9);
    client.last("trace").resolve(QUERIES.trace["9"]);
    await flush();
    const html = panel(controller);
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('data-kind="trace"');
    expect(html).toContain('data-total="7"');
    expect(html).toContain('data-placed="7"');
    expect(html).toContain('data-holds="true"');
    expect(html).toMatch(/From .*showEverything.*reaches 7 other parts/);
    expect(html).toContain("Open the");
  });

  it("BLAST: the number affected, the depth tally, and the test-path split", async () => {
    const { client, controller } = await at("start");
    controller.query("blast", 13);
    client.last("blast").resolve(QUERIES.blast["13"]);
    await flush();
    const html = panel(controller);
    expect(html).toContain('data-kind="blast"');
    expect(html).toContain('data-total="11"');
    expect(html).toMatch(/11 parts depend on/);
    expect(html).toContain('data-testid="blast-depths"');
    expect(html).toContain("more in test paths");
    // Collapsed groups carry the whole subtree: /web holds 7 (one in a test path), /services 4.
    expect(html).toContain('data-group="/web"');
    expect(html).toContain('data-group="/services"');
  });

  it("a failed answer offers Try again and Clear", async () => {
    const { client, controller } = await at();
    controller.query("blast", 1);
    client.last("blast").resolve({ ...QUERIES.blast["1"], analysis: TREE.analysis + 1 });
    await flush();
    const html = panel(controller);
    expect(html).toContain('data-status="failed"');
    expect(html).toContain("Try again");
    expect(html).toContain("Clear");
  });

  it("nothing is shown without a query", async () => {
    const { controller } = await at();
    expect(panel(controller)).toBe("");
  });
});

// ── The inspector ──────────────────────────────────────────────────────

describe("the inspector's R-9 actions", () => {
  it("a symbol offers TRACE and BLAST, and says how it takes part in the query shown", async () => {
    const { client, controller } = await at("mixed");
    controller.select({ type: "symbol", id: 1 });
    let html = inspector(controller);
    expect(html).toContain("Follow from here");
    expect(html).toContain("What depends on this?");
    controller.query("trace", 9);
    client.last("trace").resolve(QUERIES.trace["9"]);
    await flush();
    html = inspector(controller);
    expect(html).toContain("Reached by the trace shown.");
    controller.select({ type: "symbol", id: 9 });
    expect(inspector(controller)).toContain("The trace starts here.");
  });

  it("a group shows its count in the query and its ways to Gaps and Diagnostics", async () => {
    const { client, controller } = await at("start");
    controller.query("blast", 13);
    client.last("blast").resolve(QUERIES.blast["13"]);
    await flush();
    controller.select({ type: "group", index: idx("/web") });
    const html = inspector(controller);
    expect(html).toContain('data-count="7"');
    expect(html).toContain("Gaps here (0)");
    expect(html).toContain("Unreadable code here (2)");
    expect(inspector(controller, { gaps: false })).not.toContain("Gaps here");
  });

  it("an evidence record offers Locate, TRACE and BLAST for both ends", async () => {
    const { client, controller } = await at("mixed");
    const [edge, record] = Object.entries(EVIDENCE)[0] ?? [];
    if (edge === undefined || record === undefined) throw new Error("no evidence fixture");
    const rows = controller.getState().shown?.cut.aggregates ?? [];
    expect(rows.length).toBeGreaterThan(0);
    // Open evidence through the controller's own path.
    const page = Object.values((await import("./testFixtures")).realMembers("exclude"))[0];
    if (page === undefined) throw new Error("no members fixture");
    const row = page.rows.find((r) => r.edge === Number(edge)) ?? page.rows[0];
    if (row === undefined) throw new Error("no member row");
    controller.openEvidence(row);
    client.last("evidence").resolve(EVIDENCE[String(row.edge)] ?? record);
    await flush();
    const html = inspector(controller);
    expect(count(html, ">Locate<")).toBe(2);
    expect(count(html, "Follow from here")).toBe(2);
    expect(html).toContain('data-end="from"');
    expect(html).toContain('data-end="to"');
  });
});

// ── Gaps and Diagnostics in one group ──────────────────────────────────

describe("group figures agree with the filtered lists", () => {
  it("every group's request total is the decisions whose clientFile is inside it", () => {
    for (const group of TREE.groups) {
      expect(decisionsIn(NODES, group.index, REPORT.decisions).length, group.id).toBe(requestFigures(group.counts.requests).total.total);
      const refused = REPORT.decisions.filter((d) => d.status !== "strong" && d.status !== "exact");
      expect(decisionsIn(NODES, group.index, refused).length, group.id).toBe(groupGapCounts(group).gaps);
    }
  });

  it("every group's diagnostics total is the records whose file is inside it", () => {
    for (const group of TREE.groups) {
      expect(diagnosticsIn(NODES, group.index, REPORT.diagnostics).length, group.id).toBe(group.counts.diagnostics.total);
    }
  });

  it("disables a list action when the group has nothing in it", () => {
    const html = renderToStaticMarkup(<GroupListLinks group={MODEL.group(idx("/services"))!} onOpenGaps={noop} onOpenDiagnostics={noop} />);
    expect(count(html, "disabled")).toBe(2);
  });
});

/** The fixture connects every request; these are its decisions marked refused, for the list only. */
const REFUSED: RequestDecision[] = REPORT.decisions.map((d) => ({ ...d, status: "ambiguous" }));

describe("Gaps filtered to one group", () => {
  const scoped = (index: number) => {
    const refusals = decisionsIn(NODES, index, REFUSED);
    return {
      refusals,
      html: renderToStaticMarkup(
        <GapsView
          report={{ ...REPORT, decisions: REFUSED, ormAmbiguous: ["Order"] }}
          refusals={refusals}
          routeNodes={[]}
          onSource={noop}
          canPreview={() => true}
          onRouteNode={noop}
          scope={<ScopeBanner model={MODEL} index={index} shown={refusals.length} total={REFUSED.length} noun="requests not connected" onClear={noop} onLocate={noop} />}
          where={(file) => whereIn(NODES, index, file)}
        />,
      ),
    };
  };

  it("shows only that group's files, with the banner, the clear action and where each file is", () => {
    const { refusals, html } = scoped(idx("/web/shop"));
    expect(refusals.map((d) => d.clientFile).sort()).toEqual(["web/shop/src/cart.test.ts", ...Array(4).fill("web/shop/src/cart.ts")]);
    expect(html).toContain('data-scope="/web/shop"');
    // The colon belongs to the heading: the banner's flex gap would otherwise come before it.
    expect(html).toContain("<strong>Only project <code>web/shop</code>:</strong>5 of 7 requests not connected");
    expect(html).toContain("Show all requests not connected");
    expect(html).toContain("Show it in Architecture");
    expect(html).toContain('data-where="src"');
    expect(html).not.toContain("web/admin/src/panel.ts");
    // Candidates stay inside their decision, though their files are in services/.
    expect(html).toContain("services/");
  });

  it("lists ambiguous model names for the repository only", () => {
    const { html } = scoped(idx("/web/shop"));
    expect(html).toContain('data-testid="orm-repository-only"');
    const all = renderToStaticMarkup(
      <GapsView report={{ ...REPORT, decisions: REFUSED, ormAmbiguous: ["Order"] }} refusals={REFUSED} routeNodes={[]} onSource={noop} canPreview={() => true} onRouteNode={noop} />,
    );
    expect(all).not.toContain("orm-repository-only");
    expect(all).not.toContain("bx-arch-scope");
    expect(all).not.toContain("data-where");
  });

  it("an empty group says so in its own words", () => {
    const { html } = scoped(idx("/services"));
    expect(html).toContain("0 of 7");
    expect(html).toContain("Cartograph refused nothing in this group.");
  });
});

describe("Diagnostics filtered to one group", () => {
  const render = (index: number | null) => {
    const list = index === null ? undefined : diagnosticsIn(NODES, index, REPORT.diagnostics);
    return renderToStaticMarkup(
      <DiagnosticsView
        report={REPORT}
        onSource={noop}
        canPreview={() => true}
        diagnostics={list}
        scope={
          index === null ? undefined : (
            <ScopeBanner model={MODEL} index={index} shown={list?.length ?? 0} total={REPORT.diagnostics.length} noun="diagnostics" onClear={noop} />
          )
        }
        where={index === null ? undefined : (file) => whereIn(NODES, index, file)}
      />,
    );
  };

  it("keeps each record's file, line and kind", () => {
    const html = render(idx("/web/admin/src/broken.ts"));
    expect(html).toContain("1 of 2 diagnostics");
    expect(html).toContain("web/admin/src/broken.ts");
    expect(html).not.toContain("web/admin/src/legacy.ts");
    expect(html).toContain(REPORT.diagnostics[0]?.kind ?? "?");
    expect(html).toContain('data-where=""');
  });

  it("a group with none says so; the unfiltered view is unchanged", () => {
    expect(render(idx("/web/shop"))).toContain("No parser diagnostics in this group.");
    const all = render(null);
    expect(all).not.toContain("bx-arch-scope");
    expect(all).not.toContain("in the whole analysis");
    expect(all).toBe(renderToStaticMarkup(<DiagnosticsView report={REPORT} onSource={noop} canPreview={() => true} />));
  });
});
