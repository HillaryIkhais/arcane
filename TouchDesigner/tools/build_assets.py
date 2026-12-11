#!/usr/bin/env python3
"""Generate ARCANE's 3D assets outside TouchDesigner.

Why this exists
---------------
TD 2025.33230's glyph/text/sprite paths are all unreliable (see README), but
glTF COMPs render correctly *including* their PBR materials. So every piece of
scene geometry is authored here as a glTF file and loaded by `gltfinCOMP`:

  assets/cube.gltf             12-edge wireframe cube + 8 glowing corner nodes
  assets/particles/<name>.gltf  object-derived surface point cloud (one quad
                                per sample, emissive, object palette)

The point cloud is sampled from the SAME `.glb` the model is loaded from, in
the same node-world coordinates, so cloud and model align without any manual
matching. `assets/manifest.json` records each object's bounding box so
`build_arcane.py` can normalise scale and centre placement.

Pure stdlib. Deterministic with --seed.

    python3 TouchDesigner/tools/build_assets.py --all
    python3 TouchDesigner/tools/build_assets.py --probe swan
"""
from __future__ import annotations

import argparse
import base64
import bisect
import json
import math
import os
import random
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
MODELS = os.environ.get("ARCANE_MODELS_DIR", os.path.join(os.path.dirname(PROJECT), "public", "models"))
ASSETS = os.path.join(PROJECT, "assets")

# Must match ARCANE's live sequence (object_calibration.json + build_arcane).
# It drifted once — this file still said lilies/butterfly/tree while the
# project rendered swan/snoopy/flowers/dragon — so every regeneration silently
# failed for the objects that were actually on screen.
MODEL_FILES = {
    "swan": "swan.glb",
    "snoopy": "snoopy.glb",
    "flowers": "flower_bouquet.glb",
    "dragon": "dragon.glb",
}

# One surface-sampled cloud per subject. Only the active cloud draws.
SAMPLES = {"swan": 20000, "snoopy": 20000,
           "flowers": 20000, "dragon": 20000}

# Fallback palettes; object_calibration.json wins when present.
FALLBACK_COLORS = {
    "swan": "#f0ebe0",
    "snoopy": "#f2f2f2",
    "flowers": "#ff8fb8",
    "dragon": "#c22133",
}

GLB_MAGIC = 0x46546C67
CHUNK_JSON = 0x4E4F534A
CHUNK_BIN = 0x004E4942

COMPONENT = {
    5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2),
    5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4),
}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4,
         "MAT2": 4, "MAT3": 9, "MAT4": 16}


# ---------------------------------------------------------------------------
# glTF / GLB reading
# ---------------------------------------------------------------------------
class GltfFile:
    def __init__(self, path):
        self.path = path
        self.doc = None
        self.bin = b""
        self._load()

    def _load(self):
        with open(self.path, "rb") as fh:
            head = fh.read(12)
            magic, version, _length = struct.unpack("<III", head)
            if magic == GLB_MAGIC:
                while True:
                    chunk = fh.read(8)
                    if len(chunk) < 8:
                        break
                    clen, ctype = struct.unpack("<II", chunk)
                    data = fh.read(clen)
                    if ctype == CHUNK_JSON:
                        self.doc = json.loads(data.decode("utf-8"))
                    elif ctype == CHUNK_BIN:
                        self.bin = data
                if self.doc is None:
                    raise ValueError("GLB has no JSON chunk: %s" % self.path)
                return
        # plain .gltf (JSON, buffers as data URIs or external files)
        with open(self.path, "r", encoding="utf-8") as fh:
            self.doc = json.load(fh)
        base = os.path.dirname(self.path)
        for i, buf in enumerate(self.doc.get("buffers", [])):
            uri = buf.get("uri")
            if not uri:
                continue
            if uri.startswith("data:"):
                self.doc["buffers"][i]["_data"] = base64.b64decode(
                    uri.split(",", 1)[1])
            else:
                with open(os.path.join(base, uri), "rb") as fh:
                    self.doc["buffers"][i]["_data"] = fh.read()

    def buffer_bytes(self, index):
        buf = self.doc["buffers"][index]
        if "_data" in buf:
            return buf["_data"]
        return self.bin

    def accessor(self, index):
        """Yield tuples of floats for an accessor (world-agnostic)."""
        acc = self.doc["accessors"][index]
        count = int(acc["count"])
        ncomp = NCOMP[acc["type"]]
        ctype = acc["componentType"]
        fmt, size = COMPONENT[ctype]
        out = []
        if "bufferView" in acc:
            view = self.doc["bufferViews"][acc["bufferView"]]
            data = self.buffer_bytes(view["buffer"])
            base = int(view.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
            stride = int(view.get("byteStride") or (size * ncomp))
            for i in range(count):
                off = base + i * stride
                vals = struct.unpack_from("<" + fmt * ncomp, data, off)
                out.append(vals)
        else:
            out = [tuple([0.0] * ncomp) for _ in range(count)]
        return out


# ---------------------------------------------------------------------------
# small 4x4 matrix helpers (row-major)
# ---------------------------------------------------------------------------
def mat_identity():
    return [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]


def mat_mul(a, b):
    return [[sum(a[r][k] * b[k][c] for k in range(4)) for c in range(4)]
            for r in range(4)]


def mat_from_gltf(node):
    if "matrix" in node:
        m = node["matrix"]
        # glTF stores column-major; convert to row-major
        return [[float(m[c * 4 + r]) for c in range(4)] for r in range(4)]
    t = node.get("translation", [0.0, 0.0, 0.0])
    q = node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    s = node.get("scale", [1.0, 1.0, 1.0])
    x, y, z, w = [float(v) for v in q]
    rot = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0.0],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0.0],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
    scale = [[float(s[0]), 0, 0, 0], [0, float(s[1]), 0, 0],
             [0, 0, float(s[2]), 0], [0, 0, 0, 1]]
    trans = mat_identity()
    trans[0][3], trans[1][3], trans[2][3] = [float(v) for v in t]
    return mat_mul(trans, mat_mul(rot, scale))


def apply(m, p):
    x, y, z = p[0], p[1], p[2]
    return (m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
            m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
            m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3])


# ---------------------------------------------------------------------------
# mesh extraction + surface sampling
# ---------------------------------------------------------------------------
def mesh_triangles(gltf):
    """Every triangle of every mesh, in scene/world coordinates."""
    doc = gltf.doc
    nodes = doc.get("nodes", [])
    scene_idx = doc.get("scene", 0)
    scenes = doc.get("scenes") or [{"nodes": []}]
    roots = scenes[scene_idx].get("nodes", [])

    tris = []          # [(p0, p1, p2)]
    points = []        # every transformed vertex (for the bbox)

    def walk(node_index, parent):
        node = nodes[node_index]
        world = mat_mul(parent, mat_from_gltf(node))
        mesh_index = node.get("mesh")
        if mesh_index is not None:
            mesh = doc["meshes"][mesh_index]
            for prim in mesh.get("primitives", []):
                if int(prim.get("mode", 4)) != 4:
                    continue
                attrs = prim.get("attributes", {})
                if "POSITION" not in attrs:
                    continue
                pos = gltf.accessor(attrs["POSITION"])
                world_pos = [apply(world, p) for p in pos]
                points.extend(world_pos)
                if "indices" in prim:
                    idx = [int(v[0]) for v in gltf.accessor(prim["indices"])]
                else:
                    idx = list(range(len(world_pos)))
                for i in range(0, len(idx) - 2, 3):
                    a, b, c = idx[i], idx[i + 1], idx[i + 2]
                    if a < len(world_pos) and b < len(world_pos) and c < len(world_pos):
                        tris.append((world_pos[a], world_pos[b], world_pos[c]))
        for child in node.get("children", []):
            walk(child, world)

    for root in roots:
        walk(root, mat_identity())
    return tris, points


def bbox_of(points):
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = [p[2] for p in points]
    lo = (min(xs), min(ys), min(zs))
    hi = (max(xs), max(ys), max(zs))
    centre = tuple((lo[i] + hi[i]) * 0.5 for i in range(3))
    size = tuple(hi[i] - lo[i] for i in range(3))
    return {"min": lo, "max": hi, "centre": centre, "size": size,
            "maxDim": max(size), "count": len(points)}


def sample_surface(tris, count, rng):
    """Area-weighted barycentric sampling: an even stipple over the surface."""
    areas = []
    total = 0.0
    for a, b, c in tris:
        ab = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
        ac = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
        cx = ab[1] * ac[2] - ab[2] * ac[1]
        cy = ab[2] * ac[0] - ab[0] * ac[2]
        cz = ab[0] * ac[1] - ab[1] * ac[0]
        area = 0.5 * math.sqrt(cx * cx + cy * cy + cz * cz)
        total += area
        areas.append(total)
    if total <= 0:
        return []
    out = []
    for _ in range(count):
        r = rng.random() * total
        i = bisect.bisect_left(areas, r)
        if i >= len(tris):
            i = len(tris) - 1
        a, b, c = tris[i]
        u = rng.random()
        v = rng.random()
        if u + v > 1.0:
            u, v = 1.0 - u, 1.0 - v
        w = 1.0 - u - v
        out.append((a[0] * w + b[0] * u + c[0] * v,
                    a[1] * w + b[1] * u + c[1] * v,
                    a[2] * w + b[2] * u + c[2] * v))
    return out


# ---------------------------------------------------------------------------
# glTF writing (single buffer as a data URI, no external files)
# ---------------------------------------------------------------------------
def write_gltf(path, primitives, materials, nodes=None):
    """primitives: [{"positions":[(x,y,z)...], "indices":[i...], "material":idx}]"""
    blob = bytearray()
    views = []
    accessors = []

    def add_view(data, target):
        while len(blob) % 4:
            blob.append(0)
        offset = len(blob)
        blob.extend(data)
        views.append({"buffer": 0, "byteOffset": offset,
                      "byteLength": len(data), "target": target})
        return len(views) - 1

    prim_docs = []
    for prim in primitives:
        pos = prim["positions"]
        pmin = [min(p[i] for p in pos) for i in range(3)]
        pmax = [max(p[i] for p in pos) for i in range(3)]
        pdata = b"".join(struct.pack("<3f", *p) for p in pos)
        pview = add_view(pdata, 34962)
        accessors.append({"bufferView": pview, "componentType": 5126,
                          "count": len(pos), "type": "VEC3",
                          "min": pmin, "max": pmax})
        pos_acc = len(accessors) - 1

        idx = prim["indices"]
        idata = b"".join(struct.pack("<I", int(i)) for i in idx)
        iview = add_view(idata, 34963)
        accessors.append({"bufferView": iview, "componentType": 5125,
                          "count": len(idx), "type": "SCALAR"})
        idx_acc = len(accessors) - 1

        doc = {"attributes": {"POSITION": pos_acc}, "indices": idx_acc,
               "mode": 4}
        if prim.get("colors"):
            cdata = b"".join(struct.pack("<4f", *c) for c in prim["colors"])
            cview = add_view(cdata, 34962)
            accessors.append({"bufferView": cview, "componentType": 5126,
                              "count": len(prim["colors"]), "type": "VEC4"})
            doc["attributes"]["COLOR_0"] = len(accessors) - 1
        if "material" in prim:
            doc["material"] = prim["material"]
        prim_docs.append(doc)

    doc = {
        "asset": {"version": "2.0", "generator": "arcane-build-assets"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": nodes or [{"mesh": 0}],
        "meshes": [{"primitives": prim_docs}],
        "materials": materials,
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": views,
        "accessors": accessors,
    }
    raw = bytes(blob)
    doc["buffers"][0]["uri"] = ("data:application/octet-stream;base64,"
                                + base64.b64encode(raw).decode("ascii"))
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh)
    return len(raw)


def hex_rgb(value):
    v = value.lstrip("#")
    return tuple(int(v[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def emissive_material(color, strength=3.0, alpha=1.0, base=None,
                      alpha_mode=None):
    r, g, b = hex_rgb(color) if isinstance(color, str) else color
    # A near-black base keeps strong scene lights from washing an emissive
    # surface to white (the cube bars were clipping to pure white because the
    # key light alone lifted their 0.81 albedo past 1.0). `base` lets a
    # material be "only what it emits".
    br, bg_, bb = (hex_rgb(base) if isinstance(base, str) else base) \
        if base is not None else (0.02, 0.025, 0.035)
    mat = {
        "pbrMetallicRoughness": {
            "baseColorFactor": [br, bg_, bb, alpha],
            "metallicFactor": 0.0,
            "roughnessFactor": 1.0,
        },
        "emissiveFactor": [r, g, b],
        "extensions": {"KHR_materials_emissive_strength":
                       {"emissiveStrength": strength}},
        "doubleSided": True,
    }
    if alpha_mode:
        mat["alphaMode"] = alpha_mode
    return mat


def saturate(rgb, amount=1.0):
    """Push a colour's chroma without changing its brightness.

    Thin smoke reads paler than the surface it came from: thousands of soft
    puffs pile up and the cloud drifts to the material's pale average. The
    reference keeps the object's hue (red haze for the dragon, pink for the
    bouquet), so the emissive colour is pre-saturated by `amount` to leave
    headroom for that pile-up.
    """
    r, g, b = rgb
    grey = 0.2126 * r + 0.7152 * g + 0.0722 * b
    out = tuple(max(0.0, min(1.0, grey + (c - grey) * amount)) for c in (r, g, b))
    return out

def streak_angle(p, reach, phase):
    """Screen-space direction of the local smoke flow, in radians.

    Three out-of-phase sines at different spatial scales give a slowly
    curling field: neighbouring shards share a direction, so their stretched
    quads overlap into filaments, and the direction swings every
    third-of-an-object so the filaments bend into curls. A true 3D billboard
    is not available in a static glTF, so the streaks are built in the XY
    plane — the camera looks down -Z, which is where they need to face.
    """
    k = 9.0 / max(reach, 1e-6)
    x, y = p[0], p[1]
    return (1.15 * math.sin(k * y + phase[0])
            + 0.70 * math.sin(k * 1.7 * x + phase[1])
            + 0.40 * math.sin(k * 3.1 * y + phase[2]))


def sprite_positions(points, half, peak_alpha=1.0, colour=(1.0, 1.0, 1.0)):
    """Soft puffs plus curved ribbons: the two things smoke is made of.

    A puff is a centre vertex with `peak_alpha` and four transparent corners:
    thousands of them overlap into a soft body. A ribbon is a tapered strip
    bent along a slowly curling local flow — the reference's smoke is made of
    thin curling filaments, and straight quads read as fur, while a bend reads
    as a wisp. About a third of the surface samples become ribbons; the rest
    stay round so the body still has density.
    """
    pos, idx, cols = [], [], []
    r, g, b = colour
    # local flow field for the curls
    def field(x, y, k, phase):
        return math.sin(k * y + phase[0]) + 0.6 * math.sin(1.7 * k * x + phase[1])
    phase = (0.0, 0.0, 0.0)
    k = 0.0
    for p in points:
        base = len(pos)
        h = math.sin(p[0] * 12.9898 + p[1] * 78.233) * 43758.5453
        frac_pt = h - math.floor(h)
        # Emit in coarse spatial cells: whole patches produce a cluster of
        # wisps, whole patches produce nothing, leaving real transparent gaps
        # between separated tendrils rather than uniformly thinning everywhere.
        reach_h = half * 62.5
        cs = max(reach_h, 1e-6) * 0.18
        cx = math.floor(p[0] / cs + 1e6) - 1e6
        cy = math.floor(p[1] / cs + 1e6) - 1e6
        cz = math.floor(p[2] / cs + 1e6) - 1e6
        hc = math.sin(cx * 12.9898 + cy * 78.233 + cz * 37.719 + 1.3) * 43758.5453
        frac = hc - math.floor(hc)
        def emit_puff(scale_alpha):
            pw = half * 0.50
            pos.append((p[0], p[1], p[2]))
            pos.extend([(p[0] - pw, p[1] - pw, p[2]),
                        (p[0] + pw, p[1] - pw, p[2]),
                        (p[0] + pw, p[1] + pw, p[2]),
                        (p[0] - pw, p[1] + pw, p[2])])
            cols.extend([(r, g, b, peak_alpha * scale_alpha),
                         (r, g, b, 0.0), (r, g, b, 0.0),
                         (r, g, b, 0.0), (r, g, b, 0.0)])
            for a, b_ in ((1, 2), (2, 3), (3, 4), (4, 1)):
                idx.extend([base, base + a, base + b_])

        if frac < 0.09:
            emit_puff(0.15); continue
        if 0.48 <= frac < 0.56:
            emit_puff(0.07); continue    # faint puff bridges between clusters
        if frac >= 0.48:
            continue          # leave transparent gaps between streamers

        reach = half * 62.5   # object's maxDim (half = maxDim * 0.016)
        k = 9.0 / max(reach, 1e-6)
        ang = (1.15 * math.sin(k * p[1] + phase[0])
               + 0.70 * math.sin(k * 1.7 * p[0] + phase[1])
               + 0.40 * math.sin(k * 3.1 * p[1] + phase[2]))
        h2 = (math.sin(p[0] * 78.233 + p[1] * 12.9898 + 3.7) * 43758.5453) % 1.0
        h3 = (math.sin(p[0] * 45.164 + p[1] * 29.77 + 7.3) * 43758.5453) % 1.0
        ang += (h2 - 0.5) * 0.6          # mild per-sprite direction jitter
        ca, sa = math.cos(ang), math.sin(ang)
        hl, hw = (half * 12.5 * (0.85 + 0.3 * (0.5 + 0.5 * math.sin(
            2.9 * p[0] / reach + p[1] / reach)))), half * 0.34
        curl = (0.7 * math.cos(1.4 * p[0] / reach + 0.9 * p[1] / reach + phase[1])
                + (h3 - 0.5) * 0.3)      # mild per-sprite curvature
        sections = 7
        for j in range(sections):
            u = -1.0 + 2.0 * j / (sections - 1)
            bend = curl * hl * (u * u - 0.34)
            px = p[0] + ca * (u * hl) - sa * bend
            py = p[1] + sa * (u * hl) + ca * bend
            w = hw * max(0.02, 1.0 - 0.92 * abs(u) ** 1.5)
            pos.append((px - sa * w, py + ca * w, p[2]))
            pos.append((px + sa * w, py - ca * w, p[2]))
            al = peak_alpha * 0.75 * (1.0 - 0.92 * abs(u) ** 1.6)
            cols.extend([(r, g, b, al), (r, g, b, al)])
        for j in range(sections - 1):
            q = base + 2 * j
            idx.extend([q, q + 1, q + 2, q + 1, q + 3, q + 2])
    return pos, idx, cols


# ---------------------------------------------------------------------------
# cube
# ---------------------------------------------------------------------------
def build_cube(path, edge=1.0, bar=0.0032, node_radius=0.016):
    h = edge * 0.5
    b = bar * 0.5
    pos, idx = [], []

    def add_box(centre, half):
        cx, cy, cz = centre
        hx, hy, hz = half
        base = len(pos)
        for sx in (-1, 1):
            for sy in (-1, 1):
                for sz in (-1, 1):
                    pos.append((cx + sx * hx, cy + sy * hy, cz + sz * hz))
        # 12 triangles over the 8 corners (index layout above)
        quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1),
                 (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
        for a, bb, c, d in quads:
            idx.extend([base + a, base + bb, base + c,
                        base + a, base + c, base + d])

    # 4 bars along each axis
    for a, b_axis in ((1, 2), (0, 2), (2, 1)):
        for s1 in (-1, 1):
            for s2 in (-1, 1):
                centre = [0.0, 0.0, 0.0]
                half = [b, b, b]
                centre[a] = 0.0
                half[a] = h + b
                centre[b_axis] = s1 * h
                half[b_axis] = b
                other = 3 - a - b_axis
                centre[other] = s2 * h
                half[other] = b
                add_box(centre, half)

    bar_count = len(idx)

    # corner nodes: small octahedra
    # Corner nodes are spheres, not octahedra: at the reference's dot size the
    # 8-face diamond silhouette was clearly visible as a rotated square, while
    # the reference shows round beads at each vertex.
    rings, segs = 7, 12
    for sx in (-1, 1):
        for sy in (-1, 1):
            for sz in (-1, 1):
                c = (sx * h, sy * h, sz * h)
                base = len(pos)
                r = node_radius
                for i in range(rings + 1):
                    theta = math.pi * i / rings
                    for j in range(segs):
                        phi = 2.0 * math.pi * j / segs
                        pos.append((c[0] + r * math.sin(theta) * math.cos(phi),
                                    c[1] + r * math.cos(theta),
                                    c[2] + r * math.sin(theta) * math.sin(phi)))
                for i in range(rings):
                    for j in range(segs):
                        a = base + i * segs + j
                        b = base + i * segs + (j + 1) % segs
                        cc = base + (i + 1) * segs + (j + 1) % segs
                        d = base + (i + 1) * segs + j
                        if i > 0:
                            idx.extend([a, d, b])
                        if i < rings - 1:
                            idx.extend([b, d, cc])

    # The reference cube is a *thin* grey wireframe with small bright corner
    # dots, not a neon cage: at emissive 1.8 the bars bloomed into 4 px white
    # tubes and read as two floating rectangles. Keep the bars dim and let the
    # corner nodes carry the sparkle.
    materials = [
        emissive_material("#cfe0ff", 0.55, base="#05070b"),
        emissive_material("#ffffff", 2.2, base="#05070b"),
    ]
    # Two primitives so the corner nodes can be brighter than the edges.
    n_bar_verts = 12 * 8
    prims = [
        {"positions": pos[:n_bar_verts], "indices": idx[:bar_count],
         "material": 0},
        {"positions": pos[n_bar_verts:],
         "indices": [i - n_bar_verts for i in idx[bar_count:]],
         "material": 1},
    ]
    write_gltf(path, prims, materials)
    return {"edge": edge, "bar": bar, "nodeRadius": node_radius}


# ---------------------------------------------------------------------------
# object particles
# ---------------------------------------------------------------------------
def object_palette(name):
    path = os.path.join(PROJECT, "object_calibration.json")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
        profile = cfg["objects"][name].get("particleProfile", {})
        colors = profile.get("colors") or []
        if colors:
            return colors
    except Exception:
        pass
    return [FALLBACK_COLORS.get(name, "#ffffff")]


def build_object_particles(name, count, seed=7):
    rng = random.Random(seed + sum(ord(c) for c in name))
    gltf = GltfFile(os.path.join(MODELS, MODEL_FILES[name]))
    tris, points = mesh_triangles(gltf)
    stats = bbox_of(points)
    samples = sample_surface(tris, count, rng)

    # Bake in the burst: scatter every sample outward from the object centre
    # by a random fraction of the object's size (plus a slight upward bias).
    # A rigid scale-up of a surface shell still outlines the object — which
    # is why every earlier cloud read as a dotted silhouette. With the
    # dispersion baked in, the fragments have nowhere to reassemble into a
    # shell: the outline breaks into drifting wisps, as in the reference.
    if samples:
        cx = sum(p[0] for p in samples) / len(samples)
        cy = sum(p[1] for p in samples) / len(samples)
        cz = sum(p[2] for p in samples) / len(samples)
        reach = max(stats["maxDim"], 1e-6)
        scattered = []
        for px, py, pz in samples:
            amt = (rng.random() ** 1.6) * 0.16 * reach
            scattered.append((px + (px - cx) * amt / reach + rng.uniform(-0.02, 0.02) * reach,
                              py + (py - cy) * amt / reach + abs(rng.gauss(0.0, 0.05)) * reach,
                              pz + (pz - cz) * amt / reach + rng.uniform(-0.02, 0.02) * reach))
        samples = scattered

    palette = object_palette(name)
    # Distribute every palette colour across the cloud instead of painting the
    # whole object one flat colour. The reference dissolve is a multi-tone
    # swirl (pink + cream + green for the bouquet, red + ember for the dragon),
    # so a single emissive colour read as TV static no matter how the glow was
    # tuned. Each colour becomes its own primitive/material.
    groups = [[] for _ in palette]
    # Weight the first colours heaviest: calibration lists the object's
    # dominant colour first, but equal shares let minor tones (stems, trim)
    # wash the cloud grey. The reference smoke is dominated by the object's
    # main colour with the secondary tones flecked through it.
    weights = [3.0, 3.0, 2.0] + [1.0] * max(0, len(palette) - 3)
    for point in samples:
        groups[rng.choices(range(len(palette)), weights=weights)[0]].append(point)

    # Dot radius: proportional to the object so every model stipples at the
    # same on-screen density after calibration. The sprites are soft (vertex
    # alpha), so they can be large enough to overlap into a continuous volume.
    # Big enough that neighbouring puffs overlap into a continuous body of
    # smoke at 720p; at 0.0105 they read as a field of separate dots.
    half = stats["maxDim"] * 0.016

    prims, materials = [], []
    for colour, points in zip(palette, groups):
        if not points:
            continue
        rgb = hex_rgb(colour) if isinstance(colour, str) else tuple(colour)
        pos, idx, cols = sprite_positions(points, half, peak_alpha=0.19,
                                          colour=rgb)
        prims.append({"positions": pos, "indices": idx, "colors": cols,
                      "material": len(materials)})
        # Emissive 0.55, not 0.9: the shards must glow without burning the
        # dense centre of the cloud to flat white.
        # TD's glTF material ignores per-vertex alpha, so translucency comes
        # from the material itself: overlapping soft-edged puffs at 30% alpha
        # sum into smoke instead of stamping opaque squares.
        materials.append(emissive_material(saturate(rgb, 1.45), 2.2,
                                           alpha=0.65, base="#05070b",
                                           alpha_mode="BLEND"))
    out = os.path.join(ASSETS, "particles", name + ".gltf")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    write_gltf(out, prims, materials)

    stats["sampled"] = len(samples)
    stats["triangles"] = len(tris)
    stats["dotRadius"] = half
    stats["color"] = palette[0]
    stats["palette"] = palette
    stats["file"] = out
    return stats


def probe_swan(count=6000):
    """Write only the swan cloud to /tmp for an alignment probe in TD."""
    rng = random.Random(11)
    gltf = GltfFile(os.path.join(MODELS, MODEL_FILES["swan"]))
    tris, points = mesh_triangles(gltf)
    stats = bbox_of(points)
    samples = sample_surface(tris, count, rng)
    half = stats["maxDim"] * 0.0080
    pos, idx, cols = sprite_positions(samples, half)
    write_gltf("/tmp/swan_pts.gltf",
               [{"positions": pos, "indices": idx, "colors": cols,
                 "material": 0}],
               [emissive_material("#f7f3ea", 3.0, alpha_mode="BLEND")])
    stats.update({"sampled": len(samples), "dotRadius": half,
                  "out": "/tmp/swan_pts.gltf"})
    return stats


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--cube", action="store_true")
    ap.add_argument("--objects", nargs="*", default=None)
    ap.add_argument("--probe", default=None)
    ap.add_argument("--samples", type=int, default=None)
    args = ap.parse_args(argv)

    os.makedirs(ASSETS, exist_ok=True)
    manifest = {}
    manifest_path = os.path.join(ASSETS, "manifest.json")
    if os.path.exists(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as fh:
                manifest = json.load(fh)
        except Exception:
            manifest = {}

    if args.probe:
        stats = probe_swan(args.samples or SAMPLES.get(args.probe, 6000))
        print(json.dumps(stats, indent=2))
        return 0

    if args.cube or args.all:
        cube_path = os.path.join(ASSETS, "cube.gltf")
        manifest["cube"] = build_cube(cube_path)
        manifest["cube"]["file"] = cube_path
        print("cube  -> %s" % cube_path)

    names = args.objects if args.objects else (list(MODEL_FILES) if args.all else [])
    for name in names:
        n = args.samples or SAMPLES[name]
        print("sampling %s (%d)..." % (name, n), flush=True)
        stats = build_object_particles(name, n)
        manifest.setdefault("objects", {})[name] = stats
        print("  %s: %d tris, %d samples, maxDim %.3f, dot %.4f"
              % (name, stats["triangles"], stats["sampled"],
                 stats["maxDim"], stats["dotRadius"]))

    if args.all or args.cube or names:
        with open(manifest_path, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, indent=2)
        print("manifest -> %s" % manifest_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
