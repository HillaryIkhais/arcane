#!/usr/bin/env python3
"""Drive the ARCANE interaction arc inside a RUNNING TouchDesigner, and assert
what comes back. This is the in-TD test — the counterpart to
`test_runtime_driver.py`, which proves the same logic in plain CPython.

It needs TouchDesigner open with ARCANE.toe loaded (TDMCP listening on
127.0.0.1:13316). It uses the synthetic landmark source, so no camera and no
hand tracker are required.

    /opt/anaconda3/bin/python3 TouchDesigner/tests/test_in_td.py

Exit code 0 = every stage passed.
"""
import json
import os
import sys
import time
import urllib.request

URL = "http://127.0.0.1:13316/mcp"
AUTH = os.path.expanduser("~/.local/share/opencode/mcp-auth.json")
OUT = "/tmp/arcane_in_td.json"

# How long to let real frames tick after changing a pose. The FSM needs
# ~0.2 s of entry visual + gesture confirmation, so 1.5 s is generous.
WAIT = 1.5


# --- minimal MCP client (same protocol TDMCP serves) ----------------------
class Bridge:
    def __init__(self):
        with open(AUTH) as fh:
            token = json.load(fh)["tdmcp"]["tokens"]["accessToken"]
        self._token = token
        self._sid = None
        self._id = 0

    def _post(self, payload):
        req = urllib.request.Request(URL, data=json.dumps(payload).encode(),
                                     method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json, text/event-stream")
        req.add_header("Authorization", "Bearer " + self._token)
        if self._sid:
            req.add_header("Mcp-Session-Id", self._sid)
        with urllib.request.urlopen(req, timeout=180) as resp:
            sid = resp.headers.get("Mcp-Session-Id")
            if sid:
                self._sid = sid
            raw = resp.read().decode("utf-8", "replace")

        if raw.lstrip().startswith(("event:", "data:")):
            raw = "\n".join(l[5:].strip() for l in raw.splitlines()
                            if l.startswith("data:"))
        raw = raw.strip()
        if not raw:
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            dec, objs, i = json.JSONDecoder(), [], 0
            while i < len(raw):
                while i < len(raw) and raw[i] in " \r\n\t":
                    i += 1
                if i >= len(raw):
                    break
                try:
                    obj, i = dec.raw_decode(raw, i)
                except json.JSONDecodeError:
                    break
                objs.append(obj)
            return objs[-1] if objs else None

    def rpc(self, method, params=None, notify=False):
        self._id += 1
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        if not notify:
            payload["id"] = self._id
        resp = self._post(payload)
        if notify:
            return None
        if resp is None:
            raise RuntimeError("empty response to " + method)
        if "error" in resp:
            raise RuntimeError("%s -> %s" % (method, json.dumps(resp["error"])))
        return resp.get("result")

    def start(self):
        self.rpc("initialize", {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "arcane-in-td-test", "version": "1.0"},
        })
        self.rpc("notifications/initialized", {}, notify=True)

    def run(self, code):
        """Execute Python inside TD. Results come back via a file on disk,
        because execute_code output is truncated at 6000 chars."""
        if os.path.exists(OUT):
            os.remove(OUT)
        result = self.rpc("tools/call",
                          {"name": "execute_code", "arguments": {"code": code}})
        if not result:
            raise RuntimeError("no result from execute_code")
        text = "".join(c.get("text", "") for c in result.get("content", [])
                       if c.get("type") == "text")
        if '"success": false' in text or '"success":false' in text:
            raise RuntimeError("TD reported failure: " + text[:600])
        if not os.path.exists(OUT):
            raise RuntimeError("probe wrote no output: " + text[:400])
        with open(OUT) as fh:
            return json.load(fh)


# --- the code that runs inside TD ----------------------------------------
SET_POSE = """
import json
synth = op("/ARCANE/INPUT/synth")
values = {"enabled": %r, "primary": %r, "secondary": %r}
if synth is None:
    print("MISSING /ARCANE/INPUT/synth")
else:
    for i in range(synth.numRows):
        key = str(synth.row(i)[0]).strip().lower()
        if key in values:
            synth[i, 1] = values[key]
open(%r, "w").write(json.dumps({
    "synth": {str(synth.row(i)[0]): str(synth.row(i)[1])
              for i in range(synth.numRows) if synth.numCols >= 2}}))
"""

READ_STATE = """
import json
r = {}
arc = op("/ARCANE")

snap = arc.op("SESSION/snapshot")
r["snapshot"] = ({str(snap.row(i)[0]): str(snap.row(i)[1])
                  for i in range(snap.numRows)} if snap else {})

ev = arc.op("SESSION/events")
r["events"] = ([[str(c) for c in ev.row(i)] for i in range(ev.numRows)]
               if ev else [])

def flags(o):
    return [bool(o.render), bool(o.display)] if o else None
r["cube"] = flags(arc.op("SPATIAL/cube"))
r["cube_t"] = [round(float(arc.op("SPATIAL/cube").par.tx), 4),
               round(float(arc.op("SPATIAL/cube").par.ty), 4)]
r["models"] = {n: flags(arc.op("OBJECTS/%%s/model" %% n))
               for n in ("swan", "snoopy", "flowers", "dragon")}

# The window COMP must have an operator bound (`winop`), otherwise it opens
# as a black rectangle while the output TOP is perfectly live. That was the
# "black screen" bug: only `opviewer` was being set.
win = arc.op("OUTPUT/window")
r["window_winop"] = str(win.par.winop.eval()) if win else ""
r["window_open"] = bool(win.isOpen) if win else False

# Does the scene actually draw what the flags claim?
cube = arc.op("SPATIAL/cube")
energy = arc.op("PARTICLES/energy")
allsix = [o for o in [cube, energy] +
          [arc.op("OBJECTS/%%s/model" %% n)
           for n in ("swan", "snoopy", "flowers", "dragon")] if o is not None]
rd = root.create(td.renderTOP, "_t")
rd.par.resolutionw = 96
rd.par.resolutionh = 96
rd.par.camera = arc.op("RENDER/render_cam")
rd.par.lights = [arc.op("RENDER/key_light"), arc.op("RENDER/rim_light")]
rd.par.geometry = allsix
rd.par.bgcolora = 0
rd.cook(force=True)
px = rd.numpyArray()
r["scene_px"] = int((px[..., 3] > 0.01).sum())
rd.destroy()

errs = []
for o in arc.findChildren(maxDepth=20):
    try:
        e = o.errors()
        if e:
            errs.append(str(o.path) + ": " + str(e)[:160])
    except Exception:
        pass
r["n_errors"] = len(errs)
r["errors"] = errs[:6]

open(%r, "w").write(json.dumps(r))
"""


# Fail at import time, not three stages in, if a stray % survives in the
# embedded code — formatting only happens when a stage runs, which is the
# worst place to discover a typo.
SET_POSE % ("1", "none", "none", OUT)
READ_STATE % OUT

# SESSION/events is append-only, so a re-run would otherwise inherit the
# previous run's arc and the order assertion would compare against a stale
# log. Reset it (header only) before the first stage.
CLEAR_EVENTS = """
import json
table = op("/ARCANE/SESSION/events")
if table is None:
    open(%r, "w").write(json.dumps({"ok": False}))
else:
    table.clear()
    table.appendRow(["index", "kind", "detail"])
    open(%r, "w").write(json.dumps({"ok": True}))
"""
CLEAR_EVENTS % (OUT, OUT)


# --- assertions -----------------------------------------------------------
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
        print("Cannot reach TouchDesigner at %s" % URL)
        print("  %s" % exc)
        print("Open TouchDesigner/ARCANE.toe first (TDMCP must be Active).")
        return 2

    res = Result()
    snap = lambda s: s.get("snapshot", {})          # noqa: E731

    reset = bridge.run(CLEAR_EVENTS % (OUT, OUT))
    if not reset.get("ok"):
        print("Cannot reach /ARCANE/SESSION/events — is ARCANE.toe loaded?")
        return 2

    def stage(name, pose, wait, checks):
        bridge.run(SET_POSE % (pose[0], pose[1], pose[2], OUT))
        time.sleep(wait)
        state = bridge.run(READ_STATE % OUT)
        for label, fn in checks:
            ok, detail = fn(state)
            res.check(name, label, ok, detail)
        return state

    print("ARCANE in-TD test — synthetic landmarks, real frames\n")

    # Force a known state first: a previous run (or a manual probe) can leave
    # the session mid-dissolve, and then stage 1's "idle" would be reached by
    # a stale transition rather than by the pose under test.
    bridge.run(SET_POSE % ("1", "fist", "none", OUT))
    time.sleep(2.0)
    bridge.run(SET_POSE % ("1", "none", "none", OUT))
    time.sleep(0.6)

    s1 = stage("1 idle", ("1", "none", "none"), WAIT, [
        ("state is idle", lambda s: (snap(s).get("state") == "idle",
                                     snap(s).get("state"))),
        ("cube hidden", lambda s: (s.get("cube") == [False, False],
                                   str(s.get("cube")))),
        ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                str(s.get("scene_px")))),
        ("window bound to output", lambda s: (
            str(s.get("window_winop", "")).endswith("/OUTPUT/final"),
            str(s.get("window_winop")))),
    ])

    s2 = stage("2 summon", ("1", "point", "none"), WAIT, [
        ("state active", lambda s: (snap(s).get("state") == "active",
                                    snap(s).get("state"))),
        ("object is swan", lambda s: (snap(s).get("object") == "swan",
                                      str(snap(s).get("object")))),
        ("cube visible", lambda s: (s.get("cube") == [True, True],
                                    str(s.get("cube")))),
        ("exactly swan drawn", lambda s: (live_models(s) == ["swan"],
                                          str(live_models(s)))),
        ("scene draws pixels", lambda s: (s.get("scene_px", 0) > 0,
                                          str(s.get("scene_px")))),
        ("no cook errors", lambda s: (s.get("n_errors") == 0,
                                      str(s.get("errors")))),
    ])
    cube_t_active = s2.get("cube_t")

    s3 = stage("3 dissolve", ("1", "point", "open"), WAIT, [
        ("state dissolving", lambda s: (snap(s).get("state") == "dissolving",
                                        snap(s).get("state"))),
        ("cube still visible", lambda s: (s.get("cube") == [True, True],
                                          str(s.get("cube")))),
        ("no cook errors", lambda s: (s.get("n_errors") == 0,
                                      str(s.get("errors")))),
    ])

    s4 = stage("4 next object", ("1", "point", "fist"), WAIT, [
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

    s5 = stage("5 exit", ("1", "fist", "none"), WAIT, [
        ("back to idle", lambda s: (snap(s).get("state") == "idle",
                                    snap(s).get("state"))),
        ("cube hidden", lambda s: (s.get("cube") == [False, False],
                                   str(s.get("cube")))),
        ("no object drawn", lambda s: (live_models(s) == [],
                                       str(live_models(s)))),
        ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                str(s.get("scene_px")))),
    ])

    stage("6 absent", ("1", "none", "none"), WAIT, [
        ("stays idle", lambda s: (snap(s).get("state") == "idle",
                                  snap(s).get("state"))),
        ("0 pixels", lambda s: (s.get("scene_px") == 0,
                                str(s.get("scene_px")))),
    ])

    # cross-stage invariants
    res.check("invariants", "cube never relocated",
              s4.get("cube_t") == cube_t_active,
              "%s -> %s" % (cube_t_active, s4.get("cube_t")))
    res.check("invariants", "event order summon/dissolve/materialize/exit",
              event_kinds(s5) == ["summon", "dissolve", "materialize", "exit"],
              str(event_kinds(s5)))

    print("%-14s %-28s %-5s %s" % ("stage", "check", "", "detail"))
    for stage_name, label, verdict, detail in res.rows:
        mark = "ok" if verdict == "ok" else "FAIL"
        print("%-14s %-28s %-5s %s" % (stage_name, label, mark, detail))

    print("\n%d passed, %d failed" % (res.passed, len(res.failed)))
    if res.failed:
        for item in res.failed:
            print("  FAIL " + item)
        return 1
    print("ARCANE interaction loop verified inside TouchDesigner.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
