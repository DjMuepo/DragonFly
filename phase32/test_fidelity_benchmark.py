import copy
import json
from pathlib import Path
import struct
import tempfile
import unittest

from fidelity_benchmark import binary_stl, evaluate, main

HERE = Path(__file__).resolve().parent


def tetra(x=0.0):
    points = ((x, 0, 0), (x+10, 0, 0), (x, 20, 0), (x, 0, 30))
    return [tuple(points[i] for i in face) for face in ((0,2,1), (0,1,3), (0,3,2), (1,2,3))]


def stl(path, triangles):
    with path.open("wb") as out:
        out.write(b"phase32-test".ljust(80, b"\0"))
        out.write(struct.pack("<I", len(triangles)))
        for tri in triangles:
            coords = [x for point in tri for x in point]
            out.write(struct.pack("<12fH", 0, 0, 0, *coords, 0))


class FidelityTests(unittest.TestCase):
    def setUp(self):
        self.manifest = json.loads((HERE / "bottle_baseline.json").read_text())

    def report(self, **kwargs):
        return evaluate(self.manifest, HERE, **kwargs)["cases"][0]["variants"]

    def test_real_screenshot_observations_not_promoted_to_verified(self):
        orig, clean = self.report()
        self.assertEqual(orig["component_check"]["status"], "fail")
        self.assertEqual(clean["component_check"]["status"], "pass")
        self.assertEqual(clean["geometry"]["faces"], 29206)
        self.assertEqual(clean["dimensional_benchmark"], "not_measured")
        self.assertEqual(clean["shape_fidelity"], "not_measured")
        self.assertEqual(clean["printability"], "not_verified")
        self.assertIn("not_independently", clean["evidence"])

    def test_independent_measurement_and_anchor(self):
        orig, clean = self.report(measurements={"width": 80, "depth": 72, "height": 100})
        self.assertEqual(orig["dimensional_benchmark"], "fail")
        self.assertEqual(clean["dimensional_benchmark"], "pass")
        self.assertEqual(clean["independent_dimensions_tested"], 2)
        self.assertEqual(clean["dimension_checks"]["height"]["status"], "calibration_anchor")
        self.assertAlmostEqual(clean["dimension_checks"]["width"]["signed_error_mm"], -1.424)

    def test_one_dimension_partial(self):
        _, clean = self.report(measurements={"width": 80})
        self.assertEqual(clean["dimensional_benchmark"], "partial")

    def test_unknown_calibration_anchor_cannot_score(self):
        self.manifest["cases"][0]["variants"][1]["calibrated_axis"] = None
        _, clean = self.report(measurements={"width": 80, "depth": 72})
        self.assertEqual(clean["dimensional_benchmark"], "not_measured")

    def test_unknown_scale_cannot_score(self):
        variant = self.manifest["cases"][0]["variants"][1]
        variant.update(scale_status="unknown", calibrated_axis=None)
        _, clean = self.report(measurements={"width": 80, "depth": 72})
        self.assertEqual(clean["dimensional_benchmark"], "not_measured")

    def test_invalid_measurement_rejected(self):
        for value in (0, -3, float("nan"), True):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.report(measurements={"width": value})

    def test_binary_stl_intact_disconnected_open_and_degenerate(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "mesh.stl"
            stl(path, tetra())
            info = binary_stl(path)
            self.assertEqual(info["dimensions_native"], {"width": 10, "depth": 20, "height": 30})
            self.assertEqual(info["connected_parts"], 1)
            self.assertTrue(info["closed_edges"])
            self.assertEqual(len(info["sha256"]), 64)
            stl(path, tetra() + tetra(100))
            self.assertEqual(binary_stl(path)["connected_parts"], 2)
            self.assertEqual(binary_stl(path)["dimensions_native"]["width"], 110)
            stl(path, tetra()[:-1])
            self.assertFalse(binary_stl(path)["closed_edges"])
            self.assertEqual(binary_stl(path)["boundary_edges"], 3)
            stl(path, tetra() + [((0, 0, 0), (1, 1, 1), (2, 2, 2))])
            self.assertEqual(binary_stl(path)["degenerate_faces"], 1)
            self.assertFalse(binary_stl(path)["closed_edges"])

    def test_stl_override_requires_confirmed_axes_and_uses_file(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td)/"mesh.stl"
            stl(path, tetra())
            _, clean = self.report(stls={"cleaned": str(path)})
            self.assertEqual(clean["evidence"], "local_binary_stl")
            self.assertEqual(clean["geometry"]["faces"], 4)
            self.manifest["cases"][0]["variants"][1]["stl_axes"] = "unknown"
            with self.assertRaises(ValueError):
                self.report(stls={"cleaned": str(path)})

    def test_binary_stl_invalid(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td)/"bad.stl"
            stl(path, tetra())
            path.write_bytes(path.read_bytes()[:-1])
            with self.assertRaises(ValueError):
                binary_stl(path)
            stl(path, [((float("nan"), 0, 0), (1, 2, 3), (4, 5, 6))])
            with self.assertRaises(ValueError):
                binary_stl(path)

    def test_duplicate_cases_and_variants_rejected(self):
        self.manifest["cases"].append(copy.deepcopy(self.manifest["cases"][0]))
        with self.assertRaises(ValueError):
            self.report()
        self.manifest["cases"].pop()
        self.manifest["cases"][0]["variants"].append(copy.deepcopy(self.manifest["cases"][0]["variants"][0]))
        with self.assertRaises(ValueError):
            self.report()

    def test_new_report_never_overwritten(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td)/"report.json"
            args = [str(HERE/"bottle_baseline.json"), "--output", str(path)]
            self.assertEqual(main(args), 0)
            before = path.read_bytes()
            self.assertEqual(json.loads(before)["paid_provider_calls"], 0)
            self.assertEqual(main(args), 2)
            self.assertEqual(path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
