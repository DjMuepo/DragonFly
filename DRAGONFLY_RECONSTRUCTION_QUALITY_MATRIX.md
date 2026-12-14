# DragonFly Reconstruction Quality Matrix

| Signal | Source | Kind | Status |
|---|---|---|---|
| Blur, exposure, clipping | photo-check | image heuristic | Implemented |
| Border occlusion / multiple objects | photo-check | image heuristic | Implemented |
| Isolation certainty | segmentation | heuristic; fails with `isolation_uncertain` | Implemented |
| Component count / floating debris | geometry analysis | measured geometry + heuristic flag | Implemented |
| Watertight | geometry analysis | measured | Implemented |
| Non-manifold edges, degenerate faces | geometry analysis | measured | Implemented |
| Printability | — | **not** equated with watertight | Not claimed |
| Wall thickness | — | not measured | Not implemented |
| Dimensional fidelity | — | not measured (only user calibration status shown) | Not implemented |
| Reconstruction confidence | — | `not_measured` | Not implemented |
| Multi-view influence | provider capability | providers use 1 image; `multi_view_inference=False` | Not claimed |
| Orientation | orientation module | suggestion; confirmation required | Implemented |
| Calibration status | scale sidecar | user-provided | Implemented |
| Axis frame (3.1) | `app/axes.py` / sidecar `up_axis` | measured convention: `y_up` or `legacy_z_up` | Implemented |
| Cleanup size change (3.1) | `components/plan`, cleanup result | measured bbox before/after; warning > 0.5 % | Implemented |
| Isolation preview (3.1) | `isolation-preview` | exact provider input shown; heuristic mask inside crop | Implemented |
