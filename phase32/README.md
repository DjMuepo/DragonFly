# DragonFly – Phase 3.2.1 offline fidelity baseline

Base: recovery commit 0e3983d0660c35d97804012aadd0345f6c7f20be; live staging left unchanged.

## What this adds

A local, dependency-free Python benchmark, separate from the app. It records evidence provenance,
checks expected connected components, compares calibrated model dimensions against independent physical
measurements, and can independently inspect an existing DragonFly binary STL. It performs no network
requests, uses no reconstruction tokens or credits, does not touch existing projects, and does not
modify the image-processing or provider pipeline.

The included bottle case records the screenshots from the verified Phase 3.1 live cleanup. Original:
40,000 faces and two connected parts; cleaned: 29,206 faces and one part. The displayed height
remained 100 mm. That is treated as the existing calibration anchor (confirm it was the height).
The actual physical width/depth have not yet been supplied. Thus the component check passes for
the cleaned variant; neither variant is yet assigned a dimensional-fidelity grade.

## Run from the DragonFly repository root

    python3 phase32/test_fidelity_benchmark.py
    python3 phase32/fidelity_benchmark.py phase32/bottle_baseline.json

Optional: write a report without replacing earlier evidence.

    python3 phase32/fidelity_benchmark.py phase32/bottle_baseline.json --output evaluation-runs/phase32-bottle-baseline.json

Measure the actual bottle independently with a ruler or calipers, in millimetres,
at its widest and deepest points, matching the model orientation. Check the original
calibration dimension and do not use the application's displayed dimensions as ground truth.
If the calibration was not height, update calibrated_axis in both variants before interpreting the result;
if the calibration axis is unknown, set calibrated_axis to null (no independent dimensions are scored).
Pass the real dimensions using --width-mm, --depth-mm, --height-mm, or fill
reference.dimensions_mm in a private copy of the manifest. Do not use invented measurements.

Only existing binary STL files are supported by the optional file path mode.
If you already possess these artifacts, you can independently recompute geometry:

    python3 phase32/fidelity_benchmark.py phase32/bottle_baseline.json --stl original=/absolute/path/to/original.stl --stl cleaned=/absolute/path/to/cleaned.stl

Do not purchase exports or regenerate an object solely for this baseline.
The manifest marks these variants as calibrated, millimetre Z-up exports; verify those
assumptions on any actual STL passed in. Other cases must explicitly specify
their scale status, calibration axis (if known), and STL axes/unit metadata. Uncalibrated
STL dimensions are treated as native model units, not millimetres. The tool checks exact
coordinate-welded components and whether every edge belongs to exactly two triangles,
plus degenerate triangles; it does not guarantee solid manifoldness or printability.
Binary STL is capped at 200,000 faces. ASCII STL, GLB, wall thickness and surface-to-reference
shape distance are not handled in this first milestone.

## Acceptance criteria and future evaluation

- Use the same objects and same input photos when comparing variants or providers.
- Record dimensions measured from the physical object independently of reconstruction.
- The scale anchor is not evidence of accuracy; compare the other two dimensions.
- A provisional check passes when absolute error is <= max(2 mm, 5% of measured size).
  These thresholds are trial engineering targets, not manufacturing guarantees.
- A full dimensional benchmark requires both independent axes; a failed axis is still
  reported as failed even if the other is missing.
- Record known component count separately from dimensional checks. Never equate fewer
  components with better fidelity without reviewing the intended object.
- Record visual shape review and reference artifacts separately; a watertight model
  is not automatically faithful or printable.
- Preserve original source photos and submitted-image hashes (source_photo in each
  manifest variant enables local SHA256); record exact provider/version, settings and
  reconstruction input count when known. Keep private assets outside Git.
- Build a representative baseline with at least a matte bottle/cylinder, rectangular box,
  mug with handle, and irregular opaque object. Include difficult reflective/transparent
  cases as a separate cohort rather than silently excluding failures.
- If existing evaluation-data contains evidence, use it rather than rerunning paid jobs.
  Add cases to a local manifest copy using the supplied bottle schema; do not commit
  raw personal images, models, or evaluation-runs.

Next milestone: inspect actual capture/preprocessed input pairs and implement cost-free,
conservative object isolation improvements, then evaluate candidate multi-view providers
against the same measured objects. The deployed provider currently reads one photo only;
extra views must not be marketed as multi-view reconstruction until truly consumed
by a provider. No provider change or paid run is authorized by this benchmark.

## Code checkpoint

Create feature/phase-3-2-fidelity from feature/phase-3-1-recovery at the verified SHA.
Keep the original recovery branch and both Render staging services unchanged.
Commit only the four files under phase32/. Do not use git add . because local capture
assets, evaluation evidence and patch files may be present.
