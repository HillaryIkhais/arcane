#!/usr/bin/env python3
"""Drive a real ARCANE session in the open .toe and capture what it renders.

`execute_code` blocks TouchDesigner's main thread for the duration of a call,
so every "wait" here happens OUTSIDE TouchDesigner, between small RPCs. That
is the only way to capture mid-transition frames instead of a frozen pose.

This is the visual gate: it walks idle -> summon -> dissolve -> cloud ->
materialize -> solid -> exit -> idle and writes the composite TOP (the same
image a projector would show) at each stage.

    python3 TouchDesigner/tools/capture_session.py [--tag run1]

Needs TouchDesigner open with ARCANE.toe loaded (TDMCP on 127.0.0.1:13316).
"""
import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
TESTS = os.path.join(PROJECT, "tests")
SCRIPTS = os.path.join(PROJECT, "scripts")
sys.path.insert(0, TESTS)
sys.path.insert(0, SCRIPTS)

from test_in_td import Bridge  # noqa: E402
from tracker_launcher import stop as stop_tracker  # noqa: E402

SET_SYNTH = """
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "1"])
t.appendRow(["primary", "__PRIMARY__"])
t.appendRow(["secondary", "__SECONDARY__"])
print("synth", "__PRIMARY__", "__SECONDARY__")
"""

DISABLE_SYNTH = """
t = op("/ARCANE/INPUT/synth")
t.clear()
t.appendRow(["key", "value"])
t.appendRow(["enabled", "0"])
t.appendRow(["primary", "none"])
t.appendRow(["secondary", "none"])
print("synth off")
"""

CAPTURE = """
import json

TAG = "__TAG__"
root = op("/ARCANE")


def stats(t):
    t.cook(force=True)
    px = t.numpyArray()
    lum = px[..., :3].max(axis=2)
    lit = lum > 0.02
    out = {"lit": int(lit.sum()), "max": round(float(lum.max()), 3),
           "alpha_mean": round(float(px[..., 3].mean()), 3)}
    if lit.any():
        ys, xs = __import__("numpy").nonzero(lit)
        out["bbox"] = [int(xs.min()), int(ys.min()),
                       int(xs.max()), int(ys.max())]
    return out


out = {}
# Keep this list short: every entry converts a full 1280x720 TOP to numpy on
# TouchDesigner's main thread inside `execute_code`, and nine of them made a
# single capture block long enough that the next pose landed late, which made
# the stage walk desynchronise (silently, because the missing JSON read as an
# empty snapshot). final + scene + scrim is everything the visual gate needs.
for name, path in (("final", "/ARCANE/OUTPUT/final"),
                   ("scene", "/ARCANE/RENDER/scene"),
                   ("scrim", "/ARCANE/RENDER/scrim_level")):
    o = op(path)
    if o is None:
        out[name] = "missing"
        continue
    out[name] = stats(o)

snap = {}
t = op("/ARCANE/SESSION/snapshot")
if t is not None:
    for i in range(t.numRows):
        r = t.row(i)
        if len(r) >= 2:
            snap[str(r[0])] = str(r[1])
out["snapshot"] = snap

final = op("/ARCANE/OUTPUT/final")
if final is not None:
    final.save("/tmp/cap_%s.png" % TAG)
scene = op("/ARCANE/RENDER/scene")
if scene is not None:
    scene.save("/tmp/cap_%s_scene.png" % TAG)
open("/tmp/cap_%s.json" % TAG, "w").write(json.dumps(out, indent=1))
print("captured", TAG)
"""

VISIBLE = """
import json
rows = []
for layer in ("SPATIAL", "PARTICLES", "OBJECTS"):
    for c in op("/ARCANE/" + layer).children:
        rows.append([layer, str(c.name), str(c.type), c.render, c.display])
open("/tmp/flags.json", "w").write(json.dumps(rows, indent=1))
print("flags written")
"""


class Runner:
    def __init__(self):
        self.bridge = Bridge()
        self.bridge.start()

    def call(self, code):
        res = self.bridge.rpc("tools/call", {
            "name": "execute_code", "arguments": {"code": code}})
        return res

    def pose(self, primary, secondary="none"):
        self.call(SET_SYNTH.replace("__PRIMARY__", primary).replace("__SECONDARY__", secondary))

    def shot(self, tag):
        res = self.call(CAPTURE.replace("__TAG__", tag))
        if isinstance(res, dict) and res.get("isError"):
            print("capture error %s: %s"
                  % (tag, str(res.get("content"))[:400]), flush=True)
        path = "/tmp/cap_%s.json" % tag
        try:
            with open(path, "r") as fh:
                data = json.load(fh)
        except FileNotFoundError:
            return {"error": "no capture"}
        return data


def summarise(tag, data):
    snap = data.get("snapshot", {})
    final = data.get("final", {})
    scene = data.get("scene", {})
    return ("%-14s state=%-10s obj=%-8s phase=%-12s solid=%-6s cloud=%-6s "
            "| final lit=%-7s scene lit=%-7s" % (
                tag, snap.get("state"), snap.get("object"),
                snap.get("phase"), snap.get("solid"), snap.get("cloud"),
                final.get("lit") if isinstance(final, dict) else "?",
                scene.get("lit") if isinstance(scene, dict) else "?"))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="run")
    ap.add_argument("--settle", type=float, default=0.55)
    ap.add_argument("--all-objects", action="store_true",
                    help="continue through flowers and dragon as well")
    args = ap.parse_args(argv)

    # The capture drives scripted poses; a real tracker sending to the same
    # UDP port at the same time would fight the synthetic source.
    stop_tracker()

    r = Runner()
    tag = args.tag
    rows = []

    def stage(name, wait, primary, secondary="none"):
        r.pose(primary, secondary)
        time.sleep(wait)
        data = r.shot("%s_%s" % (tag, name))
        rows.append((name, data))
        print(summarise(name, data), flush=True)

    # Reset to a known idle first. A previous capture/probe can leave the
    # session live (ACTIVE, DISSOLVING, ...); merely disabling the synthetic
    # pose does NOT end a session — only a primary-hand fist does. Hold the
    # fist long enough to confirm and complete the exit, then release.
    r.pose("fist")
    time.sleep(0.9)
    r.pose("none")
    time.sleep(0.5)

    # idle (nothing summoned)
    r.call(DISABLE_SYNTH)
    time.sleep(0.4)
    data = r.shot("%s_idle" % tag)
    rows.append(("idle", data))
    print(summarise("idle", data), flush=True)

    # summon swan with the primary L pose
    stage("summon", args.settle, "point")

    # secondary open -> dissolve -> cloud
    stage("dissolve", 0.16, "point", "open")
    stage("cloud", 0.35, "point", "open")

    # secondary fist -> materialise snoopy
    stage("materialize", 0.18, "point", "fist")
    stage("snoopy", args.settle, "point", "none")

    if args.all_objects:
        # Continue the real sequence: snoopy -> flowers -> dragon. Each step
        # is the real gesture pair (open palm, then fist), not a forced swap,
        # so this also exercises the cloud_id handoff across two changes.
        stage("dissolve_flowers", 0.18, "point", "open")
        stage("materialize_flowers", 0.20, "point", "fist")
        stage("flowers", args.settle, "point", "none")
        stage("dissolve_dragon", 0.18, "point", "open")
        stage("materialize_dragon", 0.20, "point", "fist")
        stage("dragon", args.settle, "point", "none")

    # primary fist (hold) -> exit
    stage("exit", 0.30, "fist", "none")
    stage("after_exit", 0.7, "none", "none")

    r.call(DISABLE_SYNTH)
    r.call(VISIBLE)

    print("\ncaption summary")
    for name, data in rows:
        snap = data.get("snapshot", {})
        print(json.dumps({
            "stage": name,
            "state": snap.get("state"),
            "object": snap.get("object"),
            "phase": snap.get("phase"),
            "solid": snap.get("solid"),
            "cloud": snap.get("cloud"),
            "final": data.get("final"),
        }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
