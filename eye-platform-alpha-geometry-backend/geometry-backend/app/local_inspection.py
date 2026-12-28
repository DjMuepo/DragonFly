"""Revision-scoped read-only sample inspection and bounded smoothing trials.

Neither diagnostic is a repair of the measured wall or an exportable revision.
No self-intersection/printability claim is made. All candidates are disposable.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

from .precision_thickness import estimate_thickness

RADIUS_MM = 5.0
MAX_MOVE_MM = 0.2
MAX_PATCH_SHARE = 0.05
LIMITATION = (
    "Experimental surface smoothing only. It does not target wall thickness or "
    "verify self-intersections, fidelity or printability. No saved model is changed."
)


def selected_sample(vertices, faces, summary, sample_index):
    points, origin_faces = [], []
    result = estimate_thickness(vertices, faces, summary, sample_points=points, sample_faces=origin_faces)
    if result["status"] != "sampled":
        raise ValueError(result["reason"])
    if not 0 <= sample_index < len(points):
        raise ValueError("The selected sample is unavailable. Measure this revision again.")
    point, normal, distance_mm = points[sample_index]
    return point, normal, distance_mm, origin_faces[sample_index]


def inspection_scene(vertices, faces, point, normal, distance_mm, *, detail=False):
    """Actual chord endpoints in context, or an isolated, reoriented detail.

    The detail preserves the measured length in metres and omits the body so
    the interior chord cannot be hidden by the surface. Glyph widths are illustrative.
    """
    scene = trimesh.Scene()
    if detail:
        length = distance_mm / 1000.0
        if not np.isfinite(length) or length <= 0:
            raise ValueError("Invalid diagnostic chord length.")
        point = np.array([-length / 2, 0., 0.])
        end = np.array([length / 2, 0., 0.])
        radius = length * 0.10
    else:
        body = trimesh.Trimesh(vertices=np.array(vertices, copy=True), faces=np.array(faces, copy=True), process=False)
        body.visual = trimesh.visual.TextureVisuals(material=trimesh.visual.material.PBRMaterial(
            baseColorFactor=[160, 173, 195, 100], alphaMode="BLEND", doubleSided=True,
            metallicFactor=0, roughnessFactor=1))
        scene.add_geometry(body, node_name="Trace context", geom_name="Trace context")
        end = point - normal * distance_mm / 1000.0
        radius = float(np.max(np.ptp(vertices, axis=0))) * 0.008
        chord_radius = radius * 0.28
    for name, at, color in (
        ("Sample start", point, [255, 50, 70, 255]),
        ("Opposite hit", end, [65, 215, 255, 255]),
    ):
        marker = trimesh.creation.icosphere(subdivisions=1, radius=radius)
        marker.apply_translation(at)
        marker.visual.face_colors = color
        scene.add_geometry(marker, node_name=name, geom_name=name)
    if detail:
        # Construct at unit scale before scaling to metres. Trimesh's cylinder
        # factory can discard tiny cap/side triangles at physical scale.
        chord = trimesh.creation.cylinder(radius=0.045, segment=[[-0.5, 0, 0], [0.5, 0, 0]], sections=12)
        chord.apply_scale(length)
    else:
        chord = trimesh.creation.cylinder(radius=chord_radius, segment=[point, end], sections=12)
    chord.visual.face_colors = [255, 199, 70, 255]
    scene.add_geometry(chord, node_name="Sample chord", geom_name="Sample chord")
    return scene


def _normals(vertices, faces):
    tri = vertices[faces]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    area = np.linalg.norm(cross, axis=1)
    return cross, area


def smoothing_trial(vertices, faces, point, face_index, thickness_mm):
    """Return metrics and a disposable neutral candidate, or an explicit refusal.

    Use only the exact-welded, connected edge neighborhood of the accepted
    start triangle. Preserve sharp edges, bounds and all vertices outside the
    local patch. A single low-strength step is capped in physical units.
    """
    def refused(reason):
        return {"status": "not_available", "reason": reason, "limitation": LIMITATION}, None

    vertices = np.asarray(vertices, dtype=np.float64)
    faces = np.asarray(faces, dtype=np.int64)
    if not (np.isfinite(vertices).all() and np.isfinite(thickness_mm) and thickness_mm > 0):
        return refused("Invalid sample geometry.")
    # Exact positional welding only: refuse uncertain seams, never bridge gaps.
    v, inverse = np.unique(vertices, axis=0, return_inverse=True)
    inverse = inverse.reshape(-1)
    f = inverse[faces]
    edges = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), axis=1)
    edges, edge_ids, counts = np.unique(edges, axis=0, return_inverse=True, return_counts=True)
    edge_ids = edge_ids.reshape(-1)
    cross, area = _normals(v, f)
    if np.any(counts != 2) or np.any(area <= 1e-20) or np.any(edges[:, 0] == edges[:, 1]):
        return refused("Preview needs an exactly closed, non-degenerate edge mesh.")
    normals = cross / area[:, None]
    face_pairs = np.tile(np.arange(len(f)), 3)[np.argsort(edge_ids, kind="stable")].reshape(-1, 2)
    sharp = np.einsum("ij,ij->i", normals[face_pairs[:, 0]], normals[face_pairs[:, 1]]) < 0.8
    locked = np.zeros(len(v), dtype=bool)
    locked[edges[sharp].ravel()] = True
    # Keep extrema fixed and reject any candidate expanding the bounding box.
    lo, hi = v.min(axis=0), v.max(axis=0)
    locked |= np.any((v <= lo + 1e-10) | (v >= hi - 1e-10), axis=1)
    a, b = edges.T
    weights = np.linalg.norm(v[a] - v[b], axis=1)
    rows, cols = np.r_[a, b], np.r_[b, a]
    graph = coo_matrix((np.r_[weights, weights], (rows, cols)), shape=(len(v), len(v))).tocsr()
    seeds = f[face_index]
    radius = RADIUS_MM / 1000.0
    dist = dijkstra(graph, directed=False, indices=seeds, limit=radius)
    dist = np.min(dist + np.linalg.norm(v[seeds] - point, axis=1)[:, None], axis=0)
    patch = (dist < radius) & ~locked
    if not patch.any() or patch.sum() > max(1, int(MAX_PATCH_SHARE * len(v))):
        return refused("No small, movable surface patch here. Sharp edges, bounds and large regions are protected.")
    degree = np.bincount(rows, minlength=len(v))
    def residual(positions):
        face_cross, _ = _normals(positions, f)
        vertex_normal = np.zeros_like(positions)
        for i in range(3):
            np.add.at(vertex_normal, f[:, i], face_cross)
        lengths = np.linalg.norm(vertex_normal, axis=1)
        vertex_normal /= np.maximum(lengths[:, None], 1e-30)
        sums = np.zeros_like(positions)
        np.add.at(sums, rows, positions[cols])
        lap = sums / np.maximum(degree[:, None], 1) - positions
        normal_residual = np.einsum("ij,ij->i", lap, vertex_normal)
        return normal_residual, vertex_normal

    before, vertex_normal = residual(v)
    amount = before * 0.25 * np.maximum(0, 1 - dist / radius)
    max_move = min(MAX_MOVE_MM, 0.05 * thickness_mm) / 1000.0
    amount = np.clip(amount, -max_move, max_move)
    amount[~patch] = 0
    moved = np.abs(amount) > 1e-9
    amount[~moved] = 0
    if not moved.any():
        return refused("No measurable local smoothing change proposed at this sample.")
    candidate = v + vertex_normal * amount[:, None]
    changed_cross, changed_area = _normals(candidate, f)
    if (not np.isfinite(candidate).all() or np.any(changed_area < area * 0.5)
            or np.any(np.einsum("ij,ij->i", cross, changed_cross) < 0.95 * area * changed_area)
            or not np.allclose(candidate.min(axis=0), lo, rtol=0, atol=1e-10)
            or not np.allclose(candidate.max(axis=0), hi, rtol=0, atol=1e-10)):
        return refused("The trial would distort a triangle or change overall bounds.")
    after, _ = residual(candidate)
    before_mm = float(np.mean(np.abs(before[patch])) * 1000)
    after_mm = float(np.mean(np.abs(after[patch])) * 1000)
    if after_mm >= before_mm * 0.99:
        return refused("The local roughness proxy did not improve enough; no candidate shown.")
    # Map displacements back onto the exact original vertex layout. The preview
    # is neutral colored; originals, topology and revision history are untouched.
    preview_vertices = candidate[inverse]
    body = trimesh.Trimesh(vertices=preview_vertices, faces=faces.copy(), process=False)
    body.visual.face_colors = np.where(np.any(moved[f], axis=1)[:, None],
        np.array([54, 194, 212, 255]), np.array([155, 165, 182, 255]))
    return {
        "status": "preview", "reason": None, "radius_mm": RADIUS_MM,
        "moved_vertices": int(moved.sum()),
        "max_displacement_mm": float(np.max(np.abs(amount)) * 1000),
        "roughness_before_mm": before_mm, "roughness_after_mm": after_mm,
        "limitation": LIMITATION,
    }, trimesh.Scene(body)
