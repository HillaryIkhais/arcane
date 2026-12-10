#!/usr/bin/env python3
"""Bake each object's mesh into a 3D density volume packed as a 2D atlas.

The reference object is not a shaded mesh: it is a dense, soft volume that
boils into smoke. A raymarched volume is the only thing that reads that way.
This script turns each `.glb` into a small 3D density grid, then packs the
Z slices into a square PNG atlas the GLSL TOP can sample with two texture
fetches per slice.

Output:
  assets/volumes/<name>.png    10x10 atlas of 96x96 slices (960x960, 8-bit)
  assets/volumes/<name>.json   bbox min/max/size in mesh-local coordinates

Run:
  /opt/anaconda3/bin/python3 tools/build_volumes.py --all
"""
import argparse
import json
import math
import os
import struct
import sys

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import build_assets as ba  # noqa: E402

GRID = 96          # voxels per axis
TILE = GRID        # atlas tile size in pixels
COLS = 10          # 10x10 tiles hold 100 slices
SAMPLES = 160000   # surface samples used to splat the shell


def mesh_bbox(tris):
    pts = np.asarray([p for tri in tris for p in tri], dtype=np.float64)
    return pts.min(axis=0), pts.max(axis=0)


def splat(tris, lo, hi, samples=SAMPLES, seed=3):
    """Area-weighted surface samples -> a soft occupancy grid."""
    rng = np.random.default_rng(seed)
    areas = []
    total = 0.0
    for a, b, c in tris:
        ab = np.asarray(b) - np.asarray(a)
        ac = np.asarray(c) - np.asarray(a)
        area = 0.5 * float(np.linalg.norm(np.cross(ab, ac)))
        total += area
        areas.append(total)
    areas = np.asarray(areas)
    tris_arr = np.asarray(tris, dtype=np.float64)

    idx = np.searchsorted(areas, rng.random(samples) * total)
    idx = np.clip(idx, 0, len(tris_arr) - 1)
    chosen = tris_arr[idx]
    u = rng.random((samples, 1))
    v = rng.random((samples, 1))
    flip = (u + v) > 1.0
    u = np.where(flip, 1.0 - u, u)
    v = np.where(flip, 1.0 - v, v)
    pts = (chosen[:, 0] * (1 - u - v) + chosen[:, 1] * u + chosen[:, 2] * v)

    span = np.maximum(hi - lo, 1e-9)
    g = ((pts - lo) / span * (GRID - 1)).astype(np.int32)
    g = np.clip(g, 0, GRID - 1)
    grid = np.zeros((GRID, GRID, GRID), dtype=np.float32)
    np.add.at(grid, (g[:, 0], g[:, 1], g[:, 2]), 1.0)
    return grid


def blur(grid, passes=3, radius=2):
    """Separable box blur x3 ~= Gaussian; pure numpy, no scipy."""
    out = grid.astype(np.float32)
    r = int(radius)
    kernel = np.ones(2 * r + 1, dtype=np.float32) / (2 * r + 1)
    for _ in range(passes):
        for axis in range(3):
            out = np.apply_along_axis(
                lambda m: np.convolve(m, kernel, mode="same"), axis, out)
    return out


def normalize(grid):
    peak = float(grid.max())
    if peak <= 0:
        return grid
    out = grid / peak
    # A gentle S-curve: keep the dense core, soften the shell.
    out = np.clip(out, 0.0, 1.0) ** 0.75
    return out.astype(np.float32)


def pack_atlas(grid):
    """Z slices -> COLSxCOLS tile atlas, row-major from the bottom."""
    atlas = np.zeros((COLS * TILE, COLS * TILE), dtype=np.uint8)
    for z in range(GRID):
        tile = np.clip(grid[:, :, z] * 255.0, 0, 255).astype(np.uint8)
        # image rows grow downward; flip so z=0 is the bottom of the volume
        tile = np.flipud(tile)
        cx, cy = z % COLS, z // COLS
        atlas[cy * TILE:(cy + 1) * TILE,
              cx * TILE:(cx + 1) * TILE] = tile
    return atlas


def build(name, samples=SAMPLES):
    gltf = ba.GltfFile(os.path.join(ba.MODELS, ba.MODEL_FILES[name]))
    tris, _ = ba.mesh_triangles(gltf)
    lo, hi = mesh_bbox(tris)
    grid = splat(tris, lo, hi, samples=samples)
    grid = blur(grid)
    grid = normalize(grid)
    atlas = pack_atlas(grid)

    out_dir = os.path.join(ba.ASSETS, "volumes")
    os.makedirs(out_dir, exist_ok=True)
    png = os.path.join(out_dir, name + ".png")
    Image.fromarray(atlas, mode="L").save(png)

    meta = {
        "name": name,
        "grid": GRID,
        "cols": COLS,
        "bboxMin": [round(float(x), 6) for x in lo],
        "bboxMax": [round(float(x), 6) for x in hi],
        "bboxSize": [round(float(x), 6) for x in (hi - lo)],
        "png": png,
        "mean": round(float(grid.mean()), 4),
        "peak": round(float(grid.max()), 4),
    }
    with open(os.path.join(out_dir, name + ".json"), "w") as fh:
        json.dump(meta, fh, indent=2)
    print("%s: grid %d^3 mean %.3f peak %.3f -> %s" % (
        name, GRID, meta["mean"], meta["peak"], png))
    return meta


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--objects", nargs="*", default=None)
    ap.add_argument("--samples", type=int, default=SAMPLES)
    args = ap.parse_args(argv)
    names = args.objects or (list(ba.MODEL_FILES) if args.all else ["lilies"])
    for name in names:
        build(name, args.samples)


if __name__ == "__main__":
    main()