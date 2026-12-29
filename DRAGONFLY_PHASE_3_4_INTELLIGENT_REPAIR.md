# Phase 3.4 — validated, bounded geometry repair

Base: `feature/phase-3-3-4-local-thickening`, commit `8921fa01f78d5a080df8e869d0840c1dee4f580c`.

## Workflow

Open a saved model at its latest revision, expand Geometry check & cleanup, measure a calibrated single connected mesh, and choose a comparison threshold. Under Intelligent geometry repair, validate one selected chord or preview automatic repair (up to four smallest sampled locations). A cyan diagnostic is separate from the editable model. Discard or explicitly apply the validated candidate. The backend recomputes the preview, verifies its identity and the current revision, then stores a new GLB and calibrated Z-up STL with a repair report. Undo/Redo navigates existing revisions; the old model is not overwritten. This is deterministic geometry processing, not a paid reconstruction call. Competing edit actions in the viewer are mutually excluded during mutation.

## Validation and limits

- A single mesh primitive is required to preserve original appearance. Current thickness sampler supports calibrated, closed single-component meshes with 4–80,000 faces.
- Local outward adjustments are bounded by the existing 5 mm neighborhood, protected features, maximum 0.5 mm displacement and selected chord-dependent cap. Overlapping changed-face neighborhoods are skipped, and at most four candidates are attempted per batch.
- Check candidate at actual GLB float32 geometry, bounds, winding, watertightness, degeneracy, nonmanifold/boundary edges, triangle area and orientation, and contact between changed and nonincident faces (bounded work). Recheck all previously valid sampled chords using original barycentric start and ray direction. Refuse loss or regression beyond 0.0001 mm. Paired counts use this tolerance. Selected improvements must be measurable. The report is not a new random sample or a global minimum.
- Recompute and fingerprint project/revision/source/threshold/sample/candidate at apply. A transaction checks latest active revision and cursor before insertion. Only explicit approval saves. Separate diagnostic colors are never exported as the editable model.
- Does NOT certify all intersections (adjacent faces and pre-existing contacts outside the changed region are not certified), neighboring unsampled thin points, original physical fidelity, safety, or printability. A threshold is not a recommended print setting. Unsupported cases refuse rather than modify the original. No automatic saving, global wall thickening, or iterative unbounded repair.

## Test and stage

Backend from `eye-platform-alpha-geometry-backend/geometry-backend` (use project's `.venv312`):

```sh
PYTHONPATH=. python tests/precision_thickness_test.py && \
PYTHONPATH=. python tests/local_inspection_test.py && \
PYTHONPATH=. python tests/local_thickening_test.py && \
PYTHONPATH=. python tests/geometry_repair_test.py && \
PYTHONPATH=. python tests/geometry_concurrency_test.py
```

Frontend from `eye-expo`:

```sh
npm run typecheck && npm run build:web && npm run test:browser
```

Deploy geometry backend, then Node frontend, to staging at the same verified commit. Smoke test the existing calibrated candle: preview selected location, discard (history unchanged), preview automatic repair, apply only if validation allows, re-open report, Undo/Redo, export both GLB and STL. Repeat thickness measurement on the new revision; new samples need not match the paired report. If refused, keep the old revision and record the reason. No new paid photo reconstruction is needed. Keep production unchanged until staging tests pass.
