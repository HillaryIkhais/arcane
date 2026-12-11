"""ARCANE TouchDesigner network builder.

Runs INSIDE TouchDesigner (Python 3) — normally executed through TDMCP's
`execute_code` against the open project. It constructs the network skeleton
described in the build instruction §24:

    ARCANE/
    ├── INPUT     webcam + hand landmarks
    ├── GESTURE   primary activation / spatial / exit, secondary open / fist
    ├── SESSION   idle / activating / active / dissolving / materializing / exiting
    ├── OBJECTS   swan, snoopy, flowers, dragon (one visible at a time)
    ├── PARTICLES object-derived dissolve + materialize energy
    ├── SPATIAL   cube + hand-relative anchor (continuous, never re-centred)
    ├── RENDER    lighting, materials, bloom, compositing
    └── OUTPUT    webcam + ARCANE composite

Design rules enforced here (docs/reference_analysis.md):

  * The session state machine lives in arcane_fsm.py and is driven ONLY by
    gesture events. The per-frame callback calls `session.update(dt)` which
    advances interpolation — it never invents a state change.
  * Cube + first object are created by ONE event (primary_activation()).
  * The cube operator is created once and is never destroyed/re-created while
    the session lives; object changes only swap the OBJECTS layer's geometry.
  * Object placement reads `anchor` from object_calibration.json, which the
    primary-hand tracking loop writes. Nothing here re-centres.

Usage inside TD (via TDMCP):

    exec(open(r'<repo>/TouchDesigner/scripts/build_arcane.py').read())

Idempotent: re-running reuses an existing ARCANE base COMP instead of
duplicating it.
"""
import hashlib
import json
import os
import sys

# --- locate the repo relative to this file when possible --------------------
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import timing  # noqa: E402

CALIBRATION_PATH = os.path.join(os.path.dirname(HERE), "object_calibration.json")
FRAME_DRIVER_PATH = os.path.join(HERE, "frame_driver.py")
ASSETS_DIR = os.path.join(os.path.dirname(HERE), "assets")
ROOT_NAME = "ARCANE"
LOG = []

# TD reports some operator types by a short name ("gltfin", "geo", "render"),
# so an idempotent rebuild has to compare against those, not the class name.
TYPE_ALIASES = {
    "gltfinCOMP": "gltfin",
    "geometryCOMP": "geo",
    "renderTOP": "render",
    "compositeTOP": "composite",
    "bloomTOP": "bloom",
    "blurTOP": "blur",
    "levelTOP": "level",
    "glslTOP": "glsl",
    "cameraCOMP": "cam",
    "lightCOMP": "light",
    "nullTOP": "null",
    "baseCOMP": "base",
    "windowCOMP": "window",
    "flipTOP": "flip",
}


def ensure_typed(parent_op, op_type, name):
    """Create child `name` of `op_type`, replacing it if its TYPE changed.

    Upgrading the cube from a boxSOP/geometryCOMP to a glTF COMP (and adding
    per-object particle glTFs) is a type change, which `ensure_child` would
    silently skip while leaving the old operator in place.
    """
    want = TYPE_ALIASES.get(getattr(op_type, "__name__", str(op_type)),
                            getattr(op_type, "__name__", str(op_type)))
    existing = parent_op.op(name)
    if existing is not None and str(existing.type) != want:
        log("replace %s (%s -> %s)" % (existing.path, existing.type, want))
        existing.destroy()
        existing = None
    if existing is None:
        existing = parent_op.create(op_type, name)
        log("create %s" % existing.path)
    return existing


# Probe operators created while reverse-engineering this TD build (SOP/POP
# experiments, bloom/alignment/debug tests). They are not part of ARCANE and
# must never end up in ARCANE.toe: the delivered project is the installation,
# not the workbench that produced it.
_PROBE_PREFIXES = (
    "SQR", "SPR", "SIZE", "COPYT", "FRESH", "PTEST", "RANDC", "CLOUD",
    "MINPTS", "RTOP", "PROBE", "cloud_probe", "bloom_probe",
    "bloom_matrix", "bloom_t_", "bloom_fresh", "blur_probe", "level_probe",
    "scene_null", "scene_over_black", "scene_copy", "glsl_passthrough",
    "avail_", "t_comp", "t_add", "t_empty", "t_point", "addtest", "glow_gain",
    "box_test", "dot_test", "gltf_dots", "quad_test",
)


def _prune(comp, keep, label):
    """Destroy direct children of `comp` whose name is not in `keep`.

    Prefix-matching alone missed several probe ops because their names were
    lower-case or unrelated (`cloud`, `t_point`, `box_test`, `gltf_dots`).
    A whitelist per owned container is exact: every operator that should be
    in the delivered network is named here, so the .toe cannot accumulate
    dead workbench ops that throw cook errors.
    """
    if comp is None:
        return
    keep = set(keep)
    for child in list(comp.children):
        if str(child.name) not in keep:
            log("cleanup %s/%s" % (label, child.name))
            try:
                child.destroy()
            except Exception as exc:
                log("warn: could not destroy %s (%s)" % (child.path, exc))


def cleanup_probes(root):
    """Remove probe/debug operators so the .toe is only the installation."""
    if root is None:
        return
    sequence = tuple(timing.OBJECT_SEQUENCE)

    # Prefix pass first: catches probe names anywhere we do not whitelist.
    for comp in [root] + [root.op(n) for n in
                          ("RENDER", "PARTICLES", "SPATIAL", "SESSION",
                           "INPUT", "OUTPUT", "OBJECTS")] + \
                 [root.op("OBJECTS/%s" % n) for n in sequence]:
        if comp is None:
            continue
        for child in list(comp.children):
            leaf = str(child.name)
            if any(leaf.startswith(prefix) for prefix in _PROBE_PREFIXES):
                log("cleanup probe %s" % child.path)
                try:
                    child.destroy()
                except Exception as exc:
                    log("warn: could not destroy %s (%s)" % (child.path, exc))

    _prune(root, ("GESTURE", "INPUT", "OBJECTS", "OUTPUT", "PARTICLES",
                  "RENDER", "SESSION", "SPATIAL", "README"), "root")
    _prune(root.op("PARTICLES"),
           set(sequence) | {"emission", "counts", "dot_mat", "m_const",
                            "m_phong"} | {n + "_callbacks" for n in sequence},
           "PARTICLES")
    _prune(root.op("RENDER"),
           ("glow", "scene", "scrim", "glow_far", "glow_near", "key_light",
            "materials", "rim_light", "render_cam", "scrim_level",
            "scrim_shader", "glow_far_gain", "glow_near_gain",
            "transparent_bg"), "RENDER")
    _prune(root.op("SPATIAL"),
           ("cube", "anchor", "cube_config", "anchor_config",
            "cube_callbacks"), "SPATIAL")
    _prune(root.op("OUTPUT"), ("out", "final", "backdrop", "window"), "OUTPUT")
    _prune(root.op("SESSION"),
           ("frame", "events", "snapshot", "controller", "session_update",
            "session_update_callbacks", "startup"), "SESSION")
    _prune(root.op("INPUT"),
           ("webcam", "webcam_small", "hands", "meta", "synth"), "INPUT")
    for name in sequence:
        _prune(root.op("OBJECTS/%s" % name),
               ("model", "calibration", "model_callbacks"), name)


# Modules `frame_driver` drops from `sys.modules` and reimports every reload.
# Their contents are hashed into the DAT text so editing any one of them
# changes the text and therefore forces TouchDesigner to rebuild the module
# namespace. Without this, editing e.g. landmark_link.py while the project is
# open leaves the live DAT running the previous import indefinitely.
_TRACKED_MODULES = ("timing", "gesture_geometry", "arcane_fsm",
                    "synthetic_hands", "runtime_driver", "landmark_link",
                    "camera_bridge")


def _source_stamp():
    digest = hashlib.sha1()
    for name in ("frame_driver",) + _TRACKED_MODULES:
        path = os.path.join(HERE, name + ".py")
        digest.update(name.encode("utf-8") + b"\0")
        try:
            with open(path, "rb") as handle:
                digest.update(handle.read())
        except OSError:
            digest.update(b"<missing>")
        digest.update(b"\0")
    return digest.hexdigest()[:12]


def frame_driver_source():
    """Text for the SESSION/frame Execute DAT.

    `frame_driver.py` stays a readable file on disk; the build prepends the
    sys.path bootstrap so the saved .toe is self-contained and does not
    depend on the current working directory when it reopens. The source stamp
    makes any edit to the driver or a tracked module re-execute the DAT.
    """
    with open(FRAME_DRIVER_PATH, "r", encoding="utf-8") as handle:
        body = handle.read()
    bootstrap = (
        "# --- bootstrap: make the pure-Python ARCANE modules importable ---\n"
        "# source-stamp: %s\n"
        "import sys as _arc_sys\n"
        "if %r not in _arc_sys.path:\n"
        "    _arc_sys.path.insert(0, %r)\n\n" % (_source_stamp(), HERE, HERE)
    )
    return bootstrap + body


def startup_source():
    """Text for SESSION/startup: open the output window, start the tracker.

    The project is meant to be opened directly, not driven from a shell.
    TouchDesigner owns the camera (macOS allows one client) and publishes
    frames to the tracker through a shared-memory ring, so the child never
    opens the camera and the webcam background stays live. `onStart` also
    disables the synthetic table so the camera is the source; `onExit` stops
    the tracker so quitting the project releases it.
    """
    return (
        "# --- bootstrap: import the launcher from the project scripts ---\n"
        "import sys as _arc_sys\n"
        # The launcher is edited independently of the frame driver, so drop
        # any cached copy before importing: otherwise a rebuild keeps
        # launching the previous command line (this is how the tracker ended
        # up opening the camera again after the shared-memory change).
        "_arc_sys.modules.pop('tracker_launcher', None)\n"
        "_arc_sys.modules.pop('camera_bridge', None)\n"
        "if %r not in _arc_sys.path:\n"
        "    _arc_sys.path.insert(0, %r)\n"
        "import tracker_launcher as _tracker\n"
        "import camera_bridge as _camera\n\n"
        "def _camera_on_start():\n"
        "    cfg = op('/ARCANE/INPUT/config')\n"
        "    if cfg is None:\n"
        "        return False\n"
        "    for i in range(cfg.numRows):\n"
        "        row = cfg.row(i)\n"
        "        if len(row) >= 2 and str(row[0]).strip().lower() == 'camera_on_start':\n"
        "            return str(row[1]).strip().lower() not in ('0', 'false', 'off')\n"
        "    return False\n\n"
        "def onStart():\n"
        "    table = op('/ARCANE/INPUT/synth')\n"
        "    if table is not None:\n"
        "        for i in range(table.numRows):\n"
        "            key = str(table.row(i)[0]).strip().lower()\n"
        "            if key == 'enabled':\n"
        "                table[i, 1] = '0'\n"
        "            elif key in ('primary', 'secondary'):\n"
        "                table[i, 1] = 'none'\n"
        "    cam = op('/ARCANE/INPUT/webcam')\n"
        "    if not _camera_on_start():\n"
        "        _tracker.stop()\n"
        "        if cam is not None:\n"
        "            cam.par.active = False\n"
        "        print('ARCANE camera: off (camera_on_start=0)')\n"
        "        return\n"
        "    if cam is not None:\n"
        "        cam.par.active = True\n"
        "    pid, note = _tracker.start()\n"
        "    print('ARCANE tracker:', pid, note)\n\n"
        "def onExit():\n"
        "    _tracker.stop()\n"
        % (HERE, HERE)
    )


def log(message):
    text = str(message)
    LOG.append(text)
    print("[ARCANE] " + text)


def load_calibration():
    with open(CALIBRATION_PATH, "r") as handle:
        return json.load(handle)


def ensure_child(parent_op, op_type, name, **par_args):
    """Create child `name` of `op_type`, or reuse it if it already exists."""
    existing = parent_op.op(name)
    if existing is not None:
        log("reuse %s" % existing.path)
        return existing
    created = parent_op.create(op_type, name)
    for key, value in par_args.items():
        try:
            setattr(created.par, key, value)
        except Exception as exc:           # parameter name differs by build
            log("warn: could not set %s on %s (%s)" % (key, created.path, exc))
    log("create %s" % created.path)
    return created


def ensure_rows(table, rows, force=False):
    """Write `rows` into a Table DAT unless its schema header is already there.

    A freshly created tableDAT in TD 2025.33230 arrives as ONE BLANK CELL
    (numRows == 1, numCols == 1), so the obvious `if table.numRows == 0`
    guard never fires and the header is never written. That shipped `hands`,
    `meta`, `synth` and `events` headerless, which is why `INPUT/synth`
    could not be configured at all. Testing the header CELL instead makes the
    build idempotent without wiping a table a tracker has already filled.

    `force=True` rewrites the body even when the header matches. Calibration
    and cube config are *build outputs*, so a regeneration must overwrite
    them; leaving them stale silently kept the old scale (0.78 vs 0.40) and
    the old cube edge (1.0 vs 0.70), which is exactly what made the summon
    fill the frame.
    """
    want = str(rows[0][0]).strip().lower()
    have = ""
    if table.numRows > 0 and table.numCols > 0:
        have = str(table[0, 0]).strip().lower()
    if have == want and not force:
        return False
    table.clear()
    for row in rows:
        table.appendRow(row)
    return True


def build_root(project):
    """Top-level ARCANE base COMP inside /project1 (or the given container)."""
    root = project.op(ROOT_NAME)
    if root is not None:
        log("root exists at %s" % root.path)
        return root
    root = project.create(baseCOMP, ROOT_NAME)
    root.nodeX = 0
    root.nodeY = 0
    log("created root %s" % root.path)
    return root


def build_layers(root):
    """The eight named layer containers from the build instruction §24."""
    specs = [
        ("INPUT", "webcam + hand landmarks"),
        ("GESTURE", "primary activation/spatial/exit, secondary open/fist"),
        ("SESSION", "fsm driving idle..exiting"),
        ("OBJECTS", "swan, snoopy, flowers, dragon"),
        ("PARTICLES", "object-derived dissolve + materialize energy"),
        ("SPATIAL", "cube + continuous hand-relative anchor"),
        ("RENDER", "lighting, materials, bloom, compositing"),
        ("OUTPUT", "webcam + ARCANE composite"),
    ]
    layers = {}
    for index, (name, _desc) in enumerate(specs):
        comp = ensure_child(root, baseCOMP, name)
        comp.nodeX = (index % 4) * 300
        comp.nodeY = -(index // 4) * 300
        layers[name] = comp
    return layers


def build_input(layers, project):
    """Webcam In TOP + the hand-landmark source.

    The landmark source is a Table DAT (`hands`) with one row per detected
    hand: role, pose, confidence, 21 landmark triples. It is filled by the
    tracking loop (MediaPipe runs outside TD or via a Script CHOP); keeping it
    a DAT means the gesture layer never serializes hand data per frame.
    """
    input_comp = layers["INPUT"]

    camera = ensure_child(input_comp, videodeviceinTOP, "webcam")
    try:
        camera.par.resolutionw = CAMERA_W
        camera.par.resolutionh = CAMERA_H
    except Exception:
        pass
    # Sensor exposure, not a shader lift. These are ordinary parameters, so
    # they can be authored with the device switched off and take effect the
    # next time it is enabled. exposure 10/100 in a dim room is what forced
    # the old 2.6x shader gain; start near mid-range and let the driver trim.
    for par, value in (("exposure", 45.0), ("maxexposure", 100.0),
                       ("analoggain", 0.6), ("digitalgain", 0.0),
                       ("maxgain", 1.0)):
        try:
            setattr(camera.par, par, value)
        except Exception:
            pass

    # The tracker reads this smaller copy through shared memory. TD is the
    # only camera client; a second process opening the FaceTime camera
    # leaves one of the two with a black feed.
    small = ensure_typed(input_comp, fitTOP, "webcam_small")
    try:
        small.setInputs([camera])
        small.par.outputresolution = "custom"
        small.par.resolutionw = 640
        small.par.resolutionh = 360
        # The first numpyArray() after a rebuild can otherwise return the
        # input resolution (CAMERA_W x CAMERA_H) until the TOP has cooked once, which
        # makes every shared-memory publish fail its size check.
        small.cook(force=True)
    except Exception as exc:
        log("warn: could not configure INPUT/webcam_small (%s)" % exc)

    # Mirror the displayed feed. The camera is unmirrored (the tracker needs
    # the raw frame and flips it internally), but people expect to see
    # themselves the way a mirror shows them, and — more importantly — the
    # tracker reports coordinates in the flipped frame. Mirroring the display
    # is what makes the cube follow the hand that is actually on that side of
    # the screen instead of the opposite one.
    mirror = ensure_typed(input_comp, flipTOP, "webcam_mirror")
    try:
        mirror.setInputs([camera])
        mirror.par.flipx = True
    except Exception as exc:
        log("warn: could not configure INPUT/webcam_mirror (%s)" % exc)

    # Display-only exposure. The camera already exposes the room correctly in
    # normal light; a fixed lift made skin tones flat and washed out. Keep the
    # node neutral and leave the image alone unless it is genuinely dark.
    lift = ensure_typed(input_comp, levelTOP, "webcam_lift")
    try:
        lift.setInputs([mirror])
        # Fully neutral. The muddy yellow image was this node, not the
        # sensor: brightness 2.4-2.6 on a frame whose mean is 0.079 turns room
        # haze and sensor noise into brown fog, and gamma 0.82 lifts the same
        # fog back over the skin. Nothing here may amplify the image — the
        # exposure belongs to the sensor (below) and to _auto_exposure().
        lift.par.brightness1 = 1.0
        lift.par.gamma1 = 1.0
        for par, value in (("contrast", 1.0), ("saturation", 1.0)):
            try:
                setattr(lift.par, par, value)
            except Exception:
                pass
        lift.par.clamp = True
    except Exception as exc:
        log("warn: could not configure INPUT/webcam_lift (%s)" % exc)

    # --- camera liveness gate ---------------------------------------------
    # A Video Device In TOP does not clear when its device stops: it keeps the
    # last frame forever. That frozen frame is the "ghost" that stayed behind
    # the cube after the camera was switched off. The gate passes the live
    # camera only while the frame is actually changing (checked in
    # frame_driver), and otherwise shows clean black.
    black = ensure_child(input_comp, constantTOP, "webcam_black")
    black.par.colorr = 0
    black.par.colorg = 0
    black.par.colorb = 0
    black.par.alpha = 1
    # A 256x256 fill silently dragged the whole composite chain down with it:
    # `backdrop` takes its size from this input, `cloud_over` from `backdrop`,
    # so the dissolve was rendered at CAMERA_W and upscaled from 256. That is what
    # made the smoke look blocky and washed out.
    black.par.outputresolution = "custom"
    black.par.resolutionw = CAMERA_W
    black.par.resolutionh = CAMERA_H
    probe = ensure_typed(input_comp, fitTOP, "webcam_probe")
    probe.setInputs([camera])
    probe.par.outputresolution = "custom"
    probe.par.resolutionw = 48
    probe.par.resolutionh = 27
    gate = ensure_typed(input_comp, switchTOP, "webcam_gate")
    gate.setInputs([lift, black])
    gate.par.index = 0

    hands = ensure_child(input_comp, tableDAT, "hands")
    header = ["role", "pose", "confidence", "frame"]
    for i in range(21):
        header += ["lm%d_x" % i, "lm%d_y" % i, "lm%d_z" % i]
    ensure_rows(hands, [header])

    # Startup policy. camera_on_start = 0 opens the project with the camera
    # released (and no output window), so the machine stays under the user's
    # control; arcane_ctl.py flips it.
    ensure_rows(ensure_child(input_comp, tableDAT, "config"),
                [["key", "value"], ["camera_on_start", "0"]])

    ensure_rows(ensure_child(input_comp, tableDAT, "meta"), [
        ["key", "value"],
        ["fps", "30"],
        ["source", "mediapipe_hand_landmarker"],
    ])

    # Synthetic source: lets the whole interaction loop run with no camera
    # and no tracker installed. `enabled=1` makes SESSION/frame emit scripted
    # 30 FPS landmark rows from `primary` / `secondary` pose names instead of
    # reading `hands`. Set it back to 0 to hand the loop to a real tracker.
    ensure_rows(ensure_child(input_comp, tableDAT, "synth"), [
        ["key", "value"],
        ["enabled", "0"],
        ["primary", "none"],
        ["secondary", "none"],
    ])
    return camera, hands


def build_gesture(layers):
    """Gesture classification: PoseGate per hand + role assignment.

    Roles (spec §44): viewer-left hand = primary (activation + spatial + exit),
    viewer-right hand = secondary (open dissolve / fist next). A secondary
    fist can never reach the exit path — exit is only fed by the primary hand.
    """
    gesture_comp = layers["GESTURE"]

    # One per-frame entry point only: SESSION/frame drives the whole loop.
    # The original chopexec stub had no CHOP source (`chop = ""`) and never
    # fired, so it is removed rather than left as dead weight in the network.
    dead = gesture_comp.op("frame_hook")
    if dead is not None:
        dead.destroy()
        log("removed GESTURE/frame_hook (superseded by SESSION/frame)")

    classify = ensure_child(gesture_comp, textDAT, "classify")
    classify.text = (
        "# Runs each frame with the `hands` table + gesture_geometry.\n"
        "# Raw pose -> PoseGate (2 frames, 67-133 ms) -> one-shot edges.\n"
        "# Executed by runtime_driver.RuntimeDriver (see SESSION/frame).\n"
        "from gesture_geometry import PoseGate, analyze_hand, classify_gesture\n"
        "PRIMARY_ROLE = 'left'\n"
        "SECONDARY_ROLE = 'right'\n"
    )

    gates = ensure_child(gesture_comp, textDAT, "gates")
    gates.text = json.dumps({
        "primary": {"confirm_frames": timing.ACTIVATION_CONFIRM_FRAMES,
                    "exit_frames": timing.EXIT_CONFIRM_FRAMES},
        "secondary": {"confirm_frames": timing.GESTURE_CONFIRM_FRAMES},
        "rearm_frames": timing.REARM_FRAMES,
    }, indent=2)
    return classify


# Callbacks for the `session_update` script CHOP: pure observability. Every
# value is read from the SESSION/snapshot table that SESSION/frame wrote on
# the same frame, so this DAT cannot introduce or delay an interaction state.
SESSION_CALLBACKS = '''"""Publish SESSION/snapshot as CHOP channels (observability only)."""

SNAPSHOT = "/ARCANE/SESSION/snapshot"
STATES = ("idle", "activating", "active", "dissolving", "materializing",
          "exiting")
CHANNELS = ("cube_visible", "cube_progress", "solid", "cloud",
            "anchor_x", "anchor_y", "anchor_present",
            "primary_present", "secondary_present")


def _data():
    table = op(SNAPSHOT)
    out = {}
    if table is None:
        return out
    for i in range(table.numRows):
        row = [str(cell) for cell in table.row(i)]
        if len(row) >= 2 and row[0].strip().lower() != "key":
            out[row[0].strip()] = row[1]
    return out


def _num(data, key):
    try:
        return float(data.get(key, 0.0))
    except (TypeError, ValueError):
        return 0.0


def onCook(scriptOp):
    scriptOp.clear()
    data = _data()
    state = data.get("state", "idle")
    scriptOp.appendChan("state")[0] = (
        STATES.index(state) if state in STATES else 0)
    for key in CHANNELS:
        scriptOp.appendChan(key)[0] = _num(data, key)
    return
'''


def build_session(layers):
    """Session layer: the per-frame driver, the FSM snapshot, its events.

    `SESSION/frame` is the single per-frame entry point. Each frame it reads
    the landmark source, steps `RuntimeDriver` (which owns the ArcaneSession),
    applies the resulting render flags, and publishes `SESSION/snapshot` plus
    new `SESSION/events` rows. It contains no interaction rules itself — every
    state change comes from a confirmed pose edge.

    `session_update` only republishes that snapshot as CHOP channels.
    """
    session_comp = layers["SESSION"]

    script = ensure_child(session_comp, scriptCHOP, "session_update")
    controller = ensure_child(session_comp, textDAT, "controller")
    controller.text = (
        "# ArcaneSession is owned by SESSION/frame (see runtime_driver.py).\n"
        "# Gesture events, fired on PoseGate edges only:\n"
        "#   session.primary_activation()   -> cube + swan, one event\n"
        "#   session.secondary_open()       -> dissolve (ACTIVE only)\n"
        "#   session.secondary_fist()       -> next object (DISSOLVING only)\n"
        "#   session.primary_exit(frames)   -> coordinated shutdown\n"
        "#   session.update(dt)             -> interpolation ONLY\n"
        "# No timer ever decides interaction state.\n"
    )

    ensure_rows(ensure_child(session_comp, tableDAT, "events"),
                [["index", "kind", "detail"]])
    ensure_rows(ensure_child(session_comp, tableDAT, "snapshot"),
                [["key", "value"]])
    # Window lifecycle flags. `auto_open` lets the driver open the output once
    # the camera is live; the moment the viewer closes that window it is set
    # to 0 and never reopened. Deliberately NOT force-written on rebuild, so a
    # user close survives every rebuild.
    ensure_rows(ensure_child(session_comp, tableDAT, "window_state"),
                [["key", "value"], ["auto_open", "1"], ["opened_once", "0"]])

    # --- the per-frame entry point ----------------------------------------
    # TouchDesigner keeps a compiled module per Execute DAT and its hot-reload
    # wrapper can stay poisoned after one failed import: the DAT then keeps
    # running the PREVIOUS code while errors() reports ModuleNotFoundError.
    # Reassigning .text does not clear it (verified by toggling Active). The
    # only reliable path is to recreate the DAT when its source changes, so a
    # rebuild is guaranteed to run the code that was actually built.
    want = frame_driver_source()
    frame = session_comp.op("frame")
    if frame is not None and frame.text != want:
        old = frame
        frame = None
        old.name = "frame_old"
        old.destroy()
    frame = ensure_child(session_comp, executeDAT, "frame")
    frame.text = want
    try:
        frame.par.active = True
        frame.par.framestart = True     # fires before the frame cooks
    except Exception as exc:
        log("warn: could not enable SESSION/frame callbacks (%s)" % exc)

    callbacks = session_comp.op("session_update_callbacks")
    if callbacks is None:
        callbacks = ensure_child(session_comp, textDAT, "session_update_callbacks")
        try:
            script.par.callbacks = callbacks
        except Exception as exc:
            log("warn: could not wire session_update callbacks (%s)" % exc)
    callbacks.text = SESSION_CALLBACKS

    # --- project start/exit: camera + visible output ----------------------
    want = startup_source()
    startup = session_comp.op("startup")
    if startup is not None and startup.text != want:
        old = startup
        startup = None
        old.name = "startup_old"
        old.destroy()
    startup = ensure_child(session_comp, executeDAT, "startup")
    startup.text = want
    try:
        startup.par.active = True
        startup.par.start = True
        startup.par.exit = True
    except Exception as exc:
        log("warn: could not enable SESSION/startup callbacks (%s)" % exc)

    return script


def build_objects(layers, calibration):
    """OBJECTS layer: four geometry containers, exactly one contributing.

    The incoming object's geometry swap is performed at materialize start,
    hidden behind the particle cloud, so nothing teleports to screen centre:
    the anchor lives in SPATIAL and every object reads it.
    """
    objects_comp = layers["OBJECTS"]
    container = {}
    # The particle cloud is sampled from the model in the same coordinates,
    # but the model's origin is not its centre (the bouquet's origin is its
    # stem base, the dragon's is its feet). Scaling the cloud about the origin
    # therefore blooms it upward instead of outward, which is why the dissolve
    # read as smoke rising out of the object's head. The bbox centre is baked
    # into the calibration table so the frame driver can scale about it.
    try:
        with open(os.path.join(ASSETS_DIR, "manifest.json")) as _fh:
            _manifest = json.load(_fh).get("objects", {})
    except Exception:
        _manifest = {}
    for name in calibration["sequence"]:
        spec = calibration["objects"][name]
        comp = ensure_child(objects_comp, baseCOMP, name)
        # display/render are OP flags, not parameters (verified in TD 2025.33230)
        comp.display = False            # only the active object displays
        comp.render = False
        info = ensure_child(comp, tableDAT, "calibration")
        rows = [["key", "value"]]
        for key in ("baseScale", "attachmentPoint", "autoRotateDegPerSec"):
            rows.append([key, str(spec[key])])
        rows.append(["positionOffset", json.dumps(spec["positionOffset"])])
        rows.append(["rotationOffsetDeg", json.dumps(spec["rotationOffsetDeg"])])
        rows.append(["scaleRange", json.dumps(spec["scaleRange"])])
        centre = (_manifest.get(name) or {}).get("centre")
        if centre:
            rows.append(["bboxCentre",
                         json.dumps([round(float(v), 6) for v in centre])])
        ensure_rows(info, rows, force=True)
        container[name] = comp
    return container


def build_particles(layers, calibration):
    """PARTICLES layer: object-derived cloud, concentrated, never explosive.

    One glTF per object. Each glTF is generated by tools/build_assets.py from
    the SAME .glb the model is loaded from, sampled over its surface in the
    same node-world coordinates — so the cloud is literally the object's own
    surface, and it inherits the object's calibration transform below.

    Emission is driven by the snapshot channel `cloud`: 0 -> 1 as the object
    dissolves, held while the session idles in CLOUD, 1 -> 0 as the incoming
    object materialises (the overlap).
    """
    particles_comp = layers["PARTICLES"]
    cfg = calibration["particles"]

    # The old placeholder was a geometryCOMP containing a default torus; it
    # rendered a full-frame quad in this build and is superseded by glTF.
    legacy = particles_comp.op("energy")
    if legacy is not None and str(legacy.type) == "geo":
        legacy.destroy()
        log("remove legacy PARTICLES/energy")

    clouds = {}
    for name in calibration["sequence"]:
        asset = os.path.join(ASSETS_DIR, "particles", name + ".gltf")
        # Rebuild the COMP, not just its `file` parameter: TouchDesigner
        # caches a glTF by path, so a regenerated asset with the same name
        # would otherwise never be reloaded and the dissolve would keep the
        # old geometry (or none, after an asset rename).
        existing = particles_comp.op(name)
        if existing is not None:
            existing.destroy()
        cloud = ensure_typed(particles_comp, gltfinCOMP, name)
        if os.path.exists(asset):
            cloud.par.file = asset
            cloud.cook(force=True)
        else:
            log("warn: missing particle asset %s" % asset)
        cloud.render = False
        cloud.display = False
        clouds[name] = cloud

    ensure_child(particles_comp, textDAT, "emission").text = (
        "# Source points = the active object's own surface samples.\n"
        "# assets/particles/<name>.gltf is generated from the same .glb the\n"
        "# model loads from, in the same coordinates, so cloud and object\n"
        "# align without manual matching.\n"
        "# Spread capped at maxSpreadMultiplier=%s so the cloud stays inside\n"
        "# the cube volume (reference: cloud never covers the face).\n" % cfg["maxSpreadMultiplier"]
    )
    ensure_child(particles_comp, textDAT, "counts").text = json.dumps(
        {k: cfg[k] for k in ("count", "countIfPerfDrops", "dissolveS",
                             "cloudLingerS", "materializeS", "overlapS", "bloom")},
        indent=2)
    return clouds


def build_spatial(layers, calibration):
    """SPATIAL layer: the cube (once) + the continuous anchor.

    The cube operator is created a single time at activation and is only
    hidden by the session's exit curve. Nothing in the object-change path
    touches it — that is what makes it read as a persistent spatial frame.
    """
    spatial_comp = layers["SPATIAL"]
    cube_cfg = calibration["cube"]
    anchor_cfg = calibration["anchor"]

    cube = ensure_typed(spatial_comp, gltfinCOMP, "cube")
    cfg_rows = [["key", "value"]]
    for key in ("edgeLength", "lineWidthPx", "color", "opacity", "glow",
                "entryS", "exitS", "followLag", "rotationDeg"):
        cfg_rows.append([key, str(cube_cfg[key])])
    ensure_rows(ensure_child(spatial_comp, tableDAT, "cube_config"), cfg_rows,
                force=True)

    # Documented anchor contract. The runtime writes the applied offset into
    # this table each frame (see frame_driver._apply_anchor), so the values
    # are live rather than a note about what should be happening.
    ensure_rows(ensure_child(spatial_comp, tableDAT, "anchor"), [
        ["key", "value"],
        ["x", "0"], ["y", "0"], ["z", "0"],
        ["rotX", "0"], ["rotY", "0"], ["rotZ", "0"],
        ["scale", "1"],
        ["written_by", "primary_hand_tracking_loop"],
    ])
    ensure_child(spatial_comp, textDAT, "anchor_config").text = json.dumps(
        anchor_cfg, indent=2)
    return cube


def build_render(layers, calibration):
    """RENDER layer: lights + a two-scale blur glow over a TRANSPARENT background.

    The alpha fix from the web build is preserved by construction: the render
    chain composites ARCANE over the webcam TOP in OUTPUT, and no operator in
    RENDER clears to opaque black.

    Lighting was measured, not guessed: at the default dimmer 1.0 the glTF
    PBR materials read almost black (mean lit luminance 0.17). A key/fill/rim
    rig at dimmer 4/2 lifts the same surface to ~0.78 mean without clipping,
    which is the level the reference installation shows.

    Glow uses `blurTOP`, not `bloomTOP`. In this build bloomTOP returns pure
    black for a renderTOP input (verified: fresh op, opaque and transparent
    backgrounds, every parameter combination), while blurTOP spreads the same
    input correctly. Two radii give the reference's tight edge glow plus a
    wide halo.
    """
    render_comp = layers["RENDER"]

    cam = ensure_child(render_comp, cameraCOMP, "render_cam")
    cam.par.tx, cam.par.ty, cam.par.tz = 0.0, 0.0, 2.5
    cam.par.rx = cam.par.ry = cam.par.rz = 0.0
    cam.par.fov = 55.0
    # A 0.1..1000 frustum leaves too little depth precision at the
    # object's 2.5 unit distance, which z-fought the swan's overlapping
    # feather meshes into stripes. The scene is 3 units deep, so a
    # tight 0.4..12 frustum is both sufficient and far more precise.
    cam.par.near = 1.0
    cam.par.far = 8.0
    # The reference cube is a real box: its near face is distinctly larger than
    # its far face (the frame is foreshortened), and the two are offset. Pure
    # orthography makes both faces identical and the box reads as two nested
    # rectangles, so this is a long-lens perspective instead: fov 28 at 2.3
    # units gives a 1.33x near/far ratio. The lens is wide (55 deg, the
    # reference was shot on a phone) so the cube stays small in frame with the
    # person behind it: visible width 2.6 units, so a 0.7 edge is ~27% of width.
    try:
        cam.par.projection = "perspective"
        cam.par.fov = 55.0
    except Exception as exc:
        log("warn: could not set perspective camera (%s)" % exc)

    key = ensure_child(render_comp, lightCOMP, "key_light")
    key.par.lighttype = "point"
    key.par.tx, key.par.ty, key.par.tz = -1.6, 1.6, 2.2
    key.par.dimmer = 3.0
    for par, value in (("wcolorr", 1.0), ("wcolorg", 1.0), ("wcolorb", 1.0)):
        try:
            setattr(key.par, par, value)
        except Exception:
            pass

    rim = ensure_child(render_comp, lightCOMP, "rim_light")
    rim.par.lighttype = "point"
    rim.par.tx, rim.par.ty, rim.par.tz = 1.8, 1.0, 1.4
    rim.par.dimmer = 1.6
    for par, value in (("wcolorr", 1.0), ("wcolorg", 1.0), ("wcolorb", 1.0)):
        try:
            setattr(rim.par, par, value)
        except Exception:
            pass

    # Frontal fill. Key + rim alone leave the camera-facing side of the swan
    # at mid grey, which is the "clay" look. A soft neutral fill in front of
    # the object is what makes a white object read white without touching its
    # albedo or adding coloured light.
    fill = ensure_child(render_comp, lightCOMP, "fill_light")
    fill.par.lighttype = "point"
    fill.par.tx, fill.par.ty, fill.par.tz = 0.2, 0.3, 3.0
    fill.par.dimmer = 1.1
    for par, value in (("wcolorr", 1.0), ("wcolorg", 1.0), ("wcolorb", 1.0)):
        try:
            setattr(fill.par, par, value)
        except Exception:
            pass

    # Constant TOP color is split into colorr/g/b + alpha (no .par.color)
    bg = ensure_child(render_comp, constantTOP, "transparent_bg")
    bg.par.colorr = 0
    bg.par.colorg = 0
    bg.par.colorb = 0
    bg.par.alpha = 0

    # Retire the bloomTOP: it is inert for renderTOP input in this build.
    legacy_bloom = render_comp.op("bloom")
    if legacy_bloom is not None:
        legacy_bloom.destroy()
        log("remove inert RENDER/bloom")

    near = ensure_typed(render_comp, blurTOP, "glow_near")
    near.par.type = "catmull"
    near.par.size = 7
    near.par.npasses = 3

    far = ensure_typed(render_comp, blurTOP, "glow_far")
    far.par.type = "catmull"
    far.par.size = 44
    far.par.npasses = 3

    # The blurs are ADDED on top of the crisp scene, so their gains have to be
    # low or the whole object clips to a featureless white silhouette (the
    # first attempt used a 3.5 far gain and erased the swan's shading). These
    # values were tuned against a live summon AND the unlit flower bouquet:
    # the lit swan/dragon keep their shading and the unlit (KHR_materials_unlit)
    # roses keep their pink petal detail instead of burning to a white sun.
    near_gain = ensure_typed(render_comp, levelTOP, "glow_near_gain")
    near_gain.par.brightness1 = 0.055
    near_gain.par.clamp = False

    far_gain = ensure_typed(render_comp, levelTOP, "glow_far_gain")
    far_gain.par.brightness1 = 0.19
    far_gain.par.clamp = False

    # Radial dark scrim behind ARCANE. The reference has a near-black field;
    # a webcam can be a bright wall, and additive glow is invisible against
    # beige. A base dim (0.32) plus a stronger edge falloff keeps the person
    # clearly visible in the centre while giving the glow a dark field.
    #
    # NOTE: smoothstep(edge0, edge1, x) is only defined for edge0 < edge1;
    # the earlier reversed form (1.25, 0.12) produced near-zero alpha and the
    # scrim did effectively nothing. Keep the edges ascending.
    shader = ensure_child(render_comp, textDAT, "scrim_shader")
    shader.text = (
        "out vec4 fragColor;\n"
        "void main() {\n"
        "  vec2 p = vUV.st * 2.0 - 1.0;\n"
        "  p.x *= 1.7777778;\n"
        "  float r = length(p);\n"
        "  float a = 0.04 + smoothstep(0.10, 1.20, r) * 0.16;\n"
        "  fragColor = TDOutputSwizzle(vec4(0.0, 0.0, 0.0, a));\n"
        "}\n"
    )
    scrim = ensure_typed(render_comp, glslTOP, "scrim")
    scrim.par.pixeldat = shader
    scrim.par.outputresolution = "custom"
    scrim.par.resolutionw = CAMERA_W
    scrim.par.resolutionh = CAMERA_H

    scrim_level = ensure_typed(render_comp, levelTOP, "scrim_level")
    scrim_level.par.opacity = 0.0

    # The particle cloud gets its own render pass. Kept in the same crisp
    # scene it reads as TV static: thousands of hard 2 px emissive squares.
    # The reference dissolve is a soft tongue of smoke, so the cloud is
    # rendered alone and diffused before being added under the solid object.
    cloud_pass = ensure_child(render_comp, renderTOP, "cloud_pass")
    cloud_blur = ensure_typed(render_comp, blurTOP, "cloud_blur")
    cloud_blur.par.type = "catmull"
    # Enough diffusion to merge the shards into a body of smoke, but not so
    # much that the object's own shape and its filaments are lost.
    cloud_blur.par.size = 9
    cloud_blur.par.npasses = 2
    cloud_gain = ensure_typed(render_comp, levelTOP, "cloud_gain")
    cloud_gain.par.brightness1 = 1.45
    cloud_gain.par.clamp = True

    # Colour + premultiply for the cloud.
    #
    # TouchDesigner's glTF import does not apply COLOR_0 RGB to these sprites
    # (it substitutes white) while it *does* use COLOR_0 alpha, which is the
    # only reason the puffs are soft. So the render comes out white at low
    # alpha, and compositing that with `over` (which expects premultiplied
    # input) painted a white veil over the scene — the pale/grey smoke.
    #
    # This pass restores both properties: it tints the white cloud with the
    # active object's palette colour and premultiplies by coverage, so the
    # smoke is object-coloured and translucent instead of a white sheet.
    tint_shader = ensure_child(render_comp, textDAT, "cloud_tint_shader")
    tint_shader.text = (
        "uniform vec3 uTint;\n"
        "uniform vec4 uParams;   // x = gain\n"
        "out vec4 fragColor;\n"
        "void main() {\n"
        "  vec4 c = texture(sTD2DInputs[0], vUV.st);\n"
        "  float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));\n"
        "  float a = c.a;\n"
        "  fragColor = TDOutputSwizzle(vec4(uTint * lum * uParams.x * a, a));\n"
        "}\n"
    )
    cloud_tint = ensure_typed(render_comp, glslTOP, "cloud_tint")
    cloud_tint.par.pixeldat = tint_shader
    cloud_tint.par.outputresolution = "custom"
    cloud_tint.par.resolutionw = CAMERA_W
    cloud_tint.par.resolutionh = CAMERA_H
    cloud_tint.par.vec0name = "uTint"
    cloud_tint.par.vec0valuex = 1.0
    cloud_tint.par.vec0valuey = 1.0
    cloud_tint.par.vec0valuez = 1.0
    cloud_tint.par.vec1name = "uParams"
    cloud_tint.par.vec1valuex = 2.3

    # --- object-shaped dissolve -------------------------------------------
    # The reference does not fade a generic fog ball in and out: the object
    # itself breaks up, so the cloud is the object's own silhouette. The mask
    # pass renders ONLY the active object (white on transparent), is scaled and
    # blurred by the dissolve curve, and multiplies the raymarch volume. At
    # cloud=0 the mask is empty and the smoke is invisible; as the object
    # dissolves the mask swells and softens, so the smoke starts inside the
    # object's shape and billows out of it.
    mask_pass = ensure_child(render_comp, renderTOP, "mask_pass")
    # One reusable model COMP for the mask. It always sits at the object's full
    # baseScale, so the silhouette does not shrink with the solid form while the
    # object fragments.
    mask_model = ensure_typed(render_comp, gltfinCOMP, "mask_model")
    mask_model.render = True
    mask_model.display = False
    mask_mono = ensure_typed(render_comp, monochromeTOP, "mask_mono")
    mask_level = ensure_typed(render_comp, levelTOP, "mask_level")
    mask_level.par.brightness1 = 8.0
    mask_level.par.clamp = True
    mask_scale = ensure_typed(render_comp, transformTOP, "mask_scale")
    mask_blur = ensure_typed(render_comp, blurTOP, "mask_blur")
    mask_blur.par.type = "catmull"
    mask_blur.par.size = 6
    mask_blur.par.npasses = 2
    mask_gain = ensure_typed(render_comp, levelTOP, "mask_gain")
    mask_gain.par.opacity = 0.0
    smoke_masked = ensure_child(render_comp, compositeTOP, "smoke_masked")
    smoke_masked.par.operand = "multiply"

    # Volumetric dissolve. The point-sprite cloud was a puff of soft dots, not
    # the reference's torn sheets of smoke. This is a raymarched procedural
    # volume: 28 steps, 3-octave fbm, rendered at 480x270 and composited under
    # the cube. The frame driver writes the uniforms every frame.
    smoke_src = os.path.join(ASSETS_DIR, "volumes", "smoke.glsl")
    smoke_shader = ensure_child(render_comp, textDAT, "smoke_shader")
    try:
        with open(smoke_src, "r", encoding="utf-8") as handle:
            smoke_shader.text = handle.read()
    except OSError as exc:
        log("warn: missing smoke shader %s (%s)" % (smoke_src, exc))
    smoke = ensure_typed(render_comp, glslTOP, "smoke")
    try:
        smoke.par.pixeldat = smoke_shader.path
        smoke.par.outputresolution = "custom"
        smoke.par.resolutionw = 800
        smoke.par.resolutionh = 450
        smoke.par.vec0name = "vec0"
        smoke.par.vec1name = "vec1"
        smoke.par.color0name = "color0"
        smoke.par.color1name = "color1"
        smoke.par.color2name = "color2"
        smoke.par.vec0valuez = 0.55
        smoke.par.vec1valuex = 1.2
        smoke.par.vec1valuey = 0.0
        smoke.par.vec1valuez = 1.0
        smoke.par.vec1valuew = 0.0
    except Exception as exc:
        log("warn: could not configure RENDER/smoke (%s)" % exc)

    ensure_child(render_comp, renderTOP, "scene")

    # scene + tight glow + gained wide halo, added together, then composited
    # over the scrimmed webcam. The sharp scene stays in the sum so edges
    # remain crisp.
    glow = ensure_child(render_comp, compositeTOP, "glow")
    glow.par.operand = "add"

    materials = ensure_child(render_comp, textDAT, "materials")
    rows = [["object", "baseColor", "roughness", "metalness",
             "sheen", "emissiveIntensity"]]
    for name in calibration["sequence"]:
        mat = calibration["objects"][name]["material"]
        rows.append([
            name, mat["baseColor"], str(mat["roughness"]),
            str(mat["metalness"]), str(mat["sheen"]),
            str(mat["emissiveIntensity"]),
        ])
    ensure_rows(materials, rows)
    palettes = ensure_child(render_comp, tableDAT, "palettes")
    palette_rows = [["object", "c0", "c1", "c2"]]
    for name in calibration["sequence"]:
        colors = (calibration["objects"][name]
                  .get("particleProfile", {}).get("colors") or ["#ffffff"])
        while len(colors) < 3:
            colors = colors + [colors[-1]]
        palette_rows.append([name, colors[0], colors[1], colors[2]])
    ensure_rows(palettes, palette_rows, force=True)
    return cam


def build_output(layers):
    """OUTPUT layer: webcam + ARCANE composite (webcam stays the background).

    A Window COMP makes the result a real window you can leave on a projector
    or a second display. It is what the project opens on start; without it,
    opening the .toe lands on the network editor and the only visible camera
    image is the tracker's debug preview, which is exactly the confusion this
    avoids.
    """
    output_comp = layers["OUTPUT"]
    backdrop = ensure_child(output_comp, compositeTOP, "backdrop")
    backdrop.par.operand = "over"
    backdrop.par.size = "input1"
    composite = ensure_child(output_comp, compositeTOP, "final")
    composite.par.operand = "over"
    final = ensure_child(output_comp, nullTOP, "out")

    window = ensure_typed(output_comp, windowCOMP, "window")
    try:
        # `winop` is the parameter that actually binds the operator to the
        # window's GL surface. Setting only `opviewer` left the window with no
        # operator, which is the black rectangle that appeared on every open.
        window.par.winop = "/ARCANE/OUTPUT/final"
        try:
            window.par.opviewer = "/ARCANE/OUTPUT/final"
        except Exception:
            pass
        window.par.winw = CAMERA_W
        window.par.winh = CAMERA_H
        window.par.title = "ARCANE"
        window.par.borders = 0
        window.par.alwaysontop = 0
        window.par.cursorvisible = 0
        window.par.closeescape = 1
    except Exception as exc:
        log("warn: could not configure OUTPUT/window (%s)" % exc)
    return composite


# ---------------------------------------------------------------------------
# Network wiring — every API below was probed against TD 2025.33230 first.
# ---------------------------------------------------------------------------

# Resolved relative to this file (TouchDesigner/scripts/ -> repo root), so the
# project works wherever the repository is cloned. Override with ARCANE_MODELS_DIR.
_HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(_HERE))
MODELS_DIR = os.environ.get("ARCANE_MODELS_DIR", os.path.join(REPO_ROOT, "public", "models"))

# Requested capture/output size: highest native 16:9 mode. TD requests this
# format from the device; if the camera only supports 720p the device/driver
# decides what is actually delivered (check the cooked webcam TOP size in TD
# before_trusting it). The 640x360 tracker copy stays independent.
CAMERA_W = 1920
CAMERA_H = 1080
MODEL_FILES = {
    "swan": "swan.glb",
    "snoopy": "snoopy.glb",
    "flowers": "flower_bouquet.glb",
    "dragon": "dragon.glb",
}


def build_object_geometry(layers, calibration):
    """One gltfinCOMP per object, nested inside its baseCOMP wrapper.

    TD loads glTF/GLB natively, so the existing models are reused as-is. The
    wrapper baseCOMP has NO transform parameters (Common/Extensions pages
    only, verified), so all placement lives on the gltfinCOMP: calibration
    offsets first, then the shared hand-relative anchor on top of them.

    Every object starts with render=False: IDLE must be truly empty
    (reference invariant 1), and exactly one object is ever made visible.
    """
    objects_comp = layers["OBJECTS"]
    models = {}
    for name in calibration["sequence"]:
        spec = calibration["objects"][name]
        wrapper = objects_comp.op(name)
        if wrapper is None:
            continue
        model = wrapper.op("model")
        if model is None:
            model = wrapper.create(gltfinCOMP, "model")
            log("create %s" % model.path)
        else:
            log("reuse %s" % model.path)

        glb = os.path.join(MODELS_DIR, MODEL_FILES[name])
        if not os.path.exists(glb):
            # Asset names drift (lilies.glb vs lily.glb). Fall back to any file
            # in the models folder whose name shares the object's first three
            # characters, so a rename does not silently blank the object.
            import glob as _glob
            stem = name[:3].lower()
            for cand in sorted(_glob.glob(os.path.join(MODELS_DIR, "*.glb"))):
                if os.path.basename(cand).lower().startswith(stem):
                    glb = cand
                    break
        if os.path.exists(glb):
            model.par.file = glb
        else:
            log("warn: missing model %s" % glb)

        # calibration placement (object_calibration.json)
        s = float(spec["baseScale"])
        model.par.sx = s
        model.par.sy = s
        model.par.sz = s
        off = spec["positionOffset"]
        model.par.tx = float(off[0])
        model.par.ty = float(off[1])
        model.par.tz = float(off[2])
        rot = spec["rotationOffsetDeg"]
        model.par.rx = float(rot[0])
        model.par.ry = float(rot[1])
        model.par.rz = float(rot[2])

        # IDLE is empty; the session FSM turns exactly one of these on.
        model.render = False
        model.display = False
        models[name] = model

        # The particle cloud is the object's own surface, so it must carry the
        # exact same transform. Anything else would let the cloud drift off
        # the model mid-dissolve, which is the one thing the reference never
        # does (cloud and solid share the anchor).
        cloud = layers["PARTICLES"].op(name)
        if cloud is not None:
            for par in ("tx", "ty", "tz", "rx", "ry", "rz", "sx", "sy", "sz"):
                try:
                    setattr(cloud.par, par, float(getattr(model.par, par)))
                except Exception:
                    pass
    return models


def build_cube_geometry(layers, calibration):
    """The persistent cube: a 12-edge wireframe with glowing corner nodes.

    Authored as glTF (assets/cube.gltf) because this TD build's SOP sizes are
    inert and `wireframeMAT` over a boxSOP also draws the triangulation
    diagonals. The glTF is thin bars on the 12 real edges plus 8 octahedral
    corner nodes, all emissive, so it reads as a drawn volume rather than a
    shaded box. Created once, never touched by the object-change path
    (invariant 3).
    """
    # TouchDesigner caches a glTF by path, so a regenerated cube.gltf would
    # otherwise keep the old geometry forever (it was missing its four depth
    # bars and read as two floating rectangles). Recreate the importer at
    # build time so the asset on disk is what renders.
    spatial = layers["SPATIAL"]
    stale = spatial.op("cube")
    if stale is not None:
        stale.destroy()
    cube = ensure_typed(spatial, gltfinCOMP, "cube")
    asset = os.path.join(ASSETS_DIR, "cube.gltf")
    if os.path.exists(asset):
        cube.par.file = asset
        cube.cook(force=True)
    else:
        log("warn: missing cube asset %s" % asset)

    cfg = calibration["cube"]
    cube.par.tx = cube.par.ty = cube.par.tz = 0.0
    rot = cfg.get("rotationDeg") or [0.0, 0.0, 0.0]
    cube.par.rx = float(rot[0])
    cube.par.ry = float(rot[1])
    cube.par.rz = float(rot[2])
    cube.par.sx = cube.par.sy = cube.par.sz = 1.0
    cube.par.scale = float(cfg["edgeLength"])

    # IDLE is empty; activation turns the cube on together with the first object.
    cube.render = False
    cube.display = False
    return cube


def wire_render_chain(layers, models, calibration):
    """scene -> bloom -> glow(add) -> final(over webcam) -> out.

    Verified facts this relies on:
      * Composite `over` puts INPUT 0 ON TOP -> ARCANE is 0, webcam is 1.
      * `renderTOP.geometry` cannot take OP objects across COMPs: assigning a
        list of OPs is silently dropped (the par reads back None). It DOES
        accept a space-separated string of paths relative to the renderTOP,
        e.g. "../SPATIAL/cube ../OBJECTS/swan/model", and that is what drives
        the cook. Same for a composite's `tops` parameter.
      * gltfinCOMP renders its imported PBR material correctly; a bare
        geometryCOMP in this build draws a full-frame quad instead, which is
        why all geometry is authored as glTF.
    """
    render_comp = layers["RENDER"]
    output_comp = layers["OUTPUT"]
    input_comp = layers["INPUT"]

    cam = render_comp.op("render_cam")
    key = render_comp.op("key_light")
    rim = render_comp.op("rim_light")
    scene = render_comp.op("scene")
    near = render_comp.op("glow_near")
    far = render_comp.op("glow_far")
    near_gain = render_comp.op("glow_near_gain")
    far_gain = render_comp.op("glow_far_gain")
    scrim = render_comp.op("scrim")
    scrim_level = render_comp.op("scrim_level")
    glow = render_comp.op("glow")
    cloud_pass = render_comp.op("cloud_pass")
    cloud_blur = render_comp.op("cloud_blur")
    cloud_gain = render_comp.op("cloud_gain")
    cloud_tint = render_comp.op("cloud_tint")
    mask_pass = render_comp.op("mask_pass")
    mask_mono = render_comp.op("mask_mono")
    mask_level = render_comp.op("mask_level")
    mask_scale = render_comp.op("mask_scale")
    mask_blur = render_comp.op("mask_blur")
    mask_gain = render_comp.op("mask_gain")
    smoke_masked = render_comp.op("smoke_masked")
    smoke = render_comp.op("smoke")
    webcam = input_comp.op("webcam")
    webcam_lift = input_comp.op("webcam_lift")
    backdrop = output_comp.op("backdrop")
    final = output_comp.op("final")
    out = output_comp.op("out")

    if scene is None:
        log("warn: no scene renderTOP, skipping wiring")
        return

    if cam is not None:
        scene.par.camera = cam
    lights = [l for l in (key, rim, render_comp.op("fill_light"))
              if l is not None]
    if lights:
        scene.par.lights = lights

    # Transparent background — this IS the alpha fix (no opaque black clear).
    scene.par.bgcolorr = 0
    scene.par.bgcolorg = 0
    scene.par.bgcolorb = 0
    scene.par.bgcolora = 0

    # What the camera sees: cube + the four objects. The clouds are rendered
    # in a separate pass so they can be diffused into smoke.
    paths = ["../SPATIAL/cube"]
    paths += ["../OBJECTS/%s/model" % n for n in calibration["sequence"]]
    scene.par.geometry = " ".join(paths)
    log("scene geometry: %s" % scene.par.geometry.val)

    cloud_paths = ["../PARTICLES/%s" % n for n in calibration["sequence"]]
    if cloud_pass is not None:
        cloud_pass.par.camera = cam
        cloud_pass.par.lights = lights
        cloud_pass.par.bgcolorr = 0
        cloud_pass.par.bgcolorg = 0
        cloud_pass.par.bgcolorb = 0
        cloud_pass.par.bgcolora = 0
        cloud_pass.par.geometry = " ".join(cloud_paths)
    if cloud_blur is not None and cloud_pass is not None:
        cloud_blur.setInputs([cloud_pass])
    if cloud_gain is not None and cloud_blur is not None:
        cloud_gain.setInputs([cloud_blur])
    if cloud_tint is not None and cloud_gain is not None:
        cloud_tint.setInputs([cloud_gain])

    # Mask chain: object-only render -> white silhouette -> swell -> soften.
    if mask_pass is not None:
        mask_pass.par.camera = cam
        mask_pass.par.lights = lights
        mask_pass.par.bgcolorr = 0
        mask_pass.par.bgcolorg = 0
        mask_pass.par.bgcolorb = 0
        mask_pass.par.bgcolora = 0
        mask_pass.par.geometry = "../RENDER/mask_model"
    if mask_mono is not None and mask_pass is not None:
        mask_mono.setInputs([mask_pass])
    if mask_level is not None and mask_mono is not None:
        mask_level.setInputs([mask_mono])
    if mask_scale is not None and mask_level is not None:
        mask_scale.setInputs([mask_level])
    if mask_blur is not None and mask_scale is not None:
        mask_blur.setInputs([mask_scale])
    if mask_gain is not None and mask_blur is not None:
        mask_gain.setInputs([mask_blur])
    if smoke_masked is not None:
        smoke_masked.par.tops = [smoke if smoke is not None else None,
                                 mask_gain if mask_gain is not None else None]

    if near is not None:
        near.setInputs([scene])
    if far is not None:
        far.setInputs([scene])
    if near_gain is not None and near is not None:
        near_gain.setInputs([near])
    if far_gain is not None and far is not None:
        far_gain.setInputs([far])
    if scrim_level is not None and scrim is not None:
        scrim_level.setInputs([scrim])
    if glow is not None:
        glow.par.operand = "add"
        # scene + a little tight glow + a stronger wide halo. The gains are
        # low (0.20 / 1.60) so the additive sum adds a halo without clipping
        # the model's own shading to white.
        #
        # The point-sprite cloud is NOT in this sum any more: RENDER/smoke (the
        # raymarched volume) is the dissolve, and adding both lit a big white
        # cauliflower behind the smoke even in IDLE.
        glow.par.tops = [scene,
                         near_gain if near_gain is not None else scene,
                         far_gain if far_gain is not None else scene]

    if backdrop is not None:
        backdrop.par.operand = "over"
        gated = op("/ARCANE/INPUT/webcam_gate")
        backdrop.par.tops = [scrim_level if scrim_level is not None else None,
                             gated if gated is not None
                             else (webcam_lift if webcam_lift is not None
                                   else webcam)]

    # The dissolve sits in front of the webcam and behind the cube/object, so
    # the wireframe reads through it exactly as it does in the reference.
    #
    # It is the outgoing object's own surface (PARTICLES/<name>, a triangulated
    # sampling of the same .glb), diffused just enough to become smoke. A
    # generic raymarched fog ball was the wrong mechanism: the reference does
    # not cross-fade the object into a cloud, it breaks the object apart — and
    # the object's own shards, expanding and turning, do that literally.
    cloud_over = ensure_child(render_comp, compositeTOP, "cloud_over")
    cloud_over.par.operand = "over"
    cloud_over.par.size = "input1"
    cloud_over.par.tops = [cloud_tint if cloud_tint is not None
                           else (cloud_gain if cloud_gain is not None else None),
                           backdrop if backdrop is not None else webcam]

    # Retire the raymarched volume from the output path. The ops stay in the
    # network for reference, but nothing composites them.
    legacy_smoke_over = render_comp.op("smoke_over")
    if legacy_smoke_over is not None:
        legacy_smoke_over.par.tops = []

    if final is not None:
        final.par.operand = "over"
        # input 0 = ARCANE (on top), input 1 = webcam + dissolve (background).
        final.par.tops = [glow if glow is not None else scene,
                          cloud_over if cloud_gain is not None
                          else (backdrop if backdrop is not None else webcam)]

    if out is not None and final is not None:
        out.inputConnectors[0].connect(final)

    log("wired render chain: scene->glow(near+far blur)->final(over scrimmed webcam)->out")


def build(project=None, verbose=True):
    """Build (or resume building) the ARCANE network. Returns the root COMP."""
    if project is None:
        project = op("/project1")            # noqa: F821 (TD builtin)
    calibration = load_calibration()

    root = build_root(project)
    layers = build_layers(root)
    cleanup_probes(root)
    build_input(layers, project)
    build_gesture(layers)
    build_session(layers)
    build_objects(layers, calibration)
    build_particles(layers, calibration)
    build_spatial(layers, calibration)
    build_render(layers, calibration)
    build_output(layers)

    # Wiring pass — verified TD APIs (see wire_render_chain docstring).
    models = build_object_geometry(layers, calibration)
    build_cube_geometry(layers, calibration)
    wire_render_chain(layers, models, calibration)

    # Top-level documentation visible in the network.
    notes = root.op("README")
    if notes is None:
        notes = root.create(textDAT, "README")
        notes.nodeX = -300
        notes.nodeY = 0
    notes.text = "\n".join([
        "ARCANE — reference-accurate TouchDesigner build",
        "Reference: docs/reference_analysis.md (15.867 s @30 fps, frame-measured)",
        "Timings:   TouchDesigner/scripts/timing.py",
        "State:     TouchDesigner/scripts/arcane_fsm.py  (gesture events ONLY)",
        "Geometry:  TouchDesigner/scripts/gesture_geometry.py + PoseGate",
        "Calibration: TouchDesigner/object_calibration.json",
        "",
        "Gestures:",
        "  primary L-pose   -> summon cube + swan together (<=120 ms)",
        "  primary movement -> object follows hand (continuous anchor)",
        "  secondary open   -> dissolve current object (200-450 ms)",
        "  secondary fist   -> materialize NEXT object (250-500 ms)",
        "  primary exit     -> object + cube leave together (250-500 ms)",
        "",
        "Sequence: swan -> snoopy -> flowers -> dragon -> swan",
        "No timer ever decides interaction state.",
    ])

    if verbose:
        log("build complete: %d operators logged" % len(LOG))
    return root


if __name__ == "__main__":
    build()
