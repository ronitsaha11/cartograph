/**
 * The Architecture view's sentences (R-8). Kept apart from the components so
 * the wording is tested on its own and checked for words the payload cannot
 * support (13.1 §2.3: no "application", "service" or "deployable"; every
 * group is named by the API's own kind word).
 */

import { groupName } from "../../overview/presentation";
import type { OverviewGroup, SplitCounts, TestFilter } from "../../overview/types";
import type { Problem } from "./controller";
import type { RequestStatus } from "./model";

/** The statement the view always carries (R-8 brief, Part 4). */
export const RELATIONSHIPS_STATEMENT =
  "Relationships shown are those Cartograph established: HTTP calls, ORM access, table queries and resolved calls.";

/** The filter's label, as the toolbar and the summary show it. */
export function filterLabel(tests: TestFilter): string {
  return tests === "exclude"
    ? "Test paths excluded: relationships with an end in a test path are not drawn."
    : "Test paths included: every relationship is drawn, test paths too.";
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

/** "289 request decisions, none connected to a route (224 in test paths)." */
export function unconnectedSentence(group: Pick<OverviewGroup, "path" | "label" | "kind">, requests: SplitCounts): string {
  const tests = requests.test > 0 ? ` ${n(requests.test)} of them are in test paths.` : "";
  return (
    `No request in \`${groupName(group)}\` is connected to a route: Cartograph recorded ${n(requests.total)} ` +
    `request ${requests.total === 1 ? "decision" : "decisions"} there and connected none.${tests} ` +
    "This says what Cartograph could establish, not how the code behaves at run time."
  );
}

/** Why a group shows nothing inside it. Null when it has mapped parts. */
export function emptyGroupSentence(group: OverviewGroup): string | null {
  const read = group.counts.coverage.filesRead.total;
  const files = `${n(read)} ${read === 1 ? "file" : "files"}`;
  if (group.kind === "project" && group.counts.childGroups === 0) {
    return (
      `A hollow project: Cartograph read ${files} here and named nothing in them, so nothing is drawn inside it. ` +
      "It is still a project, found by its manifest; being hollow says what was mapped, not that the folder is empty."
    );
  }
  if (group.counts.parts.total === 0) {
    const failed = group.counts.coverage.filesFailed.total;
    const why = failed > 0 ? ` ${n(failed)} of them could not be read.` : "";
    return `No part was mapped in this ${group.kind === "unlocated" ? "group" : group.kind}: Cartograph read ${files} here.${why}`;
  }
  return null;
}

const STATUS_WORDS: Readonly<Record<RequestStatus, string>> = {
  exact: "exact (connected)",
  strong: "strong (connected)",
  ambiguous: "ambiguous: several routes could match",
  "no-match": "no matching route",
  unsupported: "unsupported request form",
  other: "other",
};

export function statusWords(status: RequestStatus): string {
  return STATUS_WORDS[status];
}

/** A refusal in words, with the server's structured figures where it sent them. */
export function problemText(problem: Problem): string {
  const detail = problem.detail;
  const parts = [problem.message];
  if (detail?.cutLimit !== undefined) {
    parts.push(`(${n(detail.cutLimit.requestedElements)} elements requested; at most ${n(detail.cutLimit.maxElements)}.)`);
  }
  if (detail?.relationshipLimit !== undefined) {
    parts.push(
      `(At least ${n(detail.relationshipLimit.relationshipsAtLeast)} relationships; at most ${n(detail.relationshipLimit.maxRelationships)} in one view.)`,
    );
  }
  if (detail?.treeLimit !== undefined) {
    parts.push(`(The overview needs at least ${n(detail.treeLimit.bytesAtLeast)} bytes; at most ${n(detail.treeLimit.maxBytes)}.)`);
  }
  if (problem.hint !== undefined) parts.push(problem.hint);
  return parts.join(" ");
}

/** What a refused overview means for this analysis, by kind (api-contract.md, Errors). */
export function treeProblemTitle(problem: Problem): string {
  switch (problem.kind) {
    case "repositoryTooWide":
      return "This repository has too many folders and files for the architecture overview.";
    case "repositoryTooDense":
      return "This repository has too many relationships for the architecture overview.";
    case "overviewTooLarge":
      return "The architecture overview of this repository is too large to send.";
    case "noOverview":
      return "This analysis has no architecture overview.";
    case "busy":
      return "The server is busy.";
    default:
      return "The architecture overview could not be loaded.";
  }
}
