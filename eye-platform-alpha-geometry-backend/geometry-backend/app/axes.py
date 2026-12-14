"""Single source of truth for which mesh axis means width, depth and height.

Two conventions exist in DragonFly:

* ``y_up`` — glTF / the web viewer / every reconstruction provider: X = width, Y = height, Z = depth.
* ``legacy_z_up`` — the pre-Phase-3 editor and calibrator (CAD convention): X = width, Y = depth, Z = height.

The convention of a stored model is recorded in its scale sidecar (``ScaleMetadata.up_axis``). A missing value means
the model predates the recording. Such a model is *not* silently reinterpreted when it already carries calibration
data (the calibration was applied in the legacy frame, so that frame is kept and reported as ``legacy_z_up``); an
uncalibrated legacy model carries no physical data and is treated as the glTF ``y_up`` frame it is displayed in.

STL files are written for manufacturing: millimetres, Z-up (slicer convention). GLB files stay glTF Y-up in metres
when calibrated. Both describe the same physical object; only the axis labels differ.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

DIMENSION_WORDS = {"width": "width", "wide": "width", "wider": "width", "depth": "depth", "deep": "depth", "deeper": "depth", "height": "height", "high": "height", "tall": "height", "taller": "height"}


@dataclass(frozen=True)
class AxisFrame:
    convention: str  # "y_up" | "legacy_z_up"
    up: int  # mesh axis index that points up (height)
    depth: int  # mesh axis index for depth (front-to-back)
    width: int = 0

    @property
    def up_name(self) -> str:
        return "xyz"[self.up]

    @property
    def legacy(self) -> bool:
        return self.convention == "legacy_z_up"

    def index(self, dimension: str) -> int:
        name = DIMENSION_WORDS.get(dimension, dimension)
        return {"width": self.width, "depth": self.depth, "height": self.up}[name]

    def label(self, axis_index: int) -> str:
        return {self.width: "width", self.depth: "depth", self.up: "height"}[axis_index]

    def dimensions(self, extents, digits: int | None = 2) -> dict[str, float]:
        values = [float(v) for v in extents]
        picked = {"width": values[self.width], "depth": values[self.depth], "height": values[self.up]}
        return picked if digits is None else {k: round(v, digits) for k, v in picked.items()}

    def up_vector(self) -> np.ndarray:
        vector = np.zeros(3)
        vector[self.up] = 1.0
        return vector

    def describe(self) -> dict:
        return {"convention": self.convention, "up_axis": self.up_name, "width_axis": "xyz"[self.width], "depth_axis": "xyz"[self.depth], "height_axis": self.up_name}


Y_UP = AxisFrame("y_up", up=1, depth=2)
LEGACY_Z_UP = AxisFrame("legacy_z_up", up=2, depth=1)
FRAMES = {"y": Y_UP, "z": LEGACY_Z_UP}


def resolve_frame(up_axis: str | None, scale_status: str = "unknown") -> AxisFrame:
    """Frame for a stored model. ``None`` + calibrated keeps the legacy frame the calibration was made in."""
    if up_axis in FRAMES:
        return FRAMES[up_axis]
    return LEGACY_Z_UP if scale_status == "calibrated" else Y_UP


def frame_for(metadata) -> AxisFrame:
    return resolve_frame(getattr(metadata, "up_axis", None), getattr(metadata, "status", "unknown"))


def to_manufacturing_transform(frame: AxisFrame) -> np.ndarray:
    """4x4 transform that takes a mesh in ``frame`` to the STL/slicer convention (Z-up, same handedness)."""
    if frame.up == 2:
        return np.eye(4)
    # Y-up -> Z-up: rotate +90 degrees about X, so +Y becomes +Z and +Z becomes -Y.
    return np.array([[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, -1.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]])


def manufacturing_copy(mesh, frame: AxisFrame):
    """Copy of ``mesh`` oriented Z-up for STL export. Pure rotation: dimensions are unchanged."""
    result = mesh.copy()
    transform = to_manufacturing_transform(frame)
    if not np.allclose(transform, np.eye(4)):
        result.apply_transform(transform)
    return result
