"""Phase 3 endpoints: photo checks, geometry analysis, component preview/cleanup, orientation and quality report.

Installed from main.py so these routes share the same runtime, auth, jobs and project service.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
from io import BytesIO
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import urlparse

import numpy as np
import trimesh
from fastapi import BackgroundTasks, Depends, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import geometry_analysis as ga
from . import image_intelligence as ii
from . import orientation as ori
from .mesh_editing import validate_for_print
from .precision_thickness import estimate_thickness, thickness_preview, MIN_THRESHOLD_MM, MAX_THRESHOLD_MM
from .local_inspection import selected_sample, inspection_scene, smoothing_trial
from .local_thickening import thickening_trial
from .geometry_repair import plan_repair, repair_fingerprint
from .region_edit import plan_region, region_fingerprint
from .mesh_factory import infer_preset, slugify
from .physical_units import load_scale_metadata, save_scale_metadata, write_stl
from .projects import ProjectError
from .providers import ReconstructionOutput, provider_capabilities

HEAVY = threading.Semaphore(1)
# One heavy geometry task at a time keeps the 512 MB instance safe. Instead of rejecting every overlapping request
# immediately, a few callers may wait briefly for the slot (they hold no mesh memory while waiting); anything beyond
# that is told to retry after a short, explicit delay so clients can back off without guessing.
HEAVY_WAIT_SECONDS = float(os.environ.get("EYE_GEOMETRY_BUSY_WAIT_SECONDS", "1.5"))
HEAVY_MAX_WAITERS = int(os.environ.get("EYE_GEOMETRY_BUSY_MAX_WAITERS", "2"))
HEAVY_RETRY_AFTER_SECONDS = int(os.environ.get("EYE_GEOMETRY_BUSY_RETRY_AFTER_SECONDS", "2"))
_WAITERS = 0
_WAITERS_LOCK = threading.Lock()
PHOTO_MAX_BYTES_FALLBACK = 12 * 1024 * 1024


def acquire_heavy(wait_seconds: float | None = None) -> bool:
    """Take the heavy slot, waiting at most ``wait_seconds`` if at most ``HEAVY_MAX_WAITERS`` are already waiting."""
    global _WAITERS
    if HEAVY.acquire(blocking=False):
        return True
    wait = HEAVY_WAIT_SECONDS if wait_seconds is None else wait_seconds
    if wait <= 0:
        return False
    with _WAITERS_LOCK:
        if _WAITERS >= HEAVY_MAX_WAITERS:
            return False
        _WAITERS += 1
    try:
        return HEAVY.acquire(timeout=wait)
    finally:
        with _WAITERS_LOCK:
            _WAITERS -= 1


def busy_retry_after() -> int:
    with _WAITERS_LOCK:
        queued = _WAITERS
    return max(1, HEAVY_RETRY_AFTER_SECONDS * (1 + queued))


def raise_busy() -> None:
    seconds = busy_retry_after()
    raise HTTPException(
        status_code=429,
        detail={"code": "busy", "message": "The server is processing another geometry task. Try again in a moment.", "retry_after_seconds": seconds},
        headers={"Retry-After": str(seconds)},
    )


class CleanupRequest(BaseModel):
    label: str = "Object"
    model_url: str
    project_id: str
    base_revision_id: Optional[str] = None
    action: str = Field(default="remove", pattern="^(remove|keep)$")
    component_ids: list[str] = Field(default_factory=list, max_length=5000)
    recommended: bool = False
    confirm: bool = False
    allow_large_removal: bool = False


class OrientRequest(BaseModel):
    label: str = "Object"
    model_url: str
    project_id: str
    base_revision_id: Optional[str] = None
    source_up: Optional[str] = Field(default=None, pattern=r"^[+-][xyz]$")
    center: bool = False
    ground: bool = False
    confirm: bool = False


class RepairRequest(BaseModel):
    label: str = "Object"
    model_url: str
    project_id: str
    base_revision_id: str = Field(min_length=1)
    threshold_mm: float = Field(ge=MIN_THRESHOLD_MM, le=MAX_THRESHOLD_MM)
    sample_index: Optional[int] = Field(default=None, ge=0, lt=128)
    preview_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    confirm: bool = False


class RegionSpec(BaseModel):
    operation: Literal["smooth", "reduce_bump", "push_out", "push_in", "thicken"]
    point: tuple[float, float, float]
    normal: tuple[float, float, float]
    radius_mm: float = Field(ge=3, le=10)
    amount_mm: float = Field(ge=.05, le=.5)
    minimum_mm: float = Field(ge=.1, le=100)


class RegionPreviewRequest(BaseModel):
    revision_id: str = Field(min_length=1)
    spec: RegionSpec


class RegionEditRequest(BaseModel):
    label: str = "Object"
    model_url: str
    project_id: str
    base_revision_id: str = Field(min_length=1)
    spec: RegionSpec
    preview_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    confirm: bool = False


def _fail(status: int, code: str, message: str):
    raise HTTPException(status_code=status, detail={"code": code, "message": message})


def install(m) -> None:
    app, RUNTIME, PROJECTS, MODELS_DIR = m.app, m.RUNTIME, m.PROJECTS, m.MODELS_DIR
    optional_auth = m.optional_auth

    def required(auth=Depends(optional_auth)):
        if auth is None:
            raise HTTPException(status_code=401, detail="Sign in to continue.")
        return auth

    def resolve(auth, project_id: str, model_name: str, base_revision_id: str | None = None):
        filename = Path(model_name).name
        try:
            project, revision = PROJECTS.authorize_model(auth[0], filename, project_id)
        except ProjectError as error:
            raise HTTPException(status_code=error.status_code, detail=str(error)) from None
        if project is None or revision is None:
            raise HTTPException(status_code=404, detail="Model not found.")
        if base_revision_id and base_revision_id != revision["id"]:
            _fail(409, "revision_stale", "This model changed since you loaded it. Reload the project and try again.")
        PROJECTS.restore_sidecars(revision)
        path = MODELS_DIR / filename
        if not filename.lower().endswith(".glb") or not path.is_file():
            raise HTTPException(status_code=404, detail="The model file is unavailable.")
        return project, revision, path

    def analyse_path(path: Path):
        metadata = load_scale_metadata(path)
        loaded = ga.load_mesh_preserving(path)
        analysis = ga.analyze_mesh(loaded, metadata.status, 1000.0 if metadata.status == "calibrated" else None)
        frame = metadata.frame
        summary = analysis["summary"]
        extents = [summary["extents"][a] for a in "xyz"]
        summary["axis_frame"] = frame.describe()
        summary["labelled_extents"] = frame.dimensions(extents, 6)
        summary["labelled_dimensions_mm"] = frame.dimensions([e * 1000.0 for e in extents], 3) if metadata.status == "calibrated" else None
        return loaded, analysis, metadata

    def current_up(metadata) -> str:
        return "+" + metadata.frame.up_name

    def guarded(fn):
        if not acquire_heavy():
            raise_busy()
        try:
            return fn()
        except ga.GeometryAnalysisError as error:
            _fail(422, "geometry_unreadable", str(error))
        except ga.ComponentSelectionError as error:
            _fail(error.status_code, error.code, str(error))
        finally:
            # Released on success, on any error, and after a client disconnect (the work still runs to completion).
            HEAVY.release()

    @app.get("/v1/geometry/capabilities")
    def capabilities():
        caps = provider_capabilities()
        return {
            "provider": caps,
            "multi_view_inference": caps["multi_view_inference"],
            "note": "The reconstruction provider reads exactly one photo. Extra photos help you pick the best view but do not change the reconstruction." if not caps["multi_view_inference"] else "",
            "features": ["photo_check", "isolation_preview", "confirmed_crop", "geometry_analysis", "component_cleanup", "cleanup_plan", "orientation", "quality_report", "axis_frame", "busy_retry_after", "component_pick_overlay", "conservative_isolation_v2", "sampled_thickness_v1", "thin_sample_preview_v1", "bounded_repair_v1", "bounded_region_edit_v1"],
            "concurrency": {"heavy_slots": 1, "busy_wait_seconds": HEAVY_WAIT_SECONDS, "busy_max_waiters": HEAVY_MAX_WAITERS, "busy_retry_after_seconds": HEAVY_RETRY_AFTER_SECONDS},
        }

    @app.post("/v1/geometry/photo-check")
    async def photo_check(image: UploadFile = File(...), auth=Depends(optional_auth)):
        limit = getattr(RUNTIME.settings, "upload_max_bytes", PHOTO_MAX_BYTES_FALLBACK)
        content = await image.read(limit + 1)
        if not content or len(content) > limit:
            _fail(413, "image_too_large", "The photo is empty or exceeds the upload limit.")

        def work():
            started = time.time()
            try:
                picture = ii.open_oriented(content)
            except ii.IsolationError as error:
                _fail(400, error.code, str(error))
            seg = ii.segment(picture)
            quality = ii.quality_report(picture, seg)
            preview = base64.b64encode(ii.mask_preview_png(picture, seg)).decode("ascii")
            caps = provider_capabilities()
            return {
                "quality": quality,
                "isolation": {"status": seg["status"], "reasons": seg.get("reasons", []), "objects": seg.get("objects", 0), "coverage": seg.get("coverage"), "bbox": seg.get("bbox"), "preview_png_base64": preview},
                "provider": {"max_source_images": caps["max_source_images"], "multi_view_inference": caps["multi_view_inference"], "background": caps["preferred_background"]},
                "processing_ms": int((time.time() - started) * 1000),
            }
        return await run_in_threadpool(guarded, work)

    @app.post("/v1/geometry/isolation-preview")
    async def isolation_preview(image: UploadFile = File(...), crop_box: Optional[str] = Form(default=None), mask_background: bool = Form(default=False), auth=Depends(optional_auth)):
        """Show the confirmed isolation before provider-specific resizing/normalization. No job is created and no provider is called."""
        limit = getattr(RUNTIME.settings, "upload_max_bytes", PHOTO_MAX_BYTES_FALLBACK)
        content = await image.read(limit + 1)
        if not content or len(content) > limit:
            _fail(413, "image_too_large", "The photo is empty or exceeds the upload limit.")

        def work():
            started = time.time()
            try:
                box = ii.parse_crop_box(crop_box)
                submission, report = ii.isolate_for_submission(content, "confirmed", box, alpha=False, mask_background=mask_background)
            except ii.IsolationError as error:
                _fail(422 if error.code in {"isolation_uncertain", "crop_invalid"} else 400, error.code, str(error))
            return {
                "ok": True,
                "isolation": {k: v for k, v in report.items() if k != "mask"},
                "preview_png_base64": base64.b64encode(ii.submission_preview_png(submission)).decode("ascii"),
                "submission_bytes": len(submission),
                "original_preserved": True,
                "note": "This previews the isolated photo before normal resizing. A generation uses one photo; the original is kept unchanged with the project.",
                "processing_ms": int((time.time() - started) * 1000),
            }
        return await run_in_threadpool(guarded, work)

    @app.get("/v1/projects/{project_id}/models/{model_name}/analysis")
    def geometry_analysis(project_id: str, model_name: str, auth=Depends(required)):
        _, revision, path = resolve(auth, project_id, model_name)

        def work():
            started = time.time()
            loaded, analysis, metadata = analyse_path(path)
            suggestion = ori.suggest_orientation(loaded.mesh, current_up(metadata))
            return {"ok": True, "revision_id": revision["id"], "revision_seq": revision["seq"], **ga.public_analysis(analysis), "orientation": suggestion, "up_axis_confirmed": metadata.up_axis, "axis_frame": metadata.frame.describe(), "processing_ms": int((time.time() - started) * 1000)}
        return guarded(work)

    def split_ids(value: str) -> list[str]:
        return [v for v in value.split(",") if v][:200]

    def selection_plan(analysis, action: str, ids: list[str], recommended: bool, allow_large: bool):
        if recommended:
            ids = analysis["recommended_remove_ids"]
            action = "remove"
            if not ids:
                _fail(422, "nothing_to_remove", "No probable debris was found, so there is nothing to clean up.")
        ids = ga.validate_component_ids(analysis, ids)
        return ga.plan_cleanup(analysis, action, ids, allow_large)

    @app.get("/v1/projects/{project_id}/models/{model_name}/components/preview.glb")
    def component_preview(project_id: str, model_name: str, highlight: str = "", remove: str = "", keep: str = "", flagged: bool = False, mode: str = "overlay", auth=Depends(required)):
        """``mode=overlay``: colour-coded diagnostic GLB. ``mode=result``: the model as it would be after removing ``remove`` (or everything but ``keep``)."""
        _, _, path = resolve(auth, project_id, model_name)
        highlight_ids, remove_ids, keep_ids = split_ids(highlight), split_ids(remove), split_ids(keep)
        if mode not in {"overlay", "result"}:
            _fail(422, "mode_invalid", "Preview mode must be 'overlay' or 'result'.")

        def work():
            loaded, analysis, _ = analyse_path(path)
            if mode == "result":
                kept, _ = selection_plan(analysis, "keep" if keep_ids else "remove", keep_ids or remove_ids, False, True)
                preview = ga.result_mesh(loaded.mesh, kept)
            else:
                if highlight_ids:
                    ga.validate_component_ids(analysis, highlight_ids)
                if remove_ids:
                    ga.validate_component_ids(analysis, remove_ids)
                # One named node + material per listed component so a web viewer can map a tap back to a component id.
                preview = ga.preview_scene(loaded.mesh, analysis, highlight_ids, remove_ids, mark_flagged=flagged)
            return Response(preview.export(file_type="glb"), media_type="model/gltf-binary", headers={"Cache-Control": "no-store"})
        return guarded(work)

    @app.get("/v1/projects/{project_id}/models/{model_name}/components/plan")
    def component_plan(project_id: str, model_name: str, remove: str = "", keep: str = "", recommended: bool = False, auth=Depends(required)):
        """Dry run of a cleanup: what is removed and how the overall measured size would change. Nothing is written."""
        _, revision, path = resolve(auth, project_id, model_name)
        remove_ids, keep_ids = split_ids(remove), split_ids(keep)

        def work():
            loaded, analysis, metadata = analyse_path(path)
            action = "keep" if keep_ids else "remove"
            kept, plan = selection_plan(analysis, action, keep_ids or remove_ids, recommended, True)
            change = ga.dimension_change(loaded.mesh, kept, metadata.frame, 1000.0 if metadata.status == "calibrated" else None)
            large = 0 in [analysis["_all_component_ids"].index(v) for v in plan["removed_component_ids"]] or plan["removed_face_share"] > 0.5
            return {"ok": True, "revision_id": revision["id"], "action": action, **plan, "requires_large_removal_confirmation": large, "dimension_change": change, "scale_status": metadata.status, "axis_frame": metadata.frame.describe(), "original_recoverable": True}
        return guarded(work)

    @app.get("/v1/projects/{project_id}/models/{model_name}/sampled-thickness")
    def sampled_thickness(project_id: str, model_name: str, revision_id: str = Query(..., min_length=1), auth=Depends(required)):
        """Explicit, read-only diagnostic. No job, export, revision or inference is created."""
        _, revision, path = resolve(auth, project_id, model_name, revision_id)

        def work():
            loaded, analysis, _ = analyse_path(path)
            result = estimate_thickness(loaded.mesh.vertices, loaded.mesh.faces, analysis["summary"])
            return {**result, "revision_id": revision["id"], "revision_seq": revision["seq"]}
        return guarded(work)

    @app.get("/v1/projects/{project_id}/models/{model_name}/sampled-thickness-preview.glb")
    def sampled_thickness_preview(project_id: str, model_name: str, revision_id: str = Query(..., min_length=1),
                                  threshold_mm: float = Query(..., ge=MIN_THRESHOLD_MM, le=MAX_THRESHOLD_MM),
                                  auth=Depends(required)):
        """Read-only independent diagnostic GLB. Only actual below-threshold sample origins are marked."""
        _, _, path = resolve(auth, project_id, model_name, revision_id)

        def work():
            loaded, analysis, _ = analyse_path(path)
            result, scene = thickness_preview(loaded.mesh.vertices, loaded.mesh.faces, analysis["summary"], threshold_mm)
            if scene is None:
                _fail(422, "thickness_not_measured", result["reason"])
            return Response(scene.export(file_type="glb"), media_type="model/gltf-binary", headers={"Cache-Control": "no-store"})
        return guarded(work)

    @app.get("/v1/projects/{project_id}/models/{model_name}/sample-inspection")
    def sample_inspection(project_id: str, model_name: str, revision_id: str = Query(..., min_length=1),
                          sample_index: int = Query(..., ge=0, lt=128),
                          mode: str = Query("trace", pattern="^(trace|trace_detail|smooth|thicken)$"),
                          target_mm: Optional[float] = Query(None, ge=MIN_THRESHOLD_MM, le=MAX_THRESHOLD_MM),
                          auth=Depends(required)):
        """Disposable chord or local surface trial. No write or inference."""
        if mode == "thicken" and target_mm is None:
            _fail(422, "target_required", "Choose a target thickness in millimetres.")
        _, revision, path = resolve(auth, project_id, model_name, revision_id)

        def work():
            loaded, analysis, _ = analyse_path(path)
            v, f = loaded.mesh.vertices, loaded.mesh.faces
            try:
                point, normal, distance, face_index = selected_sample(v, f, analysis["summary"], sample_index)
            except ValueError as error:
                _fail(422, "sample_unavailable", str(error))
            if mode in ("trace", "trace_detail"):
                metrics = {"status": "preview", "reason": None}
                scene = inspection_scene(v, f, point, normal, distance, detail=mode == "trace_detail")
            elif mode == "thicken":
                metrics, scene = thickening_trial(v, f, point, normal, face_index, distance, target_mm)
            else:
                metrics, scene = smoothing_trial(v, f, point, face_index, distance)
            return {**metrics, "revision_id": revision["id"], "sample_index": sample_index,
                    "mode": mode, "sample_mm": float(distance),
                    "preview_glb_base64": base64.b64encode(scene.export(file_type="glb")).decode("ascii") if scene is not None else None}
        return Response(json.dumps(guarded(work)), media_type="application/json", headers={"Cache-Control": "no-store"})

    def require_repair_tip(project_id, revision_id):
        project = RUNTIME.repo.get_project(project_id)
        revisions = RUNTIME.repo.list_revisions(project_id)
        if not project or not revisions or revisions[-1]["id"] != revision_id or project["cursor_index"] != len(revisions) - 1:
            _fail(409, "revision_stale", "Repair requires the current latest revision. Reopen the project or redo to its latest version.")

    def repair_candidate(path, project_id, revision_id, threshold_mm, sample_index):
        loaded, analysis, metadata = analyse_path(path)
        report, mesh, scene = plan_repair(loaded, analysis["summary"], threshold_mm, sample_index)
        preview_id = repair_fingerprint(project_id, revision_id, loaded.sha256, metadata, threshold_mm, sample_index, mesh)
        return report, mesh, scene, metadata, preview_id

    @app.get("/v1/projects/{project_id}/models/{model_name}/repair-preview")
    def repair_preview(project_id: str, model_name: str, revision_id: str = Query(..., min_length=1),
                       threshold_mm: float = Query(..., ge=MIN_THRESHOLD_MM, le=MAX_THRESHOLD_MM),
                       sample_index: Optional[int] = Query(None, ge=0, lt=128), auth=Depends(required)):
        _, _, path = resolve(auth, project_id, model_name, revision_id)
        require_repair_tip(project_id, revision_id)

        def work():
            try:
                report, _, scene, _, preview_id = repair_candidate(path, project_id, revision_id, threshold_mm, sample_index)
            except ValueError as error:
                return {"status": "not_available", "revision_id": revision_id, "reason": str(error)}
            require_repair_tip(project_id, revision_id)
            return {"status": "preview", "revision_id": revision_id, "preview_id": preview_id,
                    "sample_index": sample_index, "report": report,
                    "preview_glb_base64": base64.b64encode(scene.export(file_type="glb")).decode("ascii")}
        return Response(json.dumps(guarded(work)), media_type="application/json", headers={"Cache-Control": "no-store"})

    @app.post("/v1/geometry/repair", response_model=m.GeometryJobResponse, status_code=202)
    def repair(payload: RepairRequest, request: Request, background: BackgroundTasks,
               idempotency_key: Optional[str] = Header(default=None), auth=Depends(required)):
        if not payload.confirm:
            _fail(422, "confirmation_required", "Confirm the validated repair preview before saving.")
        filename = Path(urlparse(payload.model_url).path).name
        _, _, path = resolve(auth, payload.project_id, filename, payload.base_revision_id)
        require_repair_tip(payload.project_id, payload.base_revision_id)
        label = m.classify_label(payload.label)
        fingerprint = hashlib.sha256(f"repair|{payload.project_id}|{payload.base_revision_id}|{payload.preview_id}|{payload.threshold_mm}|{payload.sample_index}".encode()).hexdigest()
        return m._queue_derived_job(request, background, "edit", "bounded-geometry-repair", "deterministic_edit",
                                    auth, payload.model_url, payload.project_id, idempotency_key, fingerprint,
                                    run_repair, label, path, payload)

    def run_repair(job_id, base_url, label, path, payload):
        job = m.JOBS[job_id]
        job.update(status="processing", progress=35)
        is_region = isinstance(payload, RegionEditRequest)
        engine = "bounded-region-edit" if is_region else "bounded-geometry-repair"
        out = MODELS_DIR / f"{slugify(label)}-{'region' if is_region else 'repair'}-{job_id}.glb"
        try:
            if not HEAVY.acquire(timeout=60):
                raise ValueError("The geometry service is busy. Preview again and retry.")
            try:
                require_repair_tip(payload.project_id, payload.base_revision_id)
                if is_region:
                    report, mesh, _, metadata, preview_id = region_candidate(path, payload.project_id, payload.base_revision_id, payload.spec)
                else:
                    report, mesh, _, metadata, preview_id = repair_candidate(path, payload.project_id, payload.base_revision_id, payload.threshold_mm, payload.sample_index)
                if preview_id != payload.preview_id:
                    raise ValueError("The validated candidate changed. Preview again before saving.")
                mesh.export(out, file_type="glb")
                # Validate the actual serialized artifact; never use the cyan diagnostic GLB as the saved model.
                restored = ga.load_mesh_preserving(out).mesh
                if (restored.triangles.shape != mesh.triangles.shape or
                        not np.allclose(restored.triangles, mesh.triangles, rtol=0, atol=1e-10)):
                    raise ValueError("The exported candidate did not preserve validated geometry.")
                write_stl(restored, out.with_suffix(".stl"), metadata.frame, 1000.)
                save_scale_metadata(out, metadata)
                validation = validation_for(restored, metadata)
                validation["region_report" if is_region else "repair_report"] = report
                validation["warnings"].append(report["limitation"])
                summary = f"Validated local {report['operation'].replace('_', ' ')} edit. Original revision kept." if is_region else f"Validated bounded repair of {len(report['adjusted'])} sampled location(s). Paired samples below threshold: {report['total_below_before']} → {report['total_below_after']}. Original revision kept."
                # Persistence also verifies current tip inside the revision transaction.
                finish(job, base_url, label, out, metadata, summary, ["bounded local surface edit" if is_region else "bounded sampled thickness repair"], validation, engine=engine)
            finally:
                HEAVY.release()
        except (ValueError, HTTPException) as error:
            message = str(error.detail.get("message", "Reopen the project.")) if isinstance(error, HTTPException) and isinstance(error.detail, dict) else str(error)
            job.update(status="error", progress=100, error=message, error_code="repair_refused")
        except Exception:
            job.update(status="error", progress=100, error="Repair could not be saved. Reopen the project to verify its revision.", error_code="repair_failed")
        finally:
            # On a failed finalizer some files can already be registered, so never unlink registered artifacts.
            if job.get("status") == "error":
                for file in (out, out.with_suffix(".stl"), out.with_suffix(".metadata.json")):
                    if RUNTIME.repo.get_artifact_by_filename(file.name) is None:
                        file.unlink(missing_ok=True)

    def region_candidate(path, project_id, revision_id, spec):
        loaded, analysis, metadata = analyse_path(path)
        values = spec.model_dump(mode="json")
        report, mesh, scene = plan_region(loaded, analysis["summary"], values)
        preview_id = region_fingerprint(project_id, revision_id, loaded.sha256, metadata, values, mesh)
        return report, mesh, scene, metadata, preview_id

    @app.post("/v1/projects/{project_id}/models/{model_name}/region-preview")
    def region_preview(project_id: str, model_name: str, payload: RegionPreviewRequest, auth=Depends(required)):
        _, _, path = resolve(auth, project_id, model_name, payload.revision_id)
        require_repair_tip(project_id, payload.revision_id)
        def work():
            try:
                report, _, scene, _, preview_id = region_candidate(path, project_id, payload.revision_id, payload.spec)
            except ValueError as error:
                return {"status": "not_available", "revision_id": payload.revision_id, "reason": str(error)}
            require_repair_tip(project_id, payload.revision_id)
            return {"status": "preview", "revision_id": payload.revision_id, "preview_id": preview_id,
                    "spec": payload.spec.model_dump(mode="json"), "report": report,
                    "preview_glb_base64": base64.b64encode(scene.export(file_type="glb")).decode("ascii")}
        return Response(json.dumps(guarded(work)), media_type="application/json", headers={"Cache-Control": "no-store"})

    @app.post("/v1/geometry/region-edit", response_model=m.GeometryJobResponse, status_code=202)
    def region_edit(payload: RegionEditRequest, request: Request, background: BackgroundTasks,
                    idempotency_key: Optional[str] = Header(default=None), auth=Depends(required)):
        if not payload.confirm:
            _fail(422, "confirmation_required", "Confirm the validated local edit preview before saving.")
        filename = Path(urlparse(payload.model_url).path).name
        _, _, path = resolve(auth, payload.project_id, filename, payload.base_revision_id)
        require_repair_tip(payload.project_id, payload.base_revision_id)
        label = m.classify_label(payload.label)
        fingerprint = hashlib.sha256(payload.model_dump_json().encode()).hexdigest()
        return m._queue_derived_job(request, background, "edit", "bounded-region-edit", "deterministic_edit",
                                    auth, payload.model_url, payload.project_id, idempotency_key, fingerprint,
                                    run_repair, label, path, payload)

    @app.get("/v1/projects/{project_id}/models/{model_name}/quality-report")
    def quality_report(project_id: str, model_name: str, auth=Depends(required)):
        project, revision, path = resolve(auth, project_id, model_name)

        def work():
            loaded, analysis, metadata = analyse_path(path)
            suggestion = ori.suggest_orientation(loaded.mesh, current_up(metadata))
            source_quality = None
            if project["source_artifact_id"]:
                artifact = RUNTIME.repo.get_artifact(project["source_artifact_id"])
                try:
                    source_path = RUNTIME.artifacts.path_for(artifact) if artifact else None
                    if source_path and source_path.is_file() and source_path.stat().st_size < 25_000_000:
                        picture = ii.open_oriented(source_path.read_bytes())
                        source_quality = ii.quality_report(picture, ii.segment(picture))
                except (OSError, ii.IsolationError):
                    source_quality = None
            return {"ok": True, "revision_id": revision["id"], "revision_seq": revision["seq"], **build_report(analysis, metadata, suggestion, source_quality, provider_capabilities())}
        return guarded(work)

    def prepare_cleanup(auth, payload: CleanupRequest):
        if not payload.confirm:
            _fail(422, "confirmation_required", "Confirm the cleanup before it is applied.")
        filename = Path(urlparse(payload.model_url).path).name
        _, revision, path = resolve(auth, payload.project_id, filename, payload.base_revision_id)

        def work():
            loaded, analysis, metadata = analyse_path(path)
            ids = analysis["recommended_remove_ids"] if payload.recommended else payload.component_ids
            if payload.recommended and not ids:
                _fail(422, "nothing_to_remove", "No probable debris was found, so there is nothing to clean up.")
            ids = ga.validate_component_ids(analysis, ids)
            action = "remove" if payload.recommended else payload.action
            keep, plan = ga.plan_cleanup(analysis, action, ids, payload.allow_large_removal)
            return ids, action, plan
        return revision, guarded(work)

    @app.post("/v1/geometry/cleanup", response_model=m.GeometryJobResponse, status_code=202)
    def cleanup(payload: CleanupRequest, request: Request, background: BackgroundTasks, idempotency_key: Optional[str] = Header(default=None), auth=Depends(required)):
        revision, (ids, action, plan) = prepare_cleanup(auth, payload)
        label = m.classify_label(payload.label)
        fingerprint = hashlib.sha256(f"cleanup|{payload.model_url}|{action}|{','.join(sorted(ids))}|{payload.allow_large_removal}|{payload.project_id}".encode()).hexdigest()
        return m._queue_derived_job(request, background, "edit", "deterministic-mesh-editor", "deterministic_edit", auth, payload.model_url, payload.project_id, idempotency_key, fingerprint, run_cleanup, label, payload.model_url, action, ids, payload.allow_large_removal)

    def export_revision(mesh: trimesh.Trimesh, label: str, metadata, features_from: Path | None) -> tuple[str, Path]:
        """Write GLB (metres when calibrated, otherwise model units) and a Z-up STL (mm when calibrated) without destructive merging."""
        name = f"{slugify(label)}-{str(int(time.time() * 1000))[-7:]}.glb"
        glb_path = MODELS_DIR / name
        mesh.export(glb_path, file_type="glb")
        write_stl(mesh, glb_path.with_suffix(".stl"), metadata.frame, 1000.0 if metadata.status == "calibrated" else 1.0)
        save_scale_metadata(glb_path, metadata)
        if features_from is not None and features_from.with_suffix(".features.json").is_file():
            glb_path.with_suffix(".features.json").write_bytes(features_from.with_suffix(".features.json").read_bytes())
        return name, glb_path

    def validation_for(mesh: trimesh.Trimesh, metadata) -> dict:
        welded = mesh.copy()
        welded.merge_vertices()
        if metadata.status == "calibrated":
            welded.apply_scale(1000.0)
        return validate_for_print(welded, metadata.status, metadata.frame)

    def finish(job, base_url, label, model_path, metadata, summary, operations, validation, engine="deterministic-mesh-editor"):
        generated = ReconstructionOutput(engine=engine, model_name=model_path.name, model_path=model_path, stl_name=model_path.with_suffix(".stl").name, stl_path=model_path.with_suffix(".stl"), detected_family=infer_preset(label), notes=summary, provider_kind="deterministic_edit")
        job.update(status="done", progress=100, provider=engine, provider_kind="deterministic_edit",
                   result=m._model_response(base_url, job["job_id"], label, generated, {"change_kind": "geometry", "edit_summary": summary, "operations": operations, "validation": validation}).model_dump())

    def run_cleanup(job_id, base_url, label, model_url, action, ids, allow_large):
        job = m.JOBS[job_id]
        job.update(status="processing", progress=35)
        try:
            path = m._source_model_path(model_url)
            if not HEAVY.acquire(timeout=60):
                raise ValueError("The server is busy. Try again in a moment.")
            try:
                loaded, analysis, metadata = analyse_path(path)
                ids = ga.validate_component_ids(analysis, ids)
                keep, plan = ga.plan_cleanup(analysis, action, ids, allow_large)
                change = ga.dimension_change(loaded.mesh, keep, metadata.frame, 1000.0 if metadata.status == "calibrated" else None)
                cleaned = ga.apply_cleanup(loaded.mesh, keep)
                metadata = metadata.with_up_axis(metadata.frame.up_name)
                name, out = export_revision(cleaned, f"{label}-cleaned", metadata, path)
                validation = validation_for(cleaned, metadata)
            finally:
                HEAVY.release()
            summary = f"Removed {len(plan['removed_component_ids'])} part(s) ({plan['removed_faces']} faces). Original mesh, textures and scale kept; previous revision is available via Undo."
            if change["warning"]:
                summary += " " + change["warning"]
                validation["warnings"].insert(0, change["warning"])
            validation["dimension_change"] = change
            finish(job, base_url, label, out, metadata, summary, ["component cleanup: " + ",".join(plan["removed_component_ids"])], validation)
        except (ga.ComponentSelectionError, ga.GeometryAnalysisError, ValueError) as error:
            job.update(status="error", progress=100, error=str(error), error_code=getattr(error, "code", "cleanup_failed"))
        except Exception:
            job.update(status="error", progress=100, error="The cleanup could not be applied. The original model is unchanged.", error_code="cleanup_failed")

    @app.post("/v1/geometry/orient", response_model=m.GeometryJobResponse, status_code=202)
    def orient(payload: OrientRequest, request: Request, background: BackgroundTasks, idempotency_key: Optional[str] = Header(default=None), auth=Depends(required)):
        if not payload.confirm:
            _fail(422, "confirmation_required", "Confirm the orientation change before it is applied.")
        if (payload.source_up in (None, "+y")) and not payload.center and not payload.ground:
            _fail(422, "nothing_to_change", "Choose a rotation, centring or ground alignment.")
        filename = Path(urlparse(payload.model_url).path).name
        _, _, path = resolve(auth, payload.project_id, filename, payload.base_revision_id)
        if load_scale_metadata(path).frame.legacy and not payload.source_up:
            _fail(422, "legacy_axes_require_standardization", "This model was calibrated with the legacy Z-up axes. Standardize its axes (rotate +Z to up) before centring or ground alignment.")
        label = m.classify_label(payload.label)
        fingerprint = hashlib.sha256(f"orient|{payload.model_url}|{payload.source_up}|{payload.center}|{payload.ground}|{payload.project_id}".encode()).hexdigest()
        return m._queue_derived_job(request, background, "edit", "deterministic-mesh-editor", "deterministic_edit", auth, payload.model_url, payload.project_id, idempotency_key, fingerprint, run_orient, label, payload.model_url, payload.source_up, payload.center, payload.ground)

    def run_orient(job_id, base_url, label, model_url, source_up, center, ground):
        job = m.JOBS[job_id]
        job.update(status="processing", progress=35)
        try:
            path = m._source_model_path(model_url)
            if not HEAVY.acquire(timeout=60):
                raise ValueError("The server is busy. Try again in a moment.")
            try:
                metadata = load_scale_metadata(path)
                loaded = ga.load_mesh_preserving(path)
                before = np.sort(np.ptp(np.asarray(loaded.mesh.vertices), axis=0))
                oriented = ori.apply_orientation(loaded.mesh, source_up, center, ground)
                after = np.sort(np.ptp(np.asarray(oriented.vertices), axis=0))
                if not np.allclose(before, after, rtol=1e-6, atol=1e-9):
                    raise ValueError("Orientation would change the model's dimensions, so it was not applied.")
                # After orientation the mesh is glTF Y-up by construction; record it so editing/calibration use Y as height.
                new_metadata = metadata.with_up_axis("y")
                name, out = export_revision(oriented, f"{label}-oriented", new_metadata, path)
                validation = validation_for(oriented, new_metadata)
            finally:
                HEAVY.release()
            parts = [f"rotated so {source_up} faces up" if source_up and source_up != "+y" else None, "axes standardized to Y-up" if metadata.frame.legacy else None, "centred" if center else None, "placed on ground" if ground else None]
            summary = "Orientation updated: " + ", ".join(p for p in parts if p) + ". Dimensions unchanged."
            finish(job, base_url, label, out, new_metadata, summary, ["orientation: " + ", ".join(p for p in parts if p)], validation)
        except ValueError as error:
            job.update(status="error", progress=100, error=str(error), error_code="orientation_failed")
        except Exception:
            job.update(status="error", progress=100, error="The orientation could not be applied. The original model is unchanged.", error_code="orientation_failed")


def build_report(analysis: dict, metadata, orientation: dict, source_quality: dict | None, caps: dict) -> dict:
    """Plain-language assessment built only from measured facts and labelled heuristics."""
    summary = analysis["summary"]
    integrity = summary["integrity"]
    source_issues = [f["message"] for f in (source_quality or {}).get("findings", []) if f["level"] == "warn"]
    geometry_issues: list[str] = []
    if integrity["nonmanifold_edges"]:
        geometry_issues.append(f"{integrity['nonmanifold_edges']} non-manifold edge(s) were found.")
    if integrity["boundary_edges"]:
        geometry_issues.append(f"The surface has open boundaries ({integrity['boundary_edges']} open edge(s)), so it is not watertight.")
    if integrity["degenerate_faces"]:
        geometry_issues.append(f"{integrity['degenerate_faces']} zero-area face(s) were found.")
    flagged = analysis["recommended_remove_ids"]
    review = [c for c in analysis["components"] if c["category"] == "small_part_review"]
    actions: list[str] = []
    if flagged:
        actions.append(f"Review {len(flagged)} probable floating piece(s) and remove them if they are not part of your object.")
    if review:
        actions.append(f"{len(review)} small piece(s) touch or sit inside the model; they were kept. Check them in the parts list.")
    if orientation["status"] == "rotation_suggested":
        actions.append(f"The model may be lying on its side or upside down (suggested up: {orientation['suggested_up']}). Confirm before changing it.")
    elif orientation["status"] == "ambiguous":
        actions.append("The upright direction could not be determined. Rotate it manually if it looks wrong.")
    if metadata.status != "calibrated":
        actions.append("Enter a real measurement to calibrate physical size.")
    if source_issues:
        actions.append("Retake the photo to address the issues listed above, then regenerate if needed.")
    if caps["max_source_images"] <= 1:
        actions.append("Extra photos do not improve this model: the current provider reads one photo only.")
    return {
        "source_image": {"kind": "image_heuristic", "available": source_quality is not None, "issues": source_issues, "note": "Photo checks are heuristics, not a measure of model accuracy."},
        "geometry": {"issues": geometry_issues, "faces": summary["faces"], "vertices": summary["vertices"], "components": summary["component_count"], "watertight": integrity["watertight"], "disconnected_components": max(0, summary["component_count"] - 1), "probable_debris_components": len(flagged)},
        "physical_scale": {"status": metadata.status, "dimensions_mm": summary.get("labelled_dimensions_mm") or summary["dimensions_mm"], "axis_frame": summary.get("axis_frame"), "note": "Calibrated from one user-supplied measurement along one axis; other dimensions follow from the reconstruction and are not independently verified." if metadata.status == "calibrated" else "Not calibrated: sizes are in arbitrary model units."},
        "printability": {"watertight": integrity["watertight"], "wall_thickness": "not_measured", "dimensional_fidelity": "not_measured", "manufacturing_ready": "not_assessed", "note": "A watertight mesh is not necessarily printable. Wall thickness, overhangs and fit were not measured."},
        "orientation": {"status": orientation["status"], "suggested_up": orientation.get("suggested_up"), "reason": orientation["reason"]},
        "reconstruction_confidence": "not_measured",
        "additional_photos": {"recommended": bool(source_issues), "improves_current_provider": caps["multi_view_inference"], "reason": "The current provider uses one photo, so a better single photo is the only way photos help." if not caps["multi_view_inference"] else "More views may help."},
        "next_actions": actions or ["No issues were detected by the automated checks. Inspect the model visually before relying on it."],
    }
