#!/usr/bin/env python3
"""Recreate bloom, let the real frame loop run, then measure it."""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(PROJECT, "tests"))
from test_in_td import Bridge  # noqa: E402

RECREATE = r'''
import json
R = op("/ARCANE/RENDER")
scene = R.op("scene")
old = R.op("bloom")
if old is not None:
    old.destroy()
b = R.create("bloomTOP", "bloom")
b.setInputs([scene])
for k, v in (("preblacklevel", 0.0), ("pregamma", 1.0), ("prebrightness", 1.0),
             ("bloomthreshold", 0.25), ("bloomintensity", 1.6),
             ("bloomfill", 0.15), ("minbloomradius", 3),
             ("maxbloomradius", 30), ("npasses", 4),
             ("output", "inputplusbloom"), ("resmult", False),
             ("outputresolution", "useinput")):
    try:
        setattr(b.par, k, v)
    except Exception as e:
        print("par", k, e)
# rewire glow to the new bloom
glow = R.op("glow")
glow.par.operand = "add"
glow.par.tops = [b, scene]
print("recreated bloom")
'''

MEASURE = r'''
import json
import numpy as np
out = {}
for name in ("scene", "bloom", "glow"):
    t = op("/ARCANE/RENDER/" + name)
    if t is None:
        out[name] = "missing"
        continue
    t.cook(force=True)
    px = t.numpyArray()
    lum = px[..., :3].max(axis=2)
    lit = lum > 0.02
    out[name] = {"lit": int(lit.sum()), "max": round(float(lum.max()), 3)}
    if name == "bloom":
        t.save("/tmp/live_bloom.png")
open("/tmp/live_bloom.json", "w").write(json.dumps(out, indent=1))
print("measured")
'''

bridge = Bridge()
bridge.start()


def call(code):
    return bridge.rpc("tools/call", {"name": "execute_code",
                                     "arguments": {"code": code}})


print("recreate:", call(RECREATE))
time.sleep(1.2)
print("measure:", call(MEASURE))
time.sleep(0.2)
print(json.load(open("/tmp/live_bloom.json")))
