"""Viewer-recovery regression tests: completed reconstruction to preview, no
duplicate submissions, ownership enforcement, signed-URL recovery, and the
geometry-object vs connected-component quality report.

All inference is mocked; no paid requests are made.

Run: PYTHONPATH=. python tests/viewer_recovery_test.py
"""
import io
import os
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import trimesh
from PIL import Image

DATA_DIR = tempfile.mkdtemp(prefix="dragonfly-viewer-recovery-")
os.environ.update(
    EYE_DATA_DIR=DATA_DIR,
    EYE_STORAGE_DURABLE="1",
    EYE_SIGNING_SECRET="test-signing-secret",
    EYE_REQUIRE_DURABLE_STORAGE="1",
    EYE_UPLOAD_MAX_BYTES=str(2 * 1024 * 1024),
    EYE_DAILY_RECONSTRUCTION_QUOTA_PER_USER="5",
    EYE_DAILY_RECONSTRUCTION_QUOTA_PER_GUEST="2",
)

from fastapi.testclient import TestClient  # noqa: E402

import app.runtime as runtime  # noqa: E402
runtime.migrate_legacy_storage = lambda settings: {"copied_files": 0, "conflicts": 0, "database_copied": False}
import app.main as main  # noqa: E402
from app.providers import ReconstructionOutput, ReplicateGPUProvider  # noqa: E402
from app.reconstruction_debug import assess_reconstruction  # noqa: E402

PROVIDER_CALLS = []


class FakeProvider:
    name = "replicate-remote-gpu"


def disconnected_mesh():
    first = trimesh.creation.cylinder(radius=0.03, height=0.1, sections=48)
    second = trimesh.creation.cylinder(radius=0.03, height=0.1, sections=48)
    second.apply_translation([0.2, 0.0, 0.0])
    return trimesh.util.concatenate([first, second])


def fake_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    from app.mesh_factory import export_trimesh
    mesh = disconnected_mesh()
    name, path = export_trimesh(mesh, request.label, models_dir)
    return ReconstructionOutput(
        engine="replicate-remote-gpu", model_name=name, model_path=path,
        stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"),
        detected_family="bottle", notes="mock", provider_kind="ai", validation=None,
        reconstruction_quality=assess_reconstruction(mesh, geometry_object_count=1),
    )


main.reconstruct = fake_reconstruct
main.select_provider = lambda: FakeProvider()
client = TestClient(main.app)
RUNTIME = main.RUNTIME


def photo_bytes() -> bytes:
    import numpy as np
    pixels = np.random.default_rng(7).integers(0, 255, (480, 640, 3), dtype="uint8")
    buffer = io.BytesIO()
    Image.fromarray(pixels).save(buffer, format="JPEG")
    return buffer.getvalue()


def auth(token):
    return {"Authorization": f"Bearer {token}"}


def wait_done(job_id, token):
    for _ in range(100):
        response = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(token))
        assert response.status_code == 200, response.text
        payload = response.json()
        if payload["status"] in ("done", "error"):
            return payload
        time.sleep(0.05)
    raise AssertionError("job never finished")


# --- Quality report: geometry objects vs connected components; model preserved.
mesh = disconnected_mesh()
faces_before = len(mesh.faces)
report = assess_reconstruction(mesh, geometry_object_count=1)
assert len(mesh.faces) == faces_before, "assessment must not modify the mesh"
assert report["geometry_object_count"] == 1
assert report["connected_component_count"] == 2
assert report["connected_surface_count"] == 2, "legacy key preserved"
assert report["large_disconnected_surfaces"] == 2
assert report["status"] == "warning"
disconnected_warning = next(w for w in report["warnings"] if "not connected" in w)
assert "still viewable" in disconnected_warning, "warning must not block or discourage preview"
assert "retake the photo" not in disconnected_warning.lower()
assert report["capture_guidance"], "warnings must come with capture guidance"
assert any("Transparent" in tip for tip in report["capture_guidance"])
assert any("Reflective" in tip or "reflective" in tip for tip in report["capture_guidance"])
assert any("lighting" in tip.lower() for tip in report["capture_guidance"])
assert any("angle" in tip.lower() for tip in report["capture_guidance"])
clean_report = assess_reconstruction(trimesh.creation.box(extents=(20, 30, 40)), geometry_object_count=1)
assert clean_report["status"] == "not_flagged" and clean_report["capture_guidance"] == []

# --- Scene flattening in the Replicate provider: counts GLB geometry objects.
with tempfile.TemporaryDirectory() as temporary:
    scene = trimesh.Scene()
    scene.add_geometry(trimesh.creation.box(extents=(1, 1, 1)), geom_name="a")
    shifted = trimesh.creation.box(extents=(1, 1, 1))
    shifted.apply_translation([5, 0, 0])
    scene.add_geometry(shifted, geom_name="b")
    asset = Path(temporary) / "scene.glb"
    scene.export(asset)
    image_path = Path(temporary) / "src.png"
    Image.new("RGB", (320, 240), "white").save(image_path)
    prediction = {"id": "p1", "status": "succeeded", "urls": {"get": "https://example.invalid/p"}, "output": {"mesh": asset.as_uri()}}
    from app.providers import ReconstructionRequest
    with patch.dict(os.environ, {"REPLICATE_API_TOKEN": "test-only", "EYE_REPLICATE_MODEL_VERSION": "owner/model:v", "EYE_RECONSTRUCTION_DEBUG": "0", "EYE_PAID_TEST_MODE": "0"}), \
         patch.object(ReplicateGPUProvider, "_request", return_value=prediction):
        output = ReplicateGPUProvider().generate(ReconstructionRequest(label="bottle", confidence=0.7, image_path=image_path, job_id=None), Path(temporary))
    assert output.reconstruction_quality["geometry_object_count"] == 2
    assert output.reconstruction_quality["connected_component_count"] == 2
    assert output.model_path.is_file() and output.stl_path.is_file()

# --- Completed reconstruction to interactive preview, exactly one provider call.
response = client.post("/v1/auth/signup", json={"email": "owner@example.com", "password": "correct horse battery", "name": "Owner"})
owner_token = response.json()["token"]
response = client.post("/v1/auth/signup", json={"email": "intruder@example.com", "password": "correct horse battery", "name": "Intruder"})
intruder_token = response.json()["token"]

submit = client.post(
    "/v1/geometry/generate-from-image",
    headers={**auth(owner_token), "Idempotency-Key": "viewer-key-1"},
    data={"label": "bottle"},
    files={"image": ("scan.jpg", photo_bytes(), "image/jpeg")},
)
assert submit.status_code == 202, submit.text
job_id = submit.json()["job_id"]
done = wait_done(job_id, owner_token)
assert done["status"] == "done", done
result = done["result"]
assert result["project_id"] and result["revision_id"]
assert result["model_url"].startswith("http") and "/v1/projects/" in result["model_url"]
assert result["stl_download_url"] and result["stl_download_url"].endswith(".stl")
assert result["reconstruction_quality"]["connected_component_count"] == 2
calls_after_completion = len(PROVIDER_CALLS)
assert calls_after_completion == 1

# Saved project reopening / page refresh: job status, idempotency replay, and
# project fetch must all succeed without any new provider invocation.
replay = client.post(
    "/v1/geometry/generate-from-image",
    headers={**auth(owner_token), "Idempotency-Key": "viewer-key-1"},
    data={"label": "bottle"},
    files={"image": ("scan.jpg", photo_bytes(), "image/jpeg")},
)
assert replay.status_code == 202 and replay.json()["replayed"] is True
assert replay.json()["result"]["model_url"] == result["model_url"]
recovered = client.get("/v1/geometry/idempotency", headers={**auth(owner_token), "Idempotency-Key": "viewer-key-1"})
assert recovered.status_code == 200 and recovered.json()["replayed"] is True
for _ in range(3):
    status = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(owner_token))
    assert status.status_code == 200 and status.json()["status"] == "done"
assert len(PROVIDER_CALLS) == calls_after_completion, "status/replay/recovery must never re-run the provider"

# Project revision is available and exposes warnings for the preview screen.
project_id = result["project_id"]
project = client.get(f"/v1/projects/{project_id}", headers=auth(owner_token)).json()["project"]
assert project["revision_count"] == 1
revision = project["revisions"][0]
assert revision["available"] is True and revision["unavailable_reason"] is None
assert revision["model_url"] == result["model_url"]
assert any("not connected" in warning for warning in revision["warnings"])

# --- Authentication and ownership enforcement on artifact retrieval.
from urllib.parse import urlparse
model_path = urlparse(result["model_url"]).path
stl_path = urlparse(result["stl_download_url"]).path
assert client.get(model_path, headers=auth(owner_token)).status_code == 200
owner_model = client.get(model_path, headers=auth(owner_token))
assert owner_model.headers["content-type"].startswith("model/gltf-binary")
assert len(owner_model.content) > 1000
stl_response = client.get(stl_path, headers=auth(owner_token))
assert stl_response.status_code == 200 and stl_response.headers["content-type"].startswith("model/stl")
assert client.get(model_path).status_code == 401, "anonymous access must be rejected"
assert client.get(model_path, headers=auth(intruder_token)).status_code == 404, "other accounts must not see the artifact"
assert client.get(f"/v1/projects/{project_id}", headers=auth(intruder_token)).status_code == 404

# --- Expired signed URL recovery on the direct model route.
model_name = result["model_name"]
artifacts = main.RUNTIME.artifacts
expired = int(time.time()) - 10
expired_sig = artifacts._signature(model_name, expired)
direct = f"/v1/geometry/models/{model_name}"
assert client.get(f"{direct}?exp={expired}&sig={expired_sig}").status_code == 404, "expired signature must be rejected"
assert client.get(f"{direct}?exp={expired}&sig=forged").status_code == 404
fresh_query = artifacts.signed_query(model_name)
assert client.get(f"{direct}?{fresh_query}").status_code == 200, "a re-issued signature must recover access"
assert client.get(direct, headers=auth(owner_token)).status_code == 200, "the owner can always recover without a signature"
assert client.get(direct, headers=auth(intruder_token)).status_code == 404

# --- A failed job stays failed: no automatic resubmission from status polling.
original = main.reconstruct
def failing_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    raise RuntimeError("mock provider failure")
main.reconstruct = failing_reconstruct
try:
    failed_submit = client.post(
        "/v1/geometry/generate-from-image",
        headers={**auth(owner_token), "Idempotency-Key": "viewer-key-2"},
        data={"label": "bottle"},
        files={"image": ("scan.jpg", photo_bytes(), "image/jpeg")},
    )
    assert failed_submit.status_code == 202
    failed = wait_done(failed_submit.json()["job_id"], owner_token)
    assert failed["status"] == "error" and failed["error_code"] in ("provider_outcome_unknown", "provider_failed")
    failures = len(PROVIDER_CALLS)
    for _ in range(3):
        again = client.get(f"/v1/geometry/jobs/{failed_submit.json()['job_id']}", headers=auth(owner_token))
        assert again.status_code == 200 and again.json()["status"] == "error"
    assert len(PROVIDER_CALLS) == failures, "polling a failed job must never retry the provider"
finally:
    main.reconstruct = original

print("viewer recovery PASS")
