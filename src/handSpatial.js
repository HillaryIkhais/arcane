import { HAND_LANDMARKS, distance3D, palmCenter } from './gestureMath.js';

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * The three continuous spatial inputs ARCANE reads from one hand each frame:
 *
 *  - span       — thumb-tip → index-tip distance in palm widths. This is the
 *                 fine scale dial: spreading the fingers grows the form,
 *                 closing them shrinks it. It is deliberately NOT pinch
 *                 selection; it is a continuous ratio around a neutral
 *                 baseline captured at activation.
 *  - apparent   — wrist → middle-MCP 3D length in normalized landmark space.
 *                 Because it uses z as well as x/y it is stable under hand
 *                 tilt, so a change in this number is almost pure depth: a
 *                 hand nearer the lens reads larger and scales the form up.
 *  - length     — the same wrist → middle-MCP pair projected into world
 *                 units. This is the "hand length" every per-object ratio and
 *                 the cuboid itself are expressed in.
 *
 * All three are pure functions of the landmarks so they can be unit-tested
 * without a camera, a renderer or MediaPipe.
 */
export function handMetrics(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;

  const wrist = landmarks[HAND_LANDMARKS.WRIST];
  const thumbTip = landmarks[HAND_LANDMARKS.THUMB_TIP];
  const indexMcp = landmarks[HAND_LANDMARKS.INDEX_MCP];
  const indexTip = landmarks[HAND_LANDMARKS.INDEX_TIP];
  const middleMcp = landmarks[HAND_LANDMARKS.MIDDLE_MCP];
  const pinkyMcp = landmarks[HAND_LANDMARKS.PINKY_MCP];

  const palmWidth = Math.max(distance3D(indexMcp, pinkyMcp), 0.001);
  const span = distance3D(thumbTip, indexTip) / palmWidth;
  const apparentSize = distance3D(wrist, middleMcp);

  return {
    wrist,
    thumbTip,
    indexTip,
    middleMcp,
    palmWidth,
    span,
    apparentSize,
  };
}

/**
 * Thumb tip as the contact anchor. A small palm contribution only damps
 * landmark jitter — it never displaces the fingertip as the reference point,
 * exactly like the index-tip anchor it replaced.
 */
export function thumbContactAnchor(landmarks, blend = 0.85) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  const tip = landmarks[HAND_LANDMARKS.THUMB_TIP];
  const palm = palmCenter(landmarks);
  const weight = clamp(finite(blend, 0.85), 0, 1);
  return {
    x: tip.x * weight + palm.x * (1 - weight),
    y: tip.y * weight + palm.y * (1 - weight),
    z: finite(tip.z, 0) * weight + finite(palm.z, 0) * (1 - weight),
  };
}

/**
 * Span → scale factor.
 *
 * `deadband` is an absolute band around the activation baseline so ordinary
 * landmark noise never nudges the size. Beyond the band the response is
 * linear and clamped, and a per-object `multiplier` lets a large form react
 * more strongly than a small one without changing the gesture.
 */
export function spanScaleFactor(span, baseline, options = {}) {
  const deadband = finite(options.deadband, 0.1);
  const gain = finite(options.gain, 1.6);
  const min = finite(options.min, 0.72);
  const max = finite(options.max, 1.5);
  const multiplier = finite(options.multiplier, 1);

  if (!Number.isFinite(span) || !Number.isFinite(baseline) || baseline <= 0) return 1;

  const deviation = (span - baseline) * multiplier;
  if (Math.abs(deviation) <= deadband) return 1;

  const sign = deviation < 0 ? -1 : 1;
  const excess = Math.abs(deviation) - deadband;
  return clamp(1 + sign * excess * gain, min, max);
}

/**
 * Apparent hand size → depth scale factor. `baseline` is captured once at
 * activation; the ratio is damped around 1 so approach/retreat reads as a
 * gentle zoom rather than a jump. Clamped so the form can never vanish or
 * swallow the frame.
 */
export function depthScaleFactor(apparent, baseline, options = {}) {
  const gain = finite(options.gain, 1);
  const min = finite(options.min, 0.8);
  const max = finite(options.max, 1.3);

  if (!Number.isFinite(apparent) || !Number.isFinite(baseline) || baseline <= 0) return 1;

  const ratio = apparent / baseline;
  return clamp(1 + (ratio - 1) * gain, min, max);
}

/**
 * Combined user scale. Span and depth are complementary inputs, but on their
 * own each can reach 1.5/1.3; left unguarded their product would almost double
 * a form. The reference keeps every form inside a common envelope, so the
 * product is clamped around each model's calibrated base scale.
 */
export function combinedScaleFactor(spanFactor, depthFactor, options = {}) {
  const min = finite(options.min, 0.8);
  const max = finite(options.max, 1.2);
  const product = finite(spanFactor, 1) * finite(depthFactor, 1);
  return clamp(product, min, max);
}

/**
 * Hand-derived orientation, in radians, already clamped to the restrained
 * range the reference uses. Nothing here ever completes a turn: the form
 * yaws with where the index aims, pitches with how the index tips toward the
 * lens, and rolls with the tilt of the palm line. Mirroring flips yaw and
 * roll so a mirrored preview behaves like the video.
 */
export function handOrientation(landmarks, options = {}) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) {
    return { yaw: 0, pitch: 0, roll: 0 };
  }

  const mirror = options.mirror !== false;
  const yawLimit = finite(options.yawLimit, 0.5);
  const pitchLimit = finite(options.pitchLimit, 0.35);
  const rollLimit = finite(options.rollLimit, 0.45);

  const wrist = landmarks[HAND_LANDMARKS.WRIST];
  const indexMcp = landmarks[HAND_LANDMARKS.INDEX_MCP];
  const indexTip = landmarks[HAND_LANDMARKS.INDEX_TIP];
  const middleMcp = landmarks[HAND_LANDMARKS.MIDDLE_MCP];

  let ix = indexTip.x - indexMcp.x;
  let iy = indexTip.y - indexMcp.y;
  let iz = finite(indexTip.z, 0) - finite(indexMcp.z, 0);
  if (mirror) ix = -ix;
  const indexLength = Math.hypot(ix, iy, iz) || 1;
  ix /= indexLength;
  iy /= indexLength;
  iz /= indexLength;

  // Yaw follows the screen-space aim of the index finger: straight up is 0.
  const yaw = clamp(Math.atan2(ix, -iy), -yawLimit, yawLimit);

  // Pitch follows how far the index tips toward/away from the lens.
  const pitch = clamp(Math.asin(clamp(iz, -1, 1)), -pitchLimit, pitchLimit);

  // Roll follows the tilt of the wrist → middle-MCP palm line off vertical.
  let px = middleMcp.x - wrist.x;
  let py = middleMcp.y - wrist.y;
  if (mirror) px = -px;
  const palmLength = Math.hypot(px, py) || 1;
  px /= palmLength;
  py /= palmLength;
  const roll = clamp(Math.atan2(px, -py), -rollLimit, rollLimit);

  return { yaw, pitch, roll };
}

/**
 * The interaction volume, sized in hand lengths. Keeping every dimension a
 * multiple of the live hand length means the box tracks the viewer instead of
 * the object, so it stays stable across SWAN → SNOOPY → FLOWERS → DRAGON.
 */
export function cuboidDims(handLengthWorld, options = {}) {
  const widthMul = finite(options.widthMul, 2.2);
  const heightMul = finite(options.heightMul, 1.9);
  const depthMul = finite(options.depthMul, 1.3);
  const length = Number.isFinite(handLengthWorld) && handLengthWorld > 0
    ? handLengthWorld
    : 1;

  return {
    width: widthMul * length,
    height: heightMul * length,
    depth: depthMul * length,
  };
}

/**
 * Project the wrist and middle-MCP into world space with an UNCLAMPED
 * projector and measure the distance. Unclamped matters: the display-region
 * clamp that keeps the anchor on the viewer-left would otherwise shorten a
 * hand resting near the edge and silently shrink every object with it.
 */
export function handLengthWorld(landmarks, project) {
  if (!Array.isArray(landmarks) || landmarks.length < 21 || typeof project !== 'function') {
    return null;
  }
  const start = project(landmarks[HAND_LANDMARKS.WRIST]);
  const end = project(landmarks[HAND_LANDMARKS.MIDDLE_MCP]);
  if (!start || !end) return null;
  const length = distance3D(start, end);
  return Number.isFinite(length) && length > 0 ? length : null;
}
