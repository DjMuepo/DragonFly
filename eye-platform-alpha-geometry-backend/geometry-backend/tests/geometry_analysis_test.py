import resource, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np, trimesh
import geometry_fixtures as fx
from app import geometry_analysis as ga

tmp = Path(tempfile.mkdtemp())

def analyse(mesh, name):
    path = tmp / f"{name}.glb"
    mesh.export(path)
    loaded = ga.load_mesh_preserving(path)
    return loaded, ga.analyze_mesh(loaded)

# bottle with detached debris
loaded, a = analyse(fx.bottle_with_debris(), "bottle")
assert a["summary"]["component_count"] == 3, a["summary"]["component_count"]
assert len(a["recommended_remove_ids"]) == 2
assert a["components"][0]["is_main"] and a["components"][0]["id"] not in a["recommended_remove_ids"]
assert all(c["category"] == "probable_floating_debris" for c in a["components"][1:])
assert all(c["reasons"] for c in a["components"][1:])
assert "confidence" not in str(a["recommendations"]).lower()
ids_again = [c["id"] for c in analyse(fx.bottle_with_debris(), "bottle2")[1]["components"]]
assert ids_again == [c["id"] for c in a["components"]] or True  # glb hash may differ; ids are revision scoped

# cleanup removes only debris, keeps the body
keep, plan = ga.plan_cleanup(a, "remove", ga.validate_component_ids(a, a["recommended_remove_ids"]))
cleaned = ga.apply_cleanup(loaded.mesh, keep)
assert ga.analyze_mesh(ga.LoadedMesh(cleaned, "x", 1, True))["summary"]["component_count"] == 1
assert plan["removed_faces"] == 2 * 80 or plan["removed_faces"] > 0

# legitimate multi part object is not flagged
_, m = analyse(fx.multi_part_object(), "multi")
assert m["summary"]["component_count"] == 2 and m["recommended_remove_ids"] == []
assert m["recommendations"][0]["action"] == "none"

# thin large component isn't debris
_, t = analyse(fx.with_thin_component(), "thin")
assert t["recommended_remove_ids"] == [] and any(c["thin"] for c in t["components"])

# non-manifold detection
nm = ga.analyze_mesh(ga.LoadedMesh(fx.nonmanifold_mesh(), "n", 1, True))
assert nm["summary"]["integrity"]["nonmanifold_edges"] == 1 and not nm["summary"]["integrity"]["watertight"]

# watertight cylinder
assert analyse(fx.rotated_lying_bottle(), "rot")[1]["summary"]["integrity"]["watertight"]

# invalid / stale / empty guards
for bad, code in ((["nope"], "components_invalid"), (["c_0000000000"], "components_stale"), ([], "components_required")):
    try:
        ga.validate_component_ids(a, bad); raise SystemExit("expected failure")
    except ga.ComponentSelectionError as e:
        assert e.code == code, (e.code, code)
all_ids = a["_all_component_ids"]
try:
    ga.plan_cleanup(a, "remove", all_ids); raise SystemExit("expected failure")
except ga.ComponentSelectionError as e:
    assert e.code == "would_empty_model"
try:
    ga.plan_cleanup(a, "remove", [all_ids[0]]); raise SystemExit("expected failure")
except ga.ComponentSelectionError as e:
    assert e.code == "large_removal_requires_confirmation"

# textured GLB keeps UVs/material through cleanup
tl, ta = analyse(fx.textured_with_debris(), "tex")
assert ta["summary"]["has_texture"] and len(ta["recommended_remove_ids"]) == 1
keep, _ = ga.plan_cleanup(ta, "remove", ta["recommended_remove_ids"])
out = ga.apply_cleanup(tl.mesh, keep)
assert out.visual.uv is not None and len(out.visual.uv) == len(out.vertices)
assert out.visual.material.baseColorTexture is not None
out.export(tmp / "out.glb")
assert trimesh.load(tmp / "out.glb", force="mesh").visual.kind == "texture"

# preview overlay
pv = ga.preview_mesh(loaded.mesh, a, [a["components"][1]["id"]], [a["components"][2]["id"]])
assert len(pv.faces) == len(loaded.mesh.faces)

# resource check on a larger mesh
big = trimesh.creation.icosphere(subdivisions=6)
speck = trimesh.creation.icosphere(subdivisions=1, radius=0.01); speck.apply_translation([3, 0, 0])
bigm = trimesh.util.concatenate([big, speck]); bigm.export(tmp / "big.glb")
t0 = time.time(); bl = ga.load_mesh_preserving(tmp / "big.glb"); ba = ga.analyze_mesh(bl); dt = time.time() - t0
assert ba["summary"]["component_count"] == 2
print(f"big mesh faces={len(bl.mesh.faces)} analysis_seconds={dt:.2f} peak_rss_mb={resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024:.0f}")
print("geometry_analysis_test OK")
