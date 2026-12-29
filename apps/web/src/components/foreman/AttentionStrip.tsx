import { ChevronDownIcon, LocateFixedIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { deviceNotes, staleMinutes, type DeviceNote, type Metrics } from "./deviceState";
import { Check } from "./GoalCheck";
import type { Goal } from "./goalsStore";
import { blocks, toCheck, type OwnerNeed } from "./goalStatus";
import { pollJson } from "./nodeGraphApi";
import type { Device } from "./SessionOverview";

/** The strip only needs to know which computers are out of reach, so it asks less often. */
const METRICS_EVERY = 30_000;

/** What the last check of each computer found. The server answers from memory, never over SSH. */
function useMetrics(): Metrics | undefined {
  const [metrics, setMetrics] = useState<Metrics>();
  useEffect(
    () =>
      pollJson<{ metrics?: Metrics; refreshing?: boolean }>(
        "/api/foreman/systems",
        METRICS_EVERY,
        (value) => setMetrics(value.metrics),
        () => {},
      ),
    [],
  );
  return metrics;
}

function useNow(every: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

/** "2 need you", "1 preview" and "1 finished". Only the first holds work up. */
export function attentionCounts(needs: readonly OwnerNeed[]) {
  const blockers = needs.filter(blocks).length;
  const previews = needs.filter((n) => !blocks(n) && n.kind === "look").length;
  const finished = needs.length - blockers - previews;
  return {
    blockers,
    asks: blockers > 0 ? `${blockers} ${blockers === 1 ? "needs" : "need"} you` : null,
    rest: [
      previews > 0 ? `${previews} ${previews === 1 ? "preview" : "previews"}` : null,
      finished > 0 ? `${finished} finished` : null,
    ].filter((text) => text !== null),
  };
}

const titleOf = (need: OwnerNeed) => need.task?.title ?? need.goal.title;

interface Lost {
  readonly key: string;
  readonly title: string;
  readonly text: string;
}

/** One card. When it is settled somewhere else, an answer still being typed here is handed back. */
function Card(props: {
  readonly need: OwnerNeed;
  readonly onLost: (lost: Lost) => void;
  readonly onFocusLost: () => void;
  readonly onCenter: (() => void) | null;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const last = useRef(props);
  useLayoutEffect(() => {
    last.current = props;
  });
  useLayoutEffect(() => {
    const card = ref.current;
    return () => {
      const { need, onLost, onFocusLost } = last.current;
      const field = card?.querySelector("textarea");
      // It is read-only while this window sends it.
      if (field && !field.readOnly && field.value.trim())
        onLost({ key: need.key, title: titleOf(need), text: field.value.trim() });
      if (card?.contains(document.activeElement)) onFocusLost();
    };
  }, []);
  return (
    <li
      ref={ref}
      data-check={props.need.key}
      tabIndex={-1}
      className="space-y-1 rounded-xl outline-none focus:ring-2 focus:ring-ring"
    >
      <ul>
        <Check need={props.need} named />
      </ul>
      {props.onCenter ? (
        <Button
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          aria-label={`Show “${props.need.goal.title}” on the map`}
          onClick={props.onCenter}
        >
          <LocateFixedIcon />
          Show on map
        </Button>
      ) : null}
    </li>
  );
}

function DeviceRows({ notes, old }: { notes: readonly DeviceNote[]; old: number | null }) {
  return (
    <section aria-label="Devices" className="space-y-1 text-xs">
      <h3 className="font-medium text-muted-foreground">
        Devices
        {old !== null ? <span className="font-normal"> · read {old} min ago</span> : null}
      </h3>
      <ul className="space-y-1">
        {notes.map((note) => (
          <li key={note.id} className="rounded-lg border border-border/60 px-2.5 py-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{note.name}</span>
              <span className={note.offline ? "text-muted-foreground" : note.state.color}>
                {note.offline ? "Unreachable" : note.state.label}
              </span>
            </div>
            {note.given ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">For {note.given}</p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * What waits for the owner, over the map. It is gone when there is nothing to say. Its cards open
 * in place, and closing them only hides them, so an answer being typed is still there afterwards.
 */
export function AttentionStrip(props: {
  readonly goals: readonly Goal[];
  readonly devices: readonly Device[];
  /** When the devices were read. */
  readonly readAt: number | null | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The card a notification points at, until it was scrolled to. */
  readonly linked?: string | null;
  readonly onLinkShown?: () => void;
  /** Whether the goal, or the closed folder it is in, has a place on the map. */
  readonly onMap: (goalId: string) => boolean;
  readonly onCenter: (goalId: string) => void;
}) {
  const { open, onOpenChange } = props;
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [lost, setLost] = useState<readonly Lost[]>([]);
  // Its cards are made at the first opening, and stay.
  const [made, setMade] = useState(open);
  if (open && !made) setMade(true);

  const needs = toCheck(props.goals);
  const { blockers, asks, rest } = attentionCounts(needs);
  const notes = deviceNotes(props.devices, useMetrics());
  const old = staleMinutes(props.readAt, useNow(METRICS_EVERY));
  const empty = needs.length === 0 && notes.length === 0 && lost.length === 0;

  // An open list keeps its order, so a new card never moves the one being answered.
  const [order, setOrder] = useState<readonly string[]>([]);
  const keys = needs.map((n) => n.key);
  const kept = open ? order.filter((key) => keys.includes(key)) : [];
  const nextOrder = [...kept, ...keys.filter((key) => !kept.includes(key))];
  if (nextOrder.join("\n") !== order.join("\n")) setOrder(nextOrder);
  const cards = nextOrder.flatMap((key) => needs.find((n) => n.key === key) ?? []);

  useEffect(() => {
    if (open) panel.current?.focus({ preventScroll: true });
  }, [open]);
  const { linked, onLinkShown } = props;
  useEffect(() => {
    if (!open || !linked) return;
    const card = [...(panel.current?.querySelectorAll<HTMLElement>("[data-check]") ?? [])].find(
      (el) => el.dataset.check === linked,
    );
    card?.scrollIntoView({ block: "nearest" });
    card?.focus({ preventScroll: true });
    onLinkShown?.();
  }, [open, linked, onLinkShown]);
  // The last card can hand back a reply while it goes, and then the list stays open for it.
  const handedBack = useRef(false);
  useEffect(() => {
    if (open && empty && !handedBack.current) onOpenChange(false);
    handedBack.current = false;
  }, [open, empty, onOpenChange]);
  useEffect(() => {
    if (open && lost.length > 0 && document.activeElement === document.body)
      panel.current?.focus({ preventScroll: true });
  }, [open, lost.length]);

  const keepLost = useCallback((next: Lost) => {
    handedBack.current = true;
    setLost((all) => [...all.filter((l) => l.key !== next.key), next]);
  }, []);
  const focusPanel = useCallback(() => panel.current?.focus({ preventScroll: true }), []);
  const close = () => {
    onOpenChange(false);
    button.current?.focus({ preventScroll: true });
  };

  if (empty) return null;
  const devices = [
    ...notes.slice(0, 2).map((n) => n.text),
    ...(notes.length > 2 ? [`${notes.length - 2} more`] : []),
  ].join(", ");
  const parts = [
    ...rest,
    devices ? devices + (old !== null ? ` (${old} min ago)` : "") : null,
    lost.length > 0 ? "unsent reply" : null,
  ].filter((text) => text !== null);
  return (
    <>
      <button
        ref={button}
        type="button"
        data-attention-strip
        aria-expanded={open}
        aria-controls={made ? panelId : undefined}
        onClick={() => (open ? close() : onOpenChange(true))}
        className={cn(
          "pointer-events-auto flex max-w-full shrink-0 items-center gap-1.5 rounded-full border bg-popover/95 px-3 py-1 text-xs shadow-lg backdrop-blur-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-9",
          blockers > 0 ? "border-amber-500/50" : "border-border/80",
          // A phone only has room for what holds work up.
          blockers === 0 && lost.length === 0 && !open && "max-sm:hidden",
        )}
      >
        {asks ? (
          <span className="shrink-0 font-semibold text-amber-600 dark:text-amber-400">{asks}</span>
        ) : null}
        {parts.length > 0 ? (
          <span className={cn("truncate text-muted-foreground", asks && "max-sm:hidden")}>
            {asks ? "· " : ""}
            {parts.join(" · ")}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {made ? (
        <div
          ref={panel}
          id={panelId}
          data-attention-panel
          role="dialog"
          aria-label="Waiting for you"
          tabIndex={-1}
          hidden={!open}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            // The page would go on to close something else.
            event.stopPropagation();
            close();
          }}
          className={cn(
            "pointer-events-auto flex min-h-0 w-full max-w-md touch-auto flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl outline-none select-text sm:max-h-[36rem]",
            "max-sm:fixed max-sm:inset-x-2 max-sm:bottom-[max(0.5rem,env(safe-area-inset-bottom))] max-sm:max-h-[66dvh] max-sm:w-auto max-sm:max-w-none",
            !open && "hidden",
          )}
        >
          <header className="flex items-center justify-between gap-2 px-3 pt-2 pb-1">
            <h2 className="text-sm font-semibold">
              {needs.length > 0 ? "Waiting for you" : "Devices"}
            </h2>
            <Button size="icon-xs" variant="ghost" aria-label="Close list" onClick={close}>
              <XIcon />
            </Button>
          </header>
          <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-3 pb-3">
            {lost.map((entry) => (
              <div
                key={entry.key}
                role="status"
                className="space-y-1 rounded-xl border border-border bg-muted/40 p-3 text-xs"
              >
                <p className="font-medium [overflow-wrap:anywhere]">
                  “{entry.title}” was settled elsewhere. Your reply was not sent:
                </p>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setLost((all) => all.filter((l) => l !== entry));
                    focusPanel();
                  }}
                >
                  Dismiss
                </Button>
              </div>
            ))}
            {cards.length > 0 ? (
              <ul className="space-y-3">
                {cards.map((need) => (
                  <Card
                    key={need.key}
                    need={need}
                    onLost={keepLost}
                    onFocusLost={focusPanel}
                    onCenter={
                      props.onMap(need.goal.id)
                        ? () => {
                            props.onCenter(need.goal.id);
                            button.current?.focus({ preventScroll: true });
                          }
                        : null
                    }
                  />
                ))}
              </ul>
            ) : null}
            {notes.length > 0 ? <DeviceRows notes={notes} old={old} /> : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
