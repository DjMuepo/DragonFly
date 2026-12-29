"""Bounded one-sided chord adjustment trial on a disposable mesh.

A paired measurement uses the original sample ray direction and a fixed
opposing surface. This is not a minimum-wall-thickness repair or certification.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

from .local_inspection import _normals
from .precision_thickness import MIN_OPPOSITE_COSINE, MIN_THRESHOLD_MM, MAX_THRESHOLD_MM

RADIUS_MM = 5.0
MAX_MOVE_MM = 0.5
MAX_PATCH_SHARE = 0.05
LIMITATION = (
    "Experimental one-sided adjustment, measured along the original ray direction. "
    "Only this chord is rechecked; neighboring thin areas, self-intersections, "
    "dimensional fidelity and printability are not verified. No saved model is changed."
)


def _first_hit(v, f, point, direction, origin_face):
    """Return the first reliably opposed hit and its tied triangle indices."""
    lo = v.min(axis=0)
    span = float(np.max(np.ptp(v, axis=0)))
    tri = ((v - lo) / span)[f]
    a = tri[:, 0]
    e1, e2 = tri[:, 1] - a, tri[:, 2] - a
    cross = np.cross(e1, e2)
    areas = np.linalg.norm(cross, axis=1)
    signed = float(np.einsum("ij,ij->i", a, cross).sum())
    if np.any(areas <= 1e-14) or abs(signed) <= 1e-12:
        return None
    p = np.cross(direction, e2)
    det = np.einsum("ij,ij->i", e1, p)
    valid = np.abs(det) > 1e-14
    inv = np.divide(1., det, out=np.zeros_like(det), where=valid)
    d = (point - lo) / span - a
    u = np.einsum("ij,ij->i", d, p) * inv
    q = np.cross(d, e1)
    w = np.einsum("j,ij->i", direction, q) * inv
    t = np.einsum("ij,ij->i", e2, q) * inv
    eps = 1e-8
    valid &= (u >= -eps) & (w >= -eps) & (u + w <= 1 + eps) & (t > eps)
    valid[origin_face] = False
    if not valid.any():
        return None
    nearest = float(t[valid].min())
    tied = np.flatnonzero(valid & (np.abs(t - nearest) <= eps))
    normals = cross[tied] / areas[tied, None] * np.sign(signed)
    if np.any(normals @ direction < MIN_OPPOSITE_COSINE):
        return None
    return nearest * span * 1000., tied


def thickening_trial(vertices, faces, point, normal, face_index, thickness_mm, target_mm):
    """Compare a fixed-direction chord before/after a small outward movement."""
    def refused(reason):
        return {"status": "not_available", "reason": reason, "target_mm": target_mm,
                "limitation": LIMITATION}, None

    if not (np.isfinite(target_mm) and MIN_THRESHOLD_MM <= target_mm <= MAX_THRESHOLD_MM
            and np.isfinite(thickness_mm) and 0 < thickness_mm < target_mm):
        return refused("Choose a target greater than the selected reading (0.1–100 mm).")
    vertices = np.asarray(vertices, dtype=np.float64)
    faces = np.asarray(faces, dtype=np.int64)
    point, normal = np.asarray(point), np.asarray(normal)
    if not (np.isfinite(vertices).all() and np.isfinite(point).all() and
            np.isfinite(normal).all() and abs(np.linalg.norm(normal)-1) < 1e-6):
        return refused("Invalid sample geometry.")
    v, inverse = np.unique(vertices, axis=0, return_inverse=True)
    inverse = inverse.reshape(-1)
    f = inverse[faces]
    edges = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), axis=1)
    edges, edge_ids, counts = np.unique(edges, axis=0, return_inverse=True, return_counts=True)
    edge_ids = edge_ids.reshape(-1)
    cross, area = _normals(v, f)
    if np.any(counts != 2) or np.any(area <= 1e-20) or np.any(edges[:, 0] == edges[:, 1]):
        return refused("Preview needs an exactly closed, non-degenerate edge mesh.")
    mesh = trimesh.Trimesh(vertices=v, faces=f, process=False)
    if not mesh.is_winding_consistent or abs(mesh.volume) < 1e-18:
        return refused("Preview needs consistent winding and enclosed volume.")
    normals = cross / area[:, None] * np.sign(mesh.volume)
    if normals[face_index] @ normal < .999999:
        return refused("The sample normal no longer matches the selected triangle.")
    original_hit = _first_hit(v, f, point, -normal, face_index)
    if original_hit is None or abs(original_hit[0] - thickness_mm) > 0.0001:
        return refused("The original chord could not be reproduced.")
    before, hit_faces = original_hit
    seeds = f[face_index]
    tri = v[seeds]
    # Keep the same barycentric start point on the displaced start triangle.
    ab = np.linalg.lstsq((tri[1:] - tri[0]).T, point - tri[0], rcond=None)[0]
    bary = np.array([1 - ab.sum(), *ab])
    if np.any(bary < -1e-8) or np.linalg.norm(bary @ tri - point) > 1e-10:
        return refused("The start point could not be located on the selected face.")
    face_pairs = np.tile(np.arange(len(f)), 3)[np.argsort(edge_ids, kind="stable")].reshape(-1, 2)
    sharp = np.einsum("ij,ij->i", normals[face_pairs[:, 0]], normals[face_pairs[:, 1]]) < 0.8
    locked = np.zeros(len(v), dtype=bool)
    locked[edges[sharp].ravel()] = True
    lo, hi = v.min(axis=0), v.max(axis=0)
    locked |= np.any((v <= lo + 1e-10) | (v >= hi - 1e-10), axis=1)
    locked[f[hit_faces].ravel()] = True
    # Every incident face must face sufficiently toward the selected side.
    locked[f[(normals @ normal) < .8].ravel()] = True
    a, b = edges.T
    weights = np.linalg.norm(v[a] - v[b], axis=1)
    graph = coo_matrix((np.r_[weights, weights], (np.r_[a, b], np.r_[b, a])),
                       shape=(len(v), len(v))).tocsr()
    radius = RADIUS_MM / 1000.
    dist = dijkstra(graph, directed=False, indices=seeds, limit=radius)
    dist = np.min(dist + np.linalg.norm(v[seeds] - point, axis=1)[:, None], axis=0)
    patch = (dist < radius) & ~locked
    if not patch.any() or patch.sum() > max(1, int(MAX_PATCH_SHARE * len(v))):
        return refused("No small movable patch here. Sharp edges, bounds and the opposing surface are protected.")
    falloff = np.maximum(0., 1 - dist / radius)**2
    falloff[~patch] = 0
    support = float(bary @ falloff[seeds])
    if support <= 1e-6:
        return refused("The selected face is protected or too coarse for this local adjustment.")
    cap = min(MAX_MOVE_MM, thickness_mm * .25) / 1000.
    amount = falloff * min(cap / falloff.max(), (target_mm - before) / 1000. / support)
    moved = amount > 1e-9
    amount[~moved] = 0
    candidate = v + amount[:, None] * normal
    new_cross, new_area = _normals(candidate, f)
    if (not moved.any() or not np.isfinite(candidate).all() or np.any(new_area < area * .5)
            or np.any(np.einsum("ij,ij->i", cross, new_cross) < .95 * area * new_area)
            or not np.allclose(candidate.min(axis=0), lo, rtol=0, atol=1e-10)
            or not np.allclose(candidate.max(axis=0), hi, rtol=0, atol=1e-10)):
        return refused("The trial would distort a triangle or alter overall bounds.")
    start = bary @ candidate[seeds]
    paired = _first_hit(candidate, f, start, -normal, face_index)
    if paired is None:
        return refused("The trial did not retain a reliably opposing hit.")
    after, new_hit_faces = paired
    end_before = point - normal * before / 1000.
    end_after = start - normal * after / 1000.
    if (not np.intersect1d(hit_faces, new_hit_faces).size
            or np.linalg.norm(end_before - end_after) > 1e-7
            or after - before < 0.001 or after > target_mm + .0001):
        return refused("The original opposing hit or a measurable chord improvement could not be verified.")
    body = trimesh.Trimesh(vertices=candidate[inverse], faces=faces.copy(), process=False)
    body.visual.face_colors = np.where(np.any(moved[f], axis=1)[:, None],
        np.array([54, 194, 212, 255]), np.array([155, 165, 182, 255]))
    return {
        "status": "preview", "reason": None, "target_mm": target_mm,
        "chord_before_mm": before, "chord_after_mm": after,
        "target_met": after >= target_mm - .0001, "radius_mm": RADIUS_MM,
        "moved_vertices": int(moved.sum()), "max_displacement_mm": float(amount.max() * 1000.),
        "limitation": LIMITATION,
    }, trimesh.Scene(body)
