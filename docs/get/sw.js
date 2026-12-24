// Turns the pieces the page receives into an ordinary download, so a big file goes straight to
// storage and never has to fit in memory.

const downloads = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", ({ data, ports: [port] }) => {
  if (!port) return; // only here to keep this worker awake
  let next = () => {};
  const body = new ReadableStream({
    start(controller) {
      port.onmessage = ({ data: pieces }) => {
        if (pieces === "failed") controller.error(new Error("The connection was lost."));
        else if (pieces === null) controller.close();
        else for (const piece of pieces) controller.enqueue(new Uint8Array(piece));
        next();
      };
    },
    pull: () => new Promise((resolve) => {
      next = resolve;
      port.postMessage("more");
    }),
    cancel: () => port.postMessage("cancelled"),
  }, { highWaterMark: 0 });
  downloads.set(data.key, new Response(body, {
    headers: {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(data.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      "Content-Length": String(data.size),
    },
  }));
  port.postMessage("ready");
});

self.addEventListener("fetch", (event) => {
  const key = new URL(event.request.url).pathname.split("/file/")[1];
  const response = downloads.get(key);
  if (!response) return;
  downloads.delete(key);
  event.respondWith(response);
});
