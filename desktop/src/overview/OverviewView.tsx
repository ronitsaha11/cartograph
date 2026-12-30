/**
 * The Architecture Overview's renderer component (R-7; browser only).
 *
 * A thin React wrapper over `OverviewRenderer` (`renderer.ts`): one renderer
 * per tree, created on mount and killed on unmount or when the tree changes;
 * each new `cut` is shown with the `change` that explains it, which decides
 * whether the camera fits (`camera.ts`).
 *
 * It has no controls of its own. R-8 drives it through props and through the
 * handle passed to `onReady` (fit, locate, zoom, camera state, scene). On
 * entry it fits (camera rule 1) unless R-8 hands it the camera it had when
 * the view was last left (`restoreCamera`), so switching views and back does
 * not move the map.
 */

import { useEffect, useRef } from "react";

import type { CutChange } from "./camera";
import type { DrawStats, Hit, OverviewSelection } from "./draw";
import { OverviewRenderer, type MapIdentification, type OverviewHandle } from "./renderer";
import type { OverviewMarks } from "./build";
import type { CutResult, OverviewTree } from "./types";

export interface OverviewViewProps {
  tree: OverviewTree;
  cut: CutResult;
  /** Why `cut` is the cut on screen; decides whether the camera fits. */
  change: CutChange;
  /** A symbol's label, e.g. from the flat scene. Never a coordinate. */
  symbolLabel?: (id: number) => string | undefined;
  onReady?: (handle: OverviewHandle) => void;
  onHover?: (hit: Hit | null) => void;
  onSelect?: (hit: Hit | null) => void;
  onDraw?: (stats: DrawStats & { overlayMs: number }) => void;
  /** Camera animation length in ms (0 jumps). */
  cameraDuration?: number;
  /**
   * R-8: where the camera was when this view was last left. When given, the
   * view returns there instead of fitting on entry. Read once, on mount.
   */
  restoreCamera?: { x: number; y: number; ratio: number; angle: number } | null;
  /** R-8: called with the camera state just before the renderer is removed. */
  onLeave?: (camera: { x: number; y: number; ratio: number; angle: number }) => void;
  /** R-9: a TRACE or BLAST result to show on whatever the cut draws; null for none. */
  marks?: OverviewMarks | null;
  /** R-10.1: the selected (or located) element, ringed and named on the map; null for none. */
  selection?: OverviewSelection | null;
  /**
   * R-10.2: how the groups on screen are identified (for the map key), once
   * the map has been still for a moment after it changed (not every frame
   * of a camera move).
   */
  onIdentify?: (identification: MapIdentification) => void;
  /** R-10.2: a group ringed lightly while its map-key entry is pointed at; null for none. */
  preview?: string | null;
}

/** R-10.2: how long the map must be unchanged before the map key is updated. */
export const IDENTIFY_SETTLE_MS = 150;

export default function OverviewView(props: OverviewViewProps) {
  const container = useRef<HTMLDivElement | null>(null);
  const renderer = useRef<OverviewRenderer | null>(null);
  const shown = useRef<CutResult | null>(null);
  // Callbacks are read through this, so changing one does not rebuild Sigma.
  const latest = useRef(props);
  latest.current = props;

  // One renderer per tree. Entering the view fits the camera (rule 1).
  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let identified: MapIdentification | null = null;
    const instance = new OverviewRenderer(element, props.tree, {
      cameraDuration: latest.current.cameraDuration,
      symbolLabel: (id) => latest.current.symbolLabel?.(id),
      onHover: (hit) => latest.current.onHover?.(hit),
      onSelect: (hit) => latest.current.onSelect?.(hit),
      onDraw: (stats) => latest.current.onDraw?.(stats),
      onIdentify: (identification) => {
        identified = identification;
        if (settle !== null) clearTimeout(settle);
        settle = setTimeout(() => {
          settle = null;
          if (identified !== null) latest.current.onIdentify?.(identified);
        }, IDENTIFY_SETTLE_MS);
      },
    });
    renderer.current = instance;
    instance.setMarks(latest.current.marks ?? null);
    instance.setSelection(latest.current.selection ?? null);
    instance.setCut(latest.current.cut, "enter");
    const saved = latest.current.restoreCamera;
    if (saved !== undefined && saved !== null) {
      instance.restoreCamera(saved);
    }
    shown.current = latest.current.cut;
    latest.current.onReady?.(instance);
    return () => {
      if (settle !== null) clearTimeout(settle);
      latest.current.onLeave?.(instance.cameraState());
      instance.kill();
      renderer.current = null;
      shown.current = null;
    };
  }, [props.tree]);

  // Every later cut is shown with the change that produced it.
  useEffect(() => {
    if (renderer.current === null || shown.current === props.cut) return;
    renderer.current.setCut(props.cut, latest.current.change);
    shown.current = props.cut;
  }, [props.cut]);

  // Marks change without a new cut (a query answered or cleared): no camera move.
  useEffect(() => {
    renderer.current?.setMarks(props.marks ?? null);
  }, [props.marks]);

  // The selection is drawn, never framed: selecting does not move the camera.
  useEffect(() => {
    renderer.current?.setSelection(props.selection ?? null);
  }, [props.selection]);

  useEffect(() => {
    renderer.current?.setPreview(props.preview ?? null);
  }, [props.preview]);

  return <div ref={container} className="ov-canvas" data-testid="overview-canvas" />;
}

export type { OverviewHandle } from "./renderer";
