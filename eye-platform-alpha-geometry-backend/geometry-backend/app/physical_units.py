from __future__ import annotations

import json
import re
import time
from dataclasses import asdict, dataclass
from pathlib import Path

import trimesh

from .axes import LEGACY_Z_UP, AxisFrame, frame_for, manufacturing_copy
from .mesh_factory import normalize_and_validate, slugify


UNIT_TO_MM = {
    "mm": 1.0,
    "millimeter": 1.0,
    "millimeters": 1.0,
    "cm": 10.0,
    "centimeter": 10.0,
    "centimeters": 10.0,
    "in": 25.4,
    "inch": 25.4,
    "inches": 25.4,
    "m": 1000.0,
    "meter": 1000.0,
    "meters": 1000.0,
}
DIMENSION_NAMES = {"width": "width", "wide": "width", "depth": "depth", "deep": "depth", "height": "height", "high": "height", "tall": "height"}


@dataclass(frozen=True)
class ScaleMetadata:
    status: str = "unknown"
    canonical_unit: str = "mm"
    glb_unit: str = "meter"
    calibrated_axis: str | None = None
    calibrated_value_mm: float | None = None
    source_measurement: str | None = None
    # Mesh axis (y/z) that means "height". None = recorded before Phase 3.1; see app.axes.resolve_frame.
    up_axis: str | None = None

    @property
    def frame(self) -> AxisFrame:
        return frame_for(self)

    def with_up_axis(self, up_axis: str | None) -> "ScaleMetadata":
        return ScaleMetadata(**{**asdict(self), "up_axis": up_axis})


def metadata_path(model_path: Path) -> Path:
    return model_path.with_suffix(".metadata.json")


def save_scale_metadata(model_path: Path, metadata: ScaleMetadata) -> None:
    metadata_path(model_path).write_text(json.dumps(asdict(metadata), separators=(",", ":")), encoding="utf-8")


def load_scale_metadata(model_path: Path) -> ScaleMetadata:
    path = metadata_path(model_path)
    if not path.is_file():
        return ScaleMetadata()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        known = {field: raw[field] for field in ScaleMetadata.__dataclass_fields__ if field in raw}
        return ScaleMetadata(**known)
    except (TypeError, ValueError, json.JSONDecodeError):
        return ScaleMetadata()


def parse_known_measurement(text: str, frame: AxisFrame | None = None) -> tuple[int, str, float]:
    """Return (mesh axis index, dimension name, value in mm). The index depends on the model's axis frame."""
    frame = frame or LEGACY_Z_UP
    cleaned = text.lower().strip()
    match = re.search(
        r"(\d+(?:\.\d+)?)\s*(mm|millimeters?|cm|centimeters?|inches?|in|m|meters?)\s*(?:in\s+)?(?:total\s+)?(width|wide|depth|deep|height|high|tall)",
        cleaned,
    )
    if not match:
        match = re.search(
            r"(width|wide|depth|deep|height|high|tall)(?:\s+is|\s+of|\s*=)?\s*(\d+(?:\.\d+)?)\s*(mm|millimeters?|cm|centimeters?|inches?|in|m|meters?)",
            cleaned,
        )
        if not match:
            raise ValueError("Enter one known dimension, for example: This bottle is 180 mm tall.")
        word, value, unit = match.group(1), float(match.group(2)), match.group(3)
    else:
        value, unit, word = float(match.group(1)), match.group(2), match.group(3)
    value_mm = value * UNIT_TO_MM[unit]
    if not 0.1 <= value_mm <= 100000:
        raise ValueError("The known measurement must be between 0.1 mm and 100 m.")
    dimension = DIMENSION_NAMES[word]
    return frame.index(dimension), dimension, value_mm


def mesh_from_glb_for_edit(model_path: Path, metadata: ScaleMetadata) -> trimesh.Trimesh:
    mesh = trimesh.load(model_path, force="mesh")
    if metadata.status == "calibrated":
        mesh.apply_scale(1000.0)
    return mesh


def write_stl(mesh: trimesh.Trimesh, stl_path: Path, frame: AxisFrame, scale: float = 1.0) -> None:
    """Manufacturing export: Z-up STL in the mesh's units multiplied by ``scale`` (callers pass 1000 for metres->mm)."""
    stl_mesh = manufacturing_copy(mesh, frame)
    if scale != 1.0:
        stl_mesh.apply_scale(scale)
    stl_mesh.export(stl_path, file_type="stl")


def export_manufacturing_mesh(mesh_mm: trimesh.Trimesh, label: str, models_dir: Path, metadata: ScaleMetadata, center: bool = False) -> tuple[str, Path]:
    models_dir.mkdir(parents=True, exist_ok=True)
    normalized_mm = normalize_and_validate(mesh_mm, center=center)
    filename = f"{slugify(label)}-{str(int(time.time() * 1000))[-7:]}.glb"
    glb_path = models_dir / filename
    glb_mesh = normalized_mm.copy()
    glb_mesh.apply_scale(0.001)
    glb_mesh.export(glb_path, file_type="glb")
    write_stl(normalized_mm, glb_path.with_suffix(".stl"), metadata.frame)
    save_scale_metadata(glb_path, metadata)
    return filename, glb_path


def calibrate_mesh(source_glb: Path, measurement: str) -> tuple[trimesh.Trimesh, ScaleMetadata]:
    raw = trimesh.load(source_glb, force="mesh")
    previous = load_scale_metadata(source_glb)
    frame = previous.frame
    axis, axis_name, value_mm = parse_known_measurement(measurement, frame)
    current = float(raw.extents[axis])
    if current <= 0:
        raise ValueError(f"The model has no measurable {axis_name}.")
    raw.apply_scale(value_mm / current)
    # The frame used for this calibration is recorded explicitly so it is never guessed again later.
    metadata = ScaleMetadata(
        status="calibrated",
        calibrated_axis=axis_name,
        calibrated_value_mm=round(value_mm, 6),
        source_measurement=measurement.strip(),
        up_axis=frame.up_name,
    )
    return raw, metadata
