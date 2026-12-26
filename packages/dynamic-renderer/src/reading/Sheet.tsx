import "@xyflow/react/base.css";

import { Controls, ReactFlow, useReactFlow, ViewportPortal } from "@xyflow/react";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useState } from "react";

/**
 * A drawing on a sheet to drag and zoom. It starts as wide as there is room, between 55% and full
 * size so the words stay readable, from the top. It needs a ReactFlowProvider around it.
 */
export function Sheet({
  onReady,
  children,
}: {
  /** Hears once the drawing is there and has its place. */
  readonly onReady?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <ReactFlow
      className="min-h-0 flex-1"
      style={{ background: "#f7f9fb" }}
      zoomOnDoubleClick={false}
      minZoom={0.2}
      maxZoom={1.75}
      proOptions={{ hideAttribution: true }}
    >
      <FittedContent onReady={onReady}>{children}</FittedContent>
    </ReactFlow>
  );
}

function FittedContent({
  onReady,
  children,
}: {
  readonly onReady: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const { setViewport } = useReactFlow();
  // The portal shows up a moment after the drawing mounts.
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const fit = useCallback(async () => {
    const pane = sheet?.closest(".react-flow");
    if (!pane || !sheet) return;
    const { offsetWidth: width } = sheet;
    const zoom = Math.max(Math.min(pane.clientWidth / width, 1), 0.55);
    await setViewport({ x: Math.max((pane.clientWidth - width * zoom) / 2, 0), y: 0, zoom });
  }, [sheet, setViewport]);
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
