export const HAND_LANDMARKS = Object.freeze({
  WRIST: 0,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_PIP: 6,
  INDEX_TIP: 8,
  MIDDLE_MCP: 9,
  MIDDLE_PIP: 10,
  MIDDLE_TIP: 12,
  RING_MCP: 13,
  RING_PIP: 14,
  RING_TIP: 16,
  PINKY_MCP: 17,
  PINKY_PIP: 18,
  PINKY_TIP: 20,
});

const FINGER_CHAINS = Object.freeze([
  [HAND_LANDMARKS.INDEX_MCP, HAND_LANDMARKS.INDEX_PIP, HAND_LANDMARKS.INDEX_TIP],
  [HAND_LANDMARKS.MIDDLE_MCP, HAND_LANDMARKS.MIDDLE_PIP, HAND_LANDMARKS.MIDDLE_TIP],
  [HAND_LANDMARKS.RING_MCP, HAND_LANDMARKS.RING_PIP, HAND_LANDMARKS.RING_TIP],
  [HAND_LANDMARKS.PINKY_MCP, HAND_LANDMARKS.PINKY_PIP, HAND_LANDMARKS.PINKY_TIP],
]);

const PALM_IDS = Object.freeze([
  HAND_LANDMARKS.WRIST,
  HAND_LANDMARKS.INDEX_MCP,
  HAND_LANDMARKS.MIDDLE_MCP,
  HAND_LANDMARKS.RING_MCP,
  HAND_LANDMARKS.PINKY_MCP,
]);

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function distance2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function distance3D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

export function midpoint2D(a, b) {
  return {
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
    z: ((a.z ?? 0) + (b.z ?? 0)) * 0.5,
  };
}

/** Wrist + MCP centroid: the stable anchor used for placement and role memory. */
export function palmCenter(landmarks) {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const id of PALM_IDS) {
    const point = landmarks[id];
    x += point.x;
    y += point.y;
    z += point.z ?? 0;
  }
  return { x: x / PALM_IDS.length, y: y / PALM_IDS.length, z: z / PALM_IDS.length };
}

/**
 * Landmark-only gesture geometry. 3D distances tolerate hand tilt better than
 * a flat screen-space test, while the straightness/spread scores keep the
 * classification cheap enough to run on every inference result.
 */
export function analyzeHand(landmarks, frame = {}) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) {
    throw new TypeError('A hand requires at least 21 MediaPipe landmarks.');
  }

  const wrist = landmarks[HAND_LANDMARKS.WRIST];
  const thumbTip = landmarks[HAND_LANDMARKS.THUMB_TIP];
  const indexMcp = landmarks[HAND_LANDMARKS.INDEX_MCP];
  const indexPip = landmarks[HAND_LANDMARKS.INDEX_PIP];
  const indexTip = landmarks[HAND_LANDMARKS.INDEX_TIP];
  const pinkyMcp = landmarks[HAND_LANDMARKS.PINKY_MCP];

  const palmWidth = Math.max(distance3D(indexMcp, pinkyMcp), 0.001);
  const pinchDistance = distance3D(thumbTip, indexTip);
  const pinchRatio = pinchDistance / palmWidth;
  // Aspect-corrected projected ratio in actual pixels: MediaPipe x is
  // normalized by frame width and y by frame height, so measuring raw
  // normalized distance distorts the ratio by the aspect factor. Use the
  // real video dimensions (never CSS/window size).
  const frameW = Math.max(frame.width ?? 640, 1);
  const frameH = Math.max(frame.height ?? 480, 1);
  const distPx = (a, b) => Math.hypot((a.x - b.x) * frameW, (a.y - b.y) * frameH);
  const pinchDistancePx = distPx(thumbTip, indexTip);
  let palmWidthPx = distPx(indexMcp, pinkyMcp);
  // Edge-on hand guard: if the MCP span collapses (foreshortening), fall
  // back to palm length (wrist -> middle MCP, ~2.2x width) scaled to an
  // equivalent width so the ratio cannot explode.
  if (palmWidthPx < frameW * 0.035) {
    palmWidthPx = Math.max(distPx(wrist, landmarks[HAND_LANDMARKS.MIDDLE_MCP]) * 0.45, 1);
  }
  const pinchRatio2D = pinchDistancePx / Math.max(palmWidthPx, 1);

  const fingerScores = FINGER_CHAINS.map(([mcpIndex, pipIndex, tipIndex]) => {
    const wristToPip = distance3D(wrist, landmarks[pipIndex]);
    const wristToTip = distance3D(wrist, landmarks[tipIndex]);
    const straightness = wristToTip / Math.max(wristToPip, 0.001);
    const spread = distance3D(landmarks[tipIndex], landmarks[mcpIndex]) / palmWidth;
    const straightScore = clamp01((straightness - 1.02) / 0.12);
    const spreadScore = clamp01((spread - 0.72) / 0.22);
    return straightScore * 0.55 + spreadScore * 0.45;
  });
  const extendedFingers = fingerScores.map((score) => score >= 0.5);
  const extensionScore = fingerScores.reduce((sum, score) => sum + score, 0) / fingerScores.length;

  const indexDirection = {
    x: indexTip.x - indexMcp.x,
    y: indexTip.y - indexMcp.y,
  };
  const indexAngle = Math.atan2(indexDirection.y, indexDirection.x);

  // The thumb is the difference between an activation "L" and a plain
  // one-finger point. Measure it in palm-relative units so hand size and
  // distance from the lens do not change the decision.
  const foldedTips = [
    landmarks[HAND_LANDMARKS.MIDDLE_TIP],
    landmarks[HAND_LANDMARKS.RING_TIP],
    landmarks[HAND_LANDMARKS.PINKY_TIP],
  ];
  const lateral = distance3D(thumbTip, pinkyMcp) / palmWidth;
  const separation = Math.min(...foldedTips.map((tip) => distance3D(thumbTip, tip))) / palmWidth;
  const thumb = {
    lateral,
    separation,
    extended: lateral >= 1.4 && separation >= 0.9,
  };

  return {
    pinchRatio,
    pinchRatio2D,
    pinchDistancePx,
    palmWidthPx,
    pinchDistance,
    palmWidth,
    pinchPoint: midpoint2D(thumbTip, indexTip),
    palmPoint: palmCenter(landmarks),
    wristPoint: { x: wrist.x, y: wrist.y, z: wrist.z ?? 0 },
    indexAngle,
    fingerScores,
    extensionScore,
    extendedFingers,
    extendedCount: extendedFingers.filter(Boolean).length,
    thumb,
  };
}

/**
 * The activation pose is deliberately evaluated from raw geometry rather than
 * the general open/fist counts. Real webcam landmarks often put one curled
 * finger just over the generic extension cutoff, which used to make an
 * otherwise obvious L look like a neutral hand.
 *
 * The strict parts stay strict: a thumb below either separation threshold is
 * a plain point, and an open palm/fist/pinch can never satisfy the folded
 * fingers or index requirement together.
 */
export function activationPose(metrics, pinchWasActive = false, thresholds = {}) {
  const pinchOnRatio = thresholds.pinchOnRatio ?? 0.38;
  const pinchOffRatio = thresholds.pinchOffRatio ?? 0.56;
  const lateralMin = thresholds.activationLateralMin ?? 1.4;
  const separationMin = thresholds.activationSeparationMin ?? 0.9;
  const indexMin = thresholds.activationIndexMinScore ?? 0.35;
  const foldedMax = thresholds.activationFoldedMaxScore ?? 0.6;

  const pinching = pinchWasActive
    ? metrics.pinchRatio < pinchOffRatio
    : metrics.pinchRatio < pinchOnRatio;
  const fingers = metrics.fingerScores ?? [];
  const thumb = metrics.thumb ?? { lateral: 0, separation: 0 };
  const extended = !pinching
    && (fingers[0] ?? 0) >= indexMin
    && (fingers[1] ?? 1) <= foldedMax
    && (fingers[2] ?? 1) <= foldedMax
    && (fingers[3] ?? 1) <= foldedMax
    && thumb.lateral >= lateralMin
    && thumb.separation >= separationMin;

  const confidence = extended
    ? clamp01(Math.min(
        0.7 + 0.3 * (fingers[0] ?? 0),
        0.65 + (thumb.lateral - lateralMin) / 0.6,
        0.65 + (thumb.separation - separationMin) / 0.5,
      ))
    : 0;

  return { pinching, extended, confidence, lateral: thumb.lateral ?? 0, separation: thumb.separation ?? 0 };
}

/**
 * Pose classification with separate enter/exit counts. `previousPose` gives
 * hysteresis: an open palm does not flicker to neutral on one slightly bent
 * finger, and an intentional open→fist change is recognised immediately.
 */
export function classifyGesture(metrics, pinchWasActive = false, thresholds = {}, previousPose = 'neutral') {
  const pinchOnRatio = thresholds.pinchOnRatio ?? 0.38;
  const pinchOffRatio = thresholds.pinchOffRatio ?? 0.56;
  const openEnter = thresholds.openEnterCount ?? 4;
  const openExit = thresholds.openExitCount ?? 2;
  const fistEnter = thresholds.fistEnterCount ?? 1;
  const fistExit = thresholds.fistExitCount ?? 3;

  const pinching = pinchWasActive
    ? metrics.pinchRatio < pinchOffRatio
    : metrics.pinchRatio < pinchOnRatio;

  const count = metrics.extendedCount ?? 0;
  const fingers = metrics.extendedFingers ?? [];
  const activation = activationPose(metrics, pinchWasActive, thresholds);
  // The reference activation pose is an "L": index up, thumb out sideways,
  // middle/ring/pinky curled. A plain pointing finger with a tucked thumb is
  // deliberately NOT this pose, and an open palm is excluded by the curled
  // fingers. Geometry is measured relative to palm size, not screen position.
  const isPointPose = activation.extended;

  let pose = pinching ? 'neutral' : previousPose;
  if (!pinching) {
    if (isPointPose) {
      pose = 'point';
    } else if (previousPose === 'point') {
      // Small wobble tolerance: keep the activation pose through one noisy
      // frame, but leave it immediately for a deliberate open or closed hand.
      if (count >= fistExit + 1) pose = 'open';
      else if (count <= fistEnter) pose = 'fist';
      else pose = 'point';
    } else if (previousPose === 'open' && count <= openExit) {
      pose = count <= fistEnter ? 'fist' : 'neutral';
    } else if (previousPose === 'fist' && count >= fistExit) {
      pose = count >= openEnter ? 'open' : 'neutral';
    } else if (previousPose !== 'open' && previousPose !== 'fist') {
      if (count >= openEnter) pose = 'open';
      else if (count <= fistEnter) pose = 'fist';
    }
  }

  const confidence = pose === 'open'
    ? clamp01((metrics.extensionScore ?? count / 4))
    : pose === 'fist'
      ? clamp01(1 - (metrics.extensionScore ?? count / 4))
      : pose === 'point'
        ? activation.confidence
        : 0;

  return { pinching, pose, confidence };
}

/**
 * The visible index fingertip is the primary location reference. A small palm
 * contribution only damps landmark jitter; it never replaces the fingertip as
 * the anchor. The configurable offset is applied later, in display space.
 */
export function indexTipAnchor(landmarks, blend = 0.8) {
  const tip = landmarks[HAND_LANDMARKS.INDEX_TIP];
  const palm = palmCenter(landmarks);
  const weight = Math.max(0, Math.min(1, blend));
  return {
    x: tip.x * weight + palm.x * (1 - weight),
    y: tip.y * weight + palm.y * (1 - weight),
    z: (tip.z ?? 0) * weight + (palm.z ?? 0) * (1 - weight),
  };
}

/** Pointing direction blended with wrist orientation for restrained banking. */
export function pointDirection(landmarks) {
  const indexMcp = landmarks[HAND_LANDMARKS.INDEX_MCP];
  const indexTip = landmarks[HAND_LANDMARKS.INDEX_TIP];
  const wrist = landmarks[HAND_LANDMARKS.WRIST];
  const middleMcp = landmarks[HAND_LANDMARKS.MIDDLE_MCP];
  return {
    x: 0.65 * (indexTip.x - indexMcp.x) + 0.35 * (middleMcp.x - wrist.x),
    y: 0.65 * (indexTip.y - indexMcp.y) + 0.35 * (middleMcp.y - wrist.y),
  };
}

export function normalizedHandDistance(first, second) {
  if (!first || !second) return null;
  return Math.hypot(first.pinchPoint.x - second.pinchPoint.x, first.pinchPoint.y - second.pinchPoint.y);
}
