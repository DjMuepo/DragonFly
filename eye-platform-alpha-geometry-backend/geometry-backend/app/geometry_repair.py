"""Revision-scoped, bounded repair planning. No writes, no provider calls.

Independent local trials are combined only when their moved-face neighborhoods
are disjoint. Recheck every previously valid chord at its original barycentric
location and direction. The collision screen rejects contact between changed
and nonincident triangles; it is not a global self-intersection certificate.
"""
from __future__ import annotations

import hashlib
import json

import numpy as np
import trimesh

from . import geometry_analysis as ga
from .local_thickening import thickening_trial, _first_hit, MAX_MOVE_MM
from .local_inspection import _normals
from .precision_thickness import estimate_thickness, MIN_THRESHOLD_MM, MAX_THRESHOLD_MM

MAX_TRIALS = 4
MAX_COLLISION_PAIRS = 100_000
MAX_CHANGED_FACES = 2000
EPS_MM = 0.0001
LIMITATION = (
    "Checked original sampled chords, topology, bounds, displacement and changed nonincident triangle contacts. "
    "Adjacent-face intersections and pre-existing intersections elsewhere are not certified. "
    "Unsampled thin regions, physical fidelity and printability are not verified. "
    "Paired counts use a 0.0001 mm comparison tolerance. The comparison threshold is not a recommended print setting."
)


def _contact(a, b):
    """Conservative triangle SAT including coplanar in-plane separating axes."""
    ea = np.roll(a, -1, axis=0) - a
    eb = np.roll(b, -1, axis=1) - b
    na = np.cross(ea[0], ea[1])
    nb = np.cross(eb[:, 0], eb[:, 1])
    n = len(b)
    axes = np.concatenate([
        np.broadcast_to(na, (n, 1, 3)), nb[:, None, :],
        np.cross(ea[None, :, None, :], eb[:, None, :, :]).reshape(n, 9, 3),
        np.broadcast_to(np.cross(na, ea), (n, 3, 3)),
        np.cross(nb[:, None, :], eb),
    ], axis=1)
    lengths = np.linalg.norm(axes, axis=2)
    axes = np.divide(axes, lengths[..., None], out=np.zeros_like(axes), where=lengths[..., None] > 1e-16)
    pa = np.einsum("nkd,vd->nkv", axes, a)
    pb = np.einsum("nkd,nvd->nkv", axes, b)
    separated = (pa.max(axis=-1) < pb.min(axis=-1) - 1e-9) | (pb.max(axis=-1) < pa.min(axis=-1) - 1e-9)
    return ~separated.any(axis=1)


def screen_contacts(original, candidate, faces):
    """Return checked pair count or refuse; exact position weld for seam adjacency."""
    _, inverse = np.unique(original, axis=0, return_inverse=True)
    welded = inverse.reshape(-1)[faces]
    triangles = candidate[faces]
    lo, hi = triangles.min(axis=1), triangles.max(axis=1)
    changed = np.flatnonzero(np.any(candidate[faces] != original[faces], axis=(1, 2)))
    if len(changed) > MAX_CHANGED_FACES:
        raise ValueError("The adjustment affects too many triangles for a bounded contact screen.")
    seen = 0
    for i in changed:
        mask = np.all((hi >= lo[i] - 1e-9) & (lo <= hi[i] + 1e-9), axis=1)
        mask &= ~np.isin(welded, welded[i]).any(axis=1)
        ids = np.flatnonzero(mask)
        seen += len(ids)
        if seen > MAX_COLLISION_PAIRS:
            raise ValueError("The changed-region intersection screen exceeded its safe work limit.")
        if len(ids) and _contact(triangles[i], triangles[ids]).any():
            raise ValueError("A changed triangle may contact a nonincident triangle. Repair refused.")
    return seen


def plan_repair(loaded, summary, threshold_mm, sample_index=None):
    if not np.isfinite(threshold_mm) or not MIN_THRESHOLD_MM <= threshold_mm <= MAX_THRESHOLD_MM:
        raise ValueError("Choose a comparison threshold from 0.1–100 mm.")
    if loaded.geometry_count != 1 or not loaded.materials_preserved:
        raise ValueError("Saving requires a single mesh primitive so appearance can be preserved.")
    v = np.asarray(loaded.mesh.vertices, dtype=np.float64)
    f = np.asarray(loaded.mesh.faces, dtype=np.int64)
    points, faces = [], []
    before = estimate_thickness(v, f, summary, sample_points=points, sample_faces=faces)
    if before["status"] != "sampled":
        raise ValueError(before["reason"])
    ranked = sorted((i for i, (_, _, mm) in enumerate(points) if mm < threshold_mm), key=lambda i: (points[i][2], i))
    total_ranked = len(ranked)
    if sample_index is not None:
        if sample_index not in ranked:
            raise ValueError("The selected sample is no longer below the threshold.")
        ranked = [sample_index]
    requested = ranked[:MAX_TRIALS]
    candidate = v.copy()
    touched = np.zeros(len(f), dtype=bool)
    accepted, skipped = [], []
    for i in requested:
        p, n, mm = points[i]
        metrics, scene = thickening_trial(v, f, p, n, faces[i], mm, threshold_mm)
        if scene is None:
            skipped.append({"sample_index": i, "reason": metrics["reason"]})
            continue
        trial = np.asarray(next(iter(scene.geometry.values())).vertices)
        moved = np.any(trial != v, axis=1)
        affected = np.any(moved[f], axis=1)
        if np.any(touched & affected):
            skipped.append({"sample_index": i, "reason": "Overlapping local neighborhoods; inspect separately."})
            continue
        candidate[moved] = trial[moved]
        touched |= affected
        accepted.append(i)
    if not accepted:
        raise ValueError("No supported local adjustment was found. " + (skipped[0]["reason"] if skipped else "No sampled point is below the threshold."))
    # Use the actual float32 coordinates representable in a GLB; do not approve an unexportable double-precision trial.
    candidate = candidate.astype(np.float32).astype(np.float64)
    original = v.astype(np.float32).astype(np.float64)
    moved = np.any(candidate != original, axis=1)
    if not moved.any():
        raise ValueError("Adjustment disappears at GLB precision.")
    displacement = np.linalg.norm(candidate - original, axis=1) * 1000.
    if displacement.max() > MAX_MOVE_MM + EPS_MM or not np.allclose(candidate.min(axis=0), original.min(axis=0), rtol=0, atol=1e-10) or not np.allclose(candidate.max(axis=0), original.max(axis=0), rtol=0, atol=1e-10):
        raise ValueError("Repair would exceed displacement limits or alter calibrated bounds.")
    cross, area = _normals(original, f)
    nc, na = _normals(candidate, f)
    if np.any(na < .5 * area) or np.any(np.einsum("ij,ij->i", cross, nc) < .95 * area * na):
        raise ValueError("Repair would distort or invert a triangle.")
    clean = loaded.mesh.copy()
    clean.vertices = candidate
    check = ga.analyze_mesh(ga.LoadedMesh(clean, loaded.sha256, 1, True), "calibrated", 1000.)["summary"]
    integ = check["integrity"]
    if check["component_count"] != 1 or not integ["watertight"] or not integ["winding_consistent"] or integ["degenerate_faces"] or integ["nonmanifold_edges"] or integ["boundary_edges"]:
        raise ValueError("Repair would introduce a topology defect.")
    pairs = screen_contacts(original, candidate, f)
    # Track the same original barycentric points/directions, not new area-weighted samples.
    rows = []
    for i, (point, normal, mm) in enumerate(points):
        fi = faces[i]
        ids = f[fi]
        tri = v[ids]
        ab = np.linalg.lstsq((tri[1:] - tri[0]).T, point - tri[0], rcond=None)[0]
        start = np.array([1-ab.sum(), *ab]) @ candidate[ids]
        hit = _first_hit(candidate, f, start, -normal, fi)
        if hit is None:
            raise ValueError("A previously valid sample could not be rechecked. Repair refused.")
        after = float(hit[0])
        if after < mm - EPS_MM or (mm >= threshold_mm and after < threshold_mm - EPS_MM):
            raise ValueError("A previously measured chord would become thinner. Repair refused.")
        rows.append({"sample_index": i, "before_mm": mm, "after_mm": after})
    if any(rows[i]["after_mm"] - rows[i]["before_mm"] < .001 for i in accepted):
        raise ValueError("An adjusted sample did not retain a measurable improvement.")
    report = {
        "threshold_mm": threshold_mm, "valid_samples": len(rows), "attempted": len(requested),
        "total_below_before": sum(r["before_mm"] < threshold_mm - EPS_MM for r in rows),
        "total_below_after": sum(r["after_mm"] < threshold_mm - EPS_MM for r in rows),
        "minimum_before_mm": min(r["before_mm"] for r in rows),
        "minimum_after_mm": min(r["after_mm"] for r in rows),
        "adjusted": [rows[i] for i in accepted], "skipped": skipped,
        "unattempted": total_ranked - len(requested), "maximum_movement_mm": float(displacement.max()),
        "moved_vertices": int(len(np.unique(original[moved], axis=0))), "contact_pairs_checked": pairs,
        "watertight": True, "bounds_preserved": True, "limitation": LIMITATION,
    }
    # The diagnostic scene uses a copy; saving uses clean, including original UVs/material.
    marker = trimesh.Trimesh(vertices=candidate.copy(), faces=f.copy(), process=False)
    marker.visual.face_colors = np.where(np.any(moved[f], axis=1)[:, None], [54,194,212,255], [155,165,182,255])
    return report, clean, trimesh.Scene(marker)


def repair_fingerprint(project_id, revision_id, source_sha, metadata, threshold, sample_index, mesh):
    digest = hashlib.sha256()
    digest.update(json.dumps(["repair-v1", project_id, revision_id, source_sha, repr(metadata), threshold, sample_index], separators=(",", ":")).encode())
    digest.update(np.asarray(mesh.vertices, dtype="<f4").tobytes())
    digest.update(np.asarray(mesh.faces, dtype="<i8").tobytes())
    return digest.hexdigest()
