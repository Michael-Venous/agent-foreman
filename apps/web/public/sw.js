// Shows a notification when a goal waits for the owner. It keeps no files and answers no requests,
// so the app always loads from the server.

const ICON = "/icon-192x192.png";
const link = (check) => `/graph?check=${encodeURIComponent(check)}`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

async function show(check) {
  await self.registration.showNotification("A goal needs your decision", {
    icon: ICON,
    badge: ICON,
    tag: check,
    data: { check },
  });
}

/** Takes a settled question back. A browser must show something for most messages it receives. */
async function close(check) {
  const old = await self.registration.getNotifications({ tag: check });
  if (old.length === 0) return;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const others = (await self.registration.getNotifications()).filter((n) => n.tag !== check);
  if (others.length > 0 || windows.some((w) => w.visibilityState === "visible"))
    for (const notification of old) notification.close();
  else
    await self.registration.showNotification("Already settled", {
      icon: ICON,
      badge: ICON,
      tag: check,
      data: { check },
      silent: true,
    });
}

self.addEventListener("push", (event) => {
  let message = null;
  try {
    message = event.data?.json();
  } catch {
    // Not ours.
  }
  if (typeof message?.check !== "string") return;
  event.waitUntil(message.type === "close" ? close(message.check) : show(message.check));
});

/** Asks an open window to show the card, so nothing typed there is lost. False if it can't. */
function ask(client, check) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 700);
    port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    client.postMessage({ type: "open-check", check }, [port2]);
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const check = event.notification.data?.check;
  if (typeof check !== "string") return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const onNodes = (w) => Number(new URL(w.url).pathname === "/graph");
      const client = windows.sort(
        (a, b) => onNodes(b) - onNodes(a) || Number(b.focused) - Number(a.focused),
      )[0];
      if (client && (await ask(client, check))) await client.focus();
      else await self.clients.openWindow(link(check));
    })(),
  );
});
