import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { stackedThreadToast, toastManager } from "../ui/toast";

const FALSE_ATOM = Atom.make(false);

export function useScheduledTaskActions(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const hasPermission = useAtomValue(
    environmentId === null
      ? FALSE_ATOM
      : serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const canOperate = environmentId !== null && hasPermission;
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const toggleCommand = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });
  const runCommand = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });
  const deleteCommand = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });

  const runAction = async (
    task: ScheduledTask,
    action: "toggle" | "run" | "delete",
    options?: { readonly confirm?: boolean },
  ): Promise<boolean> => {
    if (
      busyTaskId !== null ||
      environmentId === null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return false;
    }
    if (action === "delete" && options?.confirm) {
      const message = `${gt`Delete "${{ title: task.title }}"?`}\n${gt`This cannot be undone.`}`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return false;
    }
    setBusyTaskId(task.id);
    const result =
      action === "toggle"
        ? await toggleCommand({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : action === "run"
          ? await runCommand({ environmentId, input: { id: task.id } })
          : await deleteCommand({ environmentId, input: { id: task.id } });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update scheduled task`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
      return false;
    }
    return result._tag === "Success";
  };

  return {
    busyTaskId,
    canOperate,
    toggle: (task: ScheduledTask) => runAction(task, "toggle"),
    runNow: (task: ScheduledTask) => runAction(task, "run"),
    remove: (task: ScheduledTask, options?: { readonly confirm?: boolean }) =>
      runAction(task, "delete", options),
  };
}
