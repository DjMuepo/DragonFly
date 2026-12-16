"""Deterministic mesh geometry analysis: connected components, integrity checks and cleanup recommendations.

Everything here is measured from mesh topology/geometry. Nothing is a learned or fabricated confidence score,
and no wall-thickness, dimensional-fidelity or printability claim is made.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import trimesh

try:  # scipy ships with rembg in production; a numpy fallback keeps analysis dependency-light.
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components as _scipy_components
    from scipy.spatial import cKDTree
except ImportError:  # pragma: no cover - exercised only when scipy is absent
    _scipy_components = None
    cKDTree = None

ANALYSIS_VERSION = 1
COMPONENT_ID_RE = re.compile(r"^c_[0-9a-f]{10}$")
MAX_LISTED_COMPONENTS = 100
MAX_RECOMMENDED_IDS = 5000
# A component is only "small" when both its surface share and its extent are small relative to the whole model.
SMALL_AREA_SHARE = 0.02
SMALL_DIAGONAL_SHARE = 0.15
# A small component further than this fraction of the model diagonal from the main body is floating.
FLOATING_GAP_SHARE = 0.01
THIN_RATIO = 0.02
# ~0.7 MB peak RSS per 1k faces measured end-to-end (load + analysis + overlay preview GLB) on top of a ~125 MB
# process baseline; 400k faces keeps a 512 MB instance near ~400 MB with one task at a time (HEAVY semaphore).
MAX_ANALYSIS_FACES = 400_000


class GeometryAnalysisError(ValueError):
    pass


@dataclass
class LoadedMesh:
    mesh: trimesh.Trimesh
    sha256: str
    geometry_count: int
    materials_preserved: bool


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_mesh_preserving(path: Path) -> LoadedMesh:
    """Load without welding/merging so UVs, vertex colours and materials survive face-subset edits."""
    loaded = trimesh.load(path, process=False)
    if isinstance(loaded, trimesh.Scene):
        geometries = [g for g in loaded.geometry.values() if isinstance(g, trimesh.Trimesh)]
        if not geometries:
            raise GeometryAnalysisError("The model contains no triangle geometry.")
        count = len(geometries)
        mesh = loaded.dump()[0] if count == 1 else trimesh.util.concatenate(loaded.dump())
        # Multiple primitives are flattened into one mesh; per-primitive materials cannot be guaranteed.
        preserved = count == 1
    else:
        mesh, count, preserved = loaded, 1, True
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise GeometryAnalysisError("The model contains no triangle faces.")
    if len(mesh.faces) > MAX_ANALYSIS_FACES:
        raise GeometryAnalysisError("The model is too large to analyse safely on this service.")
    return LoadedMesh(mesh, sha256_file(path), count, preserved)


def _unique_rows_inverse(columns: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """Exact row-unique via lexsort: (inverse index per row, counts per unique row).

    Equivalent to ``np.unique(rows, axis=0, return_inverse=True, return_counts=True)`` but without the void-dtype
    copies that made the axis=0 path the memory peak of the analysis on large meshes.
    """
    n = len(columns[0])
    if n == 0:
        return np.zeros(0, dtype=np.int64), np.zeros(0, dtype=np.int64)
    order = np.lexsort(columns[::-1])
    changed = np.zeros(n, dtype=bool)
    changed[0] = True
    for column in columns:
        sorted_column = column[order]
        changed[1:] |= sorted_column[1:] != sorted_column[:-1]
    group = np.cumsum(changed) - 1
    inverse = np.empty(n, dtype=np.int64)
    inverse[order] = group
    counts = np.bincount(group, minlength=int(group[-1]) + 1)
    return inverse, counts


def _weld_indices(vertices: np.ndarray) -> np.ndarray:
    """Map each vertex to a canonical index by position so seams/duplicated vertices don't split components."""
    extent = float(np.max(np.ptp(vertices, axis=0))) if len(vertices) else 0.0
    step = max(extent * 1e-7, 1e-12)
    quantised = np.round(vertices / step).astype(np.int64)
    inverse, _ = _unique_rows_inverse([quantised[:, 0], quantised[:, 1], quantised[:, 2]])
    return inverse


def _label_vertices(vertex_count: int, faces: np.ndarray) -> np.ndarray:
    a = np.concatenate([faces[:, 0], faces[:, 1], faces[:, 2]])
    b = np.concatenate([faces[:, 1], faces[:, 2], faces[:, 0]])
    if _scipy_components is not None:
        graph = coo_matrix((np.ones(len(a), dtype=np.int8), (a, b)), shape=(vertex_count, vertex_count))
        return _scipy_components(graph, directed=False)[1]
    labels = np.arange(vertex_count)
    while True:
        low = np.minimum(labels[a], labels[b])
        updated = labels.copy()
        np.minimum.at(updated, a, low)
        np.minimum.at(updated, b, low)
        updated = updated[updated]
        if np.array_equal(updated, labels):
            break
        labels = updated
    return np.unique(labels, return_inverse=True)[1]


def component_labels(mesh: trimesh.Trimesh) -> tuple[np.ndarray, np.ndarray]:
    """Return (per-face component label, welded face indices)."""
    welded = _weld_indices(np.asarray(mesh.vertices, dtype=np.float64))
    faces = welded[np.asarray(mesh.faces)]
    vertex_labels = _label_vertices(int(welded.max()) + 1, faces)
    return vertex_labels[faces[:, 0]], faces


def _edge_stats(faces: np.ndarray) -> dict:
    directed = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    real = directed[directed[:, 0] != directed[:, 1]]
    if len(real) == 0:
        return {"boundary": 0, "nonmanifold": 0, "inconsistent": 0, "edges": 0}
    inverse, counts = _unique_rows_inverse([np.minimum(real[:, 0], real[:, 1]), np.maximum(real[:, 0], real[:, 1])])
    nonmanifold = int(np.count_nonzero(counts > 2))
    boundary = int(np.count_nonzero(counts == 1))
    # In a consistently wound manifold edge the two faces traverse it in opposite directions.
    forward = (real[:, 0] < real[:, 1]).astype(np.int64) * 2 - 1
    sign_sum = np.bincount(inverse, weights=forward, minlength=len(counts))
    inconsistent = int(np.count_nonzero((counts == 2) & (sign_sum != 0)))
    return {"boundary": boundary, "nonmanifold": nonmanifold, "inconsistent": inconsistent, "edges": int(len(counts))}


def _signed_volume(vertices: np.ndarray, faces: np.ndarray) -> float:
    v0, v1, v2 = vertices[faces[:, 0]], vertices[faces[:, 1]], vertices[faces[:, 2]]
    return float(np.einsum("ij,ij->i", v0, np.cross(v1, v2)).sum() / 6.0)


def _component_id(model_sha256: str, first_face: int, face_count: int) -> str:
    return "c_" + hashlib.sha256(f"{model_sha256}|{first_face}|{face_count}".encode()).hexdigest()[:10]


def _bbox_gap(low_a: np.ndarray, high_a: np.ndarray, low_b: np.ndarray, high_b: np.ndarray) -> float:
    gap = np.maximum(0.0, np.maximum(low_a - high_b, low_b - high_a))
    return float(np.linalg.norm(gap))


def _min_vertex_distance(points: np.ndarray, reference: np.ndarray) -> float | None:
    if cKDTree is None or len(points) == 0 or len(reference) == 0:
        return None
    rng = np.random.default_rng(0)
    if len(points) > 4000:
        points = points[rng.choice(len(points), 4000, replace=False)]
    if len(reference) > 50000:
        reference = reference[rng.choice(len(reference), 50000, replace=False)]
    return float(cKDTree(reference).query(points, k=1)[0].min())


def analyze_mesh(loaded: LoadedMesh, scale_status: str = "unknown", unit_to_mm: float | None = None) -> dict:
    """Analyse topology and components. Keys starting with `_` are internal (see public_analysis)."""
    mesh = loaded.mesh
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    if not np.all(np.isfinite(vertices)):
        raise GeometryAnalysisError("The model contains invalid (non-finite) vertex positions.")
    raw_faces = np.asarray(mesh.faces)
    labels, welded_faces = component_labels(mesh)
    face_areas = np.asarray(mesh.area_faces, dtype=np.float64)
    total_area = float(face_areas.sum())
    all_low, all_high = vertices.min(axis=0), vertices.max(axis=0)
    model_diagonal = float(np.linalg.norm(all_high - all_low)) or 1.0

    collapsed = (welded_faces[:, 0] == welded_faces[:, 1]) | (welded_faces[:, 1] == welded_faces[:, 2]) | (welded_faces[:, 0] == welded_faces[:, 2])
    degenerate_mask = collapsed | (face_areas <= (model_diagonal ** 2) * 1e-14)
    global_edges = _edge_stats(welded_faces)

    order = np.argsort(labels, kind="stable")
    boundaries = np.flatnonzero(np.diff(labels[order])) + 1
    raw = []
    for faces_idx in np.split(order, boundaries):
        faces_idx = np.sort(faces_idx)
        comp_faces = welded_faces[faces_idx]
        points = vertices[np.unique(raw_faces[faces_idx])]
        edges = _edge_stats(comp_faces)
        closed = edges["boundary"] == 0 and edges["nonmanifold"] == 0 and edges["inconsistent"] == 0
        raw.append({
            "faces_idx": faces_idx, "first_face": int(faces_idx[0]), "face_count": int(len(faces_idx)),
            "vertex_count": int(len(np.unique(comp_faces))), "low": points.min(axis=0), "high": points.max(axis=0),
            "area": float(face_areas[faces_idx].sum()), "edges": edges, "closed": closed,
            "degenerate": int(degenerate_mask[faces_idx].sum()), "points": points,
            "volume": abs(_signed_volume(vertices, raw_faces[faces_idx])) if closed else None,
        })

    raw.sort(key=lambda c: (-round(c["area"], 12), c["first_face"]))
    main = raw[0]
    components = []
    face_component_index = np.zeros(len(raw_faces), dtype=np.int64)
    for index, comp in enumerate(raw):
        face_component_index[comp["faces_idx"]] = index
        extents = comp["high"] - comp["low"]
        diag = float(np.linalg.norm(extents))
        area_share = comp["area"] / total_area if total_area > 0 else 0.0
        diag_share = diag / model_diagonal
        is_main = index == 0
        gap = 0.0 if is_main else _bbox_gap(comp["low"], comp["high"], main["low"], main["high"])
        vertex_distance = None if is_main else _min_vertex_distance(comp["points"], main["points"])
        separation = vertex_distance if vertex_distance is not None else gap
        inside_main_box = (not is_main) and bool(np.all(comp["low"] >= main["low"]) and np.all(comp["high"] <= main["high"]))
        sorted_extents = np.sort(extents)
        thin = bool(sorted_extents[-1] > 0 and sorted_extents[0] / sorted_extents[-1] < THIN_RATIO and comp["face_count"] > 1)
        small = (not is_main) and area_share < SMALL_AREA_SHARE and diag_share < SMALL_DIAGONAL_SHARE
        floating = (not is_main) and separation > FLOATING_GAP_SHARE * model_diagonal
        reasons: list[str] = []
        category = "main_body" if is_main else "part"
        if comp["degenerate"] == comp["face_count"]:
            category = "degenerate_artifact"
            reasons.append("Every face in this piece has zero area, so it contributes no visible or printable surface.")
        elif small and floating and not inside_main_box:
            category = "probable_floating_debris"
            reasons.append(f"Small ({area_share * 100:.2f}% of surface area, {diag_share * 100:.1f}% of model size) and separated from the main body by {separation:.4g} model units.")
        elif small and inside_main_box:
            category = "small_part_review"
            reasons.append("Small piece inside the main body's bounding box; it may be an internal part or a reconstruction artifact.")
        elif small:
            category = "small_part_review"
            reasons.append("Small piece that touches or nearly touches the main body; it may be a legitimate detail.")
        elif not is_main:
            reasons.append("Comparable in size to the main body, so it is treated as a legitimate part.")
        if thin and not is_main:
            reasons.append("Very thin relative to its length; thin parts are kept unless you remove them.")
        components.append({
            "id": _component_id(loaded.sha256, comp["first_face"], comp["face_count"]),
            "index": index + 1,
            "category": category,
            "is_main": is_main,
            "vertices": comp["vertex_count"],
            "faces": comp["face_count"],
            "bbox_min": [round(float(x), 6) for x in comp["low"]],
            "bbox_max": [round(float(x), 6) for x in comp["high"]],
            "extents": [round(float(x), 6) for x in extents],
            "centroid": [round(float(x), 6) for x in (comp["low"] + comp["high"]) / 2],
            "surface_area": round(comp["area"], 8),
            "volume": round(comp["volume"], 8) if comp["volume"] is not None else None,
            "relative_size": {"area_share": round(area_share, 6), "diagonal_share": round(diag_share, 6)},
            "separation_from_main": None if is_main else {"bbox_gap": round(gap, 6), "min_vertex_distance": round(vertex_distance, 6) if vertex_distance is not None else None},
            "watertight": comp["closed"],
            "nonmanifold_edges": comp["edges"]["nonmanifold"],
            "boundary_edges": comp["edges"]["boundary"],
            "degenerate_faces": comp["degenerate"],
            "thin": thin,
            "floating": bool(floating) if not is_main else False,
            "reasons": reasons,
        })

    recommended = [c["id"] for c in components if c["category"] in {"probable_floating_debris", "degenerate_artifact"}]
    review = [c["id"] for c in components if c["category"] == "small_part_review"]
    recommendations = []
    if recommended:
        recommendations.append({
            "action": "remove_components", "kind": "probable_floating_debris",
            "component_ids": recommended[:MAX_RECOMMENDED_IDS], "count": len(recommended),
            "reason": "Small pieces that are detached from the main body (or have no surface area). Review the highlighted parts; nothing is removed until you confirm.",
        })
    if review:
        recommendations.append({
            "action": "review_components", "kind": "small_part_review",
            "component_ids": review[:MAX_RECOMMENDED_IDS], "count": len(review),
            "reason": "Small pieces that touch or sit inside the main body. They are kept by default because they may be legitimate details.",
        })
    if len(components) > 1 and not recommended:
        recommendations.append({"action": "none", "kind": "multi_part", "reason": "No detached debris was found. Additional parts are treated as legitimate; no cleanup is recommended."})

    watertight = global_edges["boundary"] == 0 and global_edges["nonmanifold"] == 0 and global_edges["inconsistent"] == 0
    extents_all = all_high - all_low
    dims = {"x": round(float(extents_all[0]), 6), "y": round(float(extents_all[1]), 6), "z": round(float(extents_all[2]), 6)}
    summary = {
        "analysis_version": ANALYSIS_VERSION,
        "model_sha256": loaded.sha256,
        "vertices": int(len(vertices)),
        "faces": int(len(raw_faces)),
        "component_count": len(components),
        "surface_area": round(total_area, 8),
        "bounds": {"min": [round(float(x), 6) for x in all_low], "max": [round(float(x), 6) for x in all_high]},
        "extents": dims,
        "scale_status": scale_status,
        "dimensions_mm": None if scale_status != "calibrated" or unit_to_mm is None else {a: round(v * unit_to_mm, 3) for a, v in dims.items()},
        "integrity": {
            "watertight": bool(watertight),
            "winding_consistent": global_edges["inconsistent"] == 0,
            "boundary_edges": global_edges["boundary"],
            "nonmanifold_edges": global_edges["nonmanifold"],
            "degenerate_faces": int(degenerate_mask.sum()),
        },
        "materials_preserved_on_edit": loaded.materials_preserved,
        "has_texture": bool(isinstance(mesh.visual, trimesh.visual.TextureVisuals) and getattr(mesh.visual, "uv", None) is not None),
    }
    listed = components[:MAX_LISTED_COMPONENTS]
    return {
        "summary": summary,
        "components": listed,
        "components_truncated": max(0, len(components) - len(listed)),
        "recommendations": recommendations,
        "recommended_remove_ids": recommended[:MAX_RECOMMENDED_IDS],
        "_all_component_ids": [c["id"] for c in components],
        "_area_share": {c["id"]: c["relative_size"]["area_share"] for c in components},
        "_labels": face_component_index,
    }


def public_analysis(analysis: dict) -> dict:
    return {key: value for key, value in analysis.items() if not key.startswith("_")}


class ComponentSelectionError(ValueError):
    def __init__(self, message: str, status_code: int, code: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def validate_component_ids(analysis: dict, ids: list[str]) -> list[str]:
    if not ids:
        raise ComponentSelectionError("Select at least one part.", 422, "components_required")
    if len(ids) > MAX_RECOMMENDED_IDS:
        raise ComponentSelectionError("Too many parts selected at once.", 422, "components_invalid")
    cleaned: list[str] = []
    for value in ids:
        if not isinstance(value, str) or not COMPONENT_ID_RE.match(value):
            raise ComponentSelectionError("A selected part identifier is malformed.", 422, "components_invalid")
        if value not in cleaned:
            cleaned.append(value)
    known = set(analysis["_all_component_ids"])
    if any(value not in known for value in cleaned):
        raise ComponentSelectionError("These parts do not exist in the current model revision. Reload the parts list and select again.", 409, "components_stale")
    return cleaned


def plan_cleanup(analysis: dict, action: str, ids: list[str], allow_large_removal: bool = False) -> tuple[np.ndarray, dict]:
    """Return (boolean keep-mask over faces, plan summary). Never yields an empty mesh."""
    if action not in {"remove", "keep"}:
        raise ComponentSelectionError("Action must be 'remove' or 'keep'.", 422, "action_invalid")
    all_ids = analysis["_all_component_ids"]
    selected = set(ids)
    remove_ids = selected if action == "remove" else {value for value in all_ids if value not in selected}
    if not remove_ids:
        raise ComponentSelectionError("Nothing would be removed by this selection.", 422, "nothing_to_remove")
    if len(remove_ids) >= len(all_ids):
        raise ComponentSelectionError("This would remove the entire model. Keep at least one part.", 422, "would_empty_model")
    index_by_id = {component_id: position for position, component_id in enumerate(all_ids)}
    removed_positions = np.array(sorted(index_by_id[value] for value in remove_ids))
    keep = ~np.isin(analysis["_labels"], removed_positions)
    if not keep.any():
        raise ComponentSelectionError("This would remove the entire model. Keep at least one part.", 422, "would_empty_model")
    removed_faces = int((~keep).sum())
    # Judge "how much of the model" by surface area; a tiny speck may be face-dense.
    removed_share = float(sum(analysis["_area_share"][value] for value in remove_ids))
    if (0 in removed_positions.tolist() or removed_share > 0.5) and not allow_large_removal:
        raise ComponentSelectionError("This removes the main body or more than half of the model. Confirm explicitly to continue.", 422, "large_removal_requires_confirmation")
    return keep, {"removed_component_ids": sorted(remove_ids), "removed_faces": removed_faces, "removed_face_share": round(removed_share, 6), "kept_faces": int(keep.sum())}


def apply_cleanup(mesh: trimesh.Trimesh, keep: np.ndarray) -> trimesh.Trimesh:
    result = mesh.copy()
    result.update_faces(keep)
    result.remove_unreferenced_vertices()
    if len(result.faces) == 0:
        raise ComponentSelectionError("This would remove the entire model. Keep at least one part.", 422, "would_empty_model")
    return result


DIMENSION_CHANGE_TOLERANCE = 0.005


def dimension_change(mesh: trimesh.Trimesh, keep: np.ndarray, frame, unit_to_mm: float | None) -> dict:
    """Overall bounding-box dimensions before/after removing the faces outside ``keep``.

    Detached debris often pushes the bounding box out, so a calibration made against the whole model can describe a
    size the remaining object never had. The report makes that visible; it never rescales anything itself.
    """
    vertices = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces)
    before_ext = np.ptp(vertices[np.unique(faces)], axis=0)
    kept_vertices = vertices[np.unique(faces[keep])]
    after_ext = np.ptp(kept_vertices, axis=0) if len(kept_vertices) else np.zeros(3)
    factor = unit_to_mm if unit_to_mm else 1.0
    digits = 3 if unit_to_mm else 6
    before = frame.dimensions(before_ext * factor, digits)
    after = frame.dimensions(after_ext * factor, digits)
    relative = {k: (0.0 if before[k] == 0 else (after[k] - before[k]) / before[k]) for k in before}
    changed = any(abs(v) > DIMENSION_CHANGE_TOLERANCE for v in relative.values())
    unit = "mm" if unit_to_mm else "model units"
    warning = None
    if changed:
        parts = [f"{k} {before[k]:g} → {after[k]:g} {unit}" for k in ("width", "height", "depth") if abs(relative[k]) > DIMENSION_CHANGE_TOLERANCE]
        warning = "Removing these parts changes the measured overall size: " + ", ".join(parts) + "."
        if unit_to_mm:
            warning += " The calibration was made against the old extents; re-check or re-calibrate after cleanup."
    return {"unit": unit, "before": before, "after": after, "relative_change": {k: round(v, 4) for k, v in relative.items()}, "changed": changed, "warning": warning}


def result_mesh(mesh: trimesh.Trimesh, keep: np.ndarray) -> trimesh.Trimesh:
    """What the model would look like after cleanup (not persisted)."""
    return apply_cleanup(mesh, keep)


def preview_mesh(mesh: trimesh.Trimesh, analysis: dict, highlight: list[str], remove: list[str], mark_flagged: bool = False) -> trimesh.Trimesh:
    """Diagnostic overlay: neutral body, yellow = highlighted, red = pending removal, orange = flagged. Never persisted."""
    ids = analysis["_all_component_ids"]
    labels = analysis["_labels"]
    colours = np.tile(np.array([196, 202, 214, 255], dtype=np.uint8), (len(labels), 1))
    index_by_id = {value: position for position, value in enumerate(ids)}

    def paint(selection: list[str], colour) -> None:
        positions = [index_by_id[v] for v in selection if v in index_by_id]
        if positions:
            colours[np.isin(labels, positions)] = colour

    if mark_flagged:
        paint(analysis["recommended_remove_ids"], (245, 140, 40, 255))
    paint(highlight, (250, 204, 21, 255))
    paint(remove, (220, 38, 38, 255))
    faces = np.asarray(mesh.faces)
    unshared = trimesh.Trimesh(vertices=np.asarray(mesh.vertices)[faces].reshape(-1, 3), faces=np.arange(len(faces) * 3).reshape(-1, 3), process=False)
    unshared.visual = trimesh.visual.ColorVisuals(unshared, face_colors=colours)
    return unshared


OVERLAY_NEUTRAL = (196, 202, 214, 255)
OVERLAY_FLAGGED = (245, 140, 40, 255)
OVERLAY_HIGHLIGHT = (250, 204, 21, 255)
OVERLAY_REMOVE = (220, 38, 38, 255)
OVERLAY_OTHER_NODE = "other_parts"


def preview_colours(analysis: dict, highlight: list[str], remove: list[str], mark_flagged: bool) -> dict[str, tuple]:
    """Colour per component id with the same precedence as ``preview_mesh``: remove > highlight > flagged > neutral."""
    colours = {cid: OVERLAY_NEUTRAL for cid in analysis["_all_component_ids"]}
    if mark_flagged:
        colours.update({cid: OVERLAY_FLAGGED for cid in analysis["recommended_remove_ids"] if cid in colours})
    colours.update({cid: OVERLAY_HIGHLIGHT for cid in highlight if cid in colours})
    colours.update({cid: OVERLAY_REMOVE for cid in remove if cid in colours})
    return colours


def preview_scene(mesh: trimesh.Trimesh, analysis: dict, highlight: list[str], remove: list[str], mark_flagged: bool = False) -> trimesh.Scene:
    """Same overlay as ``preview_mesh`` but as a scene with one node and one material per *listed* component, both named
    after the component id, so a viewer can map a picked material/node back to the component. Components beyond the
    listed cap share a single neutral ``other_parts`` node. Face count is preserved. Never persisted."""
    ids = analysis["_all_component_ids"]
    labels = analysis["_labels"]
    colours = preview_colours(analysis, highlight, remove, mark_flagged)
    listed = {c["id"] for c in analysis["components"]}
    faces = np.asarray(mesh.faces)
    vertices = np.asarray(mesh.vertices)
    scene = trimesh.Scene()
    listed_positions: list[int] = []

    def add(name: str, mask: np.ndarray, colour) -> None:
        if not mask.any():
            return
        sub_faces = faces[mask]
        geometry = trimesh.Trimesh(vertices=vertices[sub_faces].reshape(-1, 3), faces=np.arange(len(sub_faces) * 3).reshape(-1, 3), process=False)
        material = trimesh.visual.material.PBRMaterial(name=name, baseColorFactor=list(colour), metallicFactor=0.0, roughnessFactor=0.9, doubleSided=True)
        geometry.visual = trimesh.visual.TextureVisuals(material=material)
        scene.add_geometry(geometry, node_name=name, geom_name=name)

    for position, cid in enumerate(ids):
        if cid in listed:
            listed_positions.append(position)
            add(cid, labels == position, colours[cid])
    if len(listed_positions) < len(ids):
        add(OVERLAY_OTHER_NODE, ~np.isin(labels, listed_positions), OVERLAY_NEUTRAL)
    return scene
