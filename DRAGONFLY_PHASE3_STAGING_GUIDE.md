# DragonFly Phase 3 Staging Guide

Do not deploy without explicit authorization. Nothing was deployed or merged.

## Deployment settings
- Branch: `feature/reconstruction-intelligence` (Phase 3.1 head: implementation `440aacd`; see `DRAGONFLY_PHASE3_CLOSEOUT_REPORT.md` for exact steps).
- Backend: `requirements.txt` adds `scipy>=1.13,<2` (rebuild image). No new env vars required.
- Keep `EYE_ALLOW_PROCEDURAL_FALLBACK=0` and `EYE_LOCAL_SEGMENTATION=0` (512 MB). Isolation uses the lightweight non-model path; photo-check/analysis/cleanup are serialized (429 `busy`).
- Frontend: `npm run build:web` then `npm run serve:web` (Node hosting, SPA fallback unchanged).
- Real-AI activation safeguards unchanged; Phase 3 endpoints never call providers.

## Verification after a staging deploy
1. `GET /v1/geometry/capabilities` returns `multi_view_inference:false` and `features` includes `confirmed_crop`, `cleanup_plan`, `axis_frame`.
2. Open Review Photo → "Check photo quality"; "Select the object" → tap two corners → "Preview isolated object" → "Use this for 3D generation" (no job is created until Continue → Generate).
3. Open a model in the viewer → Geometry panel → analyse (axes line says "standard Y-up"), select a part (viewer turns it yellow), "Preview removal" (result shown, size before/after), confirm, "Undo this change".
4. Edit model: calibrate "100 mm tall" → H reads 100; "make it 60 mm wide" → only W changes; download STL and open in a slicer: upright (Z-up).
5. For a pre-3.1 calibrated project: panel shows "Legacy axes" → "Standardize axes" → H value unchanged, axes now Y-up.
6. Refresh `/account` and viewer routes (Node hosting).
7. Watch backend RSS on the 512 MB instance during analysis of large meshes (359 MB clean-room peak measured for 327k faces; meshes > 400k faces return 422 `geometry_unreadable`).

## Rollback
Redeploy the previous commits (frontend `ae32b2a`, backend `2614580`). Phase 3 is additive: saved projects/revisions remain readable; "edit" revisions created by cleanup are standard revisions. Removing scipy only disables new endpoints on the old image.

## Known blockers
Z-vs-Y, confirmed-crop UI and browser E2E were closed in 3.1. Remaining: no Chromium/real-device run, heuristic isolation/debris, no thickness/fidelity metrics (see closeout report).
