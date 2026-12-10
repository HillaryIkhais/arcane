#!/usr/bin/env python3
"""Tune the two blur radii live and capture each variant on a real summon."""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(PROJECT, "tests"))
from test_in_td import Bridge  # noqa: E402

SUMMON = r'''
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "1"])
t.appendRow(["primary", "point"])
t.appendRow(["secondary", "none"])
print("summon")
'''

PARAMS = r'''
b = op("/ARCANE/RENDER/glow_near")
f = op("/ARCANE/RENDER/glow_far")
b.par.size = __NEAR__
b.par.npasses = __NPASS__
f.par.size = __FAR__
f.par.npasses = __NPASS__
print("params set")
'''

CAPTURE = r'''
import json
import numpy as np
out = {}
for name in ("scene", "glow", "final"):
    path = "/ARCANE/RENDER/" + name if name != "final" else "/ARCANE/OUTPUT/final"
    t = op(path)
    t.cook(force=True)
    px = t.numpyArray()
    lum = px[..., :3].max(axis=2)
    lit = lum > 0.02
    out[name] = {"lit": int(lit.sum()), "max": round(float(lum.max()), 3)}
    t.save("/tmp/tune___TAG___%s.png" % name)
open("/tmp/tune___TAG___.json", "w").write(json.dumps(out, indent=1))
print("captured ___TAG___")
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

VARIANTS = [
    ("a_cur", 7, 26, 2),
    ("b_wide", 10, 34, 3),
    ("c_wider", 12, 44, 3),
]

bridge = Bridge()
bridge.start()


def call(code):
    return bridge.rpc("tools/call", {"name": "execute_code",
                                     "arguments": {"code": code}})


call(SUMMON)
time.sleep(1.4)
for tag, near, far, npass in VARIANTS:
    code = (PARAMS.replace("__NEAR__", str(near)).replace("__FAR__", str(far))
            .replace("__NPASS__", str(npass)))
    call(code)
    time.sleep(0.7)
    call(CAPTURE.replace("___TAG___", tag))
    time.sleep(0.1)
    try:
        print(tag, json.load(open("/tmp/tune_%s.json" % tag)))
    except FileNotFoundError:
        print(tag, "no capture")
call(OFF)
