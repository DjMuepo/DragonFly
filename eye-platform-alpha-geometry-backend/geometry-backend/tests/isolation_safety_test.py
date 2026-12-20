"""Offline deterministic regression checks; no provider or network calls."""
import hashlib
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

from app.image_intelligence import (
    IsolationError, isolate_for_submission, mask_preview_png, open_oriented,
    parse_crop_box, quality_report, segment, submission_preview_png,
)
from app.image_preprocessing import prepare_reconstruction_image


def encoded(image, format="PNG", **kwargs):
    out = BytesIO()
    image.save(out, format, **kwargs)
    return out.getvalue()


def bottle():
    im = Image.new("RGB", (720, 600), "white")
    d = ImageDraw.Draw(im)
    d.rectangle((270, 220, 430, 490), fill=(65, 135, 185))
    d.rectangle((320, 130, 380, 220), fill=(65, 135, 185))
    return im


class IsolationSafety(unittest.TestCase):
    def test_clean_object_and_hashes(self):
        im = bottle()
        src = encoded(im)
        s = segment(im)
        self.assertEqual(s["status"], "ok")
        q = quality_report(im, s)
        self.assertEqual(q["exposure_scope"], "detected_subject")
        self.assertNotIn("clipped_highlights", [f["code"] for f in q["findings"]])
        result, r = isolate_for_submission(src, "auto", None)
        self.assertTrue(r["mask_applied"])
        self.assertEqual(r["source_sha256"], hashlib.sha256(src).hexdigest())
        self.assertEqual(r["isolated_sha256"], hashlib.sha256(result).hexdigest())
        self.assertEqual(src, encoded(im))
        self.assertEqual(r["algorithm"], "conservative_border_v2")
        self.assertEqual((result, r), isolate_for_submission(src, "auto", None))
        with Image.open(BytesIO(submission_preview_png(result))) as preview:
            self.assertLessEqual(max(preview.size), 320)

    def test_two_regions_never_silently_discarded(self):
        im = bottle()
        ImageDraw.Draw(im).rectangle((510, 280, 630, 440), fill=(120, 60, 30))
        src = encoded(im)
        s = segment(im)
        self.assertEqual(s["status"], "uncertain")
        self.assertGreater(s["objects"], 1)
        with self.assertRaisesRegex(IsolationError, "uncertain"):
            isolate_for_submission(src, "auto", None)
        result, r = isolate_for_submission(src, "confirmed", None, mask_background=True)
        self.assertFalse(r["mask_applied"])
        self.assertEqual(r["crop_box"], [0, 0, 1, 1])
        self.assertEqual(r["output_dimensions"], list(im.size))
        self.assertEqual(r["background"], "kept")
        # The second object stays in both review and submission.
        with Image.open(BytesIO(result)) as out:
            self.assertLess(out.getpixel((550, 330))[1], 110)
        with Image.open(BytesIO(mask_preview_png(im, s, edge=720))) as preview:
            self.assertEqual(preview.getpixel((550, 330)), im.getpixel((550, 330)))

    def test_manual_plain_crop_keeps_background(self):
        im = bottle()
        src = encoded(im)
        result, report = isolate_for_submission(src, "confirmed", (0.2, 0.1, 0.8, 0.9))
        self.assertEqual(report["output_dimensions"], [432, 480])
        self.assertFalse(report["mask_applied"])
        self.assertEqual(report["background"], "kept")
        with Image.open(BytesIO(result)) as out:
            self.assertGreater(min(out.getpixel((5, 5))), 245)
        result, report = isolate_for_submission(src, "confirmed", (0,0,1,1), mask_background=True)
        self.assertTrue(report["mask_applied"])
        with Image.open(BytesIO(result)) as out:
            self.assertTrue(all(abs(v - 128) < 8 for v in out.getpixel((5,5))))

    def test_handle_hole_defers_mask(self):
        im = Image.new("RGB", (720, 600), "white")
        d = ImageDraw.Draw(im)
        d.rectangle((190, 170, 420, 480), fill=(50, 100, 160))
        d.ellipse((380, 215, 590, 410), fill=(50, 100, 160))
        d.ellipse((430, 250, 550, 375), fill="white")
        s = segment(im)
        self.assertEqual(s["status"], "uncertain")
        self.assertIn("outline_uncertain", [f["code"] for f in quality_report(im, s)["findings"]])
        _, r = isolate_for_submission(encoded(im), "confirmed", None, mask_background=True)
        self.assertFalse(r["mask_applied"])

    def test_thin_connected_detail_retained(self):
        im = bottle()
        ImageDraw.Draw(im).rectangle((430, 300, 565, 305), fill=(65, 135, 185))
        self.assertEqual(segment(im)["status"], "ok")
        result, r = isolate_for_submission(encoded(im), "confirmed", None, mask_background=True)
        self.assertTrue(r["mask_applied"])
        with Image.open(BytesIO(result)) as out:
            self.assertGreater(out.getpixel((545, 302))[2] - out.getpixel((545, 302))[0], 45)

    def test_clutter_and_edges_and_blank(self):
        clutter = bottle()
        d = ImageDraw.Draw(clutter)
        d.rectangle((0, 0, 90, 600), fill=(200, 150, 80))
        edge = bottle()
        ImageDraw.Draw(edge).rectangle((0, 300, 270, 420), fill=(65, 135, 185))
        for im in [clutter, edge, Image.new("RGB", (720, 600), "white")]:
            with self.subTest(im=im):
                self.assertNotEqual(segment(im)["status"], "ok")
                with self.assertRaises(IsolationError):
                    isolate_for_submission(encoded(im), "auto", None)
                _, report = isolate_for_submission(encoded(im), "confirmed", None, mask_background=True)
                self.assertFalse(report["mask_applied"])

    def test_decode_and_crop_validation(self):
        for invalid in (b"not an image", encoded(Image.new("RGB", (8,8)))):
            with self.assertRaises(IsolationError):
                open_oriented(invalid)
        im = Image.new("P", (80, 160), 0)
        im.putpalette([255, 255, 255, 100, 0, 0] + [0] * 762)
        ImageDraw.Draw(im).rectangle((20, 20, 40, 80), fill=1)
        with open_oriented(encoded(im, transparency=0)) as flat:
            self.assertEqual(flat.getpixel((0,0)), (128,128,128))
            self.assertEqual(flat.getpixel((30,30)), (100,0,0))
        exif = Image.Exif()
        exif[274] = 6
        with open_oriented(encoded(bottle(), "JPEG", exif=exif)) as oriented:
            self.assertEqual(oriented.size, (600,720))
        for invalid in ("NaN,0,1,1", "0,0,2,1", "0,0,0.01,1", "1,0,0,1", "a"):
            with self.assertRaises(IsolationError):
                parse_crop_box(invalid)
        self.assertEqual(parse_crop_box("0.1,0.1,0.15,0.15"), (0.1,0.1,0.15,0.15))

    def test_reviewed_selection_never_remasked(self):
        content, _ = isolate_for_submission(encoded(bottle()), "confirmed", None)
        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"EYE_LOCAL_SEGMENTATION": "1"}):
            root = Path(tmp)
            source = root / "photo.jpg"
            source.write_bytes(content)
            with patch("app.image_preprocessing._segmenter_session", side_effect=AssertionError("second mask called")):
                out, report = prepare_reconstruction_image(source, root, skip_segmentation=True)
            self.assertEqual(report.foreground_segmenter, "isolation_reviewed_no_second_mask")
            self.assertFalse(report.object_crop_applied)
            self.assertEqual(report.output_dimensions, (720, 600))
            self.assertEqual(report.image_sha256, hashlib.sha256(out.read_bytes()).hexdigest())
            self.assertEqual(source.read_bytes(), content)


if __name__ == "__main__":
    unittest.main(verbosity=2)
