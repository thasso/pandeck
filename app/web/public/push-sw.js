// Web Push for browsers without Declarative Web Push (Chrome, Edge, Firefox,
// older Safari). The server sends one payload to every subscription: the
// Declarative Web Push JSON (`{ web_push: 8030, notification: { title, body,
// navigate } }`). Safari 18.4+ shows it by itself; everywhere else nothing is
// shown unless a service worker does it, which is this file's only job.
//
// It is imported by the production `sw.js` and registered ON ITS OWN in dev,
// where the caching worker must not run (`docs/notifications.md`).

const PUSH_OPEN_TARGET_MESSAGE = "pa-open-target";

self.addEventListener("push", (event) => {
  const notification = readNotification(event);
  if (!notification) return;
  event.waitUntil(
    self.registration.showNotification(notification.title, {
      body: notification.body,
      icon: "/icon.svg",
      data: { navigate: notification.navigate },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = sameOriginPath(event.notification.data?.navigate);
  event.waitUntil(openTarget(target));
});

function readNotification(event) {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return null;
  }
  const notification = payload?.notification;
  if (!notification || typeof notification.title !== "string") return null;
  return {
    title: notification.title,
    body: typeof notification.body === "string" ? notification.body : "",
    navigate:
      typeof notification.navigate === "string" ? notification.navigate : "/",
  };
}

// Only this origin's paths: anything else opens the app's root instead. A
// pathname starting `//` (or carrying `\`, which browsers normalize to `/`)
// passes the origin check here but is a protocol-relative URL once handed on
// as a path, so it is refused too (the same rule as `lib/openTarget.ts`).
function sameOriginPath(value) {
  try {
    const url = new URL(
      typeof value === "string" ? value : "/",
      self.location.origin,
    );
    if (url.origin !== self.location.origin) return "/";
    const path = `${url.pathname}${url.search}${url.hash}`;
    if (path.startsWith("//") || path.includes("\\")) return "/";
    return path;
  } catch {
    return "/";
  }
}

// An open window routes the target itself (`lib/openTarget.ts`), keeping its
// state; only with no window does a new one load the path directly.
async function openTarget(path) {
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const client =
    windows.find((candidate) => candidate.focused) ?? windows[0] ?? null;
  if (client) {
    await client.focus().catch(() => undefined);
    client.postMessage({ type: PUSH_OPEN_TARGET_MESSAGE, target: path });
    return;
  }
  await self.clients.openWindow(path);
}
