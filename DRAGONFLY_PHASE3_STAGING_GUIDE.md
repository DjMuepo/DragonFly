# DragonFly Phase 3 Staging Guide

Do not deploy without explicit authorization. Nothing was deployed or merged.

## Deployment settings
- Branch: `feature/reconstruction-intelligence`.
- Backend: `requirements.txt` adds `scipy>=1.13,<2` (rebuild image). No new env vars required.
- Keep `EYE_ALLOW_PROCEDURAL_FALLBACK=0` and `EYE_LOCAL_SEGMENTATION=0` (512 MB). Isolation uses the lightweight non-model path; photo-check/analysis/cleanup are serialized (429 `busy`).
- Frontend: `npm run build:web` then `npm run serve:web` (Node hosting, SPA fallback unchanged).
- Real-AI activation safeguards unchanged; Phase 3 endpoints never call providers.

## Verification after a staging deploy
1. `GET /v1/geometry/capabilities` returns `multi_view_inference:false`.
2. Open Review Photo → "Check photo quality" returns results; isolation toggle optional.
3. Open a model in the viewer → Geometry panel → analyse, highlight a component, remove, confirm, undo/redo/reset.
4. Refresh `/account` and viewer routes (Node hosting).
5. Watch backend RSS on the 512 MB instance during analysis of large meshes (~153 MB measured for 82k faces locally).

## Rollback
Redeploy the previous commits (frontend `ae32b2a`, backend `2614580`). Phase 3 is additive: saved projects/revisions remain readable; "edit" revisions created by cleanup are standard revisions. Removing scipy only disables new endpoints on the old image.

## Known blockers
See the Reconstruction Intelligence Report (Z-vs-Y height in legacy mesh_editing, no confirmed-crop UI, no browser E2E).
