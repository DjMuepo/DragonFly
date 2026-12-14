"""Phase 3.1: one axis frame for AI output, orientation, calibration, editing, analysis and GLB/STL export.

Run: PYTHONPATH=. python tests/axis_frame_test.py   (mock provider only; no paid inference)
"""
import io, os, sys, tempfile, time
from pathlib import Path

DATA_DIR = tempfile.mkdtemp(prefix="dragonfly-axes-")
os.environ.update(EYE_DATA_DIR=DATA_DIR, EYE_STORAGE_DURABLE="1", EYE_SIGNING_SECRET="test-signing-secret",
                  EYE_DAILY_RECONSTRUCTION_QUOTA_PER_USER="50", EYE_DAILY_RECONSTRUCTION_QUOTA_PER_GUEST="50")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np, trimesh
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import app.runtime as runtime
runtime.migrate_legacy_storage = lambda settings: {"copied_files": 0, "conflicts": 0, "database_copied": False}
import app.main as main
from app.axes import LEGACY_Z_UP, Y_UP, manufacturing_copy, resolve_frame
from app.mesh_editing import DeterministicMeshEditor, validate_for_print
from app.physical_units import ScaleMetadata, calibrate_mesh, load_scale_metadata, parse_known_measurement, save_scale_metadata
from app.providers import ReconstructionOutput
import geometry_fixtures as fx

# ---------------------------------------------------------------- unit level
assert resolve_frame("y") is Y_UP and resolve_frame("z") is LEGACY_Z_UP
assert resolve_frame(None, "calibrated") is LEGACY_Z_UP, "legacy calibration data is never reinterpreted"
assert resolve_frame(None, "unknown") is Y_UP, "uncalibrated glTF without a sidecar is viewed Y-up"
assert Y_UP.dimensions([1, 2, 3]) == {"width": 1, "height": 2, "depth": 3}
assert LEGACY_Z_UP.dimensions([1, 2, 3]) == {"width": 1, "depth": 2, "height": 3}
assert parse_known_measurement("180 mm tall", Y_UP)[0] == 1 and parse_known_measurement("180 mm tall", LEGACY_Z_UP)[0] == 2
assert parse_known_measurement("40 mm deep", Y_UP)[0] == 2 and parse_known_measurement("40 mm wide", Y_UP)[0] == 0

box = trimesh.creation.box(extents=(20, 30, 40))  # Y-up reading: W20 H30 D40
stl_box = manufacturing_copy(box, Y_UP)
assert np.allclose(stl_box.extents, (20, 40, 30)) and np.isclose(stl_box.volume, box.volume), "STL rotation keeps dimensions"
assert np.allclose(manufacturing_copy(box, LEGACY_Z_UP).extents, box.extents)

editor = DeterministicMeshEditor()
y = editor.apply(box, "make it 100 mm tall", scale_status="calibrated", frame=Y_UP).mesh
assert np.allclose(y.extents, (20, 100, 40)), y.extents
assert np.allclose(editor.apply(box, "make it 50 mm wide", scale_status="calibrated", frame=Y_UP).mesh.extents, (50, 30, 40))
assert np.allclose(editor.apply(box, "make it 80 mm deep", scale_status="calibrated", frame=Y_UP).mesh.extents, (20, 30, 80))
assert np.allclose(editor.apply(box, "make it 10 mm taller", scale_status="calibrated", frame=Y_UP).mesh.extents, (20, 40, 40))
assert np.allclose(editor.apply(box, "increase the depth by 50%", frame=Y_UP).mesh.extents, (20, 30, 60))
assert np.allclose(editor.apply(box, "make it 100 mm tall", scale_status="calibrated", frame=LEGACY_Z_UP).mesh.extents, (20, 30, 100))
base_y = editor.apply(box, "add a 5 mm base", scale_status="calibrated", frame=Y_UP).mesh
assert base_y.is_watertight and np.isclose(base_y.extents[1], 30 + 5 - 0.5, atol=1e-6) and np.allclose(base_y.extents[[0, 2]], (20, 40)), base_y.extents
assert np.isclose(base_y.bounds[0][1], box.bounds[0][1] - 4.5, atol=1e-6), "base grows downward along Y"
cut_y = editor.apply(box, "cut 3 mm off the bottom", scale_status="calibrated", frame=Y_UP).mesh
assert np.isclose(cut_y.extents[1], 27) and np.isclose(cut_y.bounds[0][1], box.bounds[0][1] + 3)
hole_y = editor.apply(box, "add a 6 mm hole", scale_status="calibrated", frame=Y_UP).mesh
assert hole_y.is_watertight and hole_y.volume < box.volume
assert not np.isclose(editor.apply(box, "add a 20 mm handle", scale_status="calibrated", frame=Y_UP).mesh.volume, box.volume)
rot = editor.apply(box, "rotate 90 degrees", frame=Y_UP).mesh
assert np.allclose(rot.extents, (40, 30, 20), atol=1e-6), "default rotation is about the up axis (Y)"
moved_up = editor.apply(box, "move 10 mm up", scale_status="calibrated", frame=Y_UP).mesh
assert np.isclose(moved_up.bounding_box.centroid[1] - box.bounding_box.centroid[1], 10)
moved_back = editor.apply(box, "move 10 mm back", scale_status="calibrated", frame=Y_UP).mesh
assert np.isclose(moved_back.bounding_box.centroid[2] - box.bounding_box.centroid[2], -10), "back is away from the glTF camera (-Z)"
report = validate_for_print(box, "calibrated", Y_UP)
assert report["dimensions_mm"] == {"width": 20, "height": 30, "depth": 40} and report["axis_convention"] == "y_up" and report["up_axis"] == "y"
assert validate_for_print(box, "calibrated")["dimensions_mm"] == {"width": 20, "depth": 30, "height": 40}, "bare legacy callers unchanged"

# legacy calibrated sidecar without up_axis: calibration axis stays Z and is now recorded explicitly as 'z'
legacy_dir = Path(tempfile.mkdtemp()); legacy_glb = legacy_dir / "legacy.glb"
legacy = trimesh.creation.box(extents=(0.02, 0.03, 0.04)); legacy.export(legacy_glb)
save_scale_metadata(legacy_glb, ScaleMetadata(status="calibrated", calibrated_axis="height", calibrated_value_mm=40, source_measurement="40 mm tall"))
meta = load_scale_metadata(legacy_glb); assert meta.up_axis is None and meta.frame is LEGACY_Z_UP
recal, recal_meta = calibrate_mesh(legacy_glb, "height 80 mm")
assert np.isclose(recal.extents[2], 80) and recal_meta.up_axis == "z", (recal.extents, recal_meta)
fresh_glb = legacy_dir / "fresh.glb"; legacy.export(fresh_glb)
fresh, fresh_meta = calibrate_mesh(fresh_glb, "height 80 mm")
assert np.isclose(fresh.extents[1], 80) and fresh_meta.up_axis == "y", "no sidecar -> glTF Y-up"

# ---------------------------------------------------------------- API level
MESH = {"factory": fx.lying_necked_bottle}
CALLS = []

class FakeProvider:
    name = "replicate-remote-gpu"

def fake_reconstruct(request, models_dir, allow_procedural_fallback=False):
    CALLS.append(1)
    mesh = MESH["factory"]()
    name = f"fake-axes-{len(CALLS)}.glb"
    path = models_dir / name
    mesh.export(path); mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="bottle", notes="mock", provider_kind="ai")

main.reconstruct = fake_reconstruct
main.select_provider = lambda: FakeProvider()
client = TestClient(main.app)

def auth(t): return {"Authorization": f"Bearer {t}"}
def key(): return {"Idempotency-Key": f"k{time.time_ns()}"}
def wait(job_id, token):
    for _ in range(300):
        p = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(token)).json()
        if p["status"] in ("done", "error"): return p
        time.sleep(0.05)
    raise AssertionError("timeout")
def photo():
    img = Image.new("RGB", (640, 480), (235, 235, 235)); ImageDraw.Draw(img).ellipse([200, 120, 440, 400], fill=(180, 40, 40))
    b = io.BytesIO(); img.save(b, "JPEG", quality=92); return b.getvalue()
def name_of(url): return Path(url.split("?")[0]).name
def glb(url): return trimesh.load(main.MODELS_DIR / name_of(url), force="mesh")
def stl(url): return trimesh.load(main.MODELS_DIR / name_of(url).replace(".glb", ".stl"), force="mesh")
def dims(result): return result["validation"]["dimensions_mm"]

token = client.post("/v1/auth/signup", json={"email": "axes@example.com", "password": "correct horse battery", "name": "axes"}).json()["token"]
r = client.post("/v1/geometry/generate-from-image", headers=auth(token), data={"label": "bottle"}, files={"image": ("a.jpg", photo(), "image/jpeg")})
gen = wait(r.json()["job_id"], token); assert gen["status"] == "done", gen
res0 = gen["result"]; project, url0, rev0 = res0["project_id"], res0["model_url"], res0["revision_id"]
assert res0["axis_convention"] == "y_up" and res0["up_axis"] == "y", "new AI output is recorded as glTF Y-up"
assert load_scale_metadata(main.MODELS_DIR / name_of(url0)).up_axis == "y"

# orientation: lying bottle (long along X) -> standing on Y; no size change
an = client.get(f"/v1/projects/{project}/models/{name_of(url0)}/analysis", headers=auth(token)).json()
assert an["axis_frame"]["convention"] == "y_up" and an["orientation"]["status"] == "rotation_suggested"
assert set(an["summary"]["labelled_extents"]) == {"width", "height", "depth"}
before = sorted(glb(url0).extents)
r = client.post("/v1/geometry/orient", headers={**auth(token), **key()}, json={"label": "bottle", "model_url": url0, "project_id": project, "base_revision_id": rev0, "source_up": an["orientation"]["suggested_up"], "center": True, "ground": True, "confirm": True})
assert r.status_code == 202, r.text
oriented = wait(r.json()["job_id"], token); assert oriented["status"] == "done", oriented
url1 = oriented["result"]["model_url"]; m1 = glb(url1)
assert np.allclose(sorted(m1.extents), before, rtol=1e-6) and m1.extents[1] == max(m1.extents), "bottle stands along Y, dimensions unchanged"
assert oriented["result"]["up_axis"] == "y" and oriented["result"]["validation"]["axis_convention"] == "y_up"
height_units, width_units, depth_units = m1.extents[1], m1.extents[0], m1.extents[2]

# calibrate height -> Y extent becomes exactly 100 mm; validation labels agree with the mesh
r = client.post("/v1/geometry/calibrate", headers={**auth(token), **key()}, json={"label": "bottle", "model_url": url1, "measurement": "This bottle is 100 mm tall", "project_id": project})
cal = wait(r.json()["job_id"], token); assert cal["status"] == "done", cal
url2 = cal["result"]["model_url"]; m2 = glb(url2); s2 = stl(url2)
assert np.isclose(m2.extents[1], 0.1, atol=1e-6) and dims(cal["result"])["height"] == 100, (m2.extents, dims(cal["result"]))
assert np.isclose(dims(cal["result"])["width"], width_units / height_units * 100, atol=0.02) and np.isclose(dims(cal["result"])["depth"], depth_units / height_units * 100, atol=0.02)
assert np.isclose(s2.extents[2], 100, atol=1e-3) and np.allclose(s2.extents, m2.extents[[0, 2, 1]] * 1000, rtol=1e-4), "STL is Z-up mm, GLB is Y-up m"

def edit(url, prompt):
    r = client.post("/v1/geometry/edit", headers={**auth(token), **key()}, json={"label": "bottle", "model_url": url, "prompt": prompt, "project_id": project})
    assert r.status_code == 202, r.text
    d = wait(r.json()["job_id"], token); assert d["status"] == "done", d
    return d["result"]

# set height / width / depth
e = edit(url2, "make it 120 mm tall"); d = dims(e); assert d["height"] == 120 and np.isclose(glb(e["model_url"]).extents[1], 0.12, atol=1e-6) and np.isclose(d["width"], dims(cal["result"])["width"], atol=0.02), d
e = edit(e["model_url"], "make it 60 mm wide"); d = dims(e); assert d["width"] == 60 and d["height"] == 120 and np.isclose(glb(e["model_url"]).extents[0], 0.06, atol=1e-6), d
e = edit(e["model_url"], "make it 50 mm deep"); d = dims(e); assert d["depth"] == 50 and d["width"] == 60 and d["height"] == 120 and np.isclose(glb(e["model_url"]).extents[2], 0.05, atol=1e-6), d
# scale 20%
e = edit(e["model_url"], "make it 20% larger"); d = dims(e); assert np.allclose([d["width"], d["height"], d["depth"]], [72, 144, 60], atol=0.05), d
# add a base: grows height only, downward (ground side)
before_base = glb(e["model_url"])
e = edit(e["model_url"], "add a 5 mm base"); d = dims(e); after_base = glb(e["model_url"])
assert np.isclose(d["height"], 144 + 5 - 0.5, atol=0.05) and np.isclose(d["width"], 72, atol=0.05) and np.isclose(d["depth"], 60, atol=0.05), d
assert after_base.bounds[0][1] < before_base.bounds[0][1] - 0.004 and np.isclose(after_base.bounds[1][1], before_base.bounds[1][1], atol=1e-6), "base added below the model"
assert np.isclose(stl(e["model_url"]).extents[2], d["height"], atol=0.05), "STL height is Z"
# move up (Y) and rotate about up axis
e = edit(e["model_url"], "move 10 mm up"); assert np.isclose(glb(e["model_url"]).bounds[0][1], after_base.bounds[0][1] + 0.01, atol=1e-6)
e = edit(e["model_url"], "rotate 90 degrees"); d = dims(e); assert np.isclose(d["width"], 60, atol=0.05) and np.isclose(d["depth"], 72, atol=0.05) and np.isclose(d["height"], 148.5, atol=0.05), d

# undo / redo / reset persist and dimensions follow the cursor
state = client.get(f"/v1/projects/{project}/revisions", headers=auth(token)).json()
seqs = [x["seq"] for x in state["revisions"]]; assert seqs == list(range(len(seqs))) and len(seqs) == 10
for idx in (len(seqs) - 2, len(seqs) - 1, 0):
    assert client.put(f"/v1/projects/{project}/cursor", headers=auth(token), json={"index": idx}).json()["project"]["cursor_index"] == idx
reopened = client.get(f"/v1/projects/{project}", headers=auth(token)).json()["project"]
assert reopened["cursor_index"] == 0 and reopened["revisions"][2]["validation"]["dimensions_mm"]["height"] == 100
assert all(rev["validation"]["axis_convention"] == "y_up" for rev in reopened["revisions"] if rev.get("validation"))
assert reopened["revisions"][0]["scale_status"] == "unknown" and reopened["revisions"][2]["calibration"]["axis"] == "height"

# exports: GLB served Y-up metres; STL served Z-up mm; both describe the same object
rev_last = reopened["revisions"][-1]
g = trimesh.load(io.BytesIO(client.get(rev_last["model_url"], headers=auth(token)).content), file_type="glb", force="mesh")
s = trimesh.load(io.BytesIO(client.get(rev_last["stl_url"], headers=auth(token)).content), file_type="stl", force="mesh")
assert np.allclose(s.extents, g.extents[[0, 2, 1]] * 1000, rtol=1e-4) and np.isclose(s.extents[2], rev_last["validation"]["dimensions_mm"]["height"], atol=0.05)

# sidecar restore after loss keeps the frame (no guessing)
sidecar = main.MODELS_DIR / name_of(rev_last["model_url"]).replace(".glb", ".metadata.json"); sidecar.unlink()
an_last = client.get(f"/v1/projects/{project}/models/{name_of(rev_last['model_url'])}/analysis", headers=auth(token)).json()
assert an_last["axis_frame"]["convention"] == "y_up" and sidecar.is_file()

# legacy calibrated model in a project: frame preserved, orient requires standardization, standardizing keeps the height value
legacy_name = f"legacy-{time.time_ns()}.glb"; legacy_path = main.MODELS_DIR / legacy_name
box_legacy = trimesh.creation.box(extents=(0.02, 0.03, 0.08)); box_legacy.export(legacy_path); box_legacy.export(legacy_path.with_suffix(".stl"))
save_scale_metadata(legacy_path, ScaleMetadata(status="calibrated", calibrated_axis="height", calibrated_value_mm=80, source_measurement="80 mm tall"))
pr = main.PROJECTS
legacy_project = main.RUNTIME.repo.create_project("legacyproj", main.RUNTIME.repo.get_user_by_email("axes@example.com")["id"], "Legacy", "box", time.time())
owner_id = legacy_project["owner_id"]
glb_art = pr.artifacts.register(owner_id, "legacyproj", "model_glb", legacy_path); pr.artifacts.register(owner_id, "legacyproj", "model_stl", legacy_path.with_suffix(".stl")); pr.artifacts.register(owner_id, "legacyproj", "sidecar", legacy_path.with_suffix(".metadata.json"))
main.RUNTIME.repo.append_revision("legacyproj", {"id": "legacyrev", "kind": "calibration", "job_id": None, "model_artifact_id": glb_art["id"], "stl_artifact_id": None, "provider": "physical-scale-calibrator", "provider_kind": "calibration", "change_kind": "geometry", "summary": "legacy", "scale_status": "calibrated", "calibration_json": '{"axis": "height", "value_mm": 80, "source_measurement": "80 mm tall"}', "validation_json": None, "metadata_json": "{}"}, None, time.time())
legacy_url = client.get("/v1/projects/legacyproj", headers=auth(token)).json()["project"]["revisions"][0]["model_url"]
an_legacy = client.get(f"/v1/projects/legacyproj/models/{legacy_name}/analysis", headers=auth(token)).json()
assert an_legacy["axis_frame"]["convention"] == "legacy_z_up" and an_legacy["summary"]["labelled_dimensions_mm"]["height"] == 80, an_legacy["summary"]
e = client.post("/v1/geometry/edit", headers={**auth(token), **key()}, json={"label": "box", "model_url": legacy_url, "prompt": "make it 100 mm tall", "project_id": "legacyproj"})
d = wait(e.json()["job_id"], token); assert d["status"] == "done", d
assert np.isclose(glb(d["result"]["model_url"]).extents[2], 0.1, atol=1e-6) and d["result"]["axis_convention"] == "legacy_z_up" and dims(d["result"])["height"] == 100, "legacy edit keeps Z as height"
assert np.isclose(stl(d["result"]["model_url"]).extents[2], 100, atol=1e-3)
r = client.post("/v1/geometry/orient", headers={**auth(token), **key()}, json={"label": "box", "model_url": d["result"]["model_url"], "project_id": "legacyproj", "center": True, "ground": True, "confirm": True})
assert r.status_code == 422 and r.json()["detail"]["code"] == "legacy_axes_require_standardization", r.text
r = client.post("/v1/geometry/orient", headers={**auth(token), **key()}, json={"label": "box", "model_url": d["result"]["model_url"], "project_id": "legacyproj", "source_up": "+z", "center": True, "ground": True, "confirm": True})
assert r.status_code == 202, r.text
std = wait(r.json()["job_id"], token); assert std["status"] == "done", std
m_std = glb(std["result"]["model_url"])
assert std["result"]["axis_convention"] == "y_up" and np.isclose(m_std.extents[1], 0.1, atol=1e-6) and dims(std["result"])["height"] == 100, "standardized: same height, now on Y"
assert "standardized" in std["result"]["edit_summary"]
assert client.get(f"/v1/projects/legacyproj/models/{legacy_name}/analysis", headers=auth(token)).json()["axis_frame"]["convention"] == "legacy_z_up", "earlier legacy revision untouched"

print("axis_frame_test: PASS", {"revisions": len(seqs), "calls": len(CALLS)})
