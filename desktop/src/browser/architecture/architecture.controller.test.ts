/**
 * R-8 state and requests: `ArchitectureController` against a client whose
 * every answer the test gives by hand, from real `cartograph-serve` payloads
 * (`testFixtures.ts`). Each test is about what the controller does with an
 * answer: which request it sends, what it shows, what it ignores.
 */

import { describe, expect, it, vi } from "vitest";

import { OverviewError } from "../../overview/client";
import type { OverviewHandle } from "../../overview/renderer";
import type { CutResult, MembersPage, TestFilter } from "../../overview/types";
import { ApiError } from "../api";
import { ArchitectureController, BUSY_RETRIES, MEMBERS_PAGE } from "./controller";
import { canonical } from "./model";
import { cutFor, EVIDENCE, FakeClient, flush, idx, ManualTimers, realCut, realMembers, TREE } from "./testFixtures";

function setup() {
  const client = new FakeClient();
  const timers = new ManualTimers();
  const onStale = vi.fn();
  const controller = new ArchitectureController({
    analysis: TREE.analysis,
    client,
    onStale,
    setTimer: timers.set,
    clearTimer: timers.clear,
  });
  return { client, timers, onStale, controller };
}

/** Entered, with the tree and the server's initial cut shown. */
async function entered() {
  const s = setup();
  s.controller.enter();
  s.client.last("tree").resolve(TREE);
  await flush();
  s.client.serveCut();
  await flush();
  return s;
}

/**
 * Entered, with a real cut on screen as if it were the server's initial cut
 * (the tree's `initialCut.expanded` is set to that cut's set; nothing else of
 * the tree changes). Under `include`, the filter is then switched over.
 */
async function at(name: "start" | "mixed" | "siblings" | "files", tests: TestFilter = "exclude") {
  const s = setup();
  s.controller.enter();
  const cut = realCut(name, "exclude");
  s.client.last("tree").resolve({ ...TREE, initialCut: { ...TREE.initialCut, expanded: cut.expanded } });
  await flush();
  s.client.last("cut").resolve(cut);
  await flush();
  if (tests === "include") {
    s.controller.setTests("include");
    s.client.last("cut").resolve(realCut(name, "include"));
    await flush();
  }
  return s;
}

const fakeHandle = () => {
  const handle = { fit: vi.fn(), zoom: vi.fn(), locate: vi.fn(), cameraState: vi.fn(), restoreCamera: vi.fn(), scene: vi.fn(), renderer: vi.fn() };
  return handle as unknown as OverviewHandle & typeof handle;
};

describe("entering the view", () => {
  it("fetches the tree, then the server's initial cut, test paths excluded", async () => {
    const { client, controller } = setup();
    controller.enter();
    expect(controller.getState().phase).toBe("loading");
    client.last("tree").resolve(TREE);
    await flush();
    const call = client.last("cut");
    expect((call.args[1] as { expanded: number[] }).expanded).toEqual(canonical(TREE.initialCut.expanded));
    expect(call.args[2]).toBe("exclude");
    client.serveCut();
    await flush();
    const state = controller.getState();
    expect(state.phase).toBe("ready");
    expect(state.shown?.change).toBe("enter");
    expect(state.history).toEqual([]);
  });

  it("enters once: a second visit does not fetch again", async () => {
    const { client, controller } = await entered();
    controller.enter();
    expect(client.count("tree")).toBe(1);
    expect(client.count("cut")).toBe(1);
  });

  it("a refused overview is final for the analysis and is not retried on entry", async () => {
    const { client, controller } = setup();
    controller.enter();
    client.last("tree").reject(new OverviewError(409, "repositoryTooWide", "Too wide.", undefined, {}));
    await flush();
    expect(controller.getState().phase).toBe("failed");
    expect(controller.getState().treeProblem).toMatchObject({ kind: "repositoryTooWide", final: true });
    controller.enter();
    expect(client.count("tree")).toBe(1);
  });

  it.each(["repositoryTooDense", "noOverview", "overviewTooLarge"])("%s is final too", async (kind) => {
    const { client, controller } = setup();
    controller.enter();
    client.last("tree").reject(new OverviewError(409, kind, "Refused."));
    await flush();
    expect(controller.getState().treeProblem?.final).toBe(true);
  });

  it("a tree for a different analysis is not shown", async () => {
    const { client, controller } = setup();
    controller.enter();
    client.last("tree").resolve({ ...TREE, analysis: TREE.analysis + 1 });
    await flush();
    expect(controller.getState().phase).toBe("failed");
    expect(controller.getState().tree).toBeNull();
  });
});

describe("expanding and collapsing", () => {
  it("expanding sends the set plus the group, keeps the filter, and does not fit", async () => {
    const { client, controller } = await at("start");
    controller.expand(idx("/web"));
    const call = client.last("cut");
    expect((call.args[1] as { expanded: number[] }).expanded).toEqual([idx("/web")]);
    expect(call.args[2]).toBe("exclude");
    expect(controller.getState().pending?.change).toBe("expand");
    client.serveCut();
    await flush();
    expect(controller.getState().shown?.change).toBe("expand");
    expect(controller.getState().history).toEqual([[]]);
  });

  it("an expansion the tree does not allow is refused before any request", async () => {
    const { client, controller } = await at("start");
    const before = client.count("cut");
    controller.expand(idx("/web/shop/src"));
    expect(client.count("cut")).toBe(before);
    expect(controller.getState().cutProblem?.kind).toBe("invalidCut");
  });

  it("collapsing drops the group's expanded descendants", async () => {
    const { client, controller } = await at("mixed");
    controller.collapse(idx("/web"));
    const sent = (client.last("cut").args[1] as { expanded: number[] }).expanded;
    expect(sent).toEqual([idx("/services"), idx("/services/orders"), idx("/services/orders/orders"), idx("/services/orders/orders/views.py")]);
    expect(controller.getState().pending?.change).toBe("collapse");
  });

  it("Collapse all returns to the server's initial cut and fits", async () => {
    const { client, controller } = await entered();
    const handle = fakeHandle();
    controller.attach(handle);
    controller.collapse(idx("/web"));
    client.serveCut();
    await flush();
    // The initial cut was fetched on entry; an analysis does not change, so
    // it comes from the cache and no request is sent.
    const sent = client.count("cut");
    controller.collapseAll();
    expect(client.count("cut")).toBe(sent);
    expect(canonical(controller.getState().shown?.cut.expanded ?? [])).toEqual(canonical(TREE.initialCut.expanded));
    expect(controller.getState().shown?.change).toBe("collapse-all");
    // Already the initial cut: no request, only the fit.
    const calls = client.count("cut");
    controller.collapseAll();
    expect(client.count("cut")).toBe(calls);
    expect(handle.fit).toHaveBeenCalledTimes(1);
  });
});

describe("Back", () => {
  it("returns to the previous expansion set without a new request when it is cached", async () => {
    const { client, controller } = await entered();
    const initial = canonical(TREE.initialCut.expanded);
    controller.collapse(idx("/web"));
    client.serveCut();
    await flush();
    expect(controller.getState().history).toEqual([initial]);
    const calls = client.count("cut");
    controller.back();
    expect(client.count("cut")).toBe(calls);
    const state = controller.getState();
    expect(canonical(state.shown?.cut.expanded ?? [])).toEqual(initial);
    expect(state.shown?.change).toBe("expand");
    expect(state.history).toEqual([]);
  });

  it("filter changes are not history", async () => {
    const { client, controller } = await entered();
    controller.setTests("include");
    client.serveCut();
    await flush();
    expect(controller.getState().history).toEqual([]);
  });
});

describe("the test filter", () => {
  it("requests the same set with the other filter, and the camera does not move", async () => {
    const { client, controller } = await entered();
    controller.setTests("include");
    const call = client.last("cut");
    expect(call.args[2]).toBe("include");
    expect((call.args[1] as { expanded: number[] }).expanded).toEqual(canonical(TREE.initialCut.expanded));
    expect(controller.getState().pending?.change).toBe("test-filter");
    expect(controller.activeTests()).toBe("include");
    controller.setTests("include");
    expect(client.count("cut")).toBe(2);
  });
});

describe("requests in flight", () => {
  it("a superseded request is cancelled and its late answer ignored", async () => {
    const { client, controller } = await at("start");
    controller.expand(idx("/web"));
    const first = client.last("cut");
    controller.expand(idx("/services"));
    const second = client.last("cut");
    expect(first.signal?.aborted).toBe(true);
    second.resolve(cutFor((second.args[1] as { expanded: number[] }).expanded, "exclude"));
    await flush();
    const shown = controller.getState().shown?.cut;
    first.resolve(cutFor([idx("/web")], "exclude"));
    await flush();
    expect(controller.getState().shown?.cut).toBe(shown);
  });

  it("the same request twice is sent once", async () => {
    const { client, controller } = await entered();
    controller.collapse(idx("/web"));
    controller.collapse(idx("/web"));
    expect(client.count("cut")).toBe(2);
  });

  it("an answer that does not echo the request is not shown", async () => {
    const { client, controller } = await entered();
    const shown = controller.getState().shown;
    controller.setTests("include");
    client.last("cut").resolve(realCut("mixed", "exclude"));
    await flush();
    expect(controller.getState().shown).toBe(shown);
    expect(controller.getState().cutProblem?.kind).toBe("bad-response");
  });

  it("an answer for another analysis is not shown", async () => {
    const { client, controller } = await entered();
    const shown = controller.getState().shown;
    controller.setTests("include");
    const cut: CutResult = { ...cutFor(canonical(TREE.initialCut.expanded), "include"), analysis: TREE.analysis + 1 };
    client.last("cut").resolve(cut);
    await flush();
    expect(controller.getState().shown).toBe(shown);
  });

  it("answers after dispose are ignored", async () => {
    const { client, controller } = await entered();
    controller.setTests("include");
    const call = client.last("cut");
    const listener = vi.fn();
    controller.subscribe(listener);
    controller.dispose();
    expect(call.signal?.aborted).toBe(true);
    client.serveCut();
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("refusals", () => {
  it.each([
    ["cutTooLarge", { cutLimit: { requestedElements: 2400, maxElements: 2000, form: "expanded" } }],
    ["cutTooDense", { relationshipLimit: { relationshipsAtLeast: 10001, maxRelationships: 10000, form: "expanded" } }],
    ["invalidCut", {}],
    ["unknownGroup", {}],
  ])("%s leaves the last view on screen, with the server's reason", async (kind, detail) => {
    const { client, controller } = await entered();
    const shown = controller.getState().shown;
    controller.collapse(idx("/web"));
    client.last("cut").reject(new OverviewError(400, kind, "Refused.", "A hint.", detail));
    await flush();
    const state = controller.getState();
    expect(state.shown).toBe(shown);
    expect(state.pending).toBeNull();
    expect(state.cutProblem).toMatchObject({ kind, detail, final: false, deterministic: true });
    // R-10.1: the same request always gets this answer, so it is not sent again unchanged.
    const sent = client.count("cut");
    controller.retry();
    expect(client.count("cut")).toBe(sent);
  });

  it("selection-too-long says how many groups fit, and nothing is trimmed", async () => {
    const { client, controller } = await entered();
    controller.collapse(idx("/web"));
    const sent = (client.last("cut").args[1] as { expanded: number[] }).expanded;
    client.last("cut").reject(new OverviewError(400, "selection-too-long", "Too long.", undefined, { targetLimit: { targetBytes: 13000, maxTargetBytes: 12288 } }));
    await flush();
    expect(controller.getState().cutProblem?.hint).toMatch(/About [\d,]+ expanded groups of this size fit in one request/);
    expect(controller.getState().refused?.expanded).toEqual(sent);
    // R-10.1: not sent again unchanged.
    const count = client.count("cut");
    controller.retry();
    expect(client.count("cut")).toBe(count);
  });

  it("busy is retried after Retry-After, at most three times, then left to the user", async () => {
    const { client, timers, controller } = await entered();
    controller.setTests("include");
    for (let attempt = 0; attempt < BUSY_RETRIES; attempt++) {
      client.last("cut").reject(new OverviewError(503, "busy", "Busy.", undefined, { reason: "queue-full" }, 2));
      await flush();
      expect(controller.getState().retryingIn).toBe(2);
      expect(timers.pending[0]?.ms).toBe(2000);
      timers.runAll();
    }
    expect(client.count("cut")).toBe(2 + BUSY_RETRIES);
    client.last("cut").reject(new OverviewError(503, "busy", "Busy.", undefined, { reason: "wait-expired" }, 1));
    await flush();
    expect(timers.pending).toEqual([]);
    expect(controller.getState().cutProblem).toMatchObject({ kind: "busy", detail: { reason: "wait-expired" } });
  });

  it("a stale analysis is handed to the Explorer, which loads the newest", async () => {
    const { client, onStale, controller } = await entered();
    controller.setTests("include");
    const error = new ApiError(409, "staleSelection", "Stale.");
    client.last("cut").reject(error);
    await flush();
    expect(onStale).toHaveBeenCalledWith(error);
  });
});

describe("the selection", () => {
  it("a group inside a collapsed group moves to that group", async () => {
    const { client, controller } = await at("siblings");
    controller.select({ type: "group", index: idx("/web/shop/src/cart.ts") });
    controller.collapse(idx("/web"));
    expect((client.last("cut").args[1] as { expanded: number[] }).expanded).toEqual([]);
    client.last("cut").resolve(realCut("start", "exclude"));
    await flush();
    expect(controller.getState().selection).toEqual({ type: "group", index: idx("/web") });
  });

  it("a group still on screen stays selected", async () => {
    const { client, controller } = await at("start");
    controller.select({ type: "group", index: idx("/services") });
    controller.expand(idx("/web"));
    client.last("cut").resolve(realCut("siblings", "exclude"));
    await flush();
    expect(controller.getState().selection).toEqual({ type: "group", index: idx("/services") });
  });

  it("a selected aggregate that is still drawn stays selected; one that is gone is cleared", async () => {
    const { client, controller } = await at("siblings");
    controller.select({ type: "aggregate", id: "call|g/web/admin|g/web/shop" });
    client.last("members").resolve(membersPage("call|g/web/admin|g/web/shop", "exclude", 0, 1));
    await flush();
    controller.setTests("include");
    client.last("cut").resolve(realCut("siblings", "include"));
    await flush();
    expect(controller.getState().selection).toEqual({ type: "aggregate", id: "call|g/web/admin|g/web/shop" });
    controller.collapse(idx("/web"));
    client.last("cut").resolve(cutFor([], "include"));
    await flush();
    expect(controller.getState().selection).toEqual({ type: "none" });
  });
});

/** A synthetic page with `n` rows for an aggregate of the `siblings` cut. */
function membersPage(id: string, tests: TestFilter, offset: number, n: number, total = n): MembersPage {
  const aggregate = realCut("siblings", tests).aggregates.find((a) => a.id === id);
  if (aggregate === undefined) throw new Error(id);
  const record = Object.values(EVIDENCE)[0];
  if (record === undefined) throw new Error("no evidence");
  return {
    analysis: TREE.analysis,
    key: { kind: aggregate.kind, from: aggregate.from, to: aggregate.to },
    tests,
    total,
    offset,
    limit: MEMBERS_PAGE,
    rows: Array.from({ length: n }, (_, i) => ({ ...record, kind: aggregate.kind, edge: 1000 + offset + i, sourceTest: "non-test", targetTest: "non-test" })),
  };
}

describe("members and evidence", () => {
  async function onAggregate(id: string) {
    const s = await at("mixed", "include");
    s.controller.select({ type: "aggregate", id });
    return s;
  }

  it("asks for the aggregate's first page, by its kind and ends, under the cut's filter", async () => {
    const { client } = await onAggregate("http-call|n5|n1");
    const call = client.last("members");
    expect(call.args.slice(1)).toEqual([{ kind: "http-call", from: { type: "symbol", id: 5 }, to: { type: "symbol", id: 1 } }, "include", 0, Math.min(MEMBERS_PAGE, TREE.limits.maxMembersPage)]);
  });

  it("shows the real page, and its total agrees with the aggregate's count", async () => {
    const { client, controller } = await onAggregate("http-call|n5|n1");
    const pages = Object.values(realMembers("include")).filter((p) => p.key.kind === "http-call" && p.key.from.type === "symbol" && p.key.from.id === 5);
    const page = pages[0];
    if (page === undefined) throw new Error("no page");
    client.last("members").resolve(page);
    await flush();
    expect(controller.getState().members?.page).toBe(page);
    expect(controller.getState().members?.totalMismatch).toBeNull();
  });

  it("a total that disagrees with the aggregate's count is stated, not corrected", async () => {
    const { client, controller } = await onAggregate("http-call|n5|n1");
    const page = Object.values(realMembers("include")).find((p) => p.key.from.type === "symbol" && p.key.from.id === 5);
    if (page === undefined) throw new Error("no page");
    client.last("members").resolve({ ...page, total: page.total + 3 });
    await flush();
    expect(controller.getState().members?.totalMismatch).toMatch(/lists 5 members, but the aggregate counts 2/);
  });

  it("pages move by the page size; a new filter starts again at the first page", async () => {
    const { client, controller } = await onAggregate("http-call|n5|n1");
    client.last("members").resolve({ ...Object.values(realMembers("include"))[0], analysis: TREE.analysis } as MembersPage);
    await flush();
    controller.page(50);
    expect(client.last("members").args[3]).toBe(50);
    controller.setTests("exclude");
    // The excluded cut is cached from entry: no new cut request.
    await flush();
    const call = client.last("members");
    expect(call.args[2]).toBe("exclude");
    expect(call.args[3]).toBe(0);
  });

  it("a member's evidence opens only if it is that relationship's record", async () => {
    const { client, controller } = await onAggregate("http-call|n5|n1");
    const page = Object.values(realMembers("include")).find((p) => p.key.from.type === "symbol" && p.key.from.id === 5 && p.rows.length > 0);
    if (page === undefined) throw new Error("no page");
    client.last("members").resolve(page);
    await flush();
    const row = page.rows[0];
    if (row === undefined) throw new Error("no row");
    controller.openEvidence(row);
    expect(client.last("evidence").args).toEqual([TREE.analysis, row.edge]);
    const record = EVIDENCE[String(row.edge)];
    client.last("evidence").resolve(record);
    await flush();
    expect(controller.getState().evidence?.record).toBe(record);
    // Back to the list, on the same page.
    controller.closeEvidence();
    expect(controller.getState().evidence).toBeNull();
    expect(controller.getState().members?.page).toBe(page);
    // A record for another edge is refused.
    controller.openEvidence(row);
    client.last("evidence").resolve({ ...record, edge: row.edge + 1 });
    await flush();
    expect(controller.getState().evidence?.record).toBeNull();
    expect(controller.getState().evidence?.problem?.kind).toBe("bad-response");
  });

  it("a failed page shows the failure and no rows", async () => {
    const { client, controller } = await onAggregate("http-call|n5|n1");
    client.last("members").reject(new OverviewError(400, "invalidMembersQuery", "Beyond the total."));
    await flush();
    expect(controller.getState().members).toMatchObject({ page: null, problem: { kind: "invalidMembersQuery" } });
  });
});

describe("the camera", () => {
  it("is saved when the view is left and handed back on return", async () => {
    const { controller } = await entered();
    expect(controller.savedCamera()).toBeNull();
    controller.saveCamera({ x: 0.4, y: 0.6, ratio: 0.3, angle: 0 });
    expect(controller.savedCamera()).toEqual({ x: 0.4, y: 0.6, ratio: 0.3, angle: 0 });
  });

  it("Fit and zoom act on the renderer", async () => {
    const { controller } = await entered();
    const handle = fakeHandle();
    controller.attach(handle);
    controller.fit();
    controller.zoom("in");
    expect(handle.fit).toHaveBeenCalledTimes(1);
    expect(handle.zoom).toHaveBeenCalledWith("in");
  });
});
