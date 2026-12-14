from __future__ import annotations

import base64
import hashlib
import json
import logging
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from .axes import Y_UP
from .mesh_factory import export_glb, export_trimesh, infer_preset
from .mesh_editing import validate_for_print
from .reconstruction_debug import assess_reconstruction, save_debug_record
from .environment import staging_mock_allowed
from .paid_test_gate import record_submission, reserve_before_submission


LOGGER = logging.getLogger("uvicorn.error.dragonfly.reconstruction")

# Replicate's CDN rejects the default Python urllib User-Agent with HTTP 403;
# explicit User-Agent and Accept headers were verified to return HTTP 200.
USER_AGENT = "DragonFly-GeometryBackend/0.4 (+https://github.com/DjMuepo/DragonFly)"


def _memory_rss_mib() -> float | None:
    try:
        for line in Path("/proc/self/status").read_text(encoding="ascii").splitlines():
            if line.startswith("VmRSS:"):
                return round(int(line.split()[1]) / 1024, 1)
    except (OSError, ValueError):
        pass
    return None


def _log_provider_event(request: ReconstructionRequest, stage: str, **details) -> None:
    record = {"job_id": request.job_id, "stage": stage, "provider": "replicate-remote-gpu", "memory_rss_mib": _memory_rss_mib(), **details}
    LOGGER.info(
        "reconstruction_event %s",
        json.dumps(record, separators=(",", ":")),
    )
    if request.job_id and os.environ.get("EYE_RECONSTRUCTION_DEBUG", "1") == "1":
        try:
            save_debug_record(Path(__file__).resolve().parents[1] / "reconstruction_debug", request.job_id, record)
        except (OSError, ValueError):
            LOGGER.warning("Could not persist reconstruction diagnostics for job %s", request.job_id)


def _load_backend_env() -> None:
    env_path = Path(__file__).resolve().parents[1] / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


@dataclass(frozen=True)
class ReconstructionRequest:
    label: str
    confidence: float
    image_path: Path | None = None
    prompt: str | None = None
    quality_mode: str = "STANDARD"
    job_id: str | None = None
    preprocessing: dict | None = None


@dataclass(frozen=True)
class ReconstructionOutput:
    engine: str
    model_name: str
    model_path: Path
    stl_name: str | None = None
    stl_path: Path | None = None
    detected_family: str = "object"
    notes: str = ""
    provider_kind: str = "procedural_fallback"
    validation: dict | None = None
    reconstruction_quality: dict | None = None


class ReconstructionProvider(Protocol):
    name: str

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        ...


class ProceduralProvider:
    name = "procedural-parametric"

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        model_name, model_path = export_glb(request.label, models_dir, prompt=request.prompt)
        return ReconstructionOutput(
            engine=self.name,
            model_name=model_name,
            model_path=model_path,
            stl_name=model_path.with_suffix(".stl").name,
            stl_path=model_path.with_suffix(".stl"),
            detected_family=infer_preset(request.label),
            notes="Validated procedural geometry generated as the guaranteed alpha fallback.",
            provider_kind="procedural_fallback",
        )


class StagingMockProvider:
    name = "mock-test"

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        if not staging_mock_allowed() or os.environ.get("EYE_ENABLE_MOCK_PROVIDER") != "1":
            raise RuntimeError("Mock reconstruction is restricted to explicitly enabled staging/test environments.")
        generated = ProceduralProvider().generate(request, models_dir)
        return ReconstructionOutput(
            engine=self.name,
            model_name=generated.model_name,
            model_path=generated.model_path,
            stl_name=generated.stl_name,
            stl_path=generated.stl_path,
            detected_family=generated.detected_family,
            notes="TEST DATA: deterministic mock geometry; no AI prediction was called.",
            provider_kind="mock_test",
            validation=generated.validation,
            reconstruction_quality={"status": "warning", "fidelity_verified": False, "warnings": ["This is deterministic staging test data, not an AI reconstruction."], "limitation": "Mock provider only."},
        )


class UnavailableExternalProvider:
    """Reserved adapter point for Stable Fast 3D, TripoSR, TRELLIS, or Hunyuan3D."""

    def __init__(self, name: str):
        self.name = name

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        raise RuntimeError(f"{self.name} is not configured")


class TripoSRProvider:
    name = "triposr"

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        if request.image_path is None or not request.image_path.exists():
            raise ValueError("TripoSR requires an uploaded source image")
        try:
            source_dir = os.environ.get("EYE_TRIPOSR_SOURCE", "/opt/triposr")
            if source_dir not in sys.path:
                sys.path.insert(0, source_dir)
            import torch
            from PIL import Image
            from rembg import new_session
            from tsr.system import TSR
            from tsr.utils import remove_background, resize_foreground
        except ImportError as error:
            raise RuntimeError("TripoSR is not installed. Install requirements-ai.txt in a Python 3.11 environment.") from error

        device = "cuda" if torch.cuda.is_available() else "cpu"
        if device == "cpu" and os.environ.get("EYE_ALLOW_CPU_TRIPOSR") != "1":
            raise RuntimeError(
                "TripoSR requires a CUDA GPU for this deployment. CPU inference is experimental and disabled because it can exhaust "
                "the API worker; set EYE_ALLOW_CPU_TRIPOSR=1 only in a separately sized worker."
            )
        model = TSR.from_pretrained("stabilityai/TripoSR", config_name="config.yaml", weight_name="model.ckpt").to(device)
        model.renderer.set_chunk_size(8192 if device == "cuda" else 2048)
        image = resize_foreground(remove_background(Image.open(request.image_path).convert("RGB"), new_session()), 0.85)
        scene_codes = model(image, device=device)
        mesh = model.extract_mesh(scene_codes, has_vertex_color=False, resolution=256 if device == "cuda" else 128)[0]
        model_name, model_path = export_trimesh(mesh, request.label, models_dir, stl_frame=Y_UP)
        return ReconstructionOutput(
            engine=self.name,
            model_name=model_name,
            model_path=model_path,
            stl_name=model_path.with_suffix(".stl").name,
            stl_path=model_path.with_suffix(".stl"),
            detected_family=infer_preset(request.label),
            notes=f"TripoSR image reconstruction completed on {device}.",
            provider_kind="ai",
        )


class DPTDepthMeshProvider:
    name = "dpt-depth-mesh"

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        if request.image_path is None or not request.image_path.exists():
            raise ValueError("DPT reconstruction requires an uploaded source image")
        try:
            import numpy as np
            import torch
            import torch.nn.functional as functional
            import trimesh
            from PIL import Image
            from transformers import DPTForDepthEstimation, DPTImageProcessor
        except ImportError as error:
            raise RuntimeError("DPT reconstruction dependencies are not installed") from error

        model_id = os.environ.get("EYE_DPT_MODEL", "Intel/dpt-hybrid-midas")
        image = Image.open(request.image_path).convert("RGB")
        processor = DPTImageProcessor.from_pretrained(model_id)
        model = DPTForDepthEstimation.from_pretrained(model_id).to("cpu").eval()
        inputs = processor(images=image, return_tensors="pt")
        with torch.no_grad():
            prediction = model(**inputs).predicted_depth
        depth = functional.interpolate(
            prediction.unsqueeze(1), size=(96, 96), mode="bicubic", align_corners=False
        ).squeeze().cpu().numpy()
        low, high = np.percentile(depth, [2, 98])
        normalized = np.clip((depth - low) / max(high - low, 1e-6), 0.0, 1.0)
        height, width = normalized.shape
        object_width = 80.0
        object_height = object_width * image.height / max(image.width, 1)
        relief_depth = 20.0
        backing_thickness = 2.0
        xs = np.linspace(-object_width / 2, object_width / 2, width)
        ys = np.linspace(object_height / 2, -object_height / 2, height)
        grid_x, grid_y = np.meshgrid(xs, ys)
        front = np.column_stack(
            (grid_x.ravel(), grid_y.ravel(), backing_thickness + normalized.ravel() * (relief_depth - backing_thickness))
        )
        back = front.copy()
        back[:, 2] = 0.0
        vertices = np.vstack((front, back))
        front_faces = []
        for row in range(height - 1):
            for column in range(width - 1):
                top_left = row * width + column
                top_right = top_left + 1
                bottom_left = top_left + width
                bottom_right = bottom_left + 1
                front_faces.extend(((top_left, bottom_left, top_right), (top_right, bottom_left, bottom_right)))
        face_count = len(front)
        back_faces = [(c + face_count, b + face_count, a + face_count) for a, b, c in front_faces]
        boundary = (
            list(range(width))
            + [row * width + width - 1 for row in range(1, height)]
            + list(range((height - 1) * width + width - 2, (height - 1) * width - 1, -1))
            + [row * width for row in range(height - 2, 0, -1)]
        )
        side_faces = []
        for index, current in enumerate(boundary):
            following = boundary[(index + 1) % len(boundary)]
            side_faces.extend(
                ((current, current + face_count, following), (following, current + face_count, following + face_count))
            )
        mesh = trimesh.Trimesh(vertices=vertices, faces=front_faces + back_faces + side_faces, process=True)
        model_name, model_path = export_trimesh(mesh, request.label, models_dir, stl_frame=Y_UP)
        return ReconstructionOutput(
            engine=self.name,
            model_name=model_name,
            model_path=model_path,
            stl_name=model_path.with_suffix(".stl").name,
            stl_path=model_path.with_suffix(".stl"),
            detected_family=infer_preset(request.label),
            notes=f"AI depth reconstruction completed on CPU with {model_id}.",
            provider_kind="ai",
        )


class ReplicateGPUProvider:
    """Remote hosted-GPU single-image reconstruction via the Replicate API.

    Requires REPLICATE_API_TOKEN. Model defaults to a maintained Hunyuan3D-2
    version on Replicate; override with EYE_REPLICATE_MODEL_VERSION.
    """

    name = "replicate-remote-gpu"
    _API_BASE = "https://api.replicate.com/v1"

    def generate(self, request: ReconstructionRequest, models_dir: Path) -> ReconstructionOutput:
        _load_backend_env()
        if request.image_path is None or not request.image_path.exists():
            raise ValueError("Remote GPU reconstruction requires an uploaded source image")
        token = os.environ.get("REPLICATE_API_TOKEN", "").strip()
        if not token:
            raise RuntimeError(
                "REPLICATE_API_TOKEN is not set. Create an account at https://replicate.com, "
                "generate an API token at https://replicate.com/account/api-tokens, and set "
                "REPLICATE_API_TOKEN in the backend environment."
            )
        model_ref = os.environ.get("EYE_REPLICATE_MODEL_VERSION", "").strip()
        if not model_ref:
            raise RuntimeError(
                "EYE_REPLICATE_MODEL_VERSION is not set. Pick a maintained image-to-3D model version id "
                "from https://replicate.com/explore (for example a Hunyuan3D-2, TRELLIS, or Stable Fast 3D "
                "model) and set EYE_REPLICATE_MODEL_VERSION."
            )

        image_data_url = self._encode_image(request.image_path, request)
        prediction_path, prediction_body, model_name = self._prediction_request(model_ref, image_data_url)
        _log_provider_event(request, "replicate_request_started", input_bytes=request.image_path.stat().st_size, input_mime=mimetypes.guess_type(str(request.image_path))[0] or "image/jpeg", model=model_name, model_reference=model_ref, version=prediction_body["version"], parameters={key: value for key, value in prediction_body["input"].items() if key != "image"}, preprocessing=request.preprocessing)
        # Controlled test: atomically consume the persisted global allowance immediately
        # before the prediction POST. It is never restored automatically after this point,
        # even on ambiguous network failures (reconcile manually in the Replicate dashboard).
        reservation_id = reserve_before_submission(request.job_id)
        prediction = self._request(
            "POST",
            prediction_path,
            token,
            prediction_body,
        )
        prediction_url = prediction["urls"]["get"]
        prediction_id = str(prediction.get("id", "unknown"))
        record_submission(reservation_id, prediction_id, model_ref)
        _log_provider_event(request, "replicate_prediction_created", prediction_id=prediction_id, prediction_status=prediction.get("status"))

        timeout_seconds = int(os.environ.get("EYE_REPLICATE_TIMEOUT_SECONDS", "600"))
        deadline = time.time() + timeout_seconds
        last_status = None
        while prediction.get("status") not in {"succeeded", "failed", "canceled"}:
            if time.time() > deadline:
                # Cost safety: the polling deadline alone does not stop billing on
                # Replicate's side, so explicitly request cancellation before failing.
                cancel_result = self._cancel_prediction(prediction, token)
                _log_provider_event(request, "replicate_prediction_timeout", prediction_id=prediction_id, timeout_seconds=timeout_seconds, cancel=cancel_result)
                raise RuntimeError(
                    f"Replicate prediction timed out after {timeout_seconds} seconds; "
                    f"remote cancellation {cancel_result} (verify terminal status and billed cost in the Replicate dashboard)"
                )
            time.sleep(3)
            prediction = self._request("GET", prediction_url, token, None, absolute=True)
            if prediction.get("status") != last_status:
                last_status = prediction.get("status")
                _log_provider_event(request, "replicate_prediction_status", prediction_id=prediction_id, prediction_status=last_status)

        if prediction.get("status") != "succeeded":
            raise RuntimeError(f"Replicate prediction failed: {prediction.get('error') or prediction.get('status')}")
        _log_provider_event(request, "replicate_prediction_complete", prediction_id=prediction_id, prediction_status=prediction.get("status"))

        mesh_url = self._find_mesh_url(prediction.get("output"))
        if not mesh_url:
            _log_provider_event(request, "replicate_output_parse_failed", prediction_id=prediction_id, output_type=type(prediction.get("output")).__name__)
            raise RuntimeError("Replicate prediction succeeded but returned no mesh output")

        parsed_name = Path(urllib.parse.urlparse(mesh_url).path).name or "replicate-mesh.glb"
        local_path = models_dir / f"_remote_{parsed_name}"
        _log_provider_event(request, "replicate_output_parsed", prediction_id=prediction_id, output_extension=Path(parsed_name).suffix.lower(), output_host=urllib.parse.urlparse(mesh_url).hostname)
        if request.job_id and os.environ.get("EYE_RECONSTRUCTION_DEBUG", "1") == "1":
            try:
                save_debug_record(Path(__file__).resolve().parents[1] / "reconstruction_debug", request.job_id, {"returned_asset_url": mesh_url})
            except (OSError, ValueError):
                LOGGER.warning("Could not persist asset diagnostics for job %s", request.job_id)
        with urllib.request.urlopen(urllib.request.Request(mesh_url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"}), timeout=int(os.environ.get("EYE_REPLICATE_REQUEST_TIMEOUT_SECONDS", "60"))) as response:
            local_path.write_bytes(response.read())
        _log_provider_event(request, "replicate_output_downloaded", prediction_id=prediction_id, downloaded_bytes=local_path.stat().st_size)
        import trimesh

        loaded = trimesh.load(local_path)
        if isinstance(loaded, trimesh.Scene):
            geometry_object_count = len(loaded.geometry)
            mesh = loaded.to_geometry() if hasattr(loaded, "to_geometry") else trimesh.util.concatenate(tuple(loaded.dump()))
        else:
            geometry_object_count = 1
            mesh = loaded
        local_path.unlink(missing_ok=True)

        model_name, model_path = export_trimesh(mesh, request.label, models_dir, stl_frame=Y_UP)
        validation = validate_for_print(mesh, "unknown", Y_UP)
        reconstruction_quality = assess_reconstruction(mesh, geometry_object_count=geometry_object_count)
        _log_provider_event(request, "mesh_exported", prediction_id=prediction_id, model_name=model_name, glb_bytes=model_path.stat().st_size, stl_bytes=model_path.with_suffix(".stl").stat().st_size, watertight=validation["watertight"], reconstruction_quality=reconstruction_quality, status="ok")
        return ReconstructionOutput(
            engine=self.name,
            model_name=model_name,
            model_path=model_path,
            stl_name=model_path.with_suffix(".stl").name,
            stl_path=model_path.with_suffix(".stl"),
            detected_family=infer_preset(request.label),
            notes=f"Remote GPU reconstruction completed via Replicate ({model_name}).",
            provider_kind="ai",
            validation=validation,
            reconstruction_quality=reconstruction_quality,
        )

    @classmethod
    def _cancel_prediction(cls, prediction: dict, token: str) -> str:
        cancel_url = (prediction.get("urls") or {}).get("cancel")
        if not cancel_url:
            return "unavailable (no cancel URL on prediction)"
        try:
            cls._request("POST", cancel_url, token, None, absolute=True)
        except (RuntimeError, OSError) as cancel_error:
            return f"failed ({cancel_error})"
        return "requested"

    @staticmethod
    def _prediction_request(model_ref: str, image_data_url: str) -> tuple[str, dict, str]:
        if ":" in model_ref and "/" in model_ref.split(":", 1)[0]:
            model_slug, _version = model_ref.split(":", 1)
            return "/predictions", {"version": _version, "input": {"image": image_data_url}}, model_slug
        return "/predictions", {"version": model_ref, "input": {"image": image_data_url}}, model_ref[:12]

    @staticmethod
    def _encode_image(image_path: Path, request: ReconstructionRequest | None = None) -> str:
        mime = mimetypes.guess_type(str(image_path))[0] or "image/jpeg"
        image_bytes = image_path.read_bytes()
        if request is not None:
            from PIL import Image

            with Image.open(image_path) as image:
                dimensions = image.size
                image_mode = image.mode
            if request.job_id and os.environ.get("EYE_RECONSTRUCTION_DEBUG", "1") == "1":
                try:
                    save_debug_record(Path(__file__).resolve().parents[1] / "reconstruction_debug", request.job_id, {"preprocessing": request.preprocessing, "submitted_dimensions": dimensions, "submitted_mode": image_mode, "submitted_mime": mime}, image_bytes, image_path.suffix)
                except (OSError, ValueError):
                    LOGGER.warning("Could not capture submitted image for job %s", request.job_id)
            _log_provider_event(request, "submitted_image", image_sha256=hashlib.sha256(image_bytes).hexdigest(), submitted_dimensions=dimensions, submitted_mode=image_mode, submitted_mime=mime)
        encoded = base64.b64encode(image_bytes).decode("ascii")
        return f"data:{mime};base64,{encoded}"

    @staticmethod
    def _find_mesh_url(output) -> str | None:
        if isinstance(output, dict) and "mesh" in output:
            mesh = output["mesh"]
            if isinstance(mesh, str):
                return mesh
            found = ReplicateGPUProvider._find_mesh_url(mesh)
            if found:
                return found
        candidates: list[str] = []

        def collect(value):
            if isinstance(value, str):
                candidates.append(value)
            elif isinstance(value, dict):
                for item in value.values():
                    collect(item)
            elif isinstance(value, list):
                for item in value:
                    collect(item)

        collect(output)
        for url in candidates:
            path = urllib.parse.urlparse(url).path.lower()
            if path.endswith((".glb", ".obj", ".ply")):
                return url
        return candidates[0] if candidates else None

    @classmethod
    def _request(cls, method: str, path: str, token: str, body: dict | None, absolute: bool = False):
        import json

        url = path if absolute else f"{cls._API_BASE}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", f"Bearer {token.strip()}")
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        req.add_header("Accept", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=int(os.environ.get("EYE_REPLICATE_REQUEST_TIMEOUT_SECONDS", "60"))) as response:
                response_body = response.read()
        except ValueError:
            raise RuntimeError("Replicate request could not be sent. Check the backend REPLICATE_API_TOKEN setting.") from None
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
                detail = payload.get("detail") or payload.get("title") or raw
            except json.JSONDecodeError:
                detail = raw or error.reason
            raise RuntimeError(f"Replicate API error {error.code}: {detail}") from error
        return json.loads(response_body)


def select_provider() -> ReconstructionProvider:
    _load_backend_env()
    requested = os.environ.get("EYE_RECONSTRUCTION_PROVIDER", "dpt-depth-mesh").strip().lower()
    if requested in {"mock-test", "mock"}:
        if os.environ.get("EYE_ENABLE_MOCK_PROVIDER") != "1" or not staging_mock_allowed():
            raise RuntimeError("Mock reconstruction is restricted to explicitly enabled staging/test environments.")
        return StagingMockProvider()
    if requested in {"", "procedural", "parametric"}:
        return ProceduralProvider()
    if requested == "triposr":
        return TripoSRProvider()
    if requested in {"dpt", "dpt-depth-mesh"}:
        return DPTDepthMeshProvider()
    if requested in {"replicate", "remote-gpu", "hunyuan3d", "trellis"}:
        return ReplicateGPUProvider()
    return UnavailableExternalProvider(requested)


def reconstruct(request: ReconstructionRequest, models_dir: Path, allow_procedural_fallback: bool = False) -> ReconstructionOutput:
    provider = select_provider()
    try:
        return provider.generate(request, models_dir)
    except Exception as error:
        if not allow_procedural_fallback:
            raise RuntimeError(f"{provider.name} reconstruction failed: {error}") from error
        fallback = ProceduralProvider().generate(request, models_dir)
        return ReconstructionOutput(
            **{**fallback.__dict__, "notes": f"{fallback.notes} Requested provider '{provider.name}' failed: {error}"}
        )

PROVIDER_CAPABILITIES = {
    "replicate-remote-gpu": {"max_source_images": 1, "multi_view_inference": False, "accepts_alpha": False, "preferred_background": "neutral_gray", "input_format": "jpeg_data_url", "paid": True},
    "triposr": {"max_source_images": 1, "multi_view_inference": False, "accepts_alpha": True, "preferred_background": "neutral_gray", "input_format": "image_file", "paid": False},
    "dpt-depth-mesh": {"max_source_images": 1, "multi_view_inference": False, "accepts_alpha": False, "preferred_background": "white_or_neutral", "input_format": "image_file", "paid": False},
    "mock-test": {"max_source_images": 1, "multi_view_inference": False, "accepts_alpha": False, "preferred_background": "neutral_gray", "input_format": "image_file", "paid": False},
    "procedural-parametric": {"max_source_images": 0, "multi_view_inference": False, "accepts_alpha": False, "preferred_background": "n/a", "input_format": "none", "paid": False},
}


def provider_capabilities() -> dict:
    """Capabilities of the *configured* provider, verified from the provider implementations (each reads exactly one image)."""
    try:
        name = select_provider().name
    except RuntimeError:
        name = os.environ.get("EYE_RECONSTRUCTION_PROVIDER", "unknown")
    caps = PROVIDER_CAPABILITIES.get(name, {"max_source_images": 1, "multi_view_inference": False, "accepts_alpha": False, "preferred_background": "neutral_gray", "input_format": "unknown", "paid": False})
    return {"provider": name, **caps}
