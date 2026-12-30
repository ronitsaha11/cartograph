/**
 * The overview's hover and selection readout: display only.
 *
 * This is the smallest component that shows the renderer's semantics in
 * words. It is not the R-8 inspector: there is no member list, no evidence, no
 * pagination and no action. It imports nothing from Sigma, so it renders to
 * static markup in Node tests (`overview.presentation.test.ts`).
 */

import type { GroupDisc, RelationshipView } from "./build";
import {
  THICKNESS_LEGEND,
  UNCALIBRATED_NOTE,
  classRows,
  confidenceHistogram,
  distinctSentence,
  groupBadges,
  groupTitle,
  hiddenSentence,
  isHollow,
  relationshipSentence,
  relationships,
  testFilterSentence,
  type EndpointNames,
} from "./presentation";
import type { HiddenRelationship, OverviewNode, TestFilter } from "./types";

export function RelationshipReadout(props: {
  view: RelationshipView;
  tests: TestFilter;
  calibrated: boolean;
  names: EndpointNames;
}) {
  const { view, tests, calibrated, names } = props;
  const edge = view.edge;
  const histogram = confidenceHistogram(edge.confidence);
  const classes = classRows(edge.classes);
  return (
    <div className="ov-readout" data-kind={edge.direct ? "direct" : "aggregate"}>
      <p className="ov-headline">{relationshipSentence(edge, names)}</p>
      {(!edge.direct || edge.hidden > 0) && <p className="ov-filter">{testFilterSentence(tests, edge)}</p>}
      <p className="ov-distinct">{distinctSentence(edge)}</p>
      <table className="ov-classes">
        <caption>Path classes, source → target</caption>
        <tbody>
          {classes.map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.label}</th>
              <td>{row.count.toLocaleString("en-US")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="ov-histogram">
        <caption>Confidence histogram (provenance, value: count)</caption>
        <tbody>
          {histogram.map((row) => (
            <tr key={`${row.provenance}|${row.value}`}>
              <th scope="row">{row.provenance}</th>
              <td>{row.value}</td>
              <td>{row.count.toLocaleString("en-US")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!calibrated && <p className="ov-note">{UNCALIBRATED_NOTE}</p>}
      {!edge.direct && <p className="ov-note">{THICKNESS_LEGEND}</p>}
    </div>
  );
}

export function GroupReadout(props: { disc: GroupDisc }) {
  const { group } = props.disc;
  const coverage = group.counts.coverage;
  return (
    <div className="ov-readout" data-kind="group" data-hollow={isHollow(group) ? "true" : "false"}>
      <p className="ov-headline">{groupTitle(group)}</p>
      {group.path !== "" && <p className="ov-path">{group.path}</p>}
      <ul className="ov-badges">
        {groupBadges(group, props.disc.internal).map((badge) => (
          <li key={badge}>{badge}</li>
        ))}
      </ul>
      <p className="ov-coverage">
        {coverage.filesRead.total.toLocaleString("en-US")} files read,{" "}
        {coverage.filesWithParts.total.toLocaleString("en-US")} with mapped parts,{" "}
        {coverage.filesFailed.total.toLocaleString("en-US")} unreadable.
      </p>
      {props.disc.role === "container" && <p className="ov-note">Expanded: its contents are drawn inside it.</p>}
    </div>
  );
}

export function SymbolReadout(props: { node: OverviewNode; label: string }) {
  return (
    <div className="ov-readout" data-kind="symbol">
      <p className="ov-headline">{props.label}</p>
      <p className="ov-path">
        Node {props.node.id} in {props.node.group} ({props.node.test})
      </p>
    </div>
  );
}

/** The line stating what the test filter removed from the drawing. */
export function HiddenSummary(props: { hidden: readonly HiddenRelationship[]; tests: TestFilter; names: EndpointNames }) {
  if (props.tests === "include" || props.hidden.length === 0) {
    return null;
  }
  const total = props.hidden.reduce((sum, h) => sum + h.hidden, 0);
  return (
    <details className="ov-hidden">
      <summary>
        {relationships(total)} in {props.hidden.length} {props.hidden.length === 1 ? "connection" : "connections"} not drawn:
        every one involves a test path, and tests are excluded.
      </summary>
      <ul>
        {props.hidden.map((h) => (
          <li key={h.id}>{hiddenSentence(h, props.names)}</li>
        ))}
      </ul>
    </details>
  );
}
