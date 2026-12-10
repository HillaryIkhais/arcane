"""ARCANE per-frame entry point — embedded into SESSION/frame by build_arcane.py.

This is the single place interaction state advances inside TouchDesigner.
Once per render frame (Execute DAT, Frame Start):

    read landmarks -> step the RuntimeDriver -> apply render flags
                   -> publish the snapshot table -> append session events

It contains no interaction rules of its own: every state change it produces
comes from a confirmed pose edge in runtime_driver.py, and every timer it
touches only advances visual interpolation.

The `sys.path` bootstrap that makes `runtime_driver` importable is prepended
by the build, so this file stays readable on disk.
"""
import json as _json
import sys as _sys
import time as _time

import numpy as _np

# TouchDesigner caches imported modules for the life of the app, so an
# edited runtime_driver.py would otherwise keep running the code from the
# first import — a rebuild would appear to have no effect. Drop this
# project's own modules from the cache first so every rebuild picks up
# whatever is actually on disk.
for _name in ("timing", "gesture_geometry", "arcane_fsm", "synthetic_hands",
              "runtime_driver", "landmark_link", "camera_bridge"):
    _sys.modules.pop(_name, None)

import runtime_driver as rd
import landmark_link as ll
import camera_bridge as cb

ARC = "/ARCANE"
OBJECT_IDS = tuple(rd.OBJECT_SEQUENCE)
HANDS_TABLE = ARC + "/INPUT/hands"
SYNTH_TABLE = ARC + "/INPUT/synth"
SNAPSHOT_TABLE = ARC + "/SESSION/snapshot"
EVENTS_TABLE = ARC + "/SESSION/events"


def _rows(path, header_key="role"):
    """Data rows of a table DAT, skipping the schema header if present."""
    table = op(path)
    if table is None:
        return []
    rows = [[cell for cell in table.row(i)] for i in range(table.numRows)]
    if rows and str(rows[0][0]).strip().lower() == header_key:
        rows = rows[1:]
    return rows


def _synth_config():
    """INPUT/synth key/value rows -> {enabled, primary, secondary}."""
    cfg = {"enabled": False, "primary": "none", "secondary": "none"}
    table = op(SYNTH_TABLE)
    if table is not None:
        for i in range(table.numRows):
            row = [str(cell) for cell in table.row(i)]
            if len(row) < 2 or row[0].strip().lower() == "key":
                continue
            cfg[row[0].strip().lower()] = row[1].strip()
    cfg["enabled"] = str(cfg["enabled"]).strip().lower() in ("1", "true", "on", "yes")
    return cfg


def _driver():
    """Module-global singleton — DAT globals persist across frames."""
    driver = globals().get("DRIVER")
    if driver is None:
        driver = rd.RuntimeDriver()
        globals()["DRIVER"] = driver
        globals()["BASE_XFORM"] = None    # captured on the first frame
    return driver


def _link():
    """The UDP landmark link from the external camera tracker.

    The instance itself lives in `landmark_link.shared_link()` (see why
    there): this function only asks for it each frame, so a rebuild of this
    DAT cannot orphan a bound socket or permanently give up after one failed
    bind.
    """
    return ll.shared_link()


_CAM_LAST = [0.0]
_CAM_COOKED = [False]
_LIFT_TICK = [0]
_WINDOW_OPENED = [False]


def _window_state(key, default=None):
    """Read one key from SESSION/window_state (see _open_output_window)."""
    table = op(ARC + "/SESSION/window_state")
    if table is None:
        return default
    for i in range(table.numRows):
        row = table.row(i)
        if len(row) >= 2 and str(row[0]).strip().lower() == key.lower():
            return str(row[1]).strip()
    return default


def _set_window_state(key, value):
    table = op(ARC + "/SESSION/window_state")
    if table is None:
        return
    for i in range(table.numRows):
        if str(table.row(i)[0]).strip().lower() == key.lower():
            table[i, 1] = str(value)
            return
    table.appendRow([key, str(value)])


def _open_output_window():
    """Open the ARCANE window only while the camera is live, and exactly once.

    Rules, learned from the window that kept reappearing:

    * Never open a window with no camera: that is the black rectangle.
    * Never reopen after the viewer closed it. `opened_once` records that we
      opened it, so the next frame that sees it closed knows the close was a
      human action and clears `auto_open` for good.
    * The flags live in a DAT, not module globals: a rebuild recreates this
      DAT, and module globals would then forget the window had been opened.
    """
    window = op(ARC + "/OUTPUT/window")
    if window is None:
        return

    # An open window counts as "we opened it" even while the camera is off.
    # Otherwise a window closed in that state would be reopened later, the
    # exact behaviour this function exists to stop.
    try:
        if window.isOpen:
            _set_window_state("opened_once", "1")
            return
    except Exception:
        return

    cam = op(ARC + "/INPUT/webcam")
    if cam is None or not bool(cam.par.active.eval()):
        return

    if _window_state("opened_once", "0") == "1":
        # We opened it, it is now closed: the viewer closed it. Never reopen.
        _set_window_state("auto_open", "0")
        return
    if _window_state("auto_open", "1") != "1":
        return
    try:
        # A window COMP with an empty `winop` opens as a black rectangle even
        # though the output TOP is live. Bind it here as well as in the
        # builder so a saved project can never reopen black.
        if not str(window.par.winop.eval() or "").strip():
            window.par.winop = "/ARCANE/OUTPUT/final"
        window.par.winopen.pulse()
        _set_window_state("opened_once", "1")
    except Exception:
        pass


def _publish_camera():
    """Hand the current camera frame to the tracker (TD owns the camera).

    Capped at 30 Hz: the tracker is a 30 FPS detector, and copying 640x360
    RGB every render frame would just burn main-thread time. A black frame
    (camera still opening, or permission missing) is skipped rather than
    published, so the tracker never sees a frozen black image as "no hands".
    """
    top = op(ARC + "/INPUT/webcam_small")
    if top is None:
        return
    now = _time.monotonic()
    if now - _CAM_LAST[0] < (1.0 / 30.0):
        return
    bridge = cb.shared_bridge()
    if bridge is None:
        return
    try:
        # The first numpyArray() after a rebuild can return the input
        # resolution; cook once, then reuse the cooked small TOP.
        if not _CAM_COOKED[0]:
            top.cook(force=True)
        px = top.numpyArray()
        if px.shape[0] != bridge.height or px.shape[1] != bridge.width:
            top.cook(force=True)
            px = top.numpyArray()
        _CAM_COOKED[0] = True
    except Exception:
        return
    if px is None or px.size == 0:
        return
    if px.shape[0] != bridge.height or px.shape[1] != bridge.width:
        return
    # A freshly rebuilt fitTOP can still report its input resolution until
    # it has cooked; publishing that would fail the bridge's size check.
    if px.shape[0] != bridge.height or px.shape[1] != bridge.width:
        return
    rgb = px[..., :3]
    if not rgb.any():
        return
    # numpyArray() is float32 in 0..1; the shared ring is uint8 RGB.
    frame = (_np.clip(rgb, 0.0, 1.0) * 255.0).astype(_np.uint8)
    try:
        if bridge.publish(frame.tobytes()):
            _CAM_LAST[0] = now
    except Exception:
        pass


def _table_value(path, key, default=None):
    """First-column match in a key/value DAT -> float."""
    table = op(path)
    if table is None:
        return default
    for i in range(table.numRows):
        row = table.row(i)
        if len(row) >= 2 and str(row[0]).strip().lower() == key.lower():
            try:
                return float(row[1])
            except Exception:
                return default
    return default


def _camera_allowed():
    """INPUT/config camera_on_start: the single switch that owns the device."""
    cfg = op(ARC + "/INPUT/config")
    if cfg is None:
        return False
    for i in range(cfg.numRows):
        row = cfg.row(i)
        if len(row) >= 2 and str(row[0]).strip().lower() == "camera_on_start":
            return str(row[1]).strip().lower() not in ("0", "false", "off")
    return False


_EXPO = [0]


def _camera_policy():
    """Hard camera ownership + sensor auto-exposure.

    Two jobs:

    * `camera_on_start=0` means the device stays released, full stop. The
      Video Device In TOP has been observed back at active=True after being
      switched off, so the flag is re-asserted every frame instead of trusted
      to a one-shot assignment.
    * While it IS allowed, exposure is trimmed on the sensor from the real
      48x27 frame, aiming at mean luma 0.40. This replaces the old fixed
      2.6x shader brightness, which is what turned a dim room into yellow
      fog: gain applied after the sensor amplifies noise and haze, gain
      applied by the sensor does not.
    """
    cam = op(ARC + "/INPUT/webcam")
    if cam is None:
        return
    if not _camera_allowed():
        if bool(cam.par.active.eval()):
            cam.par.active = False
        return
    if not bool(cam.par.active.eval()):
        return
    _EXPO[0] += 1
    if _EXPO[0] % 6:
        return
    probe = op(ARC + "/INPUT/webcam_probe")
    if probe is None:
        return
    try:
        a = probe.numpyArray()
        if a is None or a.size == 0:
            return
        luma = float(a[..., :3].mean())
        current = float(cam.par.exposure.eval())
        # Move slowly and never past the sensor's own range; a still room
        # should not make the exposure oscillate.
        if luma < 0.30 and current < 95.0:
            cam.par.exposure = min(95.0, current + 3.0)
        elif luma > 0.55 and current > 8.0:
            cam.par.exposure = max(8.0, current - 3.0)
    except Exception:
        pass


_CAM_SIG = [None, 0]


def _gate_camera():
    """Show the webcam only while it is genuinely live.

    A Video Device In TOP freezes on its last frame when the device stops —
    that is the ghost image that survived after the camera was switched off.
    The gate compares a 48x27 probe against the previous frame; once the image
    has been identical for ~1.5 s, or the device is inactive, it switches to
    clean black. A live camera always has sensor noise, so a still room does
    not trip it.
    """
    gate = op(ARC + "/INPUT/webcam_gate")
    if gate is None:
        return
    cam = op(ARC + "/INPUT/webcam")
    if cam is None or not bool(cam.par.active.eval()):
        gate.par.index = 1
        _CAM_SIG[0] = None
        _CAM_SIG[1] = 0
        return
    probe = op(ARC + "/INPUT/webcam_probe")
    if probe is None:
        gate.par.index = 0
        return
    try:
        a = probe.numpyArray()[..., :3]
    except Exception:
        return
    if a is None or a.size == 0:
        return
    sig = a.copy()
    prev = _CAM_SIG[0]
    if prev is not None and prev.shape == sig.shape:
        delta = float(_np.abs(sig - prev).max())
        _CAM_SIG[1] = _CAM_SIG[1] + 1 if delta < 1e-5 else 0
    else:
        _CAM_SIG[1] = 0
    _CAM_SIG[0] = sig
    gate.par.index = 1 if _CAM_SIG[1] > 90 else 0


def _apply_visibility(snapshot):
    """Render flags + the two continuous visual curves (solid, cloud).

    * cube: gated by its draw-in/fade-out curve, and scaled by it so the cube
      draws itself in rather than popping.
    * object: scaled by `solid` (0 -> base over the materialise window), which
      is what makes the incoming form grow out of the cloud.
    * particles: the object's OWN surface cloud (assets/particles/<name>.gltf),
      shown only while `cloud` has energy. Because it is sampled from the same
      .glb in the same coordinates, it lands exactly on the model.
    """
    flags = rd.visibility(snapshot)
    vis = snapshot["visuals"]
    solid = float(vis["solid"])

    cube = op(ARC + "/SPATIAL/cube")
    if cube is not None:
        cube.render = flags["cube"]
        cube.display = flags["cube"]
        edge = _table_value(ARC + "/SPATIAL/cube_config", "edgeLength", 1.0)
        try:
            cube.par.scale = edge * (0.60 + 0.40 * float(vis["cube_progress"]))
        except Exception:
            pass

    # The dark scrim is part of the session, not the room: it fades in and out
    # on the cube's own curve, so IDLE is exactly the webcam.
    scrim = op(ARC + "/RENDER/scrim_level")
    if scrim is not None:
        try:
            scrim.par.opacity = max(0.0, min(1.0,
                                            float(vis["cube_progress"])))
        except Exception:
            pass

    for name, on in flags["objects"].items():
        model = op(ARC + "/OBJECTS/%s/model" % name)
        if model is not None:
            model.render = on
            model.display = on
            if on:
                base = _table_value(
                    ARC + "/OBJECTS/%s/calibration" % name, "baseScale", 1.0)
                grow = 0.62 + 0.38 * max(0.0, min(1.0, solid))
                try:
                    model.par.sx = model.par.sy = model.par.sz = base * grow
                except Exception:
                    pass

    for name in OBJECT_IDS:
        particles = op(ARC + "/PARTICLES/%s" % name)
        if particles is None:
            continue
        # The dissolve is the object's OWN surface breaking apart. Each cloud
        # is a triangulated sampling of the same .glb in the same coordinates,
        # so drawing it and scaling it outward reads as the object fragmenting
        # — which is what the reference does. Only the outgoing object's cloud
        # is drawn; `cloud_id` stays on it while the next model forms.
        on = bool(flags["clouds"].get(name))
        particles.render = on
        particles.display = False


def _fix_cloud_depth():
    """Turn off depth writing on the smoke sprites, once.

    The puffs are alpha-blended quads stacked through the volume. If they
    write depth, whichever sprite renders first clips every sprite behind it
    to the rectangular edge of its own quad — the cloud then shows hard square
    holes instead of merging. glTF has no depthWrite flag, so the importer
    leaves it on and it has to be corrected on the imported materials.
    """
    root = op(ARC + "/PARTICLES")
    if root is None:
        return False
    mats = []
    for comp in root.children:
        for child in comp.findChildren(maxDepth=4):
            if child.family == "MAT":
                mats.append(child)
    # The glTFs import asynchronously: on the first frames only one cloud has
    # materials, so wait until every cloud is present before deciding this is
    # done. Depth *testing* must stay on — switching it off made the whole
    # cloud pass render nothing.
    if len(mats) < 16:
        return False
    for child in mats:
        try:
            if child.par.depthwriting.eval():
                child.par.depthwriting = False
        except Exception:
            pass
    globals()["_CLOUD_DEPTH_FIXED"] = True
    return True


def _sync_clouds(snapshot=None):
    """Make each particle cloud share its model's exact world transform.

    The cloud is sampled from the same `.glb` in the same coordinates, so any
    difference between the two transforms (the hand anchor, the calibration
    offset, rotation) shows up as the cloud detaching from the model. The
    earlier build copied the transform once at build time, which meant the
    cloud stayed put while the model followed the hand — the cloud appeared
    above the object. Copying every frame removes that whole class of drift.

    Scale is forced to the object's full `baseScale`, not the model's current
    grow value: while the solid form shrinks during a dissolve, the cloud must
    keep the object's real size. On top of that the cloud blooms outward with
    the `cloud` channel (up to 1.32x), which is what lets the dissolve read as
    a burst around the object instead of staying a rigid shell.
    """
    cloud_energy = 0.0
    if snapshot:
        try:
            visuals = snapshot.get("visuals") or {}
            cloud_energy = max(0.0, min(1.0, float(visuals.get("cloud", 0.0))))
        except (TypeError, ValueError):
            cloud_energy = 0.0
    # The reference cloud overflows the object by about a third of its size
    # and stays inside the cube: at 1.55x the bouquet cloud grew past the
    # frame's top edge, which reads as a fog bank rather than a dissolve.
    spread = 1.0 + 0.36 * cloud_energy
    for name in OBJECT_IDS:
        model = op(ARC + "/OBJECTS/%s/model" % name)
        cloud = op(ARC + "/PARTICLES/%s" % name)
        if model is None or cloud is None:
            continue
        base = _table_value(
            ARC + "/OBJECTS/%s/calibration" % name, "baseScale", 1.0)
        centre = _table_json(
            ARC + "/OBJECTS/%s/calibration" % name, "bboxCentre",
            (0.0, 0.0, 0.0))
        try:
            mx = float(model.par.tx.eval())
            my = float(model.par.ty.eval())
            mz = float(model.par.tz.eval())
            # Use the model's real world rotation rather than rebuilding it
            # from euler parameters: TD owns that convention, and guessing it
            # wrong is what pushed the snoopy cloud a third of the cube to the
            # left (its bbox centre sits 0.29 behind its origin).
            # `.rows` (not `.vals`, which is column-major) so the 3x3 part is
            # read in the same order as the point we are rotating.
            rows = model.worldTransform.rows
            a00, a01, a02 = rows[0][0], rows[0][1], rows[0][2]
            a10, a11, a12 = rows[1][0], rows[1][1], rows[1][2]
            a20, a21, a22 = rows[2][0], rows[2][1], rows[2][2]
            scale = (a00 * a00 + a10 * a10 + a20 * a20) ** 0.5
            if scale < 1e-6:
                continue
            cx, cy, cz = float(centre[0]), float(centre[1]), float(centre[2])
            # The model's bbox centre in world space, at its full base scale
            # (the world matrix also carries the grow scale of the dissolve).
            k = base / scale
            ocx = (a00 * cx + a01 * cy + a02 * cz) * k
            ocy = (a10 * cx + a11 * cy + a12 * cz) * k
            ocz = (a20 * cx + a21 * cy + a22 * cz) * k
            rx = float(model.par.rx.eval())
            ry = float(model.par.ry.eval())
            rz = float(model.par.rz.eval())
        except Exception:
            continue
        # Scale about the object's bbox centre, not the model origin. The
        # bouquet's origin is its stem base, so scaling about it bloomed the
        # cloud upward out of the flowers; snoopy's origin is far in front of
        # its body, which pushed its cloud sideways. With the cloud sharing
        # the model's rotation, t = model_t + (1 - spread) * base * R * c
        # keeps the centre fixed while the cloud grows.
        shift = 1.0 - spread
        try:
            cloud.par.tx = mx + shift * ocx
            cloud.par.ty = my + shift * ocy + 0.08 * cloud_energy
            cloud.par.tz = mz + shift * ocz
            cloud.par.rx = rx
            cloud.par.ry = ry
            cloud.par.rz = rz
            cloud.par.sx = cloud.par.sy = cloud.par.sz = base * spread
        except Exception:
            pass


def _table_json(path, key, default=None):
    """First-column match in a key/value DAT -> parsed JSON value."""
    table = op(path)
    if table is None:
        return default
    for i in range(table.numRows):
        row = table.row(i)
        if len(row) >= 2 and str(row[0]).strip().lower() == key.lower():
            try:
                return _json.loads(str(row[1]))
            except Exception:
                return default
    return default


def _hex_rgb(value):
    v = str(value).lstrip("#")
    try:
        return (int(v[0:2], 16) / 255.0,
                int(v[2:4], 16) / 255.0,
                int(v[4:6], 16) / 255.0)
    except (ValueError, IndexError):
        return (1.0, 1.0, 1.0)


def _palette(name):
    table = op(ARC + "/RENDER/palettes")
    if table is None:
        return (1.0, 1.0, 1.0), (1.0, 1.0, 1.0), (1.0, 1.0, 1.0)
    for row in range(1, table.numRows):
        if str(table[row, 0]) == str(name):
            return tuple(_hex_rgb(table[row, c]) for c in (1, 2, 3))
    return (1.0, 1.0, 1.0), (1.0, 1.0, 1.0), (1.0, 1.0, 1.0)


def _drive_smoke(snapshot):
    """Drive the retired raymarch volume (no longer on the output path).

    Kept because the shader and its tests still exist, and because a future
    pass may use it as a faint under-layer. The dissolve itself is now the
    object's own surface cloud in PARTICLES, which needs no uniforms.
    """
    smoke = op(ARC + "/RENDER/smoke")
    if smoke is None:
        return
    vis = snapshot.get("visuals") or {}
    try:
        cloud = max(0.0, min(1.0, float(vis.get("cloud", 0.0))))
    except (TypeError, ValueError):
        cloud = 0.0
    cube = op(ARC + "/SPATIAL/cube")
    cx = float(cube.par.tx.eval()) if cube is not None else 0.0
    cy = float(cube.par.ty.eval()) if cube is not None else 0.0
    name = vis.get("cloud_id") or vis.get("object_id") or "flowers"

    try:
        smoke.par.vec0valuex = cx
        smoke.par.vec0valuey = cy
        smoke.par.vec0valuez = 0.55 + 0.15 * cloud
        smoke.par.vec0valuew = float(absTime.seconds)
        smoke.par.vec1valuex = 1.05 + 0.20 * cloud
        smoke.par.vec1valuey = cloud
        smoke.par.vec1valuez = 1.0 + 7.3 * max(0, _object_index(name))
        smoke.par.vec1valuew = cloud
    except Exception:
        return

    if not name:
        return
    c0, c1, c2 = _palette(name)
    try:
        for prefix, rgb in (("color0", c0), ("color1", c1), ("color2", c2)):
            setattr(smoke.par, prefix + "rgbr", float(rgb[0]))
            setattr(smoke.par, prefix + "rgbg", float(rgb[1]))
            setattr(smoke.par, prefix + "rgbb", float(rgb[2]))
    except Exception:
        pass



def _drive_cloud_tint(snapshot):
    """Give the dissolve the outgoing object's colour.

    TouchDesigner's glTF import drops COLOR_0 RGB for these sprites (it
    substitutes white) but keeps COLOR_0 alpha, so the rendered cloud is a
    white coverage mask. Painting it here is both accurate — the reference
    smoke is the object's own colour — and independent of the importer.
    """
    tint = op(ARC + "/RENDER/cloud_tint")
    if tint is None:
        return
    vis = snapshot.get("visuals") or {}
    name = vis.get("cloud_id") or vis.get("object_id")
    if not name:
        return
    try:
        c0 = _palette(name)[0]
    except Exception:
        return
    # Thin smoke reads paler than the surface it came from, so pre-saturate.
    grey = 0.2126 * c0[0] + 0.7152 * c0[1] + 0.0722 * c0[2]
    r, g, b = (max(0.0, min(1.0, grey + (c - grey) * 1.35)) for c in c0)
    try:
        tint.par.vec0valuex = float(r)
        tint.par.vec0valuey = float(g)
        tint.par.vec0valuez = float(b)
    except Exception:
        pass


def _object_index(name):
    try:
        return OBJECT_IDS.index(name)
    except ValueError:
        return 0


def _publish_anchor(dx, dy):
    """Keep SPATIAL/anchor live, matching its `written_by` contract.

    Only called while a primary hand is tracked: an absent hand leaves the
    table (and the transform) exactly where it was.
    """
    table = op(ARC + "/SPATIAL/anchor")
    if table is None:
        return
    rows = [["key", "value"],
            ["x", repr(round(float(dx), 6))],
            ["y", repr(round(float(dy), 6))],
            ["z", "0.0"],
            ["rotX", "0.0"], ["rotY", "0.0"], ["rotZ", "0.0"],
            ["scale", "1.0"],
            ["written_by", "primary_hand_tracking_loop"]]
    table.clear()
    for row in rows:
        table.appendRow(row)


def _apply_anchor(snapshot):
    """Continuous hand-relative placement: follow, never re-centre."""
    offset = rd.anchor_offset(snapshot)
    if offset is None:
        return                              # hold the last position
    dx, dy = offset
    _publish_anchor(dx, dy)

    base = globals().get("BASE_XFORM")
    if base is None:
        # Capture the calibration transforms once, before the driver moves
        # anything, so every later frame is base + offset (never offset only).
        base = {}
        cube = op(ARC + "/SPATIAL/cube")
        if cube is not None:
            base["cube"] = (float(cube.par.tx), float(cube.par.ty))
        for name in OBJECT_IDS:
            model = op(ARC + "/OBJECTS/%s/model" % name)
            base[name] = ((float(model.par.tx), float(model.par.ty))
                          if model is not None else (0.0, 0.0))
        globals()["BASE_XFORM"] = base

    cube = op(ARC + "/SPATIAL/cube")
    if cube is not None:
        bx, by = base.get("cube", (0.0, 0.0))
        cube.par.tx = bx + dx
        cube.par.ty = by + dy
    for name in OBJECT_IDS:
        model = op(ARC + "/OBJECTS/%s/model" % name)
        if model is None:
            continue
        bx, by = base.get(name, (0.0, 0.0))
        model.par.tx = bx + dx
        model.par.ty = by + dy


def _write_snapshot(snapshot):
    table = op(SNAPSHOT_TABLE)
    if table is None:
        return
    link_status = ll.shared_link_status()
    vis = snapshot["visuals"]
    primary = snapshot["hands"][rd.PRIMARY_ROLE]
    secondary = snapshot["hands"][rd.SECONDARY_ROLE]
    anchor = snapshot["anchor"]
    rows = [
        ["state", str(snapshot["state"])],
        ["object", str(snapshot["object"])],
        ["phase", str(vis["phase"])],
        ["cube_visible", "1" if vis["cube_visible"] else "0"],
        ["cube_progress", str(vis["cube_progress"])],
        ["cube_exiting", "1" if vis["cube_exiting"] else "0"],
        ["object_id", str(vis["object_id"])],
        ["incoming_id", str(vis["incoming_id"])],
        ["cloud_id", str(vis["cloud_id"])],
        ["solid", str(vis["solid"])],
        ["cloud", str(vis["cloud"])],
        ["anchor_x", str(anchor["x"])],
        ["anchor_y", str(anchor["y"])],
        ["anchor_present", "1" if anchor["present"] else "0"],
        ["primary_present", "1" if primary["present"] else "0"],
        ["primary_pose", str(primary["pose"])],
        ["primary_raw", str(primary["raw"])],
        ["secondary_present", "1" if secondary["present"] else "0"],
        ["secondary_pose", str(secondary["pose"])],
        ["secondary_raw", str(secondary["raw"])],
        ["tracker_frame", str(snapshot.get("tracker_frame", ""))],
        # Transport health. Published because "the camera is not arriving" and
        # "the session never activated" look identical without it, and
        # guessing between them costs far more than these five rows.
        ["link_active", "1" if link_status["active"] else "0"],
        ["link_packets", str(link_status["packets"])],
        ["link_last_frame", str(link_status["last_frame"])],
        ["link_malformed", str(link_status["malformed"])],
        ["link_error", str(link_status["error"])],
        ["render_frame", str(int(absTime.frame))],
    ]
    table.clear()
    table.appendRow(["key", "value"])
    for row in rows:
        table.appendRow(row)


def _append_events(events):
    if not events:
        return
    table = op(EVENTS_TABLE)
    if table is None:
        return
    # Test the header CELL, not numRows: a tableDAT can arrive as a single
    # blank cell (numRows == 1), which is what left this table headerless.
    header_ok = False
    if table.numRows > 0:
        cells = table.row(0)
        header_ok = bool(cells) and str(cells[0]).strip().lower() == "index"
    if not header_ok:
        table.clear()
        table.appendRow(["index", "kind", "detail"])
    for kind, detail in events:
        table.appendRow([str(table.numRows - 1), str(kind), str(detail)])


def onFrameStart(frame):
    driver = _driver()
    dt = float(absTime.stepSeconds) or (1.0 / 60.0)

    # TD is the only camera client; feed the tracker before anything else so
    # its datagram is already on the wire while this frame renders. Skip it
    # in synthetic mode: the tracker is not the source then, and running
    # MediaPipe concurrently only starves the scripted timing.
    cfg = _synth_config()
    if not cfg["enabled"]:
        _publish_camera()

    if cfg["enabled"]:
        snapshot = driver.synth_step(cfg["primary"], cfg["secondary"], dt)
    else:
        # Camera tracker if it has ever spoken, else the INPUT/hands table.
        snapshot = driver.feed(ll.select_rows(_link(), _rows(HANDS_TABLE)), dt)

    # Anchor first, then visibility + cloud sync: both read the model transform
    # that `_apply_anchor` just wrote, so the cloud can never trail the model.
    _apply_anchor(snapshot)
    _camera_policy()
    _gate_camera()
    _apply_visibility(snapshot)
    _sync_clouds(snapshot)
    _drive_cloud_tint(snapshot)
    _drive_smoke(snapshot)
    _open_output_window()
    _write_snapshot(snapshot)
    _append_events(driver.drain_events())
