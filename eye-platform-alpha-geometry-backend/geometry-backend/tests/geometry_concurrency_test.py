"""Phase 3.1 corrective sprint: geometry-analysis concurrency regression.

Reproduces the staging failure (analysis and quality-report issued together -> one of them 429) against the real
semaphore, then verifies the corrected contract:
  * still exactly one heavy task at a time (memory protection unchanged),
  * brief overlaps are absorbed by a short bounded wait, excess callers get 429 **with** Retry-After and a
    ``retry_after_seconds`` field,
  * the slot is released after success, after a failure and after a client disconnect mid-request,
  * the overlay GLB names one node/material per listed component (tap-to-select on web),
  * cleanup of the detached debris persists a new revision and the previous revision is restorable (undo).
Uses a bottle mesh with detached debris, scaled to a realistic face count so requests genuinely overlap.
Run: EYE_DATA_DIR=$(mktemp -d) PYTHONPATH=. python tests/geometry_concurrency_test.py
"""
import io, json, os, socket, struct, sys, tempfile, threading, time, urllib.error, urllib.request
from pathlib import Path

DATA_DIR = tempfile.mkdtemp(prefix="dragonfly-concurrency-")
os.environ.update(EYE_DATA_DIR=DATA_DIR, EYE_STORAGE_DURABLE="1", EYE_SIGNING_SECRET="test-signing-secret",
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

PROVIDER_CALLS: list[str] = []


def realistic_bottle_with_debris() -> trimesh.Trimesh:
    """Like ``fx.bottle_with_debris`` (one body + the same 2 detached specks) but ~80k faces, like a staging model."""
    body = trimesh.creation.icosphere(subdivisions=6, radius=0.35)
    body.apply_scale([1.0, 1.0, 2.3])
    parts = [body]
    for offset in ([1.2, 0.4, 0.2], [-1.0, -0.6, 0.9]):
        speck = trimesh.creation.icosphere(subdivisions=1, radius=0.02)
        speck.apply_translation(offset)
        parts.append(speck)
    return trimesh.util.concatenate(parts)


class FakeProvider:
    name = "replicate-remote-gpu"


def fake_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    path = models_dir / f"concurrency-{len(PROVIDER_CALLS)}.glb"
    mesh = realistic_bottle_with_debris()
    mesh.export(path); mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=path.name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="bottle", notes="mock", provider_kind="ai")


main.reconstruct = fake_reconstruct
main.select_provider = lambda: FakeProvider()
client = TestClient(main.app)


def auth(t): return {"Authorization": f"Bearer {t}"}
def key(): return {"Idempotency-Key": f"k{time.time_ns()}"}
def name_of(url): return Path(url.split("?")[0]).name
def photo():
    img = Image.new("RGB", (640, 480), (235, 235, 235)); ImageDraw.Draw(img).ellipse([200, 120, 440, 400], fill=(180, 40, 40))
    b = io.BytesIO(); img.save(b, "JPEG", quality=92); return b.getvalue()
def wait(job_id, token):
    for _ in range(600):
        p = client.get(f"/v1/geometry/jobs/{job_id}", headers=auth(token)).json()
        if p["status"] in ("done", "error"): return p
        time.sleep(0.05)
    raise AssertionError("timeout")
def parallel(calls):
    """Run ``calls`` (name -> thunk returning a Response) at the same time; return {name: (status, retry_after, json)}."""
    out, lock, go = {}, threading.Lock(), threading.Barrier(len(calls))
    def one(name, thunk):
        go.wait()
        res = thunk()
        with lock: out[name] = (res.status_code, res.headers.get("retry-after"), res.json() if res.headers.get("content-type", "").startswith("application/json") else None)
    threads = [threading.Thread(target=one, args=item) for item in calls.items()]
    for t in threads: t.start()
    for t in threads: t.join()
    return out


token = client.post("/v1/auth/signup", json={"email": "concurrency@example.com", "password": "correct horse battery", "name": "c"}).json()["token"]
H = auth(token)
gen = wait(client.post("/v1/geometry/generate-from-image", headers=H, data={"label": "bottle"}, files={"image": ("a.jpg", photo(), "image/jpeg")}).json()["job_id"], token)
assert gen["status"] == "done", gen
project, url0, rev0 = gen["result"]["project_id"], gen["result"]["model_url"], gen["result"]["revision_id"]
m0 = name_of(url0)
paid_calls_after_generation = len(PROVIDER_CALLS)
A = f"/v1/projects/{project}/models/{m0}/analysis"
Q = f"/v1/projects/{project}/models/{m0}/quality-report"
P = f"/v1/projects/{project}/models/{m0}/components/preview.glb"
PLAN = f"/v1/projects/{project}/models/{m0}/components/plan"

first = client.get(A, headers=H); assert first.status_code == 200, first.text
analysis = first.json()
assert analysis["summary"]["faces"] > 50_000 and analysis["summary"]["component_count"] == 3, analysis["summary"]
debris = analysis["recommended_remove_ids"]; assert len(debris) == 2, analysis["components"]
solo_ms = analysis["processing_ms"]
print(f"fixture: {analysis['summary']['faces']} faces, 3 components, 2 flagged as debris, single analysis {solo_ms} ms")

# ---------------------------------------------------------------- 1. the staging regression, against the real guard
# Before the fix the second of two simultaneous requests was rejected immediately (no Retry-After). With the bounded
# wait both now succeed when the first finishes within the wait window.
both = parallel({"analysis": lambda: client.get(A, headers=H), "quality-report": lambda: client.get(Q, headers=H)})
assert {code for code, _, _ in both.values()} == {200}, both
print(f"simultaneous analysis + quality-report: {[(k, v[0]) for k, v in both.items()]} (bounded wait absorbed the overlap)")

# With the wait disabled the old behaviour is visible: one request wins, the other is told to retry after N seconds.
original_wait = ir.HEAVY_WAIT_SECONDS
ir.HEAVY_WAIT_SECONDS = 0.0
try:
    strict = parallel({"analysis": lambda: client.get(A, headers=H), "quality-report": lambda: client.get(Q, headers=H)})
finally:
    ir.HEAVY_WAIT_SECONDS = original_wait
codes = sorted(v[0] for v in strict.values())
assert codes == [200, 429], strict
busy = next(v for v in strict.values() if v[0] == 429)
assert busy[1] and int(busy[1]) >= 1, f"429 must carry Retry-After: {busy}"
assert busy[2]["detail"]["code"] == "busy" and busy[2]["detail"]["retry_after_seconds"] == int(busy[1]), busy
print(f"strict mode reproduces the staging 429 and now advertises Retry-After={busy[1]}s")

# ---------------------------------------------------------------- 2. still one heavy task at a time; burst is bounded
original_analyze = ga.analyze_mesh
running, peak, counter_lock = 0, 0, threading.Lock()
def counting_analyze(*a, **k):
    global running, peak
    with counter_lock:
        running += 1; peak = max(peak, running)
    try:
        time.sleep(0.3)
        return original_analyze(*a, **k)
    finally:
        with counter_lock: running -= 1
ga.analyze_mesh = counting_analyze
try:
    burst = parallel({f"r{i}": (lambda: client.get(A, headers=H)) for i in range(6)})
finally:
    ga.analyze_mesh = original_analyze
burst_codes = sorted(v[0] for v in burst.values())
assert peak == 1, f"heavy work must never overlap (peak {peak})"
assert burst_codes.count(200) >= 1 and burst_codes.count(429) >= 1 and set(burst_codes) <= {200, 429}, burst_codes
assert burst_codes.count(200) <= 1 + ir.HEAVY_MAX_WAITERS, f"at most 1 running + {ir.HEAVY_MAX_WAITERS} waiting may succeed: {burst_codes}"
assert all(v[1] for v in burst.values() if v[0] == 429), "every 429 carries Retry-After"
assert ir.HEAVY._value == 1 and ir._WAITERS == 0, "slot and waiter count fully released after the burst"
print(f"burst of 6: {burst_codes}, peak concurrent heavy tasks = {peak}")

# ---------------------------------------------------------------- 3. release after failure
bad = client.get(f"{P}?highlight=bogus", headers=H); assert bad.status_code == 422, bad.text
assert client.get(A, headers=H).status_code == 200 and ir.HEAVY._value == 1, "slot released after a failed request"

# ---------------------------------------------------------------- 4. release after a client disconnect (real server)
import uvicorn
sock = socket.socket(); sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]; sock.close()
server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=port, log_level="error"))
server_thread = threading.Thread(target=server.run, daemon=True); server_thread.start()
for _ in range(100):
    if server.started: break
    time.sleep(0.05)
assert server.started, "uvicorn did not start"
def slow_for_disconnect(*a, **k):
    time.sleep(0.8)
    return original_analyze(*a, **k)
ga.analyze_mesh = slow_for_disconnect
try:
    request = urllib.request.Request(f"http://127.0.0.1:{port}{A}", headers=H)
    started = time.time()
    try:
        urllib.request.urlopen(request, timeout=0.2)
        raise AssertionError("the client was supposed to give up")
    except (urllib.error.URLError, socket.timeout, TimeoutError):
        pass
    gave_up_after = time.time() - started
    assert gave_up_after < 0.6, f"client should have disconnected early ({gave_up_after:.2f}s)"
    # The abandoned request is still running server-side; it must finish and release the slot on its own.
    deadline = time.time() + 5
    while time.time() < deadline and ir.HEAVY._value != 1:
        time.sleep(0.05)
    assert ir.HEAVY._value == 1, "slot must be released after the abandoned request completes"
finally:
    ga.analyze_mesh = original_analyze
after = urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{A}", headers=H), timeout=30)
assert after.status == 200
server.should_exit = True; server_thread.join(timeout=10)
print("slot released after failure and after a mid-request client disconnect")

# ---------------------------------------------------------------- 5. overlay GLB is pickable per component
overlay = client.get(f"{P}?highlight={debris[0]}&flagged=true", headers=H)
assert overlay.status_code == 200 and overlay.headers["content-type"] == "model/gltf-binary"
glb = overlay.content
length = struct.unpack("<I", glb[12:16])[0]; gltf = json.loads(glb[20:20 + length])
material_names = {m.get("name") for m in gltf["materials"]}
node_names = {n.get("name") for n in gltf["nodes"]}
listed_ids = {c["id"] for c in analysis["components"]}
assert listed_ids <= material_names and listed_ids <= node_names, (material_names, node_names)
colour = {m["name"]: [round(v, 2) for v in m["pbrMetallicRoughness"]["baseColorFactor"]] for m in gltf["materials"]}
assert colour[debris[0]] == [0.98, 0.8, 0.08, 1.0], colour  # highlighted = yellow
assert colour[debris[1]] == [0.96, 0.55, 0.16, 1.0], colour  # flagged = orange
back = trimesh.load(io.BytesIO(glb), file_type="glb")
assert sum(len(g.faces) for g in back.geometry.values()) == analysis["summary"]["faces"], "overlay keeps every face"
result = client.get(f"{P}?mode=result&remove={','.join(debris)}", headers=H); assert result.status_code == 200
print(f"overlay GLB: {len(gltf['materials'])} named materials/nodes, highlight + flagged colours correct, result preview OK")

# ---------------------------------------------------------------- 6. plan -> cleanup -> new revision -> undo
plan = client.get(f"{PLAN}?remove={','.join(debris)}", headers=H).json()
assert plan["ok"] and sorted(plan["removed_component_ids"]) == sorted(debris) and plan["original_recoverable"] and not plan["requires_large_removal_confirmation"], plan
r = client.post("/v1/geometry/cleanup", headers={**H, **key()}, json={"label": "bottle", "model_url": url0, "project_id": project, "base_revision_id": rev0, "component_ids": debris, "action": "remove", "confirm": True})
assert r.status_code == 202, r.text
done = wait(r.json()["job_id"], token); assert done["status"] == "done", done
cleaned_url = done["result"]["model_url"]; cleaned = name_of(cleaned_url)
assert cleaned != m0 and done["result"]["revision_seq"] == 1
view = client.get(f"/v1/projects/{project}", headers=H).json()["project"]
assert view["revision_count"] == 2 and view["cursor_index"] == 1, (view["revision_count"], view["cursor_index"])
assert client.get(f"/v1/projects/{project}/models/{cleaned}/analysis", headers=H).json()["summary"]["component_count"] == 1
# original revision is intact and undo (cursor back) works
assert client.get(A, headers=H).json()["summary"]["component_count"] == 3, "original revision must remain analysable"
undo = client.put(f"/v1/projects/{project}/cursor", headers=H, json={"index": 0}); assert undo.status_code == 200, undo.text
assert undo.json()["project"]["cursor_index"] == 0
assert client.get(f"/v1/projects/{project}", headers=H).json()["project"]["revision_count"] == 2, "undo keeps the cleaned revision for redo"
# stale base revision is refused
stale = client.post("/v1/geometry/cleanup", headers={**H, **key()}, json={"label": "bottle", "model_url": cleaned_url, "project_id": project, "base_revision_id": rev0, "component_ids": debris, "action": "remove", "confirm": True})
assert stale.status_code == 409 and stale.json()["detail"]["code"] == "revision_stale", stale.text
assert ir.HEAVY._value == 1 and ir._WAITERS == 0
assert len(PROVIDER_CALLS) == paid_calls_after_generation, "no intelligence endpoint may call the provider"
caps = client.get("/v1/geometry/capabilities").json()
assert "busy_retry_after" in caps["features"] and caps["concurrency"]["heavy_slots"] == 1
print("cleanup persisted revision 1, undo restored cursor 0, stale base refused, no paid calls")
# ---------------------------------------------------------------- 7. read-only sampled thickness (no paid calls)
T = f"/v1/projects/{project}/models/{m0}/sampled-thickness"
assert client.get(T, params={"revision_id": rev0}).status_code == 401
r = client.get(T, headers=H, params={"revision_id": "wrong-revision"})
assert r.status_code == 409 and r.json()["detail"]["code"] == "revision_stale", r.text
r = client.get(T, headers=H, params={"revision_id": rev0})
assert r.status_code == 200 and r.json()["status"] == "not_measured", r.text
assert r.json()["minimum_sampled_mm"] is None
assert len(PROVIDER_CALLS) == paid_calls_after_generation

# Generate a known analytic box through the existing fake provider, calibrate it and measure its saved revision.
def fake_box_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    path = models_dir / "precision-test-box.glb"
    mesh = trimesh.creation.box(extents=[1, 1, 1])
    mesh.export(path); mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=path.name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="object", notes="analytic fixture", provider_kind="ai")

main.reconstruct = fake_box_reconstruct
box_job = client.post("/v1/geometry/generate-from-image", headers=H, data={"label": "box"}, files={"image": ("box.jpg", photo(), "image/jpeg")})
assert box_job.status_code in (200, 202), box_job.text
box_done = wait(box_job.json()["job_id"], token)
assert box_done["status"] == "done", box_done
box = box_done["result"]
box_project = box["project_id"]
cal = client.post("/v1/geometry/calibrate", headers={**H, **key()}, json={"label":"box", "model_url":box["model_url"], "project_id":box_project, "measurement":"20 mm tall"})
assert cal.status_code == 202, cal.text
cal_done = wait(cal.json()["job_id"], token)
assert cal_done["status"] == "done", cal_done
calibrated = cal_done["result"]
T = f"/v1/projects/{box_project}/models/{name_of(calibrated['model_url'])}/sampled-thickness"
before = client.get(f"/v1/projects/{box_project}", headers=H).json()["project"]
before_calls = len(PROVIDER_CALLS)
r = client.get(T, headers=H, params={"revision_id": calibrated["revision_id"]})
assert r.status_code == 200, r.text
measured = r.json()
assert measured["status"] == "sampled" and abs(measured["minimum_sampled_mm"] - 20) < 0.001, measured
assert measured["revision_id"] == calibrated["revision_id"]
assert len(measured["samples_mm"]) == measured["accepted_count"] == 128
P = T + "-preview.glb"
params = {"revision_id": calibrated["revision_id"], "threshold_mm": 21}
assert client.get(P, params=params).status_code == 401
assert client.get(P, headers=H, params={**params, "revision_id": "wrong"}).status_code == 409
assert client.get(P, headers=H, params={**params, "revision_id": ""}).status_code == 422
assert client.get(P, headers=H, params={**params, "threshold_mm": 0}).status_code == 422
r = client.get(P, headers=H, params=params)
assert r.status_code == 200 and r.content[:4] == b"glTF", r.status_code
assert r.headers["Cache-Control"] == "no-store"
# Selected chord and protected box smoothing preview are read-only.
I = T.removesuffix("/sampled-thickness") + "/sample-inspection"
ip = {"revision_id": calibrated["revision_id"], "sample_index": 0, "mode": "trace"}
assert client.get(I, params=ip).status_code == 401
assert client.get(I, headers=H, params={**ip, "revision_id": "wrong"}).status_code == 409
assert client.get(I, headers=H, params={**ip, "sample_index": 128}).status_code == 422
assert client.get(I, headers=H, params={**ip, "mode": "edit"}).status_code == 422
r = client.get(I, headers=H, params=ip)
assert r.status_code == 200, r.text
assert r.headers["Cache-Control"] == "no-store"
trace = r.json()
assert trace["sample_index"] == 0 and trace["revision_id"] == calibrated["revision_id"]
assert abs(trace["sample_mm"] - 20) < 0.001
import base64
assert base64.b64decode(trace["preview_glb_base64"]).startswith(b"glTF")
detail_params = {**ip, "mode": "trace_detail"}
assert client.get(I, params=detail_params).status_code == 401
assert client.get(I, headers=H, params={**detail_params, "revision_id": "wrong"}).status_code == 409
r = client.get(I, headers=H, params=detail_params)
assert r.status_code == 200 and r.headers["Cache-Control"] == "no-store", r.text
detail = r.json()
assert detail["mode"] == "trace_detail" and detail["sample_index"] == trace["sample_index"]
assert detail["revision_id"] == trace["revision_id"] and detail["sample_mm"] == trace["sample_mm"]
assert base64.b64decode(detail["preview_glb_base64"]).startswith(b"glTF")
r = client.get(I, headers=H, params={**ip, "mode": "smooth"})
assert r.status_code == 200 and r.json()["status"] == "not_available", r.text
assert r.json()["preview_glb_base64"] is None
tp = {**ip, "mode": "thicken", "target_mm": 21}
assert client.get(I, headers=H, params={**ip, "mode": "thicken"}).status_code == 422
assert client.get(I, headers=H, params={**tp, "target_mm": 101}).status_code == 422
assert client.get(I, params=tp).status_code == 401
assert client.get(I, headers=H, params={**tp, "revision_id": "wrong"}).status_code == 409
r = client.get(I, headers=H, params=tp)
assert r.status_code == 200 and r.headers["Cache-Control"] == "no-store", r.text
trial = r.json()
assert trial["status"] == "not_available" and trial["preview_glb_base64"] is None
assert trial["target_mm"] == 21 and trial["sample_mm"] == trace["sample_mm"]
assert trial["revision_id"] == trace["revision_id"] and trial["sample_index"] == 0
after = client.get(f"/v1/projects/{box_project}", headers=H).json()["project"]
assert (before["revision_count"], before["cursor_index"]) == (after["revision_count"], after["cursor_index"])
assert len(PROVIDER_CALLS) == before_calls and ir.HEAVY._value == 1

other = client.post("/v1/auth/signup", json={"email":"thickness-other@example.com", "password":"correct horse battery", "name":"other"}).json()["token"]
r = client.get(T, headers=auth(other), params={"revision_id":calibrated["revision_id"]})
assert r.status_code in (403, 404), r.text
assert client.get(P, headers=auth(other), params=params).status_code in (403, 404)
assert client.get(I, headers=auth(other), params=ip).status_code in (403, 404)
assert client.get(I, headers=auth(other), params=detail_params).status_code in (403, 404)
print("sampled thickness and threshold markers: calibrated 20 mm cube, stale/unauthorized requests refused, no new revision or paid calls")
print("local inspection: trace and protected cube refusal, no edits/paid calls, stale and unauthorized refused")
assert client.get(I, headers=auth(other), params=tp).status_code in (403, 404)
print("local thickness trial: bounded target, protected cube refusal, no edits/paid calls, stale and unauthorized refused")
# Exercise a successful paired trial through the real revision-scoped route too.
def fake_tube_reconstruct(request, models_dir, allow_procedural_fallback=False):
    PROVIDER_CALLS.append(request.job_id)
    path = models_dir / "precision-test-tube.glb"
    z = np.linspace(-.04, .04, 41)
    profile = np.array([[.04, zz] for zz in z] + [[.038, zz] for zz in z[::-1]] + [[.04, z[0]]])
    mesh = trimesh.creation.revolve(profile, sections=128)
    mesh.export(path); mesh.export(path.with_suffix(".stl"))
    return ReconstructionOutput(engine="replicate-remote-gpu", model_name=path.name, model_path=path, stl_name=path.with_suffix(".stl").name, stl_path=path.with_suffix(".stl"), detected_family="object", notes="analytic fixture", provider_kind="ai")

main.reconstruct = fake_tube_reconstruct
tube_job = client.post("/v1/geometry/generate-from-image", headers=H, data={"label": "tube"}, files={"image": ("tube.jpg", photo(), "image/jpeg")})
assert tube_job.status_code in (200, 202), tube_job.text
tube_done = wait(tube_job.json()["job_id"], token)
assert tube_done["status"] == "done", tube_done
tube = tube_done["result"]
tube_project = tube["project_id"]
cal = client.post("/v1/geometry/calibrate", headers={**H, **key()}, json={"label":"tube", "model_url":tube["model_url"], "project_id":tube_project, "measurement":"80 mm tall"})
assert cal.status_code == 202, cal.text
cal_done = wait(cal.json()["job_id"], token)
assert cal_done["status"] == "done", cal_done
tube_cal = cal_done["result"]
tube_name = name_of(tube_cal["model_url"])
tube_path = main.MODELS_DIR / tube_name
original_bytes = tube_path.read_bytes()
tube_before = client.get(f"/v1/projects/{tube_project}", headers=H).json()["project"]
tube_calls = len(PROVIDER_CALLS)
tube_base = f"/v1/projects/{tube_project}/models/{tube_name}"
measure = client.get(tube_base + "/sampled-thickness", headers=H, params={"revision_id": tube_cal["revision_id"]})
assert measure.status_code == 200 and measure.json()["status"] == "sampled", measure.text
for ix, mm in enumerate(measure.json()["samples_mm"]):
    if not 1.9 < mm < 2.1:
        continue
    r = client.get(tube_base + "/sample-inspection", headers=H, params={"revision_id": tube_cal["revision_id"], "mode": "thicken", "sample_index": ix, "target_mm": mm+.1})
    assert r.status_code == 200, r.text
    result = r.json()
    if result["status"] == "preview":
        assert result["chord_after_mm"] > result["chord_before_mm"], result
        assert abs(result["chord_before_mm"] - mm) < .0001
        assert base64.b64decode(result["preview_glb_base64"]).startswith(b"glTF")
        break
else:
    raise AssertionError("No accepted tube sample admitted a trial")
tube_after = client.get(f"/v1/projects/{tube_project}", headers=H).json()["project"]
assert (tube_before["revision_count"], tube_before["cursor_index"]) == (tube_after["revision_count"], tube_after["cursor_index"])
assert tube_path.read_bytes() == original_bytes and len(PROVIDER_CALLS) == tube_calls and ir.HEAVY._value == 1
print("local thickness trial: calibrated tube candidate improved the same chord, saved GLB byte-identical")
# Phase 3.4: preview, explicit confirmation, authenticated commit, and persistent undo.
RP = tube_base + "/repair-preview"
params = {"revision_id": tube_cal["revision_id"], "threshold_mm": 2.1}
assert client.get(RP, params=params).status_code == 401
assert client.get(RP, headers=auth(other), params=params).status_code in (403, 404)
repair = client.get(RP, headers=H, params=params)
assert repair.status_code == 200, repair.text
candidate = repair.json()
assert candidate["status"] == "preview", candidate
assert base64.b64decode(candidate["preview_glb_base64"]).startswith(b"glTF")
report = candidate["report"]
assert report["total_below_after"] < report["total_below_before"], report
assert tube_path.read_bytes() == original_bytes
assert client.get(f"/v1/projects/{tube_project}", headers=H).json()["project"]["revision_count"] == tube_before["revision_count"]
body = {"label": "tube", "project_id": tube_project, "model_url": tube_cal["model_url"], "base_revision_id": tube_cal["revision_id"], "threshold_mm": 2.1, "preview_id": candidate["preview_id"], "confirm": False}
assert client.post("/v1/geometry/repair", headers={**H, **key()}, json=body).status_code == 422
body["confirm"] = True
bad = client.post("/v1/geometry/repair", headers={**H, **key()}, json={**body, "preview_id":"0" * 64})
assert bad.status_code == 202, bad.text
assert wait(bad.json()["job_id"], token)["status"] == "error"
assert client.get(f"/v1/projects/{tube_project}", headers=H).json()["project"]["revision_count"] == tube_before["revision_count"]
# A non-tip cursor may not create a repair or discard redo history.
assert client.put(f"/v1/projects/{tube_project}/cursor", headers=H, json={"index": 0}).status_code == 200
assert client.post("/v1/geometry/repair", headers={**H, **key()}, json=body).status_code == 409
assert client.put(f"/v1/projects/{tube_project}/cursor", headers=H, json={"index": tube_before["cursor_index"]}).status_code == 200
saved = client.post("/v1/geometry/repair", headers={**H, **key()}, json=body)
assert saved.status_code == 202, saved.text
saved_done = wait(saved.json()["job_id"], token)
assert saved_done["status"] == "done", saved_done
repaired = saved_done["result"]
assert repaired["revision_id"] != tube_cal["revision_id"]
assert repaired["validation"]["repair_report"] == report
clean = ga.load_mesh_preserving(main.MODELS_DIR / name_of(repaired["model_url"])).mesh
source = ga.load_mesh_preserving(tube_path).mesh
np.testing.assert_array_equal(source.faces, clean.faces)
np.testing.assert_allclose(source.bounds, clean.bounds, atol=1e-10, rtol=0)
assert clean.is_watertight and clean.is_winding_consistent
stl = trimesh.load(main.MODELS_DIR / name_of(repaired["stl_download_url"]))
np.testing.assert_allclose(sorted(stl.extents), sorted(clean.extents * 1000), atol=.0001, rtol=0)
view = client.get(f"/v1/projects/{tube_project}", headers=H).json()["project"]
assert view["revision_count"] == tube_before["revision_count"] + 1
assert view["revisions"][-1]["validation"]["repair_report"] == report
assert client.get(RP, headers=H, params=params).status_code == 409
for index in (tube_before["cursor_index"], view["cursor_index"]):
    assert client.put(f"/v1/projects/{tube_project}/cursor", headers=H, json={"index": index}).json()["project"]["cursor_index"] == index
assert tube_path.read_bytes() == original_bytes and len(PROVIDER_CALLS) == tube_calls and ir.HEAVY._value == 1
print("intelligent repair: validated preview, invalid/stale confirmation refused, saved GLB/STL, report, original intact and undo/redo; no paid calls")
# Phase 3.5: pick a face on the calibrated repaired tube, preview without mutation,
# reject unauthorized/stale/unconfirmed requests and save a new undoable revision.
region_path = main.MODELS_DIR / name_of(repaired["model_url"])
region_bytes = region_path.read_bytes()
region_url = f"/v1/projects/{tube_project}/models/{region_path.name}/region-preview"
from app.region_edit import plan_region
loaded = ga.load_mesh_preserving(region_path)
summary = ga.analyze_mesh(loaded, "calibrated", 1000.)["summary"]
mesh = loaded.mesh
for fi in np.linspace(0, len(mesh.faces)-1, 48, dtype=int):
    spec = {"operation":"push_out", "point":mesh.triangles_center[fi].tolist(), "normal":mesh.face_normals[fi].tolist(),
            "radius_mm":5., "amount_mm":.1, "minimum_mm":1.}
    try:
        plan_region(loaded, summary, spec)
        break
    except ValueError:
        pass
else:
    raise AssertionError("No allowed region on tube fixture")
req = {"revision_id":repaired["revision_id"], "spec":spec}
assert client.post(region_url, json=req).status_code == 401
assert client.post(region_url, json=req, headers=auth(other)).status_code in (403,404)
p = client.post(region_url, json=req, headers=H)
assert p.status_code == 200 and p.json()["status"] == "preview", p.text
candidate = p.json()
assert candidate["report"]["selected_after_mm"] > candidate["report"]["selected_before_mm"]
assert region_path.read_bytes() == region_bytes
assert client.get(f"/v1/projects/{tube_project}",headers=H).json()["project"]["revision_count"] == view["revision_count"]
body = {"label":"tube","project_id":tube_project,"model_url":repaired["model_url"],"base_revision_id":repaired["revision_id"],"spec":spec,"preview_id":candidate["preview_id"],"confirm":False}
assert client.post("/v1/geometry/region-edit",headers={**H,**key()},json=body).status_code == 422
body["confirm"] = True
bad = client.post("/v1/geometry/region-edit",headers={**H,**key()},json={**body,"preview_id":"0"*64})
assert bad.status_code == 202 and wait(bad.json()["job_id"],token)["status"] == "error"
saved = client.post("/v1/geometry/region-edit",headers={**H,**key()},json=body)
assert saved.status_code == 202, saved.text
done = wait(saved.json()["job_id"],token)
assert done["status"] == "done", done
result = done["result"]
assert result["validation"]["region_report"] == candidate["report"]
local = ga.load_mesh_preserving(main.MODELS_DIR/name_of(result["model_url"])).mesh
np.testing.assert_array_equal(local.faces, clean.faces)
assert local.is_watertight and local.is_winding_consistent
assert region_path.read_bytes() == region_bytes and tube_path.read_bytes() == original_bytes
assert client.post(region_url,json=req,headers=H).status_code == 409
last_view = client.get(f"/v1/projects/{tube_project}",headers=H).json()["project"]
assert last_view["revision_count"] == view["revision_count"] + 1
for i in (view["cursor_index"],last_view["cursor_index"]):
    assert client.put(f"/v1/projects/{tube_project}/cursor",headers=H,json={"index":i}).json()["project"]["cursor_index"] == i
assert len(PROVIDER_CALLS) == tube_calls and ir.HEAVY._value == 1
print("local surface editing: read-only preview, authorization, confirmation, fingerprint, persistent revision and undo/redo")
print("geometry_concurrency_test OK")
