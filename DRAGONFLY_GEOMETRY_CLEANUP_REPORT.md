# DragonFly Geometry Cleanup Report

## Analysis
Connected components via vertex adjacency (scipy). Per-component: vertices, faces, bbox, surface area, share of total area/diagonal, gap to nearest other component. Global: watertight, non-manifold edge count, degenerate faces.

## Component ids
`c_` + sha256(model_sha | first_face | face_count)[:10]. Scoped to a model revision: a different revision yields 409 `components_stale`; unknown ids yield 422 `components_invalid`.

## Debris rule (flag, never auto-delete)
Flagged only if non-main AND area share < 2% AND diagonal share < 15% AND floating gap > 1% of the model diagonal. Small pieces that touch/near the body get `small_part_review` and are kept by default. Thin components and legitimate multi-part objects are preserved by fixtures.

## Cleanup workflow
1. Preview GLB highlights selected/flagged components (`components/preview.glb`).
2. User retains/removes selection, or confirms the recommended cleanup (`confirm=true` required, else `confirmation_required`).
3. Server validates ownership, revision, ids; blocks empty results (`would_empty_model`) and large removals without extra confirmation.
4. New immutable revision (kind `edit`) written; original untouched; dimensions and analysis recomputed. Undo/redo/reset use the existing revision cursor.
5. Textures/materials preserved where the GLB loader supports them (textured GLB fixture tested).

## Verified by tests
Bottle with debris (debris removed, bottle kept), multi-part object preserved, thin component preserved, rotated object, non-manifold mesh reported, textured GLB, stale/invalid ids, ownership, empty-mesh guard, persistence of revisions, calibrated scale preserved after cleanup (0.019841 m scale retained), valid GLB/STL output.

## Limitations
Heuristic thresholds; no per-vertex repair; non-manifold edges reported but not repaired.
