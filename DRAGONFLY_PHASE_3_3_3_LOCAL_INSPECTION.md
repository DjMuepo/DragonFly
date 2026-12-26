# Phase 3.3.3 — targeted sample inspection + local smoothing trial

Base: `feature/phase-3-3-2-thin-samples`, commit `9891498e1c5faaaa4147feaf6fece60df931e503`.

## What changes

- Rank accepted below-threshold readings by thickness, with stable original accepted-sample indices; select one with Previous / Next.
- Trace one sample with the actual surface origin, opposing hit and measured normal chord, in a separate diagnostic scene. Red = start, cyan = hit, gold = chord. Translucent context and marker sizes are illustrative.
- Try one local smoothing step, not thickness repair, on the selected starting surface. 5 mm edge-path neighborhood, up to 5% of vertices, 0.2 mm movement cap or 5% of measured chord (whichever is smaller), protect sharp edges and extremal vertices. Refuse candidates with excessive face distortion, bounds changes, unsuitable topology or less than 1% improvement in a mean normal-offset roughness proxy.
- Cyan faces touch moved vertices on the neutral, disposable smoothing preview. The roughness number is a local neighborhood metric, not dimensional fidelity, real wall thickness, or a promise of print readiness. No self-intersection check or automatic wall thickening is introduced. Do not apply a candidate to a saved mesh yet.
- Both operations use existing revision authorization and bounded geometry queue/semaphore. No provider, new reconstruction, revision, persistence or export; no production or staging configuration change.
- Selection/threshold/revision/account changes discard old preview. Historical measurements still work on old backend; the new inspection requires updated frontend and backend.

## Required tests (Codespaces)

```sh
cd /workspaces/DragonFly/eye-platform-alpha-geometry-backend/geometry-backend
PYTHONPATH=. python tests/precision_thickness_test.py &&
PYTHONPATH=. python tests/local_inspection_test.py &&
PYTHONPATH=. python tests/geometry_concurrency_test.py

cd /workspaces/DragonFly/eye-expo
npm run typecheck && npm run build:web && npm run test:browser
```

Deploy both staging services only after all tests pass. On a saved calibrated single-body candle, measure at 3 mm, inspect each red point, rotate the trace, trial smoothing, inspect the cyan candidate or explicit refusal, try 2 mm and 5 mm, and verify the saved revision and dimensions are unchanged after refreshing. No paid generation. A refusal is normal, especially for sharp/flat/coarsely tessellated patches. Compare future repair candidates with analytic fixtures and physical measurements before adding confirmed edits.

Next increment: improve local sampling coverage and validate actual repair candidates, including self-intersection and thickness/shape checks, before enabling confirm/apply with a reversible revision.
