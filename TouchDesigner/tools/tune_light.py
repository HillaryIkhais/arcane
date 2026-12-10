#!/usr/bin/env python3
"""Sweep key-light dimmer on the brightest objects to recover shading."""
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

LIGHT = r'''
key = op("/ARCANE/RENDER/key_light")
key.par.dimmer = __D__
op("/ARCANE/OUTPUT/final").save("/tmp/light___TAG___.png")
op("/ARCANE/RENDER/scene").save("/tmp/light___TAG___scene.png")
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

    # reset -> swan
    pose("fist")
    time.sleep(0.9)
    pose("none")
    time.sleep(0.4)
    pose("point")
    time.sleep(1.3)

    for d in (4.0, 3.0, 2.4, 1.8):
        code = LIGHT.replace("__D__", str(d)).replace("___TAG___", "swan_%s" % str(d).replace(".", ""))
        call(code)
        time.sleep(0.5)
        call(code)
        print("swan", d)

    # swan -> flowers
    pose("open")
    time.sleep(0.25)
    pose("fist")
    time.sleep(0.6)
    pose("none")
    time.sleep(1.2)
    for d in (4.0, 3.0, 2.4, 1.8):
        code = LIGHT.replace("__D__", str(d)).replace("___TAG___", "flw_%s" % str(d).replace(".", ""))
        call(code)
        time.sleep(0.5)
        call(code)
        print("flowers", d)

    # restore key
    call('op("/ARCANE/RENDER/key_light").par.dimmer = 4.0')
    pose("fist")
    time.sleep(0.9)
    pose("none")
    time.sleep(0.4)


if __name__ == "__main__":
    main()
