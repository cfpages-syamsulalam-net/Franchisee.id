"""The picture decoder of the brand proof checker: a whole JPEG of bounded size, and nothing else.

Run: python -m unittest discover -s .github/scripts -p "test_brand_proof_decoder.py" (needs the pinned Pillow).
"""

import io
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PIL import Image

import brand_proof_policy as policy


def encoded(kind: str, size: tuple[int, int], mode: str = "RGB") -> bytes:
    out = io.BytesIO()
    Image.new(mode, size, "white" if mode != "CMYK" else (0, 0, 0, 0)).save(out, kind)
    return out.getvalue()


class DecoderTest(unittest.TestCase):
    def test_returns_rgb_pixels_of_a_jpeg_in_any_colour_mode(self):
        for mode in ("RGB", "L", "CMYK"):
            width, height, pixels = policy.QUALIFIED_PICTURE_DECODER(encoded("JPEG", (40, 20), mode))
            self.assertEqual((width, height, len(pixels)), (40, 20, 40 * 20 * 3), mode)

    def test_refuses_another_format(self):
        with self.assertRaises(Exception):
            policy.decode_jpeg(encoded("PNG", (40, 20)))

    def test_refuses_a_cut_off_file(self):
        data = encoded("JPEG", (400, 300))
        with self.assertRaises(Exception):
            policy.decode_jpeg(data[: len(data) // 2])

    def test_refuses_a_picture_over_the_pixel_limit(self):
        with self.assertRaises(ValueError):
            policy.decode_jpeg(encoded("JPEG", (2001, 2000)))


if __name__ == "__main__":
    unittest.main()
