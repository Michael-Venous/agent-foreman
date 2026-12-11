import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const FOLLOW_UP_QUEUE_DEFAULT_MIGRATED_KEY = "foreman:follow-up-queue-default:v1";

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  const stored = getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
  if (!stored) {
    return null;
  }

  try {
    if (!window.localStorage.getItem(FOLLOW_UP_QUEUE_DEFAULT_MIGRATED_KEY)) {
      window.localStorage.setItem(FOLLOW_UP_QUEUE_DEFAULT_MIGRATED_KEY, "1");
      if (stored.followUpBehavior === "steer") {
        const migrated: ClientSettings = { ...stored, followUpBehavior: "queue" };
        setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, migrated, ClientSettingsSchema);
        return migrated;
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  return stored;
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (!hasWindow()) {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_SETTINGS_STORAGE_KEY || event.key === null) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  return () => target.removeEventListener("storage", handleStorage);
}
