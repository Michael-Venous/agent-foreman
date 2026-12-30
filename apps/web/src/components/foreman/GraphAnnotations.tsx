import { memo, type CSSProperties, type KeyboardEvent } from "react";

import {
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  type NodeAnnotation,
  type NodeAnnotationColor,
} from "@t3tools/shared/nodeFrames";

export const ANNOTATION_HEX: Record<NodeAnnotationColor, string> = {
  slate: "#64748b",
  blue: "#3b82f6",
  violet: "#8b5cf6",
  green: "#16a34a",
  amber: "#d97706",
};

const annotationLabel = (a: NodeAnnotation) =>
  a.kind === "frame" ? a.text || "Untitled frame" : a.text.split("\n")[0] || "Text box";

/**
 * Exact legacy HAPI frame/annotation layer:
 * - Frame interiors pass pointers straight through to canvas gestures (box select, node drag).
 * - Only the 4 frame border margins (12px left/right/bottom, 28px top) and the title bar capture pointers.
 * - Nested frames sort above their parent frames.
 * - Resize handle renders only when selected AND not a populated frame (frames with members auto-fit).
 */
export const GraphAnnotationLayer = memo(function GraphAnnotationLayer({
  annotations,
  selected,
  selectedTexts = [],
  zoom,
  onSelect,
  onAdjust,
  onContextMenu,
}: {
  readonly annotations: readonly NodeAnnotation[];
  readonly selected: string | null;
  readonly selectedTexts?: readonly string[];
  readonly zoom: number;
  readonly onSelect: (id: string) => void;
  readonly onAdjust: (annotation: NodeAnnotation) => void;
  readonly onContextMenu?: (id: string, x: number, y: number) => void;
}) {
  const handleKeyDown = (event: KeyboardEvent, a: NodeAnnotation, resize = false) => {
    const step = event.shiftKey ? 100 : 20;
    const dx = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
    const dy = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    event.stopPropagation();
    onAdjust(
      resize
        ? {
            ...a,
            width: Math.max(180, Math.min(8000, a.width + dx)),
            height: Math.max(100, Math.min(8000, a.height + dy)),
          }
        : { ...a, x: a.x + dx, y: a.y + dy },
    );
  };

  const depth = (a: NodeAnnotation) => {
    let d = 0;
    let id = a.id;
    const seen = new Set<string>();
    for (;;) {
      const parent = annotations.find((f) => f.members?.includes(`frame:${id}`));
      if (!parent || seen.has(parent.id)) return d;
      seen.add(parent.id);
      id = parent.id;
      d++;
    }
  };

  const ordered = [...annotations].sort(
    (a, b) => Number(a.kind !== "frame") - Number(b.kind !== "frame") || depth(a) - depth(b),
  );

  return (
    <>
      {ordered.map((a) => {
        const hex = ANNOTATION_HEX[a.color] ?? ANNOTATION_HEX.slate;
        const isSelected = selected === a.id || selectedTexts.includes(a.id);
        return (
          <section
            key={a.id}
            data-annotation-id={a.id}
            data-annotation-kind={a.kind}
            aria-label={`${a.kind === "frame" ? "Frame" : "Text box"}: ${annotationLabel(a)}`}
            className="pointer-events-none absolute rounded-xl border text-slate-100"
            style={{
              left: a.x,
              top: a.y,
              width: a.width,
              height: a.height,
              zIndex: a.kind === "frame" ? "auto" : 3,
              borderColor: isSelected ? hex : hex + (a.kind === "frame" ? "66" : "80"),
              borderWidth: isSelected ? 2 : 1,
              background: `color-mix(in srgb, ${hex} ${a.kind === "frame" ? 6 : 10}%, #0a0d12)`,
            }}
          >
            {a.kind === "frame" ? (
              <button
                type="button"
                data-annotation-select={a.id}
                style={{ cursor: "default" }}
                aria-label={`Select frame: ${annotationLabel(a)}`}
                onClick={(event) => {
                  if (event.detail === 0) onSelect(a.id);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onSelect(a.id);
                  onContextMenu?.(a.id, event.clientX, event.clientY);
                }}
                className="pointer-events-none absolute inset-0 h-full w-full cursor-default rounded-xl focus-visible:outline-2 focus-visible:outline-blue-400"
              />
            ) : null}

            {a.kind === "frame"
              ? (
                  [
                    ["left", { left: 0, top: 0, bottom: 0, width: FRAME_PADDING }],
                    ["right", { right: 0, top: 0, bottom: 0, width: FRAME_PADDING }],
                    ["bottom", { left: 0, right: 0, bottom: 0, height: FRAME_PADDING }],
                    ["top", { left: 0, right: 0, top: 0, height: FRAME_TOP_PADDING }],
                  ] as const
                ).map(([side, style]) => (
                  <div
                    key={side}
                    data-frame-margin={side}
                    data-annotation-move={a.id}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      onSelect(a.id);
                      onContextMenu?.(a.id, event.clientX, event.clientY);
                    }}
                    className="pointer-events-auto absolute cursor-move"
                    style={style as CSSProperties}
                  />
                ))
              : null}

            <button
              type="button"
              data-annotation-move={a.id}
              aria-pressed={a.kind === "text" ? isSelected : undefined}
              aria-label={`Move ${a.kind === "frame" ? "frame" : "text box"}: ${annotationLabel(a)}`}
              style={{ zIndex: a.kind === "frame" && selected === a.id ? 4 : undefined }}
              onContextMenu={(event) => {
                event.preventDefault();
                onSelect(a.id);
                onContextMenu?.(a.id, event.clientX, event.clientY);
              }}
              onClick={(event) => {
                if (event.detail === 0) onSelect(a.id);
              }}
              onKeyDown={(event) => handleKeyDown(event, a)}
              className={`pointer-events-auto absolute inset-x-0 top-0 min-w-0 cursor-move rounded-t-xl px-[9px] text-left focus-visible:outline-2 focus-visible:outline-blue-400 ${
                a.kind === "frame"
                  ? "h-[26px] text-[13px] leading-[18px] font-semibold"
                  : "h-full min-h-10 overflow-hidden rounded-b-xl py-[10px] text-[15px]"
              }`}
            >
              {a.kind === "frame" ? (
                <span
                  data-annotation-label={a.id}
                  className="inline-block max-w-full truncate align-middle"
                  style={{ color: `color-mix(in srgb, ${hex} 55%, white)` }}
                >
                  {annotationLabel(a)}
                </span>
              ) : (
                <span
                  data-annotation-label={a.id}
                  className="block h-full whitespace-pre-wrap break-words leading-[1.5] text-slate-200"
                >
                  {a.text || "Text box"}
                </span>
              )}
            </button>

            {selected === a.id && !(a.kind === "frame" && a.members?.length) ? (
              <button
                type="button"
                data-annotation-resize={a.id}
                aria-label={`Resize ${a.kind === "frame" ? "frame" : "text box"}: ${annotationLabel(a)}`}
                onKeyDown={(event) => handleKeyDown(event, a, true)}
                style={{
                  zIndex: 4,
                  scale: Math.max(1, 0.85 / zoom),
                  transformOrigin: "bottom right",
                }}
                className="pointer-events-auto absolute right-0 bottom-0 flex h-8 w-8 cursor-nwse-resize items-center justify-center rounded-br-xl text-slate-400 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400"
              >
                ◢
              </button>
            ) : null}
          </section>
        );
      })}
    </>
  );
});
