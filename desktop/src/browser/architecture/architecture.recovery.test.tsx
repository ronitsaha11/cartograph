/**
 * R-10.1-E: refusals that asking again cannot change.
 *
 * R-10 (E1) found the cut banner offered Try again for `cutTooLarge` and
 * `cutTooDense`, which re-sent the same request and got the same answer.
 * The contract's remedy for those (and for `selection-too-long`,
 * `invalidCut`, `unknownGroup`) is "change the request". These tests pin:
 * the last valid view stays on screen with the server's exact reason and
 * limits; no unchanged retry is sent, by the button or by `retry()`; the
 * banner offers a different request instead (open only the refused group,
 * show what it holds when it alone is too much, Collapse all, keep the view);
 * transient failures (`busy` after its automatic retries, a network
 * failure, a mismatched answer) still offer Try again and repeat exactly
 * the failed request; and the tree's final refusals are never retried.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { OverviewError } from "../../overview/client";
import { ArchitectureController, BUSY_RETRIES, DETERMINISTIC_CUT } from "./controller";
import { Controls } from "./ArchitecturePanels";
import { canonical } from "./model";
import { FakeClient, flush, idx, ManualTimers, TREE } from "./testFixtures";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

function setup() {
  const client = new FakeClient();
  const timers = new ManualTimers();
  const controller = new ArchitectureController({
    analysis: TREE.analysis,
    client,
    onStale: vi.fn(),
    setTimer: timers.set,
    clearTimer: timers.clear,
  });
  return { client, timers, controller };
}

async function entered() {
  const s = setup();
  s.controller.enter();
  s.client.last("tree").resolve(TREE);
  await flush();
  s.client.serveCut();
  await flush();
  return s;
}

/** A group that can be expanded from the view on screen (a file opens to its symbols), deepest first. */
function expandable(controller: ArchitectureController): number {
  const { model, shown } = controller.getState();
  const open = new Set([0, ...(shown?.cut.expanded ?? [])]);
  const candidates = TREE.groups.filter((g) => !open.has(g.index) && open.has(model!.parent[g.index] ?? -1));
  const found = candidates.sort((a, b) => model!.ancestors(b.index).length - model!.ancestors(a.index).length)[0];
  if (found === undefined) throw new Error("no expandable group in the fixture");
  return found.index;
}

const sent = (client: FakeClient) => (client.last("cut").args[1] as { expanded: number[] }).expanded;

const LIMITS: Record<string, Record<string, unknown>> = {
  cutTooLarge: { cutLimit: { requestedElements: 2400, maxElements: 2000, form: "expanded" } },
  cutTooDense: { relationshipLimit: { relationshipsAtLeast: 10001, maxRelationships: 10000, form: "expanded" } },
  "selection-too-long": { targetLimit: { targetBytes: 13000, maxTargetBytes: 12288 } },
  invalidCut: {},
  unknownGroup: {},
};

describe("R-10.1-E: a refusal the same request always gets", () => {
  it("the classification follows the contract's 'change the request' refusals; busy and stale are not in it", () => {
    for (const kind of ["cutTooLarge", "cutTooDense", "selection-too-long", "invalidCut", "unknownGroup"]) expect(DETERMINISTIC_CUT.has(kind)).toBe(true);
    for (const kind of ["busy", "staleSelection", "error", "repositoryTooWide"]) expect(DETERMINISTIC_CUT.has(kind)).toBe(false);
  });

  it.each(Object.keys(LIMITS))("%s: the last view stays, with the exact reason and limits, and nothing is sent again", async (kind) => {
    const { client, controller } = await entered();
    const shown = controller.getState().shown;
    const group = expandable(controller);
    controller.expand(group);
    const requests = client.count("cut");
    client.last("cut").reject(new OverviewError(400, kind, "The server's own sentence.", "The server's hint.", LIMITS[kind]));
    await flush();
    const state = controller.getState();
    expect(state.shown).toBe(shown);
    expect(state.pending).toBeNull();
    expect(state.cutProblem).toMatchObject({ kind, message: "The server's own sentence.", detail: LIMITS[kind], deterministic: true, final: false });
    expect(state.refused?.target).toEqual({ type: "group", index: group });
    // No unchanged retry, by any route.
    controller.retry();
    controller.retry();
    expect(client.count("cut")).toBe(requests);
    // The banner: the reason and limits, the promise that the view is the last one sent, no Try again.
    const html = renderToStaticMarkup(<Controls controller={controller} state={state} />);
    const t = text(html);
    expect(t).toContain("That view was not shown. The server's own sentence.");
    if (kind === "cutTooLarge") expect(t).toContain("(2,400 elements requested; at most 2,000.)");
    if (kind === "cutTooDense") expect(t).toContain("(At least 10,001 relationships; at most 10,000 in one view.)");
    expect(t).toContain("The view below is the last one the server sent.");
    expect(t).toContain("Asking again for the same view gets the same answer.");
    expect(t).not.toContain("Try again");
    expect(html).toContain('data-deterministic="true"');
  });

  it("offers a different request: open only the refused group, and keep this view; Collapse all once the view is not the initial one", async () => {
    const { client, controller } = await entered();
    const group = expandable(controller);
    controller.expand(group);
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    expect(controller.recoveries()).toEqual([{ type: "openOnly", target: { type: "group", index: group }, group }, { type: "keep" }]);
    const t = text(renderToStaticMarkup(<Controls controller={controller} state={controller.getState()} />));
    expect(t).toContain(`Open only ${TREE.groups[group]?.path}`);
    expect(t).toContain("Keep this view");
  });

  it("Open only asks for the group and its ancestors alone, then selects and frames it", async () => {
    const { client, controller } = await entered();
    const group = expandable(controller);
    controller.expand(group);
    client.last("cut").reject(new OverviewError(400, "cutTooDense", "Too dense.", undefined, LIMITS.cutTooDense));
    await flush();
    const [open] = controller.recoveries();
    controller.recover(open!);
    const model = controller.getState().model!;
    expect(sent(client)).toEqual(canonical([...model.ancestors(group), group]));
    expect(controller.getState().cutProblem).toBeNull();
    client.serveCut();
    await flush();
    const state = controller.getState();
    expect(state.selection).toEqual({ type: "group", index: group });
    expect(state.locate).toMatchObject({ ready: true });
    expect(canonical(state.shown!.cut.expanded)).toEqual(canonical([...model.ancestors(group), group]));
  });

  it("when the group alone is refused, its details are offered instead: it is selected, not opened", async () => {
    const { client, controller } = await entered();
    const group = expandable(controller);
    controller.expand(group);
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    controller.recover(controller.recoveries()[0]!);
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Still too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    const recoveries = controller.recoveries();
    expect(recoveries[0]).toEqual({ type: "details", group });
    expect(recoveries.some((r) => r.type === "openOnly")).toBe(false);
    const requests = client.count("cut");
    controller.recover(recoveries[0]!);
    expect(client.count("cut")).toBe(requests);
    expect(controller.getState().cutProblem).toBeNull();
    expect(controller.getState().selection).toEqual({ type: "group", index: group });
    const t = text(renderToStaticMarkup(<Controls controller={controller} state={controller.getState()} />));
    expect(t).not.toContain("That view was not shown");
  });

  it("Keep this view clears the banner and sends nothing; the view is the last valid one", async () => {
    const { client, controller } = await entered();
    const shown = controller.getState().shown;
    controller.expand(expandable(controller));
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    const requests = client.count("cut");
    controller.recover({ type: "keep" });
    expect(client.count("cut")).toBe(requests);
    expect(controller.getState().cutProblem).toBeNull();
    expect(controller.getState().refused).toBeNull();
    expect(controller.getState().shown).toBe(shown);
  });

  it("Collapse all is offered away from the initial view, and asks for the initial set", async () => {
    const { client, controller } = await entered();
    const first = expandable(controller);
    controller.expand(first);
    client.serveCut();
    await flush();
    controller.expand(expandable(controller));
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    expect(controller.recoveries().map((r) => r.type)).toContain("collapseAll");
    controller.recover({ type: "collapseAll" });
    // The initial view is cached: it is shown at once.
    expect(controller.getState().cutProblem).toBeNull();
    expect(canonical(controller.getState().shown!.cut.expanded)).toEqual(canonical(TREE.initialCut.expanded));
  });

  it("a refused Locate offers the way to its target alone", async () => {
    const { client, controller } = await entered();
    controller.collapse(idx("/web"));
    client.serveCut();
    await flush();
    const target = idx("/web/admin/src/broken.ts");
    controller.locate({ type: "group", index: target });
    const refused = sent(client);
    client.last("cut").reject(new OverviewError(400, "cutTooLarge", "Too many.", undefined, LIMITS.cutTooLarge));
    await flush();
    expect(controller.getState().cutProblem?.deterministic).toBe(true);
    expect(controller.getState().locate).toBeNull();
    const [first] = controller.recoveries();
    expect(first).toEqual({ type: "openOnly", target: { type: "group", index: target }, group: target });
    controller.recover(first!);
    const model = controller.getState().model!;
    expect(sent(client)).toEqual(canonical([...model.ancestors(target), target]));
    expect(sent(client)).not.toEqual(refused);
  });
});

describe("R-10.1-E: failures worth trying again", () => {
  it("busy, after its automatic retries, offers Try again, which repeats exactly the refused request", async () => {
    const { client, timers, controller } = await entered();
    const group = expandable(controller);
    controller.expand(group);
    const request = sent(client);
    for (let attempt = 0; attempt < BUSY_RETRIES; attempt++) {
      client.last("cut").reject(new OverviewError(503, "busy", "Busy.", undefined, { reason: "queue-full" }, 1));
      await flush();
      timers.runAll();
    }
    client.last("cut").reject(new OverviewError(503, "busy", "Busy.", undefined, { reason: "wait-expired" }, 1));
    await flush();
    const state = controller.getState();
    expect(state.cutProblem?.deterministic).toBeUndefined();
    expect(controller.recoveries()).toEqual([]);
    const t = text(renderToStaticMarkup(<Controls controller={controller} state={state} />));
    expect(t).toContain("Try again");
    expect(t).toContain("Dismiss");
    const before = client.count("cut");
    controller.retry();
    expect(client.count("cut")).toBe(before + 1);
    expect(sent(client)).toEqual(request);
  });

  it("a network failure offers Try again and repeats the request", async () => {
    const { client, controller } = await entered();
    controller.expand(expandable(controller));
    const request = sent(client);
    client.last("cut").reject(new TypeError("Failed to fetch"));
    await flush();
    expect(controller.getState().cutProblem).toMatchObject({ kind: "error", final: false });
    expect(controller.getState().cutProblem?.deterministic).toBeUndefined();
    controller.retry();
    expect(sent(client)).toEqual(request);
  });
});

describe("R-10.1-E: the tree", () => {
  it.each(["repositoryTooWide", "repositoryTooDense", "overviewTooLarge", "noOverview"])("%s is final: Try again sends nothing", async (kind) => {
    const { client, controller } = setup();
    controller.enter();
    client.last("tree").reject(new OverviewError(409, kind, "Refused."));
    await flush();
    controller.retry();
    expect(client.count("tree")).toBe(1);
  });

  it("a transient tree failure is tried again", async () => {
    const { client, controller } = setup();
    controller.enter();
    client.last("tree").reject(new TypeError("Failed to fetch"));
    await flush();
    expect(controller.getState().phase).toBe("failed");
    controller.retry();
    expect(client.count("tree")).toBe(2);
  });
});
