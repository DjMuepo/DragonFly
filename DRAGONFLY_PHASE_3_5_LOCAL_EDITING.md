# Phase 3.5 — bounded local surface editing

Base: `feature/phase-3-4-intelligent-repair`, commit `a7ca592bee7ac409a779dff4d7ddccada1c828aa`.

## Workflow
1. Open a saved calibrated, watertight, single-part model in the web 3D Preview. Open Geometry check & cleanup, then Local surface editing.
2. Open local editor, rotate and tap the area (a gold hotspot marks the pick).
3. Choose Smooth, Reduce bump, Push out, Push in, or Thicken chord. Alternatively use a supported instruction (e.g. "Smooth this area", "Reduce this bump", "Push out by 0.2 mm", "Thicken by 0.2 mm").
4. Set displacement/increase (0.05–0.5 mm), neighborhood radius (3–10 mm; 5 mm for chord thickening) and sample protection threshold. A threshold is not a print recommendation.
5. Preview. Cyan marks adjusted triangles on the separate candidate. Review the selected chord, smallest paired sample, roughness proxy where applicable, displacement, bounds and stated limitations. If refused, choose a different point or settings.
6. Apply to save a new revision only after the candidate viewer loads. Discard otherwise. Undo/Redo and current-revision GLB/STL export remain available.

## Safety and scope
- No reconstruction provider calls; no global remeshing or changes to the capture pipeline. Only the current tip can be saved; previews are read-only, authenticated and revision/fingerprint checked on confirmation.
- Tap matching uses the original GLB coordinates in metres, not screen-space offsets. The local operations use a connected, small, falloff-weighted surface patch; preserve sharp and opposing surfaces, topology, selected and paired chord constraints, and check changed nonincident triangle contacts. Smoothing and bump reduction preserve overall bounds. Push/pull may explicitly change bounds. Candidate appearance highlight is diagnostic only.
- Only sampled geometry is checked, not continuous thickness, fidelity, all self-intersections or printability. Reduce bump is a conservative inward smoothing operation, not complete feature deletion. No automatic object-part recognition, arbitrary natural-language editing, complete rim/base reshaping or native mobile viewer is claimed. Refusal is expected when checks cannot be satisfied.
- Local edits run under the existing heavy-operation slot and mutation lock, retaining revision history. Full iPhone Safari touch/real model-viewer acceptance is a staging gate.

## Verification
Backend fixture:
```sh
PYTHONPATH=. python tests/region_edit_test.py
PYTHONPATH=. python tests/geometry_repair_test.py
PYTHONPATH=. python tests/precision_thickness_test.py
PYTHONPATH=. python tests/geometry_concurrency_test.py
```
Frontend from eye-expo:
```sh
node --experimental-strip-types tests/regionCommands.test.ts
npm run typecheck
npm run build:web
npm run test:browser
```
The WebKit suite mocks model-viewer and backend traffic, so a real mobile viewer check is still required.
