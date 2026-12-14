"""Conservative orientation suggestions, ground alignment and centring.

Coordinate conventions: provider GLBs and the viewer are glTF Y-up; see ``app.axes`` for how legacy Z-up calibrated
models are kept. ``apply_orientation`` always yields a Y-up model (the chosen direction becomes +Y), which is why the
caller records ``up_axis="y"`` afterwards. Orientation never guesses silently: every rotation needs user confirmation,
and scale is never altered (rotations/translations only).
"""
from __future__ import annotations

import numpy as np
import trimesh

AXES = {"x": 0, "y": 1, "z": 2}
CANDIDATES = [("+x", np.array([1.0, 0, 0])), ("-x", np.array([-1.0, 0, 0])), ("+y", np.array([0, 1.0, 0])), ("-y", np.array([0, -1.0, 0])), ("+z", np.array([0, 0, 1.0])), ("-z", np.array([0, 0, -1.0]))]
CONTACT_BAND = 0.02
MIN_BASE_SHARE = 0.02


def base_scores(mesh: trimesh.Trimesh) -> dict[str, float]:
    """For each candidate up direction, the share of surface area forming a flat base facing straight down."""
    faces = np.asarray(mesh.faces)
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    tri = vertices[faces]
    normals = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    lengths = np.linalg.norm(normals, axis=1)
    areas = lengths / 2
    ok = lengths > 1e-18
    normals[ok] /= lengths[ok][:, None]
    centroids = tri.mean(axis=1)
    total = float(areas.sum()) or 1.0
    scores = {}
    for name, up in CANDIDATES:
        heights = vertices @ up
        extent = float(heights.max() - heights.min()) or 1.0
        near_bottom = (centroids @ up - heights.min()) <= CONTACT_BAND * extent
        facing_down = (normals @ -up) > 0.97
        scores[name] = float(areas[ok & near_bottom & facing_down].sum() / total)
    return scores


def suggest_orientation(mesh: trimesh.Trimesh, current_up: str = "+y") -> dict:
    scores = base_scores(mesh)
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])
    best, best_score = ranked[0]
    current_score = scores[current_up]
    extents = np.ptp(np.asarray(mesh.vertices), axis=0)
    bounds_min = np.asarray(mesh.vertices).min(axis=0)
    centre = np.asarray(mesh.vertices).mean(axis=0)
    ground_offset = float(bounds_min[AXES[current_up[1]]])
    result = {
        "current_up": current_up,
        "base_contact_share": {k: round(v, 4) for k, v in scores.items()},
        "extents": [round(float(e), 6) for e in extents],
        "needs_ground_alignment": abs(ground_offset) > 1e-6 * float(extents.max() or 1.0),
        "requires_confirmation": True,
    }
    tie = len(ranked) > 1 and ranked[1][1] >= 0.8 * best_score and ranked[1][0] != best and best != current_up and ranked[1][0] != current_up
    if best_score < MIN_BASE_SHARE:
        result.update(status="ambiguous", suggested_up=None, reason="No clear flat base was found, so the correct upright direction can't be determined automatically. Choose it manually if the model is not upright.")
    elif current_score >= 0.8 * best_score and current_score >= MIN_BASE_SHARE:
        result.update(status="upright", suggested_up=current_up, reason="A flat base faces down in the current orientation.")
    elif tie:
        result.update(status="ambiguous", suggested_up=None, reason="Several faces look like possible bases, so the upright direction is ambiguous. Choose it manually.")
    else:
        result.update(status="rotation_suggested", suggested_up=best, reason=f"The largest flat base is on the {best[0]}{best[1].upper()} side, which suggests the object is lying on its side or upside down. This is a heuristic; confirm before applying.")
    result["centre_offset"] = [round(float(c), 6) for c in centre]
    return result


def rotation_to_up(source_up: str) -> np.ndarray:
    """4x4 rotation mapping the chosen source direction onto +Y."""
    vec = dict(CANDIDATES)[source_up]
    target = np.array([0.0, 1.0, 0.0])
    if np.allclose(vec, target):
        return np.eye(4)
    if np.allclose(vec, -target):
        return trimesh.transformations.rotation_matrix(np.pi, [1, 0, 0])
    return trimesh.geometry.align_vectors(vec, target)


def apply_orientation(mesh: trimesh.Trimesh, source_up: str | None, center: bool, ground: bool) -> trimesh.Trimesh:
    """Rotate chosen direction to +Y, optionally centre XZ on the bounds and rest the lowest point on y=0. Never scales."""
    result = mesh.copy()
    if source_up and source_up != "+y":
        result.apply_transform(rotation_to_up(source_up))
    low, high = result.bounds
    shift = np.zeros(3)
    if center:
        shift[0] = -(low[0] + high[0]) / 2
        shift[2] = -(low[2] + high[2]) / 2
    if ground:
        shift[1] = -low[1]
    if np.any(shift):
        result.apply_translation(shift)
    return result
