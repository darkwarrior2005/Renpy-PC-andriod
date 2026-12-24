// Keeps large unpacked files in the browser's private disk storage. Browsers lose data when
// more than a gigabyte or two is held in ordinary Blobs.

const FOLDER = "unpacked";
let locked = false;

/** Marks the files as in use until this tab closes, so another tab doesn't delete them. */
function holdLock() {
  if (locked) return;
  locked = true;
  navigator.locks.request(FOLDER, { mode: "shared" }, () => new Promise(() => {}));
}

/** Writes a stream to disk and returns it as a File, or null when this browser can't. */
export async function toDisk(stream) {
  try {
    const root = await navigator.storage.getDirectory();
    holdLock();
    const folder = await root.getDirectoryHandle(FOLDER, { create: true });
    const handle = await folder.getFileHandle(crypto.randomUUID(), { create: true });
    await stream.pipeTo(await handle.createWritable());
    return await handle.getFile();
  } catch (error) {
    console.warn("Unpacking to memory instead of disk:", error);
    return null;
  }
}

/** Deletes files left by earlier visits, unless another tab still needs them. */
export async function clearLeftovers() {
  try {
    await navigator.locks.request(FOLDER, { ifAvailable: true }, async (lock) => {
      if (lock) await (await navigator.storage.getDirectory()).removeEntry(FOLDER, { recursive: true });
    });
  } catch {} // nothing to delete, or not supported
}
