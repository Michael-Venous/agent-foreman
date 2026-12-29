import { requestJson } from "./nodeGraphApi";

/** Whether this browser gets a notification when a goal waits for the owner. */
export type PushState = "on" | "off" | "unsupported" | "server";

const PATH = "/api/foreman/push";
const post = (body: unknown) =>
  requestJson<{ readonly on?: boolean }>(PATH, { method: "POST", body: JSON.stringify(body) });

const supported = () =>
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

/** What the server signs with. Null while it is too old to send any. */
const serverKey = () =>
  requestJson<{ readonly publicKey?: string }>(PATH).then(
    ({ publicKey }) => publicKey || null,
    () => null,
  );

const mine = async () =>
  (await (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription()) ??
  null;

export async function readPush(): Promise<PushState> {
  if (!supported()) return "unsupported";
  if (!(await serverKey())) return "server";
  const subscription = await mine();
  if (!subscription || Notification.permission !== "granted") return "off";
  const { on } = await post({ action: "status", endpoint: subscription.endpoint });
  return on ? "on" : "off";
}

const bytes = (key: string) =>
  Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const same = (a: ArrayBuffer | null, b: Uint8Array) =>
  a !== null && new Uint8Array(a).join() === b.join();

/** Call it from a tap: browsers only ask for permission then. Throws words for the owner. */
export async function turnPushOn(): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted")
    throw new Error("Allow notifications in your browser or system settings, then try again.");
  const key = await serverKey();
  if (!key) throw new Error("The server can't send notifications yet.");
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const applicationServerKey = bytes(key);
  let subscription = await pushManager.getSubscription();
  // One made for another server key would never receive anything.
  if (subscription && !same(subscription.options.applicationServerKey, applicationServerKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  await post({ action: "subscribe", subscription: subscription.toJSON() });
}

export async function turnPushOff(): Promise<void> {
  const subscription = await mine();
  if (!subscription) return;
  await post({ action: "unsubscribe", endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}
