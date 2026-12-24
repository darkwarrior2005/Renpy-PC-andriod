// Draws the launcher icons that Android needs from one picture. Browser only.

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

async function draw(size, paint) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  paint(context);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

/** Loads a picture, or returns null if the browser can't read it. */
export async function loadPicture(blob) {
  const image = new Image();
  image.src = URL.createObjectURL(blob);
  try {
    await image.decode();
    return image;
  } catch {
    return null;
  }
}

/** Returns a Map of path in the APK to PNG bytes. */
export async function makeIcons(picture) {
  const icons = new Map();
  const centered = (context, size, share) => {
    const scale = (size * share) / Math.max(picture.naturalWidth, picture.naturalHeight);
    const [w, h] = [picture.naturalWidth * scale, picture.naturalHeight * scale];
    context.drawImage(picture, (size - w) / 2, (size - h) / 2, w, h);
  };
  for (const [density, scale] of Object.entries(DENSITIES)) {
    const folder = `res/mipmap-${density}-v4`;
    const layer = 108 * scale;
    // Adaptive icons: phones crop the layers to a shape, keeping the middle 61%.
    icons.set(`${folder}/icon_foreground.png`, await draw(layer, (c) => centered(c, layer, 0.58)));
    icons.set(`${folder}/icon_background.png`, await draw(layer, (c) => {
      c.fillStyle = "#fff";
      c.fillRect(0, 0, layer, layer);
    }));
    icons.set(`${folder}/icon.png`, await draw(48 * scale, (c) => centered(c, 48 * scale, 1)));
  }
  return icons;
}
