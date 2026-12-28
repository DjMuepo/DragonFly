"""Offline tests for bounded paired-chord adjustment; no inference or writes."""
import io
import unittest

import numpy as np
import trimesh

from app.local_thickening import _first_hit, thickening_trial
from app.local_inspection import selected_sample
from precision_thickness_test import box, summary


class LocalThickeningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # A dense, exactly closed hollow tube with two-millimetre walls.
        z = np.linspace(-.04, .04, 41)
        profile = np.array([[.04, zz] for zz in z] + [[.038, zz] for zz in z[::-1]] + [[.04, z[0]]])
        cls.mesh = trimesh.creation.revolve(profile, sections=128)
        v, f = cls.mesh.vertices, cls.mesh.faces
        centers = cls.mesh.triangles_center
        cls.fi = int(np.argmin(np.linalg.norm(centers - [.04*np.cos(.4), .04*np.sin(.4), .001], axis=1)))
        cls.point = centers[cls.fi]
        cls.normal = cls.mesh.face_normals[cls.fi]
        cls.mm, cls.hit = _first_hit(v, f, cls.point, -cls.normal, cls.fi)

    def test_target_and_partial_result_same_chord(self):
        v, f = self.mesh.vertices.copy(), self.mesh.faces.copy()
        original = v.copy()
        for target, met in [(2.2, True), (3., False)]:
            result, scene = thickening_trial(v, f, self.point, self.normal, self.fi, self.mm, target)
            self.assertEqual(result["status"], "preview", result)
            self.assertAlmostEqual(result["chord_before_mm"], 2, places=2)
            self.assertGreater(result["chord_after_mm"], result["chord_before_mm"])
            self.assertEqual(result["target_met"], met)
            if met:
                self.assertAlmostEqual(result["chord_after_mm"], target, places=4)
            else:
                self.assertLess(result["chord_after_mm"], target)
            body = next(iter(scene.geometry.values()))
            np.testing.assert_array_equal(body.faces, f)
            np.testing.assert_array_equal(body.vertices[f[self.hit]], original[f[self.hit]])
            np.testing.assert_allclose(body.bounds, self.mesh.bounds, rtol=0, atol=1e-10)
            outside = np.linalg.norm(v - self.point, axis=1) >= .005
            np.testing.assert_array_equal(body.vertices[outside], original[outside])
            self.assertLessEqual(np.linalg.norm(body.vertices-v, axis=1).max() * 1000,
                                 min(.5, self.mm*.25) + 1e-9)
            self.assertTrue(body.is_watertight and body.is_winding_consistent)
            self.assertTrue(np.any(np.all(body.visual.face_colors == [54,194,212,255], axis=1)))
            self.assertTrue(scene.export(file_type="glb").startswith(b"glTF"))
            loaded = trimesh.load(io.BytesIO(scene.export(file_type="glb")), file_type="glb", force="scene", process=False)
            self.assertTrue(loaded.geometry)
            again, again_scene = thickening_trial(v, f, self.point, self.normal, self.fi, self.mm, target)
            self.assertEqual(again, result)
            np.testing.assert_array_equal(next(iter(again_scene.geometry.values())).vertices, body.vertices)
        np.testing.assert_array_equal(v, original)

    def test_protected_and_invalid(self):
        v, f = box(.02, .02, .02)
        p, n, mm, fi = selected_sample(v, f, summary(), 0)
        for faces, target in [(f, 21), (f[:-1], 21), (f, 19), (f, float("inf"))]:
            result, scene = thickening_trial(v, faces, p, n, fi, mm, target)
            self.assertEqual(result["status"], "not_available")
            self.assertIsNone(scene)
        r, sc = thickening_trial(self.mesh.vertices, self.mesh.faces, self.point,
                                self.normal, self.fi, self.mm + .1, 3)
        self.assertEqual(r["status"], "not_available")
        self.assertIsNone(sc)

    def test_real_sampler_location(self):
        v, f = self.mesh.vertices, self.mesh.faces
        from app.precision_thickness import estimate_thickness
        points, face_ids = [], []
        result = estimate_thickness(v, f, summary(), sample_points=points, sample_faces=face_ids)
        self.assertEqual(result["status"], "sampled")
        # At least one actual accepted sample must admit a bounded improvement.
        for ix, (p, normal, mm) in enumerate(points):
            if not 1.9 < mm < 2.1:
                continue
            trial, scene = thickening_trial(v, f, p, normal, face_ids[ix], mm, mm + .1)
            if trial["status"] == "preview":
                self.assertGreater(trial["chord_after_mm"], mm)
                break
        else:
            self.fail("No real sampled chord admitted a bounded trial.")


if __name__ == "__main__":
    unittest.main()
