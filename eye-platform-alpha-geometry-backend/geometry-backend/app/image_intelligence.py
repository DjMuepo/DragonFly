"""Lightweight photo quality heuristics and foreground isolation sized for a 512 MB backend.

Quality values are *image heuristics* (blur, exposure, clipping, framing). They are not measured reconstruction
confidence and never claim to predict mesh accuracy. Isolation uses a border-colour background model on a
downscaled copy; it needs no model weights and works only for objects that contrast with a fairly uniform
background, so it reports `uncertain` or `failed` rather than guessing.
"""
from __future__ import annotations

from io import BytesIO
import hashlib

import numpy as np
from PIL import Image, ImageFilter, ImageOps

try:
    from scipy import ndimage
except ImportError:  # pragma: no cover
    ndimage = None

WORK_EDGE = 384
MAX_DECODE_EDGE = 2048
MAX_NON_JPEG_PIXELS = 16_000_000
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
    try:
        with Image.open(BytesIO(content)) as opened:
            pixels = opened.width * opened.height
            if pixels > MAX_PIXELS or (opened.format != "JPEG" and pixels > MAX_NON_JPEG_PIXELS):
                raise IsolationError("The photo is too large for safe local isolation. Use a smaller photo or JPEG.", "image_too_large")
            if min(opened.size) < 16:
                raise IsolationError("The photo is too small to check.", "image_invalid")
            if opened.format == "JPEG":
                opened.draft("RGB", (MAX_DECODE_EDGE, MAX_DECODE_EDGE))
            with ImageOps.exif_transpose(opened) as oriented:
                oriented.thumbnail((MAX_DECODE_EDGE, MAX_DECODE_EDGE), Image.Resampling.LANCZOS)
                if "A" in oriented.getbands() or "transparency" in oriented.info:
                    with oriented.convert("RGBA") as rgba:
                        flat = Image.new("RGB", rgba.size, NEUTRAL_BACKGROUND)
                        with rgba.getchannel("A") as alpha:
                            flat.paste(rgba, mask=alpha)
                        return flat
                return oriented.convert("RGB")
    except IsolationError:
        raise
    except (OSError, ValueError, Image.DecompressionBombError):
        raise IsolationError("The photo could not be read safely.", "image_invalid") from None


def _laplacian_variance(gray: np.ndarray) -> float:
    g = gray.astype(np.float32)
    lap = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(lap.var())


def _downscale(image: Image.Image, edge: int) -> Image.Image:
    copy = image.copy()
    copy.thumbnail((edge, edge), Image.Resampling.BILINEAR)
    return copy


def segment(image: Image.Image) -> dict:
    """Return {status, mask (bool, work size), reasons, objects, border_touch, coverage, bbox (normalised)}."""
    if ndimage is None:
        return {"status": "failed", "reasons": ["Foreground isolation is unavailable on this server (scipy missing)."], "mask": None}
    with _downscale(image, WORK_EDGE) as reduced:
        small = np.asarray(reduced, dtype=np.float32)
    h, w = small.shape[:2]
    ring = max(2, int(min(h, w) * 0.04))
    border = np.concatenate([small[:ring].reshape(-1, 3), small[-ring:].reshape(-1, 3),
                             small[:, :ring].reshape(-1, 3), small[:, -ring:].reshape(-1, 3)])
    background = np.median(border, axis=0)
    border_distance = np.linalg.norm(border - background, axis=1)
    spread = float(np.percentile(border_distance, 90))
    distance = np.linalg.norm(small - background, axis=2)
    # Otsu and morphological opening used to discard lower-contrast and thin details.
    # Use a noise-adaptive threshold, keep raw topology and defer ambiguous masking.
    threshold = max(18.0, float(np.percentile(border_distance, 95)) + 8.0)
    raw = distance > threshold
    labels, count = ndimage.label(raw, structure=np.ones((3, 3), dtype=bool))
    if count == 0:
        return {"status": "failed", "reasons": ["No object stands out from the background. Use a plain, contrasting background."], "mask": None, "objects": 0}
    sizes = np.bincount(labels.ravel())[1:]
    order = np.argsort(sizes)[::-1]
    largest = int(order[0]) + 1
    total = float(h * w)
    target = labels == largest
    coverage = float(target.sum() / total)
    primary = int(sizes[order[0]])
    significant = [i for i in order[1:] if sizes[i] >= max(8, min(0.004 * total, 0.015 * primary))]
    objects = 1 + len(significant)
    # Guard against edge clipping before any border-changing operation.
    m = max(2, round(min(h, w) * 0.015))
    edge_clipped = bool(target[:m].any() or target[-m:].any() or target[:, :m].any() or target[:, -m:].any())
    touches = float((target[:m].any(axis=0).sum() + target[-m:].any(axis=0).sum()
                     + target[:, :m].any(axis=1).sum() + target[:, -m:].any(axis=1).sum()) / (2 * (h + w)))
    holes = ndimage.binary_fill_holes(target) & ~target
    # An enclosed patch matching the background might be a genuine opening, or
    # white/transparent material. Neither its contents nor topology are inferred.
    ambiguous_interior = int(holes.sum()) >= max(8, 0.005 * primary)
    rows, cols = np.nonzero(target)
    bbox = [float(cols.min() / w), float(rows.min() / h),
            float((cols.max() + 1) / w), float((rows.max() + 1) / h)]
    reasons: list[str] = []
    if significant:
        reasons.append("Multiple distinct foreground regions were found. Select the entire intended object or use a manual crop.")
    if spread > 22:
        reasons.append("The background is not uniform, so the outline may be unreliable.")
    if coverage < 0.03:
        reasons.append("The detected object is very small in the frame. Move closer or crop.")
    if coverage > 0.85:
        reasons.append("The object fills nearly the whole frame, so it could not be separated from the background.")
    if edge_clipped:
        reasons.append("The detected object is at the edge of the photo and may be cut off.")
    if ambiguous_interior:
        reasons.append("The outline contains background-like interior areas. These may be openings or part of the object; use a plain crop to preserve them.")
    # A narrow protective margin avoids sharp mask cuts on thin connected features.
    # Do not fill holes, erode features, or silently choose among uncertain regions.
    mask = ndimage.binary_dilation(target, structure=np.ones((3, 3), dtype=bool), iterations=1)
    return {"status": "uncertain" if reasons else "ok", "reasons": reasons, "mask": mask,
            "subject_mask": target, "objects": objects, "border_touch": round(touches, 4),
            "edge_clipped": edge_clipped, "coverage": round(coverage, 4),
            "bbox": [round(v, 4) for v in bbox], "background_spread": round(spread, 2)}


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
    # A white backdrop is not glare on the object; measure a reliable subject
    # separately, otherwise describe whole-frame results as inconclusive.
    subject = seg.get("subject_mask") if seg and seg["status"] == "ok" else None
    sample = gray
    scope = "whole_photo"
    if subject is not None:
        with Image.fromarray((subject * 255).astype(np.uint8)).resize(gray_img.size, Image.Resampling.NEAREST) as subject_image:
            foreground = np.asarray(subject_image) > 0
            if foreground.any():
                sample = gray[foreground]
                scope = "detected_subject"
    area = "detected object" if scope == "detected_subject" else "photo"
    mean = float(sample.mean())
    if mean < 55:
        add("too_dark", "warn", f"The {area} is dark.", "Add light or move to a brighter spot.")
    elif mean > 215:
        add("too_bright", "warn", f"The {area} is very bright.", "Reduce glare or direct light.")
    shadows = float((sample <= 4).mean())
    highlights = float((sample >= 251).mean())
    if shadows > 0.12:
        add("clipped_shadows", "warn", f"{shadows * 100:.0f}% of the {area} is near black; detail may be hidden.", "Add light on the object.")
    if highlights > 0.08:
        add("clipped_highlights", "warn", f"{highlights * 100:.0f}% of the {area} is near white; this may be glare or white material.", "Inspect for lost detail; use diffuse light and avoid direct flash.")
    contrast = float(gray.std())
    if contrast < 18:
        add("low_contrast", "warn", "The object barely contrasts with its surroundings.", "Use a plain background that differs in colour.")
    if min(image.size) < 512:
        add("low_resolution", "warn", f"The photo is small ({image.size[0]}×{image.size[1]}).", "Use a photo at least 512 px on the short side.")
    if seg is not None:
        if seg["status"] == "failed":
            add("no_object", "warn", "No clear object was found.", "Use a plain contrasting background.")
        else:
            if seg["status"] == "uncertain":
                add("outline_uncertain", "warn", "The object outline is uncertain.", "Review the original photo and choose a manual crop or retake it.")
            if seg.get("objects", 1) > 1:
                add("multiple_objects", "warn", "More than one object is in the frame.", "Remove other items or crop to the one you want.")
            if seg.get("edge_clipped", False) or seg.get("border_touch", 0) > 0.02:
                add("cropped_or_occluded", "warn", "The object touches the photo edge, so part of it may be cut off or hidden.", "Step back so the whole object fits with some margin.")
            elif seg.get("coverage", 0) < 0.03:
                add("object_small", "info", "The object is small in the frame.", "Move closer or crop.")
    return {
        "kind": "image_heuristic",
        "disclaimer": "These are simple photo checks. They are not a measure of how accurate the 3D model will be.",
        "exposure_scope": scope,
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
    if seg["status"] == "ok":
        arr[~inner] = (arr[~inner] * 0.35).astype(np.uint8)
        arr[outline & ~inner] = (34, 197, 94)
    else:
        arr[outline & ~inner] = (245, 158, 11)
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
    if len(parts) != 4 or not all(0.0 <= p <= 1.0 for p in parts) or parts[2] - parts[0] < 0.05 - 1e-9 or parts[3] - parts[1] < 0.05 - 1e-9:
        raise IsolationError("The crop box is invalid.", "crop_invalid")
    return tuple(parts)  # type: ignore[return-value]


def isolate_for_submission(content: bytes, mode: str, crop_box: tuple[float, float, float, float] | None, alpha: bool = False, mask_background: bool = False) -> tuple[bytes, dict]:
    """Produce the single image sent to a provider.

    ``mode``: 'auto' needs a confident mask; 'confirmed' trusts the user's crop. With a user crop, ``mask_background``
    re-runs the lightweight segmentation *inside the crop* and neutralises the background only when unambiguous;
    otherwise the plain crop is used and ``mask_applied`` is False. The original bytes are never modified.
    """
    if mode not in {"auto", "confirmed"}:
        raise IsolationError("Invalid isolation mode.", "isolation_invalid")
    if crop_box is not None:
        crop_box = parse_crop_box(",".join(str(p) for p in crop_box))
    with open_oriented(content) as image:
        width, height = image.size
        seg = segment(image)
        report = {"mode": mode, "segmentation_status": seg["status"], "reasons": list(seg.get("reasons", [])),
                  "background": "transparent" if alpha else "neutral_gray", "original_preserved": True,
                  "source_sha256": hashlib.sha256(content).hexdigest(), "algorithm": "conservative_border_v2"}
        if mode == "auto" and seg["status"] != "ok":
            raise IsolationError("The object outline is uncertain: " + " ".join(report["reasons"] or ["no outline found"]) + " Review the preview and confirm a crop.", "isolation_uncertain")
        # A confirmed whole-photo selection is the whole photo, not permission
        # to silently crop to the biggest detected region.
        box = tuple(seg["bbox"]) if mode == "auto" else (crop_box or (0., 0., 1., 1.))
        pad = 0.04 if mode == "auto" else 0.0
        left = max(0, int((box[0] - pad) * width)); top = max(0, int((box[1] - pad) * height))
        right = min(width, int(np.ceil((box[2] + pad) * width))); bottom = min(height, int(np.ceil((box[3] + pad) * height)))
        if right - left < 64 or bottom - top < 64:
            raise IsolationError("The selected area is too small to reconstruct.", "crop_invalid")
        report["crop_box"] = [left / width, top / height, right / width, bottom / height]
        with image.crop((left, top, right, bottom)) as cropped:
            mask_image = None
            if mode == "auto":
                with Image.fromarray((seg["mask"] * 255).astype(np.uint8)).resize(image.size, Image.Resampling.BILINEAR) as full_mask:
                    mask_image = full_mask.crop((left, top, right, bottom))
            elif mask_background:
                inner = segment(cropped)
                report["crop_segmentation_status"] = inner["status"]
                if inner["status"] == "ok":
                    mask_image = Image.fromarray((inner["mask"] * 255).astype(np.uint8)).resize(cropped.size, Image.Resampling.BILINEAR)
                    report["reasons"] = []
                else:
                    report["reasons"] = list(inner.get("reasons", [])) + ["Background kept to avoid discarding parts of the object."]
            if mask_image is not None:
                with mask_image, mask_image.filter(ImageFilter.GaussianBlur(0.6)) as mask:
                    if alpha:
                        out = cropped.convert("RGBA")
                        out.putalpha(mask)
                    else:
                        out = Image.new("RGB", cropped.size, NEUTRAL_BACKGROUND)
                        out.paste(cropped, mask=mask)
                report["mask_applied"] = True
            else:
                out = cropped.convert("RGBA" if alpha else "RGB")
                report["mask_applied"] = False
                report["background"] = "kept"
            with out:
                buffer = BytesIO()
                out.save(buffer, "PNG" if alpha else "JPEG", **({} if alpha else {"quality": 90}))
                report["output_dimensions"] = list(out.size)
                result = buffer.getvalue()
        report["isolated_sha256"] = hashlib.sha256(result).hexdigest()
        return result, report


def submission_preview_png(submission: bytes, edge: int = 320) -> bytes:
    """Downscaled PNG of exactly what would be sent to the provider, for user confirmation."""
    with Image.open(BytesIO(submission)) as opened:
        preview = _downscale(opened.convert("RGB"), edge)
    buffer = BytesIO()
    preview.save(buffer, "PNG")
    return buffer.getvalue()
