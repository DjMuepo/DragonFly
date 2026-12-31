"""Bounded, touch-selected mesh edits in calibrated GLB coordinates (metres).

No provider calls. No topology changes. A preview is not a print certification.
"""
from __future__ import annotations

import hashlib
import json
import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

from . import geometry_analysis as ga
from .geometry_repair import screen_contacts, EPS_MM
from .local_inspection import _normals
from .local_thickening import _first_hit, thickening_trial
from .precision_thickness import estimate_thickness

LIMITATION = (
    "Checked paired sampled chords, the selected chord, mesh topology and changed nonincident contacts. "
    "Unsampled thin regions, adjacent-face intersections, original fidelity and printability are not certified. "
    "This edits only a connected local patch; it does not identify an entire rim, base or feature automatically."
)
OPS = {"smooth", "reduce_bump", "push_out", "push_in", "thicken"}
MAX_MOVE_MM = 0.5


def _bary(tri, point):
    ab = np.linalg.lstsq((tri[1:] - tri[0]).T, point - tri[0], rcond=None)[0]
    return np.array([1 - ab.sum(), *ab])


def plan_region(loaded, summary, spec):
    op, radius_mm, amount_mm, floor_mm = (spec[k] for k in ("operation", "radius_mm", "amount_mm", "minimum_mm"))
    point = np.asarray(spec["point"], dtype=float)
    normal_hint = np.asarray(spec["normal"], dtype=float)
    if (op not in OPS or not np.isfinite([radius_mm, amount_mm, floor_mm]).all()
            or not 3 <= radius_mm <= 10 or not 0.05 <= amount_mm <= MAX_MOVE_MM or not .1 <= floor_mm <= 100
            or point.shape != (3,) or normal_hint.shape != (3,) or not np.isfinite(point).all()
            or not np.isfinite(normal_hint).all() or not .9 <= np.linalg.norm(normal_hint) <= 1.1):
        raise ValueError("Invalid local edit parameters.")
    if op == "thicken" and radius_mm != 5:
        raise ValueError("Selected chord thickening uses a fixed 5 mm neighborhood.")
    if loaded.geometry_count != 1 or not loaded.materials_preserved:
        raise ValueError("Local edits require one mesh primitive to preserve appearance.")
    original = np.asarray(loaded.mesh.vertices, dtype=np.float32).astype(float)
    faces = np.asarray(loaded.mesh.faces, dtype=np.int64)
    points, sample_faces = [], []
    before = estimate_thickness(original, faces, summary, sample_points=points, sample_faces=sample_faces)
    if before["status"] != "sampled":
        raise ValueError(before["reason"])
    v, inverse = np.unique(original, axis=0, return_inverse=True)
    inverse = inverse.reshape(-1)
    f = inverse[faces]
    cross, area = _normals(v, f)
    mesh = trimesh.Trimesh(vertices=v, faces=f, process=False)
    if not mesh.is_watertight or not mesh.is_winding_consistent or abs(mesh.volume) < 1e-18 or np.any(area <= 1e-20):
        raise ValueError("Local edit needs an exactly closed, consistently wound surface.")
    normals = cross / area[:, None] * np.sign(mesh.volume)
    # Only accept an actual picked surface point; never silently snap across a wall.
    tri = v[f]
    near = trimesh.triangles.closest_point(tri, np.broadcast_to(point, (len(tri), 3)))
    distances = np.linalg.norm(near - point, axis=1)
    min_dist = float(distances.min())
    if min_dist > 0.0001:
        raise ValueError("Tap did not match the saved mesh surface. Reopen the model and tap again.")
    aligned = (distances <= min_dist + 1e-7) & ((normals @ (normal_hint / np.linalg.norm(normal_hint))) >= .5)
    if not aligned.any():
        raise ValueError("The selected surface direction did not match. Tap a visible face again.")
    fi = int(np.argmin(np.where(aligned, distances, np.inf)))
    p, n = near[fi], normals[fi]
    hit = _first_hit(v, f, p, -n, fi)
    if hit is None:
        raise ValueError("No reliable opposing surface at this tap. Select another location.")
    selected_before, hit_faces = hit
    roughness_before = roughness_after = None
    if op == "thicken":
        metrics, scene = thickening_trial(original, faces, p, n, fi, selected_before, selected_before + amount_mm)
        if scene is None:
            raise ValueError(metrics["reason"])
        candidate = np.asarray(next(iter(scene.geometry.values())).vertices)
    else:
        edges = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), axis=1)
        edges, edge_ids, counts = np.unique(edges, axis=0, return_inverse=True, return_counts=True)
        if np.any(counts != 2):
            raise ValueError("Local edit needs exactly two faces on each welded edge.")
        pairs = np.tile(np.arange(len(f)), 3)[np.argsort(edge_ids.reshape(-1), kind="stable")].reshape(-1, 2)
        sharp = np.einsum("ij,ij->i", normals[pairs[:, 0]], normals[pairs[:, 1]]) < .8
        locked = np.zeros(len(v), dtype=bool)
        locked[edges[sharp].ravel()] = True
        locked[f[hit_faces].ravel()] = True
        locked[f[(normals @ n) < .5].ravel()] = True
        # Keep dimensional extrema for smoothing/bump reduction, but permit explicitly requested push/pull.
        if op in ("smooth", "reduce_bump"):
            locked |= np.any((v <= v.min(axis=0) + 1e-10) | (v >= v.max(axis=0) - 1e-10), axis=1)
        a, b = edges.T
        rows, cols = np.r_[a, b], np.r_[b, a]
        length = np.linalg.norm(v[a] - v[b], axis=1)
        graph = coo_matrix((np.r_[length, length], (rows, cols)), shape=(len(v), len(v))).tocsr()
        seeds = f[fi]
        radius = radius_mm / 1000.
        dist = dijkstra(graph, directed=False, indices=seeds, limit=radius)
        dist = np.min(dist + np.linalg.norm(v[seeds] - p, axis=1)[:, None], axis=0)
        patch = (dist < radius) & ~locked
        if not patch.any() or patch.sum() > max(1, int(.05 * len(v))):
            raise ValueError("No small movable region here. Try a different point or smaller radius.")
        falloff = np.maximum(0, 1 - dist / radius)**2
        falloff[~patch] = 0
        degree = np.bincount(rows, minlength=len(v))
        def residual(pos):
            c, _ = _normals(pos, f)
            vn = np.zeros_like(pos)
            for j in range(3):
                np.add.at(vn, f[:, j], c * np.sign(mesh.volume))
            vn /= np.maximum(np.linalg.norm(vn, axis=1)[:, None], 1e-30)
            sums = np.zeros_like(pos)
            np.add.at(sums, rows, pos[cols])
            return np.einsum("ij,ij->i", sums / np.maximum(1, degree[:, None]) - pos, vn), vn
        r, vn = residual(v)
        cap = min(amount_mm, selected_before * .15) / 1000.
        if op in ("smooth", "reduce_bump"):
            direction = r if op == "smooth" else np.minimum(r, 0)
            move = np.clip(direction * .5 * falloff, -cap, cap)
        else:
            move = falloff * (cap if op == "push_out" else -cap)
        result = v + vn * move[:, None]
        if op in ("smooth", "reduce_bump"):
            rr, _ = residual(result)
            measure = np.abs if op == "smooth" else lambda x: np.maximum(-x, 0)
            roughness_before = float(measure(r[patch]).mean() * 1000.)
            roughness_after = float(measure(rr[patch]).mean() * 1000.)
            if roughness_before <= 1e-6 or roughness_after >= .99 * roughness_before:
                raise ValueError("No measurable local roughness improvement. Select a rougher area.")
        candidate = result[inverse]
    candidate = candidate.astype(np.float32).astype(float)
    moved = np.any(candidate != original, axis=1)
    displacement = np.linalg.norm(candidate - original, axis=1) * 1000.
    if not moved.any() or displacement.max() > (MAX_MOVE_MM if op == "thicken" else amount_mm) + EPS_MM:
        raise ValueError("No valid movement within the requested displacement limit.")
    bounds_preserved = bool(np.allclose(candidate.min(axis=0), original.min(axis=0), rtol=0, atol=1e-10) and np.allclose(candidate.max(axis=0), original.max(axis=0), rtol=0, atol=1e-10))
    if op in ("smooth", "reduce_bump", "thicken") and not bounds_preserved:
        raise ValueError("This edit would alter protected bounds.")
    c, a = _normals(original, faces)
    nc, na = _normals(candidate, faces)
    if np.any(na < .5 * a) or np.any(np.einsum("ij,ij->i", c, nc) < .95 * a * na):
        raise ValueError("The edit would distort or invert a triangle.")
    clean = loaded.mesh.copy()
    clean.vertices = candidate
    check = ga.analyze_mesh(ga.LoadedMesh(clean, loaded.sha256, 1, True), "calibrated", 1000.)["summary"]
    integ = check["integrity"]
    if check["component_count"] != 1 or not integ["watertight"] or not integ["winding_consistent"] or integ["degenerate_faces"] or integ["nonmanifold_edges"] or integ["boundary_edges"]:
        raise ValueError("The edit would introduce a topology defect.")
    checked_pairs = screen_contacts(original, candidate, faces)
    def paired(point, normal, mm, face):
        ids = faces[face]
        start = _bary(original[ids], point) @ candidate[ids]
        h = _first_hit(candidate, faces, start, -normal, face)
        if h is None:
            raise ValueError("A previously valid chord could not be rechecked.")
        after = float(h[0])
        # Never introduce a new below-floor reading or worsen an existing one.
        if after < min(mm, floor_mm) - EPS_MM:
            raise ValueError("A measured chord would fall below the protection threshold or worsen an already thin reading.")
        return after
    selected_after = paired(p, n, selected_before, fi)
    if op == "thicken" and selected_after <= selected_before + .001:
        raise ValueError("The selected chord did not retain a measurable increase.")
    after = [paired(p0, n0, mm, face) for (p0, n0, mm), face in zip(points, sample_faces)]
    report = {
        "operation": op, "radius_mm": radius_mm, "amount_mm": amount_mm, "minimum_mm": floor_mm,
        "moved_vertices": int(len(np.unique(original[moved], axis=0))),
        "maximum_movement_mm": float(displacement.max()), "bounds_preserved": bounds_preserved,
        "bounds_before_mm": (np.ptp(original, axis=0)*1000.).tolist(),
        "bounds_after_mm": (np.ptp(candidate, axis=0)*1000.).tolist(),
        "selected_before_mm": selected_before, "selected_after_mm": selected_after,
        "sampled_before_mm": min(x[2] for x in points), "sampled_after_mm": min(after),
        "valid_samples": len(after), "contact_pairs_checked": checked_pairs,
        "roughness_before_mm": roughness_before, "roughness_after_mm": roughness_after,
        "watertight": True, "limitation": LIMITATION,
    }
    diagnostic = trimesh.Trimesh(vertices=candidate.copy(), faces=faces.copy(), process=False)
    diagnostic.visual.face_colors = np.where(np.any(moved[faces], axis=1)[:, None], [54,194,212,255], [155,165,182,255])
    return report, clean, trimesh.Scene(diagnostic)


def region_fingerprint(project_id, revision_id, source_sha, metadata, spec, mesh):
    digest = hashlib.sha256(json.dumps(["region-v1", project_id, revision_id, source_sha, repr(metadata), spec], sort_keys=True, separators=(",", ":")).encode())
    digest.update(np.asarray(mesh.vertices, dtype="<f4").tobytes())
    digest.update(np.asarray(mesh.faces, dtype="<i8").tobytes())
    return digest.hexdigest()
