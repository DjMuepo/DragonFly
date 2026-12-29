"""Offline repair planner tests: paired sample tracking, bounds, contact, fingerprint."""
import unittest
import numpy as np
import trimesh
from app.geometry_analysis import LoadedMesh
from app.geometry_repair import plan_repair, repair_fingerprint, screen_contacts
from precision_thickness_test import summary
import local_thickening_test

class RepairTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        local_thickening_test.LocalThickeningTests.setUpClass()
        cls.mesh = local_thickening_test.LocalThickeningTests.mesh.copy()
        cls.mesh.vertices = np.asarray(cls.mesh.vertices, dtype=np.float32).astype(float)
        cls.mesh.visual.vertex_colors = [91,110,160,255]
        cls.loaded = LoadedMesh(cls.mesh, 'source', 1, True)

    def test_batch_and_selected(self):
        original = self.mesh.vertices.copy()
        report, clean, preview = plan_repair(self.loaded, summary(), 2.1)
        self.assertEqual(len(report['adjusted']), 4)
        self.assertLess(report['total_below_after'], report['total_below_before'])
        self.assertGreater(report['maximum_movement_mm'], 0)
        self.assertLessEqual(report['maximum_movement_mm'], .5001)
        np.testing.assert_array_equal(original, self.mesh.vertices)
        np.testing.assert_array_equal(clean.faces, self.mesh.faces)
        np.testing.assert_array_equal(clean.bounds, self.mesh.bounds)
        np.testing.assert_array_equal(clean.visual.vertex_colors, self.mesh.visual.vertex_colors)
        self.assertTrue(clean.is_watertight and clean.is_winding_consistent)
        self.assertTrue(any(np.all(g.visual.face_colors == [54,194,212,255], axis=1).any() for g in preview.geometry.values()))
        index = report['adjusted'][0]['sample_index']
        single, one, _ = plan_repair(self.loaded, summary(), 2.1, index)
        self.assertEqual(len(single['adjusted']), 1)
        self.assertEqual(single['adjusted'][0]['sample_index'], index)
        self.assertGreater(single['unattempted'], 0)
        fp = repair_fingerprint('p', 'r', 'sha', 'meta', 2.1, index, one)
        self.assertEqual(fp, repair_fingerprint('p', 'r', 'sha', 'meta', 2.1, index, one.copy()))
        self.assertNotEqual(fp, repair_fingerprint('p', 'other', 'sha', 'meta', 2.1, index, one))
        self.assertNotEqual(fp, repair_fingerprint('p', 'r', 'sha', 'meta', 2.2, index, one))
        self.assertNotEqual(fp, repair_fingerprint('p', 'r', 'sha', 'meta', 2.1, index, clean))

    def test_refusal(self):
        for mesh, state, threshold in [(self.loaded, summary(scale_status='unknown'), 2.1), (self.loaded, summary(), .1), (LoadedMesh(self.mesh, 'x', 2, False), summary(), 2.1)]:
            with self.assertRaises(ValueError): plan_repair(mesh, state, threshold)

    def test_nonincident_contact(self):
        original = np.array([[0.,0,0],[1,0,0],[0,1,0],[.2,.2,1],[.4,.2,1],[.2,.4,1]])
        faces = np.array([[0,1,2],[3,4,5]])
        candidate = original.copy(); candidate[3:,2] = 0
        with self.assertRaisesRegex(ValueError, 'contact'): screen_contacts(original, candidate, faces)
        candidate[3:,2] = .5
        self.assertEqual(screen_contacts(original, candidate, faces), 0)

if __name__ == '__main__': unittest.main()
