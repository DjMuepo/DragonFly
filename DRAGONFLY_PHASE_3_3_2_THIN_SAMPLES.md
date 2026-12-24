# Phase 3.3.2 — threshold-based thin sample diagnostics

Base: `feature/phase-3-3-precision`, commit `ba26fd79f3344142ea9076e1b4411cf7fa3f7b58`. This increment preserves the Phase 3.3.1 estimator and adds a read-only diagnostic, not an automatic repair.

## Behavior

- On a saved calibrated, single connected, watertight, consistently wound mesh that passes the existing sampling coverage and face limits, retain the accepted sample distances. The user selects a 0.1–100 mm threshold; 3 mm is an illustrative starting value, not a universal recommended wall thickness.
- Count accepted samples strictly below that threshold. No inference is made about the unsampled surface. Counts are not area coverage, printability or a confidence score.
- On web, an explicit button requests a separate neutral GLB with small red markers at actual accepted below-threshold sample origins. The markers are slightly displaced outward for visibility, and their radius is illustrative, not measured thickness. Overlap, occlusion, or inaccessible internal surfaces can obscure markers. The diagnostic viewer never replaces the editable model, selection overlay, original textures, GLB or STL export.
- Both requests use project authorization, revision binding and the existing bounded geometry queue/slot. Switching projects, revisions, thresholds or accounts clears/discards outdated previews. The preview is transient; there are no model edits, new revisions, generated artifacts in persistent storage or paid provider requests.
- Existing backend versions may still return summary-only measurements without the new sample array; the frontend preserves the old estimate and explains that the threshold check needs an updated backend.

## Regression gate before deployment

Run in Codespaces, using the project's existing dependencies:

```sh
cd /workspaces/DragonFly/eye-platform-alpha-geometry-backend/geometry-backend
PYTHONPATH=. python tests/precision_thickness_test.py && \
PYTHONPATH=. python tests/geometry_concurrency_test.py
cd /workspaces/DragonFly/eye-expo
npm run typecheck && npm run build:web && npm run test:browser
```

The analytic tests include a known thin slab, cube, vessel, invalid thresholds, GLB export, marker count/location, and source-array preservation. The backend regression checks authorization, stale revision rejection, no new revision and no additional fake-provider calls. The browser regression checks threshold changes and the separate preview with the mock viewer. Live visual verification is also required because mock viewer tests cannot prove actual rendering.

## Staging acceptance (no new reconstruction)

1. Keep the Phase 3.3.1 staging commit available for rollback. Deploy both services only after the regression gate passes; backend first, then frontend.
2. Open the existing calibrated candle (85 mm reference height, if it was actually measured) and analyse; confirm previous dimensions and the original mesh remain unchanged. Measure thickness. The previous screenshot gave 97/128 valid samples, smallest 2.710 mm and median 51.874 mm; these are not physical glass wall measurements.
3. At 3 mm the reported minimum, if still reproduced, implies at least one below-threshold sample. Show marked samples and rotate the separate preview; check the red markers and verify the main viewer is unchanged. At 1 mm the earlier result suggests zero accepted samples below threshold, not the absence of thinner areas.
4. Change threshold, hide the preview, remeasure and switch revisions. Old markers must disappear; existing project cursor, dimensions and downloads must remain unchanged.
5. Verify uncalibrated/multipart/invalid or inadequately sampled models cannot generate a misleading preview. Check API and app logs for errors and verify paid call counters remain unchanged.

If any gate fails, do not promote the branch. Roll back both staging deployments to the previously verified Phase 3.3.1 commit. No production or provider settings are changed by this patch.
