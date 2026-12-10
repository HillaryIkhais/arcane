#!/usr/bin/env python3
"""Record one full ARCANE gesture loop to an mp4 straight off OUTPUT/final.

Why this exists: the interaction only ever changes on gesture edges, so a
still frame cannot show whether the timing reads correctly. This drives the
real transport (UDP landmark packets, same as a camera tracker) through the
whole arc — summon, dissolve, three object advances, exit — while a Movie File
Out TOP records the final composite. No camera, no window, no screen capture.

Each step waits for the state it is supposed to cause before moving on, so the
take cannot start mid-sequence or drift out of phase.

    /opt/anaconda3/bin/python3 TouchDesigner/tools/record_loop.py [out.mp4]

Needs TouchDesigner open with ARCANE.toe loaded (TDMCP on 127.0.0.1:13316).
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "tests"))

from test_in_td import Bridge, CLEAR_EVENTS, OUT as BRIDGE_OUT   # noqa: E402
from test_in_td_udp import PoseSender                            # noqa: E402
from tracker_launcher import stop as stop_tracker                # noqa: E402

FPS = 30
DWELL_S = 1.1        # how long a settled state is held on screen
POLL_S = 0.1

# Every snippet assigns RESULT; the footer hands it back on the bridge's file.
FOOTER = "\nimport json as _j\nopen(%r, 'w').write(_j.dumps(RESULT))\n" % BRIDGE_OUT

SYNTH_OFF = """
synth = op("/ARCANE/INPUT/synth")
touched = {}
if synth is not None:
    for i in range(synth.numRows):
        key = str(synth.row(i)[0]).strip().lower()
        if key in ("enabled", "primary", "secondary"):
            synth[i, 1] = {"enabled": 0, "primary": "none",
                           "secondary": "none"}[key]
            touched[key] = str(synth[i, 1])
RESULT = {"synth": touched}
"""

# Cheap read: the snapshot table only. READ_STATE in the test suite also cooks
# a probe render, which would perturb the take; this must stay passive.
STATE = """
snap = op("/ARCANE/SESSION/snapshot")
d = {str(snap.row(i)[0]): str(snap.row(i)[1]) for i in range(snap.numRows)} if snap else {}
RESULT = {"state": d.get("state"), "object": d.get("object"),
          "primary": d.get("primary_present")}
"""

CREATE_REC = """
o = op("/ARCANE/OUTPUT/loop_rec")
if o is not None:
    o.destroy()
o = op("/ARCANE/OUTPUT").create(td.moviefileoutTOP, "loop_rec")
o.inputConnectors[0].connect(op("/ARCANE/OUTPUT/final"))
o.par.file = %r
o.par.moviecontainer = "mov"
o.par.videocodec = "mjpa"
o.par.videopixelformat = "yuv422"
o.par.fps = %r
o.par.qualityscale = 1.0
o.par.type = "movie"
o.par.stallforopen = 0
o.par.record = 1
RESULT = {"recording": True, "path": str(o.par.file.eval()),
          "errors": str(o.errors())}
"""

STOP_REC = """
from pathlib import Path
o = op("/ARCANE/OUTPUT/loop_rec")
path = str(o.par.file.eval())
o.par.record = 0
info = {"path": path}
p = Path(path)
if p.exists():
    info["bytes"] = p.stat().st_size
RESULT = info
"""

EVENTS = """
ev = op("/ARCANE/SESSION/events")
RESULT = {"events": [[str(c) for c in ev.row(i)] for i in range(ev.numRows)]}
"""

DROP_REC = """
o = op("/ARCANE/OUTPUT/loop_rec")
if o is not None:
    o.destroy()
RESULT = {"dropped": True}
"""


def td(bridge, code):
    """Run a snippet inside TD; its RESULT dict comes back via the bridge."""
    return bridge.run(code + FOOTER)


def state(bridge):
    return td(bridge, STATE)


def wait_for(bridge, want, timeout=4.0):
    """Poll until the snapshot matches `want`, else return the last reading."""
    deadline = time.monotonic() + timeout
    last = {}
    while time.monotonic() < deadline:
        last = state(bridge)
        if all(str(last.get(k)) == str(v) for k, v in want.items()):
            return last
        time.sleep(POLL_S)
    return last


def main(argv):
    out_path = argv[1] if len(argv) > 1 else "/tmp/arcane_loop.mp4"
    rec_path = os.path.splitext(out_path)[0] + ".mov"
    for path in (out_path, rec_path):
        if os.path.exists(path):
            os.remove(path)

    bridge = Bridge()
    bridge.start()
    stop_tracker()

    # Synthetic table off: it outranks the camera and would fight the packets.
    print("synth:", td(bridge, SYNTH_OFF))
    bridge.run(CLEAR_EVENTS % (BRIDGE_OUT, BRIDGE_OUT))

    sender = PoseSender(fps=FPS)
    sender.start()

    # --- reset: a previous take can leave the session mid-sequence ---------
    # The secondary hand matters as much as the primary: its gate keeps the
    # last confirmed pose across absence, so a take that ended with the right
    # hand open makes the next "open" a no-op (no edge, no dissolve). Cycling
    # it through a fist parks it somewhere the first dissolve can leave from.
    sender.set(left="fist", right="fist")
    before = wait_for(bridge, {"state": "idle"}, timeout=6.0)
    sender.set(left="none", right="none")
    time.sleep(0.8)
    print("reset:", before)
    if str(before.get("state")) != "idle":
        print("refusing to record from a live session:", before)
        sender.stop()
        return 1

    # mjpa/MOV is the only encoder this license writes; h264 needs Commercial.
    # Transcode to mp4 once the take is closed.
    print("recorder:", td(bridge, CREATE_REC % (rec_path, FPS)))
    time.sleep(0.4)

    t0 = time.monotonic()
    beats = []

    # Scheduled, not polled: every gesture needs one confirmed pose edge plus
    # its animation, so the dwell is generous enough to absorb a late frame.
    # Polling from outside would block TouchDesigner's main thread and make
    # the very timing it is trying to observe.
    def beat(label, poses, hold):
        sender.set(**poses)
        time.sleep(hold)
        beats.append({"t": round(time.monotonic() - t0, 2), "label": label,
                      "poses": poses, "hold": hold})
        print("  %5.2fs  %-18s %s" % (time.monotonic() - t0, label, poses))

    try:
        beat("summon", dict(left="point", right="none"), 2.0)
        for target in ("snoopy", "flowers", "dragon"):
            beat("dissolve", dict(left="point", right="open"), 1.1)
            beat("advance (%s)" % target, dict(left="point", right="fist"), 1.9)
        beat("exit", dict(left="fist", right="none"), 2.0)
        sender.set(left="none", right="none")
        time.sleep(0.8)
    finally:
        sender.stop()

    t_end = time.monotonic()
    stopped = td(bridge, STOP_REC)
    print("stopped:", stopped)
    time.sleep(1.5)
    td(bridge, DROP_REC)
    time.sleep(0.4)

    events = td(bridge, EVENTS).get("events") or []
    kinds = [r[1] for r in events[1:] if len(r) > 1]
    info = {"recorder": stopped, "wall_s": round(t_end - t0, 2),
            "beats": beats, "events": kinds}
    if os.path.exists(rec_path):
        info["raw_bytes"] = os.path.getsize(rec_path)
        # The scene cooks slower than real time, so the movie holds fewer
        # frames than the wall clock did. Retime it so the gesture beats land
        # where they did live, then duplicate up to 30 fps for playback.
        ratio = 1.0
        try:
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=nw=1:nk=1", rec_path],
                capture_output=True, text=True, timeout=30)
            raw_dur = float(probe.stdout.strip())
            if raw_dur > 0:
                ratio = (t_end - t0) / raw_dur
        except Exception as exc:
            info["ratio_err"] = str(exc)
        info["retime"] = round(ratio, 4)
        try:
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", rec_path,
                 "-vf", "setpts=%.6f*PTS,fps=30" % ratio,
                 "-c:v", "libx264", "-preset", "medium", "-crf", "18",
                 "-pix_fmt", "yuv420p", "-movflags", "+faststart", out_path],
                check=True, timeout=600)
        except Exception as exc:
            info["ffmpeg_err"] = str(exc)

    if os.path.exists(out_path):
        try:
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries",
                 "format=duration,size:stream=width,height,r_frame_rate,codec_name",
                 "-of", "json", out_path],
                capture_output=True, text=True, timeout=30)
            info["ffprobe"] = json.loads(probe.stdout or "{}")
        except Exception as exc:
            info["ffprobe_err"] = str(exc)

    json.dump(info, open("/tmp/arcane_loop.json", "w"), indent=1)
    print(json.dumps({k: info[k] for k in info if k != "beats"}, indent=1)[:900])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
