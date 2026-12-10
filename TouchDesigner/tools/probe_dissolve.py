#!/usr/bin/env python3
"""Capture ARCANE's dissolve honestly: wait for the FSM, then shoot.

`capture_session.py` uses fixed sleeps, and when a pose lands a frame late the
whole stage walk shifts by one. This tool polls the SESSION/snapshot table
instead, so each capture happens in the state it names.

    python3 TouchDesigner/tools/probe_dissolve.py --tag look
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
t.appendRow(["primary", "%s"])
t.appendRow(["secondary", "%s"])
print("synth")
"""

READ = """
import json
t = op("/ARCANE/SESSION/snapshot")
snap = {}
if t is not None:
    for i in range(t.numRows):
        r = t.row(i)
        if len(r) >= 2:
            snap[str(r[0])] = str(r[1])
open("/tmp/probe_snap.json", "w").write(json.dumps(snap))
print("ok")
"""

SHOT = """
import json
tag = "__TAG__"
out = {}
for name, path in (("final", "/ARCANE/OUTPUT/final"),
                   ("smoke", "/ARCANE/RENDER/smoke"),
                   ("scene", "/ARCANE/RENDER/scene")):
    o = op(path)
    if o is None:
        continue
    o.cook(force=True)
    o.save("/tmp/pd_%s_%s.png" % (tag, name))
    a = o.numpyArray()
    out[name] = {"mean": [round(float(a[..., i].mean()), 4) for i in range(3)],
                 "alpha": round(float(a[..., 3].mean()), 4)}
t = op("/ARCANE/SESSION/snapshot")
snap = {}
for i in range(t.numRows):
    r = t.row(i)
    if len(r) >= 2:
        snap[str(r[0])] = str(r[1])
out["snapshot"] = snap
open("/tmp/pd_%s.json" % tag, "w").write(json.dumps(out, indent=1))
print("shot")
"""


class Runner:
    def __init__(self):
        self.bridge = Bridge()
        self.bridge.start()

    def call(self, code):
        return self.bridge.rpc("tools/call", {
            "name": "execute_code", "arguments": {"code": code}})

    def pose(self, primary, secondary="none"):
        self.call(SET_SYNTH % (primary, secondary))

    def snap(self):
        self.call(READ)
        try:
            return json.load(open("/tmp/probe_snap.json"))
        except Exception:
            return {}

    def wait_state(self, key, timeout=6.0):
        end = time.time() + timeout
        while time.time() < end:
            s = self.snap()
            if s.get("state") == key:
                return s
            time.sleep(0.12)
        return self.snap()

    def shot(self, tag):
        self.call(SHOT.replace("__TAG__", tag))
        return json.load(open("/tmp/pd_%s.json" % tag))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="look")
    ap.add_argument("--object", default="flowers")
    ap.add_argument("--cloud-wait", type=float, default=1.1)
    args = ap.parse_args(argv)

    r = Runner()
    # End any live session first: only a primary fist does that.
    r.pose("fist")
    time.sleep(1.0)
    r.pose("none")
    r.wait_state("idle")

    # Step through the sequence until the wanted object is the live one: the
    # real gesture pair is open palm (dissolve) then fist (materialise next).
    for _ in range(6):
        if r.snap().get("object") == args.object:
            break
        r.pose("point", "open")
        r.wait_state("dissolving")
        r.pose("point", "fist")
        r.wait_state("materializing", timeout=2.0)
        r.pose("point", "none")
        r.wait_state("active", timeout=5.0)
        time.sleep(0.3)
    s = r.snap()
    print("solid:", s.get("state"), s.get("object"))
    r.shot(args.tag + "_solid")

    # Secondary open palm dissolves it into the volume. The synthetic source
    # can lose a race with the live camera link, so re-assert the pose until the
    # FSM actually enters DISSOLVING.
    end = time.time() + 8.0
    while time.time() < end:
        r.pose("point", "open")
        s = r.wait_state("dissolving", timeout=1.2)
        if s.get("state") == "dissolving":
            break
        r.pose("point", "none")
        time.sleep(0.3)
    time.sleep(args.cloud_wait)
    s = r.snap()
    print("dissolve:", s.get("state"), s.get("object"), "cloud", s.get("cloud"))
    data = r.shot(args.tag + "_cloud")
    print(json.dumps({k: v for k, v in data.items() if k != "snapshot"}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
