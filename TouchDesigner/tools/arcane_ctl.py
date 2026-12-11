#!/usr/bin/env python3
"""One control surface for ARCANE, so the machine stays under your control.

    python3 TouchDesigner/tools/arcane_ctl.py status
    python3 TouchDesigner/tools/arcane_ctl.py start
    python3 TouchDesigner/tools/arcane_ctl.py stop
    python3 TouchDesigner/tools/arcane_ctl.py window open|close
    python3 TouchDesigner/tools/arcane_ctl.py camera on|off

`start` only opens the project if TouchDesigner is not already running.
`stop` asks TouchDesigner to quit, then falls back to SIGTERM/SIGKILL.
`camera off` also writes camera_on_start=0, so a later launch does not
silently grab the camera again; `camera on` writes 1.

The output window can always be closed with ESC (Window COMP
closeescape=1). This script's `window close` is the same action for when you
are not at the window.
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)                     # .../TouchDesigner
TOE = os.path.join(PROJECT, "ARCANE.toe")
PORT = 13316
sys.path.insert(0, os.path.join(PROJECT, "tests"))

TD_BINARY = "/Applications/TouchDesigner.app/Contents/MacOS/TouchDesigner"


def td_pid():
    out = subprocess.run(["pgrep", "-f", TD_BINARY], capture_output=True,
                         text=True)
    pids = [int(x) for x in out.stdout.split()]
    return pids[0] if pids else None


def port_open():
    import socket
    s = socket.socket()
    s.settimeout(0.4)
    try:
        s.connect(("127.0.0.1", PORT))
        return True
    except OSError:
        return False
    finally:
        s.close()


def bridge():
    from test_in_td import Bridge
    b = Bridge()
    b.start()
    return b


def call(code):
    b = bridge()
    return b.rpc("tools/call", {"name": "execute_code",
                                "arguments": {"code": code}})


def cmd_status(args):
    pid = td_pid()
    print("TouchDesigner pid:", pid or "not running")
    print("TDMCP port %d:" % PORT, "open" if port_open() else "closed")
    if not port_open():
        return 0
    code = """
import json
w = op("/ARCANE/OUTPUT/window")
c = op("/ARCANE/INPUT/webcam")
t = op("/ARCANE/SESSION/snapshot")
s = {str(t.row(i)[0]): str(t.row(i)[1]) for i in range(t.numRows)} if t else {}
out = {
 "window_open": bool(w.isOpen) if w else None,
 "camera_active": bool(c.par.active.eval()) if c else None,
 "state": s.get("state"),
 "object": s.get("object"),
}
open("/tmp/arcane_status.json", "w").write(json.dumps(out))
"""
    call(code)
    try:
        print(open("/tmp/arcane_status.json").read())
    except OSError:
        print("no status from TouchDesigner")
    return 0


def cmd_start(args):
    if td_pid():
        subprocess.run(["osascript", "-e",
                        'tell application "TouchDesigner" to activate'])
        print("TouchDesigner already running; activated.")
        return 0
    if not os.path.exists(TOE):
        print("missing project:", TOE)
        return 2
    subprocess.run(["open", "-a", "TouchDesigner", TOE])
    deadline = time.time() + 60
    while time.time() < deadline:
        if port_open():
            print("ARCANE opened; TDMCP is up.")
            return 0
        time.sleep(1)
    print("TouchDesigner opened but TDMCP did not come up within 60 s.")
    return 1


def cmd_stop(args):
    pid = td_pid()
    if not pid:
        print("TouchDesigner is not running.")
        return 0
    subprocess.run(["osascript", "-e",
                    'tell application "TouchDesigner" to quit'])
    for _ in range(20):
        if not td_pid():
            print("TouchDesigner quit cleanly.")
            return 0
        time.sleep(0.5)
    if args.force:
        os.kill(td_pid(), 15)
        time.sleep(2)
        if td_pid():
            os.kill(td_pid(), 9)
        print("TouchDesigner stopped with a signal.")
        return 0
    print("TouchDesigner is waiting (probably a save dialog). "
          "Run with --force to stop it.")
    return 1


def cmd_window(args):
    if args.action == "close":
        code = """
w = op("/ARCANE/OUTPUT/window")
if w is not None and w.isOpen:
    w.par.winclose.pulse()
st = op("/ARCANE/SESSION/window_state")
if st is not None:
    for i in range(st.numRows):
        if str(st.row(i)[0]).strip() == "auto_open":
            st[i, 1] = "0"
print("closed")
"""
    else:
        code = """
w = op("/ARCANE/OUTPUT/window")
st = op("/ARCANE/SESSION/window_state")
if st is not None:
    for i in range(st.numRows):
        if str(st.row(i)[0]).strip() == "auto_open":
            st[i, 1] = "1"
if w is not None:
    if not str(w.par.winop.eval() or "").strip():
        w.par.winop = "/ARCANE/OUTPUT/final"
    if not w.isOpen:
        w.par.winopen.pulse()
print("opened")
"""
    call(code)
    print("window", args.action)
    return 0


def cmd_camera(args):
    on = args.action == "on"
    code = """
import json
c = op("/ARCANE/INPUT/webcam")
cfg = op("/ARCANE/INPUT/config")
if c is not None:
    c.par.active = %s
if cfg is not None:
    for i in range(cfg.numRows):
        if str(cfg.row(i)[0]).strip().lower() == "camera_on_start":
            cfg[i, 1] = "%s"
try:
    import sys
    sys.path.insert(0, "__SCRIPTS_DIR__")
    import tracker_launcher as tl
    tl.stop() if not %s else tl.start()
except Exception as e:
    print("tracker:", e)
print("camera %s")
""" % ("True" if on else "False", "1" if on else "0",
       "True" if on else "False", "on" if on else "off")
    code = code.replace("__SCRIPTS_DIR__", os.path.join(PROJECT, "scripts"))
    call(code)
    print("camera", args.action)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status").set_defaults(func=cmd_status)

    p = sub.add_parser("start")
    p.set_defaults(func=cmd_start)

    p = sub.add_parser("stop")
    p.add_argument("--force", action="store_true")
    p.set_defaults(func=cmd_stop)

    p = sub.add_parser("window")
    p.add_argument("action", choices=("open", "close"))
    p.set_defaults(func=cmd_window)

    p = sub.add_parser("camera")
    p.add_argument("action", choices=("on", "off"))
    p.set_defaults(func=cmd_camera)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
