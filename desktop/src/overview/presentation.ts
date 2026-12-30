/**
 * What the overview says about groups and relationships (13 §5.3, 13.1 §2.3).
 *
 * The rules this module encodes, each tested in `overview.presentation.test.ts`:
 *
 * - A direct relationship is one whose ends are both symbols. Everything else
 *   is an **aggregate**: a count of observed relationships between the code in
 *   two places, worded "Aggregate: N … Not a direct dependency between the
 *   two." and never "depends on".
 * - Every aggregate's wording states the test filter in force.
 * - Confidence is a **histogram** of (provenance, value) buckets with their
 *   counts. It is never averaged, maxed or reduced to one number, even when
 *   there is one bucket.
 * - The source>target path-test classes are listed as counted, including
 *   `unknown`.
 * - A project is a project, with its manifest basis. It is never called an
 *   application or a service.
 * - A group with no mapped parts is drawn as a dashed ring, which is
 *   different from a group whose files failed to parse (unreadable) and from
 *   a group that does not exist. Only a **project with nothing named in it**
 *   is called hollow (13.1 §2.1 G2, owner decision D11): `apps/space` in
 *   Plane maps no part but names a file (it holds a request), so it is not
 *   hollow (13.1 §8, AC1 as revised in R-3.2). R-8 corrected the badge, which
 *   had called every group without parts hollow; the drawing is unchanged.
 *
 * Pure functions only: no Sigma, no DOM.
 */

import type { EdgeKind } from "../session";
import {
  CLASS_KEYS,
  type AggregateEdge,
  type ClassMatrix,
  type ConfidenceCount,
  type Endpoint,
  type HiddenRelationship,
  type OverviewGroup,
  type Requests,
  type TestFilter,
} from "./types";

/** The legend line every aggregate drawing carries. */
export const THICKNESS_LEGEND =
  "Line thickness = number of observed relationships, not strength or certainty.";

/** Shown wherever confidence values are, while D8 calibration is absent. */
export const UNCALIBRATED_NOTE = "Confidence values are uncalibrated priors, not probabilities.";

const NOUNS: Record<EdgeKind, [string, string]> = {
  import: ["import", "imports"],
  call: ["call", "calls"],
  inherits: ["inheritance relationship", "inheritance relationships"],
  implements: ["implementation relationship", "implementation relationships"],
  references: ["reference", "references"],
  "http-call": ["HTTP call", "HTTP calls"],
  "orm-access": ["ORM access", "ORM accesses"],
  queries: ["table query", "table queries"],
};

/** "1 HTTP call", "143 HTTP calls". */
export function countNoun(kind: EdgeKind, n: number): string {
  const [one, many] = NOUNS[kind] ?? [kind, kind];
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "relationship" or "relationships". */
export function relationships(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "relationship" : "relationships"}`;
}

/** How a group is named in a sentence: its path, or its label when it has none. */
export function groupName(group: Pick<OverviewGroup, "path" | "label" | "kind">): string {
  return group.path === "" ? group.label : group.path;
}

/** What a group or symbol end is called, given lookups for both. */
export interface EndpointNames {
  group(id: string): Pick<OverviewGroup, "path" | "label" | "kind"> | undefined;
  symbol(id: number): string | undefined;
}

function symbolName(id: number, names: EndpointNames): string {
  return names.symbol(id) ?? `symbol #${id}`;
}

/**
 * The phrase for one end of an aggregate. A group end is "code in `path`";
 * the target of an HTTP call is "handlers in `path`", as in Task 13's example;
 * an unlocated group is named by its label (`<Table>`), with no path.
 */
function endPhrase(end: Endpoint, role: "from" | "to", kind: EdgeKind, names: EndpointNames): string {
  if (end.type === "symbol") {
    return `\`${symbolName(end.id, names)}\``;
  }
  const group = names.group(end.id);
  if (group === undefined) {
    return `group \`${end.id}\``;
  }
  if (group.kind === "unlocated") {
    return `${group.label} parts`;
  }
  const what = role === "to" && kind === "http-call" ? "handlers" : "code";
  return `${what} in \`${groupName(group)}\``;
}

/**
 * The headline of one relationship.
 *
 * Direct: "Direct: 2 HTTP calls from `loadCart` to `list_orders`."
 * Aggregate: "Aggregate: 7 HTTP calls from code in `web` to handlers in
 * `services`. Not a direct dependency between the two."
 */
export function relationshipSentence(edge: AggregateEdge, names: EndpointNames): string {
  const from = endPhrase(edge.from, "from", edge.kind, names);
  const to = endPhrase(edge.to, "to", edge.kind, names);
  const what = countNoun(edge.kind, edge.count);
  if (edge.direct) {
    return `Direct: ${what} from ${from} to ${to}.`;
  }
  return `Aggregate: ${what} from ${from} to ${to}. Not a direct dependency between the two.`;
}

/**
 * The test-filter sentence every aggregate carries (13.1 §2.3). Test-involved
 * means either end is on a test path.
 */
export function testFilterSentence(
  filter: TestFilter,
  edge: Pick<AggregateEdge, "count" | "hidden" | "testInvolved">,
): string {
  if (filter === "exclude") {
    return `Excludes ${relationships(edge.hidden)} involving test paths.`;
  }
  const verb = edge.testInvolved === 1 ? "involves" : "involve";
  return `Includes test paths: ${edge.testInvolved.toLocaleString("en-US")} of ${relationships(edge.count)} ${verb} one.`;
}

/** The sentence for a key the test filter removed entirely. It is never drawn. */
export function hiddenSentence(hidden: HiddenRelationship, names: EndpointNames): string {
  const from = endPhrase(hidden.from, "from", hidden.kind, names);
  const to = endPhrase(hidden.to, "to", hidden.kind, names);
  return `Not drawn: ${countNoun(hidden.kind, hidden.hidden)} from ${from} to ${to}, all involving test paths, are excluded by the test filter.`;
}

/** A confidence value as written: at most three significant digits, never rounded into a neighbour silently. */
export function formatConfidence(value: number): string {
  return String(Number(value.toPrecision(3)));
}

/** One histogram row. */
export interface HistogramRow {
  provenance: string;
  value: string;
  deterministic: boolean;
  count: number;
}

/**
 * The confidence histogram, one row per (provenance, value) bucket, in the
 * server's order. Never merged, averaged or reduced.
 */
export function confidenceHistogram(buckets: readonly ConfidenceCount[]): HistogramRow[] {
  return buckets.map((b) => ({
    provenance: b.provenance,
    value: formatConfidence(b.value),
    deterministic: b.deterministic,
    count: b.count,
  }));
}

/** "non-test → non-test". */
export function classLabel(key: string): string {
  return key.replace(">", " → ");
}

/** The non-zero source→target class cells, in the contract's fixed order. */
export function classRows(matrix: ClassMatrix): { key: string; label: string; count: number }[] {
  return CLASS_KEYS.filter((key) => matrix[key] > 0).map((key) => ({
    key,
    label: classLabel(key),
    count: matrix[key],
  }));
}

/** "from 3 sources to 2 targets (4 distinct pairs)". */
export function distinctSentence(edge: Pick<AggregateEdge, "distinctSources" | "distinctTargets" | "distinctPairs">): string {
  const s = edge.distinctSources;
  const t = edge.distinctTargets;
  const p = edge.distinctPairs;
  return `from ${s} ${s === 1 ? "source" : "sources"} to ${t} ${t === 1 ? "target" : "targets"} (${p} distinct ${p === 1 ? "pair" : "pairs"})`;
}

// ── Groups ─────────────────────────────────────────────────────────────

/** True when nothing in the group was mapped to a part: it is drawn as a dashed ring. */
export function isHollow(group: Pick<OverviewGroup, "counts">): boolean {
  return group.counts.parts.total === 0;
}

/**
 * A hollow project (D11): a project with read files and nothing named in
 * them. A named file is always a file group under its project, so a project
 * has one exactly when it has a child group.
 */
export function isHollowProject(group: Pick<OverviewGroup, "kind" | "counts">): boolean {
  return group.kind === "project" && group.counts.childGroups === 0;
}

/** Request decisions that did not connect: everything but exact and strong. */
export function unresolvedRequests(requests: Requests): number {
  return (
    requests.ambiguous.total +
    requests["no-match"].total +
    requests.unsupported.total +
    (requests.other?.total ?? 0)
  );
}

/** The kind word shown with a group's label. */
export function kindWord(group: Pick<OverviewGroup, "kind" | "structural">): string {
  if (group.kind === "folder" && group.structural === true) {
    return "folder (structural)";
  }
  return group.kind;
}

/**
 * A group's title line. A project always carries its manifest basis
 * (13.1 §2.3): "web/shop · project · package.json".
 */
export function groupTitle(group: OverviewGroup): string {
  const name = group.kind === "project" || group.kind === "folder" ? groupName(group) : group.label;
  const parts = [name, kindWord(group)];
  if (group.kind === "project") {
    parts.push(projectBasis(group));
  }
  return parts.join(" · ");
}

/**
 * The same title from its longest form to its shortest: with everything
 * `groupTitle` says, the name and kind, the name alone. Where the map has no
 * room for the whole title it shows a shorter form whole, not the long one
 * cut off; the whole title is in the key, under the pointer and in the
 * details.
 */
export function groupTitleForms(group: OverviewGroup): string[] {
  const parts = groupTitle(group).split(" \u00b7 ");
  const name = group.kind === "project" || group.kind === "folder" ? groupName(group) : group.label;
  return [...new Set([parts.join(" \u00b7 "), `${name} \u00b7 ${kindWord(group)}`, name])];
}

/** "package.json", "pyproject.toml (nested)", or a stated absence. */
export function projectBasis(group: Pick<OverviewGroup, "basis">): string {
  if (group.basis === undefined) {
    return "no manifest basis reported";
  }
  const files = group.basis.files.join(", ");
  return group.basis.nested ? `${files} (nested)` : files;
}

/** The short badges drawn on a collapsed group, in a fixed order. */
/**
 * R-9: a TRACE or BLAST count on a group, e.g. "12 reached · 30 more in
 * test paths" (13.1 T3). The words follow the query: TRACE reaches, BLAST
 * finds what is affected.
 */
export function markText(mark: { kind: "trace" | "blast"; count: number; more: number }): string {
  const verb = mark.kind === "trace" ? "reached" : "affected";
  const head = `${mark.count.toLocaleString("en-US")} ${verb}`;
  return mark.more > 0 ? `${head} · ${mark.more.toLocaleString("en-US")} more in test paths` : head;
}

export function groupBadges(group: OverviewGroup, internal: number): string[] {
  const badges: string[] = [];
  const read = group.counts.coverage.filesRead.total;
  const files = `${read.toLocaleString("en-US")} ${read === 1 ? "file" : "files"} read`;
  if (isHollowProject(group)) {
    badges.push(`hollow project: nothing named, ${files}`);
  } else if (isHollow(group)) {
    badges.push(`0 parts mapped, ${files}`);
  } else {
    const parts = group.counts.parts.total;
    badges.push(`${parts.toLocaleString("en-US")} ${parts === 1 ? "part" : "parts"}`);
  }
  if (internal > 0) {
    badges.push(`${internal.toLocaleString("en-US")} internal`);
  }
  const unresolved = unresolvedRequests(group.counts.requests);
  if (unresolved > 0) {
    badges.push(`${unresolved.toLocaleString("en-US")} unresolved`);
  }
  const failed = group.counts.coverage.filesFailed.total;
  if (failed > 0) {
    badges.push(`${failed.toLocaleString("en-US")} unreadable ${failed === 1 ? "file" : "files"}`);
  }
  return badges;
}

// ── Styling ────────────────────────────────────────────────────────────

/**
 * An aggregate's drawn width in pixels, from log10 of its count. The legend
 * (`THICKNESS_LEGEND`) says what it means: a count, not strength.
 */
export function aggregateWidth(count: number): number {
  const n = Math.max(1, count);
  return Math.min(9, 3 + 1.5 * Math.log10(n));
}
