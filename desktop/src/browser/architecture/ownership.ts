/**
 * Who owns the Architecture controller, and for how long (R-10.1).
 *
 * One controller per analysis (R-8): it outlives the view, so switching to
 * another view and back keeps the cut, filter, selection, history and
 * camera. A new analysis (Re-scan, or a refresh from elsewhere) ends the old
 * controller and starts a new one.
 *
 * R-10 found every Re-scan kept the previous controller, its `TreeModel`
 * and its `NodeIndex` alive (B6: four controllers after three Re-scans). The
 * controller was built inside the Explorer's render function, so its client
 * functions and stale callback were closures whose context was that
 * render's scope; that scope held the controller shown in that render — the
 * previous one — whose own callbacks held the render before it, and so on.
 * Disposing a controller did not drop its callbacks, so the chain never
 * broke.
 *
 * Here:
 *
 * - The controller is built by a module-level function, so its callbacks
 *   close over its arguments only, never over a render of the Explorer.
 * - `ArchitectureOwner` holds at most one controller and disposes it the
 *   moment the analysis changes (or the owner is closed). A disposed
 *   controller releases everything it held (`ArchitectureController.dispose`).
 * - A stale refusal is passed on only while its controller is the current
 *   one and still belongs to the analysis on screen; an old analysis's
 *   answer can never act on the new one.
 * - `useArchitectureController` hands the Explorer the controller only when
 *   it belongs to the analysis the Explorer is showing. During the render
 *   that installs a new analysis it returns `null`, so nothing rendered or
 *   memoised then refers to the previous analysis's controller or state.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import type { OverviewClient } from "../../overview/client";
import type { AnalysisId } from "../../session";
import type { Api } from "../api";
import { ArchitectureController, type ArchitectureClient, type ControllerOptions } from "./controller";

/** What a stale refusal is reported to, with the analysis it came from. */
export type StaleListener = (analysis: AnalysisId, error: unknown) => void;

/** The requests a controller makes: the overview client's, and the Explorer's own lookups. */
export function architectureClient(api: Api, overview: OverviewClient): ArchitectureClient {
  return {
    tree: (analysis, options) => overview.tree(analysis, options),
    cut: (tree, selection, tests, options) => overview.cut(tree, selection, tests, options),
    members: (tree, key, tests, offset, limit, options) => overview.members(tree, key, tests, offset, limit, options),
    evidence: (analysis, edge) => api.evidence(analysis, edge),
    trace: (analysis, node) => api.trace(analysis, node),
    blast: (analysis, node) => api.blast(analysis, node),
  };
}

/** Builds controllers; replaceable in tests. */
export type ControllerFactory = (options: ControllerOptions) => ArchitectureController;

const defaultFactory: ControllerFactory = (options) => new ArchitectureController(options);

/**
 * Holds the controller of the current analysis. Not React: the hook below
 * drives it, and the tests drive it directly.
 */
export class ArchitectureOwner {
  private current: ArchitectureController | null = null;
  private client: ArchitectureClient | null = null;
  private onStale: StaleListener;
  private readonly factory: ControllerFactory;

  constructor(onStale: StaleListener, factory: ControllerFactory = defaultFactory) {
    this.onStale = onStale;
    this.factory = factory;
  }

  /** The controller of `analysis` with `client`, making it (and ending the old one) if needed. */
  update(analysis: AnalysisId | null, client: ArchitectureClient | null): ArchitectureController | null {
    const current = this.current;
    if (current !== null && analysis === current.analysis && client === this.client) return current;
    this.end();
    if (analysis === null || client === null) return null;
    const made = this.factory({ analysis, client, onStale: (error) => this.stale(made, error) });
    this.current = made;
    this.client = client;
    return made;
  }

  /** The controller of the current analysis, if any. */
  controller(): ArchitectureController | null {
    return this.current;
  }

  /** Where stale refusals go from now on. */
  setStaleListener(onStale: StaleListener): void {
    this.onStale = onStale;
  }

  /** Ends the current controller; the owner can be used again. */
  end(): void {
    const current = this.current;
    this.current = null;
    this.client = null;
    current?.dispose();
  }

  private stale(from: ArchitectureController, error: unknown): void {
    // Only the current, live controller speaks for the analysis on screen.
    if (from !== this.current || from.isDisposed()) return;
    this.onStale(from.analysis, error);
  }
}

/**
 * The Architecture controller for `analysis`, or `null` while there is none
 * for exactly that analysis. `onStale` may change between renders; the
 * latest is used.
 */
export function useArchitectureController(
  analysis: AnalysisId | null,
  api: Api | null,
  overview: OverviewClient | null,
  onStale: StaleListener,
): ArchitectureController | null {
  const latest = useRef(onStale);
  latest.current = onStale;
  const owner = useMemo(() => new ArchitectureOwner((from, error) => latest.current(from, error)), []);
  const client = useMemo(() => (api === null || overview === null ? null : architectureClient(api, overview)), [api, overview]);
  const [made, setMade] = useState<ArchitectureController | null>(null);
  useEffect(() => {
    const next = owner.update(analysis, client);
    setMade(next);
    return undefined;
  }, [owner, analysis, client]);
  // Unmounting ends the controller.
  useEffect(() => () => owner.end(), [owner]);
  // Never the controller of another analysis, nor a disposed one.
  return made !== null && made.analysis === analysis && !made.isDisposed() ? made : null;
}
