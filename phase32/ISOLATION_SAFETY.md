# Phase 3.2.2 — conservative object isolation

Based on fidelity baseline commit 5809686cf9006fc03171b0b7b13c37986f7771ec.
No reconstruction provider or paid generation is introduced or triggered by photo checks or previews.

## Changes

- Use an adaptive border-colour heuristic with conservative ambiguity checks.
- Do not silently choose the largest object when multiple plausible regions are present.
- Preserve thin connected details; avoid eroding the mask or filling uncertain openings.
- Manual selection defaults to keeping the background. Only explicitly requested masking is attempted, and uncertain masks fall back to the plain crop.
- Whole-photo confirmation means whole photo. Stale previews cannot approve a changed selection.
- Preview and final isolation use the same implementation; the usual quality-dependent resizing/JPEG normalization follows. The reviewed isolation bypasses a second optional segmentation pass.
- Record source/isolated SHA-256 hashes, crop, mask outcome and the algorithm in generation preprocessing metadata.
- Original source bytes are retained by the existing authenticated project workflow.

## Offline verification

From geometry-backend:
```bash
PYTHONPATH=. python tests/isolation_safety_test.py
```

From eye-expo:
```bash
npm run test:crop && npm run typecheck && npm run build:web && npm run test:browser
```

The browser suite uses a mocked backend and asserts zero paid generation requests.

## Staging smoke test (only after local checks pass)

1. Use a saved or newly uploaded photo of a simple opaque object against a contrasting plain background. Check the outline and preview, then cancel without generating.
2. Try a photo containing two objects or an object with a large opening; uncertain suggestions must not automatically select one region.
3. Manually choose an area, preview it, then adjust and preview again. Confirm only the current preview. Test Continue without isolation resets the selection.
4. Use the existing Phase 3.1 saved model and verify geometry analysis, cleanup history and refresh still work.

The algorithm is not universal object recognition or an AI reconstruction quality score. Similar-coloured surfaces, transparency, severe shadows, clutter and tiny disconnected details may still be difficult to isolate. Keep the original or manually crop if unsure. Geometric accuracy, real-world dimensions, hidden surfaces and printability remain unverified until tested on real reconstruction evidence. Do not generate paid meshes during this verification.
