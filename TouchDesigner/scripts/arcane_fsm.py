"""ARCANE session state machine + visual layers — reference-accurate port.

Design rules (docs/reference_analysis.md, spec §20-21):

  * Gesture events are the ONLY way interaction state changes.
    There is no method here that ends or advances a session on a timer.
    `update()` only completes visual interpolation that a gesture started.
  * Primary hand  = activate + spatial control + exit.
  * Secondary hand = open palm dissolve / fist materialize-next, one-shot.
  * Cube + first object are summoned together as one event.
  * The cube belongs to the session: it is never recreated during object
    changes and leaves only with the session.
  * Visual layers run concurrently (outgoing dissolve + cloud + incoming form),
    so the perceived transition is ~0.5-0.7 s, never a slideshow.

Pure Python: runs inside TouchDesigner (TDMCP execute_code) and in CPython tests.
"""
from timing import (
    CLOUD_LINGER_S,
    DISSOLVE_S,
    ENTRY_VISUAL_S,
    EXIT_CONFIRM_FRAMES,
    EXIT_VISUAL_S,
    MATERIALIZE_OVERLAP_S,
    MATERIALIZE_S,
    OBJECT_SEQUENCE,
    SETTLE_S,
)


class State:
    IDLE = "idle"
    ACTIVATING = "activating"
    ACTIVE = "active"
    DISSOLVING = "dissolving"
    MATERIALIZING = "materializing"
    EXITING = "exiting"


LIVE_STATES = (State.ACTIVATING, State.ACTIVE, State.DISSOLVING, State.MATERIALIZING)


class Phase:
    """Visual phase of the current object, independent of session state."""
    ABSENT = "absent"
    FORMING = "forming"
    SOLID = "solid"
    DISSOLVING = "dissolving"
    CLOUD = "cloud"
    FORMING_NEXT = "forming_next"


class VisualLayers:
    """Progress values the TouchDesigner render network consumes.

    Every method is called by a gesture event; `update()` only advances
    interpolation started by those events.
    """

    def __init__(self, timings=None):
        t = timings or {}
        self.entry_s = t.get("entry", ENTRY_VISUAL_S)
        self.dissolve_s = t.get("dissolve", DISSOLVE_S)
        self.cloud_linger_s = t.get("cloud_linger", CLOUD_LINGER_S)
        self.materialize_s = t.get("materialize", MATERIALIZE_S)
        self.overlap_s = t.get("overlap", MATERIALIZE_OVERLAP_S)
        self.settle_s = t.get("settle", SETTLE_S)
        self.exit_s = t.get("exit", EXIT_VISUAL_S)

        self.cube_visible = False
        self.cube_progress = 0.0        # 0..1 draw-in / fade-out
        self.cube_exiting = False
        self.object_id = None
        self.phase = Phase.ABSENT
        self.phase_t = 0.0              # seconds inside the current phase
        self.incoming_id = None         # overlapping materialization target
        self.cloud_id = None            # object whose surface the cloud shows

    # -- gesture-started layer transitions -----------------------------------
    def begin_entry(self, object_id):
        self.cube_visible = True
        self.cube_exiting = False
        self.cube_progress = 0.0
        self.object_id = object_id
        self.incoming_id = None
        self.cloud_id = None
        self.phase = Phase.FORMING
        self.phase_t = 0.0

    def begin_dissolve(self):
        if self.phase in (Phase.SOLID, Phase.FORMING_NEXT, Phase.FORMING):
            self.phase = Phase.DISSOLVING
            self.phase_t = 0.0
            # The cloud is made of the OUTGOING object's surface.
            self.cloud_id = self.object_id

    def begin_materialize(self, object_id):
        # The incoming form starts while the cloud is still present (overlap).
        # The geometry swap happens HERE, hidden behind the cloud, so the
        # renderer draws the new model from solid=0 upward — the cloud is the
        # bridge (reference: fist at 3.20 s -> dragon recognizable at 3.40 s).
        # Remember the outgoing id first: the cloud keeps rendering ITS
        # surface while the incoming model grows, otherwise the cloud would
        # jump to a shape the viewer has not seen yet.
        self.cloud_id = self.object_id
        self.object_id = object_id
        self.incoming_id = object_id
        self.phase = Phase.FORMING_NEXT
        self.phase_t = 0.0

    def begin_exit(self):
        self.cube_exiting = True

    def complete_exit(self):
        self.cube_visible = False
        self.cube_exiting = False
        self.cube_progress = 0.0
        self.object_id = None
        self.incoming_id = None
        self.cloud_id = None
        self.phase = Phase.ABSENT
        self.phase_t = 0.0

    # -- interpolation only ---------------------------------------------------
    def update(self, dt):
        """Advance visual progress. Never changes interaction state."""
        if self.cube_visible:
            if self.cube_exiting:
                self.cube_progress = max(0.0, self.cube_progress - dt / self.exit_s)
                if self.cube_progress <= 0.0:
                    # Object and cube leave together (reference 10.70-11.00 s):
                    # the moment the shrink reaches zero the session's visual
                    # anchor is gone, which lets ArcaneSession fall back to IDLE.
                    self.cube_visible = False
            else:
                self.cube_progress = min(1.0, self.cube_progress + dt / self.entry_s)

        if self.phase == Phase.ABSENT:
            return
        self.phase_t += dt

        if self.phase == Phase.FORMING and self.phase_t >= self.entry_s:
            self.phase = Phase.SOLID
            self.phase_t = 0.0
        elif self.phase == Phase.DISSOLVING:
            if self.phase_t >= self.dissolve_s:
                self.phase = Phase.CLOUD
                self.phase_t = 0.0
        elif self.phase == Phase.CLOUD:
            pass  # idles until the next gesture command (reference behaviour)
        elif self.phase == Phase.FORMING_NEXT:
            if self.phase_t >= self.materialize_s:
                # Commit: the incoming object is now THE object.
                self.object_id = self.incoming_id
                self.incoming_id = None
                self.cloud_id = None
                self.phase = Phase.SOLID
                self.phase_t = 0.0

    # -- readouts for the render network -------------------------------------
    def snapshot(self):
        solid = 1.0 if self.phase == Phase.SOLID else 0.0
        if self.phase == Phase.FORMING:
            solid = min(1.0, self.phase_t / self.entry_s)
        elif self.phase == Phase.DISSOLVING:
            solid = max(0.0, 1.0 - self.phase_t / self.dissolve_s)
        elif self.phase == Phase.FORMING_NEXT:
            solid = min(1.0, self.phase_t / self.materialize_s)
        cloud = 0.0
        if self.phase == Phase.DISSOLVING:
            cloud = min(1.0, self.phase_t / self.dissolve_s)
        elif self.phase == Phase.CLOUD:
            cloud = 1.0
        elif self.phase == Phase.FORMING_NEXT:
            cloud = max(0.0, 1.0 - self.phase_t / (self.materialize_s - self.overlap_s + 1e-6))
        if self.cube_exiting:
            # The reference shrinks object + cube together, in place: both
            # visual layers ride the same 0 -> 1 exit curve. No snap-out.
            solid *= self.cube_progress
            cloud *= self.cube_progress
        return {
            "cube_visible": self.cube_visible,
            "cube_progress": round(self.cube_progress, 4),
            "cube_exiting": self.cube_exiting,
            "object_id": self.object_id,
            "incoming_id": self.incoming_id,
            "cloud_id": self.cloud_id,
            "phase": self.phase,
            "solid": round(solid, 4),
            "cloud": round(cloud, 4),
        }


class ArcaneSession:
    """Authoritative interaction state. Gesture events only."""

    def __init__(self, sequence=OBJECT_SEQUENCE, confirm_frames=EXIT_CONFIRM_FRAMES):
        self.sequence = tuple(sequence)
        self.index = 0
        self.state = State.IDLE
        self.visuals = VisualLayers()
        self.confirm_frames = confirm_frames
        self._exit_count = 0
        self.events = []               # audit log: (kind, detail)

    # -- helpers --------------------------------------------------------------
    @property
    def current_object(self):
        return self.sequence[self.index]

    def _emit(self, kind, detail=None):
        self.events.append((kind, detail))

    def _set_state(self, next_state):
        previous = self.state
        self.state = next_state
        self._emit("state", f"{previous}->{next_state}")

    # -- gesture events (the only triggers) ----------------------------------
    def primary_activation(self):
        """Primary L-pose confirmed. Cube + first object = one event."""
        if self.state != State.IDLE:
            return False
        self.index = 0
        self.visuals.begin_entry(self.current_object)
        self._set_state(State.ACTIVATING)
        self._emit("summon", self.current_object)   # single coordinated event
        return True

    def secondary_open(self):
        """Viewer-right open palm: dissolve the current object, once."""
        if self.state != State.ACTIVE:
            return False
        self.visuals.begin_dissolve()
        self._set_state(State.DISSOLVING)
        self._emit("dissolve", self.current_object)
        return True

    def secondary_fist(self):
        """Viewer-right fist: materialize the NEXT object, once.

        Never exits the session — only the primary hand can do that.
        """
        if self.state != State.DISSOLVING:
            return False
        self.index = (self.index + 1) % len(self.sequence)
        self.visuals.begin_materialize(self.current_object)
        self._set_state(State.MATERIALIZING)
        self._emit("materialize", self.current_object)
        return True

    def primary_exit(self, frames_held=1):
        """Viewer-left deliberate curl/fist: end the whole session.

        `frames_held` is how many consecutive frames the tracker has seen the
        exit pose (2-4 frames = 67-133 ms, spec §17). Never a wall-clock
        timeout: the pose itself is what decides.
        """
        if self.state not in LIVE_STATES:
            self._exit_count = 0
            return False
        self._exit_count = max(self._exit_count + 1, int(frames_held))
        if self._exit_count < self.confirm_frames:
            return False
        self._exit_count = 0
        self.visuals.begin_exit()
        self._set_state(State.EXITING)
        self._emit("exit", None)
        return True

    def primary_release(self):
        """Primary hand left the exit pose before confirmation: keep session."""
        self._exit_count = 0

    # -- per-frame completion of gesture-started visuals ---------------------
    def update(self, dt):
        # Advance the visual interpolation FIRST so the session state reflects
        # this frame's progress (a one-frame lag here would add ~33 ms of
        # perceived latency to every transition).
        self.visuals.update(dt)
        if self.state == State.ACTIVATING and self.visuals.phase == Phase.SOLID:
            self._set_state(State.ACTIVE)
        elif self.state == State.MATERIALIZING and self.visuals.phase == Phase.SOLID:
            self._set_state(State.ACTIVE)
        elif self.state == State.EXITING and not self.visuals.cube_visible:
            self.visuals.complete_exit()
            self._set_state(State.IDLE)

    def snapshot(self):
        return {
            "state": self.state,
            "object": self.current_object if self.state != State.IDLE else None,
            "visuals": self.visuals.snapshot(),
            "events": list(self.events),
        }
