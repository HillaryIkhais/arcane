#!/usr/bin/env python3
"""ARCANE runtime driver tests — the TD per-frame loop, exercised in CPython.

These drive `runtime_driver.RuntimeDriver` exactly the way the `SESSION/frame`
Execute DAT drives it inside TouchDesigner: synthetic 30 FPS landmark rows in,
render flags out. They cover the wiring that the FSM tests cannot: role
assignment, tracker-frame hysteresis, the anchor, and the snapshot -> flag
mapping.

Run:
  /opt/anaconda3/bin/python3 -m pytest TouchDesigner/tests/test_runtime_driver.py -q
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "..", "scripts"))

import timing  # noqa: E402
from arcane_fsm import State  # noqa: E402
from runtime_driver import (  # noqa: E402
    PRIMARY_ROLE,
    SECONDARY_ROLE,
    RuntimeDriver,
    anchor_offset,
    hand_to_row,
    row_to_hand,
    synthetic_rows,
    visibility,
)
from synthetic_hands import landmarks_for  # noqa: E402

RENDER_FPS = 60.0
RENDER_DT = 1.0 / RENDER_FPS


def drive(driver, seconds, primary="none", secondary="none"):
    """Run at render rate for `seconds`; returns the last snapshot."""
    snap = None
    for _ in range(int(round(seconds * RENDER_FPS))):
        snap = driver.synth_step(primary, secondary, RENDER_DT)
    return snap


def drive_until(driver, predicate, primary="none", secondary="none", limit=3.0):
    """Run until predicate(snapshot); returns (render_frames, snapshot)."""
    for i in range(int(round(limit * RENDER_FPS))):
        snap = driver.synth_step(primary, secondary, RENDER_DT)
        if predicate(snap):
            return i + 1, snap
    raise AssertionError("predicate never became true within %.1f s" % limit)


def to_active(driver):
    """Drive to ACTIVE: primary L-pose held through the entry visual."""
    drive_until(driver, lambda s: s["state"] != State.IDLE, primary="point")
    drive_until(driver, lambda s: s["state"] == State.ACTIVE, primary="point")


def shifted(pose, dx, dy):
    """The named pose translated in image space (moves the palm centre)."""
    return [{"x": p["x"] + dx, "y": p["y"] + dy, "z": p["z"]}
            for p in landmarks_for(pose)]


class TestRowCodec(unittest.TestCase):
    """The INPUT/hands table is the only boundary with the tracker."""

    def test_round_trip(self):
        row = hand_to_row("left", landmarks_for("point"), 12)
        role, landmarks, frame = row_to_hand(row)
        self.assertEqual(role, "left")
        self.assertEqual(frame, "12")
        self.assertEqual(len(landmarks), 21)
        self.assertAlmostEqual(landmarks[0]["x"], 0.5)

    def test_short_row_is_not_a_hand(self):
        self.assertEqual(row_to_hand(["left"]), (None, None, None))
        self.assertEqual(row_to_hand(None), (None, None, None))

    def test_corrupt_landmarks_never_become_a_neutral_pose(self):
        # A numeric failure must read as "hand not observed", because a
        # hand forced to 'neutral' while the gate holds 'point' would emit a
        # spurious edge and could fire a command.
        row = hand_to_row("left", landmarks_for("point"), 3)
        row[4] = "not-a-number"
        role, landmarks, frame = row_to_hand(row)
        self.assertEqual(role, "left")
        self.assertIsNone(landmarks)
        self.assertEqual(frame, "3")

    def test_a_corrupt_frame_fires_nothing(self):
        driver = RuntimeDriver()
        bad = hand_to_row("left", landmarks_for("point"), 1)
        bad[4] = "oops"
        for _ in range(20):
            driver.feed([bad], RENDER_DT)
        self.assertEqual(driver.session.state, State.IDLE)
        self.assertFalse(visibility(driver.snapshot())["cube"])


class TestHysteresisUnit(unittest.TestCase):
    """The gate must count TRACKER frames, not 60 FPS render frames."""

    def test_same_tracker_frame_is_observed_once(self):
        driver = RuntimeDriver()
        rows = synthetic_rows(primary="point", tracker_frame=7)
        for _ in range(10):                     # one tracker frame, 10 renders
            driver.feed(rows, RENDER_DT)
        snap = driver.snapshot()
        self.assertEqual(snap["hands"][PRIMARY_ROLE]["pose"], "neutral")
        self.assertEqual(snap["state"], State.IDLE)

        # A NEW tracker frame supplies the second piece of evidence.
        snap = driver.feed(synthetic_rows(primary="point", tracker_frame=8),
                           RENDER_DT)
        self.assertEqual(snap["hands"][PRIMARY_ROLE]["pose"], "point")
        self.assertEqual(snap["state"], State.ACTIVATING)

    def test_two_render_frames_of_one_tracker_frame_do_not_confirm(self):
        driver = RuntimeDriver()
        rows = synthetic_rows(primary="point", tracker_frame=1)
        driver.feed(rows, RENDER_DT)
        driver.feed(rows, RENDER_DT)            # 2 renders, 1 tracker frame
        self.assertEqual(driver.session.state, State.IDLE)


class TestRecognitionLatency(unittest.TestCase):
    """Spec §25 A-E: gesture -> visible reaction <= 120 ms."""

    def test_activation_within_120ms(self):
        driver = RuntimeDriver()
        frames, snap = drive_until(driver, lambda s: s["state"] != State.IDLE,
                                   primary="point")
        self.assertEqual(snap["state"], State.ACTIVATING)
        self.assertLessEqual(frames * RENDER_DT * 1000.0, 120.0)
        # Cube and first object are summoned by ONE event: both are already
        # drawable on this very frame (zero stagger).
        flags = visibility(snap)
        self.assertTrue(flags["cube"])
        self.assertTrue(flags["objects"]["swan"])
        self.assertFalse(any(v for k, v in flags["objects"].items() if k != "swan"))

    def test_dissolve_starts_within_120ms(self):
        driver = RuntimeDriver()
        to_active(driver)
        frames, snap = drive_until(driver,
                                   lambda s: s["state"] == State.DISSOLVING,
                                   primary="point", secondary="open")
        self.assertLessEqual(frames * RENDER_DT * 1000.0, 120.0)

    def test_fist_materializes_within_120ms(self):
        driver = RuntimeDriver()
        to_active(driver)
        drive_until(driver, lambda s: s["state"] == State.DISSOLVING,
                    primary="point", secondary="open")
        frames, snap = drive_until(driver,
                                   lambda s: s["state"] == State.MATERIALIZING,
                                   primary="point", secondary="fist")
        self.assertLessEqual(frames * RENDER_DT * 1000.0, 120.0)
        self.assertEqual(snap["object"], "snoopy")

    def test_exit_recognized_within_120ms(self):
        driver = RuntimeDriver()
        to_active(driver)
        frames, snap = drive_until(driver,
                                   lambda s: s["state"] == State.EXITING,
                                   primary="fist")
        self.assertLessEqual(frames * RENDER_DT * 1000.0, 120.0)
        self.assertTrue(snap["visuals"]["cube_exiting"])


class TestFullArc(unittest.TestCase):
    """activate -> dissolve -> fist-next -> exit, entirely through the driver."""

    def setUp(self):
        self.driver = RuntimeDriver()
        self.trace = []                 # (state, flags, object_id)

    def record(self, snap):
        self.trace.append((snap["state"], visibility(snap), snap["object"]))

    def run_arc(self):
        d = self.driver
        for _ in range(6):              # idle, no hands
            self.record(d.synth_step("none", "none", RENDER_DT))
        drive_until(d, lambda s: s["state"] == State.ACTIVE, primary="point",
                    limit=1.0)
        # keep recording through the object change
        for _ in range(6):
            self.record(d.synth_step("point", "open", RENDER_DT))
        drive_until(d, lambda s: s["state"] == State.DISSOLVING,
                    primary="point", secondary="open")
        drive_until(d, lambda s: s["state"] == State.ACTIVE,
                    primary="point", secondary="fist", limit=1.5)
        for _ in range(6):
            self.record(d.synth_step("point", "none", RENDER_DT))
        drive_until(d, lambda s: s["state"] == State.EXITING, primary="fist")
        drive_until(d, lambda s: s["state"] == State.IDLE, primary="fist",
                    limit=1.5)
        for _ in range(6):
            self.record(d.synth_step("none", "none", RENDER_DT))

    def test_idle_is_camera_only(self):
        driver = RuntimeDriver()
        snap = drive(driver, 0.3)
        flags = visibility(snap)
        self.assertEqual(snap["state"], State.IDLE)
        self.assertFalse(flags["cube"])
        self.assertFalse(any(flags["objects"].values()))

    def test_arc_invariants(self):
        self.run_arc()
        trace = self.trace

        # 1. Camera-only before the first gesture and after the exit.
        first_live = next(i for i, (s, _, _) in enumerate(trace)
                          if s != State.IDLE)
        for state, flags, _ in trace[:first_live]:
            self.assertFalse(flags["cube"], state)
            self.assertFalse(any(flags["objects"].values()), state)

        # 2. The cube persists through EVERY live state (invariant 3): it is
        #    never dropped during a dissolve/materialize and never recreated.
        for state, flags, _ in trace:
            if state in (State.ACTIVATING, State.ACTIVE, State.DISSOLVING,
                         State.MATERIALIZING):
                self.assertTrue(flags["cube"], "cube lost during %s" % state)

        # 3. Exactly one object at a time, always (invariant 4).
        for state, flags, _ in trace:
            self.assertLessEqual(sum(flags["objects"].values()), 1, state)

        # 4. The object sequence is the deterministic one.
        seen = []
        for _, _, object_id in trace:
            if object_id and (not seen or seen[-1] != object_id):
                seen.append(object_id)
        self.assertEqual(seen, ["swan", "snoopy"])

        # 5. Back to camera-only at the end.
        state, flags, object_id = trace[-1]
        self.assertEqual(state, State.IDLE)
        self.assertFalse(flags["cube"])
        self.assertFalse(any(flags["objects"].values()))
        self.assertIsNone(object_id)

    def test_events_are_gesture_ordered(self):
        self.run_arc()
        kinds = [k for k, _ in self.driver.session.events if k != "state"]
        self.assertEqual(kinds, ["summon", "dissolve", "materialize", "exit"])

    def test_drain_events_is_exactly_once(self):
        driver = RuntimeDriver()
        drive_until(driver, lambda s: s["state"] != State.IDLE, primary="point")
        first = driver.drain_events()
        self.assertTrue(first)
        self.assertEqual(driver.drain_events(), [])      # already published


class TestRoleSafety(unittest.TestCase):
    """Spec §44: only the primary hand can end the session."""

    def test_secondary_fist_never_exits(self):
        driver = RuntimeDriver()
        to_active(driver)
        drive_until(driver, lambda s: s["state"] == State.DISSOLVING,
                    primary="point", secondary="open")
        # Secondary keeps fisting for a long time.
        for _ in range(60):
            snap = driver.synth_step("point", "fist", RENDER_DT)
        self.assertNotEqual(snap["state"], State.EXITING)
        self.assertNotEqual(snap["state"], State.IDLE)
        self.assertEqual(snap["state"], State.ACTIVE)
        self.assertEqual(snap["object"], "snoopy")

    def test_secondary_fist_with_no_primary_hand_never_exits(self):
        driver = RuntimeDriver()
        to_active(driver)
        drive_until(driver, lambda s: s["state"] == State.DISSOLVING,
                    primary="point", secondary="open")
        for _ in range(60):
            snap = driver.synth_step("none", "fist", RENDER_DT)
        self.assertEqual(snap["state"], State.ACTIVE)
        self.assertTrue(visibility(snap)["cube"])

    def test_primary_exit_needs_the_exit_pose_not_a_flicker(self):
        driver = RuntimeDriver()
        to_active(driver)
        # One tracker frame of fist is not enough to end the session.
        driver.synth_step("fist", "none", RENDER_DT)
        driver.synth_step("fist", "none", RENDER_DT)
        self.assertNotEqual(driver.session.state, State.EXITING)
        # Releasing the pose cancels the pending exit (no timeout involved).
        drive(driver, 0.3, primary="point")
        self.assertEqual(driver.session.state, State.ACTIVE)
        self.assertTrue(visibility(driver.snapshot())["cube"])


class TestNoTimeout(unittest.TestCase):
    """Spec §20/§21: time alone never changes interaction state."""

    def test_thirty_seconds_active_changes_nothing(self):
        driver = RuntimeDriver()
        to_active(driver)
        before = len(driver.session.events)
        snap = drive(driver, 30.0, primary="point")
        self.assertEqual(snap["state"], State.ACTIVE)
        self.assertEqual(len(driver.session.events), before)
        self.assertTrue(visibility(snap)["cube"])

    def test_absent_hand_holds_the_scene(self):
        driver = RuntimeDriver()
        to_active(driver)
        snap = drive(driver, 2.0, primary="none")
        self.assertEqual(snap["state"], State.ACTIVE)
        flags = visibility(snap)
        self.assertTrue(flags["cube"])
        self.assertTrue(flags["objects"]["swan"])


class TestAnchor(unittest.TestCase):
    """Continuous hand-relative placement: follow, never re-centre."""

    def test_anchor_tracks_the_palm(self):
        driver = RuntimeDriver()
        left = shifted("point", 0.0, 0.0)
        right = shifted("point", 0.2, 0.0)
        driver.feed([hand_to_row("left", left, 1)], RENDER_DT)
        first = dict(driver.snapshot()["anchor"])
        driver.feed([hand_to_row("left", right, 2)], RENDER_DT)
        second = dict(driver.snapshot()["anchor"])
        self.assertTrue(first["present"])
        self.assertTrue(second["present"])
        self.assertGreater(second["x"], first["x"])      # follows the hand
        self.assertAlmostEqual(second["y"], first["y"], places=5)

    def test_hand_absent_holds_the_last_position(self):
        driver = RuntimeDriver()
        driver.feed([hand_to_row("left", shifted("point", 0.15, 0.0), 1)],
                    RENDER_DT)
        held = dict(driver.snapshot()["anchor"])
        for frame in range(2, 30):
            driver.feed([], RENDER_DT)                  # hand gone
        after = dict(driver.snapshot()["anchor"])
        self.assertFalse(after["present"])
        self.assertEqual(after["x"], held["x"])          # no snap-back
        self.assertEqual(after["y"], held["y"])

    def test_anchor_is_not_recentred_by_an_object_change(self):
        driver = RuntimeDriver()
        to_active(driver)

        # Hold ONE off-centre hand position through the entire object change:
        # the primary landmarks never move, so the anchor must never move.
        frame = [500]

        def pump(predicate, secondary="none", limit=150):
            for _ in range(limit):
                frame[0] += 1
                rows = [hand_to_row("left",
                                    shifted("point", 0.1, 0.05), frame[0])]
                sec = landmarks_for(secondary)
                if sec is not None:
                    rows.append(hand_to_row("right", sec, frame[0]))
                snap = driver.feed(rows, RENDER_DT)
                if predicate(snap):
                    return snap
            raise AssertionError("state never reached")

        pump(lambda s: True)                    # move the hand once
        before = dict(driver.snapshot()["anchor"])
        self.assertGreater(before["x"], 0.5)

        pump(lambda s: s["state"] == State.DISSOLVING, secondary="open")
        pump(lambda s: s["state"] == State.ACTIVE, secondary="fist")
        after = dict(driver.snapshot()["anchor"])
        self.assertEqual(after["x"], before["x"])
        self.assertEqual(after["y"], before["y"])

    def test_anchor_offset_maps_into_world_space(self):
        driver = RuntimeDriver()
        driver.feed([hand_to_row("left", landmarks_for("point"), 1)], RENDER_DT)
        offset = anchor_offset(driver.snapshot())
        self.assertIsNotNone(offset)
        dx, dy = offset
        # The default pose's palm centre is (0.524, 0.712): right of the
        # image centre and below it, so world x is + and world y is -.
        self.assertGreater(dx, 0.0)
        self.assertLess(dy, 0.0)

    def test_no_hand_means_no_offset(self):
        driver = RuntimeDriver()
        self.assertIsNone(anchor_offset(driver.synth_step("none", "none",
                                                          RENDER_DT)))


class TestVisibilityMapping(unittest.TestCase):
    """The pure snapshot -> flag function the TD layer applies."""

    def snap(self, **visuals):
        base = {"cube_visible": False, "cube_progress": 0.0,
                "cube_exiting": False, "object_id": None, "incoming_id": None,
                "cloud_id": None, "phase": "absent", "solid": 0.0,
                "cloud": 0.0}
        base.update(visuals)
        return {"visuals": base}

    def test_idle_is_empty(self):
        flags = visibility(self.snap())
        self.assertFalse(flags["cube"])
        self.assertFalse(any(flags["objects"].values()))

    def test_cube_without_object(self):
        flags = visibility(self.snap(cube_visible=True, cube_progress=0.5))
        self.assertTrue(flags["cube"])
        self.assertFalse(any(flags["objects"].values()))

    def test_single_object(self):
        flags = visibility(self.snap(cube_visible=True, cube_progress=1.0,
                                     object_id="dragon", phase="solid",
                                     solid=1.0))
        self.assertTrue(flags["objects"]["dragon"])
        self.assertEqual(sum(flags["objects"].values()), 1)

    def test_forming_counts_even_at_zero_solid(self):
        # The summon frame has solid exactly 0; the object must already be
        # drawable or the cube would lead it by a frame.
        flags = visibility(self.snap(cube_visible=True, cube_progress=0.08,
                                     object_id="swan", phase="forming",
                                     solid=0.0, cloud=0.0))
        self.assertTrue(flags["objects"]["swan"])

    def test_cloud_phase_replaces_the_model_with_its_cloud(self):
        # During CLOUD the solid form is gone; the object is represented only
        # by its particle cloud. Leaving the model on would show a ghost model
        # behind the stipple (observed in the first capture pass).
        flags = visibility(self.snap(cube_visible=True, cube_progress=1.0,
                                     object_id="swan", cloud_id="swan",
                                     phase="cloud", solid=0.0, cloud=1.0))
        self.assertFalse(flags["objects"]["swan"])
        self.assertTrue(flags["clouds"]["swan"])

    def test_materialize_keeps_the_outgoing_cloud(self):
        # The incoming model grows in while the OUTGOING cloud is still
        # present, so cloud_id trails object_id through the overlap.
        flags = visibility(self.snap(cube_visible=True, cube_progress=1.0,
                                     object_id="snoopy", cloud_id="swan",
                                     phase="forming_next", solid=0.6,
                                     cloud=0.5))
        self.assertTrue(flags["objects"]["snoopy"])
        self.assertFalse(flags["objects"]["swan"])
        self.assertTrue(flags["clouds"]["swan"])
        self.assertFalse(flags["clouds"]["snoopy"])

    def test_cube_progress_below_threshold_is_off(self):
        flags = visibility(self.snap(cube_visible=True, cube_progress=0.005))
        self.assertFalse(flags["cube"])

    def test_hidden_object_never_leaks(self):
        flags = visibility(self.snap(cube_visible=True, cube_progress=1.0,
                                     object_id="swan", phase="solid",
                                     solid=1.0))
        for name in ("snoopy", "flowers", "dragon"):
            self.assertFalse(flags["objects"][name])


if __name__ == "__main__":
    unittest.main(verbosity=2)
