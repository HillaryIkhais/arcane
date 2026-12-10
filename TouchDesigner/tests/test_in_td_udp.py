#!/usr/bin/env python3
"""Drive the ARCANE arc over the REAL transport a camera will use.

`test_in_td.py` proves the FSM inside TouchDesigner using the synthetic
table source. This proves the path that actually matters for a hand in front
of a webcam:

    landmarks -> UDP datagram -> LandmarkLink -> select_rows -> RuntimeDriver

A background thread sends 30 FPS packets (the cadence a detector runs at)
while the test changes poses and reads the result back, so the link is never
starved between assertions — exactly like a tracker that is always running.

Needs TouchDesigner open with ARCANE.toe loaded (TDMCP on 127.0.0.1:13316).

    /opt/anaconda3/bin/python3 TouchDesigner/tests/test_in_td_udp.py

Exit 0 = every check passed.
"""
import json
import os
import socket
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.join(os.path.dirname(HERE), "scripts")
sys.path.insert(0, SCRIPTS)
sys.path.insert(0, HERE)

from test_in_td import Bridge, CLEAR_EVENTS, OUT, READ_STATE  # noqa: E402
from landmark_link import DEFAULT_HOST, DEFAULT_PORT, encode  # noqa: E402
from synthetic_hands import landmarks_for                    # noqa: E402
from tracker_launcher import stop as stop_tracker            # noqa: E402

DISABLE_SYNTH = """
import json
synth = op("/ARCANE/INPUT/synth")
for i in range(synth.numRows):
    key = str(synth.row(i)[0]).strip().lower()
    if key == "enabled":
        synth[i, 1] = "0"
    elif key in ("primary", "secondary"):
        synth[i, 1] = "none"
open(%r, "w").write(json.dumps({
    str(synth.row(i)[0]): str(synth.row(i)[1])
    for i in range(synth.numRows)}))
""" % OUT

# Let frames tick so a pose change is actually observed before we read.
WAIT = 1.5


class PoseSender(threading.Thread):
    """Continuous 30 FPS landmark source, as a real detector would be."""

    def __init__(self, host=DEFAULT_HOST, port=DEFAULT_PORT, fps=30.0):
        threading.Thread.__init__(self, daemon=True)
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._host, self._port = host, port
        self._interval = 1.0 / float(fps)
        self._lock = threading.Lock()
        self._poses = {"left": "none", "right": "none"}
        self._frame = 0
        # NB: not `_stop` — that name belongs to threading.Thread and
        # overwriting it with a bool breaks join().
        self._quit = False
        self.sent = 0

    def set(self, left="none", right="none"):
        with self._lock:
            self._poses = {"left": left, "right": right}

    def run(self):
        next_due = time.monotonic()
        while not self._quit:
            with self._lock:
                poses = dict(self._poses)
            hands = []
            for role in ("left", "right"):
                landmarks = landmarks_for(poses[role])
                if landmarks is not None:
                    hands.append({"role": role, "confidence": 0.95,
                                  "landmarks": landmarks})
            try:
                self._sock.sendto(encode(self._frame, hands),
                                  (self._host, self._port))
                self.sent += 1
            except OSError:
                pass
            self._frame += 1
            next_due += self._interval
            delay = next_due - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            else:
                next_due = time.monotonic()   # fell behind; resynchronise

    def stop(self):
        self._quit = True
        self.join(timeout=2.0)
        self._sock.close()


class Result:
    def __init__(self):
        self.passed = 0
        self.failed = []
        self.rows = []

    def check(self, stage, label, ok, detail=""):
        if ok:
            self.passed += 1
        else:
            self.failed.append("%s / %s %s" % (stage, label, detail))
        self.rows.append((stage, label, "ok" if ok else "FAIL", detail))


def live_models(state):
    return [k for k, v in (state.get("models") or {}).items() if any(v)]


def event_kinds(state):
    out = []
    for row in (state.get("events") or [])[1:]:
        if len(row) >= 2 and row[1] != "state":
            out.append(row[1])
    return out


def main():
    try:
        bridge = Bridge()
        bridge.start()
    except Exception as exc:
        print("Cannot reach TouchDesigner at http://127.0.0.1:13316/mcp")
        print("  %s" % exc)
        print("Open TouchDesigner/ARCANE.toe first (TDMCP must be Active).")
        return 2

    res = Result()
    snap = lambda s: s.get("snapshot", {})          # noqa: E731

    # This test IS the UDP source. If TouchDesigner auto-started the real
    # tracker, its datagrams would interleave with this sender's and make the
    # poses fight each other, so stop it for the duration.
    stop_tracker()

    # The synthetic table must be off, or it outranks the camera.
    cfg = bridge.run(DISABLE_SYNTH)
    if str(cfg.get("enabled")) != "0":
        print("could not disable INPUT/synth:", cfg)
        return 2
    bridge.run(CLEAR_EVENTS % (OUT, OUT))

    sender = PoseSender()
    sender.start()
    print("ARCANE in-TD test over UDP — %d packets/s to 127.0.0.1:%d\n"
          % (30, DEFAULT_PORT))

    def stage(name, poses, checks):
        sender.set(**poses)
        time.sleep(WAIT)
        state = bridge.run(READ_STATE % OUT)
        for label, fn in checks:
            ok, detail = fn(state)
            res.check(name, label, ok, detail)
        return state

    try:
        s1 = stage("1 idle", dict(left="none", right="none"), [
            ("state is idle", lambda s: (snap(s).get("state") == "idle",
                                         snap(s).get("state"))),
            ("cube hidden", lambda s: (s.get("cube") == [False, False],
                                       str(s.get("cube")))),
            ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                    str(s.get("scene_px")))),
        ])

        s2 = stage("2 summon", dict(left="point", right="none"), [
            ("state active", lambda s: (snap(s).get("state") == "active",
                                        snap(s).get("state"))),
            ("object is swan", lambda s: (snap(s).get("object") == "swan",
                                          str(snap(s).get("object")))),
            ("cube visible", lambda s: (s.get("cube") == [True, True],
                                        str(s.get("cube")))),
            ("exactly swan drawn", lambda s: (live_models(s) == ["swan"],
                                              str(live_models(s)))),
            ("primary hand seen", lambda s: (snap(s).get("primary_present")
                                             == "1",
                                             snap(s).get("primary_present"))),
            ("scene draws pixels", lambda s: (s.get("scene_px", 0) > 0,
                                              str(s.get("scene_px")))),
            ("no cook errors", lambda s: (s.get("n_errors") == 0,
                                          str(s.get("errors")))),
        ])
        cube_t_active = s2.get("cube_t")

        s3 = stage("3 dissolve", dict(left="point", right="open"), [
            ("state dissolving", lambda s: (snap(s).get("state")
                                            == "dissolving",
                                            snap(s).get("state"))),
            ("cube still visible", lambda s: (s.get("cube") == [True, True],
                                              str(s.get("cube")))),
            ("secondary hand seen", lambda s: (snap(s).get("secondary_present")
                                               == "1",
                                               snap(s).get("secondary_present"))),
            ("no cook errors", lambda s: (s.get("n_errors") == 0,
                                          str(s.get("errors")))),
        ])

        s4 = stage("4 next object", dict(left="point", right="fist"), [
            ("state active", lambda s: (snap(s).get("state") == "active",
                                        snap(s).get("state"))),
            ("object is snoopy", lambda s: (snap(s).get("object") == "snoopy",
                                            str(snap(s).get("object")))),
            ("exactly snoopy drawn", lambda s: (live_models(s) == ["snoopy"],
                                                str(live_models(s)))),
            ("scene draws pixels", lambda s: (s.get("scene_px", 0) > 0,
                                              str(s.get("scene_px")))),
            ("no cook errors", lambda s: (s.get("n_errors") == 0,
                                          str(s.get("errors")))),
        ])

        s5 = stage("5 exit", dict(left="fist", right="none"), [
            ("back to idle", lambda s: (snap(s).get("state") == "idle",
                                        snap(s).get("state"))),
            ("cube hidden", lambda s: (s.get("cube") == [False, False],
                                       str(s.get("cube")))),
            ("no object drawn", lambda s: (live_models(s) == [],
                                           str(live_models(s)))),
            ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                    str(s.get("scene_px")))),
        ])

        stage("6 absent", dict(left="none", right="none"), [
            ("stays idle", lambda s: (snap(s).get("state") == "idle",
                                      snap(s).get("state"))),
            ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                    str(s.get("scene_px")))),
        ])
    finally:
        sender.stop()

    res.check("invariants", "cube never relocated",
              s4.get("cube_t") == cube_t_active,
              "%s -> %s" % (cube_t_active, s4.get("cube_t")))
    res.check("invariants", "event order summon/dissolve/materialize/exit",
              event_kinds(s5) == ["summon", "dissolve", "materialize", "exit"],
              str(event_kinds(s5)))

    print("%-14s %-28s %-5s %s" % ("stage", "check", "", "detail"))
    for stage_name, label, verdict, detail in res.rows:
        print("%-14s %-28s %-5s %s"
              % (stage_name, label, "ok" if verdict == "ok" else "FAIL",
                 detail))

    print("\n%d passed, %d failed (packets sent: %d)"
          % (res.passed, len(res.failed), sender.sent))
    if res.failed:
        for item in res.failed:
            print("  FAIL " + item)
        return 1
    print("ARCANE verified over the camera transport.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
