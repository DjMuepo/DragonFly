"""Phase 3.1 resource & security validation for the geometry-intelligence endpoints.

Checks: concurrency guard (429 busy, semaphore released after success *and* failure), large-mesh face cap and
peak RSS for a heavy mesh, ownership/auth on every new endpoint, revision consistency (stale and superseded
revisions), upload limits, and that none of these endpoints can trigger a provider (paid) call.
Run: PYTHONPATH=. python tests/intelligence_limits_test.py
"""
import io, os, resource, subprocess, sys, tempfile, threading, time
from pathlib import Path

DATA_DIR = tempfile.mkdtemp(prefix="dragonfly-limits-")
os.environ.update(EYE_DATA_DIR=DATA_DIR, EYE_STORAGE_DURABLE="1", EYE_SIGNING_SECRET="test-signing-secret", EYE_UPLOAD_MAX_BYTES=str(2 * 1024 * 1024),
                  EYE_DAILY_RECONSTRUCTION_QUOTA_PER_USER="50", EYE_DAILY_RECONSTRUCTION_QUOTA_PER_GUEST="50")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np, trimesh
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import app.runtime as runtime
runtime.migrate_legacy_storage = lambda settings: {"copied_files": 0, "conflicts": 0, "database_copied": False}
import app.main as main
import app.geometry_analysis as ga
import app.intelligence_routes as ir
from app.providers import ReconstructionOutput
import geometry_fixtures as fx

PROVIDER_CALLS = []
MESH = {"factory": fx.bottle_with_debris}

class FakeProvider:
    name = "replicate-remote-gpu"

def fake_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    mesh = MESH["factory"]()
    path = models_dir / f"limits-{len(PROVIDER_CALLS)}.glb"
    mesh.export(path); mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=path.name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="bottle", notes="mock", provider_kind="ai")

main.reconstruct = fake_reconstruct
main.select_provider = lambda: FakeProvider()
client = TestClient(main.app)

def auth(t): return {"Authorization": f"Bearer {t}"}
def key(): return {"Idempotency-Key": f"k{time.time_ns()}"}
def rss_mb(): return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
def wait(job_id, token):
    for _ in range(400):
        p = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(token)).json()
        if p["status"] in ("done", "error"): return p
        time.sleep(0.05)
    raise AssertionError("timeout")
def photo():
    img = Image.new("RGB", (640, 480), (235, 235, 235)); ImageDraw.Draw(img).ellipse([200, 120, 440, 400], fill=(180, 40, 40))
    b = io.BytesIO(); img.save(b, "JPEG", quality=92); return b.getvalue()
def name_of(url): return Path(url.split("?")[0]).name

owner = client.post("/v1/auth/signup", json={"email": "limits@example.com", "password": "correct horse battery", "name": "l"}).json()["token"]
intruder = client.post("/v1/auth/signup", json={"email": "other@example.com", "password": "correct horse battery", "name": "o"}).json()["token"]
r = client.post("/v1/geometry/generate-from-image", headers=auth(owner), data={"label": "bottle"}, files={"image": ("a.jpg", photo(), "image/jpeg")})
gen = wait(r.json()["job_id"], owner); assert gen["status"] == "done", gen
project, url0, rev0 = gen["result"]["project_id"], gen["result"]["model_url"], gen["result"]["revision_id"]
m0 = name_of(url0)
paid_before = len(PROVIDER_CALLS)
analysis0 = client.get(f"/v1/projects/{project}/models/{m0}/analysis", headers=auth(owner)).json()
debris = analysis0["recommended_remove_ids"]

# ---------------------------------------------------------------- ownership and auth on every Phase 3/3.1 endpoint
for path in (f"/v1/projects/{project}/models/{m0}/analysis", f"/v1/projects/{project}/models/{m0}/quality-report", f"/v1/projects/{project}/models/{m0}/components/preview.glb?highlight={debris[0]}", f"/v1/projects/{project}/models/{m0}/components/plan?recommended=true"):
    assert client.get(path).status_code == 401, path
    assert client.get(path, headers=auth(intruder)).status_code == 404, path
cleanup_body = {"label": "bottle", "model_url": url0, "project_id": project, "base_revision_id": rev0, "recommended": True, "confirm": True}
assert client.post("/v1/geometry/cleanup", headers=key(), json=cleanup_body).status_code == 401
assert client.post("/v1/geometry/cleanup", headers={**auth(intruder), **key()}, json=cleanup_body).status_code == 404
orient_body = {"label": "bottle", "model_url": url0, "project_id": project, "base_revision_id": rev0, "source_up": "+x", "confirm": True}
assert client.post("/v1/geometry/orient", headers=key(), json=orient_body).status_code == 401
assert client.post("/v1/geometry/orient", headers={**auth(intruder), **key()}, json=orient_body).status_code == 404
# a model name from another project cannot be reached through a project the caller owns (path traversal / cross-project)
other = client.post("/v1/geometry/generate-from-image", headers=auth(intruder), data={"label": "cup"}, files={"image": ("a.jpg", photo(), "image/jpeg")})
other_done = wait(other.json()["job_id"], intruder); other_model = name_of(other_done["result"]["model_url"]); other_project = other_done["result"]["project_id"]
assert client.get(f"/v1/projects/{project}/models/{other_model}/analysis", headers=auth(owner)).status_code == 404
assert client.get(f"/v1/projects/{project}/models/..%2F{m0}/analysis", headers=auth(owner)).status_code in (404, 422)
assert client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json={**cleanup_body, "model_url": other_done["result"]["model_url"]}).status_code == 404
print("ownership/auth OK")

# ---------------------------------------------------------------- revision consistency
assert client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json={**cleanup_body, "base_revision_id": "nope"}).json()["detail"]["code"] == "revision_stale"
r = client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json=cleanup_body); assert r.status_code == 202, r.text
cleaned = wait(r.json()["job_id"], owner); assert cleaned["status"] == "done", cleaned
first_branch = cleaned["result"]
# Branching from the original (undo, then edit) is allowed and supersedes the redo tail; the superseded revision is then frozen.
assert client.get(f"/v1/projects/{project}/models/{m0}/analysis", headers=auth(owner)).status_code == 200, "older revisions stay readable"
assert client.get(f"/v1/projects/{project}/models/{m0}/components/plan?remove={debris[0]}", headers=auth(owner)).status_code == 200, "dry-run on an older revision is allowed (nothing is written)"
r = client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json=cleanup_body); assert r.status_code == 202, r.text
cleaned = wait(r.json()["job_id"], owner); assert cleaned["status"] == "done", cleaned
old_url, old_rev = first_branch["model_url"], first_branch["revision_id"]
assert client.get(f"/v1/projects/{project}/models/{name_of(old_url)}/analysis", headers=auth(owner)).status_code == 409, "superseded revision is frozen"
assert client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json={**cleanup_body, "model_url": old_url, "base_revision_id": old_rev}).status_code == 409
assert client.post("/v1/geometry/orient", headers={**auth(owner), **key()}, json={**orient_body, "model_url": old_url, "base_revision_id": old_rev}).status_code == 409
assert (main.MODELS_DIR / name_of(old_url)).is_file(), "superseded revision files are preserved, never deleted"
rev1 = cleaned["result"]["revision_id"]; url1 = cleaned["result"]["model_url"]
replay_key = key()
a = client.post("/v1/geometry/orient", headers={**auth(owner), **replay_key}, json={**orient_body, "model_url": url1, "base_revision_id": rev1})
b = client.post("/v1/geometry/orient", headers={**auth(owner), **replay_key}, json={**orient_body, "model_url": url1, "base_revision_id": rev1})
assert a.status_code == 202 and b.json()["job_id"] == a.json()["job_id"], "same Idempotency-Key replays the same job"
assert client.post("/v1/geometry/orient", headers={**auth(owner), **replay_key}, json={**orient_body, "model_url": url1, "base_revision_id": rev1, "center": True}).status_code == 409, "key reuse with a different payload is rejected"
wait(a.json()["job_id"], owner)
print("revision consistency OK")

# ---------------------------------------------------------------- upload limits (photo endpoints, public but bounded)
big = b"x" * (2 * 1024 * 1024 + 1)
assert client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", big, "image/jpeg")}).status_code == 413
assert client.post("/v1/geometry/isolation-preview", files={"image": ("a.jpg", big, "image/jpeg")}).status_code == 413
assert client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", b"", "image/jpeg")}).status_code == 413
assert client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", b"GIF89a-not-really", "image/gif")}).status_code == 400
def big_jpeg(side: int, quality: int) -> bytes:
    # Rendered in a child process so the test's own pixel buffers do not pollute this process's peak-RSS figures.
    out = Path(DATA_DIR) / f"big-{side}.jpg"
    code = f"from PIL import Image, ImageDraw; im = Image.new('RGB', ({side}, {side}), 'white'); ImageDraw.Draw(im).ellipse([{side // 3}, {side // 4}, {side * 2 // 3}, {side * 3 // 4}], fill=(40, 40, 180)); im.save({str(out)!r}, 'JPEG', quality={quality})"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
    return out.read_bytes()
bomb = big_jpeg(9000, 10)  # 81 MP > MAX_PIXELS
assert len(bomb) < 2 * 1024 * 1024
r = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", bomb, "image/jpeg")})
assert r.status_code == 400 and r.json()["detail"]["code"] == "image_invalid", "81 MP decompression bomb is refused, not decoded"
hb = big_jpeg(6000, 20)  # 36 MP: allowed, decoded via draft mode
assert len(hb) < 2 * 1024 * 1024
before_rss = rss_mb()
r = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", hb, "image/jpeg")})
assert r.status_code == 200, r.text
r = client.post("/v1/geometry/isolation-preview", data={"crop_box": "0.3,0.2,0.7,0.8", "mask_background": "true"}, files={"image": ("a.jpg", hb, "image/jpeg")})
assert r.status_code == 200, r.text
photo_delta = rss_mb() - before_rss
print(f"photo-check + isolation-preview on a 36 MP photo (draft decode): +{photo_delta:.0f} MB peak RSS (process peak {rss_mb():.0f} MB)")
assert rss_mb() < 480, f"peak RSS {rss_mb():.0f} MB exceeds the 512 MB instance budget"
print("upload limits OK")

# ---------------------------------------------------------------- concurrency guard
def hammer(n, path, headers):
    codes = []
    lock = threading.Lock()
    def one():
        c = client.get(path, headers=headers).status_code
        with lock: codes.append(c)
    threads = [threading.Thread(target=one) for _ in range(n)]
    for t in threads: t.start()
    for t in threads: t.join()
    return codes
original_analyze = ga.analyze_mesh
def slow_analyze(*a, **k):
    time.sleep(0.4)
    return original_analyze(*a, **k)
ga.analyze_mesh = slow_analyze
try:
    codes = hammer(6, f"/v1/projects/{project}/models/{m0}/analysis", auth(owner))
finally:
    ga.analyze_mesh = original_analyze
assert set(codes) <= {200, 429} and codes.count(200) >= 1 and codes.count(429) >= 1, codes
assert client.get(f"/v1/projects/{project}/models/{m0}/analysis", headers=auth(owner)).status_code == 200, "semaphore released after the burst"
assert client.get(f"/v1/projects/{project}/models/{m0}/components/preview.glb?highlight=bogus", headers=auth(owner)).status_code == 422
assert client.get(f"/v1/projects/{project}/models/{m0}/analysis", headers=auth(owner)).status_code == 200, "semaphore released after a failed request"
assert ir.HEAVY._value == 1, "heavy semaphore must be fully released"
busy = client.post("/v1/geometry/photo-check", files={"image": ("a.jpg", photo(), "image/jpeg")})
assert busy.status_code == 200
print(f"concurrency OK: {codes}")

# ---------------------------------------------------------------- large mesh inputs
heavy = trimesh.creation.icosphere(subdivisions=7)  # 327,680 faces
heavy_path = main.MODELS_DIR / f"heavy-{time.time_ns()}.glb"; heavy.export(heavy_path)
owner_id = main.RUNTIME.repo.get_user_by_email("limits@example.com")["id"]
heavy_project = main.RUNTIME.repo.create_project("heavyproj", owner_id, "Heavy", "sphere", time.time())
art = main.PROJECTS.artifacts.register(owner_id, "heavyproj", "model_glb", heavy_path)
main.RUNTIME.repo.append_revision("heavyproj", {"id": "heavyrev", "kind": "generate", "job_id": None, "model_artifact_id": art["id"], "stl_artifact_id": None, "provider": "x", "provider_kind": "ai", "change_kind": None, "summary": "heavy", "scale_status": "unknown", "calibration_json": None, "validation_json": None, "metadata_json": "{}"}, None, time.time())
start_rss, started = rss_mb(), time.time()
r = client.get(f"/v1/projects/heavyproj/models/{heavy_path.name}/analysis", headers=auth(owner)); assert r.status_code == 200, r.text
elapsed = time.time() - started
heavy_report = r.json(); assert heavy_report["summary"]["faces"] == len(heavy.faces) and heavy_report["summary"]["component_count"] == 1
print(f"{len(heavy.faces)} faces analysed in {elapsed:.1f}s, process peak RSS {rss_mb():.0f} MB (+{rss_mb() - start_rss:.0f} MB)")
assert rss_mb() < 480, f"peak RSS {rss_mb():.0f} MB exceeds the 512 MB instance budget"
# Clean-room measurement: a fresh interpreter that only loads + analyses + previews the heavy mesh (what a worker does).
code = (
    "import resource, sys, time; sys.path.insert(0, '.'); import trimesh; from app import geometry_analysis as ga; from pathlib import Path;"
    f"p = Path({str(heavy_path)!r}); t = time.time(); loaded = ga.load_mesh_preserving(p); a = ga.analyze_mesh(loaded, 'unknown', None);"
    "pv = ga.preview_mesh(loaded.mesh, a, [], [], mark_flagged=True).export(file_type='glb');"
    "keep = ~(a['_labels'] < 0); ga.dimension_change(loaded.mesh, keep, __import__('app.axes', fromlist=['Y_UP']).Y_UP, None);"
    "print(round(time.time() - t, 2), round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024))"
)
proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, cwd=str(Path(__file__).resolve().parents[1]))
assert proc.returncode == 0, proc.stderr
clean_seconds, clean_peak = proc.stdout.split()[-2:]
print(f"clean-room worker: {len(heavy.faces)} faces load+analyse+preview in {clean_seconds}s, peak RSS {clean_peak} MB")
assert int(clean_peak) < 480, f"worker peak RSS {clean_peak} MB exceeds the 512 MB instance budget"
pv = client.get(f"/v1/projects/heavyproj/models/{heavy_path.name}/components/preview.glb?flagged=true", headers=auth(owner)); assert pv.status_code == 200 and len(pv.content) > 1000
original_cap = ga.MAX_ANALYSIS_FACES
ga.MAX_ANALYSIS_FACES = 1000
try:
    capped = client.get(f"/v1/projects/heavyproj/models/{heavy_path.name}/analysis", headers=auth(owner))
    assert capped.status_code == 422 and capped.json()["detail"]["code"] == "geometry_unreadable", capped.text
    capped_plan = client.get(f"/v1/projects/heavyproj/models/{heavy_path.name}/components/plan?recommended=true", headers=auth(owner))
    assert capped_plan.status_code == 422
    r = client.post("/v1/geometry/cleanup", headers={**auth(owner), **key()}, json={"label": "sphere", "model_url": f"http://testserver/v1/projects/heavyproj/models/{heavy_path.name}", "project_id": "heavyproj", "component_ids": ["c_0000000000"], "confirm": True})
    assert r.status_code == 422, "oversized meshes cannot be queued for cleanup"
finally:
    ga.MAX_ANALYSIS_FACES = original_cap
assert ir.HEAVY._value == 1
print("large mesh OK")

# ---------------------------------------------------------------- no paid predictions from any intelligence endpoint
assert len(PROVIDER_CALLS) == paid_before + 1, f"only the intruder's own generation may have called the provider: {PROVIDER_CALLS}"
print(f"intelligence_limits_test OK peak_rss_mb={rss_mb():.0f}")
