import { GoalsButton } from "./Goals";
import { SystemsButton } from "./Systems";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { activity, listedSessions } from "./sessionActivity";
import { NetworkIcon, PinIcon } from "lucide-react";
import { memo, useEffect, useMemo } from "react";

import { cn } from "~/lib/utils";
import { useDelegatedUnderParent, useVisibleThreadShells } from "~/state/entities";

import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { nodeGraphApi } from "./nodeGraphApi";
import { subscribeNodeGraphUpdated, useWindowPinned } from "./nodesPopoutBridge";

export const TopNodesButton = memo(function TopNodesButton(props: { readonly className?: string }) {
  const navigate = useNavigate();
  const closeModal = useCloseAppModal();
  const pathname = useLocation({ select: (location) => location.pathname });
  const isGraphOpen = pathname === "/graph";
  const shells = useVisibleThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const [windowPinned, setWindowPinned] = useWindowPinned();

  useEffect(() => {
    void nodeGraphApi.get().catch(() => {});
    return subscribeNodeGraphUpdated(() => {
      void nodeGraphApi.get().catch(() => {});
    });
  }, []);

  const { activeCount, attentionCount } = useMemo(() => {
    let active = 0;
    let attention = 0;
    for (const shell of listedSessions(shells, delegatedUnderParent)) {
      const { group } = activity(shell);
      if (group === "Needs you") attention++;
      if (group === "Working") active++;
    }
    return { activeCount: active, attentionCount: attention };
  }, [shells, delegatedUnderParent]);

  const handleClick = () => {
    if (isGraphOpen) {
      closeModal();
      return;
    }
    void navigate({ to: "/graph" });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setWindowPinned(!windowPinned)}
        aria-pressed={windowPinned}
        aria-label={
          windowPinned
            ? "Unpin window (allow Node Graph to switch this chat)"
            : "Pin window (keep this chat independent of Node Graph)"
        }
        title={
          windowPinned
            ? "Window pinned — Node Graph won't change this session (click to unpin)"
            : "Pin window so Node Graph won't change this session"
        }
        className={cn(
          "max-sm:hidden inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors sm:h-8 sm:text-xs [-webkit-app-region:no-drag]",
          windowPinned
            ? "border-primary/50 bg-primary/15 text-primary hover:bg-primary/20"
            : "border-border/70 bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        <PinIcon className={cn("size-3.5 shrink-0", windowPinned && "fill-current")} />
        {windowPinned ? <span className="hidden lg:inline">Pinned</span> : null}
      </button>
      <GoalsButton />
      {/* Phones open Systems from the Nodes toolbar, which leaves room for the title. */}
      <SystemsButton className="max-sm:hidden" />
      <button
        type="button"
        onClick={handleClick}
        aria-pressed={isGraphOpen}
        aria-label={`Open Node Graph, ${activeCount} working, ${attentionCount} need you`}
        title="Node Graph"
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors sm:h-8 sm:gap-1.5 sm:px-2.5 sm:text-xs [-webkit-app-region:no-drag]",
          isGraphOpen
            ? "border-primary/40 bg-primary/15 text-foreground"
            : "border-border/70 bg-background/80 text-foreground/90 hover:bg-accent hover:text-foreground",
          props.className,
        )}
      >
        <NetworkIcon className="size-3.5 shrink-0" />
        <span className="max-sm:hidden">Nodes</span>
        {attentionCount > 0 ? (
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-400">
            {attentionCount}
          </span>
        ) : activeCount > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-300">
            <span className="size-1.5 animate-pulse rounded-full bg-violet-400" />
            {activeCount}
          </span>
        ) : null}
      </button>
    </>
  );
});
