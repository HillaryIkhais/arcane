#!/usr/bin/env python3
"""ARCANE TouchDesigner interaction tests.

These run in plain CPython (no TouchDesigner needed) against the ported
logic in ../scripts. They encode the acceptance criteria from
docs/reference_analysis.md and the build instruction §25/§37-38:

  A  gesture -> cube visible            <= 120 ms
  B  gesture -> first object appearing  <= 120 ms
  C  open palm -> dissolve starts       <= 120 ms
  D  fist -> next object forming        <= 120 ms
  E  exit -> cube begins disappearing   <= 120 ms
  F  exit -> camera-only                250-500 ms
  dissolve 200-450 ms, materialize 250-500 ms, full change 500-900 ms

Run:
  /opt/anaconda3/bin/python3 -u TouchDesigner/tests/test_arcane.py
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

import timing  # noqa: E402
from arcane_fsm import ArcaneSession, Phase, State  # noqa: E402
from gesture_geometry import (  # noqa: E402
    PoseGate,
    activation_pose,
    analyze_hand,
    classify_gesture,
)
# One shared fixture: the same synthetic hands drive these tests and the
# in-TD synthetic source (INPUT/synth), so a pose name means the same
# geometry everywhere.
from synthetic_hands import fake_landmarks  # noqa: E402

FPS = 30.0
FRAME = 1.0 / FPS


def ms(frames):
    """Frames -> milliseconds at 30 FPS."""
    return frames * 1000.0 / FPS


def advance(session, seconds, step=FRAME):
    """Step the session in real frame increments; returns frames elapsed."""
    frames = 0
    remaining = seconds
    while remaining > 1e-9:
        session.update(min(step, remaining))
        remaining -= step
        frames += 1
    return frames


class TestGestureGeometry(unittest.TestCase):
    def test_activation_pose_accepts_clean_L(self):
        metrics = analyze_hand(fake_landmarks(index_extended=True, thumb_out=True,
                                              fingers_down=True))
        pose = activation_pose(metrics)
        self.assertTrue(pose["extended"], pose)
        self.assertGreaterEqual(pose["confidence"], 0.65)

    def test_activation_pose_rejects_tucked_thumb(self):
        metrics = analyze_hand(fake_landmarks(index_extended=True, thumb_out=False,
                                              fingers_down=True))
        self.assertFalse(activation_pose(metrics)["extended"])

    def test_activation_pose_rejects_open_palm(self):
        metrics = analyze_hand(fake_landmarks(index_extended=True, thumb_out=True,
                                              fingers_down=False))
        self.assertFalse(activation_pose(metrics)["extended"])

    def test_activation_pose_rejects_fist(self):
        metrics = analyze_hand(fake_landmarks(index_extended=False, thumb_out=False,
                                              fingers_down=False))
        self.assertFalse(activation_pose(metrics)["extended"])

    def test_open_palm_never_classifies_as_activation(self):
        # Spec §44: a plain open palm must never satisfy the L pose.
        metrics = analyze_hand(fake_landmarks(index_extended=True, thumb_out=True,
                                              fingers_down=False))
        result = classify_gesture(metrics)
        self.assertNotEqual(result["pose"], "point")

    def test_open_palm_requires_all_four_fingers(self):
        metrics = analyze_hand(fake_landmarks(index_extended=True, thumb_out=False,
                                              fingers_down=False))
        self.assertEqual(metrics["extended_count"], 4)
        self.assertEqual(classify_gesture(metrics)["pose"], "open")

    def test_fist_requires_closed_fingers(self):
        # A true fist: index curled AND middle/ring/pinky folded down.
        metrics = analyze_hand(fake_landmarks(index_extended=False, thumb_out=False,
                                              fingers_down=True))
        self.assertEqual(metrics["extended_count"], 0)
        self.assertEqual(classify_gesture(metrics)["pose"], "fist")

    def test_hysteresis_band_is_67_to_133_ms(self):
        # Spec §17: temporal stabilization must live inside 2-4 frames @30 FPS.
        for value in (timing.GESTURE_CONFIRM_FRAMES,
                      timing.ACTIVATION_CONFIRM_FRAMES,
                      timing.EXIT_CONFIRM_FRAMES):
            self.assertGreaterEqual(value, 2)
            self.assertLessEqual(value, 4)
            self.assertLessEqual(ms(value), 133.4)


class TestPoseGate(unittest.TestCase):
    """Spec §17 + §45: short confirmation, one-shot edges."""

    def test_confirms_after_2_consecutive_frames(self):
        gate = PoseGate()
        self.assertIsNone(gate.push("point"))     # frame 1: candidate only
        edge = gate.push("point")                # frame 2: confirmed
        self.assertEqual(edge, ("neutral", "point"))

    def test_recognition_latency_within_120ms(self):
        gate = PoseGate(timing.GESTURE_CONFIRM_FRAMES)
        frames = 0
        edge = None
        while edge is None and frames < 10:
            frames += 1
            edge = gate.push("point")
        self.assertIsNotNone(edge)
        self.assertLessEqual(ms(frames), 120.0)

    def test_flicker_does_not_change_confirmation(self):
        gate = PoseGate(2)
        gate.push("point")
        gate.push("point")
        self.assertEqual(gate.confirmed, "point")
        # A single dropped/odd frame must not flip the confirmed pose.
        gate.push("neutral")
        self.assertEqual(gate.confirmed, "point")
        gate.push("point")
        self.assertEqual(gate.confirmed, "point")

    def test_edge_fires_once_while_pose_held(self):
        # Spec §6/§45: holding a pose must not re-trigger.
        gate = PoseGate(2)
        gate.push("open")
        self.assertEqual(gate.push("open"), ("neutral", "open"))
        for _ in range(30):                       # held for a full second
            self.assertIsNone(gate.push("open"))

    def test_reentry_fires_again(self):
        gate = PoseGate(2)
        gate.push("open")
        gate.push("open")
        gate.push("neutral")
        gate.push("neutral")                      # left the pose
        self.assertIsNone(gate.push("open"))      # 1st re-entry frame
        self.assertEqual(gate.push("open"), ("neutral", "open"))


class TestActivationLatency(unittest.TestCase):
    """Spec §25 A/B: gesture recognition -> cube / first object <= 120 ms."""

    def setUp(self):
        self.session = ArcaneSession()

    def test_a_gesture_to_cube_visible_within_120ms(self):
        # Recognition = 2 confirm frames (~67 ms); the cube is commanded on
        # the same frame the event fires, and starts drawing one frame later.
        self.assertLessEqual(ms(timing.ACTIVATION_CONFIRM_FRAMES + 1), 120.0)
        self.session.primary_activation()
        snap = self.session.visuals.snapshot()
        self.assertTrue(snap["cube_visible"])
        advance(self.session, FRAME)
        self.assertGreater(self.session.visuals.snapshot()["cube_progress"], 0.0)

    def test_b_first_object_begins_appearing_same_event(self):
        self.session.primary_activation()
        snap = self.session.visuals.snapshot()
        self.assertEqual(snap["object_id"], "swan")
        self.assertEqual(snap["phase"], Phase.FORMING)
        self.assertTrue(snap["cube_visible"])
        # One frame later both layers are already drawing.
        advance(self.session, FRAME)
        self.assertGreater(self.session.visuals.snapshot()["solid"], 0.0)

    def test_cube_and_object_have_zero_stagger(self):
        # Both are commanded by ONE event and start drawing on the SAME
        # frame: no code path can delay the object behind the cube (§2).
        self.session.primary_activation()
        snap = self.session.visuals.snapshot()
        self.assertTrue(snap["cube_visible"])
        self.assertIsNotNone(snap["object_id"])
        self.assertEqual(snap["phase"], Phase.FORMING)
        advance(self.session, FRAME)
        snap = self.session.visuals.snapshot()
        self.assertGreater(snap["cube_progress"], 0.0)   # cube drawing
        self.assertGreater(snap["solid"], 0.0)           # object drawing too

    def test_no_artificial_staging_delay(self):
        # environmentEnterMs=180 must not exist: ACTIVE is reached with no
        # timer other than the entry interpolation itself.
        self.session.primary_activation()
        advance(self.session, timing.ENTRY_VISUAL_S + FRAME)
        self.assertEqual(self.session.state, State.ACTIVE)

    def test_entry_visual_duration_is_reference_class(self):
        # Reference: entry complete ~200 ms (0.90 -> 1.00 s).
        self.assertLessEqual(timing.ENTRY_VISUAL_S, 0.25)


class TestObjectSwitching(unittest.TestCase):
    """Spec §25 C/D + §11-16: dissolve / materialize / overlap."""

    def setUp(self):
        self.session = ArcaneSession()
        self.session.primary_activation()
        advance(self.session, timing.ENTRY_VISUAL_S + FRAME)
        self.assertEqual(self.session.state, State.ACTIVE)

    def test_c_open_palm_dissolves_within_120ms(self):
        self.assertLessEqual(ms(timing.GESTURE_CONFIRM_FRAMES), 120.0)
        self.assertTrue(self.session.secondary_open())
        self.assertEqual(self.session.state, State.DISSOLVING)
        # Command is immediate: dissolve progress starts on the event frame.
        self.assertEqual(self.session.visuals.phase, Phase.DISSOLVING)
        self.assertEqual(self.session.visuals.phase_t, 0.0)

    def test_dissolve_duration_200_to_450ms(self):
        self.assertGreaterEqual(timing.DISSOLVE_S * 1000, 200.0)
        self.assertLessEqual(timing.DISSOLVE_S * 1000, 450.0)
        self.session.secondary_open()
        advance(self.session, timing.DISSOLVE_S - FRAME)
        self.assertEqual(self.session.visuals.phase, Phase.DISSOLVING)
        advance(self.session, 2 * FRAME)
        self.assertEqual(self.session.visuals.phase, Phase.CLOUD)

    def test_open_palm_is_one_shot_while_held(self):
        self.session.secondary_open()
        t_before = self.session.visuals.phase_t
        advance(self.session, 0.10)
        phase_before = self.session.visuals.phase
        # Still the same state machine state: a held pose cannot re-fire.
        self.assertFalse(self.session.secondary_open())
        self.assertEqual(self.session.visuals.phase, phase_before)
        self.assertGreater(self.session.visuals.phase_t, t_before)

    def test_d_fist_materializes_next_within_120ms(self):
        self.assertLessEqual(ms(timing.GESTURE_CONFIRM_FRAMES), 120.0)
        self.session.secondary_open()
        advance(self.session, timing.DISSOLVE_S + FRAME)
        self.assertTrue(self.session.secondary_fist())
        self.assertEqual(self.session.state, State.MATERIALIZING)
        snap = self.session.visuals.snapshot()
        self.assertEqual(snap["object_id"], "snoopy")
        self.assertEqual(snap["incoming_id"], "snoopy")
        self.assertEqual(snap["cloud_id"], "swan")
        self.assertEqual(snap["phase"], Phase.FORMING_NEXT)

    def test_materialize_duration_250_to_500ms(self):
        self.assertGreaterEqual(timing.MATERIALIZE_S * 1000, 250.0)
        self.assertLessEqual(timing.MATERIALIZE_S * 1000, 500.0)

    def test_materialize_starts_before_cloud_clears(self):
        # Spec §11: the next object forms while the cloud is still present —
        # this overlap is what removes the dead time between objects.
        self.session.secondary_open()
        advance(self.session, timing.DISSOLVE_S + FRAME)
        self.session.secondary_fist()
        advance(self.session, FRAME)             # one frame into materialize
        snap = self.session.visuals.snapshot()
        self.assertGreater(snap["cloud"], 0.0)    # cloud still visible
        self.assertGreater(snap["solid"], 0.0)    # incoming already forming
        self.assertGreater(timing.MATERIALIZE_OVERLAP_S, 0.0)

    def test_full_transition_500_to_900ms(self):
        self.session.secondary_open()
        elapsed = 0.0
        while self.session.visuals.phase != Phase.CLOUD:
            self.session.update(FRAME)
            elapsed += FRAME
        self.session.secondary_fist()
        while self.session.state == State.MATERIALIZING:
            self.session.update(FRAME)
            elapsed += FRAME
        total_ms = elapsed * 1000
        self.assertGreaterEqual(total_ms, 500.0 - FRAME * 1000)
        self.assertLessEqual(total_ms, 900.0)

    def test_sequence_is_deterministic(self):
        expected = ["snoopy", "flowers", "dragon", "swan"]
        for want in expected:
            self.session.secondary_open()
            advance(self.session, timing.DISSOLVE_S + FRAME)
            self.session.secondary_fist()
            advance(self.session, timing.MATERIALIZE_S + FRAME)
            self.assertEqual(self.session.current_object, want)
            self.assertEqual(self.session.state, State.ACTIVE)

    def test_fist_never_exits_the_session(self):
        # Spec §44: the secondary fist means NEXT OBJECT, never shutdown.
        for _ in range(6):
            self.session.secondary_open()
            advance(self.session, timing.DISSOLVE_S + FRAME)
            self.session.secondary_fist()
            self.assertNotEqual(self.session.state, State.EXITING)
            self.assertNotEqual(self.session.state, State.IDLE)
            advance(self.session, timing.MATERIALIZE_S + FRAME)
        self.assertEqual(self.session.state, State.ACTIVE)
        self.assertTrue(self.session.visuals.cube_visible)

    def test_cube_is_never_recreated_during_switches(self):
        for _ in range(3):
            self.session.secondary_open()
            advance(self.session, timing.DISSOLVE_S + FRAME)
            self.session.secondary_fist()
            advance(self.session, timing.MATERIALIZE_S + FRAME)
        # Same cube, still fully drawn, never restarted or relocated.
        self.assertTrue(self.session.visuals.cube_visible)
        self.assertFalse(self.session.visuals.cube_exiting)
        self.assertEqual(self.session.visuals.cube_progress, 1.0)

    def test_anchor_is_never_recentred_by_the_fsm(self):
        # The session layer stores no transform at all, so no code path can
        # re-centre: `newObject.position.set(0,0,0)` has nothing to write to.
        # The spatial anchor itself lives in the TD tracking loop and is only
        # ever written by primary-hand input (spec §13-14).
        self.session.secondary_open()
        advance(self.session, timing.DISSOLVE_S + FRAME)
        self.session.secondary_fist()
        advance(self.session, timing.MATERIALIZE_S + FRAME)
        snap = self.session.visuals.snapshot()
        for key in ("position", "recenter", "teleport", "origin"):
            self.assertNotIn(key, snap)


class TestPrimaryExit(unittest.TestCase):
    """Spec §25 E/F + §18-20: exit is gesture-driven, fast, and total."""

    def make_active(self):
        session = ArcaneSession()
        session.primary_activation()
        advance(session, timing.ENTRY_VISUAL_S + FRAME)
        return session

    def test_e_exit_begins_within_120ms(self):
        session = self.make_active()
        fired = False
        for _ in range(timing.EXIT_CONFIRM_FRAMES):
            fired = session.primary_exit(1) or fired
        self.assertTrue(fired)
        self.assertEqual(session.state, State.EXITING)
        # The cube starts shrinking on the very frame exit is confirmed.
        self.assertTrue(session.visuals.cube_exiting)
        self.assertLessEqual(ms(timing.EXIT_CONFIRM_FRAMES), 120.0)

    def test_f_exit_to_camera_only_250_to_500ms(self):
        session = self.make_active()
        for _ in range(timing.EXIT_CONFIRM_FRAMES):
            session.primary_exit(1)
        self.assertEqual(session.state, State.EXITING)
        elapsed = 0.0
        while session.state != State.IDLE:
            session.update(FRAME)
            elapsed += FRAME
        total_ms = (ms(timing.EXIT_CONFIRM_FRAMES) + elapsed * 1000)
        self.assertGreaterEqual(total_ms, 250.0)
        self.assertLessEqual(total_ms, 500.0)

    def test_object_and_cube_leave_together(self):
        session = self.make_active()
        for _ in range(timing.EXIT_CONFIRM_FRAMES):
            session.primary_exit(1)
        # First exit frame: BOTH layers are already shutting down.
        snap = session.visuals.snapshot()
        self.assertTrue(snap["cube_exiting"])
        advance(session, FRAME)
        snap = session.visuals.snapshot()
        self.assertLess(snap["solid"], 1.0)       # object shrinking too
        self.assertLess(snap["cube_progress"], 1.0)
        # And they finish together: nothing is left behind.
        advance(session, timing.EXIT_VISUAL_S + 2 * FRAME)
        snap = session.visuals.snapshot()
        self.assertFalse(snap["cube_visible"])
        self.assertIsNone(snap["object_id"])
        self.assertEqual(snap["phase"], Phase.ABSENT)
        self.assertEqual(snap["cloud"], 0.0)

    def test_no_timeout_drives_state(self):
        # Spec §20: sitting in ACTIVE for a long time must change nothing.
        session = self.make_active()
        events_before = len(session.events)
        advance(session, 30.0)                    # 30 s with no gesture
        self.assertEqual(session.state, State.ACTIVE)
        self.assertTrue(session.visuals.cube_visible)
        self.assertEqual(session.visuals.phase, Phase.SOLID)
        self.assertEqual(len(session.events), events_before)

    def test_incomplete_exit_pose_keeps_session(self):
        session = self.make_active()
        session.primary_exit(1)                   # one frame only
        session.primary_release()                 # hand relaxed in time
        advance(session, 0.5)
        self.assertEqual(session.state, State.ACTIVE)
        self.assertTrue(session.visuals.cube_visible)

    def test_exit_recognition_uses_frames_not_wall_clock(self):
        # Two different frame counts must produce identical behaviour: the
        # gate counts pose frames, never elapsed milliseconds.
        a = ArcaneSession()
        b = ArcaneSession()
        for s in (a, b):
            s.primary_activation()
            advance(s, timing.ENTRY_VISUAL_S + FRAME)
        for _ in range(timing.EXIT_CONFIRM_FRAMES):
            a.primary_exit(1)
        b.primary_exit(timing.EXIT_CONFIRM_FRAMES)  # tracker reports 2 at once
        self.assertEqual(a.state, State.EXITING)
        self.assertEqual(b.state, State.EXITING)


class TestStateSafety(unittest.TestCase):
    def test_idle_ignores_switch_commands(self):
        session = ArcaneSession()
        self.assertFalse(session.secondary_open())
        self.assertFalse(session.secondary_fist())
        self.assertEqual(session.state, State.IDLE)

    def test_fist_ignored_unless_dissolved(self):
        session = ArcaneSession()
        session.primary_activation()
        advance(session, timing.ENTRY_VISUAL_S + FRAME)
        self.assertFalse(session.secondary_fist())   # nothing dissolved yet
        self.assertEqual(session.current_object, "swan")
        self.assertEqual(session.state, State.ACTIVE)

    def test_double_activation_is_ignored(self):
        session = ArcaneSession()
        self.assertTrue(session.primary_activation())
        self.assertFalse(session.primary_activation())
        self.assertEqual(session.state, State.ACTIVATING)

    def test_exit_ignored_from_idle(self):
        session = ArcaneSession()
        self.assertFalse(session.primary_exit(1))
        self.assertEqual(session.state, State.IDLE)

    def test_update_never_changes_state_without_events(self):
        # Spec §21: no automatic cycling or spawning on timers.
        session = ArcaneSession()
        session.primary_activation()
        advance(session, 10.0)
        events_after_entry = len(session.events)
        advance(session, 60.0)
        self.assertEqual(len(session.events), events_after_entry)
        self.assertEqual(session.state, State.ACTIVE)


class TestTimingBudget(unittest.TestCase):
    def test_all_targets_documented_and_met(self):
        self.assertLessEqual(ms(timing.GESTURE_CONFIRM_FRAMES), 120.0)
        self.assertGreaterEqual(timing.DISSOLVE_S * 1000, 200.0)
        self.assertLessEqual(timing.DISSOLVE_S * 1000, 450.0)
        self.assertGreaterEqual(timing.MATERIALIZE_S * 1000, 250.0)
        self.assertLessEqual(timing.MATERIALIZE_S * 1000, 500.0)
        self.assertGreaterEqual(timing.EXIT_VISUAL_S * 1000, 250.0)
        self.assertLessEqual(timing.EXIT_VISUAL_S * 1000, 500.0)
        perceived = (timing.DISSOLVE_S + timing.MATERIALIZE_S
                     - timing.MATERIALIZE_OVERLAP_S) * 1000
        # Real margin on both sides: 530 ms, not a boundary-hugging 500.
        self.assertGreaterEqual(perceived, 520.0)
        self.assertLessEqual(perceived, 880.0)

    def test_no_interaction_constant_is_a_wall_clock_exit(self):
        # The only timeouts allowed are recovery paths for tracking loss
        # (spec §20 + §43), never an exit command.
        self.assertGreater(timing.TRACKING_GRACE_S, 0.0)
        self.assertGreater(timing.IDLE_TIMEOUT_S, 0.0)
        for name in ("ENTRY_VISUAL_S", "DISSOLVE_S", "MATERIALIZE_S",
                     "EXIT_VISUAL_S"):
            self.assertGreater(getattr(timing, name), 0.0)

    def test_sequence_order(self):
        self.assertEqual(timing.OBJECT_SEQUENCE,
                         ("swan", "snoopy", "flowers", "dragon"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
