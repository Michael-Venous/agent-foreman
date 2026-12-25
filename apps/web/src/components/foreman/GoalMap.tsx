import { XIcon } from "lucide-react";
import { memo, useEffect, useRef, type CSSProperties } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { GoalDetails, GoalForm, TONES } from "./Goals";
import { GOAL_COLOR, goalsBefore, type GoalDot } from "./goalMap";
import { goalAction, type Goal } from "./goalsStore";
import type { GoalTone } from "./goalStatus";
import type { GraphPoint } from "@t3tools/shared/nodeFrames";

const DASH: Partial<Record<GoalTone, string>> = {
  working: "8 6",
  waiting: "3 6",
  draft: "1 6",
};

function Line({ d, tone, halo = false }: { d: string; tone: GoalTone; halo?: boolean }) {
  return (
    <>
      {/* Lets the line stand out where it crosses cards. */}
      {halo ? <path d={d} stroke="#0a0d12" strokeWidth={6} /> : null}
      <path
        d={d}
        stroke={GOAL_COLOR[tone]}
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={DASH[tone]}
        opacity={tone === "waiting" ? 0.75 : tone === "draft" ? 0.6 : 1}
        className={
          tone === "working"
            ? "motion-safe:[animation:foremanWireFlow_0.9s_linear_infinite]"
            : undefined
        }
      />
    </>
  );
}

const LAYER = "pointer-events-none absolute top-0 left-0 overflow-visible";

/** The part of each line that runs behind the cards. */
export const GoalLines = memo(function GoalLines({ dots }: { dots: readonly GoalDot[] }) {
  return (
    <g fill="none">
      {dots.map((dot) => (
        <g key={dot.goal.id}>
          {dot.trunk ? <Line d={dot.trunk} tone={dot.tone} /> : null}
          {dot.branches.map((b) => (
            <Line key={b.nodeId} d={b.curve} tone={b.tone} />
          ))}
        </g>
      ))}
    </g>
  );
});

/** Lines between packed cards, and the dots, which stay on top. */
export const GoalDots = memo(function GoalDots(props: {
  readonly dots: readonly GoalDot[];
  readonly goals: readonly Goal[];
  readonly names: boolean;
  /** The goal that is open, dragged or a drop target. */
  readonly active: readonly string[];
  readonly onToggle: (goalId: string) => void;
}) {
  const { dots, goals, active } = props;
  return (
    <>
      <svg width={1} height={1} fill="none" className={LAYER} style={{ zIndex: 3 }}>
        {dots.flatMap((dot) =>
          dot.branches.map((b) =>
            b.seam ? <Line key={`${dot.goal.id}:${b.nodeId}`} d={b.seam} tone={b.tone} halo /> : null,
          ),
        )}
        {/* What an open goal waits for. */}
        {dots
          .filter((dot) => active.includes(dot.goal.id))
          .flatMap((dot) =>
            goalsBefore(dot.goal, goals).flatMap((before) => {
              const from = dots.find((d) => d.goal.id === before.id);
              if (!from) return [];
              const lift = Math.min(from.y, dot.y) - 34;
              return (
                <path
                  key={`${before.id}>${dot.goal.id}`}
                  d={`M${from.x} ${from.y}C${from.x} ${lift} ${dot.x} ${lift} ${dot.x} ${dot.y}`}
                  stroke="#e2e8f0"
                  strokeWidth={1.5}
                  strokeDasharray="2 5"
                  strokeLinecap="round"
                />
              );
            }),
          )}
      </svg>
      {dots.map((dot) => {
        const on = active.includes(dot.goal.id);
        const name = `${dot.goal.title}: ${dot.label}`;
        return (
          <div
            key={dot.goal.id}
            data-goal-dot={dot.goal.id}
            role="button"
            tabIndex={0}
            aria-expanded={on}
            aria-label={`Goal, ${name}`}
            title={name}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              props.onToggle(dot.goal.id);
            }}
            style={
              {
                left: dot.x - 14,
                top: dot.y - 14,
                zIndex: 5,
                "--goal": GOAL_COLOR[dot.tone],
              } as CSSProperties
            }
            className="group/goal absolute flex size-7 cursor-pointer touch-none items-center justify-center rounded-full outline-none"
          >
            <span
              style={{ scale: "var(--port-scale, 1)" } as CSSProperties}
              className={cn(
                "size-3.5 rounded-full border-[3px] border-(--goal) bg-[#0a0d12] shadow-[0_0_0_3px_#0a0d12] transition-transform group-hover/goal:scale-125 group-focus-visible/goal:ring-2 group-focus-visible/goal:ring-blue-400",
                dot.tone === "draft" ? "border-2 border-dashed" : null,
                on ? "scale-125 bg-(--goal)" : null,
              )}
            />
            {props.names && dot.labelWidth > 0 ? (
              <span
                style={{ maxWidth: dot.labelWidth }}
                className="absolute left-[25px] truncate rounded bg-[#0a0d12]/90 px-1 text-[11px] leading-4 font-medium text-slate-200"
              >
                {dot.goal.title}
              </span>
            ) : null}
          </div>
        );
      })}
    </>
  );
});

/** An open goal, optionally adding a session to it, or a new goal for one. */
export type GoalPanelState =
  | { readonly goalId: string; readonly session?: string }
  | { readonly goalId: null; readonly session: string; readonly at: GraphPoint };

/** What the pointer will do when let go. */
export function GoalHint({ at, scale, text }: { at: GraphPoint; scale: number; text: string }) {
  return (
    <div
      style={{ left: at.x, top: at.y, zIndex: 40, scale: 1 / scale, transformOrigin: "0 0" }}
      className="pointer-events-none absolute"
    >
      <span className="absolute top-4 left-4 rounded-lg border border-border bg-popover px-2 py-1 text-xs font-medium whitespace-nowrap text-popover-foreground shadow-lg">
        {text}
      </span>
    </div>
  );
}

const WIDTH = 344;

/** A goal opened from its dot, placed beside it and kept inside the canvas. */
export function GoalPanel(props: {
  readonly panel: GoalPanelState;
  readonly goal: Goal | null;
  readonly goals: readonly Goal[];
  readonly tone: GoalTone;
  readonly label: string;
  /** The dot, in canvas pixels. */
  readonly at: GraphPoint;
  readonly canvas: { readonly width: number; readonly height: number };
  readonly onClose: () => void;
}) {
  const { panel, goal, at, canvas, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);

  const phone = canvas.width < 520;
  const below = canvas.height - at.y - 30;
  const above = at.y - 80;
  const style: CSSProperties = phone
    ? { left: 8, right: 8, bottom: 8, maxHeight: canvas.height * 0.66 }
    : {
        width: WIDTH,
        left: Math.max(8, Math.min(at.x - 24, canvas.width - WIDTH - 8)),
        ...(below >= 320 || below >= above
          ? { top: Math.max(60, Math.min(at.y + 20, canvas.height - 260)) }
          : { bottom: canvas.height - at.y + 20 }),
        maxHeight: Math.min(560, Math.max(240, below >= 320 || below >= above ? below : above)),
      };
  return (
    <div
      ref={ref}
      data-graph-ui
      data-goal-panel
      role="dialog"
      aria-label={goal ? `Goal: ${goal.title}` : "New goal"}
      tabIndex={-1}
      style={{ ...style, borderColor: GOAL_COLOR[props.tone] }}
      className="absolute z-40 flex flex-col rounded-xl border bg-popover text-popover-foreground shadow-2xl outline-none"
    >
      <header className="flex items-start gap-2 px-3 pt-2.5 pb-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm leading-tight font-semibold">{goal?.title ?? "New goal"}</h2>
          {goal ? (
            <span className={cn("mt-1 flex items-center gap-1.5 text-xs", TONES[props.tone].text)}>
              <span className={cn("size-2 rounded-full", TONES[props.tone].dot)} />
              {props.label}
            </span>
          ) : null}
        </div>
        {goal?.place ? (
          <Button
            size="xs"
            variant="ghost"
            title="Put the dot back in its automatic place"
            onClick={() =>
              void goalAction({ action: "save_goal", goalId: goal.id, place: null }).catch(() => {})
            }
          >
            Reset place
          </Button>
        ) : null}
        <Button size="icon-xs" variant="ghost" aria-label="Close goal" onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3">
        {goal ? (
          <GoalDetails
            key={`${goal.id}:${panel.session ?? ""}`}
            goal={goal}
            goals={props.goals}
            {...(panel.session ? { addFor: panel.session } : {})}
          />
        ) : (
          <GoalForm
            goal={null}
            {...(panel.session ? { sessionId: panel.session } : {})}
            onDone={onClose}
          />
        )}
      </div>
    </div>
  );
}

