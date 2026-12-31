"""Calibrated fixtures for touch-selected edits, with no inference or persistence."""
import unittest
import numpy as np
from app.geometry_analysis import LoadedMesh
from app.region_edit import plan_region, region_fingerprint
from precision_thickness_test import summary
from local_thickening_test import LocalThickeningTests

class RegionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        LocalThickeningTests.setUpClass()
        cls.tube = LocalThickeningTests.mesh.copy()
        cls.tube.vertices = np.asarray(cls.tube.vertices, dtype=np.float32).astype(float)
        cls.fi = LocalThickeningTests.fi

    def spec(self, mesh, operation, **kw):
        return dict(operation=operation, point=mesh.triangles_center[self.fi].tolist(),
                    normal=mesh.face_normals[self.fi].tolist(), radius_mm=5., amount_mm=.2, minimum_mm=1.) | kw

    def run_spec(self, mesh, spec):
        return plan_region(LoadedMesh(mesh, 'source', 1, True), summary(), spec)

    def test_push_pull_and_thickness(self):
        mesh = self.tube.copy()
        mesh.visual.vertex_colors = [90,110,140,255]
        original = mesh.vertices.copy()
        for operation in ('push_out','push_in','thicken'):
            spec = self.spec(mesh, operation)
            report, candidate, preview = self.run_spec(mesh, spec)
            self.assertTrue(report['watertight'])
            self.assertGreater(report['moved_vertices'], 0)
            self.assertLessEqual(report['maximum_movement_mm'], .5001)
            self.assertEqual(report['valid_samples'], 128)
            if operation == 'push_in':
                self.assertLess(report['selected_after_mm'], report['selected_before_mm'])
            else:
                self.assertGreater(report['selected_after_mm'], report['selected_before_mm'])
            if operation == 'thicken':
                self.assertAlmostEqual(report['selected_after_mm']-report['selected_before_mm'], .2, places=4)
            self.assertTrue(candidate.is_watertight and candidate.is_winding_consistent)
            np.testing.assert_array_equal(candidate.faces, mesh.faces)
            np.testing.assert_array_equal(candidate.visual.vertex_colors, mesh.visual.vertex_colors)
            outside = np.linalg.norm(original - np.asarray(spec['point']), axis=1) >= .005
            np.testing.assert_array_equal(candidate.vertices[outside], original[outside])
            self.assertTrue(preview.export(file_type='glb').startswith(b'glTF'))
            fp = region_fingerprint('p','r','source','meta',spec,candidate)
            self.assertEqual(fp, region_fingerprint('p','r','source','meta',spec,candidate.copy()))
            self.assertNotEqual(fp, region_fingerprint('p','r2','source','meta',spec,candidate))
        np.testing.assert_array_equal(mesh.vertices, original)

    def test_smoothing_and_bump_reduction(self):
        mesh = self.tube.copy()
        v = mesh.vertices.copy()
        ix = np.argmin(np.linalg.norm(v-LocalThickeningTests.point, axis=1))
        v[ix] += LocalThickeningTests.normal * .00035
        mesh.vertices = v.astype(np.float32).astype(float)
        for op in ('smooth','reduce_bump'):
            report, candidate, _ = self.run_spec(mesh, self.spec(mesh, op))
            self.assertLess(report['roughness_after_mm'], report['roughness_before_mm'])
            self.assertTrue(report['bounds_preserved'])
            self.assertGreater(report['moved_vertices'], 0)

    def test_refuse_protected_and_invalid(self):
        mesh = self.tube
        spec = self.spec(mesh,'push_in')
        for variant in (spec | {'point':[9,9,9]}, spec | {'normal':[0,0,0]}, spec | {'minimum_mm':3.}, spec | {'amount_mm':2}, spec | {'operation':'delete'}):
            with self.assertRaises(ValueError): self.run_spec(mesh,variant)
        with self.assertRaises(ValueError):
            plan_region(LoadedMesh(mesh,'x',1,True),summary(scale_status='unknown'),spec)

if __name__ == '__main__': unittest.main()
