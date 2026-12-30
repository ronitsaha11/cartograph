/**
 * The Architecture view's controls and lists (R-8), apart from the map so
 * they render to static markup in Node tests: the toolbar (Back, Collapse
 * all, Fit, the test filter), the statement of what relationships are shown,
 * a refused view's reason, the breadcrumb, the summary of what the view
 * covers and the outline of what is on the map, with an Expand or Collapse
 * control for each group. R-10.2: the map key, which names every group the
 * map shows by its number (or cannot mark at this zoom).
 */

import { HiddenSummary } from "../../overview/Readout";
import { groupName, kindWord, type EndpointNames } from "../../overview/presentation";
import type { GroupIdentity, MapIdentification } from "../../overview/renderer";
import type { Endpoint, OverviewGroup } from "../../overview/types";
import ShowMore from "../ShowMore";
import type { ArchitectureController, ArchitectureState, Recovery } from "./controller";
import { breadcrumb, conservation, type CutModel, type TreeModel, unconnectedRequests } from "./model";
import { filterLabel, problemText, RELATIONSHIPS_STATEMENT, unconnectedSentence } from "./wording";

/** The group a selection sits in, for the breadcrumb. */
export function selectedGroupIndex(state: ArchitectureState): number {
  const { selection, model } = state;
  if (model === null) return 0;
  if (selection.type === "group") return selection.index;
  if (selection.type === "symbol") {
    const node = model.tree.nodes.find((x) => x.id === selection.id);
    return node === undefined ? 0 : (model.indexOf(node.group) ?? 0);
  }
  return 0;
}

export function Controls({ controller, state }: { controller: ArchitectureController; state: ArchitectureState }) {
  const { model, shown, cutProblem, pending, history, retryingIn } = state;
  if (model === null) return null;
  const tests = controller.activeTests();
  const crumbs = breadcrumb(model, selectedGroupIndex(state));
  return (
    <>
      <div className="bx-filterbar bx-arch-toolbar" role="group" aria-label="Architecture controls">
        <button
          type="button"
          className="bx-button bx-small"
          onClick={() => controller.back()}
          disabled={history.length === 0}
          title="Return to the previous set of expanded groups. The browser's own Back is not affected."
        >
          ← Previous view
        </button>
        <button type="button" className="bx-button bx-small" onClick={() => controller.collapseAll()}>
          Collapse all
        </button>
        <button type="button" className="bx-button bx-small" onClick={() => controller.fit()}>
          Fit
        </button>
        <fieldset className="bx-arch-filter">
          <legend>Relationships involving test paths</legend>
          <label>
            <input type="radio" name="bx-arch-tests" checked={tests === "exclude"} onChange={() => controller.setTests("exclude")} />
            Exclude
          </label>
          <label>
            <input type="radio" name="bx-arch-tests" checked={tests === "include"} onChange={() => controller.setTests("include")} />
            Include
          </label>
        </fieldset>
        <span className="bx-muted bx-filter-summary" role="status" aria-live="polite">
          {pending !== null
            ? retryingIn !== null
              ? `The server is busy. Trying again in ${retryingIn} s.`
              : "Loading the view…"
            : shown !== null
              ? filterLabel(shown.cut.tests)
              : ""}
        </span>
      </div>
      <p className="bx-arch-statement">{RELATIONSHIPS_STATEMENT}</p>
      {cutProblem !== null && (
        <div
          className="bx-banner bx-banner-error bx-arch-problem"
          role="alert"
          data-kind={cutProblem.kind}
          data-deterministic={cutProblem.deterministic === true ? "true" : undefined}
        >
          <strong>{cutProblem.kind === "busy" ? "The server is busy." : "That view was not shown."}</strong>{" "}
          <span>{problemText(cutProblem)}</span>
          {shown !== null && <span> The view below is the last one the server sent.</span>}
          {cutProblem.deterministic === true ? (
            <>
              <span> Asking again for the same view gets the same answer.</span>
              <span className="bx-arch-recovery">
                {controller.recoveries().map((r) => (
                  <button key={recoveryKey(r)} type="button" className="bx-button bx-small" data-recovery={r.type} onClick={() => controller.recover(r)}>
                    {recoveryLabel(r, model)}
                  </button>
                ))}
              </span>
            </>
          ) : (
            <span className="bx-arch-recovery">
              {!cutProblem.final && (
                <button type="button" className="bx-button bx-small" onClick={() => controller.retry()}>
                  Try again
                </button>
              )}
              <button type="button" className="bx-button bx-small" onClick={() => controller.dismissProblem()}>
                Dismiss
              </button>
            </span>
          )}
        </div>
      )}
      <nav className="bx-arch-crumbs" aria-label="Where the selection is">
        <ol>
          {crumbs.map((crumb, i) => (
            <li key={crumb.index}>
              {i === crumbs.length - 1 ? (
                <span aria-current="location">{crumb.label}</span>
              ) : (
                <button type="button" className="bx-link" onClick={() => controller.select({ type: "group", index: crumb.index })}>
                  {crumb.label}
                </button>
              )}
            </li>
          ))}
        </ol>
      </nav>
    </>
  );
}

function recoveryKey(r: Recovery): string {
  return r.type === "openOnly" || r.type === "details" ? `${r.type}:${r.group}` : r.type;
}

/** A recovery's button, naming the group it acts on (R-10.1). */
export function recoveryLabel(r: Recovery, model: TreeModel): string {
  const name = (index: number) => {
    const g = model.group(index);
    return g === undefined ? "that group" : groupName(g);
  };
  switch (r.type) {
    case "openOnly":
      return r.target.type === "symbol" ? `Open only the way to it (in ${name(r.group)})` : `Open only ${name(r.group)}`;
    case "details":
      return `Show what ${name(r.group)} holds, without opening it`;
    case "collapseAll":
      return "Collapse all";
    case "keep":
      return "Keep this view";
  }
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * R-10.2: the map key. A group the map has no room to name beside its disc
 * is drawn with its number; the key names each number, so every dot on the
 * map can be told by name without selecting it. Groups with no room even for
 * a number at this zoom are listed too. Each entry rings its group on the map
 * while pointed at or focused, and selects and frames it when chosen (the
 * same Locate as search). The selected group, when the map numbers it or has
 * no title for it, is marked as current. Below the map, never over it.
 */
export function MapKey({
  identity,
  model,
  selected,
  onLocate,
  onPreview,
}: {
  identity: MapIdentification | null;
  model: TreeModel;
  /** The selected group's id, when a group is selected. */
  selected: string | null;
  onLocate: (index: number) => void;
  onPreview: (group: string | null) => void;
}) {
  if (identity === null) return null;
  const current = identity.groups.find((g) => g.id === selected && g.how === "selected");
  const numbered = [...identity.numbered, ...(current === undefined ? [] : [current])].sort((a, b) => a.number - b.number);
  const { unmarked } = identity;
  const entry = (g: GroupIdentity, numberShown: boolean) => {
    const group = model.groupById(g.id);
    if (group === undefined) return null;
    const path = groupName(group);
    return (
      <li key={g.id} data-group={g.id} data-number={g.number}>
        <button
          type="button"
          className="bx-link bx-arch-key-entry"
          aria-current={g.id === selected ? "true" : undefined}
          aria-label={`${numberShown ? `${g.number}: ` : ""}${path}, ${kindWord(group)}. Select it and frame it on the map.`}
          onClick={() => onLocate(group.index)}
          onMouseEnter={() => onPreview(g.id)}
          onMouseLeave={() => onPreview(null)}
          onFocus={() => onPreview(g.id)}
          onBlur={() => onPreview(null)}
        >
          {numberShown && <span className="bx-arch-key-number">{g.number}</span>}
          <span className="bx-arch-key-name">{group.label}</span>
          {path !== group.label && <span className="bx-muted bx-arch-key-path">{path}</span>}
        </button>
      </li>
    );
  };
  return (
    <section className="bx-arch-key" aria-label="Map key">
      <h2>Map key</h2>
      <p className="bx-muted">
        {numbered.length === 0 && unmarked.length === 0
          ? "Every group on the map is named on it."
          : numbered.length > 0
            ? "A number on the map stands for the group of that number below. Choose one to select it and frame it."
            : "Every group the map has room to mark is named on it."}
      </p>
      {numbered.length > 0 && (
        <ShowMore items={numbered} noun="numbered groups" step={40} className="bx-arch-list bx-arch-key-list" render={(g) => entry(g, true)} />
      )}
      {unmarked.length > 0 && (
        <>
          <h3>Too crowded to mark at this zoom</h3>
          <p className="bx-muted">
            {unmarked.length.toLocaleString("en-US")} {unmarked.length === 1 ? "group is" : "groups are"} on the map with no room even for a
            number here. Choose one to select it and frame it, or zoom in; pointing at a dot names it.
          </p>
          <ShowMore items={unmarked} noun="groups" step={40} className="bx-arch-list bx-arch-key-list" render={(g) => entry(g, false)} />
        </>
      )}
    </section>
  );
}

export function Summary({ state, cut, names }: { state: ArchitectureState; cut: CutModel; names: EndpointNames }) {
  const model = state.model;
  if (model === null) return null;
  const repo = model.tree.groups[0];
  const coverage = repo?.counts.coverage;
  const groups = cut.shownGroups.size;
  const symbols = cut.shownSymbols.size;
  const aggregates = cut.cut.aggregates.filter((a) => !a.direct).length;
  const direct = cut.cut.aggregates.length - aggregates;
  const check = conservation(cut.cut);
  const unconnected = unconnectedRequests(model, cut);
  return (
    <section className="bx-arch-summary" aria-label="What this view covers">
      <h2>In this view</h2>
      <p>
        {n(groups)} {groups === 1 ? "group" : "groups"} and {n(symbols)} {symbols === 1 ? "symbol" : "symbols"};{" "}
        {n(aggregates)} {aggregates === 1 ? "aggregate" : "aggregates"} and {n(direct)} direct{" "}
        {direct === 1 ? "relationship" : "relationships"}. {filterLabel(cut.cut.tests)}
      </p>
      {coverage !== undefined && (
        <p className="bx-muted">
          Coverage of the analysis: {n(coverage.filesRead.total)} files read, {n(coverage.filesWithParts.total)} with
          mapped parts, {n(coverage.filesFailed.total)} unreadable, {n(coverage.filesWithDiagnostics.total)} with
          diagnostics.
        </p>
      )}
      {unconnected.length > 0 && (
        <ShowMore
          items={unconnected}
          step={3}
          noun="groups whose requests connected to no route"
          className="bx-arch-callouts"
          render={(u) => (
            <li className="bx-callout" role="note" key={u.group.id} data-group={u.group.id}>
              {unconnectedSentence(u.group, u.requests)}
            </li>
          )}
        />
      )}
      <HiddenSummary hidden={cut.cut.hiddenRelationships} tests={cut.cut.tests} names={names} />
      <details className="bx-arch-conservation">
        <summary>
          Every relationship is accounted for: {n(check.total)} in all
          {check.holds ? "" : " (the server's totals do not add up; see below)"}.
        </summary>
        <table>
          <caption>Per kind: total = excluded by the filter + drawn in an aggregate + inside one element</caption>
          <thead>
            <tr>
              <th scope="col">Kind</th>
              <th scope="col">Total</th>
              <th scope="col">Excluded</th>
              <th scope="col">Aggregated</th>
              <th scope="col">Internal</th>
              <th scope="col">Adds up</th>
            </tr>
          </thead>
          <tbody>
            {check.kinds.map((k) => (
              <tr key={k.kind} data-holds={k.holds ? "true" : "false"}>
                <th scope="row">{k.kind}</th>
                <td>{n(k.total)}</td>
                <td>{n(k.excluded)}</td>
                <td>{n(k.aggregated)}</td>
                <td>{n(k.internal)}</td>
                <td>{k.holds ? "yes" : "no"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

function groupLine(group: OverviewGroup): string {
  return `${group.kind === "unlocated" ? group.label : groupName(group)} · ${kindWord(group)}`;
}

export function Outline({
  controller,
  model,
  cut,
  names,
}: {
  controller: ArchitectureController;
  model: TreeModel;
  cut: CutModel;
  names: EndpointNames;
}) {
  const shown: OverviewGroup[] = [];
  const symbols: number[] = [];
  for (const element of cut.cut.elements as Endpoint[]) {
    if (element.type === "group") {
      const group = model.groupById(element.id);
      if (group !== undefined) shown.push(group);
    } else {
      symbols.push(element.id);
    }
  }
  const opened = cut.cut.expandAll
    ? []
    : cut.cut.expanded.map((i) => model.group(i)).filter((g): g is OverviewGroup => g !== undefined);
  return (
    <section className="bx-arch-outline" aria-label="Groups and symbols on the map">
      <h2>On the map</h2>
      <ShowMore
        items={shown}
        noun="groups"
        className="bx-arch-list"
        render={(group) => (
          <li key={group.id} data-group={group.id}>
            <button type="button" className="bx-link" onClick={() => controller.select({ type: "group", index: group.index })}>
              {groupLine(group)}
            </button>
            {group.counts.revealed > 0 ? (
              <button
                type="button"
                className="bx-button bx-small"
                onClick={() => controller.expand(group.index)}
                aria-label={`Expand ${group.label}`}
              >
                Expand
              </button>
            ) : (
              <span className="bx-muted">nothing inside to show</span>
            )}
          </li>
        )}
      />
      {opened.length > 0 && (
        <>
          <h3>Expanded groups</h3>
          <ShowMore
            items={opened}
            noun="expanded groups"
            className="bx-arch-list"
            render={(group) => (
              <li key={group.id} data-group={group.id}>
                <button type="button" className="bx-link" onClick={() => controller.select({ type: "group", index: group.index })}>
                  {groupLine(group)}
                </button>
                <button
                  type="button"
                  className="bx-button bx-small"
                  onClick={() => controller.collapse(group.index)}
                  aria-label={`Collapse ${group.label}`}
                >
                  Collapse
                </button>
              </li>
            )}
          />
        </>
      )}
      {symbols.length > 0 && (
        <>
          <h3>Symbols</h3>
          <ShowMore
            items={symbols}
            noun="symbols"
            className="bx-arch-list"
            render={(id) => (
              <li key={id}>
                <button type="button" className="bx-link" onClick={() => controller.select({ type: "symbol", id })}>
                  {names.symbol(id) ?? `symbol #${id}`}
                </button>
              </li>
            )}
          />
        </>
      )}
    </section>
  );
}
