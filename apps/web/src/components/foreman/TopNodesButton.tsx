import { useLocation, useNavigate } from "@tanstack/react-router";
import { NetworkIcon } from "lucide-react";
import { memo, useMemo } from "react";

import { cn } from "~/lib/utils";
import { useThreadShells } from "~/state/entities";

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

  const { activeCount, attentionCount } = useMemo(() => {
    let active = 0;
    let attention = 0;
    for (const shell of shells) {
      if (shell.archivedAt !== null) continue;
      if (shell.hasPendingApprovals || shell.hasPendingUserInput) {
        attention += 1;
      } else if (
        shell.latestRun?.status === "running" ||
        shell.latestRun?.status === "starting" ||
        shell.latestRun?.status === "preparing" ||
        (shell.runningSubagentCount ?? 0) > 0
      ) {
        active += 1;
      }
    }
    return { activeCount: active, attentionCount: attention };
  }, [shells]);

  const handleClick = () => {
    if (isGraphOpen) {
      closeModal();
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
      title="Node Graph"
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors [-webkit-app-region:no-drag]",
        isGraphOpen
          ? "border-primary/40 bg-primary/15 text-foreground"
          : "border-border/70 bg-background/80 text-foreground/90 hover:bg-accent hover:text-foreground",
        props.className,
      )}
    >
      <NetworkIcon className="size-3.5 shrink-0" />
      <span>Nodes</span>
      {attentionCount > 0 ? (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-500">
          {attentionCount}
        </span>
      ) : activeCount > 0 ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-blue-400">
          <span className="size-1.5 animate-pulse rounded-full bg-blue-400" />
          {activeCount}
        </span>
      ) : null}
    </button>
  );
});
