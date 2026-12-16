// OWNER REQUEST (Dec 16 2026): detect the round blue FRIDGE sticker that is
// stuck on a refrigerated bag, from a camera frame, with no network call.
//
// Tuned on the owner's own scanner videos. The sticker is a saturated navy
// (hue 205-210, saturation 0.55-0.71, RGB about 37,80,120); the pale blue
// "Three easy ways to order" printing on the Shoppers bag is far less
// saturated (0.11-0.25), so colour separates them. Colour alone is not enough
// (jeans, a blue glove, a pen), so the blob must also be compact and roughly
// round. On 67 real camera-scanner frames it fired only on frames that show
// the sticker.
//
// The frame is shrunk to a small canvas first, so a pass costs a few ms.

export const FRIDGE_DETECT_WIDTH = 96;     // working width in pixels

// Pure function over RGBA pixels so it can be tested without a browser.
export const findFridgeSticker = (rgba, width, height) => {
  const n = width * height;
  const mask = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p] / 255, g = rgba[p + 1] / 255, b = rgba[p + 2] / 255;
    const mx = Math.max(r, g, b);
    if (mx !== b || mx < 0.28) continue;           // blue must dominate and not be near-black
    const d = mx - Math.min(r, g);
    if (d < 1e-6) continue;
    if (d / mx < 0.5) continue;                    // saturation: rejects pale bag printing
    const hue = 60 * ((r - g) / d) + 240;          // blue is the max channel
    if (hue >= 195 && hue <= 235) mask[i] = 1;
  }

  // Connected components (4-neighbour) with an explicit stack.
  const seen = new Uint8Array(n);
  let best = null;
  const stack = [];
  for (let start = 0; start < n; start++) {
    if (!mask[start] || seen[start]) continue;
    seen[start] = 1; stack.length = 0; stack.push(start);
    let area = 0, x0 = width, x1 = 0, y0 = height, y1 = 0;
    while (stack.length) {
      const idx = stack.pop();
      const y = (idx / width) | 0, x = idx - y * width;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[idx - 1] && !seen[idx - 1]) { seen[idx - 1] = 1; stack.push(idx - 1); }
      if (x < width - 1 && mask[idx + 1] && !seen[idx + 1]) { seen[idx + 1] = 1; stack.push(idx + 1); }
      if (y > 0 && mask[idx - width] && !seen[idx - width]) { seen[idx - width] = 1; stack.push(idx - width); }
      if (y < height - 1 && mask[idx + width] && !seen[idx + width]) { seen[idx + width] = 1; stack.push(idx + width); }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bw < 4 || bh < 4) continue;
    const fill = area / (bw * bh);
    const aspect = bw / bh;
    const size = bw / width;
    // A round sticker: roughly square box, mostly filled, a sensible share of the view.
    if (aspect >= 0.55 && aspect <= 1.8 && fill >= 0.45 && size >= 0.05 && size <= 0.45) {
      if (!best || area > best.area) best = { area, fill, aspect, size };
    }
  }
  return best;
};

// Grab the aiming region of a <video> onto a small canvas and test it.
export const detectFridgeStickerInVideo = (video, canvas, region) => {
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  const vw = video.videoWidth, vh = video.videoHeight;
  const x1 = Math.round(vw * (region?.x1 ?? 0));
  const x2 = Math.round(vw * (region?.x2 ?? 1));
  const y1 = Math.round(vh * (region?.top ?? 0));
  const y2 = Math.round(vh * (region?.bottom ?? 1));
  const sw = Math.max(1, x2 - x1), sh = Math.max(1, y2 - y1);
  const w = FRIDGE_DETECT_WIDTH;
  const h = Math.max(1, Math.round(w * sh / sw));
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, x1, y1, sw, sh, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return findFridgeSticker(data, w, h);
};
