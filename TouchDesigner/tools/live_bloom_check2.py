#!/usr/bin/env python3
"""Summon, let the real loop run, then measure bloom on a live scene."""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(PROJECT, "tests"))
from test_in_td import Bridge  # noqa: E402

RECREATE = r'''
R = op("/ARCANE/RENDER")
scene = R.op("scene")
old = R.op("bloom")
if old is not None:
    old.destroy()
b = R.create("bloomTOP", "bloom")
b.setInputs([scene])
for k, v in (("preblacklevel", 0.0), ("pregamma", 1.0), ("prebrightness", 1.0),
             ("bloomthreshold", 0.2), ("bloomintensity", 1.6),
             ("bloomfill", 0.15), ("minbloomradius", 3),
             ("maxbloomradius", 30), ("npasses", 4),
             ("output", "inputplusbloom"), ("resmult", False),
             ("outputresolution", "useinput")):
    try:
        setattr(b.par, k, v)
    except Exception:
        pass
glow = R.op("glow")
glow.par.operand = "add"
glow.par.tops = [b, scene]
print("recreated")
'''

SUMMON = r'''
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "1"])
t.appendRow(["primary", "point"])
t.appendRow(["secondary", "none"])
print("summoned")
'''

MEASURE = r'''
import json
import numpy as np
out = {}
for name in ("scene", "bloom", "glow", "final"):
    path = "/ARCANE/RENDER/" + name if name != "final" else "/ARCANE/OUTPUT/final"
    t = op(path)
    if t is None:
        out[name] = "missing"
        continue
    t.cook(force=True)
    px = t.numpyArray()
    lum = px[..., :3].max(axis=2)
    lit = lum > 0.02
    out[name] = {"lit": int(lit.sum()), "max": round(float(lum.max()), 3),
                 "size": [t.width, t.height]}
    t.save("/tmp/live2_%s.png" % name)
open("/tmp/live2.json", "w").write(json.dumps(out, indent=1))
print("measured")
'''

OFF = r'''
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "0"])
t.appendRow(["primary", "none"])
t.appendRow(["secondary", "none"])
print("off")
'''

bridge = Bridge()
bridge.start()


def call(code):
    return bridge.rpc("tools/call", {"name": "execute_code",
                                     "arguments": {"code": code}})


call(RECREATE)
time.sleep(0.3)
call(SUMMON)
time.sleep(1.5)
call(MEASURE)
time.sleep(0.2)
print(json.dumps(json.load(open("/tmp/live2.json")), indent=1))
call(OFF)
