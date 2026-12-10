#!/usr/bin/env python3
"""Fix the scrim shader and test darkening levels on a live summon."""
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

# chosen glow gains + shader variants
APPLY = r'''
R = op("/ARCANE/RENDER")
ng = R.op("glow_near_gain")
fg = R.op("glow_far_gain")
near = R.op("glow_near")
far = R.op("glow_far")
ng.par.brightness1 = 0.20
fg.par.brightness1 = 1.6
near.par.size = 7
far.par.size = 44
near.par.npasses = 3
far.par.npasses = 3
sh = R.op("scrim_shader")
sh.text = (
    "out vec4 fragColor;\n"
    "void main() {\n"
    "  vec2 p = vUV.st * 2.0 - 1.0;\n"
    "  p.x *= 1.7777778;\n"
    "  float r = length(p);\n"
    "  float a = __EXPR__;\n"
    "  fragColor = TDOutputSwizzle(vec4(0.0, 0.0, 0.0, a));\n"
    "}\n"
)
op("/ARCANE/OUTPUT/final").save("/tmp/scrimvar___TAG___.png")
print("___TAG___")
'''

VARIANTS = [
    ("vignette45", "(1.0 - smoothstep(0.10, 1.20, r)) * 0.0 + smoothstep(0.25, 1.30, r) * 0.55"),
    ("global30", "0.32 + smoothstep(0.10, 1.20, r) * 0.30"),
    ("global45", "0.45 + smoothstep(0.10, 1.20, r) * 0.25"),
    ("center50", "(1.0 - smoothstep(0.05, 1.10, r)) * 0.50"),
]


def main():
    bridge = Bridge()
    bridge.start()

    def call(code):
        return bridge.rpc("tools/call", {"name": "execute_code",
                                         "arguments": {"code": code}})

    def pose(p, s="none"):
        call(SET_SYNTH.replace("__P__", p).replace("__S__", s))

    # idle reset
    pose("fist")
    time.sleep(0.9)
    pose("none")
    time.sleep(0.5)
    pose("point")
    time.sleep(1.4)

    for tag, expr in VARIANTS:
        code = APPLY.replace("__EXPR__", expr).replace("___TAG___", tag)
        call(code)
        time.sleep(0.7)
        call(code)
        print(tag)

    pose("none")
    pose("fist")
    time.sleep(0.9)
    pose("none")
    time.sleep(0.4)


if __name__ == "__main__":
    main()
