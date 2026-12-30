/**
 * Test support for the Architecture view (R-8 tests only; never imported by
 * the app).
 *
 * The payloads are real `cartograph-serve` answers for the overview fixture
 * repository (`src/overview/__fixtures__/`, written by
 * `experiment/browser-explorer/verify/overview_fixture.py`). `FakeClient`
 * holds every request open until a test answers it, so ordering, staleness
 * and cancellation are under the test's control.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { CutSelection, RequestOptions } from "../../overview/client";
import { parseCutResult, parseMembersPage, parseOverviewTree } from "../../overview/contract";
import type { CutResult, Endpoint, MembersPage, OverviewTree, TestFilter } from "../../overview/types";
import type { AnalysisId, AnalysisPayload, BlastResult, EvidenceRecord } from "../../session";
import type { AnalysisReport, TraceResult } from "../api";
import type { ArchitectureClient } from "./controller";
import { canonical } from "./model";

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../overview/__fixtures__/${name}`, import.meta.url)), "utf8"));

export const TREE: OverviewTree = parseOverviewTree(fixture("tree.json"));

export const CUT_NAMES = ["start", "mixed", "siblings", "files", "all"] as const;
export type CutName = (typeof CUT_NAMES)[number];

export function realCut(name: CutName, tests: TestFilter): CutResult {
  return parseCutResult(fixture(`cut-${name}-${tests}.json`));
}

/** Every members page the fixture generator saved, by request target. */
export function realMembers(tests: TestFilter): Record<string, MembersPage> {
  const raw = fixture(`members-mixed-${tests}.json`) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, parseMembersPage(v)]));
}

export const EVIDENCE = fixture("evidence-mixed.json") as Record<string, EvidenceRecord>;

/** R-9: the Explorer's own answers for the same analysis (scene, report, every TRACE and BLAST). */
export const EXPLORER = fixture("explorer-analysis.json") as AnalysisPayload;
export const REPORT = fixture("explorer-report.json") as AnalysisReport;
export const QUERIES = fixture("queries.json") as { trace: Record<string, TraceResult>; blast: Record<string, BlastResult> };
export const ERRORS = fixture("errors.json") as Record<string, { status: number; retryAfter: string | null; body: Record<string, unknown> }>;

/** The group index of a path id, e.g. `/web/shop`. */
export function idx(id: string): number {
  const group = TREE.groups.find((g) => g.id === id);
  if (group === undefined) throw new Error(`no group ${id}`);
  return group.index;
}

/**
 * A cut for `expanded`: the real answer when the fixture has one for that
 * set, otherwise the real `mixed` answer with its `expanded` echo replaced.
 * The second form is synthetic and only used where a test is about the
 * controller's state, not about what a cut contains.
 */
export function cutFor(expanded: readonly number[], tests: TestFilter): CutResult {
  const want = canonical(expanded).join(",");
  for (const name of CUT_NAMES) {
    const cut = realCut(name, tests);
    if (!cut.expandAll && canonical(cut.expanded).join(",") === want) return cut;
  }
  return { ...realCut("mixed", tests), expanded: canonical(expanded) };
}

interface Deferred<T> {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export interface Call {
  method: "tree" | "cut" | "members" | "evidence" | "trace" | "blast";
  args: unknown[];
  signal: AbortSignal | undefined;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

export class FakeClient implements ArchitectureClient {
  readonly calls: Call[] = [];

  private open<T>(method: Call["method"], args: unknown[], options?: RequestOptions): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const call: Call = {
        method,
        args,
        signal: options?.signal,
        settled: false,
        resolve: (v) => {
          call.settled = true;
          (resolve as Deferred<unknown>["resolve"])(v);
        },
        reject: (e) => {
          call.settled = true;
          reject(e);
        },
      };
      this.calls.push(call);
    });
  }

  tree(analysis: AnalysisId, options?: RequestOptions): Promise<OverviewTree> {
    return this.open("tree", [analysis], options);
  }

  cut(tree: OverviewTree, selection: CutSelection, tests: TestFilter, options?: RequestOptions): Promise<CutResult> {
    return this.open("cut", [tree, selection, tests], options);
  }

  members(
    tree: OverviewTree,
    key: { kind: string; from: Endpoint; to: Endpoint },
    tests: TestFilter,
    offset: number,
    limit: number,
    options?: RequestOptions,
  ): Promise<MembersPage> {
    return this.open("members", [tree, key, tests, offset, limit], options);
  }

  evidence(analysis: AnalysisId, edge: number): Promise<EvidenceRecord> {
    return this.open("evidence", [analysis, edge]);
  }

  trace(analysis: AnalysisId, node: number): Promise<TraceResult> {
    return this.open("trace", [analysis, node]);
  }

  blast(analysis: AnalysisId, node: number): Promise<BlastResult> {
    return this.open("blast", [analysis, node]);
  }

  /** The newest unsettled call of `method`. */
  last(method: Call["method"]): Call {
    const open = this.calls.filter((c) => c.method === method && !c.settled);
    const call = open[open.length - 1];
    if (call === undefined) throw new Error(`no open ${method} call`);
    return call;
  }

  count(method: Call["method"]): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** Answers the newest open cut request with `cutFor` its own set and filter. */
  serveCut(): CutResult {
    const call = this.last("cut");
    const selection = call.args[1] as { expanded: number[] };
    const cut = cutFor(selection.expanded, call.args[2] as TestFilter);
    call.resolve(cut);
    return cut;
  }
}

/** Lets pending promise callbacks run. */
export const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Timers under the test's control. */
export class ManualTimers {
  readonly pending: { callback: () => void; ms: number; handle: number }[] = [];
  private next = 1;
  set = (callback: () => void, ms: number): unknown => {
    const handle = this.next++;
    this.pending.push({ callback, ms, handle });
    return handle;
  };
  clear = (handle: unknown): void => {
    const i = this.pending.findIndex((p) => p.handle === handle);
    if (i >= 0) this.pending.splice(i, 1);
  };
  runAll(): void {
    const due = this.pending.splice(0);
    for (const p of due) p.callback();
  }
}
