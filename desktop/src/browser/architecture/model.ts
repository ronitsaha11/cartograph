/**
 * The Architecture view's model (R-8): pure functions over the R-6 payloads.
 *
 * Nothing here decides what a cut contains. The server decides that; this
 * module only
 *
 * - keeps the **expansion set** valid: every expanded group's ancestors are
 *   expanded too ("ancestor-closed", 13.1 §3.3), using the tree's own parent
 *   links, never path prefixes;
 * - names where a group sits (the breadcrumb), from the same parent links;
 * - says whether a group is on screen, opened up, or inside a collapsed one;
 * - reads figures the payload already holds, adding only the per-status
 *   request counts the tree lists separately (to state "289 requests") and
 *   checking, never repairing, the server's per-kind conservation.
 *
 * No path-test rule lives here: test classes come from the payload
 * (`path-test/1`, computed in Rust).
 */

import type {
  AggregateEdge,
  CutResult,
  Endpoint,
  HiddenRelationship,
  KindTotals,
  OverviewGroup,
  OverviewTree,
  Requests,
  SplitCounts,
  TestFilter,
} from "../../overview/types";
import type { EndpointNames } from "../../overview/presentation";

/** The tree's structure by index, built once per tree. */
export class TreeModel {
  readonly tree: OverviewTree;
  /** The index of each group's parent; -1 for the repository. */
  readonly parent: readonly number[];
  /** Each group's children, by index, in tree order. */
  readonly children: readonly (readonly number[])[];
  private readonly byId: ReadonlyMap<string, number>;

  constructor(tree: OverviewTree) {
    this.tree = tree;
    const byId = new Map<string, number>();
    for (const group of tree.groups) byId.set(group.id, group.index);
    this.byId = byId;
    const children: number[][] = tree.groups.map(() => []);
    this.parent = tree.groups.map((group) => {
      if (group.parent === null) return -1;
      const p = byId.get(group.parent);
      if (p === undefined) return -1;
      children[p]?.push(group.index);
      return p;
    });
    this.children = children;
  }

  group(index: number): OverviewGroup | undefined {
    return this.tree.groups[index];
  }

  indexOf(id: string): number | undefined {
    return this.byId.get(id);
  }

  groupById(id: string): OverviewGroup | undefined {
    const index = this.byId.get(id);
    return index === undefined ? undefined : this.tree.groups[index];
  }

  /** The group's ancestors, nearest first, ending at the repository. */
  ancestors(index: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>([index]);
    let p = this.parent[index] ?? -1;
    while (p >= 0 && !seen.has(p)) {
      out.push(p);
      seen.add(p);
      p = this.parent[p] ?? -1;
    }
    return out;
  }

  /** True when `ancestor` contains `index` (strictly). */
  contains(ancestor: number, index: number): boolean {
    return this.ancestors(index).includes(ancestor);
  }

  /** The nearest enclosing project, for a nested project's context. */
  enclosingProject(index: number): OverviewGroup | undefined {
    for (const a of this.ancestors(index)) {
      const group = this.tree.groups[a];
      if (group?.kind === "project") return group;
    }
    return undefined;
  }
}

/** How ends are named in sentences: groups from the tree, symbols from the analysis. */
export function endpointNames(model: TreeModel | null, symbolLabel: (id: number) => string | undefined): EndpointNames {
  return {
    group: (id) => model?.groupById(id),
    symbol: (id) => symbolLabel(id),
  };
}

// ── Expansion sets ─────────────────────────────────────────────────────

/**
 * The canonical form of an expansion set: distinct, ascending, without the
 * repository (index 0, which is always open). Groups are listed parents
 * first, so ascending order also lists every ancestor before its group.
 */
export function canonical(expanded: Iterable<number>): number[] {
  return [...new Set(expanded)].filter((i) => i !== 0).sort((a, b) => a - b);
}

/** The groups of `expanded` whose parent is not expanded: empty when the set is valid. */
export function unclosed(model: TreeModel, expanded: readonly number[]): number[] {
  const open = new Set([0, ...expanded]);
  return expanded.filter((i) => {
    const p = model.parent[i];
    return p === undefined || p < 0 || !open.has(p);
  });
}

/** Whether every expanded group's ancestors are expanded (the repository is implied). */
export function isAncestorClosed(model: TreeModel, expanded: readonly number[]): boolean {
  return expanded.every((i) => i > 0 && i < model.tree.groups.length) && unclosed(model, expanded).length === 0;
}

/** Thrown for an expansion the tree does not allow; the request is never sent. */
export class ExpansionError extends Error {}

/**
 * `expanded` with `index` opened. The group must be inside the expanded
 * region (its parent open), so the result stays ancestor-closed.
 */
export function expandSet(model: TreeModel, expanded: readonly number[], index: number): number[] {
  if (model.group(index) === undefined) {
    throw new ExpansionError(`Group ${index} is not part of this overview.`);
  }
  const open = new Set([0, ...expanded]);
  const parent = model.parent[index] ?? -1;
  if (index !== 0 && (parent < 0 || !open.has(parent))) {
    throw new ExpansionError("A group can be expanded only when the group containing it is expanded.");
  }
  return canonical([...expanded, index]);
}

/**
 * `expanded` with `index` closed, and with every expanded group inside it
 * closed too, so the result stays ancestor-closed.
 */
export function collapseSet(model: TreeModel, expanded: readonly number[], index: number): number[] {
  return canonical(expanded.filter((i) => i !== index && !model.contains(index, i)));
}

/** A cut's cache and history key: the filter and the canonical set. */
export function cutKey(tests: TestFilter, expanded: readonly number[]): string {
  return `${tests}|${canonical(expanded).join(",")}`;
}

/** Whether two expansion sets are the same set. */
export function sameSet(a: readonly number[], b: readonly number[]): boolean {
  const x = canonical(a);
  const y = canonical(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

// ── Where things are ───────────────────────────────────────────────────

/** How a group appears in a cut. */
export type GroupDisplay = "shown" | "opened" | "inside-collapsed";

/** Group ids shown as elements, and the expanded set, of one cut. */
export class CutModel {
  readonly cut: CutResult;
  readonly shownGroups: ReadonlySet<string>;
  readonly shownSymbols: ReadonlySet<number>;
  readonly opened: ReadonlySet<number>;

  constructor(cut: CutResult) {
    this.cut = cut;
    const groups = new Set<string>();
    const symbols = new Set<number>();
    for (const element of cut.elements) {
      if (element.type === "group") groups.add(element.id);
      else symbols.add(element.id);
    }
    this.shownGroups = groups;
    this.shownSymbols = symbols;
    this.opened = new Set([0, ...cut.expanded]);
  }

  display(group: OverviewGroup): GroupDisplay {
    if (this.shownGroups.has(group.id)) return "shown";
    if (this.cut.expandAll || this.opened.has(group.index)) return "opened";
    return "inside-collapsed";
  }

  isShown(end: Endpoint): boolean {
    return end.type === "group" ? this.shownGroups.has(end.id) : this.shownSymbols.has(end.id);
  }
}

/**
 * The group a selection falls back to when its own element left the view:
 * the nearest ancestor (or the group itself) that is on screen or opened.
 */
export function nearestVisible(model: TreeModel, cut: CutModel, index: number): number {
  for (const candidate of [index, ...model.ancestors(index)]) {
    const group = model.group(candidate);
    if (group !== undefined && cut.display(group) !== "inside-collapsed") return candidate;
  }
  return 0;
}

/** One breadcrumb step. */
export interface Crumb {
  index: number;
  label: string;
  kind: OverviewGroup["kind"];
}

/** The repository down to `index`, from the tree's parent links. */
export function breadcrumb(model: TreeModel, index: number): Crumb[] {
  const chain = [index, ...model.ancestors(index)].reverse();
  const crumbs: Crumb[] = [];
  for (const i of chain) {
    const group = model.group(i);
    if (group !== undefined) crumbs.push({ index: i, label: group.label, kind: group.kind });
  }
  return crumbs;
}

// ── Figures read from the payload ──────────────────────────────────────

/** The request decisions of a group, by status, as the tree lists them. */
export const REQUEST_STATUSES = ["exact", "strong", "ambiguous", "no-match", "unsupported", "other"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** A group's request figures: the listed statuses, their sum, and the connected part. */
export interface RequestFigures {
  /** Every status the tree lists for the group, in a fixed order. */
  byStatus: { status: RequestStatus; counts: SplitCounts }[];
  /** All decisions: the sum of the listed statuses. */
  total: SplitCounts;
  /** Decisions that connected a request to a route: exact + strong. */
  connected: SplitCounts;
  /** Decisions that did not: everything else. */
  unresolved: SplitCounts;
}

function add(a: SplitCounts, b: SplitCounts): SplitCounts {
  return { total: a.total + b.total, test: a.test + b.test, nonTest: a.nonTest + b.nonTest, unknown: a.unknown + b.unknown };
}

const ZERO: SplitCounts = { total: 0, test: 0, nonTest: 0, unknown: 0 };

export function requestFigures(requests: Requests): RequestFigures {
  const byStatus: RequestFigures["byStatus"] = [];
  let total = ZERO;
  let connected = ZERO;
  let unresolved = ZERO;
  for (const status of REQUEST_STATUSES) {
    const counts = requests[status];
    if (counts === undefined) continue;
    byStatus.push({ status, counts });
    total = add(total, counts);
    if (status === "exact" || status === "strong") connected = add(connected, counts);
    else unresolved = add(unresolved, counts);
  }
  return { byStatus, total, connected, unresolved };
}

/** A shown group whose requests all failed to connect (13 §5, AC2). */
export interface UnconnectedRequests {
  group: OverviewGroup;
  requests: SplitCounts;
}

/**
 * Every group on screen that holds request decisions of which none
 * connected, largest first. Read from the tree's figures, which do not
 * depend on the test filter (13.1 T3), so the statement holds under both.
 */
export function unconnectedRequests(model: TreeModel, cut: CutModel): UnconnectedRequests[] {
  const out: UnconnectedRequests[] = [];
  for (const id of cut.shownGroups) {
    const group = model.groupById(id);
    if (group === undefined) continue;
    const figures = requestFigures(group.counts.requests);
    if (figures.total.total > 0 && figures.connected.total === 0) {
      out.push({ group, requests: figures.total });
    }
  }
  return out.sort((a, b) => b.requests.total - a.requests.total || a.group.index - b.group.index);
}

/** One kind's conservation, as the server states it, and whether it holds. */
export interface Conservation extends KindTotals {
  holds: boolean;
}

/**
 * The server's per-kind totals with the R6 check `total = excluded +
 * aggregated + internal`. A failure is reported, never repaired.
 */
export function conservation(cut: CutResult): { kinds: Conservation[]; total: number; holds: boolean } {
  const kinds = cut.summary.perKind.map((k) => ({ ...k, holds: k.total === k.excluded + k.aggregated + k.internal }));
  return { kinds, total: kinds.reduce((sum, k) => sum + k.total, 0), holds: kinds.every((k) => k.holds) };
}

/** The aggregates of a cut that start or end at `end`. */
export function aggregatesAt(cut: CutResult, end: Endpoint): { outgoing: AggregateEdge[]; incoming: AggregateEdge[] } {
  const same = (a: Endpoint) => a.type === end.type && a.id === end.id;
  const order = (a: AggregateEdge, b: AggregateEdge) => b.count - a.count || a.id.localeCompare(b.id);
  return {
    outgoing: cut.aggregates.filter((a) => same(a.from)).sort(order),
    incoming: cut.aggregates.filter((a) => same(a.to)).sort(order),
  };
}

/** Relationships at `end` the test filter removed entirely (not drawn). */
export function hiddenAt(cut: CutResult, end: Endpoint): HiddenRelationship[] {
  const same = (a: Endpoint) => a.type === end.type && a.id === end.id;
  return cut.hiddenRelationships.filter((h) => same(h.from) || same(h.to));
}

/** A cut's internal relationship entries for one element, by kind. */
export function internalAt(cut: CutResult, end: Endpoint) {
  return cut.summary.internal.filter((entry) => entry.element.type === end.type && entry.element.id === end.id);
}

/**
 * How many members a page for `aggregate` must report: its count under the
 * filter it was drawn with, plus, when the page includes tests but the cut
 * excluded them, the members the filter hid (api-contract.md, MembersPage).
 */
export function expectedMembers(aggregate: Pick<AggregateEdge, "count" | "hidden">, cutTests: TestFilter, pageTests: TestFilter): number {
  return pageTests === "include" && cutTests === "exclude" ? aggregate.count + aggregate.hidden : aggregate.count;
}
