"""Offline analytic and rough-surface fixtures; no provider requests."""
import io
import unittest

import numpy as np
import trimesh

from app.local_inspection import selected_sample, inspection_scene, smoothing_trial
from app.precision_thickness import estimate_thickness
from precision_thickness_test import box, summary


class LocalInspectionTests(unittest.TestCase):
    def test_exact_chord_and_stable_selection(self):
        v, f = box(.1, .08, .002)
        before = v.copy()
        r = estimate_thickness(v, f, summary())
        ix = next(i for i, mm in enumerate(r["samples_mm"]) if mm < 3)
        p, n, mm, face = selected_sample(v, f, summary(), ix)
        np.testing.assert_allclose(mm, r["samples_mm"][ix])
        self.assertAlmostEqual(mm, 2, places=6)
        q = p - n * mm / 1000
        self.assertAlmostEqual(abs(q[2] - p[2]), .002, places=9)
        tri = v[f[face]]
        self.assertAlmostEqual(float((p - tri[0]) @ n), 0, places=9)
        p2, n2, mm2, face2 = selected_sample(v, f, summary(), ix)
        np.testing.assert_array_equal(p, p2)
        np.testing.assert_array_equal(n, n2)
        self.assertEqual((mm, face), (mm2, face2))
        scene = inspection_scene(v, f, p, n, mm)
        np.testing.assert_allclose(scene.geometry["Sample start"].vertices.mean(axis=0), p, atol=1e-10)
        np.testing.assert_allclose(scene.geometry["Opposite hit"].vertices.mean(axis=0), q, atol=1e-10)
        np.testing.assert_allclose(scene.geometry["Sample chord"].vertices.mean(axis=0), (p+q)/2, atol=1e-10)
        glb = scene.export(file_type="glb")
        loaded = trimesh.load(io.BytesIO(glb), file_type="glb", force="scene", process=False)
        self.assertEqual(len(loaded.geometry), 4)
        np.testing.assert_array_equal(v, before)

    def test_isolated_detail_keeps_length_and_colors_after_glb_export(self):
        v, f = box(.1, .08, .002)
        before = v.copy()
        for mm in (0.05, 2.710, 2.962, 20.0):
            scene = inspection_scene(v, f, np.array([.01, .02, .03]),
                                     np.array([0., 1., 0.]), mm, detail=True)
            glb = scene.export(file_type="glb")
            loaded = trimesh.load(io.BytesIO(glb), file_type="glb", force="scene", process=False)
            self.assertEqual(set(loaded.geometry), {"Sample start", "Opposite hit", "Sample chord"})
            start = loaded.geometry["Sample start"]
            end = loaded.geometry["Opposite hit"]
            chord = loaded.geometry["Sample chord"]
            np.testing.assert_allclose(end.vertices.mean(axis=0) - start.vertices.mean(axis=0),
                                       [mm/1000, 0, 0], rtol=1e-6, atol=1e-10)
            self.assertAlmostEqual(np.ptp(chord.vertices[:, 0]) * 1000, mm, places=5)
            for mesh, color in ((start,[255,50,70,255]), (end,[65,215,255,255]), (chord,[255,199,70,255])):
                np.testing.assert_array_equal(mesh.visual.vertex_colors[0], color)
            self.assertLess(start.bounds[1, 0], end.bounds[0, 0])
        np.testing.assert_array_equal(v, before)

    def test_bad_selection_and_uncalibrated(self):
        v, f = box(.02, .02, .02)
        for ix in [-1, 128]:
            with self.assertRaises(ValueError):
                selected_sample(v, f, summary(), ix)
        with self.assertRaises(ValueError):
            selected_sample(v, f, summary(scale_status="unknown"), 0)

    def test_smoothing_trial_is_local_and_bounded(self):
        m = trimesh.creation.icosphere(subdivisions=4, radius=.04)
        v, f = m.vertices.copy(), m.faces.copy()
        idx = np.argmax(v[:,2] + v[:,0]*.7 + v[:,1]*.3)
        v[idx] *= 1.03
        fi = int(np.where(np.any(f == idx, axis=1))[0][0])
        p = v[f[fi]].mean(axis=0)
        original = v.copy()
        result, scene = smoothing_trial(v, f, p, fi, 10)
        self.assertEqual(result["status"], "preview", result)
        self.assertGreater(result["moved_vertices"], 0)
        self.assertLessEqual(result["max_displacement_mm"], 0.2 + 1e-9)
        self.assertLess(result["roughness_after_mm"], result["roughness_before_mm"])
        candidate = next(iter(scene.geometry.values()))
        np.testing.assert_array_equal(candidate.faces, f)
        delta = np.linalg.norm(candidate.vertices - v, axis=1)
        self.assertLessEqual(delta.max() * 1000, result["max_displacement_mm"] + 1e-8)
        outside = np.linalg.norm(v - p, axis=1) >= .005
        np.testing.assert_array_equal(candidate.vertices[outside], v[outside])
        np.testing.assert_allclose(candidate.bounds, [v.min(axis=0), v.max(axis=0)], atol=1e-10)
        self.assertTrue(candidate.is_watertight and candidate.is_winding_consistent)
        self.assertTrue(np.any(np.all(candidate.visual.face_colors == [54,194,212,255], axis=1)))
        np.testing.assert_array_equal(v, original)
        self.assertTrue(scene.export(file_type="glb").startswith(b"glTF"))

    def test_protect_box_and_open_edges(self):
        v, f = box(.02, .02, .02)
        point = v[f[0]].mean(axis=0)
        for faces in [f, f[:-1]]:
            result, scene = smoothing_trial(v, faces, point, 0, 20)
            self.assertEqual(result["status"], "not_available")
            self.assertIsNone(scene)


if __name__ == "__main__":
    unittest.main()
