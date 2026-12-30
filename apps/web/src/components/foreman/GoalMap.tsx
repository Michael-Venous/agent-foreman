import { ChevronRightIcon, XIcon } from "lucide-react";
import { memo, useEffect, useId, useRef, useState, type CSSProperties } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { GoalDetails, GoalForm, TONES } from "./Goals";
import { nextStep } from "./checkSummary";
import { folderText, waitsElsewhere, type GoalFolder, type GoalTree } from "./goalFolders";
import { COMPACT_BADGE, fitName, GOAL_COLOR, type GoalLine, type GoalMapLayout } from "./goalMap";
import { goalAction, toggleFolder, toggleWorkers, type Goal } from "./goalsStore";
import { goalsBefore, openNeeds, type GoalTone } from "./goalStatus";
import type { GoalWorkers } from "./goalWorkers";
import { NODE_SIZE, NODE_INSET, type GraphPoint } from "@t3tools/shared/nodeFrames";

const DASH: Partial<Record<GoalTone, string>> = {
  working: "8 6",
  waiting: "3 6",
  paused: "6 4",
  draft: "1 6",
};

function Lines({ lines, over }: { lines: readonly GoalLine[]; over: boolean }) {
  return lines
    .filter((line) => line.over === over)
    .map(({ key, d, tone }) => (
      <path
        key={key}
        d={d}
        stroke={GOAL_COLOR[tone]}
        // Several share the gap between two columns of cards.
        strokeWidth={over ? 1.6 : 2}
        strokeLinecap="round"
        strokeDasharray={DASH[tone]}
        opacity={tone === "waiting" ? 0.85 : tone === "paused" ? 0.5 : tone === "draft" ? 0.6 : 1}
        className={
          tone === "working"
            ? "motion-safe:[animation:foremanWireFlow_0.9s_linear_infinite]"
            : undefined
        }
      />
    ));
}

const LAYER = "pointer-events-none absolute top-0 left-0 overflow-visible";

/** The lines that run behind the cards. */
export const GoalLines = memo(function GoalLines({ lines }: { lines: readonly GoalLine[] }) {
  return (
    <g fill="none">
      <Lines lines={lines} over={false} />
    </g>
  );
});

/** "3 temporary sessions": a closed folder has no goals on screen to say so. */
function foldedIn(folder: GoalFolder, workers?: ReadonlyMap<string, GoalWorkers>): string | null {
  const count = (f: GoalFolder): number =>
    f.goals.reduce((sum, g) => sum + (workers?.get(g.id)?.nodes.length ?? 0), 0) +
    f.folders.reduce((sum, inner) => sum + count(inner), 0);
  const all = count(folder);
  return all > 0 ? `${all} temporary ${all === 1 ? "session" : "sessions"}` : null;
}

/** The dot on what holds something the owner has to check. It is amber when that holds work up. */
const NEEDS = "absolute size-2 rounded-full shadow-[0_0_0_2px_#0a0d12]";
/** Zoomed out, junctions grow away from the goals below them, and goals grow half as much. */
const FOLDER_SIZE = { scale: "var(--port-scale, 1)", transformOrigin: "50% 90%" } as CSSProperties;
const GOAL_SIZE = { scale: "calc(0.5 + var(--port-scale, 1) / 2)" } as CSSProperties;

/** The folders' junctions, the goals, and the lines in the gaps between cards. */
export const GoalDots = memo(function GoalDots(props: {
  readonly map: GoalMapLayout;
  readonly positions?: Readonly<Record<string, GraphPoint>>;
  readonly tree: GoalTree;
  readonly goals: readonly Goal[];
  readonly names: boolean;
  /** Temporary sessions by goal, and the goals that show their cards. */
  readonly workers?: ReadonlyMap<string, GoalWorkers>;
  readonly shownWorkers?: ReadonlySet<string>;
  /** The goal that is open, dragged or a drop target. */
  readonly active: readonly string[];
  readonly onToggle: (goalId: string) => void;
}) {
  const { map, tree, goals, active } = props;
  const { dots } = map;
  return (
    <>
      <svg width={1} height={1} fill="none" className={LAYER} style={{ zIndex: 3 }}>
        <Lines lines={map.lines} over />
        {/* What an open goal waits for in its own folder. For another folder the goal says so. */}
        {dots
          .filter((dot) => active.includes(dot.goal.id))
          .flatMap((dot) =>
            goalsBefore(dot.goal, goals).flatMap((before) => {
              const from = dots.find((d) => d.goal.id === before.id && d.home === dot.home);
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
      {map.folders.map(({ folder, open, x, y }) => {
        const paused = folder.tone === "paused";
        const text = [
          folderText(folder),
          folder.blockers > 0 ? `${folder.blockers} holding work up` : null,
          open ? null : foldedIn(folder, props.workers),
        ]
          .filter(Boolean)
          .join(", ");
        return (
          <button
            key={folder.id}
            type="button"
            data-goal-folder={folder.id}
            data-goal-tone={folder.tone}
            aria-expanded={open}
            aria-label={`${folder.name}, ${text}`}
            title={`${folder.name}: ${text}`}
            onClick={() => toggleFolder(folder.id, "graph")}
            style={
              {
                ...FOLDER_SIZE,
                left: x - 11,
                top: y - 11,
                zIndex: 6,
                "--goal": GOAL_COLOR[folder.tone],
              } as CSSProperties
            }
            className="group/folder absolute flex size-[22px] cursor-pointer items-center justify-center rounded-full outline-none"
          >
            <span
              className={cn(
                "flex size-[18px] items-center justify-center border-2 border-(--goal) text-[10px] leading-none font-bold tabular-nums transition-transform group-hover/folder:scale-115 group-focus-visible/folder:ring-2 group-focus-visible/folder:ring-blue-400",
                paused ? "rounded-[5px]" : "rounded-full",
                paused
                  ? open
                    ? "bg-[#1b2230] text-slate-300"
                    : "border-dashed bg-[#0a0d12] text-slate-400"
                  : open
                    ? "bg-(--goal) text-[#0a0d12]"
                    : "bg-[#0a0d12] text-slate-200",
              )}
            >
              {folder.count}
            </span>
            {paused ? (
              <span
                aria-hidden
                data-paused-glyph
                className="absolute -right-[2px] -bottom-[2px] flex size-[9px] items-center justify-center gap-[1.5px] rounded-[2px] bg-[#0a0d12] ring-1 ring-(--goal)"
              >
                <span className="h-1.5 w-[1.5px] rounded-full bg-(--goal)" />
                <span className="h-1.5 w-[1.5px] rounded-full bg-(--goal)" />
              </span>
            ) : null}
            {folder.blockers > 0 && !props.names ? (
              // Zoomed out, goals have no names, so the junction says how many wait.
              <span
                data-goal-blockers
                aria-hidden
                className="absolute -top-1.5 -right-2 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] leading-none font-bold text-[#0a0d12] tabular-nums shadow-[0_0_0_2px_#0a0d12]"
              >
                {folder.blockers}
              </span>
            ) : folder.needs > 0 ? (
              <span
                className={cn(
                  NEEDS,
                  folder.blockers > 0 ? "bg-amber-500" : "bg-slate-400",
                  "top-0 right-0",
                )}
              />
            ) : null}
          </button>
        );
      })}
      {dots.map((dot) => {
        const on = active.includes(dot.goal.id);
        const paused = dot.tone === "paused";
        const waits = waitsElsewhere(tree, dot.goal, goals).map((w) => w.text);
        const name = [`${dot.goal.title}: ${dot.label}`, ...waits].join(". ");
        return (
          <div
            key={dot.goal.id}
            data-goal-dot={dot.goal.id}
            data-goal-tone={dot.tone}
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
                left: dot.x - 11,
                top: dot.y - 11,
                "--goal": GOAL_COLOR[dot.tone],
              } as CSSProperties
            }
            // A name that is cut short shows in full, above its neighbours, while pointed at.
            className="group/goal absolute z-[5] flex size-[22px] cursor-pointer touch-none items-center justify-center rounded-full outline-none hover:z-[7] focus-visible:z-[7]"
          >
            <span
              style={GOAL_SIZE}
              className={cn(
                "relative flex size-[13px] items-center justify-center border-(--goal) bg-[#0a0d12] shadow-[0_0_0_2px_#0a0d12] transition-transform group-hover/goal:scale-125 group-focus-visible/goal:ring-2 group-focus-visible/goal:ring-blue-400",
                paused ? "rounded-[4px] border-2" : "rounded-full border-2",
                dot.tone === "draft" ? "border-2 border-dashed" : null,
                on ? "scale-125 bg-(--goal)" : null,
              )}
            >
              {paused ? (
                <span aria-hidden data-paused-glyph className="flex items-center gap-[2px]">
                  <span
                    className={cn(
                      "h-1.5 w-[1.5px] rounded-full",
                      on ? "bg-[#0a0d12]" : "bg-(--goal)",
                    )}
                  />
                  <span
                    className={cn(
                      "h-1.5 w-[1.5px] rounded-full",
                      on ? "bg-[#0a0d12]" : "bg-(--goal)",
                    )}
                  />
                </span>
              ) : null}
              {openNeeds(dot.goal).length > 0 && dot.tone !== "attention" ? (
                <span className={cn(NEEDS, "-top-1.5 -right-1.5 bg-slate-400")} />
              ) : null}
            </span>
            {props.names ? (
              <span
                style={
                  {
                    "--room": `${dot.labelWidth}px`,
                    "--name-at": `${22 + dot.badge}px`,
                  } as CSSProperties
                }
                className={cn(
                  !dot.labelWidth && "hidden group-hover/goal:block group-focus-visible/goal:block",
                  "absolute left-(--name-at) max-w-(--room) overflow-hidden whitespace-nowrap rounded bg-[#0a0d12]/90 px-1 text-[11px] leading-[16px] font-medium group-hover/goal:max-w-none group-hover/goal:bg-[#0a0d12] group-focus-visible/goal:max-w-none",
                  on
                    ? "text-white underline decoration-(--goal) underline-offset-2"
                    : paused
                      ? "text-slate-400"
                      : "text-slate-200",
                )}
              >
                <span className="group-hover/goal:hidden group-focus-visible/goal:hidden">
                  {fitName(dot.name, dot.labelWidth)}
                </span>
                <span className="hidden group-hover/goal:inline group-focus-visible/goal:inline">
                  {dot.name}
                </span>
              </span>
            ) : null}
          </div>
        );
      })}
      {/* When a crowded header cannot name the goal, use its first folded slot
          for the name and a direct way to show those sessions. */}
      {props.names &&
        dots.map((dot) => {
          const workers = props.workers?.get(dot.goal.id);
          if (!workers || dot.labelWidth >= 60 || props.shownWorkers?.has(dot.goal.id)) return null;
          const at = workers.nodes
            .flatMap((id) => props.positions?.[id] ?? [])
            .toSorted((a, b) => a.y - b.y || a.x - b.x)[0];
          if (!at) return null;
          return (
            <button
              key={`summary:${dot.goal.id}`}
              type="button"
              data-graph-ui
              title={`${dot.goal.title}. ${workers.title}. Show sessions`}
              onClick={() => toggleWorkers(dot.goal.id)}
              style={{
                left: at.x + NODE_INSET,
                top: at.y + NODE_INSET,
                width: NODE_SIZE.width - 2 * NODE_INSET,
                height: NODE_SIZE.height - 2 * NODE_INSET,
              }}
              className="absolute z-[1] flex cursor-pointer flex-col justify-center gap-[5px] rounded-[9px] border border-dashed border-slate-600/70 bg-slate-800/40 px-[10px] text-left text-slate-300 hover:bg-slate-700/60 focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <span className="line-clamp-2 text-[13px] leading-[15px] font-medium">
                {dot.name}
              </span>
              <span
                className="flex items-center gap-[3px] text-[11px] leading-[14px]"
                style={{ color: GOAL_COLOR[workers.tone] }}
              >
                <ChevronRightIcon className="size-[12px]" />
                Show {workers.nodes.length} {workers.nodes.length === 1 ? "session" : "sessions"}
              </span>
            </button>
          );
        })}
      {props.names
        ? dots.map((dot) => {
            const workers = dot.badge > 0 ? props.workers?.get(dot.goal.id) : undefined;
            if (!workers) return null;
            const shown = props.shownWorkers?.has(dot.goal.id) ?? false;
            const stands = workers.tone === "attention" || workers.tone === "problem";
            return (
              <button
                key={`workers:${dot.goal.id}`}
                type="button"
                // The canvas leaves its clicks alone, so it neither drags nor opens the goal.
                data-graph-ui
                data-goal-workers={dot.goal.id}
                aria-expanded={shown}
                aria-label={`${dot.goal.title}: ${workers.title}`}
                title={`${workers.title}. Click to ${shown ? "fold them into the goal" : "show their cards"}`}
                onClick={() => toggleWorkers(dot.goal.id)}
                style={
                  {
                    left: dot.x + 11,
                    top: dot.y - 8,
                    width: dot.badge - 2,
                    "--goal": GOAL_COLOR[workers.tone],
                  } as CSSProperties
                }
                className={cn(
                  "absolute z-[6] flex h-[16px] cursor-pointer items-center justify-center gap-0.5 rounded-full border border-(--goal) text-[10px] leading-none font-medium whitespace-nowrap tabular-nums outline-none hover:brightness-125 focus-visible:ring-2 focus-visible:ring-blue-400",
                  stands ? "bg-(--goal) text-[#0a0d12]" : "bg-[#0a0d12] text-slate-200",
                )}
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-[10px] shrink-0 transition-transform", shown && "rotate-90")}
                />
                {dot.badge === COMPACT_BADGE ? workers.nodes.length : workers.text}
              </button>
            );
          })
        : null}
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
  /** Its temporary sessions on the graph, and whether they have their cards. */
  readonly workers?: GoalWorkers | undefined;
  readonly workersShown?: boolean;
  readonly onClose: () => void;
}) {
  const { panel, goal, at, canvas, onClose, workers } = props;
  const [collapsed, setCollapsed] = useState(false);
  const bodyId = useId();
  // Adding a session must always reveal its form, even after folding a goal.
  const canFold = goal !== null && !panel.session;
  const folded = canFold && collapsed;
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
        {canFold ? (
          <h2 className="min-w-0 flex-1">
            <button
              type="button"
              aria-expanded={!folded}
              aria-controls={bodyId}
              aria-label={folded ? "Expand goal" : "Collapse goal"}
              onClick={() => setCollapsed((value) => !value)}
              className="flex w-full items-start gap-1.5 rounded-sm text-left hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform",
                  !folded && "rotate-90",
                )}
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm leading-tight font-semibold [overflow-wrap:anywhere]">
                  {goal.title}
                </span>
                <span className={cn("flex items-center gap-1.5 text-xs", TONES[props.tone].text)}>
                  <span className={cn("size-2 rounded-full", TONES[props.tone].dot)} />
                  {props.label}
                </span>
                {folded ? (
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {nextStep(goal)}
                  </span>
                ) : null}
              </span>
            </button>
          </h2>
        ) : (
          <h2 className="min-w-0 flex-1 text-sm leading-tight font-semibold [overflow-wrap:anywhere]">
            {goal?.title ?? "New goal"}
          </h2>
        )}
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
      <div
        id={bodyId}
        hidden={folded}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3"
      >
        {goal && workers ? (
          <button
            type="button"
            aria-expanded={props.workersShown ?? false}
            onClick={() => toggleWorkers(goal.id)}
            className="mb-3 flex w-full items-center gap-1.5 rounded-lg border border-border px-2 py-1.5 text-left text-xs hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className={cn("size-2 shrink-0 rounded-full", TONES[workers.tone].dot)} />
            <span className="min-w-0 flex-1">{workers.title}</span>
            <span className="shrink-0 text-primary">
              {props.workersShown ? "Hide cards" : "Show cards"}
            </span>
          </button>
        ) : null}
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
