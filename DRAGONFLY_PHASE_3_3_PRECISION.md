# Phase 3.3.1 — sampled thickness diagnostic

This isolated increment extends the existing geometry panel with an authenticated, revision-scoped, read-only measurement. It does not alter reconstruction, provider settings, budgets, edits, calibration, exports or revision history.

## Scope and limits

- Saved calibrated, single connected, watertight, consistently wound non-degenerate meshes only; up to 80,000 faces.
- 128 deterministic surface-area-stratified samples. The first inward-normal intersection must have a sufficiently opposing normal. If fewer than 75% of samples qualify, return no estimate.
- Distances are converted from calibrated GLB metres to millimetres. The smallest sampled distance, 10th percentile and median are reported by the API, with counts; the panel displays the minimum of the samples and median.
- This is not an exact wall-thickness minimum. It may miss narrow areas, self-intersections or hidden cavities and cannot confirm original-object dimensions or print readiness. No automatic repair is applied.
- The endpoint uses the existing heavy-task semaphore, project authorization and revision validation. Frontend requests share the serial geometry queue; changing revisions, account or leaving the panel cancels or discards the result. No reconstruction job or provider call is needed.

## Before deploying

On the feature branch and using the existing dependencies:

```sh
cd eye-platform-alpha-geometry-backend/geometry-backend
PYTHONPATH=. python tests/precision_thickness_test.py
PYTHONPATH=. python tests/geometry_concurrency_test.py
cd ../../eye-expo
npm run typecheck && npm run build:web && npm run test:browser
```

Smoke test on staging **with the paid provider disabled**:

1. Open an existing saved object. An uncalibrated or multi-part object must not offer a measurement.
2. Open a calibrated single-body object; tap Analyse, then Measure thickness. A valid result reports sampled distances and accepted count, not a guaranteed minimum.
3. Confirm editing, orientation, highlight/cleanup, undo/reset and exports remain unchanged; switch revisions during sampling and confirm no stale result appears.
4. Test an uncalibrated, open or oversized fixture and verify an explicit not-measured explanation.
5. Confirm project revision count and provider quota do not change from measuring.
6. Compare the result with known analytic fixtures and real caliper measurements before treating it as anything beyond an exploratory mesh diagnostic.

No staging or production deployments are part of this increment. Further Phase 3.3 features (detail-preserving smoothing, measured fidelity validation, advanced editing) are separate gated increments.
