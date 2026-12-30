/**
 * R-9: TRACE and BLAST on the Architecture view, and the ways out to the
 * group-filtered Gaps and Diagnostics.
 *
 * The queries are the Explorer's own (`/api/trace`, `/api/blast`): Rust
 * decides what is reached or affected, how deep and in which direction.
 * This module only says what came back and where it sits: each group's
 * count is the number of distinct result symbols in its subtree, read from
 * `navigation.ts`, shown on the groups the cut draws. Changing the cut moves
 * the counts to the new groups; it never runs the query again.
 *
 * Does not import Sigma, so it renders in Node tests.
 */

import type { BlastResult } from "../../session";
import type { OverviewGroup, TestFilter } from "../../overview/types";
import { groupTitle, kindWord, type EndpointNames } from "../../overview/presentation";
import type { TraceResult } from "../api";
import ShowMore from "../ShowMore";
import type { ArchitectureController, ArchitectureState, QueryView } from "./controller";
import { requestFigures, type TreeModel } from "./model";
import { blastDepths, figuresOf, projectOnCut, type NodeIndex } from "./navigation";
import { problemText } from "./wording";

function n(value: number): string {
  return value.toLocaleString("en-US");
}

const QUERY_NAME = { trace: "Follow a request", blast: "Impact of a change" } as const;

/** What the query's figures mean, in the Explorer's words. */
export function queryHeadline(query: QueryView, names: EndpointNames): string {
  const origin = names.symbol(query.origin) ?? `symbol #${query.origin}`;
  const size = query.nodes.length;
  if (query.kind === "trace") {
    const depth = (query.result as TraceResult | null)?.maxDepth;
    return `From ${origin}, Cartograph's trace reaches ${n(size)} other ${size === 1 ? "part" : "parts"}${depth === undefined ? "" : `, following relationships up to ${depth} steps`}.`;
  }
  return `${n(size)} ${size === 1 ? "part depends" : "parts depend"} on ${origin}, directly or through others (Cartograph's blast radius).`;
}

/** The two queries a symbol offers, as in the Explorer's inspector. */
export function QueryActions({ controller, node }: { controller: ArchitectureController; node: number }) {
  return (
    <p className="bx-arch-actions">
      <button type="button" className="bx-button bx-small bx-primary" onClick={() => controller.query("trace", node)}>
        Follow from here
      </button>
      <button type="button" className="bx-button bx-small" onClick={() => controller.query("blast", node)}>
        What depends on this?
      </button>
    </p>
  );
}

/** Under the map: the query, its total, and where its symbols are in this view. */
export function QueryPanel({
  controller,
  state,
  names,
  onOpenFull,
}: {
  controller: ArchitectureController;
  state: ArchitectureState;
  names: EndpointNames;
  /** Opens the Explorer's own TRACE or BLAST view of the same answer. */
  onOpenFull?: (kind: "trace" | "blast", result: TraceResult | BlastResult) => void;
}) {
  const { query, shown, nodes, model } = state;
  if (query === null || shown === null || nodes === null || model === null) return null;
  const title = QUERY_NAME[query.kind];
  if (query.status === "loading") {
    return (
      <section className="bx-arch-query" aria-label={title} data-status="loading">
        <h2>{title}</h2>
        <p role="status">Asking Cartograph about {names.symbol(query.origin) ?? `symbol #${query.origin}`}…</p>
      </section>
    );
  }
  if (query.status === "failed" || query.counts === null || query.result === null) {
    return (
      <section className="bx-arch-query" aria-label={title} data-status="failed">
        <h2>{title}</h2>
        <div className="bx-banner bx-banner-error" role="alert">
          {query.problem === null ? "The query failed." : problemText(query.problem)}{" "}
          <button type="button" className="bx-button bx-small" onClick={() => controller.query(query.kind, query.origin)}>
            Try again
          </button>{" "}
          <button type="button" className="bx-button bx-small" onClick={() => controller.clearQuery()}>
            Clear
          </button>
        </div>
      </section>
    );
  }
  const tests = shown.cut.tests;
  const projection = projectOnCut(nodes, shown.model, query.counts, query.nodes, tests);
  const counts = query.counts;
  const placedOk = projection.placed === counts.size - counts.unplaced.length;
  const result = query.result;
  return (
    <section className="bx-arch-query" aria-label={title} data-status="ready" data-kind={query.kind} data-total={counts.size} data-placed={projection.placed}>
      <h2>
        {title}{" "}
        <button type="button" className="bx-button bx-small" onClick={() => controller.clearQuery()}>
          Clear
        </button>
        {onOpenFull !== undefined && (
          <>
            {" "}
            <button type="button" className="bx-button bx-small" onClick={() => onOpenFull(query.kind, result)}>
              {query.kind === "trace" ? "Open the routes" : "Open the full list"}
            </button>
          </>
        )}
      </h2>
      <p className="bx-plain-sentence">{queryHeadline(query, names)}</p>
      <p className="bx-muted">
        {n(counts.size - counts.testSize)} outside test paths, {n(counts.testSize)} in test paths.{" "}
        {tests === "exclude"
          ? "Counts on the map are those outside test paths; the test-path rest is given beside them."
          : "Counts on the map include test paths."}{" "}
        Each group counts the distinct parts in it and in everything inside it. Changing the view moves these counts to the groups it
        shows; it does not run the query again.
      </p>
      {query.kind === "blast" && (
        <p className="bx-muted" data-testid="blast-depths">
          By distance from {names.symbol(query.origin) ?? "the part"}:{" "}
          {blastDepths(result as BlastResult)
            .map(([depth, count]) => `${n(count)} at ${depth} ${depth === 1 ? "step" : "steps"}`)
            .join(", ") || "none"}
          .
        </p>
      )}
      {query.kind === "trace" && (result as TraceResult).stop !== undefined && (
        <p className="bx-muted">The trace stopped: {(result as TraceResult).stop}.</p>
      )}
      {counts.size === 0 ? (
        <p>Nothing {query.kind === "trace" ? "is reached" : "depends on it"} in this analysis.</p>
      ) : (
        <>
          <p className={placedOk ? "bx-muted" : "bx-banner bx-banner-error"} data-holds={placedOk}>
            In this view: {n(projection.groups.reduce((s, g) => s + g.total, 0))} in {n(projection.groups.length)} collapsed{" "}
            {projection.groups.length === 1 ? "group" : "groups"}, {n(projection.symbols.length)} drawn as{" "}
            {projection.symbols.length === 1 ? "a symbol" : "symbols"}
            {placedOk ? `: all ${n(projection.placed)}.` : `. That is ${n(projection.placed)}, not ${n(counts.size)}; the figures are shown as found.`}
            {counts.unplaced.length > 0 && ` ${n(counts.unplaced.length)} are not in the overview tree.`}
          </p>
          <ShowMore
            items={projection.groups}
            step={8}
            noun="groups"
            className="bx-arch-query-groups"
            render={(g) => {
              const group = model.group(g.index);
              if (group === undefined) return null;
              return (
                <li key={g.index} data-group={group.id}>
                  <button type="button" className="bx-link" onClick={() => controller.select({ type: "group", index: g.index })}>
                    {groupTitle(group)}
                  </button>{" "}
                  <span className="bx-count">{n(g.count)}</span>
                  {g.more > 0 && <span className="bx-muted"> · {n(g.more)} more in test paths</span>}
                </li>
              );
            }}
          />
          {projection.symbols.length > 0 && (
            <ShowMore
              items={projection.symbols}
              step={8}
              noun="symbols"
              className="bx-arch-query-symbols"
              render={(id) => (
                <li key={id}>
                  <button type="button" className="bx-link" onClick={() => controller.select({ type: "symbol", id })}>
                    {names.symbol(id) ?? `symbol #${id}`}
                  </button>
                </li>
              )}
            />
          )}
        </>
      )}
    </section>
  );
}

/** In a group's inspector: the active query's figure for this group. */
export function GroupQueryFigure({ state, group, names }: { state: ArchitectureState; group: OverviewGroup; names: EndpointNames }) {
  const { query, shown } = state;
  if (query === null || query.status !== "ready" || query.counts === null || shown === null) return null;
  const figures = figuresOf(query.counts, group.index, shown.cut.tests);
  const origin = names.symbol(query.origin) ?? `symbol #${query.origin}`;
  const verb = query.kind === "trace" ? `reached from ${origin}` : `that depend on ${origin}`;
  return (
    <p className="bx-arch-query-figure" data-kind={query.kind} data-count={figures.total}>
      {figures.total === 0
        ? `None of the ${n(query.counts.size)} parts ${verb} is in this ${kindWord(group)}.`
        : `${n(figures.total)} of the ${n(query.counts.size)} parts ${verb} ${figures.total === 1 ? "is" : "are"} in this ${kindWord(group)}${
            figures.more > 0 ? ` (${n(figures.more)} of them in test paths)` : ""
          }.`}
    </p>
  );
}

/** Gaps and diagnostics of a group, with the tree's figures for it. */
export function groupGapCounts(group: OverviewGroup): { gaps: number; diagnostics: number } {
  const figures = requestFigures(group.counts.requests);
  return { gaps: figures.total.total - figures.connected.total, diagnostics: group.counts.diagnostics.total };
}

export function GroupListLinks({
  group,
  onOpenGaps,
  onOpenDiagnostics,
}: {
  group: OverviewGroup;
  onOpenGaps?: (index: number) => void;
  onOpenDiagnostics?: (index: number) => void;
}) {
  if (onOpenGaps === undefined && onOpenDiagnostics === undefined) return null;
  const { gaps, diagnostics } = groupGapCounts(group);
  return (
    <p className="bx-arch-actions">
      {onOpenGaps !== undefined && (
        <button type="button" className="bx-button bx-small" onClick={() => onOpenGaps(group.index)} disabled={gaps === 0}>
          Gaps here ({n(gaps)})
        </button>
      )}
      {onOpenDiagnostics !== undefined && (
        <button type="button" className="bx-button bx-small" onClick={() => onOpenDiagnostics(group.index)} disabled={diagnostics === 0}>
          Unreadable code here ({n(diagnostics)})
        </button>
      )}
    </p>
  );
}

/** A group filter's banner on Gaps or Diagnostics: what it shows, and the way back to everything. */
export function ScopeBanner({
  model,
  index,
  shown,
  total,
  noun,
  onClear,
  onLocate,
}: {
  model: TreeModel;
  index: number;
  shown: number;
  total: number;
  noun: string;
  onClear: () => void;
  onLocate?: (index: number) => void;
}) {
  const group = model.group(index);
  if (group === undefined) return null;
  return (
    <div className="bx-banner bx-arch-scope" role="status" data-scope={group.id}>
      <strong>
        Only {kindWord(group)} <code>{group.path === "" ? group.label : group.path}</code>:
      </strong>
      {n(shown)} of {n(total)} {noun}, those whose file is in it or in a group inside it.{" "}
      <button type="button" className="bx-button bx-small" onClick={onClear}>
        Show all {noun}
      </button>
      {onLocate !== undefined && (
        <>
          {" "}
          <button type="button" className="bx-button bx-small" onClick={() => onLocate(index)}>
            Show it in Architecture
          </button>
        </>
      )}
    </div>
  );
}

export type { NodeIndex, TestFilter };
