"""Lightweight photo quality heuristics and foreground isolation sized for a 512 MB backend.

Quality values are *image heuristics* (blur, exposure, clipping, framing). They are not measured reconstruction
confidence and never claim to predict mesh accuracy. Isolation uses a border-colour background model on a
downscaled copy; it needs no model weights and works only for objects that contrast with a fairly uniform
background, so it reports `uncertain` or `failed` rather than guessing.
"""
from __future__ import annotations

from io import BytesIO

import numpy as np
from PIL import Image, ImageFilter, ImageOps

try:
    from scipy import ndimage
except ImportError:  # pragma: no cover
    ndimage = None

WORK_EDGE = 256
QUALITY_EDGE = 512
NEUTRAL_BACKGROUND = (128, 128, 128)
MAX_PIXELS = 40_000_000
BLUR_SHARP_MIN = 60.0
BLUR_SOFT_MIN = 20.0


class IsolationError(ValueError):
    def __init__(self, message: str, code: str = "isolation_failed"):
        super().__init__(message)
        self.code = code


def open_oriented(content: bytes) -> Image.Image:
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    try:
        with Image.open(BytesIO(content)) as opened:
            opened.draft("RGB", (2048, 2048))
            image = ImageOps.exif_transpose(opened)
            if "A" in image.getbands():
                rgba = image.convert("RGBA")
                flat = Image.new("RGB", rgba.size, NEUTRAL_BACKGROUND)
                flat.paste(rgba, mask=rgba.getchannel("A"))
                return flat
            return image.convert("RGB")
    except (OSError, ValueError, Image.DecompressionBombError):
        raise IsolationError("The photo could not be read safely.", "image_invalid") from None


def _laplacian_variance(gray: np.ndarray) -> float:
    g = gray.astype(np.float32)
    lap = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(lap.var())


def _otsu(values: np.ndarray) -> float:
    hist, edges = np.histogram(values, bins=64)
    total = hist.sum()
    if total == 0:
        return 0.0
    centers = (edges[:-1] + edges[1:]) / 2
    weight = np.cumsum(hist)
    mean = np.cumsum(hist * centers)
    w0, w1 = weight, total - weight
    valid = (w0 > 0) & (w1 > 0)
    m0 = np.where(valid, mean / np.maximum(w0, 1), 0)
    m1 = np.where(valid, (mean[-1] - mean) / np.maximum(w1, 1), 0)
    between = np.where(valid, w0 * w1 * (m0 - m1) ** 2, 0)
    return float(centers[int(np.argmax(between))])


def _downscale(image: Image.Image, edge: int) -> Image.Image:
    copy = image.copy()
    copy.thumbnail((edge, edge), Image.Resampling.BILINEAR)
    return copy


def segment(image: Image.Image) -> dict:
    """Return {status, mask (bool, work size), reasons, objects, border_touch, coverage, bbox (normalised)}."""
    if ndimage is None:
        return {"status": "failed", "reasons": ["Foreground isolation is unavailable on this server (scipy missing)."], "mask": None}
    small = np.asarray(_downscale(image, WORK_EDGE), dtype=np.float32)
    h, w = small.shape[:2]
    ring = max(2, int(min(h, w) * 0.05))
    border = np.concatenate([small[:ring].reshape(-1, 3), small[-ring:].reshape(-1, 3), small[:, :ring].reshape(-1, 3), small[:, -ring:].reshape(-1, 3)])
    background = np.median(border, axis=0)
    spread = float(np.median(np.linalg.norm(border - background, axis=1)))
    distance = np.linalg.norm(small - background, axis=2)
    threshold = max(_otsu(distance.ravel()), 18.0, spread * 3)
    mask = distance > threshold
    mask = ndimage.binary_opening(mask, iterations=1)
    mask = ndimage.binary_closing(mask, iterations=2)
    mask = ndimage.binary_fill_holes(mask)
    labels, count = ndimage.label(mask)
    reasons: list[str] = []
    if count == 0:
        return {"status": "failed", "reasons": ["No object stands out from the background. Use a plain, contrasting background."], "mask": None, "objects": 0}
    sizes = ndimage.sum(mask, labels, index=np.arange(1, count + 1))
    order = np.argsort(sizes)[::-1]
    largest = int(order[0]) + 1
    total = float(h * w)
    significant = [int(i) for i in order if sizes[i] / total >= 0.01]
    objects = max(1, len(significant))
    target = labels == largest
    secondary = [sizes[i] for i in significant[1:] if sizes[i] >= 0.15 * sizes[order[0]]]
    coverage = float(target.sum() / total)
    m = 3
    touches = float((target[:m].any(axis=0).sum() + target[-m:].any(axis=0).sum() + target[:, :m].any(axis=1).sum() + target[:, -m:].any(axis=1).sum()) / (2 * (h + w)))
    rows, cols = np.nonzero(target)
    bbox = [float(cols.min() / w), float(rows.min() / h), float((cols.max() + 1) / w), float((rows.max() + 1) / h)]
    status = "ok"
    if secondary:
        status = "uncertain"
        reasons.append(f"{len(secondary) + 1} separate objects were found. Confirm which one to reconstruct.")
    if spread > 22:
        status = "uncertain"
        reasons.append("The background is not uniform, so the outline may be unreliable.")
    if coverage < 0.03:
        status = "uncertain"
        reasons.append("The detected object is very small in the frame. Move closer or crop.")
    if coverage > 0.85:
        status = "uncertain"
        reasons.append("The object fills nearly the whole frame, so it could not be separated from the background.")
    if touches > 0.02:
        status = "uncertain"
        reasons.append("The object touches the edge of the photo and may be cut off.")
    return {"status": status, "reasons": reasons, "mask": target, "objects": objects, "border_touch": round(touches, 4), "coverage": round(coverage, 4), "bbox": [round(v, 4) for v in bbox], "background_spread": round(spread, 2)}


def quality_report(image: Image.Image, seg: dict | None = None) -> dict:
    """Heuristic photo checks. Every finding carries an action the user can take."""
    gray_img = _downscale(image, QUALITY_EDGE).convert("L")
    gray = np.asarray(gray_img)
    findings: list[dict] = []

    def add(code: str, level: str, message: str, action: str) -> None:
        findings.append({"code": code, "level": level, "message": message, "action": action})

    blur = _laplacian_variance(gray)
    if blur < BLUR_SOFT_MIN:
        add("blurry", "warn", "The photo looks blurry.", "Hold steady, tap to focus and retake.")
    elif blur < BLUR_SOFT_MIN * 3:
        add("soft", "info", "The photo is slightly soft.", "A sharper photo usually gives cleaner edges.")
    mean = float(gray.mean())
    if mean < 55:
        add("too_dark", "warn", "The photo is dark.", "Add light or move to a brighter spot.")
    elif mean > 215:
        add("too_bright", "warn", "The photo is very bright.", "Reduce glare or direct light.")
    shadows = float((gray <= 4).mean())
    highlights = float((gray >= 251).mean())
    if shadows > 0.12:
        add("clipped_shadows", "warn", f"{shadows * 100:.0f}% of the photo is pure black, hiding detail.", "Add light on the object.")
    if highlights > 0.08:
        add("clipped_highlights", "warn", f"{highlights * 100:.0f}% of the photo is blown-out white.", "Avoid reflections and direct flash.")
    contrast = float(gray.std())
    if contrast < 18:
        add("low_contrast", "warn", "The object barely contrasts with its surroundings.", "Use a plain background that differs in colour.")
    if min(image.size) < 512:
        add("low_resolution", "warn", f"The photo is small ({image.size[0]}×{image.size[1]}).", "Use a photo at least 512 px on the short side.")
    if seg is not None:
        if seg["status"] == "failed":
            add("no_object", "warn", "No clear object was found.", "Use a plain contrasting background.")
        else:
            if seg.get("objects", 1) > 1:
                add("multiple_objects", "warn", "More than one object is in the frame.", "Remove other items or crop to the one you want.")
            if seg.get("border_touch", 0) > 0.02:
                add("cropped_or_occluded", "warn", "The object touches the photo edge, so part of it may be cut off or hidden.", "Step back so the whole object fits with some margin.")
            elif seg.get("coverage", 0) < 0.03:
                add("object_small", "info", "The object is small in the frame.", "Move closer or crop.")
    return {
        "kind": "image_heuristic",
        "disclaimer": "These are simple photo checks. They are not a measure of how accurate the 3D model will be.",
        "metrics": {"sharpness_laplacian_variance": round(blur, 2), "mean_brightness": round(mean, 1), "shadow_clipping": round(shadows, 4), "highlight_clipping": round(highlights, 4), "contrast_stddev": round(contrast, 2)},
        "findings": findings,
        "ready": not any(f["level"] == "warn" for f in findings),
    }


def mask_preview_png(image: Image.Image, seg: dict, edge: int = 320) -> bytes:
    preview = _downscale(image, edge).convert("RGB")
    if seg.get("mask") is None:
        buffer = BytesIO()
        preview.save(buffer, "PNG")
        return buffer.getvalue()
    mask = Image.fromarray((seg["mask"] * 255).astype(np.uint8)).resize(preview.size, Image.Resampling.NEAREST)
    outline = np.asarray(mask.filter(ImageFilter.MaxFilter(5))) > 0
    inner = np.asarray(mask) > 0
    arr = np.asarray(preview).copy()
    arr[~inner] = (arr[~inner] * 0.35).astype(np.uint8)
    arr[outline & ~inner] = (34, 197, 94)
    buffer = BytesIO()
    Image.fromarray(arr).save(buffer, "PNG")
    return buffer.getvalue()


def parse_crop_box(value: str | None) -> tuple[float, float, float, float] | None:
    if not value:
        return None
    try:
        parts = [float(p) for p in value.split(",")]
    except ValueError:
        raise IsolationError("The crop box is invalid.", "crop_invalid") from None
    if len(parts) != 4 or not all(0.0 <= p <= 1.0 for p in parts) or parts[2] - parts[0] < 0.05 or parts[3] - parts[1] < 0.05:
        raise IsolationError("The crop box is invalid.", "crop_invalid")
    return tuple(parts)  # type: ignore[return-value]


def isolate_for_submission(content: bytes, mode: str, crop_box: tuple[float, float, float, float] | None, alpha: bool = False, mask_background: bool = False) -> tuple[bytes, dict]:
    """Produce the single image sent to a provider.

    ``mode``: 'auto' needs a confident mask; 'confirmed' trusts the user's crop. With a user crop, ``mask_background``
    re-runs the lightweight segmentation *inside the crop* and neutralises the background only when that succeeds;
    otherwise the plain crop is used and ``mask_applied`` is False. The original bytes are never modified.
    """
    image = open_oriented(content)
    width, height = image.size
    seg = segment(image)
    report = {"mode": mode, "segmentation_status": seg["status"], "reasons": list(seg.get("reasons", [])), "background": "transparent" if alpha else "neutral_gray", "crop_box": list(crop_box) if crop_box else None, "original_preserved": True}
    if mode == "auto" and seg["status"] != "ok":
        raise IsolationError("The object outline is uncertain: " + " ".join(seg.get("reasons") or ["no outline found"]) + " Review the preview and confirm a crop.", "isolation_uncertain")
    if mode == "confirmed" and crop_box is None and seg["status"] == "failed":
        raise IsolationError("No object outline was found and no crop was provided.", "isolation_uncertain")
    box = crop_box or tuple(seg["bbox"])
    pad = 0.04 if crop_box is None else 0.0
    left = max(0, int((box[0] - pad) * width)); top = max(0, int((box[1] - pad) * height))
    right = min(width, int((box[2] + pad) * width)); bottom = min(height, int((box[3] + pad) * height))
    if right - left < 64 or bottom - top < 64:
        raise IsolationError("The selected area is too small to reconstruct.", "crop_invalid")
    cropped = image.crop((left, top, right, bottom))
    mask_image: Image.Image | None = None
    if crop_box is None and seg.get("mask") is not None and seg["status"] in {"ok", "uncertain"}:
        mask_image = Image.fromarray((seg["mask"] * 255).astype(np.uint8)).resize(image.size, Image.Resampling.BILINEAR).crop((left, top, right, bottom))
    elif crop_box is not None and mask_background:
        inner = segment(cropped)
        report["crop_segmentation_status"] = inner["status"]
        if inner.get("mask") is not None and inner["status"] in {"ok", "uncertain"}:
            mask_image = Image.fromarray((inner["mask"] * 255).astype(np.uint8)).resize(cropped.size, Image.Resampling.BILINEAR)
        else:
            report["reasons"] = list(inner.get("reasons", [])) or ["The background inside the crop could not be separated; the plain crop is used."]
    if mask_image is not None:
        mask = mask_image.filter(ImageFilter.GaussianBlur(1.0))
        if alpha:
            out = cropped.convert("RGBA"); out.putalpha(mask)
        else:
            out = Image.new("RGB", cropped.size, NEUTRAL_BACKGROUND); out.paste(cropped, mask=mask)
        report["mask_applied"] = True
    else:
        out = cropped.convert("RGBA") if alpha else cropped
        report["mask_applied"] = False
    buffer = BytesIO()
    if alpha:
        out.save(buffer, "PNG")
    else:
        out.save(buffer, "JPEG", quality=90)
    report["output_dimensions"] = list(out.size)
    return buffer.getvalue(), report


def submission_preview_png(submission: bytes, edge: int = 320) -> bytes:
    """Downscaled PNG of exactly what would be sent to the provider, for user confirmation."""
    with Image.open(BytesIO(submission)) as opened:
        preview = _downscale(opened.convert("RGB"), edge)
    buffer = BytesIO()
    preview.save(buffer, "PNG")
    return buffer.getvalue()
