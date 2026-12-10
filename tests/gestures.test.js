import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activationPose,
  analyzeHand,
  classifyGesture,
  distance2D,
} from '../src/gestureMath.js';
import { GestureInterpreter } from '../src/gestures.js';
import { SETTINGS } from '../src/config.js';

function makeLandmarks({ pinch = false, pose = 'open', offsetX = 0, thumbOut = true } = {}) {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5 + offsetX, y: 0.5, z: 0 }));
  const set = (index, x, y, z = 0) => {
    landmarks[index] = { x: x + offsetX, y, z };
  };

  set(0, 0.5, 0.9);
  set(1, 0.42, 0.82);
  set(2, 0.36, 0.72);
  set(3, 0.37, 0.6);
  set(4, pinch ? 0.42 : 0.35, pinch ? 0.34 : 0.52);
  set(5, 0.43, 0.65);
  set(6, 0.42, 0.5);
  set(7, 0.41, 0.4);
  set(8, pinch ? 0.42 : 0.41, pinch ? 0.42 : 0.32);
  set(9, 0.52, 0.63);
  set(10, 0.52, 0.46);
  set(11, 0.52, 0.38);
  set(12, 0.52, 0.28);
  set(13, 0.6, 0.65);
  set(14, 0.6, 0.49);
  set(15, 0.6, 0.41);
  set(16, 0.6, 0.33);
  set(17, 0.67, 0.68);
  set(18, 0.68, 0.56);
  set(19, 0.68, 0.49);
  set(20, 0.68, 0.43);

  if (pose === 'fist' || pose === 'point' || pose === 'neutral') {
    set(6, 0.44, 0.61);
    set(7, 0.44, 0.59);
    set(8, 0.44, 0.58);
    set(10, 0.52, 0.6);
    set(11, 0.52, 0.58);
    set(12, 0.52, 0.57);
    set(14, 0.6, 0.62);
    set(15, 0.6, 0.6);
    set(16, 0.6, 0.59);
    set(18, 0.67, 0.65);
    set(19, 0.67, 0.63);
    set(20, 0.67, 0.62);
  }

  if (pose === 'point') {
    // Index extends again while the other three stay curled. The thumb is
    // abducted sideways: this is the reference L-shaped activation pose.
    set(6, 0.42, 0.5);
    set(7, 0.41, 0.4);
    set(8, 0.41, 0.32);
    set(4, thumbOut ? 0.28 : 0.35, thumbOut ? 0.58 : 0.52);
    set(3, thumbOut ? 0.32 : 0.36, 0.62);
  }

  if (pose === 'neutral') {
    // Two extended fingers: neither an open palm nor a closed fist.
    set(6, 0.42, 0.5);
    set(7, 0.41, 0.4);
    set(8, 0.41, 0.32);
    set(10, 0.52, 0.46);
    set(11, 0.52, 0.38);
    set(12, 0.52, 0.28);
  }

  return landmarks;
}

/**
 * Two hands. The webcam is mirrored, so a raw MediaPipe x of 0.8 appears on
 * screen at 0.2 (viewer-left) and a raw x of 0.2 appears at 0.8
 * (viewer-right). The curled anchor is therefore the higher raw x.
 */
function twoHandResult(controlPose = 'open') {
  return {
    landmarks: [
      makeLandmarks({ pinch: true, offsetX: 0.3 }),
      makeLandmarks({ pose: controlPose, offsetX: -0.3 }),
    ],
    handedness: [
      [{ categoryName: 'Right', score: 0.99 }],
      [{ categoryName: 'Left', score: 0.99 }],
    ],
  };
}

/** Primary L-hand plus viewer-right control hand, with real timestamp fields. */
function activationResult(controlPose = 'open', timestampMs = 1000) {
  return {
    landmarks: [
      makeLandmarks({ pose: 'point', offsetX: 0.3 }),
      makeLandmarks({ pose: controlPose, offsetX: -0.3 }),
    ],
    handedness: [
      [{ categoryName: 'Right', score: 0.99 }],
      [{ categoryName: 'Left', score: 0.99 }],
    ],
    frameTimestampMs: timestampMs - 8,
    inferenceCompletedAtMs: timestampMs - 3,
    inferenceDurationMs: 5,
  };
}

test('analyzeHand detects an open palm and a normalized pinch', () => {
  const open = analyzeHand(makeLandmarks({ pose: 'open' }));
  assert.equal(open.extendedCount, 4);
  assert.equal(open.pose, undefined);
  assert.ok(open.pinchRatio > SETTINGS.pinchOnRatio);

  const pinched = analyzeHand(makeLandmarks({ pinch: true }));
  assert.ok(pinched.pinchRatio < SETTINGS.pinchOnRatio);
  assert.ok(pinched.pinchPoint.x > 0.4);
});

test('pinch classification uses hysteresis to prevent flicker', () => {
  const metrics = analyzeHand(makeLandmarks({ pinch: true }));
  const engaged = classifyGesture(metrics, false, SETTINGS);
  assert.equal(engaged.pinching, true);

  const borderline = {
    ...metrics,
    pinchRatio: 0.47,
    extendedCount: 4,
  };
  assert.equal(classifyGesture(borderline, true, SETTINGS).pinching, true);
  assert.equal(classifyGesture(borderline, false, SETTINGS).pinching, false);
});

test('the distance helper still measures normalised separation', () => {
  assert.equal(distance2D({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
});

test('roles follow viewer position, not MediaPipe handedness labels', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  // Handedness labels are deliberately swapped relative to screen position.
  const snapshot = interpreter.process(twoHandResult('open'), 0);

  assert.ok(snapshot.primary);
  assert.ok(snapshot.control);
  // The curled hand has the higher raw x, so it lands on the viewer-left.
  assert.equal(snapshot.primary.landmarks[0].x, 0.8);
  assert.equal(snapshot.control.landmarks[0].x, 0.2);
  assert.ok(snapshot.primary.mirroredX < snapshot.control.mirroredX);
});

test('the viewer-left curled hand is the primary anchor', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  // Send multiple frames to confirm the fist pose
  const result = twoHandResult('fist');
  const first = interpreter.process(result, 0);
  const second = interpreter.process(result, 67); // 2 frames at 30 FPS
  const third = interpreter.process(result, 134); // 3rd frame triggers confirmation

  assert.ok(first.primary);
  // After 3 frames, the hand is confirmed as fist
  assert.equal(third.control.pose, 'fist');
});

test('primary curl geometry is distinct from the secondary fist event', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const result = twoHandResult('fist');
  let snapshot;
  const controlEvents = [];
  for (const stamp of [0, 67, 134]) {
    snapshot = interpreter.process(result, stamp);
    controlEvents.push(snapshot.controlEvent);
  }

  const curledPrimary = analyzeHand(makeLandmarks({ pose: 'fist' }));
  assert.ok(curledPrimary.extendedCount <= SETTINGS.exitExtendedMax);
  assert.ok(curledPrimary.extensionScore <= SETTINGS.fistExtensionScoreMax);
  assert.equal(
    classifyGesture(curledPrimary, false, SETTINGS, 'neutral').pose,
    'fist',
  );

  // Only the viewer-right hand emits a control event. The viewer-left curl is
  // read separately as the sustained exit pose by ExperienceFlow.
  assert.equal(snapshot.control.confirmedPose, 'fist');
  assert.equal(controlEvents.filter((event) => event === 'materialize').length, 1);
  assert.notEqual(snapshot.primary.id, snapshot.control.id);
  assert.equal(snapshot.primary.landmarks[0].x, 0.8);
  assert.equal(snapshot.control.landmarks[0].x, 0.2);
});

test('an open control palm fires exactly one dissolve event', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const result = twoHandResult('open');

  const first = interpreter.process(result, 0);
  assert.equal(first.controlEvent, null);

  const fired = interpreter.process(result, SETTINGS.gestureHoldMs + 20);
  assert.equal(fired.controlEvent, 'dissolve');

  const repeated = interpreter.process(result, SETTINGS.gestureHoldMs + 180);
  assert.equal(repeated.controlEvent, null);
});

test('a closed control fist fires exactly one materialize event', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const result = twoHandResult('fist');

  // Process multiple frames for confirmation
  const first = interpreter.process(result, 0);
  assert.equal(first.controlEvent, null);  // First frame, not enough frames

  const second = interpreter.process(result, 67);  // 2 frames confirmed at ~67ms
  assert.equal(second.controlEvent, 'materialize');  // Event fires

  const repeated = interpreter.process(result, SETTINGS.gestureRearmMs + 200);
  assert.equal(repeated.controlEvent, null);  // Rearm prevents re-firing
});

test('a lone open hand is treated as the control hand, not the anchor', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const snapshot = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'open' })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    0,
  );

  assert.equal(snapshot.primary, null);
  assert.ok(snapshot.control);
});

test('a lone curled hand is treated as the primary anchor', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const snapshot = interpreter.process(
    {
      landmarks: [makeLandmarks({ pinch: true })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    0,
  );

  assert.ok(snapshot.primary);
  assert.equal(snapshot.control, null);
});

test('the L pose needs an abducted thumb and is not an open palm or a plain point', () => {
  const point = analyzeHand(makeLandmarks({ pose: 'point' }));
  assert.equal(point.extendedCount, 1);
  assert.equal(point.thumb.extended, true);
  const pointClass = classifyGesture(point, false, SETTINGS, 'neutral');
  assert.equal(pointClass.pose, 'point');
  assert.ok(pointClass.confidence >= SETTINGS.gestureConfidenceMin);

  // Index up with a tucked thumb is a fist, never the activation pose.
  const tucked = analyzeHand(makeLandmarks({ pose: 'point', thumbOut: false }));
  assert.equal(tucked.thumb.extended, false);
  assert.equal(classifyGesture(tucked, false, SETTINGS, 'neutral').pose, 'fist');

  // Four extended fingers are an open palm, never the activation pose.
  const open = analyzeHand(makeLandmarks({ pose: 'open' }));
  assert.equal(classifyGesture(open, false, SETTINGS, 'neutral').pose, 'open');
});

test('noisy real-hand L geometry still activates, while open/fist/tucked-thumb do not', () => {
  const noisy = {
    pinchRatio: 1.2,
    fingerScores: [0.4, 0.55, 0.5, 0.58],
    thumb: { lateral: 1.45, separation: 0.95 },
  };
  const activation = activationPose(noisy, false, SETTINGS);
  assert.equal(activation.extended, true);
  const classified = classifyGesture(noisy, false, SETTINGS, 'neutral');
  assert.equal(classified.pose, 'point');
  assert.ok(classified.confidence >= SETTINGS.gestureConfidenceMin);

  const tucked = { ...noisy, thumb: { lateral: 1.2, separation: 0.95 } };
  assert.equal(activationPose(tucked, false, SETTINGS).extended, false);
  assert.equal(classifyGesture(tucked, false, SETTINGS, 'neutral').pose, 'fist');

  const open = {
    ...noisy,
    fingerScores: [1, 1, 1, 1],
    extendedFingers: [true, true, true, true],
    extendedCount: 4,
    extensionScore: 1,
  };
  assert.equal(activationPose(open, false, SETTINGS).extended, false);
  assert.equal(classifyGesture(open, false, SETTINGS, 'neutral').pose, 'open');
});

test('a remembered control hand can become the primary L before activation', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const open = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'open', offsetX: 0.3 })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    0,
  );
  assert.equal(open.primary, null);
  assert.ok(open.control);

  const point = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'point', offsetX: 0.3 })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    67,
  );
  // The role switches immediately; pose confirmation still needs the second
  // inference frame, so the L is carried as an unconfirmed candidate first.
  assert.ok(point.primary);
  assert.equal(point.control, null);
  assert.equal(point.primary.unconfirmedPose, 'point');
  assert.equal(point.primary.confirmedPose, 'neutral');

  const confirmed = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'point', offsetX: 0.3 })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    134,
  );
  assert.ok(confirmed.primary);
  assert.equal(confirmed.primary.confirmedPose, 'point');
});

test('two inference frames confirm the primary L pose', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const result = activationResult('open', 1000);
  const first = interpreter.process(result, 1000);
  assert.notEqual(first.primary.confirmedPose, 'point');

  const second = interpreter.process(result, 1067);
  assert.equal(second.primary.confirmedPose, 'point');
  assert.equal(second.primary.poseCandidate.frames, 2);
});

test('an open control palm fires once, then a fist fires directly with no neutral frame', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const open = activationResult('open', 1000);
  interpreter.process(open, 1000);
  const dissolve = interpreter.process(open, 1067);
  assert.equal(dissolve.controlEvent, 'dissolve');

  const fist = activationResult('fist', 1134);
  const pending = interpreter.process(fist, 1134);
  assert.equal(pending.controlEvent, null); // one confirmation frame only

  const materialize = interpreter.process(fist, 1201);
  assert.equal(materialize.controlEvent, 'materialize');
  assert.equal(interpreter.controlMemory.eventCount, 2);
  assert.equal(dissolve.controlEventMeta.type, 'dissolve');
  assert.equal(materialize.controlEventMeta.type, 'materialize');
});

test('a single dropped result cannot invalidate a held gesture or double-fire', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const open = activationResult('open', 1000);
  interpreter.process(open, 1000);
  const fired = interpreter.process(open, 1067);
  assert.equal(fired.controlEvent, 'dissolve');

  const dropout = activationResult('neutral', 1134);
  const held = interpreter.process(dropout, 1134);
  assert.equal(held.controlEvent, null);
  assert.equal(held.control.poseCandidate.pose, 'open');
  assert.equal(held.control.poseCandidate.gapFrames, 1);
  assert.ok(held.duplicateCount > 0);

  const back = interpreter.process(open, 1201);
  assert.equal(back.controlEvent, null);
  assert.equal(interpreter.controlMemory.eventCount, 1);

  // A genuine two-frame fist must still re-arm after the dropout.
  const fist = activationResult('fist', 1268);
  assert.equal(interpreter.process(fist, 1268).controlEvent, null);
  assert.equal(interpreter.process(fist, 1335).controlEvent, 'materialize');
  assert.equal(interpreter.controlMemory.eventCount, 2);
});

test('role memory survives a briefly changing primary and a one-hand gap', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const pair = activationResult('open', 1000);
  const first = interpreter.process(pair, 1000);
  const primaryId = first.primary.id;
  const controlId = first.control.id;

  // Primary briefly closes while the control hand leaves the frame.
  const alone = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'fist', offsetX: 0.3 })],
      handedness: [[{ categoryName: 'Right', score: 0.99 }]],
    },
    1067,
  );
  assert.equal(alone.primary?.id, primaryId);
  assert.equal(alone.control, null);
  assert.equal(alone.controlEvent, null);

  // Only the control hand returns.
  const controlOnly = interpreter.process(
    {
      landmarks: [makeLandmarks({ pose: 'open', offsetX: -0.3 })],
      handedness: [[{ categoryName: 'Left', score: 0.99 }]],
    },
    1134,
  );
  assert.equal(controlOnly.primary, null);
  assert.equal(controlOnly.control?.id, controlId);
});

test('control events carry the full real timestamp chain', () => {
  const interpreter = new GestureInterpreter(SETTINGS);
  const open = activationResult('open', 1000);
  interpreter.process(open, 1000);
  const snapshot = interpreter.process(open, 1008);
  const meta = snapshot.controlEventMeta;

  assert.equal(meta.type, 'dissolve');
  assert.equal(meta.pose, 'open');
  assert.equal(meta.frameTimestampMs, 992);
  assert.equal(meta.detectionTimestampMs, 1008);
  assert.equal(meta.inferenceCompletedAtMs, 997);
  assert.equal(meta.candidateSinceMs, 1000);
  assert.ok(Number.isFinite(meta.classificationAtMs));
  assert.ok(Number.isFinite(meta.eventAcceptedAtMs));
  assert.equal(meta.animationStartAtMs, null);
  assert.equal(meta.latencyMs, 8);
});

test('the index fingertip, not the palm centre, is the spatial reference', async () => {
  const { indexTipAnchor, palmCenter } = await import('../src/gestureMath.js');
  const landmarks = makeLandmarks({ pose: 'point', offsetX: 0.3 });
  const anchor = indexTipAnchor(landmarks, 0.8);
  const tip = landmarks[8];
  const palm = palmCenter(landmarks);

  // The 0.8/0.2 blend damps landmark jitter without replacing the fingertip.
  assert.ok(Math.abs(anchor.x - (tip.x * 0.8 + palm.x * 0.2)) < 1e-9);
  assert.ok(Math.abs(anchor.y - (tip.y * 0.8 + palm.y * 0.2)) < 1e-9);
  // Crucially, the result is substantially closer to the visible fingertip
  // than to the palm centroid — the original palm-centre-only behaviour.
  assert.ok(Math.abs(anchor.x - tip.x) < Math.abs(anchor.x - palm.x));
  assert.ok(Math.abs(anchor.y - tip.y) < Math.abs(anchor.y - palm.y));
});
