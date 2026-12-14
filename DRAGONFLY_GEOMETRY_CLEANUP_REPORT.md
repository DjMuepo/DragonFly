# DragonFly Geometry Cleanup Report

## Analysis
Connected components via vertex adjacency (scipy). Per-component: vertices, faces, bbox, surface area, share of total area/diagonal, gap to nearest other component. Global: watertight, non-manifold edge count, degenerate faces.

## Component ids
`c_` + sha256(model_sha | first_face | face_count)[:10]. Scoped to a model revision: a different revision yields 409 `components_stale`; unknown ids yield 422 `components_invalid`.

## Debris rule (flag, never auto-delete)
Flagged only if non-main AND area share < 2% AND diagonal share < 15% AND floating gap > 1% of the model diagonal. Small pieces that touch/near the body get `small_part_review` and are kept by default. Thin components and legitimate multi-part objects are preserved by fixtures.

## Cleanup workflow (3.1)
1. Selected parts (yellow) and flagged debris (orange) are painted **in the real 3D viewer** via `components/preview.glb` (overlay mode); the panel re-fetches the overlay as the selection changes.
2. "Preview removal" / "Keep only selected" / "Preview recommended cleanup" call `GET components/plan` (dry run: removed ids, face share, size before/after, `requires_large_removal_confirmation`, `original_recoverable`) and show `preview.glb?mode=result` (what remains). The user can toggle between the current model and the result.
3. If the overall measured size changes by > 0.5 % on any axis, a warning is shown **before confirmation** ("Removing these parts changes the measured overall size: width 50 → 19.84 mm … re-check or re-calibrate after cleanup").
4. Confirm → `POST /v1/geometry/cleanup` (`confirm=true` required, else `confirmation_required`). Server validates ownership, revision, ids; blocks empty results (`would_empty_model`) and large removals without extra confirmation.
5. New immutable revision (kind `edit`) written; original untouched; dimensions, validation and analysis recomputed; the dimension warning is stored in `validation.warnings` / `validation.dimension_change` and surfaced in the edit summary. "Undo this change" is offered in the panel; Undo/Redo/Reset use the existing revision cursor.
6. Textures/materials preserved where the GLB loader supports them (textured GLB fixture tested). STL for the new revision is written Z-up mm (slicer convention); GLB stays glTF Y-up.

## Verified by tests
Bottle with debris (debris removed, bottle kept), multi-part object preserved, thin component preserved, rotated object, non-manifold mesh reported, textured GLB, stale/invalid ids, ownership, empty-mesh guard, persistence of revisions, calibrated scale preserved after cleanup (0.019841 m scale retained), valid GLB/STL output.
3.1: calibrated `width 50 mm` on a bottle whose debris inflated the bbox → plan reports width 50 → < 20 mm with a warning; result preview has fewer faces and a smaller extent; stored model unchanged by plan/preview; cleanup result validation shows the new width, the warning and `scale_status=calibrated`; the calibrated original revision remains recoverable. Browser: highlight → plan → result preview → confirm → undo → redo (`tests/phase3Browser.test.ts`).

## Memory
`np.unique(axis=0)` (void-dtype copies) replaced by an exact lexsort-based row unique for vertex welding and edge statistics: 327,680 faces now analyse in ~0.7–0.9 s (was 2.7 s). End-to-end peak ≈ 0.7 MB per 1k faces on top of a ~125 MB process baseline, so `MAX_ANALYSIS_FACES` is 400,000 (clean-room worker peak 359 MB for 327k faces).

## Limitations
Heuristic thresholds; no per-vertex repair; non-manifold edges reported but not repaired.
