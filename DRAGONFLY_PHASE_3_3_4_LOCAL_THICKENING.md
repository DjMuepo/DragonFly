# Phase 3.3.4 — bounded local thickness trial

Base: `feature/phase-3-3-3-chord-visibility`, commit `c846b0d1cda3fb8d7c65c85971ad555be4ab88ee`.

## Scope
- A calibrated, single-component, closed, consistently wound mesh only.
- Select a below-threshold sample and preview local thickening toward the current comparison threshold.
- The original selected triangle's barycentric point moves outward along its original normal; remeasure on that same direction with the opposing surface fixed. The result is a paired chord, not a new global minimum or a thickness map.
- Use a 5 mm edge-connected neighborhood, smooth displacement falloff, maximum 0.5 mm or 25% of the original chord, whichever is smaller. Protect sharp edges, overall bounds, incompatible face normals and the original opposing hit.
- Refuse unsupported, coarse, ambiguous or distorting candidates; report partial improvement explicitly when the target is not reached.
- Cyan highlights faces touching moved vertices. Geometry and materials in this disposable neutral GLB are never saved or offered as an export. No paid reconstruction or edit job.
- No verification of self-intersections, neighboring wall thickness, reconstruction fidelity or printability. No Apply button. Do not merge into production until staging validation.

## Regression gates
In `eye-platform-alpha-geometry-backend/geometry-backend` with the Python 3.12 environment active:

```bash
PYTHONPATH=. python tests/local_thickening_test.py &&
PYTHONPATH=. python tests/local_inspection_test.py &&
PYTHONPATH=. python tests/precision_thickness_test.py &&
PYTHONPATH=. python tests/geometry_concurrency_test.py
```

In `eye-expo`:

```bash
npm run typecheck && npm run build:web && npm run test:browser
```

Offline backend tests, endpoint integration (including byte-identical source GLB), typecheck and web export passed in the preparation environment. WebKit browser execution was blocked by missing host libraries (libgtk-4-1 and libgraphene-1.0-0); run the updated suite in Codespaces before deploying. No live staging object has been adjusted by this patch.

## Staging smoke test
1. Both staging services must run the same new commit; deploy Python first, then Node.
2. Reopen the existing calibrated candle; sample thickness; enter a 3 mm comparison threshold.
3. Choose an individual sample, press **Preview local thickening (experimental)**. A refusal is valid if the patch is protected; try another accepted sample.
4. If a candidate exists, inspect the paired before/after chord, target/partial result, maximum displacement and cyan marked candidate. **Do not claim a global minimum thickness.**
5. Hide inspection, measure again, and confirm saved dimensions, original chord samples and history remain unchanged. Confirm trace/detail, smoothing, editing, and export still work.
