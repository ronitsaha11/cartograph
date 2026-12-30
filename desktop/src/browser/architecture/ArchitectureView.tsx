/**
 * The Architecture view (R-8): the R-6 overview, drawn by the R-7.1
 * renderer, inside the Explorer's own frame.
 *
 * Above the map: Back, Collapse all, Fit, the test filter, and the statement
 * of what the relationships are. Below it: where the selection sits (the
 * breadcrumb), what the view covers, request groups that connected nothing,
 * and an outline of everything on screen with an Expand or Collapse control
 * for each group, so every action on the map can also be taken by keyboard.
 * Nothing is drawn over the map (`panels.test.tsx`).
 *
 * State lives in `ArchitectureController`; this component reads it and sends
 * the user's actions to it. It computes nothing about the repository.
 *
 * R-9: an active TRACE or BLAST is shown on the map through the renderer's
 * marks (rings, counts, symbol colours) and listed under it; a Locate is
 * framed once the cut it asked for is drawn.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { Hit, OverviewSelection } from "../../overview/draw";
import OverviewView from "../../overview/OverviewView";
import type { MapIdentification } from "../../overview/renderer";
import type { BlastResult } from "../../session";
import type { TraceResult } from "../api";
import { Controls, MapKey, Outline, Summary } from "./ArchitecturePanels";
import { QueryPanel } from "./ArchitectureQuery";
import type { ArchitectureController, ArchitectureState } from "./controller";
import { endpointNames } from "./model";
import { marksOf } from "./navigation";
import { problemText, treeProblemTitle } from "./wording";

export interface ArchitectureViewProps {
  controller: ArchitectureController;
  /** A symbol's name, from the analysis the Explorer already holds. */
  symbolLabel: (id: number) => string | undefined;
  /** R-9: opens the Explorer's own TRACE or BLAST view of the same answer. */
  onOpenFull?: (kind: "trace" | "blast", result: TraceResult | BlastResult) => void;
}

export function useArchitecture(controller: ArchitectureController): ArchitectureState {
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

export default function ArchitectureView({ controller, symbolLabel, onOpenFull }: ArchitectureViewProps) {
  const state = useArchitecture(controller);
  const { tree, model, shown, phase, treeProblem, pending, retryingIn, query, locate, selection } = state;
  const names = useMemo(() => endpointNames(model, symbolLabel), [model, symbolLabel]);
  const tests = shown?.cut.tests ?? "exclude";
  // Counted once per answer and filter; any cut shows the same marks.
  const marks = useMemo(
    () =>
      query === null || query.status !== "ready" || query.counts === null || model === null
        ? null
        : marksOf(query.kind, query.origin, query.nodes, query.counts, model, tests),
    [query, model, tests],
  );

  // R-10.1: what the map rings. A Locate selects its target, so it is ringed too.
  const drawnSelection = useMemo((): OverviewSelection | null => {
    if (selection.type === "group") {
      const id = model?.group(selection.index)?.id;
      return id === undefined ? null : { type: "group", id };
    }
    if (selection.type === "symbol") return { type: "symbol", id: selection.id };
    if (selection.type === "aggregate") return { type: "aggregate", id: selection.id };
    return null;
  }, [selection, model]);

  // R-10.2: the map key: how the map identifies each group on screen, and the entry pointed at.
  const [identity, setIdentity] = useState<MapIdentification | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  // After OverviewView (a child, so its effect runs first) has drawn the cut.
  // R-10.1: the map column scrolls; a Locate also brings the map into view.
  const mapBox = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (locate !== null && locate.ready) {
      controller.frameLocated();
      mapBox.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [controller, locate, shown]);

  const onSelect = useCallback(
    (hit: Hit | null) => {
      if (hit === null) controller.select({ type: "none" });
      else if (hit.type === "group") controller.select({ type: "group", index: hit.disc.group.index });
      else if (hit.type === "relationship") controller.select({ type: "aggregate", id: hit.view.edge.id });
      else controller.select({ type: "symbol", id: hit.nodeId });
    },
    [controller],
  );

  if (phase === "idle" || phase === "loading") {
    return (
      <section className="bx-arch bx-arch-status" aria-label="Architecture overview">
        <div className="bx-loading" role="status">
          <div className="bx-spinner" aria-hidden="true" />
          <p>
            {retryingIn !== null
              ? `The server is busy. Trying again in ${retryingIn} s.`
              : "Loading the architecture overview of this analysis…"}
          </p>
        </div>
      </section>
    );
  }

  if (phase === "failed" || tree === null || model === null) {
    const problem = treeProblem;
    return (
      <section className="bx-arch bx-arch-status" aria-label="Architecture overview">
        <div className="bx-banner bx-banner-error" role="alert" data-kind={problem?.kind}>
          <strong>{problem === null ? "The architecture overview could not be loaded." : treeProblemTitle(problem)}</strong>
          {problem !== null && <span> {problemText(problem)}</span>}
          {problem !== null && problem.final && (
            <p className="bx-arch-final">
              Retrying cannot change this for this analysis. The other views still show the whole analysis.
            </p>
          )}
          {problem !== null && !problem.final && (
            <p>
              <button type="button" className="bx-button bx-small" onClick={() => controller.retry()}>
                Try again
              </button>
            </p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="bx-canvas-area bx-arch bx-has-results" aria-label="Architecture overview" aria-busy={pending !== null}>
      <Controls controller={controller} state={state} />
      <div className="bx-canvas-wrap bx-arch-canvas" ref={mapBox}>
        {shown !== null ? (
          <OverviewView
            tree={tree}
            cut={shown.cut}
            change={shown.change}
            symbolLabel={symbolLabel}
            restoreCamera={controller.savedCamera()}
            onReady={(handle) => controller.attach(handle)}
            onLeave={(camera) => {
              controller.saveCamera(camera);
              controller.attach(null);
            }}
            onSelect={onSelect}
            marks={marks}
            selection={drawnSelection}
            onIdentify={setIdentity}
            preview={preview}
          />
        ) : (
          <div className="bx-loading" role="status">
            <div className="bx-spinner" aria-hidden="true" />
            <p>Loading the server's first view…</p>
          </div>
        )}
      </div>
      {shown !== null && (
        <div className="bx-results bx-arch-results">
          <MapKey
            identity={identity}
            model={model}
            selected={drawnSelection?.type === "group" ? drawnSelection.id : null}
            onLocate={(index) => controller.locate({ type: "group", index })}
            onPreview={setPreview}
          />
          <QueryPanel controller={controller} state={state} names={names} onOpenFull={onOpenFull} />
          <Summary state={state} cut={shown.model} names={names} />
          <Outline controller={controller} model={model} cut={shown.model} names={names} />
        </div>
      )}
    </section>
  );
}
