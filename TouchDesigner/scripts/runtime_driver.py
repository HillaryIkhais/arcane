"""ARCANE per-frame runtime driver — pure Python.

Bridges the landmark table (`INPUT/hands`) to the tested interaction core:

    row -> analyze_hand -> classify_gesture -> PoseGate -> one-shot edge
        -> ArcaneSession event -> snapshot -> render flags

Design rules (docs/reference_analysis.md):

  * Gesture events are the only source of state change. `feed()` never
    invents a transition; it only forwards confirmed pose edges, and it never
    ends or advances a session on a timer.
  * Hysteresis is counted in TRACKER frames, not render frames. A 30 FPS
    landmark source must not be observed twice for the same tracker frame, or
    the 2-frame gate would confirm in 33 ms instead of 67 ms. The `frame`
    column of each row is what makes that explicit and testable.
  * The primary hand is the ONLY hand wired to `primary_exit`, so a secondary
    fist can never end the session — structural, not a conditional someone
    can later break.
  * `session.update(dt)` runs every render frame for smooth interpolation.
    dt is frame time and never decides interaction state.

No TouchDesigner imports: runs unchanged in CPython tests and inside TD.
"""
from timing import (
    ACTIVATION_CONFIRM_FRAMES,
    GESTURE_CONFIRM_FRAMES,
    OBJECT_SEQUENCE,
)
from arcane_fsm import ArcaneSession, Phase
from gesture_geometry import (
    PoseGate,
    analyze_hand,
    classify_gesture,
    palm_center,
)
from synthetic_hands import landmarks_for

PRIMARY_ROLE = "left"
SECONDARY_ROLE = "right"
ROLE_ORDER = (PRIMARY_ROLE, SECONDARY_ROLE)

LANDMARK_COUNT = 21
# role, pose, confidence, frame, then 21 x/y/z triples
ROW_WIDTH = 4 + LANDMARK_COUNT * 3

# Normalized palm centre -> world units. 0.9 units of travel across the full
# camera frame keeps the object inside the composition; the baseline is where
# a hand held up in front of the camera naturally sits (the palm centre is
# below the image centre because the wrist is at the bottom of the hand).
ANCHOR_SPAN = 1.15
ANCHOR_BASE = (0.5, 0.64)

# The exit pose for the primary hand. `classify_gesture` produces this name
# for a closed hand; the L pose ('point') is the activation.
EXIT_POSE = "fist"
ACTIVATION_POSE = "point"


def row_to_hand(cells):
    """`INPUT/hands` row -> (role, landmarks, tracker_frame).

    Returns (None, None, None) for a short row, and (role, None, frame) when a
    landmark triple will not parse. A corrupt frame is treated as "hand not
    observed", never as a neutral pose, so bad data can never fire a command.
    """
    if not cells or len(cells) < ROW_WIDTH:
        return None, None, None
    role = str(cells[0]).strip().lower()
    frame = str(cells[3]).strip()
    landmarks = []
    for index in range(LANDMARK_COUNT):
        base = 4 + index * 3
        try:
            landmarks.append({
                "x": float(cells[base]),
                "y": float(cells[base + 1]),
                "z": float(cells[base + 2]),
            })
        except (TypeError, ValueError):
            return role, None, frame
    return role, landmarks, frame


def hand_to_row(role, landmarks, tracker_frame, pose="", confidence=0.0):
    """Inverse of `row_to_hand` — used by synthetic sources and tests."""
    row = [role, pose, repr(float(confidence)), str(tracker_frame)]
    for lm in landmarks:
        row.extend((repr(float(lm["x"])), repr(float(lm["y"])),
                    repr(float(lm.get("z") or 0.0))))
    return row


def synthetic_rows(primary="none", secondary="none", tracker_frame=0):
    """Landmark rows for a scripted pose — no camera, no tracker.

    A pose of 'none' produces no row at all, which is how an absent hand is
    represented (see `landmarks_for`).
    """
    rows = []
    for role, pose in ((PRIMARY_ROLE, primary), (SECONDARY_ROLE, secondary)):
        landmarks = landmarks_for(pose)
        if landmarks is None:
            continue
        rows.append(hand_to_row(role, landmarks, tracker_frame))
    return rows


class RoleTracker:
    """Per-hand bookkeeping: the PoseGate plus what the last frame showed."""

    def __init__(self, confirm_frames):
        self.gate = PoseGate(confirm_frames)
        self.present = False
        self.seen_frame = None       # tracker frame last observed
        self.previous_pose = "neutral"
        self.pinch_active = False
        self.raw_pose = "neutral"
        self.confidence = 0.0
        self.palm = None

    def readout(self):
        return {
            "present": self.present,
            "pose": self.gate.confirmed,
            "raw": self.raw_pose,
            "confidence": round(self.confidence, 4),
        }


class RuntimeDriver:
    """One instance per project; lives in the executeDAT's module globals."""

    def __init__(self, session=None, primary_frames=None, secondary_frames=None,
                 tracker_fps=30.0):
        self.session = session or ArcaneSession()
        self.roles = {
            PRIMARY_ROLE: RoleTracker(
                ACTIVATION_CONFIRM_FRAMES if primary_frames is None else primary_frames),
            SECONDARY_ROLE: RoleTracker(
                GESTURE_CONFIRM_FRAMES if secondary_frames is None else secondary_frames),
        }
        # Continuous hand-relative anchor: raw normalized palm centre, never
        # re-centred, never snapped. Absent hand keeps the last value.
        self.anchor = {"x": 0.5, "y": 0.5, "present": False}
        self.tracker_frame = 0
        self.tracker_interval = 1.0 / float(tracker_fps or 30.0)
        self._tracker_accum = 0.0
        self._published = 0

    # -- input ---------------------------------------------------------------
    def feed(self, rows, dt):
        """Advance one render frame from landmark rows. Returns a snapshot."""
        observed = set()
        for cells in rows or ():
            role, landmarks, frame = row_to_hand(cells)
            if role is None or role not in self.roles or landmarks is None:
                continue
            observed.add(role)
            self._observe(self.roles[role], role, landmarks, frame)

        for role, tracker in self.roles.items():
            if role not in observed:
                # Absence is not a pose: no edge is emitted, the gate keeps its
                # confirmation, and the anchor holds its last position.
                tracker.present = False
                tracker.seen_frame = None   # a returning hand must re-observe
                tracker.palm = None
        if not self.roles[PRIMARY_ROLE].present:
            self.anchor["present"] = False

        self.session.update(dt)
        return self.snapshot()

    def synth_step(self, primary="none", secondary="none", dt=1.0 / 60.0):
        """Advance using a scripted pose instead of a live tracker.

        The tracker frame only advances at `tracker_fps`, so the synthetic
        source reproduces a real 30 FPS hand detector: the PoseGate sees two
        tracker frames, not two render frames.
        """
        self._tracker_accum += dt
        if self._tracker_accum >= self.tracker_interval:
            self._tracker_accum -= self.tracker_interval
            self.tracker_frame += 1
        return self.feed(synthetic_rows(primary, secondary, self.tracker_frame), dt)

    # -- internals -----------------------------------------------------------
    def _observe(self, tracker, role, landmarks, frame):
        # Same tracker frame as last time = no new evidence. This is what
        # keeps the hysteresis band at 67-133 ms when the render loop is 60
        # FPS but the hand detector is 30 FPS.
        if (tracker.present and tracker.seen_frame is not None
                and frame == tracker.seen_frame):
            return
        tracker.present = True
        tracker.seen_frame = frame

        metrics = analyze_hand(landmarks)
        classified = classify_gesture(metrics, tracker.pinch_active,
                                      tracker.previous_pose)
        tracker.pinch_active = classified["pinching"]
        tracker.previous_pose = classified["pose"]
        tracker.raw_pose = classified["pose"]
        tracker.confidence = float(classified["confidence"])

        if role == PRIMARY_ROLE:
            tracker.palm = palm_center(landmarks)
            self.anchor["x"] = float(tracker.palm["x"])
            self.anchor["y"] = float(tracker.palm["y"])
            self.anchor["present"] = True

        edge = tracker.gate.push(classified["pose"], tracker.confidence)
        if edge is not None:
            self._dispatch(role, edge[1])
        self._hold_exit(role, tracker)

    def _dispatch(self, role, to_pose):
        """One-shot command on a confirmed pose edge (spec §6, §45)."""
        if role == PRIMARY_ROLE:
            if to_pose == ACTIVATION_POSE:
                self.session.primary_activation()
            # 'fist' is deliberately NOT dispatched here: exit needs several
            # consecutive frames, which `_hold_exit` accumulates.
            return
        # Secondary hand. There is no path from this branch to primary_exit,
        # so a secondary fist can never end the session.
        if to_pose == "open":
            self.session.secondary_open()
        elif to_pose == EXIT_POSE:
            self.session.secondary_fist()

    def _hold_exit(self, role, tracker):
        """Count consecutive tracker frames in the exit pose.

        PoseGate already supplied the 2-frame stability filter, so this adds
        the session's own EXIT_CONFIRM_FRAMES on top: raw fist -> gate
        confirmed (2 tracker frames) -> session confirmed (2 calls) = 3
        tracker frames = 100 ms at 30 FPS, inside the <=120 ms budget and
        inside the 2-4 frame hysteresis band.
        """
        if role != PRIMARY_ROLE:
            return
        if tracker.gate.confirmed == EXIT_POSE:
            self.session.primary_exit(1)
        else:
            self.session.primary_release()

    # -- readouts ------------------------------------------------------------
    def snapshot(self):
        snap = self.session.snapshot()
        snap["anchor"] = dict(self.anchor)
        snap["tracker_frame"] = self.tracker_frame
        snap["hands"] = {role: tracker.readout()
                         for role, tracker in self.roles.items()}
        return snap

    def drain_events(self):
        """Session events not yet written to the SESSION/events table."""
        pending = self.session.events[self._published:]
        self._published = len(self.session.events)
        return pending


# ---------------------------------------------------------------------------
# Pure snapshot -> render decisions. Unit-testable without TouchDesigner.
# ---------------------------------------------------------------------------

def visibility(snapshot):
    """Map a snapshot to per-operator render flags.

    Cube: gated by its own draw-in/fade-out curve, so it persists through
    every object change and leaves only with the session (invariant 3).

    Model: drawn while it has SOLID energy only. During DISSOLVING / CLOUD the
    object is replaced by its particle cloud; keeping the model on whenever
    `cloud > 0` (as an earlier pass did) left a ghost model behind the cloud.

    Cloud: its own flag. `cloud_id` is the OUTGOING object while the incoming
    model forms, so the cloud keeps the shape the viewer last saw instead of
    popping to the next model before that model exists.
    """
    vis = snapshot["visuals"]
    cube_on = bool(vis["cube_visible"]) and float(vis["cube_progress"]) > 0.01

    object_id = vis["object_id"]
    solid = float(vis["solid"])
    cloud = float(vis["cloud"])
    cloud_id = vis.get("cloud_id") or object_id

    object_on = (
        object_id is not None
        and (solid > 0.01 or vis["phase"] == Phase.FORMING)
    )
    cloud_on = cloud_id is not None and cloud > 0.015

    return {
        "cube": cube_on,
        "objects": {name: bool(object_on and name == object_id)
                    for name in OBJECT_SEQUENCE},
        "clouds": {name: bool(cloud_on and name == cloud_id)
                   for name in OBJECT_SEQUENCE},
    }


def anchor_offset(snapshot, span=ANCHOR_SPAN, base=ANCHOR_BASE):
    """Normalized palm centre -> world (dx, dy).

    Returns None when no primary hand is tracked, which tells the caller to
    leave the transform alone: the anchor holds, it never re-centres.

    `base` is the resting palm position for a hand held up in front of the
    camera. Mapping relative to it means the default pose composes near the
    frame centre, while movement still gives continuous spatial control.
    """
    anchor = snapshot.get("anchor") or {}
    if not anchor.get("present"):
        return None
    dx = (float(anchor["x"]) - base[0]) * span
    dy = (base[1] - float(anchor["y"])) * span      # image y grows downward
    return dx, dy
