#!/usr/bin/env python3
"""Unit tests for .bbbin compact binary export in bbsplat_gsplat.export_atlas (CPU-only, no torch)."""
from __future__ import annotations

import json
import struct
import tempfile
from pathlib import Path

import numpy as np

from bbsplat_gsplat.export_atlas import (
    BBBIN_DTYPE,
    BBBIN_MAGIC,
    BBBIN_VERSION,
    _quantize_weights_u8,
    write_billboard_bin,
)


def test_quantize_weights_u8_sums_to_255():
    rng = np.random.default_rng(7)
    w = rng.random((200, 4)).astype(np.float32)
    w[0] = [0.0, 0.0, 0.0, 0.0]  # zero row should fall back to [255, 0, 0, 0]
    q = _quantize_weights_u8(w)
    assert q.dtype == np.uint8
    assert np.all(q.sum(axis=1) == 255)
    assert list(q[0]) == [255, 0, 0, 0]
    # Check max quantization error is < 1/255
    w_norm = w[1:] / w[1:].sum(axis=1, keepdims=True)
    assert float(np.max(np.abs(q[1:] / 255.0 - w_norm))) <= 1.0 / 255.0 + 1e-6


def test_write_billboard_bin_skinned_and_unskinned():
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        n = 5
        xyz = np.arange(n * 3, dtype=np.float32).reshape(n, 3) * 0.1
        tu = np.full((n, 3), 0.02, dtype=np.float32)
        tv = np.full((n, 3), -0.03, dtype=np.float32)
        tile_xy = np.stack([np.arange(n), np.arange(n) + 10], axis=1).astype(np.float32)
        bones = np.array([[0, 1, 2, 3]] * n, dtype=np.int32)
        weights = np.array([[0.5, 0.3, 0.15, 0.05]] * n, dtype=np.float32)
        names = ["Hips", "Spine", "Neck", "Head"]

        p_skin = write_billboard_bin(
            d / "skinned.bbbin", xyz, tu, tv, tile_xy, 16, (1536, 1024), bones, weights, names
        )
        raw = p_skin.read_bytes()
        magic, ver, cnt, tpx, aw, ah, flags, jlen = struct.unpack_from("<4s7I", raw, 0)
        assert (magic, ver, cnt, tpx, aw, ah, flags) == (BBBIN_MAGIC, BBBIN_VERSION, n, 16, 1536, 1024, 1)
        assert jlen % 4 == 0 and jlen > 0
        assert json.loads(raw[32 : 32 + jlen].decode("utf-8")) == names
        recs = np.frombuffer(raw, dtype=BBBIN_DTYPE, offset=32 + jlen)
        assert len(recs) == n
        assert np.allclose(recs["xyz"], xyz)
        assert np.allclose(recs["tu"], tu)
        assert np.allclose(recs["tv"], tv)
        assert np.array_equal(recs["tile_xy"], tile_xy.astype(np.uint16))
        assert np.array_equal(recs["bones"], bones.astype(np.uint8))
        assert np.all(recs["weights"].sum(axis=1) == 255)

        p_unskin = write_billboard_bin(d / "unskinned.bbbin", xyz, tu, tv, tile_xy, 16, (1024, 1024))
        raw2 = p_unskin.read_bytes()
        magic2, ver2, cnt2, tpx2, aw2, ah2, flags2, jlen2 = struct.unpack_from("<4s7I", raw2, 0)
        assert (magic2, ver2, cnt2, tpx2, aw2, ah2, flags2, jlen2) == (BBBIN_MAGIC, BBBIN_VERSION, n, 16, 1024, 1024, 0, 0)
        assert len(raw2) == 32 + n * BBBIN_DTYPE.itemsize


if __name__ == "__main__":
    test_quantize_weights_u8_sums_to_255()
    test_write_billboard_bin_skinned_and_unskinned()
    print("ALL BBBIN EXPORT TESTS PASSED")
