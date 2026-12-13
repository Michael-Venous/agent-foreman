import { useLocation, useNavigate } from "@tanstack/react-router";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { NetworkIcon } from "lucide-react";
import { memo, useMemo } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { useDelegatedUnderParent, useThreadShells } from "~/state/entities";

import { useCloseAppModal } from "../sidebar/mainAppLocation";
import { NODES_POPOUT_NAME, openNodesPopoutUrl } from "./nodesPopoutBridge";

export const TopNodesButton = memo(function TopNodesButton(props: {
  readonly className?: string;
}) {
  const navigate = useNavigate();
  const closeModal = useCloseAppModal();
  const pathname = useLocation({ select: (location) => location.pathname });
  const isGraphOpen = pathname === "/graph";
  const shells = useThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const isMobileViewport = useMediaQuery("max-md");
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const openInPageWindow = isMobileViewport || isCoarsePointer;

  const { activeCount, attentionCount } = useMemo(() => {
    let active = 0;
    let attention = 0;
    for (const shell of shells) {
      if (shell.archivedAt !== null) continue;
      // Subagents, side chats, workflow steps and delegated tasks roll up into their
      // parent's card ("Working · N sub"), so counting them too inflates the badge.
      if (
        isShownUnderParent(
          { environmentId: shell.environmentId, threadId: shell.id },
          shell.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      if (
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        shell.pendingSubagentRequest != null
      ) {
        attention += 1;
      } else if (
        isThreadWorking(shell) ||
        shell.latestRun?.status === "running" ||
        shell.latestRun?.status === "starting" ||
        shell.latestRun?.status === "preparing" ||
        shell.latestRun?.status === "queued" ||
        shell.latestRun?.status === "waiting" ||
        shell.runtime?.status === "running" ||
        shell.runtime?.status === "starting" ||
        shell.runtime?.status === "preparing" ||
        shell.runtime?.status === "queued" ||
        shell.runtime?.status === "waiting" ||
        (shell.runningSubagentCount ?? 0) > 0 ||
        (shell.pendingBackgroundTasks?.length ?? 0) > 0
      ) {
        active += 1;
      }
    }
    return { activeCount: active, attentionCount: attention };
  }, [shells, delegatedUnderParent]);

  const handleClick = () => {
    if (isGraphOpen) {
      closeModal();
      return;
    }
    if (openInPageWindow) {
      void navigate({ to: "/graph" });
      return;
    }
    const graph = window.open(
      openNodesPopoutUrl(),
      NODES_POPOUT_NAME,
      "popup,width=1280,height=800",
    );
    if (graph) graph.focus();
    else void navigate({ to: "/graph" });
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-pressed={isGraphOpen}
      aria-label="Open Node Graph"
      title={openInPageWindow ? "Node Graph" : "Node Graph (opens in window)"}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors sm:h-8 sm:gap-1.5 sm:px-2.5 sm:text-xs [-webkit-app-region:no-drag]",
        isGraphOpen
          ? "border-primary/40 bg-primary/15 text-foreground"
          : "border-border/70 bg-background/80 text-foreground/90 hover:bg-accent hover:text-foreground",
        props.className,
      )}
    >
      <NetworkIcon className="size-3.5 shrink-0" />
      <span>Nodes</span>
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
  );
});
