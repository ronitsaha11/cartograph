/**
 * The Architecture view's state and requests (R-8).
 *
 * One controller per analysis. It lives in the Explorer shell, not in the
 * view, so switching to another view and back keeps the cut, the filter, the
 * selection, the history and the camera; a new analysis gets a new
 * controller, and anything still arriving for the old one is dropped.
 *
 * Requests:
 *
 * - **Newest wins.** Each cut request supersedes the one before it (which is
 *   cancelled); an answer is applied only if it is still the newest, belongs
 *   to this analysis and echoes the filter and expansion set asked for.
 * - **The last valid view stays.** A refused cut (too large, too dense,
 *   invalid, too long a request) leaves the cut on screen as it was, with
 *   the server's reason beside it. Nothing is trimmed to fit.
 * - **`busy` is retried** after the server's `Retry-After` (1 s by default),
 *   at most three times, then left for the user to retry.
 * - **Repeated cuts are cached** by filter and expansion set. An analysis is
 *   immutable (a refresh makes a new analysis and a new controller), so a
 *   cached cut stays the server's answer for as long as this controller lives.
 *
 * Camera: the cut change passed with each cut is what `camera.ts` reads.
 * Only "enter" and "collapse-all" fit; expanding, collapsing, going back and
 * changing the test filter leave the camera where it is.
 *
 * R-9 adds:
 *
 * - **Locate**: opens exactly the target's ancestors (and, for a symbol, its
 *   file) through the same cut requests, history and refusals, selects the
 *   target once that cut is shown, and then has the renderer frame it. A
 *   refused cut leaves the previous view, selection and camera.
 * - **TRACE and BLAST** through the Explorer's own `/api/trace` and
 *   `/api/blast`, unchanged. Only the newest query's answer for this
 *   analysis is kept; its symbols are counted by group once, and every cut
 *   reuses those counts. Nothing is queried again when the cut changes.
 */

import type { CutChange } from "../../overview/camera";
import { type CutSelection, groupsThatFit, OverviewError, type OverviewErrorDetail, type RequestOptions } from "../../overview/client";
import { ContractError } from "../../overview/contract";
import type { OverviewHandle } from "../../overview/renderer";
import type { AggregateEdge, CutResult, Endpoint, MemberRow, MembersPage, OverviewTree, TestFilter } from "../../overview/types";
import type { AnalysisId, BlastResult, EvidenceRecord } from "../../session";
import { ApiError, type TraceResult } from "../api";
import {
  canonical,
  collapseSet,
  CutModel,
  cutKey,
  ExpansionError,
  expandSet,
  expectedMembers,
  nearestVisible,
  sameSet,
  TreeModel,
} from "./model";
import { type LocateTarget, locateSet, NodeIndex, type QueryKind, reachedNodes, type SubtreeCounts, subtreeCounts } from "./navigation";

/** What the controller needs from the server. `OverviewClient` and `Api` provide it. */
export interface ArchitectureClient {
  tree(analysis: AnalysisId, options?: RequestOptions): Promise<OverviewTree>;
  cut(tree: OverviewTree, selection: CutSelection, tests: TestFilter, options?: RequestOptions): Promise<CutResult>;
  members(
    tree: OverviewTree,
    key: { kind: string; from: Endpoint; to: Endpoint },
    tests: TestFilter,
    offset: number,
    limit: number,
    options?: RequestOptions,
  ): Promise<MembersPage>;
  evidence(analysis: AnalysisId, edge: number): Promise<EvidenceRecord>;
  /** The Explorer's TRACE (`/api/trace`), unchanged: Rust's default depth and direction. */
  trace(analysis: AnalysisId, node: number): Promise<TraceResult>;
  /** The Explorer's BLAST (`/api/blast`), unchanged. */
  blast(analysis: AnalysisId, node: number): Promise<BlastResult>;
}

/** A refusal or failure, as the view shows it. */
export interface Problem {
  kind: string;
  status: number;
  message: string;
  hint?: string;
  /** Retrying the same request for this analysis cannot succeed. */
  final: boolean;
  /**
   * R-10.1: this request always gets this answer, so asking again unchanged
   * cannot succeed; a different request can (a smaller view). Set for the
   * cut refusals whose remedy is "change the request" (api-contract.md,
   * Errors): no Try again is offered for them.
   */
  deterministic?: boolean;
  detail?: OverviewErrorDetail;
  retryAfter?: number;
}

/** Overview refusals that are final for the analysis (api-contract.md, Errors). */
const FINAL = new Set(["repositoryTooWide", "repositoryTooDense", "overviewTooLarge", "noOverview"]);

/**
 * Cut refusals that the same request always gets (api-contract.md, Errors:
 * "Change the request"): over the element or relationship limit of one view,
 * a request too long to send, a set that is not a valid cut, a group not in
 * the analysis. `busy`, network failures and a mismatched answer are not:
 * they are worth trying again.
 */
export const DETERMINISTIC_CUT = new Set(["cutTooLarge", "cutTooDense", "selection-too-long", "invalidCut", "unknownGroup", "bad-request"]);

export function problemOf(error: unknown): Problem {
  if (error instanceof ContractError) {
    return {
      kind: "bad-response",
      status: 0,
      message: `The server's answer does not match the overview contract (${error.message}). Nothing from it is shown.`,
      final: true,
    };
  }
  if (error instanceof OverviewError) {
    return {
      kind: error.kind,
      status: error.status,
      message: error.message,
      hint: error.hint,
      final: FINAL.has(error.kind),
      detail: error.detail,
      retryAfter: error.retryAfter,
    };
  }
  if (error instanceof ApiError) {
    return { kind: error.kind, status: error.status, message: error.message, hint: error.hint, final: FINAL.has(error.kind) };
  }
  return { kind: "error", status: 0, message: "Something went wrong talking to the Cartograph server.", final: false };
}

function mismatch(message: string): Problem {
  return { kind: "bad-response", status: 0, message, final: false };
}

export type Selection =
  | { type: "none" }
  | { type: "group"; index: number }
  | { type: "aggregate"; id: string }
  | { type: "symbol"; id: number };

export type CameraState = { x: number; y: number; ratio: number; angle: number };

/** The cut on screen and why it is there. */
export interface Shown {
  cut: CutResult;
  model: CutModel;
  change: CutChange;
}

/** The members list of the selected aggregate. */
export interface MembersView {
  /** The aggregate as drawn in the cut the page was asked for. */
  aggregate: AggregateEdge;
  /** The filter that cut was drawn with, and the page asked for. */
  tests: TestFilter;
  offset: number;
  limit: number;
  page: MembersPage | null;
  loading: boolean;
  problem: Problem | null;
  /** Set when the server's member total differs from the aggregate's count. */
  totalMismatch: string | null;
}

/** One member's evidence record, opened from the members list. */
export interface EvidenceView {
  row: MemberRow;
  record: EvidenceRecord | null;
  loading: boolean;
  problem: Problem | null;
  /** Where to return: the aggregate and the page the row was on. */
  from: { aggregate: string; offset: number } | null;
}

/** A Locate in progress: the cut it needs, and what to select and frame once shown. */
export interface LocateView {
  target: LocateTarget;
  endpoint: Endpoint;
  /** `cutKey` of the cut that shows the target. */
  key: string;
  /** True once that cut is shown and the target selected: the view frames it next. */
  ready: boolean;
}

/** A TRACE or BLAST from one symbol, and its answer counted by group. */
export interface QueryView {
  kind: QueryKind;
  origin: number;
  status: "loading" | "ready" | "failed";
  result: TraceResult | BlastResult | null;
  /** The result's symbols, unique, without the origin. */
  nodes: number[];
  counts: SubtreeCounts | null;
  problem: Problem | null;
}

export interface PendingCut {
  expanded: number[];
  tests: TestFilter;
  change: CutChange;
  fromHistory: boolean;
  attempt: number;
  /** The group being expanded, or the target being located, when there is one (R-10.1, for recovery). */
  target?: LocateTarget;
}

/**
 * R-10.1: what can be done after a cut refusal that asking again cannot
 * change. The view on screen is always kept (`keep`).
 */
export type Recovery =
  /** Open only the way to the group that was being opened (or located), every other group collapsed. */
  | { type: "openOnly"; target: LocateTarget; group: number }
  /** The group alone is over the limit: select it, so the inspector shows what it holds, without opening it. */
  | { type: "details"; group: number }
  /** Back to the server's initial view. */
  | { type: "collapseAll" }
  /** Keep the view on screen (the last one the server sent). */
  | { type: "keep" };

export interface ArchitectureState {
  analysis: AnalysisId;
  phase: "idle" | "loading" | "ready" | "failed";
  tree: OverviewTree | null;
  model: TreeModel | null;
  /** Node and file membership from the tree (R-9). */
  nodes: NodeIndex | null;
  treeProblem: Problem | null;
  shown: Shown | null;
  pending: PendingCut | null;
  /** The last cut refusal. The view keeps `shown`. */
  cutProblem: Problem | null;
  /** The request `cutProblem` refused (R-10.1), for recovery; null with no refusal. */
  refused: PendingCut | null;
  /** Expansion sets shown before the current one, oldest first. */
  history: number[][];
  selection: Selection;
  members: MembersView | null;
  evidence: EvidenceView | null;
  /** Set while a `busy` refusal waits for its retry, in seconds. */
  retryingIn: number | null;
  locate: LocateView | null;
  query: QueryView | null;
}

/** Rows per members page. Bounded by the server's `limits.maxMembersPage`. */
export const MEMBERS_PAGE = 50;
/** How many `busy` refusals in a row are retried before the user is asked. */
export const BUSY_RETRIES = 3;
/** Cuts kept in the cache. */
export const CACHE_SIZE = 24;
/** Expansion sets kept for Back. */
export const HISTORY_SIZE = 100;

export interface ControllerOptions {
  analysis: AnalysisId;
  client: ArchitectureClient;
  /** A stale analysis: the Explorer loads the newest one. */
  onStale?: (error: unknown) => void;
  /** Timers, replaceable in tests. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** The state of a controller that has shown nothing yet, or has been disposed. */
function emptyState(analysis: AnalysisId): ArchitectureState {
  return {
    analysis,
    phase: "idle",
    tree: null,
    model: null,
    nodes: null,
    treeProblem: null,
    shown: null,
    pending: null,
    cutProblem: null,
    refused: null,
    history: [],
    selection: { type: "none" },
    members: null,
    evidence: null,
    retryingIn: null,
    locate: null,
    query: null,
  };
}

/** What a disposed controller is left with: every request fails, nothing is kept. */
const DISPOSED_CLIENT: ArchitectureClient = {
  tree: () => Promise.reject(new Error("disposed")),
  cut: () => Promise.reject(new Error("disposed")),
  members: () => Promise.reject(new Error("disposed")),
  evidence: () => Promise.reject(new Error("disposed")),
  trace: () => Promise.reject(new Error("disposed")),
  blast: () => Promise.reject(new Error("disposed")),
};
const IGNORE = (): void => undefined;

export class ArchitectureController {
  /** The analysis this controller belongs to, for its whole life. */
  readonly analysis: AnalysisId;
  private state: ArchitectureState;
  // Not readonly: `dispose()` drops both, so nothing the owner passed in is
  // reachable through a disposed controller (R-10.1).
  private client: ArchitectureClient;
  private onStale: (error: unknown) => void;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly listeners = new Set<() => void>();
  private readonly cache = new Map<string, CutResult>();
  private disposed = false;
  private treeSeq = 0;
  private cutSeq = 0;
  private membersSeq = 0;
  private evidenceSeq = 0;
  private querySeq = 0;
  private cutAbort: AbortController | null = null;
  private membersAbort: AbortController | null = null;
  private treeAbort: AbortController | null = null;
  private retryTimer: unknown = null;
  private handle: OverviewHandle | null = null;
  private camera: CameraState | null = null;
  /** The last request that failed, for "Try again". */
  private lastFailed: PendingCut | null = null;

  constructor(options: ControllerOptions) {
    this.analysis = options.analysis;
    this.client = options.client;
    this.onStale = options.onStale ?? IGNORE;
    this.setTimer = options.setTimer ?? ((callback, ms) => window.setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => window.clearTimeout(handle as number));
    this.state = emptyState(options.analysis);
  }

  // ── Subscription ─────────────────────────────────────────────────────

  getState = (): ArchitectureState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<ArchitectureState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** True once `dispose()` has run. */
  isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Ends this controller (R-10.1). Everything in flight is cancelled and any
   * later answer is ignored, so an old analysis can never update the view or
   * report a stale refusal. Everything it held is released: the tree, its
   * indexes, the cut on screen and the cached cuts, the selection, the
   * members and evidence, the renderer handle, the saved camera, and the
   * client and stale callback its owner passed in. A disposed controller is
   * empty: if anything still refers to it, it keeps nothing of the analysis
   * alive.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cutAbort?.abort();
    this.membersAbort?.abort();
    this.treeAbort?.abort();
    this.cutAbort = null;
    this.membersAbort = null;
    this.treeAbort = null;
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    // Answers still on their way compare their sequence number with these.
    this.treeSeq += 1;
    this.cutSeq += 1;
    this.membersSeq += 1;
    this.evidenceSeq += 1;
    this.querySeq += 1;
    this.listeners.clear();
    this.handle = null;
    this.camera = null;
    this.lastFailed = null;
    this.cache.clear();
    this.client = DISPOSED_CLIENT;
    this.onStale = IGNORE;
    // Not announced: the listeners are gone, and the owner has already moved on.
    this.state = emptyState(this.analysis);
  }

  // ── The renderer and its camera ──────────────────────────────────────

  attach(handle: OverviewHandle | null): void {
    this.handle = handle;
  }

  /** The camera to return to when the view is entered again; null on first entry. */
  savedCamera(): CameraState | null {
    return this.camera;
  }

  saveCamera(camera: CameraState): void {
    this.camera = camera;
  }

  /** An explicit Fit (camera rule 3). */
  fit(): void {
    this.handle?.fit();
  }

  zoom(direction: "in" | "out"): void {
    this.handle?.zoom(direction);
  }

  // ── The tree ─────────────────────────────────────────────────────────

  /** Entering the view: loads the tree and the server's initial cut, once. */
  enter(): void {
    const { phase, treeProblem } = this.state;
    if (phase === "idle" || (phase === "failed" && treeProblem !== null && !treeProblem.final)) {
      void this.loadTree(0);
    }
  }

  private async loadTree(attempt: number): Promise<void> {
    const seq = ++this.treeSeq;
    this.treeAbort?.abort();
    const abort = new AbortController();
    this.treeAbort = abort;
    this.set({ phase: "loading", treeProblem: null, retryingIn: null });
    try {
      const tree = await this.client.tree(this.state.analysis, { signal: abort.signal });
      if (this.disposed || seq !== this.treeSeq) return;
      if (tree.analysis !== this.state.analysis) {
        this.set({ phase: "failed", treeProblem: mismatch("The server sent the overview of a different analysis. Nothing from it is shown.") });
        return;
      }
      const model = new TreeModel(tree);
      this.set({ phase: "ready", tree, model, nodes: new NodeIndex(model) });
      this.requestCut(tree.initialCut.expanded, "exclude", "enter", false);
    } catch (error) {
      if (this.disposed || seq !== this.treeSeq || abort.signal.aborted) return;
      const problem = problemOf(error);
      if (problem.kind === "staleSelection") {
        this.onStale(error);
      }
      if (problem.kind === "busy" && attempt < BUSY_RETRIES) {
        this.scheduleRetry(problem, () => void this.loadTree(attempt + 1));
        return;
      }
      this.set({ phase: "failed", treeProblem: problem });
    }
  }

  // ── Cuts ─────────────────────────────────────────────────────────────

  /** The expansion set and filter the next change starts from: the newest asked for. */
  private base(): { expanded: number[]; tests: TestFilter } | null {
    const { pending, shown } = this.state;
    if (pending !== null) return { expanded: pending.expanded, tests: pending.tests };
    if (shown !== null) return { expanded: canonical(shown.cut.expanded), tests: shown.cut.tests };
    return null;
  }

  /** The filter the user last chose (shown, or on its way). */
  activeTests(): TestFilter {
    return this.base()?.tests ?? "exclude";
  }

  expand(index: number): void {
    const base = this.base();
    const model = this.state.model;
    if (base === null || model === null) return;
    let next: number[];
    try {
      next = expandSet(model, base.expanded, index);
    } catch (error) {
      if (error instanceof ExpansionError) {
        this.set({ cutProblem: { kind: "invalidCut", status: 0, message: error.message, final: false, deterministic: true }, refused: null });
        return;
      }
      throw error;
    }
    this.requestCut(next, base.tests, "expand", false, 0, { type: "group", index });
  }

  collapse(index: number): void {
    const base = this.base();
    const model = this.state.model;
    if (base === null || model === null || index === 0) return;
    this.requestCut(collapseSet(model, base.expanded, index), base.tests, "collapse", false);
  }

  /** Back to the server's initial cut, and fit (camera rule 2). */
  collapseAll(): void {
    const { tree } = this.state;
    const base = this.base();
    if (tree === null) return;
    const tests = base?.tests ?? "exclude";
    const target = canonical(tree.initialCut.expanded);
    const shown = this.state.shown;
    if (this.state.pending === null && shown !== null && shown.cut.tests === tests && sameSet(shown.cut.expanded, target)) {
      // Already the initial cut: Collapse all is then only its fit.
      this.handle?.fit();
      return;
    }
    this.requestCut(target, tests, "collapse-all", false);
  }

  /** Returns to the previous expansion set, under the current filter. */
  back(): void {
    const { history } = this.state;
    const base = this.base();
    const previous = history[history.length - 1];
    if (previous === undefined || base === null) return;
    const opens = previous.some((i) => !base.expanded.includes(i));
    this.requestCut(previous, base.tests, opens ? "expand" : "collapse", true);
  }

  /** Include or exclude relationships that involve test paths. The camera does not move. */
  setTests(tests: TestFilter): void {
    const base = this.base();
    if (base === null || base.tests === tests) return;
    this.requestCut(base.expanded, tests, "test-filter", false);
  }

  /**
   * Repeats the last failed request (or the tree, if that failed), when
   * repeating it can succeed: never after a refusal that is final for the
   * analysis, or one the same request always gets (R-10.1).
   */
  retry(): void {
    if (this.state.phase === "failed") {
      if (this.state.treeProblem?.final === true) return;
      void this.loadTree(0);
      return;
    }
    const failed = this.lastFailed;
    if (failed !== null && this.state.cutProblem?.deterministic !== true) {
      this.requestCut(failed.expanded, failed.tests, failed.change, failed.fromHistory, 0, failed.target);
    }
  }

  /** Dismisses a cut refusal; the view on screen is unchanged. */
  dismissProblem(): void {
    this.set({ cutProblem: null, refused: null });
  }

  /**
   * R-10.1: what can be done after the refusal on screen, when asking again
   * cannot change it. Opening only the way to the group (or target) that was
   * refused, if that is a different, smaller request; selecting a refused
   * group to see what it holds, when it alone was too much; Collapse all, unless the
   * initial view is on screen; and keeping the view on screen.
   */
  recoveries(): Recovery[] {
    const { cutProblem, refused, model, nodes, tree, shown } = this.state;
    if (cutProblem === null || cutProblem.deterministic !== true || model === null || tree === null) return [];
    const out: Recovery[] = [];
    const target = refused?.target;
    if (target !== undefined && nodes !== null && refused !== null) {
      const only = this.onlySet(target);
      const group = target.type === "group" ? target.index : (nodes.leafOf(target.id) ?? null);
      if (only !== null && !sameSet(only, refused.expanded)) {
        if (group !== null) out.push({ type: "openOnly", target, group });
      } else if (group !== null && group !== 0) {
        out.push({ type: "details", group });
      }
    }
    const initial = canonical(tree.initialCut.expanded);
    if (shown === null || !sameSet(canonical(shown.cut.expanded), initial)) out.push({ type: "collapseAll" });
    out.push({ type: "keep" });
    return out;
  }

  /** Applies a recovery from `recoveries()`. */
  recover(recovery: Recovery): void {
    const base = this.base();
    switch (recovery.type) {
      case "openOnly": {
        const only = this.onlySet(recovery.target);
        const { model } = this.state;
        if (only === null || base === null || model === null) return;
        // Shown as a Locate: once the view arrives, the target is selected and framed.
        const target = recovery.target;
        const endpoint: Endpoint = target.type === "group" ? { type: "group", id: model.group(target.index)?.id ?? "/" } : { type: "symbol", id: target.id };
        this.set({ locate: { target, endpoint, key: cutKey(base.tests, only), ready: false }, cutProblem: null, refused: null });
        this.requestCut(only, base.tests, "locate", false, 0, target);
        return;
      }
      case "details":
        this.set({ cutProblem: null, refused: null });
        this.select({ type: "group", index: recovery.group });
        return;
      case "collapseAll":
        this.set({ cutProblem: null, refused: null });
        this.collapseAll();
        return;
      case "keep":
        this.dismissProblem();
        return;
    }
  }

  /** The smallest view that shows `target`: only its way open, every other group collapsed. */
  private onlySet(target: LocateTarget): number[] | null {
    const { nodes, model } = this.state;
    if (nodes === null || model === null) return null;
    if (target.type === "symbol") return locateSet(nodes, [], target);
    if (model.group(target.index) === undefined) return null;
    return canonical([...model.ancestors(target.index), target.index]);
  }

  private requestCut(expanded: readonly number[], tests: TestFilter, change: CutChange, fromHistory: boolean, attempt = 0, target?: LocateTarget): void {
    const tree = this.state.tree;
    if (tree === null || this.disposed) return;
    const set = canonical(expanded);
    const key = cutKey(tests, set);
    const { pending } = this.state;
    if (attempt === 0 && pending !== null && cutKey(pending.tests, pending.expanded) === key) {
      return; // The same cut is already on its way.
    }
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
    this.cutAbort?.abort();
    this.cutAbort = null;
    const seq = ++this.cutSeq;
    const request: PendingCut = { expanded: set, tests, change, fromHistory, attempt, ...(target === undefined ? {} : { target }) };

    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.lastFailed = null;
      this.set({ pending: null, cutProblem: null, refused: null, retryingIn: null, ...this.applied(cached, request) });
      this.afterApply();
      this.afterLocate(key);
      return;
    }

    const abort = new AbortController();
    this.cutAbort = abort;
    this.set({ pending: request, cutProblem: null, refused: null, retryingIn: null });
    this.client.cut(tree, { expanded: set }, tests, { signal: abort.signal }).then(
      (cut) => {
        if (this.disposed || seq !== this.cutSeq) return;
        const echo =
          cut.analysis !== this.state.analysis
            ? "The server sent a view of a different analysis. It is not shown."
            : cut.tests !== tests || !sameSet(cut.expanded, set)
              ? "The server answered for a different view than the one asked for. It is not shown."
              : null;
        if (echo !== null) {
          this.lastFailed = request;
          this.set({ pending: null, cutProblem: mismatch(echo), locate: null });
          return;
        }
        this.cache.set(key, cut);
        if (this.cache.size > CACHE_SIZE) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.lastFailed = null;
        this.set({ pending: null, cutProblem: null, refused: null, ...this.applied(cut, request) });
        this.afterApply();
        this.afterLocate(key);
      },
      (error: unknown) => {
        if (this.disposed || seq !== this.cutSeq || abort.signal.aborted) return;
        const problem = problemOf(error);
        if (problem.kind === "staleSelection") {
          // The Explorer loads the newest analysis; a Locate waiting for this cut ends here (R-9).
          this.set({ pending: null, locate: null });
          this.onStale(error);
          return;
        }
        if (problem.kind === "busy" && attempt < BUSY_RETRIES) {
          this.scheduleRetry(problem, () => this.requestCut(set, tests, change, fromHistory, attempt + 1, target));
          return;
        }
        if (problem.kind === "selection-too-long") {
          const digits = String(Math.max(...set, 0)).length;
          const fit = groupsThatFit(tree.analysis, tests, tree.limits.maxRequestTarget, digits);
          problem.hint = `About ${fit.toLocaleString("en-US")} expanded groups of this size fit in one request. The view below is unchanged; collapse some groups and try again.`;
        }
        this.lastFailed = request;
        // R-10.1: the same request always gets this answer; offer a different one instead.
        const deterministic = DETERMINISTIC_CUT.has(problem.kind);
        if (deterministic) problem.deterministic = true;
        // A refused Locate selects and frames nothing: the view stays as it was.
        this.set({ pending: null, cutProblem: problem, refused: deterministic ? request : null, locate: null });
      },
    );
  }

  private scheduleRetry(problem: Problem, again: () => void): void {
    const seconds = problem.retryAfter ?? 1;
    this.set({ retryingIn: seconds });
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      again();
    }, seconds * 1000);
  }

  /** The state after showing `cut`: history, selection kept where it still means something. */
  private applied(cut: CutResult, request: PendingCut): Partial<ArchitectureState> {
    const previous = this.state.shown;
    let history = this.state.history;
    if (request.fromHistory) {
      const top = history[history.length - 1];
      if (top !== undefined && sameSet(top, cut.expanded)) history = history.slice(0, -1);
    } else if (
      previous !== null &&
      request.change !== "test-filter" &&
      request.change !== "enter" &&
      !sameSet(previous.cut.expanded, cut.expanded)
    ) {
      history = [...history, canonical(previous.cut.expanded)].slice(-HISTORY_SIZE);
    }
    const model = new CutModel(cut);
    const shown: Shown = { cut, model, change: request.change };
    return { shown, history, selection: this.reconcile(this.state.selection, model) };
  }

  /** Keeps a selection that still means something in `cut`, or moves it to where it now is. */
  private reconcile(selection: Selection, cut: CutModel): Selection {
    const tree = this.state.model;
    if (tree === null) return { type: "none" };
    switch (selection.type) {
      case "none":
        return selection;
      case "group": {
        const group = tree.group(selection.index);
        if (group === undefined) return { type: "none" };
        return { type: "group", index: nearestVisible(tree, cut, selection.index) };
      }
      case "aggregate": {
        const kept =
          cut.cut.aggregates.some((a) => a.id === selection.id) ||
          cut.cut.hiddenRelationships.some((h) => h.id === selection.id);
        return kept ? selection : { type: "none" };
      }
      case "symbol": {
        if (cut.shownSymbols.has(selection.id)) return selection;
        const node = tree.tree.nodes.find((n) => n.id === selection.id);
        const leaf = node === undefined ? undefined : tree.indexOf(node.group);
        return leaf === undefined ? { type: "none" } : { type: "group", index: nearestVisible(tree, cut, leaf) };
      }
    }
  }

  /** After a new cut: the selected aggregate's members follow its new figures and filter. */
  private afterApply(): void {
    const { selection, shown, members } = this.state;
    if (selection.type !== "aggregate" || shown === null) {
      if (members !== null) this.set({ members: null });
      return;
    }
    const aggregate = shown.cut.aggregates.find((a) => a.id === selection.id);
    if (aggregate === undefined) {
      if (members !== null) this.set({ members: null });
      return;
    }
    if (members === null || members.aggregate.id !== aggregate.id || members.tests !== shown.cut.tests) {
      // A new filter: the list starts again at its first page.
      this.loadMembers(aggregate, 0);
    } else if (members.aggregate !== aggregate) {
      // The same key under the same filter has the same members (an analysis
      // is immutable), so the page stays; the aggregate's figures follow the
      // new cut, and the member total is checked against them again.
      const expected = expectedMembers(aggregate, shown.cut.tests, members.tests);
      const totalMismatch =
        members.page === null || members.page.total === expected
          ? null
          : `The server lists ${members.page.total.toLocaleString("en-US")} members, but the aggregate counts ${expected.toLocaleString("en-US")}. Both figures are shown as the server sent them.`;
      this.set({ members: { ...members, aggregate, totalMismatch } });
    }
  }

  // ── Locate (R-9) ─────────────────────────────────────────────────────

  /**
   * Shows `target` in context: opens exactly the groups it needs (its
   * ancestors; for a symbol, also its file), from the cut on screen or on
   * its way, keeping every other group as it is. Selects it and frames it
   * once that cut is shown. The camera does not fit.
   */
  locate(target: LocateTarget): void {
    const base = this.base();
    const { nodes, model, shown, pending } = this.state;
    if (base === null || nodes === null || model === null) return;
    const next = locateSet(nodes, base.expanded, target);
    if (next === null) {
      this.set({ cutProblem: { kind: "unknownTarget", status: 0, message: "That part is not in this analysis's overview, so it cannot be located.", final: false, deterministic: true }, refused: null });
      return;
    }
    const group = target.type === "group" ? model.group(target.index) : undefined;
    const endpoint: Endpoint = target.type === "group" ? { type: "group", id: group?.id ?? "/" } : { type: "symbol", id: target.id };
    const key = cutKey(base.tests, next);
    this.set({ locate: { target, endpoint, key, ready: false }, cutProblem: null, refused: null });
    if (pending === null && shown !== null && cutKey(shown.cut.tests, canonical(shown.cut.expanded)) === key) {
      // Already on screen: select it and frame it.
      this.afterLocate(key);
      return;
    }
    this.requestCut(next, base.tests, "locate", false, 0, target);
  }

  /** After a cut is shown: if it is the one a Locate waits for, select the target. */
  private afterLocate(key: string): void {
    const locate = this.state.locate;
    if (locate === null) return;
    if (locate.key !== key) {
      // Another view replaced the one Locate asked for.
      this.set({ locate: null });
      return;
    }
    const target = locate.target;
    this.select(target.type === "group" ? { type: "group", index: target.index } : { type: "symbol", id: target.id });
    this.set({ locate: { ...locate, ready: true } });
  }

  /** Frames the located target (camera rule 6). Called by the view once the cut is drawn. */
  frameLocated(): void {
    const locate = this.state.locate;
    if (locate === null || !locate.ready) return;
    this.handle?.locate(locate.endpoint);
    this.set({ locate: null });
  }

  // ── TRACE and BLAST (R-9) ────────────────────────────────────────────

  /**
   * Runs the Explorer's TRACE or BLAST from `node`, as the flat views do.
   * The newest query wins; an answer for another analysis is refused.
   */
  query(kind: QueryKind, node: number): void {
    const current = this.state.query;
    if (current !== null && current.status === "loading" && current.kind === kind && current.origin === node) return;
    const seq = ++this.querySeq;
    const analysis = this.state.analysis;
    this.set({ query: { kind, origin: node, status: "loading", result: null, nodes: [], counts: null, problem: null } });
    const asked: Promise<TraceResult | BlastResult> = kind === "trace" ? this.client.trace(analysis, node) : this.client.blast(analysis, node);
    asked.then(
      (result) => {
        if (this.disposed || seq !== this.querySeq) return;
        const origin = kind === "trace" ? (result as TraceResult).from : (result as BlastResult).target;
        if (result.analysis !== analysis || origin !== node) {
          this.set({ query: { kind, origin: node, status: "failed", result: null, nodes: [], counts: null, problem: mismatch("The server answered for a different analysis or part. Nothing from it is shown.") } });
          return;
        }
        const reached = reachedNodes(kind, result);
        const nodes = this.state.nodes;
        this.set({
          query: { kind, origin: node, status: "ready", result, nodes: reached.nodes, counts: nodes === null ? null : subtreeCounts(nodes, reached.nodes), problem: null },
        });
      },
      (error: unknown) => {
        if (this.disposed || seq !== this.querySeq) return;
        const problem = problemOf(error);
        if (problem.kind === "staleSelection") this.onStale(error);
        this.set({ query: { kind, origin: node, status: "failed", result: null, nodes: [], counts: null, problem } });
      },
    );
  }

  /** Clears the TRACE or BLAST shown; an answer still on its way is dropped. */
  clearQuery(): void {
    this.querySeq += 1;
    this.set({ query: null });
  }

  // ── Selection, members and evidence ──────────────────────────────────

  select(selection: Selection): void {
    this.membersAbort?.abort();
    this.membersSeq += 1;
    this.evidenceSeq += 1;
    this.set({ selection, members: null, evidence: null });
    if (selection.type === "aggregate") {
      const aggregate = this.state.shown?.cut.aggregates.find((a) => a.id === selection.id);
      if (aggregate !== undefined) this.loadMembers(aggregate, 0);
    }
  }

  /** Another page of the selected aggregate's members. */
  page(offset: number): void {
    const members = this.state.members;
    if (members === null) return;
    this.loadMembers(members.aggregate, offset);
  }

  private loadMembers(aggregate: AggregateEdge, offset: number, attempt = 0): void {
    const { tree, shown } = this.state;
    if (tree === null || shown === null) return;
    const tests = shown.cut.tests;
    const limit = Math.max(1, Math.min(MEMBERS_PAGE, tree.limits.maxMembersPage));
    this.membersAbort?.abort();
    const abort = new AbortController();
    this.membersAbort = abort;
    const seq = ++this.membersSeq;
    const previous = this.state.members;
    const keep = previous !== null && previous.aggregate.id === aggregate.id && previous.tests === tests ? previous.page : null;
    this.set({
      members: { aggregate, tests, offset, limit, page: keep, loading: true, problem: null, totalMismatch: null },
    });
    const key = { kind: aggregate.kind, from: aggregate.from, to: aggregate.to };
    this.client.members(tree, key, tests, offset, limit, { signal: abort.signal }).then(
      (page) => {
        if (this.disposed || seq !== this.membersSeq) return;
        if (page.analysis !== this.state.analysis) {
          this.set({
            members: { aggregate, tests, offset, limit, page: null, loading: false, problem: mismatch("The server sent members of a different analysis. They are not shown."), totalMismatch: null },
          });
          return;
        }
        const expected = expectedMembers(aggregate, shown.cut.tests, tests);
        const totalMismatch =
          page.total === expected
            ? null
            : `The server lists ${page.total.toLocaleString("en-US")} members, but the aggregate counts ${expected.toLocaleString("en-US")}. Both figures are shown as the server sent them.`;
        this.set({ members: { aggregate, tests, offset, limit, page, loading: false, problem: null, totalMismatch } });
      },
      (error: unknown) => {
        if (this.disposed || seq !== this.membersSeq || abort.signal.aborted) return;
        const problem = problemOf(error);
        if (problem.kind === "staleSelection") {
          this.onStale(error);
        }
        if (problem.kind === "busy" && attempt < BUSY_RETRIES) {
          this.scheduleRetry(problem, () => {
            this.set({ retryingIn: null });
            this.loadMembers(aggregate, offset, attempt + 1);
          });
          return;
        }
        // No row is ever made up: a failed page shows the failure, not rows.
        this.set({ members: { aggregate, tests, offset, limit, page: null, loading: false, problem, totalMismatch: null } });
      },
    );
  }

  /**
   * Opens a member's evidence through `/api/evidence`, the Explorer's own
   * evidence lookup, and shows it only if it is that edge's record.
   */
  openEvidence(row: MemberRow): void {
    const seq = ++this.evidenceSeq;
    const members = this.state.members;
    const from = members === null ? null : { aggregate: members.aggregate.id, offset: members.offset };
    this.set({ evidence: { row, record: null, loading: true, problem: null, from } });
    this.client.evidence(this.state.analysis, row.edge).then(
      (record) => {
        if (this.disposed || seq !== this.evidenceSeq) return;
        const same = record.analysis === this.state.analysis && record.edge === row.edge && record.kind === row.kind;
        this.set({
          evidence: same
            ? { row, record, loading: false, problem: null, from }
            : { row, record: null, loading: false, problem: mismatch("The evidence returned is for a different relationship. It is not shown."), from },
        });
      },
      (error: unknown) => {
        if (this.disposed || seq !== this.evidenceSeq) return;
        const problem = problemOf(error);
        if (problem.kind === "staleSelection") this.onStale(error);
        this.set({ evidence: { row, record: null, loading: false, problem, from } });
      },
    );
  }

  /** Back from a member's evidence to the aggregate's list, on the same page. */
  closeEvidence(): void {
    this.evidenceSeq += 1;
    this.set({ evidence: null });
  }
}
