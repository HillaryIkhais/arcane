#!/usr/bin/env python3
"""Reach flowers, then sweep glow gain with key fixed, incl. glow off."""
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

GAIN = r'''
R = op("/ARCANE/RENDER")
ng = R.op("glow_near_gain"); fg = R.op("glow_far_gain")
ng.par.brightness1 = __NG__; fg.par.brightness1 = __FG__
key = R.op("key_light"); key.par.dimmer = __D__
op("/ARCANE/OUTPUT/final").save("/tmp/gl2___TAG___.png")
op("/ARCANE/RENDER/scene").save("/tmp/gl2___TAG___scene.png")
print("___TAG___")
'''


def main():
    bridge = Bridge()
    bridge.start()

    def call(code):
        return bridge.rpc("tools/call", {"name": "execute_code",
                                         "arguments": {"code": code}})

    def pose(p, s="none"):
        call(SET_SYNTH.replace("__P__", p).replace("__S__", s))

    pose("fist"); time.sleep(0.9)
    pose("none"); time.sleep(0.4)
    pose("point"); time.sleep(1.1)
    for _ in range(2):
        pose("point", "open"); time.sleep(0.25)
        pose("point", "fist"); time.sleep(0.6)
        pose("point", "none"); time.sleep(0.9)

    # raw scene at two key levels
    for tag, ng, fg, d in (
        ("raw_k24", 0.0, 0.0, 2.4),
        ("raw_k40", 0.0, 0.0, 4.0),
        ("g1", 0.10, 0.70, 2.4),
        ("g2", 0.15, 1.00, 2.4),
        ("g3", 0.20, 1.40, 2.4),
    ):
        code = (GAIN.replace("__NG__", str(ng)).replace("__FG__", str(fg))
                .replace("__D__", str(d)).replace("___TAG___", tag))
        call(code); time.sleep(0.5); call(code)
        print(tag)

    call('op("/ARCANE/RENDER/glow_near_gain").par.brightness1 = 0.20')
    call('op("/ARCANE/RENDER/glow_far_gain").par.brightness1 = 1.60')
    call('op("/ARCANE/RENDER/key_light").par.dimmer = 2.4')
    pose("fist"); time.sleep(0.9)
    pose("none"); time.sleep(0.4)


if __name__ == "__main__":
    main()
