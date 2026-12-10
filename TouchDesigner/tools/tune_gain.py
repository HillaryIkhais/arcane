#!/usr/bin/env python3
"""Find glow gains that keep model shading while adding a halo.

Builds a temporary near-gain levelTOP and swaps glow input combos on a live
summoned swan, saving the composite for each.
"""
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
t.appendRow(["primary", "__P__"])
t.appendRow(["secondary", "__S__"])
print("synth")
"""

SETUP = r'''
import json
R = op("/ARCANE/RENDER")
scene = R.op("scene")
near = R.op("glow_near")
far = R.op("glow_far")
old = R.op("glow_far_gain")
if old is not None:
    old.destroy()
old = R.op("glow_near_gain")
if old is not None:
    old.destroy()
ng = R.create("levelTOP", "glow_near_gain")
ng.setInputs([near])
fg = R.create("levelTOP", "glow_far_gain")
fg.setInputs([far])
glow = R.op("glow")
glow.par.operand = "add"
glow.par.tops = [scene, ng, fg]
print("setup")
'''

COMBO = r'''
import json
R = op("/ARCANE/RENDER")
ng = R.op("glow_near_gain")
fg = R.op("glow_far_gain")
near = R.op("glow_near")
far = R.op("glow_far")
ng.par.brightness1 = __NG__
fg.par.brightness1 = __FG__
near.par.size = __NS__
far.par.size = __FS__
near.par.npasses = __NP__
far.par.npasses = __NP__
op("/ARCANE/OUTPUT/final").save("/tmp/gain___TAG___.png")
op("/ARCANE/RENDER/scene").save("/tmp/gain___TAG___scene.png")
print("___TAG___")
'''

RESET = r'''
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "1"])
t.appendRow(["primary", "fist"])
t.appendRow(["secondary", "none"])
print("reset")
'''


def main():
    bridge = Bridge()
    bridge.start()

    def call(code):
        return bridge.rpc("tools/call", {"name": "execute_code",
                                         "arguments": {"code": code}})

    def pose(p, s="none"):
        return call(SET_SYNTH.replace("__P__", p).replace("__S__", s))

    # Guarantee idle: primary fist exits from any live state.
    call(RESET)
    time.sleep(0.9)
    pose("none")
    time.sleep(0.5)

    call(SETUP)
    time.sleep(0.2)
    pose("point")
    time.sleep(1.4)

    combos = [
        ("n25_f12", 0.25, 1.2, 6, 36, 3),
        ("n15_f10", 0.15, 1.0, 6, 36, 3),
        ("n00_f16", 0.0, 1.6, 8, 40, 3),
        ("n35_f09", 0.35, 0.9, 8, 40, 3),
        ("n20_f20", 0.20, 2.0, 7, 44, 3),
    ]
    for tag, ng, fg, ns, fs, np_ in combos:
        code = (COMBO.replace("__NG__", str(ng)).replace("__FG__", str(fg))
                .replace("__NS__", str(ns)).replace("__FS__", str(fs))
                .replace("__NP__", str(np_)).replace("___TAG___", tag))
        call(code)
        time.sleep(0.7)
        call(code)  # second save after the loop settles
        print(tag)

    pose("none")
    call(RESET)
    time.sleep(0.9)
    pose("none")
    time.sleep(0.4)


if __name__ == "__main__":
    main()
