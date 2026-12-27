import "@xyflow/react/base.css";

import { Controls, ReactFlow, useReactFlow, ViewportPortal } from "@xyflow/react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
} from "react";

/**
 * A drawing on a sheet to drag and zoom. It starts as wide as there is room, between 55% and full
 * size so the words stay readable, from the top. It needs a ReactFlowProvider around it.
 */
export function Sheet({
  isOverview = false,
  onReady,
  children,
}: {
  /** Starts with all of it in sight, and leaves the mouse wheel to the page around it. */
  readonly isOverview?: boolean;
  /** Hears once the drawing is there and has its place. */
  readonly onReady?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <ReactFlow
      className="min-h-0 flex-1"
      style={{ background: "#f7f9fb" }}
      zoomOnDoubleClick={false}
      zoomOnScroll={!isOverview}
      preventScrolling={!isOverview}
      minZoom={0.2}
      maxZoom={1.75}
      proOptions={{ hideAttribution: true }}
    >
      <FittedContent isOverview={isOverview} onReady={onReady}>
        {children}
      </FittedContent>
    </ReactFlow>
  );
}

/** Puts a step in the middle of the drawing; unless it must, only when the step is out of sight. */
export function useShowStep(canvas: RefObject<HTMLElement | null>) {
  const { getZoom, screenToFlowPosition, setViewport } = useReactFlow();
  return useCallback(
    (id: string, isAlways: boolean) => {
      const pane = canvas.current?.querySelector(".react-flow")?.getBoundingClientRect();
      const card = canvas.current
        ?.querySelector(`[data-card="${CSS.escape(id)}"]`)
        ?.getBoundingClientRect();
      if (!pane || !card) return;
      const isInSight =
        card.left >= pane.left &&
        card.right <= pane.right &&
        card.top >= pane.top &&
        card.bottom <= pane.bottom;
      if (isInSight && !isAlways) return;
      const { x, y } = screenToFlowPosition({
        x: card.left + card.width / 2,
        y: card.top + card.height / 2,
      });
      const zoom = getZoom();
      // The library only learns of a new size, such as next to a panel, after it was drawn.
      void setViewport(
        { x: pane.width / 2 - x * zoom, y: pane.height / 2 - y * zoom, zoom },
        { duration: 300, interpolate: "linear" },
      );
    },
    [canvas, getZoom, screenToFlowPosition, setViewport],
  );
}

function FittedContent({
  isOverview,
  onReady,
  children,
}: {
  readonly isOverview: boolean;
  readonly onReady: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const { setViewport } = useReactFlow();
  // The portal shows up a moment after the drawing mounts.
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const fit = useCallback(async () => {
    const pane = sheet?.closest(".react-flow");
    if (!pane || !sheet) return;
    const { offsetWidth: width, offsetHeight: height } = sheet;
    const zoom = isOverview
      ? Math.max(Math.min(pane.clientWidth / width, pane.clientHeight / height, 1), 0.55)
      : Math.max(Math.min(pane.clientWidth / width, 1), 0.55);
    await setViewport({ x: Math.max((pane.clientWidth - width * zoom) / 2, 0), y: 0, zoom });
  }, [sheet, isOverview, setViewport]);
  const tellReady = useEffectEvent(() => onReady?.());
  useEffect(() => {
    if (!sheet) return;
    // The drawing is laid out after it mounts: fit it once it has a size, and leave it to the reader after that.
    const observer = new ResizeObserver(() => {
      if (sheet.offsetHeight === 0) return;
      observer.disconnect();
      void fit().then(tellReady);
    });
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [sheet, fit]);
  return (
    <>
      <ViewportPortal>
        <div ref={setSheet} style={{ width: "max-content", pointerEvents: "all" }}>
          {children}
        </div>
      </ViewportPortal>
      <Controls
        showInteractive={false}
        onFitView={() => void fit()}
        className="overflow-hidden rounded border"
        style={{ borderColor: "#dde3ea", background: "#fff" }}
      />
    </>
  );
}
