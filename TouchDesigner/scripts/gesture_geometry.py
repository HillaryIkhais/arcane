"""Landmark gesture geometry for ARCANE — ported from src/gestureMath.js.

Pure Python, no TouchDesigner imports: this module runs unchanged inside
TouchDesigner's Python (via TDMCP execute_code) and in plain CPython for unit
tests. MediaPipe provides 21 normalized landmarks per hand; everything here is
measured in palm-relative units so hand size and lens distance do not change
any decision.
"""
import math

from timing import (
    ACTIVATION_FOLDED_MAX_SCORE,
    ACTIVATION_INDEX_MIN_SCORE,
    ACTIVATION_LATERAL_MIN,
    ACTIVATION_SEPARATION_MIN,
    FIST_ENTER_FRAMES,
    FIST_EXIT_FRAMES,
    OPEN_ENTER_FRAMES,
    OPEN_EXIT_FRAMES,
    PINCH_OFF_RATIO,
    PINCH_ON_RATIO,
)

WRIST, THUMB_TIP = 0, 4
INDEX_MCP, INDEX_PIP, INDEX_TIP = 5, 6, 8
MIDDLE_MCP, MIDDLE_TIP = 9, 12
RING_TIP = 16
PINKY_MCP, PINKY_TIP = 17, 20

FINGER_CHAINS = (
    (INDEX_MCP, INDEX_PIP, INDEX_TIP),
    (MIDDLE_MCP, 10, MIDDLE_TIP),
    (13, 14, RING_TIP),
    (PINKY_MCP, 18, PINKY_TIP),
)
PALM_IDS = (WRIST, INDEX_MCP, MIDDLE_MCP, 13, PINKY_MCP)


def clamp01(value):
    return 0.0 if value < 0 else 1.0 if value > 1 else float(value)


def distance3d(a, b):
    return math.sqrt(
        (a["x"] - b["x"]) ** 2
        + (a["y"] - b["y"]) ** 2
        + ((a.get("z") or 0.0) - (b.get("z") or 0.0)) ** 2
    )


def palm_center(landmarks):
    count = len(PALM_IDS)
    x = sum(landmarks[i]["x"] for i in PALM_IDS) / count
    y = sum(landmarks[i]["y"] for i in PALM_IDS) / count
    z = sum((landmarks[i].get("z") or 0.0) for i in PALM_IDS) / count
    return {"x": x, "y": y, "z": z}


def analyze_hand(landmarks):
    """Per-finger extension scores, pinch ratio and thumb geometry."""
    if not isinstance(landmarks, (list, tuple)) or len(landmarks) < 21:
        raise TypeError("A hand requires at least 21 MediaPipe landmarks.")

    wrist = landmarks[WRIST]
    thumb_tip = landmarks[THUMB_TIP]
    index_mcp = landmarks[INDEX_MCP]
    pinky_mcp = landmarks[PINKY_MCP]

    palm_width = max(distance3d(index_mcp, pinky_mcp), 0.001)
    pinch_ratio = distance3d(thumb_tip, landmarks[INDEX_TIP]) / palm_width

    finger_scores = []
    for mcp_i, pip_i, tip_i in FINGER_CHAINS:
        wrist_to_pip = distance3d(wrist, landmarks[pip_i])
        wrist_to_tip = distance3d(wrist, landmarks[tip_i])
        straightness = wrist_to_tip / max(wrist_to_pip, 0.001)
        spread = distance3d(landmarks[tip_i], landmarks[mcp_i]) / palm_width
        straight_score = clamp01((straightness - 1.02) / 0.12)
        spread_score = clamp01((spread - 0.72) / 0.22)
        finger_scores.append(straight_score * 0.55 + spread_score * 0.45)

    extended_fingers = [score >= 0.5 for score in finger_scores]
    extension_score = sum(finger_scores) / len(finger_scores)

    folded_tips = [landmarks[MIDDLE_TIP], landmarks[RING_TIP], landmarks[PINKY_TIP]]
    lateral = distance3d(thumb_tip, pinky_mcp) / palm_width
    separation = min(distance3d(thumb_tip, tip) for tip in folded_tips) / palm_width

    return {
        "pinch_ratio": pinch_ratio,
        "palm_width": palm_width,
        "finger_scores": finger_scores,
        "extension_score": extension_score,
        "extended_fingers": extended_fingers,
        "extended_count": sum(extended_fingers),
        "thumb": {
            "lateral": lateral,
            "separation": separation,
            "extended": lateral >= ACTIVATION_LATERAL_MIN
            and separation >= ACTIVATION_SEPARATION_MIN,
        },
    }


def activation_pose(metrics, pinch_was_active=False):
    """The L pose: index extended, middle/ring/pinky curled, thumb out sideways.

    Evaluated from raw geometry, not generic finger counts, and strict where it
    must be: a tucked thumb is a plain point, never an activation.
    """
    if pinch_was_active:
        pinching = metrics["pinch_ratio"] < PINCH_OFF_RATIO
    else:
        pinching = metrics["pinch_ratio"] < PINCH_ON_RATIO

    fingers = metrics["finger_scores"]
    thumb = metrics["thumb"]
    extended = (
        not pinching
        and fingers[0] >= ACTIVATION_INDEX_MIN_SCORE
        and fingers[1] <= ACTIVATION_FOLDED_MAX_SCORE
        and fingers[2] <= ACTIVATION_FOLDED_MAX_SCORE
        and fingers[3] <= ACTIVATION_FOLDED_MAX_SCORE
        and thumb["lateral"] >= ACTIVATION_LATERAL_MIN
        and thumb["separation"] >= ACTIVATION_SEPARATION_MIN
    )
    if extended:
        confidence = clamp01(
            min(
                0.7 + 0.3 * fingers[0],
                0.65 + (thumb["lateral"] - ACTIVATION_LATERAL_MIN) / 0.6,
                0.65 + (thumb["separation"] - ACTIVATION_SEPARATION_MIN) / 0.5,
            )
        )
    else:
        confidence = 0.0
    return {"pinching": pinching, "extended": extended, "confidence": confidence}


def classify_gesture(metrics, pinch_was_active=False, previous_pose="neutral"):
    """Pose with enter/exit hysteresis: 'neutral' | 'point' | 'open' | 'fist'.

    'point' is the activation/L pose. An intentional open→fist change is
    recognized immediately; flicker is suppressed by the frame counts.
    """
    if pinch_was_active:
        pinching = metrics["pinch_ratio"] < PINCH_OFF_RATIO
    else:
        pinching = metrics["pinch_ratio"] < PINCH_ON_RATIO

    count = metrics["extended_count"]
    activation = activation_pose(metrics, pinch_was_active)

    if pinching:
        pose = "neutral"
    elif activation["extended"]:
        pose = "point"
    elif previous_pose == "point":
        if count >= FIST_EXIT_FRAMES + 1:
            pose = "open"
        elif count <= FIST_ENTER_FRAMES:
            pose = "fist"
        else:
            pose = "point"
    elif previous_pose == "open" and count <= OPEN_EXIT_FRAMES:
        pose = "fist" if count <= FIST_ENTER_FRAMES else "neutral"
    elif previous_pose == "fist" and count >= FIST_EXIT_FRAMES:
        pose = "open" if count >= OPEN_ENTER_FRAMES else "neutral"
    elif previous_pose not in ("open", "fist"):
        if count >= OPEN_ENTER_FRAMES:
            pose = "open"
        elif count <= FIST_ENTER_FRAMES:
            pose = "fist"
        else:
            pose = "neutral"
    else:
        pose = previous_pose

    if pose == "open":
        confidence = clamp01(metrics["extension_score"])
    elif pose == "fist":
        confidence = clamp01(1.0 - metrics["extension_score"])
    elif pose == "point":
        confidence = activation["confidence"]
    else:
        confidence = 0.0
    return {"pinching": pinching, "pose": pose, "confidence": confidence}


class PoseGate:
    """Temporal confirmation for raw poses (spec §17).

    A raw pose must be observed for `confirm_frames` consecutive frames before
    it becomes the confirmed pose. At 30 FPS, 2-4 frames = 67-133 ms: enough
    to kill accidental triggers, never a perceptible hold.

    Returns the (from, to) edge exactly once per change, so command handlers
    can fire one-shot on the edge instead of re-triggering every frame while
    the gesture is held (spec §6, §45).
    """

    def __init__(self, confirm_frames=2):
        from timing import GESTURE_CONFIRM_FRAMES
        self.confirm_frames = int(confirm_frames or GESTURE_CONFIRM_FRAMES)
        self.confirmed = "neutral"
        self._candidate = "neutral"
        self._streak = 0

    def push(self, raw_pose, confidence=1.0):
        """Feed one frame's raw pose. Returns (from, to) edge or None."""
        if confidence < 0.0:
            raw_pose = "neutral"
        if raw_pose == self._candidate:
            self._streak += 1
        else:
            self._candidate = raw_pose
            self._streak = 1
        if (self._candidate != self.confirmed
                and self._streak >= self.confirm_frames):
            previous = self.confirmed
            self.confirmed = self._candidate
            return previous, self.confirmed
        return None

    def reset(self):
        self.confirmed = "neutral"
        self._candidate = "neutral"
        self._streak = 0
