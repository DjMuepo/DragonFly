/** Normalised crop boxes: [left, top, right, bottom] in 0..1 of the original photo. Pure functions, unit-tested. */
export type CropBox = [number, number, number, number];

export const MIN_CROP_SIDE = 0.05;
export const WHOLE_PHOTO: CropBox = [0, 0, 1, 1];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const round4 = (v: number) => Math.round(v * 10000) / 10000;

function fixSpan(a: number, c: number): [number, number] {
  let lo = Math.min(a, c), hi = Math.max(a, c);
  if (hi - lo < MIN_CROP_SIDE) {
    const mid = (lo + hi) / 2;
    lo = mid - MIN_CROP_SIDE / 2; hi = mid + MIN_CROP_SIDE / 2;
    if (lo < 0) { lo = 0; hi = MIN_CROP_SIDE; }
    if (hi > 1) { hi = 1; lo = 1 - MIN_CROP_SIDE; }
  }
  lo = round4(lo); hi = round4(hi);
  if (hi - lo < MIN_CROP_SIDE) hi = round4(lo + MIN_CROP_SIDE);
  if (hi > 1) { hi = 1; lo = round4(1 - MIN_CROP_SIDE); }
  return [lo, hi];
}

export function normalizeCrop(box: CropBox): CropBox {
  const [l, t, r, b] = box.map(clamp01) as CropBox;
  const [nl, nr] = fixSpan(l, r);
  const [nt, nb] = fixSpan(t, b);
  return [nl, nt, nr, nb];
}

export function isValidCrop(box: CropBox): boolean {
  const [l, t, r, b] = box;
  return box.every((v) => v >= 0 && v <= 1) && r - l >= MIN_CROP_SIDE - 1e-9 && b - t >= MIN_CROP_SIDE - 1e-9;
}

export function isWholePhoto(box: CropBox): boolean {
  return box[0] <= 0.0001 && box[1] <= 0.0001 && box[2] >= 0.9999 && box[3] >= 0.9999;
}

/** Crop from a detected outline bbox with a safety margin so edges are not clipped. */
export function cropFromDetection(bbox: number[] | undefined | null, pad = 0.06): CropBox | null {
  if (!bbox || bbox.length !== 4) return null;
  return normalizeCrop([bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad]);
}

/** Two taps define opposite corners; the second tap completes the box. */
export function cropFromCorners(first: { x: number; y: number }, second: { x: number; y: number }): CropBox {
  return normalizeCrop([first.x, first.y, second.x, second.y]);
}

export type Edge = 'left' | 'top' | 'right' | 'bottom';

/** Move one edge inward (negative) or outward (positive) by ``step`` of the photo size. */
export function nudgeEdge(box: CropBox, edge: Edge, step: number): CropBox {
  const [l, t, r, b] = box;
  switch (edge) {
    case 'left': return normalizeCrop([l - step, t, r, b]);
    case 'right': return normalizeCrop([l, t, r + step, b]);
    case 'top': return normalizeCrop([l, t - step, r, b]);
    case 'bottom': return normalizeCrop([l, t, r, b + step]);
  }
}

export function moveCrop(box: CropBox, dx: number, dy: number): CropBox {
  const [l, t, r, b] = box;
  const w = r - l, h = b - t;
  const nl = clamp01(Math.min(Math.max(l + dx, 0), 1 - w));
  const nt = clamp01(Math.min(Math.max(t + dy, 0), 1 - h));
  return normalizeCrop([nl, nt, nl + w, nt + h]);
}

/** Grow (positive) or shrink (negative) uniformly around the centre. */
export function scaleCrop(box: CropBox, step: number): CropBox {
  const [l, t, r, b] = box;
  return normalizeCrop([l - step, t - step, r + step, b + step]);
}

/** Convert a tap in layout pixels on an image rendered with `contain` into photo-normalised coordinates. */
export function pointFromLayout(tap: { x: number; y: number }, layout: { width: number; height: number }, photo: { width: number; height: number }): { x: number; y: number } | null {
  if (!layout.width || !layout.height || !photo.width || !photo.height) return null;
  const scale = Math.min(layout.width / photo.width, layout.height / photo.height);
  const drawnW = photo.width * scale, drawnH = photo.height * scale;
  const offsetX = (layout.width - drawnW) / 2, offsetY = (layout.height - drawnH) / 2;
  return { x: clamp01((tap.x - offsetX) / drawnW), y: clamp01((tap.y - offsetY) / drawnH) };
}

/** Pixel rectangle of a crop box on an image rendered with `contain`, for drawing the overlay. */
export function rectInLayout(box: CropBox, layout: { width: number; height: number }, photo: { width: number; height: number }): { left: number; top: number; width: number; height: number } | null {
  if (!layout.width || !layout.height || !photo.width || !photo.height) return null;
  const scale = Math.min(layout.width / photo.width, layout.height / photo.height);
  const drawnW = photo.width * scale, drawnH = photo.height * scale;
  const offsetX = (layout.width - drawnW) / 2, offsetY = (layout.height - drawnH) / 2;
  return { left: offsetX + box[0] * drawnW, top: offsetY + box[1] * drawnH, width: (box[2] - box[0]) * drawnW, height: (box[3] - box[1]) * drawnH };
}

export function describeCrop(box: CropBox): string {
  if (isWholePhoto(box)) return 'Whole photo';
  return `${Math.round((box[2] - box[0]) * 100)}% × ${Math.round((box[3] - box[1]) * 100)}% of the photo, from (${Math.round(box[0] * 100)}%, ${Math.round(box[1] * 100)}%)`;
}
