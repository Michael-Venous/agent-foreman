import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef } from "react";
import { useGT } from "gt-react";
import { Volume2Icon, VolumeXIcon } from "lucide-react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import type { TimelineEntry } from "../../session-logic";
import { readAloudController } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TimelineLatestRun } from "./MessagesTimeline.logic";
import { toastReadAloudError } from "./ReadAloudButton";

function useNarration(threadKey: string) {
  const settings = useClientSettings((value) => value.readAloud);
  // Opting in with a local voice must never auto-send later replies to a cloud provider.
  const [source, setSource] = useLocalStorage(`t3:narration:${threadKey}`, "", Schema.String);
  const enabled =
    settings.provider !== "off" &&
    source === `${settings.provider}:${settings.environmentId ?? ""}`;
  return { enabled, settings, setSource };
}

export function ReplyNarrationButton({
  threadKey,
  environmentId,
}: {
  threadKey: string;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { enabled, settings, setSource } = useNarration(threadKey);
  const label = enabled
    ? gt`Stop narrating replies in this chat`
    : settings.provider === "off"
      ? gt`Narrate new replies in this chat with a local voice`
      : gt`Narrate new replies in this chat`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={enabled ? "secondary" : "ghost-muted"}
          aria-label={label}
          aria-pressed={enabled}
          onClick={() => {
            if (enabled) {
              setSource("");
              if (readAloudController.getSnapshot().id?.startsWith(threadKey + ":")) {
                readAloudController.stop();
              }
              return;
            }
            if (settings.provider === "off") {
              void updateClientSettings({
                readAloud: { ...settings, provider: "local", environmentId, model: "", voice: "" },
              });
              setSource(`local:${environmentId}`);
            } else {
              setSource(`${settings.provider}:${settings.environmentId ?? ""}`);
            }
          }}
        />
      }
    >
      {enabled ? <Volume2Icon aria-hidden /> : <VolumeXIcon aria-hidden />}
    </SharedTooltipTrigger>
  );
}

export function useReplyNarration(
  threadKey: string,
  run: TimelineLatestRun | null,
  entries: readonly TimelineEntry[],
  syncing: boolean,
) {
  const gt = useGT();
  const { enabled, settings } = useNarration(threadKey);
  const pending = useRef<string | null>(null);
  const runId = run?.runId;
  const status = run?.status;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only speak the end of a run observed live, never history loaded on mount or reconnect.
  useEffect(() => {
    if (!enabled || !runId) {
      pending.current = null;
      return;
    }
    if (syncing) return;
    const key = threadKey + ":" + runId;
    if (status !== "completed") {
      pending.current =
        status === "running" ||
        status === "starting" ||
        status === "preparing" ||
        status === "waiting"
          ? key
          : null;
      return;
    }
    if (pending.current !== key) return;
    const reply = entries.findLast(
      (entry) =>
        entry.kind === "message" &&
        entry.message.role === "assistant" &&
        entry.message.runId === runId &&
        !(
          entry.projectedItem?.item.type === "assistant_message" &&
          entry.projectedItem.item.delivery === "async"
        ),
    );
    if (reply?.kind !== "message" || reply.message.streaming) return;
    pending.current = null;
    if (
      !reply.message.text.trim() ||
      document.visibilityState !== "visible" ||
      !document.hasFocus()
    )
      return;
    const current = readAloudController.getSnapshot();
    if (current.status !== "idle" && current.status !== "error") return;
    const id = threadKey + ":" + reply.message.id;
    void readAloudController
      .start(id, reply.message.text, settings)
      .then(() => toastReadAloudError(id, gt`Could not read aloud`));
  }, [enabled, entries, gt, runId, settings, status, syncing, threadKey]);
}
