/**
 * R-9: the Explorer's search box, in the Architecture view.
 *
 * The same box and the same label ranking as every other view
 * (`search.ts`); in Architecture each match also says where the tree puts
 * it, so 64 functions called `get` can be told apart, and groups are found
 * by their path. Choosing a result locates it: the view opens exactly the
 * groups above it and frames it.
 *
 * Results are derived from one analysis's scene and tree and carry that
 * analysis's id; a pick from another analysis is ignored, so nothing from
 * an older analysis can be acted on.
 *
 * Does not import Sigma.
 */

import { useMemo, useSyncExternalStore } from "react";

import type { SceneNode } from "../../session";
import { plainKind } from "../plain";
import type { ArchitectureController, ArchitectureState } from "./controller";
import { type GroupResult, type LocateTarget, type NodeIndex, parseQuery, searchGroups, searchSymbols, type SymbolResult } from "./navigation";

/** How many of each kind the list shows; the rest are counted. */
export const GROUP_LIST = 8;
export const SYMBOL_LIST = 100;

export interface ArchitectureResults {
  analysis: number;
  groups: GroupResult[];
  symbols: SymbolResult[];
  /** Groups first when the query looks like a path. */
  groupsFirst: boolean;
}

const noController = () => () => undefined;
const noState = () => null;

/** The controller's state, or null without a controller (hooks cannot be conditional). */
export function useControllerState(controller: ArchitectureController | null): ArchitectureState | null {
  return useSyncExternalStore(
    controller === null ? noController : controller.subscribe,
    controller === null ? noState : controller.getState,
    controller === null ? noState : controller.getState,
  );
}

/**
 * `architectureResults`, kept while its inputs are the same; null when not
 * `active`. A hook, so the Explorer passes the state in as an argument and
 * no closure of its own refers to it (R-10.1).
 */
export function useArchitectureResults(
  active: boolean,
  analysis: number | null,
  scene: readonly SceneNode[] | null,
  state: ArchitectureState | null,
  query: string,
): ArchitectureResults | null {
  return useMemo(() => (active ? architectureResults(analysis, scene, state, query) : null), [active, analysis, scene, state, query]);
}

/**
 * Architecture results for `query`, or null when the tree is not loaded or
 * belongs to another analysis than the scene's.
 */
export function architectureResults(
  analysis: number | null,
  scene: readonly SceneNode[] | null,
  state: ArchitectureState | null,
  query: string,
): ArchitectureResults | null {
  if (analysis === null || scene === null || state === null || state.nodes === null || state.model === null) return null;
  if (state.analysis !== analysis || state.tree?.analysis !== analysis) return null;
  const parsed = parseQuery(query);
  if (parsed.text === "") return null;
  return {
    analysis,
    groups: searchGroups(state.model, parsed),
    symbols: searchSymbols(scene, state.nodes, parsed),
    groupsFirst: parsed.text.includes("/"),
  };
}

/** What choosing a result locates. */
export function targetOf(result: GroupResult | SymbolResult): LocateTarget {
  return result.type === "group" ? { type: "group", index: result.index } : { type: "symbol", id: result.id };
}

/** The result Enter takes: the first row of the list. */
export function firstResult(results: ArchitectureResults): GroupResult | SymbolResult | undefined {
  return results.groupsFirst ? (results.groups[0] ?? results.symbols[0]) : (results.symbols[0] ?? results.groups[0]);
}

function count(shown: number, total: number, noun: string): string {
  return shown < total ? `${shown} of ${total.toLocaleString("en-US")} ${noun}` : `${total.toLocaleString("en-US")} ${noun}`;
}

export function ArchitectureSearchList({
  results,
  onPick,
  where,
}: {
  results: ArchitectureResults;
  onPick: (result: GroupResult | SymbolResult) => void;
  /** A symbol's declaration line, from the report (`file:line`), when known. */
  where?: (id: number) => { file?: string; line?: number } | undefined;
}) {
  const groups = results.groups.slice(0, GROUP_LIST);
  const symbols = results.symbols.slice(0, SYMBOL_LIST);
  if (groups.length === 0 && symbols.length === 0) {
    return (
      <p className="bx-search-results bx-search-none" id="bx-search-count" role="status">
        No group path or part of the map is named like that.
      </p>
    );
  }
  const groupRows = groups.map((g) => (
    <li key={`g${g.index}`} data-result="group" data-group={g.id}>
      <button type="button" onClick={() => onPick(g)}>
        <span>{g.path}</span>
        <span className="bx-kind">{g.kind}</span>
        <span className="bx-muted">{g.parent === null ? "the repository" : `in ${g.parent}`}</span>
      </button>
    </li>
  ));
  const symbolRows = symbols.map((s) => {
    const at = where?.(s.id);
    return (
      <li key={`n${s.id}`} data-result="symbol" data-node={s.id}>
        <button type="button" onClick={() => onPick(s)}>
          <span>{s.label}</span>
          <span className="bx-kind">{plainKind(s.kind).replace(/^An? /, "")}</span>
          {/* R-10.1: a long path is shortened; its line number and test mark never are. */}
          <span className="bx-muted bx-arch-search-path">
            <span className="bx-arch-search-file">{at?.file !== undefined && at.line !== undefined ? at.file : s.path}</span>
            <span className="bx-arch-search-line">
              {at?.file !== undefined && at.line !== undefined ? `:${at.line}` : ""}
              {s.test === "test" ? " · test path" : ""}
            </span>
          </span>
        </button>
      </li>
    );
  });
  const heading = (text: string) => (
    <li className="bx-search-heading" role="presentation">
      {text}
    </li>
  );
  const groupBlock = groups.length > 0 ? [heading(`Groups: ${count(groups.length, results.groups.length, "by path")}`), ...groupRows] : [];
  const symbolBlock =
    symbols.length > 0 ? [heading(`Parts: ${count(symbols.length, results.symbols.length, "by name")}`), ...symbolRows] : [];
  const narrow =
    results.symbols.length > 1 && new Set(results.symbols.map((s) => s.label)).size < results.symbols.length
      ? " Repeated names differ by where they are; add a path to narrow them, e.g. “get apps/api”."
      : "";
  return (
    <ul className="bx-search-results bx-arch-search" role="listbox" aria-label="Matching groups and parts">
      {results.groupsFirst ? [...groupBlock, ...symbolBlock] : [...symbolBlock, ...groupBlock]}
      <li className="bx-search-count" id="bx-search-count" role="status">
        {results.groups.length.toLocaleString("en-US")} {results.groups.length === 1 ? "group" : "groups"} and{" "}
        {results.symbols.length.toLocaleString("en-US")} {results.symbols.length === 1 ? "part" : "parts"}. Choosing one shows it in place;
        Enter takes the first.{narrow}
      </li>
    </ul>
  );
}

export type { NodeIndex };
