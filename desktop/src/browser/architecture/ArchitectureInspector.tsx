/**
 * The Architecture view's inspector (R-8), in the Explorer's own aside.
 *
 * - A **group**: identity, composition, relationships, coverage and request
 *   decisions, all read from the tree and the cut on screen. A figure the
 *   API does not report is said to be unreported, never estimated.
 * - An **aggregate**: what it counts and between which ends, its confidence
 *   histogram and test figures, and its members, one server page at a time.
 *   Each member opens the Explorer's own evidence record.
 * - A **symbol**: the symbol and where it sits.
 *
 * R-9 adds, from the same state: TRACE and BLAST from a symbol (and from
 * either end of a member's evidence), the active query's figure for a
 * group, Locate for an evidence end, and the way to a group's Gaps and
 * Diagnostics.
 *
 * Source links follow Task 12.1: a file the preview cannot open is listed as
 * text with "no preview", never as a control.
 */

import { useMemo, useSyncExternalStore } from "react";

import EvidencePanel from "../../EvidencePanel";
import {
  classRows,
  confidenceHistogram,
  countNoun,
  distinctSentence,
  formatConfidence,
  groupBadges,
  groupName,
  groupTitle,
  hiddenSentence,
  kindWord,
  projectBasis,
  relationshipSentence,
  testFilterSentence,
  THICKNESS_LEGEND,
  UNCALIBRATED_NOTE,
  type EndpointNames,
} from "../../overview/presentation";
import type { AggregateEdge, Endpoint, MemberRow, OverviewGroup, SplitCounts } from "../../overview/types";
import SourceLocation from "../SourceLocation";
import type { ArchitectureController, ArchitectureState, MembersView } from "./controller";
import { aggregatesAt, endpointNames, hiddenAt, internalAt, requestFigures, type TreeModel } from "./model";
import { emptyGroupSentence, problemText, statusWords } from "./wording";
import { GroupListLinks, GroupQueryFigure, QueryActions } from "./ArchitectureQuery";

export interface ArchitectureInspectorProps {
  controller: ArchitectureController;
  /** A symbol's name, from the analysis the Explorer already holds. */
  symbolLabel: (id: number) => string | undefined;
  canPreview: (file: string) => boolean;
  onSource: (file: string, line?: number) => void;
  /** R-9: Gaps in the map, filtered to this group. */
  onOpenGaps?: (index: number) => void;
  /** R-9: Unreadable code, filtered to this group. */
  onOpenDiagnostics?: (index: number) => void;
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

function split(counts: SplitCounts): string {
  if (counts.total === 0) return "0";
  const parts = [`${n(counts.nonTest)} not in tests`, `${n(counts.test)} in tests`];
  if (counts.unknown > 0) parts.push(`${n(counts.unknown)} unclassified`);
  return `${n(counts.total)} (${parts.join(", ")})`;
}

export default function ArchitectureInspector({ controller, symbolLabel, canPreview, onSource, onOpenGaps, onOpenDiagnostics }: ArchitectureInspectorProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { selection, model, shown, evidence } = state;
  const names = useMemo(() => endpointNames(model, symbolLabel), [model, symbolLabel]);

  if (evidence !== null) {
    return <MemberEvidence controller={controller} state={state} names={names} canPreview={canPreview} onSource={onSource} />;
  }
  if (model === null || shown === null || selection.type === "none") {
    return (
      <div className="bx-inspector-empty">
        <h2>Details</h2>
        <p>Each circle is a group of code: a project, a folder, a file, or parts Cartograph could not place in a file.</p>
        <p>
          Click a group to see what it holds, or a line to see the relationships it counts. Expand a group from here or
          from the list under the map.
        </p>
      </div>
    );
  }
  if (selection.type === "group") {
    const group = model.group(selection.index);
    return group === undefined ? null : (
      <GroupDetails controller={controller} state={state} group={group} names={names} onOpenGaps={onOpenGaps} onOpenDiagnostics={onOpenDiagnostics} />
    );
  }
  if (selection.type === "aggregate") {
    const aggregate = shown.cut.aggregates.find((a) => a.id === selection.id);
    if (aggregate === undefined) {
      const hidden = shown.cut.hiddenRelationships.find((h) => h.id === selection.id);
      return hidden === undefined ? null : (
        <div className="bx-arch-inspector" data-kind="hidden">
          <p className="bx-eyebrow-dark">Not drawn</p>
          <p className="bx-plain-sentence">{hiddenSentence(hidden, names)}</p>
          <p className="bx-muted">Include test paths to draw these relationships and list them.</p>
        </div>
      );
    }
    return <AggregateDetails controller={controller} state={state} aggregate={aggregate} names={names} />;
  }
  const node = model.tree.nodes.find((x) => x.id === selection.id);
  const group = node === undefined ? undefined : model.groupById(node.group);
  const query = state.query;
  const inQuery =
    query === null || query.status !== "ready"
      ? null
      : query.origin === selection.id
        ? query.kind === "trace" ? "The trace starts here." : "The blast radius is measured from here."
        : query.nodes.includes(selection.id)
          ? query.kind === "trace" ? "Reached by the trace shown." : "Depends on the part the blast radius is measured from."
          : null;
  return (
    <div className="bx-arch-inspector" data-kind="symbol">
      <p className="bx-eyebrow-dark">Symbol</p>
      <h2>{names.symbol(selection.id) ?? `symbol #${selection.id}`}</h2>
      {node !== undefined && (
        <p className="bx-muted">
          Node {node.id}, path class {node.test}.
        </p>
      )}
      {group !== undefined && (
        <p>
          In{" "}
          <button type="button" className="bx-link" onClick={() => controller.select({ type: "group", index: group.index })}>
            {groupTitle(group)}
          </button>
        </p>
      )}
      <QueryActions controller={controller} node={selection.id} />
      {inQuery !== null && <p className="bx-arch-query-figure" data-kind={query?.kind}>{inQuery}</p>}
      <EndRelationships controller={controller} state={state} end={{ type: "symbol", id: selection.id }} names={names} />
    </div>
  );
}

// ── Groups ─────────────────────────────────────────────────────────────

function GroupDetails({
  controller,
  state,
  group,
  names,
  onOpenGaps,
  onOpenDiagnostics,
}: {
  controller: ArchitectureController;
  state: ArchitectureState;
  group: OverviewGroup;
  names: EndpointNames;
  onOpenGaps?: (index: number) => void;
  onOpenDiagnostics?: (index: number) => void;
}) {
  const model = state.model as TreeModel;
  const shown = state.shown;
  if (shown === null) return null;
  const display = shown.model.display(group);
  const parent = group.parent === null ? undefined : model.groupById(group.parent);
  const project = model.enclosingProject(group.index);
  const counts = group.counts;
  const end: Endpoint = { type: "group", id: group.id };
  const internal = internalAt(shown.cut, end);
  const internalTotal = internal.reduce((sum, e) => sum + e.count, 0);
  const requests = requestFigures(counts.requests);
  const context = shown.cut.contexts.find((c) => c.group === group.id);
  const empty = emptyGroupSentence(group);
  const children = model.children[group.index] ?? [];
  return (
    <div className="bx-arch-inspector" data-kind="group" data-group={group.id}>
      <p className="bx-eyebrow-dark">{kindWord(group)}</p>
      <h2>{group.kind === "unlocated" ? group.label : group.label}</h2>
      <p className="bx-plain-sentence">{groupTitle(group)}</p>
      <ul className="ov-badges">
        {groupBadges(group, internalTotal).map((badge) => (
          <li key={badge}>{badge}</li>
        ))}
      </ul>
      <p className="bx-muted" data-display={display}>
        {display === "shown"
          ? "Shown on the map as one circle."
          : display === "opened"
            ? "Expanded: its contents are drawn inside it."
            : "Inside a collapsed group: expand the groups above it to show it."}
      </p>
      <div className="bx-inspector-actions">
        {display === "shown" && counts.revealed > 0 && (
          <button type="button" className="bx-button bx-primary" onClick={() => controller.expand(group.index)}>
            Expand
          </button>
        )}
        {display === "opened" && group.index !== 0 && !shown.cut.expandAll && (
          <button type="button" className="bx-button" onClick={() => controller.collapse(group.index)}>
            Collapse
          </button>
        )}
        {parent !== undefined && (
          <button type="button" className="bx-button" onClick={() => controller.select({ type: "group", index: parent.index })}>
            Select the group containing it
          </button>
        )}
      </div>
      {empty !== null && <p className="bx-arch-empty">{empty}</p>}
      <GroupQueryFigure state={state} group={group} names={names} />
      <GroupListLinks group={group} onOpenGaps={onOpenGaps} onOpenDiagnostics={onOpenDiagnostics} />

      <h3>Identity</h3>
      <dl className="bx-arch-facts">
        <dt>Path</dt>
        <dd>{group.path === "" ? <span className="bx-muted">{group.kind === "repository" ? "the repository root" : "no path: not in a file"}</span> : <code className="bx-path">{group.path}</code>}</dd>
        <dt>Kind</dt>
        <dd>{kindWord(group)}</dd>
        <dt>Contained in</dt>
        <dd>{parent === undefined ? <span className="bx-muted">nothing: this is the repository</span> : groupName(parent) || parent.label}</dd>
        {group.kind === "project" && (
          <>
            <dt>Found by</dt>
            <dd>{projectBasis(group)}</dd>
          </>
        )}
        {project !== undefined && (
          <>
            <dt>Inside project</dt>
            <dd>{groupName(project)}</dd>
          </>
        )}
        {group.test !== undefined && (
          <>
            <dt>Path class</dt>
            <dd>{group.test}</dd>
          </>
        )}
      </dl>

      <h3>Composition</h3>
      <dl className="bx-arch-facts">
        <dt>Parts mapped</dt>
        <dd>{split(counts.parts)}</dd>
        <dt>Files read by language</dt>
        <dd>
          {n(counts.languages.ts)} TypeScript or JavaScript, {n(counts.languages.py)} Python, {n(counts.languages.other)} other
        </dd>
        <dt>Groups inside</dt>
        <dd>{n(counts.childGroups)}</dd>
        <dt>Expanding shows</dt>
        <dd>
          {counts.revealed === 0
            ? "nothing"
            : `${n(counts.revealed)} ${counts.childGroups > 0 ? (counts.revealed === 1 ? "group" : "groups") : counts.revealed === 1 ? "part" : "parts"}`}
        </dd>
        <dt>Files read with nothing named</dt>
        <dd>{split(counts.residual.filesRead)}</dd>
        <dt>Relationships inside it</dt>
        <dd>
          {display !== "shown"
            ? "counted in the groups and symbols drawn inside it"
            : internal.length === 0
              ? "none in this view"
              : internal.map((e) => countNoun(e.kind, e.count)).join(", ")}
        </dd>
      </dl>
      {children.length > 0 && (
        <p className="bx-muted">
          Holds {children.length === 1 ? "one group" : `${n(children.length)} groups`}:{" "}
          {children
            .slice(0, 8)
            .map((i) => model.group(i)?.label ?? "")
            .join(", ")}
          {children.length > 8 ? `, and ${n(children.length - 8)} more` : ""}.
        </p>
      )}

      <h3>Relationships in this view</h3>
      <EndRelationships controller={controller} state={state} end={end} names={names} />

      <h3>Coverage</h3>
      <dl className="bx-arch-facts">
        <dt>Files read</dt>
        <dd>{split(counts.coverage.filesRead)}</dd>
        <dt>Unreadable</dt>
        <dd>{split(counts.coverage.filesFailed)}</dd>
        <dt>With mapped parts</dt>
        <dd>{split(counts.coverage.filesWithParts)}</dd>
        <dt>With diagnostics</dt>
        <dd>{split(counts.coverage.filesWithDiagnostics)}</dd>
        <dt>Diagnostics</dt>
        <dd>{split(counts.diagnostics)}</dd>
      </dl>
      {context !== undefined && (
        <p className="bx-muted" data-context={context.group}>
          Held directly, outside every group drawn inside it: {n(context.filesRead.total)} files read,{" "}
          {n(context.filesWithParts.total)} with mapped parts, {n(context.filesFailed.total)} unreadable.
        </p>
      )}

      <h3>Request decisions</h3>
      {requests.total.total === 0 ? (
        <p className="bx-muted">No HTTP request was recorded in this group.</p>
      ) : (
        <>
          <p>
            {n(requests.total.total)} {requests.total.total === 1 ? "request" : "requests"}: {n(requests.connected.total)} connected
            to a route, {n(requests.unresolved.total)} not connected. {n(requests.total.test)} in test paths.
          </p>
          <table className="bx-arch-table">
            <caption>By decision (all, not in tests, in tests)</caption>
            <tbody>
              {requests.byStatus.map(({ status, counts: c }) => (
                <tr key={status} data-status={status}>
                  <th scope="row">{statusWords(status)}</th>
                  <td>{n(c.total)}</td>
                  <td>{n(c.nonTest)}</td>
                  <td>{n(c.test)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3>Largest members</h3>
      <p className="bx-muted" data-gap="member-degree">
        Not shown: the overview does not report how connected each member is, so members are not ranked here.
      </p>
    </div>
  );
}

/** The aggregates and filtered-out relationships at one end, in the cut on screen. */
function EndRelationships({
  controller,
  state,
  end,
  names,
}: {
  controller: ArchitectureController;
  state: ArchitectureState;
  end: Endpoint;
  names: EndpointNames;
}) {
  const shown = state.shown;
  if (shown === null) return null;
  if (!shown.model.isShown(end)) {
    return <p className="bx-muted">Not an end of any line in this view: what it holds is drawn inside it.</p>;
  }
  const { outgoing, incoming } = aggregatesAt(shown.cut, end);
  const hidden = hiddenAt(shown.cut, end);
  const row = (a: AggregateEdge) => (
    <li key={a.id}>
      <button type="button" className="bx-link" onClick={() => controller.select({ type: "aggregate", id: a.id })}>
        {relationshipSentence(a, names)}
      </button>
    </li>
  );
  return (
    <>
      <p className="bx-muted">
        {n(outgoing.length)} outgoing and {n(incoming.length)} incoming in this view.
      </p>
      {outgoing.length > 0 && (
        <>
          <h4>Outgoing</h4>
          <ul className="bx-arch-rels">{outgoing.map(row)}</ul>
        </>
      )}
      {incoming.length > 0 && (
        <>
          <h4>Incoming</h4>
          <ul className="bx-arch-rels">{incoming.map(row)}</ul>
        </>
      )}
      {hidden.length > 0 && (
        <ul className="bx-arch-rels bx-muted">
          {hidden.map((h) => (
            <li key={h.id}>{hiddenSentence(h, names)}</li>
          ))}
        </ul>
      )}
    </>
  );
}

// ── Aggregates and members ─────────────────────────────────────────────

function AggregateDetails({
  controller,
  state,
  aggregate,
  names,
}: {
  controller: ArchitectureController;
  state: ArchitectureState;
  aggregate: AggregateEdge;
  names: EndpointNames;
}) {
  const shown = state.shown;
  if (shown === null) return null;
  const histogram = confidenceHistogram(aggregate.confidence);
  const classes = classRows(aggregate.classes);
  const endLabel = (end: Endpoint) =>
    end.type === "symbol"
      ? (names.symbol(end.id) ?? `symbol #${end.id}`)
      : (() => {
          const g = names.group(end.id);
          return g === undefined ? end.id : g.kind === "unlocated" ? g.label : groupName(g);
        })();
  return (
    <div className="bx-arch-inspector" data-kind={aggregate.direct ? "direct" : "aggregate"} data-aggregate={aggregate.id}>
      <p className="bx-eyebrow-dark">{aggregate.direct ? "Direct relationship" : "Aggregate"} · {aggregate.kind}</p>
      <p className="bx-plain-sentence">{relationshipSentence(aggregate, names)}</p>
      <dl className="bx-arch-facts">
        <dt>From</dt>
        <dd>{endLabel(aggregate.from)}</dd>
        <dt>To</dt>
        <dd>{endLabel(aggregate.to)}</dd>
        <dt>Count</dt>
        <dd>{n(aggregate.count)}</dd>
      </dl>
      <p>{testFilterSentence(shown.cut.tests, aggregate)}</p>
      <p className="bx-muted">{distinctSentence(aggregate)}</p>
      <table className="bx-arch-table">
        <caption>Path classes, source → target</caption>
        <tbody>
          {classes.map((r) => (
            <tr key={r.key}>
              <th scope="row">{r.label}</th>
              <td>{n(r.count)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="bx-arch-table">
        <caption>Confidence (provenance, value: count)</caption>
        <tbody>
          {histogram.map((r) => (
            <tr key={`${r.provenance}|${r.value}`}>
              <th scope="row">{r.provenance}</th>
              <td>{r.value}</td>
              <td>{n(r.count)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="bx-muted">{UNCALIBRATED_NOTE}</p>
      {!aggregate.direct && <p className="bx-muted">{THICKNESS_LEGEND}</p>}
      <Members controller={controller} members={state.members} names={names} />
    </div>
  );
}

function rowEnd(end: MemberRow["source"], test: string) {
  return (
    <>
      <span>{end.label}</span> <span className="bx-kind">{end.kind}</span>
      {test === "test" && <span className="bx-muted"> (test path)</span>}
    </>
  );
}

function Members({
  controller,
  members,
}: {
  controller: ArchitectureController;
  members: MembersView | null;
  names: EndpointNames;
}) {
  if (members === null) return null;
  const { page, loading, problem, totalMismatch, offset, limit } = members;
  const total = page?.total;
  // Rows are numbered from the page the server sent, which echoes its offset.
  const first = (page?.offset ?? offset) + 1;
  const last = page === null ? offset : page.offset + page.rows.length;
  return (
    <section className="bx-arch-members" aria-label="Relationships counted by this line" aria-busy={loading}>
      <h3>The relationships it counts</h3>
      {problem !== null && (
        <div className="bx-banner bx-banner-error" role="alert" data-kind={problem.kind}>
          {problemText(problem)}{" "}
          <button type="button" className="bx-button bx-small" onClick={() => controller.page(offset)}>
            Try again
          </button>
        </div>
      )}
      {totalMismatch !== null && (
        <div className="bx-banner bx-banner-error" role="alert">
          {totalMismatch}
        </div>
      )}
      {page === null && loading && <p className="bx-muted" role="status">Loading…</p>}
      {page !== null && (
        <>
          <p className="bx-muted" role="status">
            {total === 0
              ? "None under this filter."
              : `${n(first)}–${n(last)} of ${n(total ?? 0)}, in the server's order.`}
            {loading ? " Loading…" : ""}
          </p>
          <ol className="bx-arch-member-list" start={page.offset + 1}>
            {page.rows.map((row) => (
              <li key={row.edge} data-edge={row.edge}>
                <p className="bx-arch-member-ends">
                  {rowEnd(row.source, row.sourceTest)} <span aria-hidden="true">→</span>
                  <span className="bx-visually-hidden"> to </span> {rowEnd(row.target, row.targetTest)}
                </p>
                <p className="bx-arch-member-meta">
                  <code className="bx-path">
                    {row.location.file}:{row.location.line}
                  </code>{" "}
                  <span className="bx-muted">confidence {formatConfidence(row.confidence)}</span>{" "}
                  <button
                    type="button"
                    className="bx-button bx-small"
                    onClick={() => controller.openEvidence(row)}
                    aria-label={`Evidence for ${row.source.label} to ${row.target.label}`}
                  >
                    Evidence
                  </button>
                </p>
              </li>
            ))}
          </ol>
          <div className="bx-arch-pager" role="group" aria-label="Pages">
            <button
              type="button"
              className="bx-button bx-small"
              disabled={loading || offset === 0}
              onClick={() => controller.page(Math.max(0, page.offset - limit))}
            >
              Previous {n(limit)}
            </button>
            <button
              type="button"
              className="bx-button bx-small"
              disabled={loading || total === undefined || last >= total}
              onClick={() => controller.page(page.offset + limit)}
            >
              Next {n(limit)}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function MemberEvidence({
  controller,
  state,
  names,
  canPreview,
  onSource,
}: {
  controller: ArchitectureController;
  state: ArchitectureState;
  names: EndpointNames;
  canPreview: (file: string) => boolean;
  onSource: (file: string, line?: number) => void;
}) {
  const evidence = state.evidence;
  if (evidence === null) return null;
  const { record, row, loading, problem } = evidence;
  return (
    <div className="bx-arch-inspector" data-kind="evidence" data-edge={row.edge}>
      <div className="bx-inspector-actions">
        <button type="button" className="bx-button" onClick={() => controller.closeEvidence()}>
          ← Back to the line's relationships
        </button>
      </div>
      {loading && <p className="bx-muted" role="status">Loading the evidence…</p>}
      {problem !== null && (
        <div className="bx-banner bx-banner-error" role="alert" data-kind={problem.kind}>
          {problemText(problem)}
        </div>
      )}
      {record !== null && (
        <>
          <h3 className="bx-proof-heading">The proof</h3>
          <EvidencePanel record={record} onClose={() => controller.closeEvidence()} />
          <p>
            <SourceLocation
              file={record.location.file}
              line={record.location.line}
              canPreview={canPreview}
              onSource={onSource}
            >
              {record.location.file}:{record.location.line}
            </SourceLocation>
          </p>
          <h3>The two ends</h3>
          <ul className="bx-arch-ends">
            {(
              [
                ["From", record.source.id, record.source.label],
                ["To", record.target.id, record.target.label],
              ] as const
            ).map(([role, id, label]) => (
              <li key={role} data-end={role.toLowerCase()} data-node={id}>
                <span className="bx-muted">{role}</span> <strong>{label || names.symbol(id) || `symbol #${id}`}</strong>{" "}
                <button type="button" className="bx-button bx-small" onClick={() => controller.locate({ type: "symbol", id })}>
                  Locate
                </button>
                <QueryActions controller={controller} node={id} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
