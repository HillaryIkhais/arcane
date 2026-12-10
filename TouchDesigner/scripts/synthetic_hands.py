"""Synthetic 21-landmark hands for ARCANE — tests AND the in-TD synth source.

One fixture, two consumers:

  * `tests/test_arcane.py` classifies these hands to prove the geometry rules.
  * `runtime_driver.py` emits them when `INPUT/synth` is enabled, so the whole
    interaction loop can be driven end-to-end inside TouchDesigner with no
    camera and no tracker installed.

The geometry is the original acceptance fixture: it deliberately satisfies (or
violates) the L-pose predicates in gesture_geometry.py, so a pose name here
maps to exactly the classification a real MediaPipe hand would produce.

Pure Python: no TouchDesigner imports.
"""

# Named poses -> the keyword arguments that produce them. `fingers_down=True`
# folds middle/ring/pinky back toward the wrist (score ~0); `index_extended`
# controls the index chain on its own, which is what separates the L pose
# (point) from a plain fist.
POSES = {
    # L pose: index up, three fingers down, thumb thrown out sideways.
    "point": dict(index_extended=True, thumb_out=True, fingers_down=True),
    # Open palm: all four fingers up, thumb tucked (never an activation).
    "open": dict(index_extended=True, thumb_out=False, fingers_down=False),
    # Closed hand: every finger folded, thumb alongside rather than wrapping,
    # so pinch_ratio stays above PINCH_ON_RATIO and reads as fist, not pinch.
    "fist": dict(index_extended=False, thumb_out=False, fingers_down=True),
}


def fake_landmarks(index_extended=True, thumb_out=True, fingers_down=False,
                   pinch=False):
    """Build 21 landmarks that clearly satisfy / violate the L pose.

    Normalized image coordinates (y grows downward, wrist at the bottom).
    Palm width is ~0.18 so every ratio below is hand-size independent.
    """
    lm = [{"x": 0.5, "y": 0.9, "z": 0.0} for _ in range(21)]
    lm[5] = {"x": 0.44, "y": 0.66, "z": 0.0}    # index MCP
    lm[9] = {"x": 0.50, "y": 0.64, "z": 0.0}    # middle MCP
    lm[13] = {"x": 0.56, "y": 0.66, "z": 0.0}   # ring MCP
    lm[17] = {"x": 0.62, "y": 0.70, "z": 0.0}   # pinky MCP

    # Index chain.
    if index_extended:
        lm[6] = {"x": 0.43, "y": 0.50, "z": 0.0}
        lm[8] = {"x": 0.42, "y": 0.34, "z": 0.0}
    else:
        lm[6] = {"x": 0.45, "y": 0.58, "z": 0.0}
        lm[8] = {"x": 0.47, "y": 0.70, "z": 0.0}   # curled back to the palm

    # Thumb: lateral extension = tip far from the pinky MCP.
    if thumb_out:
        lm[4] = {"x": 0.28, "y": 0.60, "z": 0.0}
    else:
        lm[4] = {"x": 0.47, "y": 0.78, "z": 0.0}   # tucked into the palm

    # Middle / ring / pinky: extended = straight up, curled = tip folds back
    # down toward the wrist (low straightness + low spread => score ~0).
    for mcp, pip, tip in ((9, 10, 12), (13, 14, 16), (17, 18, 20)):
        if fingers_down:
            lm[pip] = {"x": lm[mcp]["x"], "y": lm[mcp]["y"] - 0.06, "z": 0.0}
            lm[tip] = {"x": lm[mcp]["x"], "y": lm[mcp]["y"] + 0.06, "z": 0.0}
        else:
            lm[pip] = {"x": lm[mcp]["x"], "y": lm[mcp]["y"] - 0.16, "z": 0.0}
            lm[tip] = {"x": lm[mcp]["x"], "y": lm[mcp]["y"] - 0.32, "z": 0.0}

    if pinch:
        lm[8] = {"x": lm[4]["x"] + 0.01, "y": lm[4]["y"] + 0.01, "z": 0.0}
    return lm


def landmarks_for(pose):
    """21 landmarks for a named pose, or None when the pose means 'no hand'.

    `None` is distinct from a neutral hand: it makes the caller skip the
    frame entirely, so an absent hand can never be mistaken for a neutral
    pose and fire a command.
    """
    kwargs = POSES.get(str(pose).strip().lower())
    if kwargs is None:
        return None
    return fake_landmarks(**kwargs)
