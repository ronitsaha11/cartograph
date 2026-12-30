/**
 * R-8 acceptance on real repositories, against running `cartograph-serve`
 * instances. Skipped unless `R8_SERVERS` names a JSON file mapping
 * `readme`, `autogpt`, `plane` and `airflow` to `{ port, token }`
 * (`experiment/browser-explorer/verify/architecture_acceptance.py` starts the
 * servers, writes that file and runs this). `R8_OUT`, when set, receives the
 * figures as JSON for the report.
 *
 * Everything goes through the Explorer's own code: `OverviewClient` (with
 * its contract checks and request-length pre-check), the tree model's
 * expansion rules, and the member-total rule. The figures asserted for AC2
 * are the dataset's own (Task 13 §5); they are not written into the UI.
 *
 * - AC1 (Plane): the first view shows the project groups, `<table>`, and the
 *   hollow `apps/admin`; expanding `apps/api` puts its children inside its
 *   region.
 * - AC2 (AutoGPT): the frontend's 95 request decisions, 0 connected, 44 in
 *   test paths, and no HTTP aggregate from the frontend to the backend.
 *   (289 and 224 until main's #300 stopped reading mocks and assertions as
 *   requests: the 194 that went are MSW handlers and `expect` calls.)
 * - AC4: per-kind conservation, and every analysis edge accounted for, at the
 *   initial cut and over at least 20 scripted expansions, under both filters.
 * - AC5: every member row of every aggregate, paged, is its edge's evidence
 *   record, lies between the aggregate's ends, and the pages tile the total.
 * - Airflow: the server's initial cut is the one requested; nothing is
 *   assumed about its size.
 */

import { readFileSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { OverviewClient, OverviewError } from "../../overview/client";
import type { AggregateEdge, CutResult, Endpoint, OverviewTree, TestFilter } from "../../overview/types";
import type { EvidenceRecord } from "../../session";
import { MEMBERS_PAGE } from "./controller";
import { canonical, collapseSet, conservation, CutModel, expandSet, expectedMembers, isAncestorClosed, requestFigures, TreeModel, unconnectedRequests } from "./model";
import { isHollowProject } from "../../overview/presentation";

const SERVERS = process.env.R8_SERVERS;
const servers: Record<string, { port: number; token: string }> = SERVERS ? JSON.parse(readFileSync(SERVERS, "utf8")) : {};
const results: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  results[key] = value;
  if (process.env.R8_OUT) writeFileSync(process.env.R8_OUT, JSON.stringify(results, null, 2));
};

const TIMEOUT = 30 * 60 * 1000;

class Server {
  readonly client: OverviewClient;
  readonly base: string;
  constructor(readonly name: string) {
    const s = servers[name];
    if (s === undefined) throw new Error(`no server ${name}`);
    this.base = `http://127.0.0.1:${s.port}`;
    this.client = new OverviewClient(s.token, this.base);
    this.token = s.token;
  }
  private readonly token: string;
  async json<T>(path: string): Promise<T> {
    const r = await fetch(this.base + path, { headers: { "X-Cartograph-Session": this.token } });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  }
  async analysis(): Promise<{ analysis: number; scene: { edges: { id: number; kind: string }[] } }> {
    return this.json("/api/analysis");
  }
  async evidence(analysis: number, edge: number): Promise<EvidenceRecord> {
    return this.json(`/api/evidence?analysis=${analysis}&edge=${edge}`);
  }
}

async function open(name: string) {
  const server = new Server(name);
  const analysis = await server.analysis();
  const tree = await server.client.tree(analysis.analysis);
  const edgesByKind = new Map<string, number>();
  for (const e of analysis.scene.edges) edgesByKind.set(e.kind, (edgesByKind.get(e.kind) ?? 0) + 1);
  return { server, tree, model: new TreeModel(tree), edgesByKind };
}

/** Checks a cut against the analysis it came from; returns its conservation. */
function checkCut(cut: CutResult, model: TreeModel, edgesByKind: Map<string, number>, tests: TestFilter, expanded: readonly number[]) {
  expect(cut.tests).toBe(tests);
  expect(canonical(cut.expanded)).toEqual(canonical(expanded));
  expect(isAncestorClosed(model, canonical(cut.expanded))).toBe(true);
  const check = conservation(cut);
  expect(check.holds, JSON.stringify(check.kinds)).toBe(true);
  // Every analysis edge of a kind the overview counts is in its kind's total.
  for (const k of check.kinds) expect(k.total, k.kind).toBe(edgesByKind.get(k.kind) ?? 0);
  // Every shown group sits directly in an expanded group.
  const view = new CutModel(cut);
  for (const id of view.shownGroups) {
    const index = model.indexOf(id);
    expect(index).toBeDefined();
    const parent = model.parent[index ?? 0] ?? -1;
    expect(parent === -1 || view.opened.has(parent), id).toBe(true);
  }
  return check;
}

const within = (model: TreeModel, end: Endpoint, nodeId: number) => {
  if (end.type === "symbol") return end.id === nodeId;
  const node = model.tree.nodes.find((n) => n.id === nodeId);
  const leaf = node === undefined ? undefined : model.indexOf(node.group);
  const target = model.indexOf(end.id);
  if (leaf === undefined || target === undefined) return false;
  return leaf === target || model.contains(target, leaf);
};

/** Pages through every member of `aggregate` and checks each against its evidence. */
async function checkMembers(server: Server, tree: OverviewTree, model: TreeModel, aggregate: AggregateEdge, tests: TestFilter) {
  const key = { kind: aggregate.kind, from: aggregate.from, to: aggregate.to };
  const limit = Math.min(MEMBERS_PAGE, tree.limits.maxMembersPage);
  const edges = new Set<number>();
  let offset = 0;
  let total = -1;
  let pages = 0;
  do {
    const page = await server.client.members(tree, key, tests, offset, limit);
    pages += 1;
    total = page.total;
    for (const row of page.rows) {
      expect(edges.has(row.edge)).toBe(false);
      edges.add(row.edge);
      expect(row.kind).toBe(aggregate.kind);
      expect(within(model, aggregate.from, row.source.id), `${aggregate.id} source ${row.source.id}`).toBe(true);
      expect(within(model, aggregate.to, row.target.id), `${aggregate.id} target ${row.target.id}`).toBe(true);
      const { sourceTest: _s, targetTest: _t, ...rest } = row;
      expect(rest).toStrictEqual(await server.evidence(tree.analysis, row.edge));
    }
    offset += page.rows.length;
  } while (offset < total);
  expect(total).toBe(expectedMembers(aggregate, tests, tests));
  expect(edges.size).toBe(total);
  return { rows: edges.size, pages };
}

/**
 * Expansions chosen without looking at what they will show: each step opens
 * the shown group with the fewest things to reveal (files and `<Kind>`
 * groups come early), and every sixth step collapses the last group opened.
 * A refused cut (too large or too dense) is recorded and the set is kept.
 *
 * `steps` is a minimum. With `intoFile` the walk also goes on until it has
 * opened a file, however many folders the engine's tree puts first: how soon
 * that happens is a fact about the dataset, not about conservation.
 */
async function walk(name: string, steps: number, intoFile: boolean) {
  const { server, tree, model, edgesByKind } = await open(name);
  let expanded = canonical(tree.initialCut.expanded);
  const opened: number[] = [];
  const log: { step: number; action: string; group: string; kind: string; elements: Record<TestFilter, number> | null; refused?: string }[] = [];
  const cuts: CutResult[] = [];
  const at = async (set: number[]) => {
    const pair = {} as Record<TestFilter, CutResult>;
    for (const tests of ["exclude", "include"] as const) {
      const cut = await server.client.cut(tree, { expanded: set }, tests);
      checkCut(cut, model, edgesByKind, tests, set);
      pair[tests] = cut;
    }
    return pair;
  };
  let current = await at(expanded);
  cuts.push(current.exclude, current.include);
  let done = 0;
  const tried = new Set<number>();
  let filesOpened = 0;
  for (let step = 1; (done < steps || (intoFile && filesOpened === 0)) && step < steps * 4; step++) {
    let next: number[];
    let action: string;
    let group: number;
    const last = opened[opened.length - 1];
    if (step % 6 === 0 && last !== undefined) {
      group = last;
      next = collapseSet(model, expanded, group);
      action = "collapse";
    } else {
      const view = new CutModel(current.exclude);
      const candidates = [...view.shownGroups]
        .map((id) => model.groupById(id))
        .filter((g): g is NonNullable<typeof g> => g !== undefined && g.counts.revealed > 0 && !tried.has(g.index))
        .sort((a, b) => a.counts.revealed - b.counts.revealed || a.index - b.index);
      const choice = candidates[0];
      if (choice !== undefined) {
        group = choice.index;
        tried.add(group);
        next = expandSet(model, expanded, group);
        action = "expand";
      } else {
        // Nothing left to open (the README example's first view is already
        // complete): close the deepest expanded group instead.
        const deepest = [...expanded].sort((x, y) => (model.group(y)?.depth ?? 0) - (model.group(x)?.depth ?? 0) || y - x)[0];
        if (deepest === undefined) break;
        group = deepest;
        next = collapseSet(model, expanded, group);
        action = "collapse";
      }
    }
    const g = model.group(group);
    try {
      current = await at(next);
      cuts.push(current.exclude, current.include);
      expanded = next;
      if (action === "expand") {
        opened.push(group);
        if (g?.kind === "file") filesOpened += 1;
      }
      else if (opened[opened.length - 1] === group) opened.pop();
      done += 1;
      log.push({ step, action, group: g?.id ?? "", kind: g?.kind ?? "", elements: { exclude: current.exclude.elements.length, include: current.include.elements.length } });
    } catch (error) {
      if (!(error instanceof OverviewError) || !["cutTooLarge", "cutTooDense"].includes(error.kind)) throw error;
      log.push({ step, action, group: g?.id ?? "", kind: g?.kind ?? "", elements: null, refused: error.kind });
    }
  }
  return { server, tree, model, edgesByKind, log, done, cuts };
}

describe.skipIf(SERVERS === undefined)("R-8 acceptance on real repositories", () => {
  it.skipIf(!("plane" in servers))("AC1 (Plane): the first view, the hollow project, and apps/api expanded in place", async () => {
    const { server, tree, model, edgesByKind } = await open("plane");
    const initial = await server.client.cut(tree, { expanded: tree.initialCut.expanded }, "exclude");
    checkCut(initial, model, edgesByKind, "exclude", tree.initialCut.expanded);
    const shown = new CutModel(initial).shownGroups;
    for (const id of ["/apps/web", "/apps/api", "/apps/live", "/apps/space", "/apps/admin", "<table>"]) expect(shown.has(id), id).toBe(true);
    const packages = [...shown].filter((id) => id.startsWith("/packages/"));
    expect(packages.length).toBeGreaterThan(0);
    const admin = model.groupById("/apps/admin");
    expect(admin !== undefined && isHollowProject(admin)).toBe(true);
    const space = model.groupById("/apps/space");
    expect(space !== undefined && isHollowProject(space)).toBe(false);
    const api = model.indexOf("/apps/api") as number;
    const expanded = expandSet(model, canonical(tree.initialCut.expanded), api);
    const cut = await server.client.cut(tree, { expanded }, "exclude");
    checkCut(cut, model, edgesByKind, "exclude", expanded);
    const parent = model.group(api)!.region;
    const added = [...new CutModel(cut).shownGroups].filter((id) => !shown.has(id));
    expect(added.length).toBeGreaterThan(0);
    for (const id of added) {
      const g = model.groupById(id)!;
      expect(model.contains(api, g.index), id).toBe(true);
      const d = Math.hypot(g.region.x - parent.x, g.region.y - parent.y);
      expect(d + g.region.r, id).toBeLessThanOrEqual(parent.r * (1 + 1e-9));
    }
    record("AC1", {
      analysis: tree.analysis,
      initialExpanded: tree.initialCut.expanded,
      initialStep: tree.initialCut.step,
      initialElements: initial.elements.length,
      projects: [...shown].filter((id) => model.groupById(id)?.kind === "project").sort(),
      hollow: [...shown].filter((id) => { const g = model.groupById(id); return g !== undefined && isHollowProject(g); }).sort(),
      aggregates: initial.aggregates.map((a) => `${a.id} ${a.count}`),
      apiChildrenShown: added.length,
    });
  }, TIMEOUT);

  it.skipIf(!("autogpt" in servers))("AC2 (AutoGPT): 95 requests, 0 connected, 44 in tests; no frontend-to-backend HTTP aggregate", async () => {
    const { server, tree, model, edgesByKind } = await open("autogpt");
    const frontend = model.groupById("/autogpt_platform/frontend")!;
    const backend = model.groupById("/autogpt_platform/backend")!;
    expect(frontend).toBeDefined();
    expect(backend).toBeDefined();
    const figures = requestFigures(frontend.counts.requests);
    expect(figures.total.total).toBe(95);
    expect(figures.connected.total).toBe(0);
    expect(figures.total.test).toBe(44);
    const sets = [
      canonical(tree.initialCut.expanded),
      expandSet(model, canonical(tree.initialCut.expanded), frontend.index),
      expandSet(model, expandSet(model, canonical(tree.initialCut.expanded), frontend.index), backend.index),
    ];
    const seen: Record<string, number> = {};
    const inside = (end: Endpoint, root: number) =>
      end.type === "group" ? (model.indexOf(end.id) === root || model.contains(root, model.indexOf(end.id) ?? -1)) : within(model, { type: "group", id: model.group(root)!.id }, end.id);
    for (const set of sets) {
      for (const tests of ["exclude", "include"] as const) {
        const cut = await server.client.cut(tree, { expanded: set }, tests);
        checkCut(cut, model, edgesByKind, tests, set);
        const view = new CutModel(cut);
        if (view.shownGroups.has(frontend.id)) {
          const called = unconnectedRequests(model, view).find((u) => u.group.id === frontend.id);
          expect(called?.requests.total).toBe(95);
        }
        const false_ = cut.aggregates.filter((a) => a.kind === "http-call" && inside(a.from, frontend.index) && inside(a.to, backend.index));
        expect(false_).toEqual([]);
        seen[`${set.length}-${tests}`] = cut.aggregates.length;
      }
    }
    record("AC2", { frontend: frontend.id, requests: figures.total, connected: figures.connected.total, cutsChecked: Object.keys(seen).length, aggregatesPerCut: seen });
  }, TIMEOUT);

  for (const name of ["readme", "autogpt", "plane", "airflow"]) {
    it.skipIf(!(name in servers))(`AC4 (${name}): conservation over the initial cut and scripted expansions, both filters`, async () => {
      const steps = name === "readme" ? 6 : 22;
      const { log, done, tree } = await walk(name, steps, name !== "readme");
      // The README example has seven groups; its walk closes them one by one.
      expect(done).toBeGreaterThanOrEqual(name === "readme" ? 6 : 20);
      // The walk reaches into files (and so to symbols), not only folders.
      if (name !== "readme") expect(log.some((l) => l.action === "expand" && l.kind === "file" && l.elements !== null)).toBe(true);
      record(`AC4-${name}`, { analysis: tree.analysis, initialExpanded: tree.initialCut.expanded.length, initialStep: tree.initialCut.step, steps: done, refused: log.filter((l) => l.refused).length, log });
    }, TIMEOUT);
  }

  for (const [name, expandIds] of [["readme", []], ["autogpt", []], ["plane", [["/apps/api"]]]] as const) {
    it.skipIf(!(name in servers))(`AC5 (${name}): every member of every aggregate is its evidence, both filters`, async () => {
      const { server, tree, model, edgesByKind } = await open(name);
      const sets: number[][] = [canonical(tree.initialCut.expanded)];
      for (const ids of expandIds) {
        let set = canonical(tree.initialCut.expanded);
        for (const id of ids) set = expandSet(model, set, model.indexOf(id) as number);
        sets.push(set);
      }
      let rows = 0;
      let pages = 0;
      let aggregates = 0;
      for (const set of sets) {
        for (const tests of ["exclude", "include"] as const) {
          const cut = await server.client.cut(tree, { expanded: set }, tests);
          checkCut(cut, model, edgesByKind, tests, set);
          for (const aggregate of cut.aggregates) {
            const r = await checkMembers(server, tree, model, aggregate, tests);
            rows += r.rows;
            pages += r.pages;
            aggregates += 1;
          }
        }
      }
      expect(rows).toBeGreaterThan(0);
      record(`AC5-${name}`, { cuts: sets.length * 2, aggregates, pages, rows });
    }, TIMEOUT);
  }

  it.skipIf(!("airflow" in servers))("Airflow: the server's initial cut, as given", async () => {
    const { server, tree, model, edgesByKind } = await open("airflow");
    const cut = await server.client.cut(tree, { expanded: tree.initialCut.expanded }, "exclude");
    checkCut(cut, model, edgesByKind, "exclude", tree.initialCut.expanded);
    expect(cut.elements.length).toBe(tree.initialCut.elements);
    record("airflow", {
      analysis: tree.analysis,
      groups: tree.groups.length,
      nodes: tree.nodes.length,
      initialCut: { expanded: tree.initialCut.expanded.length, budget: tree.initialCut.budget, childThreshold: tree.initialCut.childThreshold, step: tree.initialCut.step, elements: tree.initialCut.elements, overBudget: tree.initialCut.overBudget },
      aggregates: cut.aggregates.length,
    });
  }, TIMEOUT);
});
