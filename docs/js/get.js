import { ShareError, receiveFile } from "./share.js";

const $ = (id) => document.getElementById(id);
const megabytes = (bytes) => `${Math.max(1, Math.round(bytes / 2 ** 20)).toLocaleString()} MB`;

function fail(error) {
  console.error(error);
  $("error").textContent = error instanceof ShareError ? error.message : `The download didn't work: ${error.message || error}.`;
  $("error").hidden = $("retry").hidden = false;
  $("progress").hidden = $("start").hidden = true;
}

async function keepAwake() {
  try {
    await navigator.wakeLock.request("screen");
  } catch {} // not supported, or the page isn't in front
}

/** Hands the file to the browser as a normal download. Resolves when all of it was passed on. */
async function download(file, worker) {
  const key = crypto.randomUUID();
  const { port1: port, port2 } = new MessageChannel();
  const awake = setInterval(() => worker.postMessage({}), 10000);
  let done = 0;
  try {
    await new Promise((resolve, reject) => {
      port.onmessage = async ({ data }) => {
        try {
          if (data === "ready") {
            const open = () => {
              const frame = document.createElement("iframe");
              frame.hidden = true;
              frame.src = `file/${key}`;
              document.body.append(frame);
            };
            open();
            // Some browsers only start a download after a tap.
            const waiting = setTimeout(() => ($("start").hidden = done > 0), 4000);
            $("start").onclick = () => {
              clearTimeout(waiting);
              $("start").hidden = true;
              open();
            };
          } else if (data === "cancelled") reject(new ShareError("The download was cancelled."));
          else {
            const pieces = await file.read();
            if (pieces) for (const piece of pieces) done += piece.byteLength;
            port.postMessage(pieces, pieces ?? []);
            $("start").hidden = true;
            $("bar").value = done / file.size;
            $("step").textContent = `Downloading… ${megabytes(done)} of ${megabytes(file.size)}`;
            if (!pieces) resolve();
          }
        } catch (error) {
          port.postMessage("failed");
          reject(error);
        }
      };
      worker.postMessage({ key, name: file.name, size: file.size }, [port2]);
    });
  } finally {
    clearInterval(awake);
    file.close();
  }
}

async function run() {
  const id = location.hash.slice(1);
  if (!/^[\w-]{16,40}$/.test(id)) throw new ShareError("This link is incomplete. Scan the QR code again, or copy the whole link.");
  if (!navigator.serviceWorker || !window.RTCPeerConnection) {
    throw new ShareError("This browser can't download it. Open the link in Chrome, and not in a private tab.");
  }
  await navigator.serviceWorker.register("sw.js");
  const { active } = await navigator.serviceWorker.ready;
  const file = await receiveFile(id);
  file.name = file.name.replace(/[<>:"/\\|?*]/g, "");
  $("name").textContent = file.name;
  $("size").textContent = megabytes(file.size);
  $("step").textContent = "Starting the download…";
  keepAwake();
  await download(file, active);
  $("step").textContent = "Downloaded";
  $("wait").hidden = true;
  $("next").hidden = false;
}

$("retry").addEventListener("click", () => location.reload());
addEventListener("hashchange", () => location.reload());
run().catch(fail);
