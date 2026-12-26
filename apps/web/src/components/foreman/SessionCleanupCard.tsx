import { useState } from "react";

import { Button } from "../ui/button";
import { startCleanup, type CleanupResult, type GoalBoard } from "./goalsStore";
import { requestJson } from "./nodeGraphApi";

interface Candidate {
  readonly id: string;
  readonly kind: "subagent" | "conversation";
  readonly title: string;
  readonly parent: string | null;
  readonly lastActiveAt: string;
  readonly bytes: number;
}

const formatSize = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

const formatCleaned = (result: CleanupResult) =>
  `${result.subagents} finished subagents and ${result.conversations} old conversations deleted${
    result.bytes >= 1e6 ? `, ${formatSize(result.bytes)} freed` : ""
  }`;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function SessionCleanupCard({ board }: { readonly board: GoalBoard }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<readonly Candidate[] | null>(null);
  const { last, approved, running, offGraph } = board.cleanup;
  const bytes = (list ?? []).reduce((sum, c) => sum + c.bytes, 0);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const offGraphLine = (() => {
    if (!offGraph) {
      return "Off-map sessions inactive for 7 days: runs daily.";
    }
    if (!offGraph.enabled) {
      return "Off-map sessions: automatic daily cleanup is off.";
    }
    if (offGraph.last) {
      const when = new Date(offGraph.last.at).toLocaleDateString();
      const count = offGraph.last.deleted;
      return `Off-map sessions (${offGraph.minInactiveDays}d): ${when}, ${count} ${
        count === 1 ? "session" : "sessions"
      } deleted. Runs daily.`;
    }
    return `Off-map sessions inactive for ${offGraph.minInactiveDays} days: runs daily.`;
  })();

  return (
    <section className="space-y-2 rounded-xl border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Session cleanup</span>
        <Button
          size="xs"
          variant="outline"
          disabled={busy || running}
          onClick={() =>
            void run(async () =>
              setList(
                list
                  ? null
                  : (await requestJson<{ candidates: Candidate[] }>("/api/foreman/cleanup"))
                      .candidates,
              ),
            )
          }
        >
          {list ? "Hide list" : "Review list"}
        </Button>
      </div>
      <div className="space-y-1 text-muted-foreground">
        <p>{offGraphLine}</p>
        <p>
          {running
            ? "Deleting now."
            : last
              ? `Subagents & old conversations: ${new Date(last.at).toLocaleDateString()}, ${formatCleaned(last)}.`
              : "Subagents (7d) & old conversations (14d)."}{" "}
          {approved ? "Runs daily." : "Off until you approve the first list."}
        </p>
      </div>
      {list ? (
        list.length === 0 ? (
          <p>Nothing to delete.</p>
        ) : (
          <>
            <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-lg border border-border">
              {list.map((c) => (
                <li key={c.id} className="flex justify-between gap-2 px-2 py-1">
                  <span className="min-w-0 truncate" title={c.title}>
                    {c.title}
                    <span className="text-muted-foreground">
                      {c.kind === "conversation"
                        ? " · cleared conversation"
                        : c.parent
                          ? ` · under ${c.parent}`
                          : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {new Date(c.lastActiveAt).toLocaleDateString()}
                  </span>
                </li>
              ))}
            </ul>
            <Button
              size="xs"
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await startCleanup(list.map((c) => c.id));
                  setList(null);
                })
              }
            >
              {`Delete ${list.length}${bytes >= 1e6 ? ` (${formatSize(bytes)})` : ""}${
                approved ? "" : " and repeat daily"
              }`}
            </Button>
          </>
        )
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
