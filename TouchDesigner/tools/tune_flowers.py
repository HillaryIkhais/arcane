#!/usr/bin/env python3
"""Reach flowers with the correct gestures, then sweep key dimmer."""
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
op("/ARCANE/OUTPUT/final").save("/tmp/fl2___TAG___.png")
op("/ARCANE/RENDER/scene").save("/tmp/fl2___TAG___scene.png")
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

    def snap():
        code = '''
t = op("/ARCANE/SESSION/snapshot")
d = {}
for i in range(t.numRows):
    r = t.row(i)
    if len(r) >= 2: d[str(r[0])] = str(r[1])
print("STATE", d.get("state"), d.get("object"), d.get("phase"))
'''
        res = call(code)
        txt = res["content"][0]["text"]
        print([l for l in txt.splitlines() if l.startswith("STATE")])

    pose("fist"); time.sleep(0.9)
    pose("none"); time.sleep(0.4)
    pose("point"); time.sleep(1.2); snap()

    pose("point", "open"); time.sleep(0.25)
    pose("point", "fist"); time.sleep(0.6)
    pose("point", "none"); time.sleep(0.9); snap()

    pose("point", "open"); time.sleep(0.25)
    pose("point", "fist"); time.sleep(0.6)
    pose("point", "none"); time.sleep(0.9); snap()

    for d in (2.4, 2.0, 1.6):
        tag = "d%s" % str(d).replace(".", "")
        code = LIGHT.replace("__D__", str(d)).replace("___TAG___", tag)
        call(code); time.sleep(0.5); call(code)
        print("flowers", d)

    call('op("/ARCANE/RENDER/key_light").par.dimmer = 2.4')
    pose("fist"); time.sleep(0.9)
    pose("none"); time.sleep(0.4)


if __name__ == "__main__":
    main()
