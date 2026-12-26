"""Bounded, read-only surface-normal chord sampling for calibrated triangle meshes.

This is not a certified minimum wall-thickness algorithm. It can miss narrow
features, self-intersections, and hidden cavities; never use it to certify printability.
"""
from __future__ import annotations

import numpy as np

MAX_FACES = 80_000
SAMPLE_COUNT = 128
MIN_COVERAGE = 0.75
MIN_OPPOSITE_COSINE = 0.8
MIN_THRESHOLD_MM = 0.1
MAX_THRESHOLD_MM = 100.0
LIMITATION = (
    "This estimates solid thickness along sampled surface normals on the reconstructed "
    "mesh. Thin areas and hidden cavities may be missed. It is not an exact minimum, "
    "a physical measurement of the original object, or a printability guarantee."
)


def unavailable(reason: str, sampled: int = 0, accepted: int = 0) -> dict:
    return {
        "status": "not_measured", "reason": reason, "sample_count": sampled,
        "accepted_count": accepted, "minimum_sampled_mm": None, "p10_sampled_mm": None,
        "median_sampled_mm": None, "samples_mm": [], "limitation": LIMITATION,
    }


def estimate_thickness(vertices, faces, summary: dict, *, sample_points: list | None = None, sample_faces: list | None = None) -> dict:
    """Return distances in mm. Inputs are the GLB mesh in metres after calibration.

    Only a single closed, consistently wound component is supported. Work is
    bounded by MAX_FACES and SAMPLE_COUNT; one ray is evaluated at a time.
    """
    if summary.get("scale_status") != "calibrated":
        return unavailable("Calibrate the model using one known physical dimension first.")
    integrity = summary.get("integrity", {})
    if summary.get("component_count") != 1:
        return unavailable("Thickness sampling currently supports one connected solid. Inspect all parts before cleanup.")
    if not integrity.get("watertight") or not integrity.get("winding_consistent") or integrity.get("degenerate_faces") != 0:
        return unavailable("Sampling requires a closed, consistently wound mesh without degenerate faces.")
    if not 4 <= len(faces) <= MAX_FACES:
        return unavailable(f"Sampling supports meshes with 4–{MAX_FACES:,} triangle faces.")
    vertices = np.asarray(vertices, dtype=np.float64)
    # Normalize coordinates for numerical stability, keeping the physical conversion separately.
    low = vertices.min(axis=0)
    span = float(np.max(np.ptp(vertices, axis=0)))
    if not np.isfinite(span) or span <= 0 or not np.isfinite(vertices).all():
        return unavailable("The mesh has invalid or zero-sized geometry.")
    tri = ((vertices - low) / span)[np.asarray(faces, dtype=np.int64)]
    v0 = np.ascontiguousarray(tri[:, 0])
    e1 = tri[:, 1] - v0
    e2 = tri[:, 2] - v0
    cross = np.cross(e1, e2)
    area2 = np.linalg.norm(cross, axis=1)
    if not np.isfinite(area2).all() or (area2 <= 1e-14).any():
        return unavailable("The mesh contains numerically degenerate triangles.")
    signed_volume6 = float(np.einsum("ij,ij->i", v0, cross).sum())
    if abs(signed_volume6) <= 1e-12:
        return unavailable("The mesh has no reliable enclosed volume.")
    # Handle a globally reversed but otherwise consistent winding.
    normals = cross / area2[:, None] * np.sign(signed_volume6)
    cumulative = np.cumsum(area2)
    rng = np.random.default_rng(8233)
    quantiles = (np.arange(SAMPLE_COUNT) + rng.random(SAMPLE_COUNT)) / SAMPLE_COUNT
    picks = np.searchsorted(cumulative, quantiles * cumulative[-1], side="right")
    epsilon = 1e-8
    values = []
    locations = []
    origin_faces = []
    for face_idx in picks:
        # Uniform point in the selected triangle, avoiding vertices and edges.
        a, b = rng.uniform(0.05, 0.95, size=2)
        if a + b > 1:
            a, b = 1 - a, 1 - b
        origin = v0[face_idx] + a * e1[face_idx] + b * e2[face_idx]
        direction = -normals[face_idx]
        # Möller–Trumbore: find the first intersection along the inward normal.
        p = np.cross(direction, e2)
        det = np.einsum("ij,ij->i", e1, p)
        valid = np.abs(det) > 1e-14
        inverse = np.divide(1.0, det, out=np.zeros_like(det), where=valid)
        delta = origin - v0
        u = np.einsum("ij,ij->i", delta, p) * inverse
        q = np.cross(delta, e1)
        v = np.einsum("j,ij->i", direction, q) * inverse
        t = np.einsum("ij,ij->i", e2, q) * inverse
        valid &= (u >= -epsilon) & (v >= -epsilon) & (u + v <= 1 + epsilon)
        valid &= (t > epsilon)
        valid[face_idx] = False
        if not valid.any():
            continue
        nearest = float(t[valid].min())
        # Never skip a nearer grazing/ambiguous hit to report a further thickness.
        tied = valid & (np.abs(t - nearest) <= epsilon)
        if np.any(normals[tied] @ direction < MIN_OPPOSITE_COSINE):
            continue
        thickness_mm = nearest * span * 1000.0
        values.append(thickness_mm)
        if sample_faces is not None:
            origin_faces.append(int(face_idx))
        if sample_points is not None:
            locations.append((origin * span + low, normals[face_idx].copy(), thickness_mm))
    accepted = len(values)
    if accepted / SAMPLE_COUNT < MIN_COVERAGE:
        return unavailable("Too few rays reached a reliably opposite surface. No thickness estimate is reported.", SAMPLE_COUNT, accepted)
    minimum, p10, median = np.quantile(values, [0, 0.1, 0.5])
    if sample_points is not None:
        sample_points.extend(locations)
    if sample_faces is not None:
        sample_faces.extend(origin_faces)
    return {
        "status": "sampled", "reason": None, "sample_count": SAMPLE_COUNT,
        "accepted_count": accepted,
        "minimum_sampled_mm": float(minimum),
        "p10_sampled_mm": float(p10),
        "median_sampled_mm": float(median),
        "samples_mm": [float(value) for value in values],
        "limitation": LIMITATION,
    }


def thickness_preview(vertices, faces, summary: dict, threshold_mm: float):
    """Separate diagnostic scene; red markers denote accepted sample origins below threshold.

    Marker size is visual only and deliberately not to scale. No mesh or material
    from the original is altered, and no artifact is stored or exported by the user.
    """
    if not np.isfinite(threshold_mm) or not MIN_THRESHOLD_MM <= threshold_mm <= MAX_THRESHOLD_MM:
        raise ValueError("Choose a threshold from 0.1 to 100 mm.")
    points: list = []
    result = estimate_thickness(vertices, faces, summary, sample_points=points)
    if result["status"] != "sampled":
        return result, None
    import trimesh

    # Independent geometry only: a neutral diagnostic mesh, never an editable model.
    body = trimesh.Trimesh(vertices=np.array(vertices, copy=True), faces=np.array(faces, copy=True), process=False)
    body.visual.face_colors = [155, 165, 182, 255]
    scene = trimesh.Scene()
    scene.add_geometry(body, node_name="Thickness diagnostic surface", geom_name="Thickness diagnostic surface")
    span = float(np.max(np.ptp(body.vertices, axis=0)))
    radius = span * 0.012
    marker_template = trimesh.creation.icosphere(subdivisions=1, radius=radius)
    markers = []
    for point, normal, thickness_mm in points:
        if thickness_mm < threshold_mm:
            marker = marker_template.copy()
            marker.apply_translation(point + normal * radius * 0.5)
            markers.append(marker)
    if markers:
        marks = trimesh.util.concatenate(markers)
        marks.visual.face_colors = [255, 42, 65, 255]
        scene.add_geometry(marks, node_name="Below-threshold sample markers", geom_name="Below-threshold sample markers")
    return result, scene
