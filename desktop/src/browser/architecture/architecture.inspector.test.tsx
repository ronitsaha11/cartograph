/**
 * R-8 inspector, aggregate list, evidence and the view's controls, rendered
 * to static markup from a controller holding real `cartograph-serve`
 * answers. No browser: what is checked is what the reader is told.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { MembersPage, TestFilter } from "../../overview/types";
import ArchitectureInspector from "./ArchitectureInspector";
import { Controls, Outline, Summary } from "./ArchitecturePanels";
import { ArchitectureController } from "./controller";
import { endpointNames, TreeModel } from "./model";
import { EVIDENCE, FakeClient, flush, idx, ManualTimers, realCut, realMembers, TREE } from "./testFixtures";
import { RELATIONSHIPS_STATEMENT } from "./wording";

const LABELS: Record<number, string> = Object.fromEntries(Object.values(EVIDENCE).flatMap((r) => [[r.source.id, r.source.label], [r.target.id, r.target.label]]));
const symbolLabel = (id: number) => LABELS[id];

async function at(name: "start" | "mixed" | "siblings" | "files", tests: TestFilter = "exclude", tree = TREE) {
  const client = new FakeClient();
  const timers = new ManualTimers();
  const controller = new ArchitectureController({ analysis: TREE.analysis, client, setTimer: timers.set, clearTimer: timers.clear });
  controller.enter();
  const cut = realCut(name, "exclude");
  client.last("tree").resolve({ ...tree, initialCut: { ...tree.initialCut, expanded: cut.expanded } });
  await flush();
  client.last("cut").resolve(cut);
  await flush();
  if (tests === "include") {
    controller.setTests("include");
    client.last("cut").resolve(realCut(name, "include"));
    await flush();
  }
  return { client, controller };
}

const inspector = (controller: ArchitectureController, canPreview: (file: string) => boolean = () => true) =>
  renderToStaticMarkup(<ArchitectureInspector controller={controller} symbolLabel={symbolLabel} canPreview={canPreview} onSource={() => undefined} />);

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("the group inspector", () => {
  it("with nothing selected, says how to read the view", async () => {
    const { controller } = await at("start");
    expect(text(inspector(controller))).toContain("Click a group to see what it holds");
  });

  it("states identity, composition, coverage and request decisions from the tree", async () => {
    const { controller } = await at("start");
    controller.select({ type: "group", index: idx("/web") });
    const t = text(inspector(controller));
    const web = TREE.groups[idx("/web")];
    if (web === undefined) throw new Error("web");
    expect(t).toContain("Identity");
    expect(t).toContain("Path web");
    expect(t).toContain("Kind folder");
    expect(t).toContain(`Parts mapped ${web.counts.parts.total} (`);
    expect(t).toContain(`Groups inside ${web.counts.childGroups}`);
    expect(t).toContain("7 requests: 7 connected to a route, 0 not connected.");
    expect(t).toContain("Shown on the map as one circle.");
    expect(t).toContain("1 outgoing and 0 incoming in this view.");
    expect(t).toContain("Aggregate: 6 HTTP calls from code in `web` to handlers in `services`. Not a direct dependency between the two.");
  });

  it("records that member degree is not reported, instead of estimating it", async () => {
    const { controller } = await at("start");
    controller.select({ type: "group", index: idx("/web") });
    const html = inspector(controller);
    expect(html).toContain('data-gap="member-degree"');
    expect(text(html)).toContain("the overview does not report how connected each member is");
  });

  it("a hollow project is explained as a real project with nothing named", async () => {
    const { controller } = await at("start");
    controller.select({ type: "group", index: idx("/docs") });
    const t = text(inspector(controller));
    expect(t).toContain("hollow project: nothing named, 1 file read");
    expect(t).toContain("A hollow project: Cartograph read 1 file here and named nothing in them");
    expect(t).toContain("It is still a project, found by its manifest");
    expect(t).toContain("Expanding shows nothing");
  });

  it("a file with nothing mapped is not called hollow", async () => {
    const { controller } = await at("mixed");
    controller.select({ type: "group", index: idx("/web/admin/src/broken.ts") });
    const t = text(inspector(controller));
    expect(t).not.toContain("hollow");
    expect(t).toContain("No part was mapped in this file: Cartograph read 1 file here.");
    expect(t).toContain("Inside a collapsed group");
  });

  it("an expanded group offers Collapse and says what it holds directly", async () => {
    const { controller } = await at("mixed");
    controller.select({ type: "group", index: idx("/web/shop") });
    const html = inspector(controller);
    expect(text(html)).toContain("Expanded: its contents are drawn inside it.");
    expect(html).toMatch(/<button[^>]*>Collapse<\/button>/);
  });
});

describe("the aggregate and its members", () => {
  it("states kind, ends, count, the test filter, the histogram and the wording", async () => {
    const { controller } = await at("start");
    controller.select({ type: "aggregate", id: "http-call|g/web|g/services" });
    const t = text(inspector(controller));
    expect(t).toContain("Aggregate · http-call");
    expect(t).toContain("From web To services Count 6");
    expect(t).toContain("Excludes 1 relationship involving test paths.");
    expect(t).toContain("Confidence (provenance, value: count)");
    expect(t).toContain("Confidence values are uncalibrated priors, not probabilities.");
  });

  it("lists the server's page, numbered from its offset, with an Evidence control per row", async () => {
    const { client, controller } = await at("mixed", "include");
    controller.select({ type: "aggregate", id: "http-call|n5|n1" });
    const page = Object.values(realMembers("include")).find((p) => p.key.from.type === "symbol" && p.key.from.id === 5 && p.offset === 1) as MembersPage;
    client.last("members").resolve(page);
    await flush();
    const html = inspector(controller);
    expect(html).toContain('<ol class="bx-arch-member-list" start="2">');
    expect(text(html)).toContain("2–2 of 2, in the server's order.");
    expect(html.match(/>Evidence</g)?.length).toBe(page.rows.length);
    // The last page: no next one. (The size is the one asked for; the client
    // refuses a page that does not echo it.)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Next 50</);
  });

  it("a relationship the filter removed is said to be not drawn", async () => {
    const { controller } = await at("mixed");
    const hidden = realCut("mixed", "exclude").hiddenRelationships[0];
    if (hidden === undefined) throw new Error("no hidden");
    controller.select({ type: "aggregate", id: hidden.id });
    expect(text(inspector(controller))).toContain("Not drawn:");
  });

  it("evidence opens in the Explorer's panel, with a way back and the preview rule", async () => {
    const { client, controller } = await at("mixed", "include");
    controller.select({ type: "aggregate", id: "http-call|n5|n1" });
    const page = Object.values(realMembers("include")).find((p) => p.key.from.type === "symbol" && p.key.from.id === 5 && p.rows.length > 0) as MembersPage;
    client.last("members").resolve(page);
    await flush();
    const row = page.rows[0];
    if (row === undefined) throw new Error("no row");
    controller.openEvidence(row);
    client.last("evidence").resolve(EVIDENCE[String(row.edge)]);
    await flush();
    const unavailable = inspector(controller, () => false);
    expect(text(unavailable)).toContain("← Back to the line's relationships");
    expect(text(unavailable)).toContain("The proof");
    expect(unavailable).toContain('data-preview="unavailable"');
    expect(text(unavailable)).toContain("no preview");
    const available = inspector(controller, () => true);
    expect(available).toContain(`aria-label="Open the source of ${row.location.file} at line ${row.location.line}"`);
  });
});

describe("the view's controls and lists", () => {
  it("carries the statement, the filter defaulting to Exclude, and no Back at first", async () => {
    const { controller } = await at("start");
    const html = renderToStaticMarkup(<Controls controller={controller} state={controller.getState()} />);
    expect(html).toContain(RELATIONSHIPS_STATEMENT);
    expect(html).toMatch(/<input type="radio" name="bx-arch-tests" checked=""[^>]*\/>Exclude/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>← Previous view<\/button>/);
    expect(text(html)).toContain("Relationships involving test paths");
  });

  it("the breadcrumb is the selection's real ancestry, each ancestor a control", async () => {
    const { controller } = await at("mixed");
    controller.select({ type: "group", index: idx("/web/shop/src/cart.ts") });
    const html = renderToStaticMarkup(<Controls controller={controller} state={controller.getState()} />);
    const crumbs = html.slice(html.indexOf("bx-arch-crumbs"));
    expect(text(crumbs)).toContain(`${TREE.groups[0]?.label} web shop src cart.ts`);
    expect(crumbs.match(/<button/g)?.length).toBe(4);
    expect(crumbs).toContain('aria-current="location">cart.ts');
  });

  it("a refused view says why; nothing is trimmed; a transient failure offers Try again (R-10.1: a size refusal does not)", async () => {
    const { controller } = await at("start");
    const tooLarge = {
      ...controller.getState(),
      cutProblem: { kind: "cutTooLarge", status: 400, message: "Too many elements.", final: false, deterministic: true, detail: { cutLimit: { requestedElements: 2400, maxElements: 2000, form: "expanded" } } },
    };
    const t = text(renderToStaticMarkup(<Controls controller={controller} state={tooLarge} />));
    expect(t).toContain("That view was not shown. Too many elements. (2,400 elements requested; at most 2,000.)");
    expect(t).toContain("The view below is the last one the server sent.");
    expect(t).not.toContain("Try again");
    const failed = { ...controller.getState(), cutProblem: { kind: "error", status: 0, message: "Something went wrong talking to the Cartograph server.", final: false } };
    expect(text(renderToStaticMarkup(<Controls controller={controller} state={failed} />))).toContain("Try again");
  });

  it("the summary accounts for every relationship by kind", async () => {
    const { controller } = await at("mixed");
    const state = controller.getState();
    const html = renderToStaticMarkup(<Summary state={state} cut={state.shown!.model} names={endpointNames(state.model, symbolLabel)} />);
    const total = realCut("mixed", "exclude").summary.perKind.reduce((s, k) => s + k.total, 0);
    expect(text(html)).toContain(`Every relationship is accounted for: ${total} in all.`);
    expect(html).not.toContain('data-holds="false"');
    expect(text(html)).toContain("not drawn: every one involves a test path, and tests are excluded.");
  });

  it("a group whose requests all failed to connect is called out, in neutral words", async () => {
    const refused = structuredClone(TREE);
    const web = refused.groups[idx("/web")];
    if (web === undefined) throw new Error("web");
    const r = web.counts.requests;
    r["no-match"] = { total: 7, test: 1, nonTest: 6, unknown: 0 };
    r.exact = { total: 0, test: 0, nonTest: 0, unknown: 0 };
    r.strong = { total: 0, test: 0, nonTest: 0, unknown: 0 };
    const { controller } = await at("start", "exclude", refused);
    const state = controller.getState();
    const t = text(renderToStaticMarkup(<Summary state={state} cut={state.shown!.model} names={endpointNames(new TreeModel(refused), symbolLabel)} />));
    expect(t).toContain("No request in `web` is connected to a route: Cartograph recorded 7 request decisions there and connected none. 1 of them are in test paths.");
  });

  it("the outline offers Expand only where there is something to show, and Collapse for expanded groups", async () => {
    const { controller } = await at("siblings");
    const state = controller.getState();
    const html = renderToStaticMarkup(<Outline controller={controller} model={state.model!} cut={state.shown!.model} names={endpointNames(state.model, symbolLabel)} />);
    expect(html).toMatch(/data-group="\/docs">.*?nothing inside to show/);
    expect(html).toContain('aria-label="Expand shop"');
    expect(html).toContain('aria-label="Collapse web"');
  });
});
