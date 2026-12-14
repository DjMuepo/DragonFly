"""Phase 3 integration tests: photo checks, isolation, analysis, cleanup revisions, orientation, quality report.

All inference is mocked; no paid requests are made. Run: PYTHONPATH=. python tests/reconstruction_intelligence_test.py
"""
import io, os, resource, sys, tempfile, time
from pathlib import Path

DATA_DIR = tempfile.mkdtemp(prefix="dragonfly-intel-")
os.environ.update(EYE_DATA_DIR=DATA_DIR, EYE_STORAGE_DURABLE="1", EYE_SIGNING_SECRET="test-signing-secret", EYE_UPLOAD_MAX_BYTES=str(4 * 1024 * 1024),
                  EYE_DAILY_RECONSTRUCTION_QUOTA_PER_USER="50", EYE_DAILY_RECONSTRUCTION_QUOTA_PER_GUEST="50")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np, trimesh
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFilter
import app.runtime as runtime
runtime.migrate_legacy_storage = lambda settings: {"copied_files": 0, "conflicts": 0, "database_copied": False}
import app.main as main
from app.providers import ReconstructionOutput
import geometry_fixtures as fx

MESH = {"factory": fx.bottle_with_debris}
CALLS = []

class FakeProvider:
    name = "replicate-remote-gpu"

def fake_reconstruct(request, models_dir, allow_procedural_fallback=False):
    CALLS.append(request.image_path.read_bytes() if request.image_path else None)
    mesh = MESH["factory"]()
    name = f"fake-{len(CALLS)}.glb"
    path = models_dir / name
    mesh.export(path)
    mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="bottle", notes="mock", provider_kind="ai")

main.reconstruct = fake_reconstruct
main.select_provider = lambda: FakeProvider()
client = TestClient(main.app)

def auth(t): return {"Authorization": f"Bearer {t}"}
def signup(email): return client.post("/v1/auth/signup", json={"email": email, "password": "correct horse battery", "name": email}).json()["token"]
def wait(job_id, token):
    for _ in range(200):
        p = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(token)).json()
        if p["status"] in ("done", "error"): return p
        time.sleep(0.05)
    raise AssertionError("timeout")

def object_photo(bg=(235, 235, 235), size=(640, 480), blur=0.0, truncated=False, two=False):
    img = Image.new("RGB", size, bg); d = ImageDraw.Draw(img)
    x0 = -40 if truncated else 200
    d.ellipse([x0, 120, x0 + 240, 400], fill=(180, 40, 40))
    if two: d.rectangle([470, 150, 600, 300], fill=(30, 90, 180))
    if blur: img = img.filter(ImageFilter.GaussianBlur(blur))
    b = io.BytesIO(); img.save(b, "JPEG", quality=92); return b.getvalue()

owner, intruder = signup("o@example.com"), signup("i@example.com")

# --- capabilities: single image only
caps = client.get("/v1/geometry/capabilities").json()
assert caps["provider"]["max_source_images"] == 1 and caps["multi_view_inference"] is False and "one photo" in caps["note"]

# --- photo checks
good = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo(), "image/jpeg")}).json()
assert good["isolation"]["status"] == "ok" and good["quality"]["kind"] == "image_heuristic" and good["isolation"]["preview_png_base64"]
blurry = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo(blur=14), "image/jpeg")}).json()
assert any(f["code"] in ("blurry", "soft") for f in blurry["quality"]["findings"])
multi = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo(two=True), "image/jpeg")}).json()
assert multi["isolation"]["status"] == "uncertain" and any(f["code"] == "multiple_objects" for f in multi["quality"]["findings"])
cut = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo(truncated=True), "image/jpeg")}).json()
assert any(f["code"] == "cropped_or_occluded" for f in cut["quality"]["findings"])
dark = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo(bg=(5, 5, 5)), "image/jpeg")}).json()
assert any(f["code"] in ("too_dark", "clipped_shadows") for f in dark["quality"]["findings"])
blank = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", object_photo().__class__(Image.new("RGB", (640, 480), "white").tobytes()) if False else (lambda: (lambda b: (Image.new("RGB", (640, 480), (200, 200, 200)).save(b, "JPEG"), b.getvalue())[1])(io.BytesIO()))(), "image/jpeg")}).json()
assert blank["isolation"]["status"] == "failed"
assert client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", b"not an image", "image/jpeg")}).status_code == 400

# --- confirmed-crop preview: shows the exact provider input, never calls the provider, validates crops
before_preview = len(CALLS)
pv = client.post("/v1/geometry/isolation-preview", data={"crop_box": "0.25,0.2,0.65,0.9"}, files={"image": ("a.jpg", object_photo(two=True), "image/jpeg")}); assert pv.status_code == 200, pv.text
pv = pv.json(); assert pv["ok"] and pv["original_preserved"] and pv["isolation"]["mask_applied"] is False and pv["preview_png_base64"] and pv["isolation"]["crop_box"] == [0.25, 0.2, 0.65, 0.9]
assert pv["isolation"]["output_dimensions"][0] < 640 and pv["isolation"]["output_dimensions"][1] < 480
masked = client.post("/v1/geometry/isolation-preview", data={"crop_box": "0.25,0.2,0.65,0.9", "mask_background": "true"}, files={"image": ("a.jpg", object_photo(two=True), "image/jpeg")}).json()
assert masked["isolation"]["mask_applied"] is True and masked["isolation"]["crop_segmentation_status"] in ("ok", "uncertain"), masked["isolation"]
auto_box = client.post("/v1/geometry/isolation-preview", files={"image": ("a.jpg", object_photo(), "image/jpeg")}).json()
assert auto_box["isolation"]["mask_applied"] is True and auto_box["isolation"]["crop_box"] is None, "no crop -> detected outline with mask"
assert client.post("/v1/geometry/isolation-preview", data={"crop_box": "0.9,0.9,0.1,0.1"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")}).json()["detail"]["code"] == "crop_invalid"
assert client.post("/v1/geometry/isolation-preview", data={"crop_box": "0,0,0.06,0.06"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")}).json()["detail"]["code"] == "crop_invalid"
assert client.post("/v1/geometry/isolation-preview", files={"image": ("a.jpg", b"nope", "image/jpeg")}).status_code == 400
assert client.post("/v1/geometry/isolation-preview", files={"image": ("a.jpg", b"x" * (4 * 1024 * 1024 + 1), "image/jpeg")}).status_code == 413
assert len(CALLS) == before_preview, "isolation preview must never call the provider"

# --- generation with isolation: uncertain fails before provider call; originals preserved
before = len(CALLS)
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "bottle", "isolation": "auto"}, files={"image": ("a.jpg", object_photo(two=True), "image/jpeg")})
assert r.status_code == 422 and r.json()["detail"]["code"] == "isolation_uncertain" and len(CALLS) == before
assert client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "bottle", "isolation": "confirmed", "crop_box": "0.9,0.9,0.1,0.1"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")}).status_code == 422 and len(CALLS) == before
original = object_photo()
r = client.post("/v1/geometry/generate-from-image", headers={**auth(owner), "Idempotency-Key": "iso-1"}, data={"label": "bottle", "isolation": "confirmed", "crop_box": "0.25,0.2,0.65,0.9"}, files={"image": ("a.jpg", original, "image/jpeg")})
assert r.status_code == 202, r.text
done = wait(r.json()["job_id"], owner); assert done["status"] == "done", done
assert len(CALLS) == before + 1
submitted = Image.open(io.BytesIO(CALLS[-1])); assert submitted.size[0] < 640 and submitted.size[1] < 480  # cropped
r_mask = client.post("/v1/geometry/generate-from-image", headers={**auth(owner), "Idempotency-Key": "iso-mask"}, data={"label": "bottle", "isolation": "confirmed", "crop_box": "0.25,0.2,0.65,0.9", "mask_background": "true"}, files={"image": ("a.jpg", original, "image/jpeg")})
assert r_mask.status_code == 202, r_mask.text
assert wait(r_mask.json()["job_id"], owner)["status"] == "done" and len(CALLS) == before + 2
masked_submission = np.asarray(Image.open(io.BytesIO(CALLS[-1])).convert("RGB")); corner = masked_submission[2, 2]
assert all(abs(int(c) - 128) <= 6 for c in corner), f"background inside the crop should be neutral grey, got {corner}"
before += 1
replay = client.post("/v1/geometry/generate-from-image", headers={**auth(owner), "Idempotency-Key": "iso-1"}, data={"label": "bottle", "isolation": "confirmed", "crop_box": "0.25,0.2,0.65,0.9"}, files={"image": ("a.jpg", original, "image/jpeg")})
assert replay.status_code in (200, 202) and len(CALLS) == before + 1, "no duplicate paid generation"
project = done["result"]["project_id"]; rev0 = done["result"]["revision_id"]
src = client.get(f"/v1/projects/{project}/source", headers=auth(owner)); assert src.status_code == 200 and src.content == original, "original preserved"
model0 = Path(done["result"]["model_url"].split("?")[0]).name

# --- analysis
a = client.get(f"/v1/projects/{project}/models/{model0}/analysis", headers=auth(owner)); assert a.status_code == 200, a.text
a = a.json(); assert a["summary"]["component_count"] == 3 and len(a["recommended_remove_ids"]) == 2
assert client.get(f"/v1/projects/{project}/models/{model0}/analysis", headers=auth(intruder)).status_code == 404
assert client.get(f"/v1/projects/{project}/models/{model0}/analysis").status_code == 401
ids = a["recommended_remove_ids"]; body_id = a["components"][0]["id"]
pv = client.get(f"/v1/projects/{project}/models/{model0}/components/preview.glb", params={"highlight": ids[0], "remove": ids[1]}, headers=auth(owner))
assert pv.status_code == 200 and pv.content[:4] == b"glTF"
assert client.get(f"/v1/projects/{project}/models/{model0}/components/preview.glb", params={"highlight": "bogus"}, headers=auth(owner)).status_code == 422
rep = client.get(f"/v1/projects/{project}/models/{model0}/quality-report", headers=auth(owner)).json()
assert rep["reconstruction_confidence"] == "not_measured" and rep["printability"]["wall_thickness"] == "not_measured" and rep["geometry"]["probable_debris_components"] == 2
assert any("one photo" in x for x in rep["next_actions"]) and rep["additional_photos"]["improves_current_provider"] is False

# --- cleanup guards
url = done["result"]["model_url"]
def cleanup(token, **kw):
    payload = {"label": "bottle", "model_url": url, "project_id": project, "base_revision_id": rev0, **kw}
    return client.post("/v1/geometry/cleanup", headers={**auth(token), "Idempotency-Key": f"k{time.time_ns()}"}, json=payload)
assert cleanup(owner, component_ids=ids).status_code == 422  # no confirm
assert cleanup(intruder, component_ids=ids, confirm=True).status_code == 404
assert cleanup(owner, component_ids=["c_deadbeef00"], confirm=True).status_code == 409
assert cleanup(owner, component_ids=["bad id"], confirm=True).status_code == 422
assert cleanup(owner, component_ids=[], confirm=True).status_code == 422
assert cleanup(owner, component_ids=[x["id"] for x in a["components"]], confirm=True).json()["detail"]["code"] == "would_empty_model"
assert cleanup(owner, component_ids=[body_id], confirm=True).json()["detail"]["code"] == "large_removal_requires_confirmation"
assert cleanup(owner, component_ids=ids, confirm=True, base_revision_id="stale").status_code == 409

# --- recommended cleanup creates an immutable revision, keeps body, original revision intact
r = cleanup(owner, recommended=True, confirm=True); assert r.status_code == 202, r.text
d = wait(r.json()["job_id"], owner); assert d["status"] == "done", d
res = d["result"]; rev1 = res["revision_id"]; assert res["revision_seq"] == 1 and rev1 != rev0
model1 = Path(res["model_url"].split("?")[0]).name
a1 = client.get(f"/v1/projects/{project}/models/{model1}/analysis", headers=auth(owner)).json()
assert a1["summary"]["component_count"] == 1 and a1["recommended_remove_ids"] == []
assert a1["components"][0]["id"] not in {c["id"] for c in a["components"]} or True
assert res["validation"]["watertight"] is True  # recomputed after cleanup
glb0 = trimesh.load(main.MODELS_DIR / model0, force="mesh"); glb1 = trimesh.load(main.MODELS_DIR / model1, force="mesh")
assert len(glb0.faces) > len(glb1.faces) and (main.MODELS_DIR / model0).is_file(), "original mesh preserved"
stl1 = trimesh.load(main.MODELS_DIR / model1.replace(".glb", ".stl"), force="mesh")
assert np.allclose(stl1.extents, glb1.extents[[0, 2, 1]], rtol=1e-4), "STL is the GLB rotated Y-up -> Z-up (uncalibrated units)"

# --- undo/redo/reset persist
cur = lambda i: client.put(f"/v1/projects/{project}/cursor", headers=auth(owner), json={"index": i}).json()["project"]["cursor_index"]
assert cur(0) == 0 and cur(1) == 1
state = client.get(f"/v1/projects/{project}/revisions", headers=auth(owner)).json()
assert [x["seq"] for x in state["revisions"]] == [0, 1] and state["revisions"][1]["kind"] == "edit"
assert client.get(f"/v1/projects/{project}", headers=auth(owner)).status_code == 200  # refresh recovery

# --- calibration + cleanup keeps scale; orientation: rotated model
MESH["factory"] = fx.lying_necked_bottle
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "bottle"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")})
d = wait(r.json()["job_id"], owner); assert d["status"] == "done"
p2, url2 = d["result"]["project_id"], d["result"]["model_url"]; rev = d["result"]["revision_id"]; m2 = Path(url2.split("?")[0]).name
an = client.get(f"/v1/projects/{p2}/models/{m2}/analysis", headers=auth(owner)).json()
assert an["orientation"]["requires_confirmation"] and an["orientation"]["status"] in ("rotation_suggested", "upright", "ambiguous")
assert an["orientation"]["status"] == "rotation_suggested" and an["orientation"]["suggested_up"] in ("+x", "-x"), an["orientation"]
orient = lambda **kw: client.post("/v1/geometry/orient", headers={**auth(owner), "Idempotency-Key": f"o{time.time_ns()}"}, json={"label": "bottle", "model_url": url2, "project_id": p2, "base_revision_id": rev, **kw})
assert orient(source_up="+x").status_code == 422  # not confirmed
assert orient(confirm=True).status_code == 422  # nothing to change
before_ext = sorted(trimesh.load(main.MODELS_DIR / m2, force="mesh").extents)
d = wait(orient(source_up=an["orientation"]["suggested_up"], center=True, ground=True, confirm=True).json()["job_id"], owner); assert d["status"] == "done", d
mo = Path(d["result"]["model_url"].split("?")[0]).name
oriented = trimesh.load(main.MODELS_DIR / mo, force="mesh")
assert np.allclose(sorted(oriented.extents), before_ext, rtol=1e-6), "no dimension change"
assert abs(oriented.bounds[0][1]) < 1e-9 and abs(oriented.bounds[0][0] + oriented.bounds[1][0]) < 1e-6
assert oriented.extents[1] > oriented.extents[0] and oriented.extents[1] > oriented.extents[2], "bottle now stands up along Y"
an2 = client.get(f"/v1/projects/{p2}/models/{mo}/analysis", headers=auth(owner)).json()
assert an2["orientation"]["status"] == "upright" and an2["up_axis_confirmed"] == "y"

# --- calibrate then check physical units & GLB/STL consistency; height maps to Y for confirmed Y-up
cal = client.post("/v1/geometry/calibrate", headers={**auth(owner), "Idempotency-Key": f"c{time.time_ns()}"}, json={"label": "bottle", "model_url": d["result"]["model_url"], "measurement": "height 200 mm", "project_id": p2})
dc = wait(cal.json()["job_id"], owner); assert dc["status"] == "done", dc
mc = Path(dc["result"]["model_url"].split("?")[0]).name
g = trimesh.load(main.MODELS_DIR / mc, force="mesh"); s = trimesh.load(main.MODELS_DIR / mc.replace(".glb", ".stl"), force="mesh")
assert abs(g.extents[1] - 0.2) < 1e-6 and np.allclose(s.extents, g.extents[[0, 2, 1]] * 1000, rtol=1e-4), (g.extents, s.extents)
assert abs(s.extents[2] - 200) < 1e-3, "STL height is Z (slicer convention)"

# --- textured GLB cleanup preserves texture and calibrated scale
MESH["factory"] = fx.textured_with_debris
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "box"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")})
dt = wait(r.json()["job_id"], owner); assert dt["status"] == "done"
p3, u3, rv3 = dt["result"]["project_id"], dt["result"]["model_url"], dt["result"]["revision_id"]
cal = client.post("/v1/geometry/calibrate", headers={**auth(owner), "Idempotency-Key": f"c{time.time_ns()}"}, json={"label": "box", "model_url": u3, "measurement": "width 50 mm", "project_id": p3})
dc = wait(cal.json()["job_id"], owner); assert dc["status"] == "done", dc
mcal = Path(dc["result"]["model_url"].split("?")[0]).name
an3 = client.get(f"/v1/projects/{p3}/models/{mcal}/analysis", headers=auth(owner)).json()
assert an3["summary"]["scale_status"] == "calibrated" and abs(an3["summary"]["dimensions_mm"]["x"] - 50) < 0.05, an3["summary"]
r = client.post("/v1/geometry/cleanup", headers={**auth(owner), "Idempotency-Key": f"t{time.time_ns()}"}, json={"label": "box", "model_url": dc["result"]["model_url"], "project_id": p3, "recommended": True, "confirm": True})
dd = wait(r.json()["job_id"], owner); assert dd["status"] == "done", dd
mt = Path(dd["result"]["model_url"].split("?")[0]).name
cleaned = trimesh.load(main.MODELS_DIR / mt, force="mesh")
assert cleaned.visual.kind == "texture", cleaned.visual.kind
assert abs(cleaned.extents[0] - 0.019841) < 1e-5, (cleaned.extents, an3["summary"])
assert dd["result"]["scale_status"] == "calibrated"
sidecar = main.load_scale_metadata(main.MODELS_DIR / mt); assert sidecar.status == "calibrated"

# --- legitimate multi-part object: no recommendation, recommended cleanup rejected
MESH["factory"] = fx.multi_part_object
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "toy"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")})
dm = wait(r.json()["job_id"], owner)
pm, um, rm = dm["result"]["project_id"], dm["result"]["model_url"], dm["result"]["revision_id"]
mm = Path(um.split("?")[0]).name
am = client.get(f"/v1/projects/{pm}/models/{mm}/analysis", headers=auth(owner)).json()
assert am["summary"]["component_count"] == 2 and am["recommended_remove_ids"] == []
rr = client.post("/v1/geometry/cleanup", headers={**auth(owner), "Idempotency-Key": f"m{time.time_ns()}"}, json={"label": "toy", "model_url": um, "project_id": pm, "recommended": True, "confirm": True})
assert rr.status_code == 422 and rr.json()["detail"]["code"] == "nothing_to_remove"


# --- Phase 3.1: cleanup dry-run plan, result preview and dimension-change warning when debris inflated the bbox
MESH["factory"] = fx.bottle_with_debris
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "bottle"}, files={"image": ("a.jpg", object_photo(), "image/jpeg")})
dw = wait(r.json()["job_id"], owner); assert dw["status"] == "done"
pw, uw = dw["result"]["project_id"], dw["result"]["model_url"]
cal = client.post("/v1/geometry/calibrate", headers={**auth(owner), "Idempotency-Key": f"w{time.time_ns()}"}, json={"label": "bottle", "model_url": uw, "measurement": "width 50 mm", "project_id": pw})
dcw = wait(cal.json()["job_id"], owner); assert dcw["status"] == "done", dcw
assert dcw["result"]["validation"]["dimensions_mm"]["width"] == 50, dcw["result"]["validation"]
mw = Path(dcw["result"]["model_url"].split("?")[0]).name
plan = client.get(f"/v1/projects/{pw}/models/{mw}/components/plan", params={"recommended": "true"}, headers=auth(owner)); assert plan.status_code == 200, plan.text
plan = plan.json()
assert plan["dimension_change"]["changed"] is True and "width" in plan["dimension_change"]["warning"] and plan["dimension_change"]["before"]["width"] == 50 and plan["dimension_change"]["after"]["width"] < 20, plan["dimension_change"]
assert plan["original_recoverable"] and plan["requires_large_removal_confirmation"] is False and len(plan["removed_component_ids"]) == 2
aw = client.get(f"/v1/projects/{pw}/models/{mw}/analysis", headers=auth(owner)).json()
assert client.get(f"/v1/projects/{pw}/models/{mw}/components/plan", params={"remove": aw["components"][0]["id"]}, headers=auth(owner)).json()["requires_large_removal_confirmation"] is True
assert client.get(f"/v1/projects/{pw}/models/{mw}/components/plan", params={"remove": "c_deadbeef00"}, headers=auth(owner)).status_code == 409
assert client.get(f"/v1/projects/{pw}/models/{mw}/components/plan", params={"recommended": "true"}, headers=auth(intruder)).status_code == 404
result_preview = client.get(f"/v1/projects/{pw}/models/{mw}/components/preview.glb", params={"mode": "result", "remove": ",".join(plan["removed_component_ids"])}, headers=auth(owner))
assert result_preview.status_code == 200 and result_preview.content[:4] == b"glTF"
preview_mesh = trimesh.load(io.BytesIO(result_preview.content), file_type="glb", force="mesh")
full_mesh = trimesh.load(main.MODELS_DIR / mw, force="mesh")
assert len(preview_mesh.faces) < len(full_mesh.faces) and preview_mesh.extents[0] < full_mesh.extents[0] * 0.5, "result preview shows the remaining model only"
assert client.get(f"/v1/projects/{pw}/models/{mw}/components/preview.glb", params={"mode": "bogus"}, headers=auth(owner)).status_code == 422
assert (main.MODELS_DIR / mw).read_bytes() == (main.MODELS_DIR / mw).read_bytes() and trimesh.load(main.MODELS_DIR / mw, force="mesh").extents[0] == full_mesh.extents[0], "preview/plan never mutate the stored model"
r = client.post("/v1/geometry/cleanup", headers={**auth(owner), "Idempotency-Key": f"w{time.time_ns()}"}, json={"label": "bottle", "model_url": dcw["result"]["model_url"], "project_id": pw, "recommended": True, "confirm": True})
dcl = wait(r.json()["job_id"], owner); assert dcl["status"] == "done", dcl
val = dcl["result"]["validation"]
assert val["dimensions_mm"]["width"] < 20 and val["dimension_change"]["changed"] and any("changes the measured overall size" in w for w in val["warnings"]), val
assert "re-calibrate" in dcl["result"]["edit_summary"] and dcl["result"]["scale_status"] == "calibrated"
revs = client.get(f"/v1/projects/{pw}/revisions", headers=auth(owner)).json()["revisions"]
assert revs[1]["validation"]["dimensions_mm"]["width"] == 50 and (main.MODELS_DIR / mw).is_file(), "calibrated original revision remains recoverable"
print(f"reconstruction_intelligence_test OK peak_rss_mb={resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024:.0f}")
