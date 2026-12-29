import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { readPush, turnPushOff, turnPushOn, type PushState } from "../foreman/pushDevice";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function PushNotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const [state, setState] = useState<PushState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let gone = false;
    readPush().then(
      (next) => void (gone || setState(next)),
      (error: unknown) => void (gone || setProblem(words(error))),
    );
    return () => void (gone = true);
  }, []);

  const change = async (on: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      await (on ? turnPushOn() : turnPushOff());
      setState(on ? "on" : "off");
    } catch (error) {
      setProblem(words(error));
    } finally {
      setBusy(false);
    }
  };

  const description =
    state === "unsupported"
      ? gt`This browser can't receive these. On an iPhone or iPad, add T3 Code to the Home Screen first and open it from there.`
      : state === "server"
        ? gt`Available after the server's next update.`
        : gt`Tells this device when work stops until you answer, even with T3 Code closed. It never shows a goal's name or details.`;

  return (
    <SettingsRow
      {...searchableSetting("goal-push-notifications")}
      description={description}
      status={problem ? <span role="alert">{problem}</span> : null}
      control={
        <Switch
          checked={state === "on"}
          disabled={busy || state === null || state === "unsupported" || state === "server"}
          onCheckedChange={(on) => void change(on)}
          aria-label={gt`Notify me when a goal needs my decision`}
        />
      }
    />
  );
}
