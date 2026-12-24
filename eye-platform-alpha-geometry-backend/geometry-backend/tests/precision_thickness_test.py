"""Offline analytic fixtures; run PYTHONPATH=. python tests/precision_thickness_test.py."""
import io
import unittest

import numpy as np
from app.precision_thickness import estimate_thickness, thickness_preview, SAMPLE_COUNT


def box(x, y, z):
    vertices = np.array([[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]], dtype=float)
    faces = np.array([[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]])
    return vertices, faces


def summary(**kwargs):
    return dict(scale_status="calibrated", component_count=1,
                integrity=dict(watertight=True, winding_consistent=True, degenerate_faces=0)) | kwargs


class PrecisionThicknessTests(unittest.TestCase):
    def test_cube(self):
        v, f = box(.02,.02,.02)
        r = estimate_thickness(v, f, summary())
        self.assertEqual(r["status"], "sampled")
        self.assertEqual(r["accepted_count"], SAMPLE_COUNT)
        self.assertEqual(len(r["samples_mm"]), SAMPLE_COUNT)
        np.testing.assert_allclose(r["samples_mm"], 20)
        for k in ("minimum_sampled_mm", "p10_sampled_mm", "median_sampled_mm"):
            self.assertAlmostEqual(r[k], 20, places=6)
        self.assertEqual(r, estimate_thickness(v, f, summary()))

    def test_thin_slab_and_reversed_winding(self):
        v, f = box(.1,.08,.002)
        for faces in (f, f[:, ::-1]):
            r = estimate_thickness(v + [12, 5, -6], faces, summary())
            self.assertEqual(r["status"], "sampled")
            self.assertAlmostEqual(r["minimum_sampled_mm"], 2, places=6)
            self.assertAlmostEqual(r["median_sampled_mm"], 2, places=6)

    def test_refuses_unknown_scale_multi_part_open_or_degenerate(self):
        v, f = box(.02,.02,.02)
        for s in (summary(scale_status="unknown"), summary(component_count=2),
                  summary(integrity={"watertight":False}),
                  summary(integrity={"watertight":True,"winding_consistent":True,"degenerate_faces":1})):
            r = estimate_thickness(v, f, s)
            self.assertEqual(r["status"], "not_measured")
            self.assertIsNone(r["minimum_sampled_mm"])

    def test_face_limit(self):
        v, f = box(.02,.02,.02)
        self.assertEqual(estimate_thickness(v, np.tile(f, (7000,1)), summary())["status"], "not_measured")

    def test_surface_not_closed_but_summary_wrong(self):
        v, f = box(.02,.02,.02)
        # Four coplanar triangles have no enclosed volume: fail closed.
        self.assertEqual(estimate_thickness(v, np.tile(f[:2],(2,1)), summary())["status"], "not_measured")

    def test_open_top_square_vessel(self):
        # Four rings: outer bottom, outer top, inner top, inner floor.
        # Connected closed surface, 2 mm side walls and a 3 mm bottom.
        rings = [(0, .06, 0), (0, .06, .05), (.002, .058, .05), (.002, .058, .003)]
        v = np.array([
            point for a,b,z in rings for point in ([a,a,z],[b,a,z],[b,b,z],[a,b,z])
        ])
        f = [[0,2,1],[0,3,2],[12,13,14],[12,14,15]]
        for ring in range(3):
            for i in range(4):
                j = (i+1)%4
                a,b,c,d = ring*4+i, ring*4+j, (ring+1)*4+j, (ring+1)*4+i
                f.extend([[a,b,c],[a,c,d]])
        r = estimate_thickness(v, np.array(f), summary())
        self.assertEqual(r["status"], "sampled")
        self.assertAlmostEqual(r["minimum_sampled_mm"], 2, places=6)
        self.assertGreaterEqual(r["median_sampled_mm"] + 1e-8, 2)

    def test_dense_mesh(self):
        v, f = box(.02,.02,.02)
        triangles = v[f]
        for _ in range(6):
            a,b,c = triangles[:,0], triangles[:,1], triangles[:,2]
            ab,bc,ca = (a+b)/2, (b+c)/2, (c+a)/2
            triangles = np.concatenate([np.stack(t, axis=1) for t in ((a,ab,ca),(ab,b,bc),(ca,bc,c),(ab,bc,ca))])
        r = estimate_thickness(triangles.reshape(-1,3), np.arange(triangles.size//3).reshape(-1,3), summary())
        self.assertEqual(r["status"], "sampled")
        self.assertAlmostEqual(r["minimum_sampled_mm"], 20, places=6)

    def test_threshold_markers_and_glb(self):
        import trimesh
        v, f = box(.1, .08, .002)
        original = (v.copy(), f.copy())
        points = []
        result = estimate_thickness(v, f, summary(), sample_points=points)
        self.assertEqual(len(points), result["accepted_count"])
        self.assertEqual([float(p[2]) for p in points], result["samples_mm"])
        count = sum(value < 3 for value in result["samples_mm"])
        self.assertGreater(count, 0)
        self.assertLess(count, len(points))
        preview_result, scene = thickness_preview(v, f, summary(), 3)
        self.assertEqual(preview_result, result)
        body = scene.geometry["Thickness diagnostic surface"]
        marks = scene.geometry["Below-threshold sample markers"]
        self.assertEqual(len(body.faces), len(f))
        template = trimesh.creation.icosphere(subdivisions=1)
        self.assertEqual(len(marks.faces), count * len(template.faces))
        radius = .1 * .012
        centers = [point + normal * radius * .5 for point, normal, distance in points if distance < 3]
        actual = marks.vertices.reshape(count, len(template.vertices), 3).mean(axis=1)
        np.testing.assert_allclose(actual, centers, atol=1e-10)
        self.assertTrue(np.all(marks.visual.face_colors == [255, 42, 65, 255]))
        loaded = trimesh.load(io.BytesIO(scene.export(file_type="glb")), file_type="glb", force="scene")
        self.assertEqual(len(loaded.geometry), 2)
        _, empty_scene = thickness_preview(v, f, summary(), 1)
        self.assertEqual(len(empty_scene.geometry), 1)
        np.testing.assert_array_equal(v, original[0])
        np.testing.assert_array_equal(f, original[1])

    def test_preview_invalid_input(self):
        v, f = box(.02, .02, .02)
        for threshold in (0, 101, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                thickness_preview(v, f, summary(), threshold)
        result, scene = thickness_preview(v, f, summary(scale_status="unknown"), 3)
        self.assertIsNone(scene)
        self.assertEqual(result["samples_mm"], [])

    def test_no_mutation(self):
        v, f = box(.02,.02,.02)
        before = (v.copy(), f.copy())
        estimate_thickness(v, f, summary())
        np.testing.assert_array_equal(v, before[0])
        np.testing.assert_array_equal(f, before[1])


if __name__ == "__main__":
    unittest.main()
