#!/usr/bin/env python3
"""Hold ARCANE in its cloud state and dump RENDER/smoke for tuning.

    python3 TouchDesigner/tools/probe_smoke.py [--tag look] [--secs 0]

Prints alpha/rgb statistics of the smoke TOP and writes /tmp/smoke_<tag>.png.
With --secs it keeps re-cooking for that long so the boil can be sampled twice.
"""
import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(PROJECT, "tests"))

from test_in_td import Bridge  # noqa: E402

SET_SYNTH = """
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "1"])
t.appendRow(["primary", "point"])
t.appendRow(["secondary", "__SECONDARY__"])
print("synth set")
"""

PROBE = """
import json, os, traceback
PROJECT_DIR = "__PROJECT_DIR__"
out = {}
try:
    s = op("/ARCANE/RENDER/smoke")
    op(s.par.pixeldat.eval()).text = open(os.path.join(PROJECT_DIR, "assets", "volumes", "smoke.glsl")).read()
    # Pin the tuning uniforms: the live frame driver may still carry older
    # values until the next build rewrites its DAT text.
    s.par.vec0valuez = 0.50
    s.par.vec1valuex = 1.05
    t = op("/ARCANE/RENDER/palettes")
    for r in range(1, t.numRows):
        if str(t[r, 0]) == "__PALETTE__":
            for i, key in enumerate(("color0", "color1", "color2")):
                hexv = str(t[r, 1 + i]).lstrip("#")
                for c, ch in enumerate("rgb"):
                    setattr(s.par, key + "rgb" + ch, int(hexv[2 * c:2 * c + 2], 16) / 255.0)
    s.cook(force=True)
    a = s.numpyArray()
    out = {
        "alpha_mean": round(float(a[..., 3].mean()), 4),
        "alpha_max": round(float(a[..., 3].max()), 3),
        "rgb_mean": [round(float(a[..., i].mean()), 4) for i in range(3)],
        "vec0": [round(float(s.par["vec0value" + k].eval()), 3) for k in "xyzw"],
        "vec1": [round(float(s.par["vec1value" + k].eval()), 3) for k in "xyzw"],
        "errs": "".join(str(e) for e in s.errors())[:300],
    }
    s.save("/tmp/smoke___TAG__.png")
except Exception:
    out["trace"] = traceback.format_exc()
open("/tmp/smoke___TAG__.json", "w").write(json.dumps(out, indent=1))
print("probe done")
"""


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="look")
    ap.add_argument("--secondary", default="open")
    ap.add_argument("--palette", default="flowers")
    ap.add_argument("--wait", type=float, default=0.2)
    args = ap.parse_args(argv)

    bridge = Bridge()
    bridge.start()

    def call(code):
        return bridge.rpc("tools/call", {"name": "execute_code",
                                         "arguments": {"code": code}})

    # Start from idle so the pose edge is a real summon.
    call(SET_SYNTH.replace("__SECONDARY__", "none"))
    time.sleep(0.5)
    call(SET_SYNTH.replace("__SECONDARY__", args.secondary))
    time.sleep(args.wait)
    call(PROBE.replace("__TAG__", args.tag).replace("__PALETTE__", args.palette).replace("__PROJECT_DIR__", PROJECT))
    time.sleep(0.05)
    path = "/tmp/smoke_%s.json" % args.tag
    print(open(path).read() if os.path.exists(path) else "no probe output")
    return 0


if __name__ == "__main__":
    sys.exit(main())
