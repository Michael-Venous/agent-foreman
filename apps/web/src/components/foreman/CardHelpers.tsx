import { PanelTopIcon, UsersIcon } from "lucide-react";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { PortalContainerContext } from "~/components/ui/portal-container";
import { cn } from "~/lib/utils";

/** What matters most about a helper, worst first. */
const TONES = ["needs", "failed", "working", "quiet"] as const;
const DOT = {
  needs: "bg-amber-400",
  failed: "bg-rose-500",
  working: "bg-violet-400",
  quiet: "bg-slate-500",
};
const TEXT = {
  needs: "text-amber-300",
  failed: "text-rose-400",
  working: "text-violet-300",
  quiet: "text-slate-400",
};

export interface Helper {
  readonly id: string;
  readonly title: string;
  readonly label: string;
  readonly tone: (typeof TONES)[number];
  /** A session of its own, which can get a card. A subagent lives inside its lead's session. */
  readonly session: boolean;
}

export const sortHelpers = (helpers: readonly Helper[]) =>
  helpers.toSorted((a, b) => TONES.indexOf(a.tone) - TONES.indexOf(b.tone));

/** The helpers of a session, listed on its card. The count has the colour of the most urgent one. */
export function CardHelpers({
  container,
  helpers,
  onOpen,
  onShowCard,
}: {
  /** Where the list opens. */
  container: HTMLElement | null;
  /** Most urgent first. */
  helpers: readonly Helper[];
  onOpen: (id: string) => void;
  onShowCard: (id: string) => void;
}) {
  const first = helpers[0];
  if (!first) return null;
  const count = `${helpers.length} helper${helpers.length === 1 ? "" : "s"}`;
  return (
    <PortalContainerContext value={container ?? undefined}>
      <Popover>
        <PopoverTrigger
          data-graph-ui
          data-card-helpers={first.tone}
          aria-label={first.tone === "needs" ? `${count}, one needs you` : count}
          title={helpers.map((h) => `${h.title} · ${h.label}`).join("\n")}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "flex h-[18px] items-center gap-[3px] rounded-[5px] px-[4px] text-[11px] leading-none font-medium tabular-nums hover:bg-white/10 focus-visible:ring-1",
            TEXT[first.tone],
          )}
        >
          <UsersIcon className="size-[11px]" />
          {helpers.length}
        </PopoverTrigger>
        <PopoverPopup width="sm" padding="none" align="start" data-graph-ui>
          <ul aria-label="Helpers" className="max-h-72 overflow-y-auto p-1 text-xs">
            {helpers.map((h) => (
              <li key={h.id} className="group/helper flex items-center rounded-lg hover:bg-accent">
                <button
                  type="button"
                  data-helper={h.id}
                  onClick={() => onOpen(h.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
                >
                  <span className={cn("size-[7px] shrink-0 rounded-full", DOT[h.tone])} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{h.title}</span>
                    <span className={cn("block truncate text-[11px]", TEXT[h.tone])}>
                      {h.label}
                    </span>
                  </span>
                </button>
                {h.session ? (
                  <button
                    type="button"
                    aria-label={`Show ${h.title} as a card`}
                    title="Show as a card"
                    onClick={() => onShowCard(h.id)}
                    className="mr-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background/60 hover:text-foreground"
                  >
                    <PanelTopIcon className="size-3.5" />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </PopoverPopup>
      </Popover>
    </PortalContainerContext>
  );
}
