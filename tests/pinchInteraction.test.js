import test from 'node:test';
import assert from 'node:assert/strict';
import { GestureInterpreter } from '../src/gestures.js';
import { analyzeHand } from '../src/gestureMath.js';
import { SETTINGS } from '../src/config.js';

// Palm width in the fixture below is |indexMcp(5) - pinkyMcp(17)| ≈ 0.240,
// so a fingertip gap of ratio * 0.24 yields that pinch ratio.
const PALM = 0.24;

function handAtRatio(ratio) {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const set = (index, x, y) => { landmarks[index] = { x, y, z: 0 }; };
  // Point (L) pose geometry, as in gestures.test.js, then place the thumb tip
  // exactly `ratio` palm-widths from the index tip.
  set(0, 0.5, 0.9); set(5, 0.43, 0.65); set(6, 0.42, 0.5); set(7, 0.41, 0.4);
  set(8, 0.41, 0.32);
  // Wide ratios use the abducted L-pose thumb so the hand primes as primary;
  // narrow ratios place the thumb tip exactly ratio palm-widths from the
  // index tip along the vertical.
  if (ratio > 0.5) set(4, 0.28, 0.58);
  else set(4, 0.41, 0.32 + ratio * PALM);
  set(9, 0.52, 0.63); set(10, 0.52, 0.6); set(11, 0.52, 0.58); set(12, 0.52, 0.57);
  set(13, 0.6, 0.65); set(14, 0.6, 0.62); set(15, 0.6, 0.6); set(16, 0.6, 0.59);
  set(17, 0.67, 0.68); set(18, 0.67, 0.65); set(19, 0.67, 0.63); set(20, 0.67, 0.62);
  set(1, 0.42, 0.82); set(2, 0.36, 0.72); set(3, 0.37, 0.6);
  return landmarks;
}

function frame(interpreter, ratio, timestampMs) {
  return interpreter.process({
    landmarks: [handAtRatio(ratio)],
    handedness: [[{ categoryName: 'Left', score: 0.99 }]],
    // Square frame: pixel ratio then equals the fixture's normalized ratio,
    // keeping the detector tests readable. Aspect behaviour is tested
    // separately below with a real 16:9 frame.
    imageWidth: 640,
    imageHeight: 640,
    frameTimestampMs: timestampMs,
    inferenceCompletedAtMs: timestampMs,
  }, timestampMs);
}

function primedInterpreter() {
  const interpreter = new GestureInterpreter(SETTINGS, { mirror: true });
  // Two open L-pose frames establish this hand as the primary.
  frame(interpreter, 1.0, 0);
  frame(interpreter, 1.0, 33);
  return interpreter;
}

test('pinch-vanish thresholds sit inside the contact/release hysteresis band', () => {
  assert.ok(SETTINGS.pinchVanishContactRatio >= 0.2 && SETTINGS.pinchVanishContactRatio <= 0.28);
  assert.ok(SETTINGS.pinchVanishReleaseRatio >= 0.28 && SETTINGS.pinchVanishReleaseRatio <= 0.38);
  assert.ok(SETTINGS.pinchVanishContactRatio < SETTINGS.pinchVanishReleaseRatio);
  assert.equal(SETTINGS.pinchVanishConfirmFrames, 2);
});

test('contact needs two consecutive frames at/below the contact ratio', () => {
  const interpreter = primedInterpreter();
  assert.equal(frame(interpreter, 0.2, 100).pinchEvent, null);
  assert.equal(frame(interpreter, 0.9, 133).pinchEvent, null);
  assert.equal(frame(interpreter, 0.19, 166).pinchEvent, null);
  const contact = frame(interpreter, 0.15, 199);
  assert.equal(contact.pinchEvent, 'pinch-contact');
  assert.equal(contact.pinchInteractionState, 'pinched');
  // Holding the pinch does not re-fire.
  assert.equal(frame(interpreter, 0.1, 232).pinchEvent, null);
});

test('separating fires once past the release ratio and latches', () => {
  const interpreter = primedInterpreter();
  frame(interpreter, 0.1, 100);
  frame(interpreter, 0.1, 133);
  // Inside the hysteresis band: still pinched, no separation yet.
  assert.equal(frame(interpreter, 0.28, 166).pinchEvent, null);
  assert.equal(interpreter.pinchInteraction.state, 'pinched');
  const separating = frame(interpreter, 0.35, 199);
  assert.equal(separating.pinchEvent, 'pinch-separating');
  // Jitter back together and apart: latched, no restart.
  assert.equal(frame(interpreter, 0.1, 232).pinchEvent, null);
  assert.equal(frame(interpreter, 0.6, 265).pinchEvent, null);
  assert.equal(interpreter.pinchInteraction.state, 'separating');
});

test('deep pinch confirms in a single frame', () => {
  const interpreter = primedInterpreter();
  // 0.10 is well under half the contact ratio: unmistakable fingertip meet.
  assert.equal(frame(interpreter, 0.1, 100).pinchEvent, 'pinch-contact');
});

test('re-arm restores a fresh pinch cycle', () => {
  const interpreter = primedInterpreter();
  frame(interpreter, 0.1, 100);
  frame(interpreter, 0.1, 133);
  frame(interpreter, 0.5, 166);
  interpreter.rearmPinchInteraction();
  assert.equal(frame(interpreter, 0.2, 199).pinchEvent, null);
  assert.equal(frame(interpreter, 0.2, 232).pinchEvent, 'pinch-contact');
});

test('brief tracking dropout preserves a confirmed pinch; reacquisition apart separates', () => {
  const interpreter = primedInterpreter();
  frame(interpreter, 0.2, 100);
  assert.equal(frame(interpreter, 0.2, 133).pinchEvent, 'pinch-contact');
  // Dropout: no landmarks at all. State must survive - the controller has
  // already hidden the form and is waiting for separation.
  interpreter.process({ landmarks: [], handedness: [] }, 166);
  assert.equal(interpreter.pinchInteraction.state, 'pinched');
  interpreter.process({ landmarks: [], handedness: [] }, 199);
  assert.equal(interpreter.pinchInteraction.state, 'pinched');
  // Reacquire still pinched: no duplicate contact event.
  assert.equal(frame(interpreter, 0.15, 232).pinchEvent, null);
  // Reacquire apart: separation fires from the preserved state.
  assert.equal(frame(interpreter, 0.5, 265).pinchEvent, 'pinch-separating');
});

test('tracking dropout during separating keeps the latch until re-arm', () => {
  const interpreter = primedInterpreter();
  frame(interpreter, 0.1, 100);
  frame(interpreter, 0.1, 133);
  assert.equal(frame(interpreter, 0.5, 166).pinchEvent, 'pinch-separating');
  interpreter.process({ landmarks: [], handedness: [] }, 199);
  assert.equal(interpreter.pinchInteraction.state, 'separating');
  // Session reset path (main.js onIdle / ACTIVE) re-arms cleanly.
  interpreter.rearmPinchInteraction();
  assert.equal(interpreter.pinchInteraction.state, 'ready');
  assert.equal(frame(interpreter, 0.2, 232).pinchEvent, null);
  assert.equal(frame(interpreter, 0.2, 265).pinchEvent, 'pinch-contact');
});

test('repeated pinch cycles stay in sync across re-arms', () => {
  const interpreter = primedInterpreter();
  let t = 100;
  for (let cycle = 0; cycle < 4; cycle += 1) {
    assert.equal(frame(interpreter, 0.1, t).pinchEvent, 'pinch-contact'); t += 33;
    assert.equal(frame(interpreter, 0.15, t).pinchEvent, null); t += 33;
    assert.equal(frame(interpreter, 0.4, t).pinchEvent, 'pinch-separating'); t += 33;
    assert.equal(frame(interpreter, 0.9, t).pinchEvent, null); t += 33;
    interpreter.rearmPinchInteraction();
  }
});

test('pinch ratio is palm-relative, not screen-relative', () => {
  const interpreter = primedInterpreter();
  const snapshot = frame(interpreter, 0.15, 100);
  assert.ok(Math.abs(snapshot.pinchRatio - 0.15) < 0.02, `ratio=${snapshot.pinchRatio}`);
});

test('secondary fist still produces a materialize control event while primary holds L', () => {
  const interpreter = new GestureInterpreter(SETTINGS, { mirror: true });
  const primary = handAtRatio(1.0);
  const secondary = handAtRatio(1.0).map((pt) => ({ x: pt.x - 0.25, y: pt.y, z: 0 }));
  // Curl the secondary hand into a fist: all tips folded toward the palm.
  const fistTips = { 8: [0.45, 0.62], 12: [0.52, 0.57], 16: [0.6, 0.59], 20: [0.67, 0.62] };
  for (const [idx, [x, y]] of Object.entries(fistTips)) secondary[Number(idx)] = { x: x - 0.25, y, z: 0 };
  secondary[6] = { x: 0.44 - 0.25, y: 0.63, z: 0 };
  // Thumb wraps over the curled fingers (not abducted): prevents the
  // accidental L-pose classification a spread thumb would trigger.
  secondary[4] = { x: 0.58 - 0.25, y: 0.6, z: 0 };
  secondary[3] = { x: 0.5 - 0.25, y: 0.64, z: 0 };
  secondary[10] = { x: 0.52 - 0.25, y: 0.6, z: 0 };
  secondary[14] = { x: 0.6 - 0.25, y: 0.62, z: 0 };
  secondary[18] = { x: 0.67 - 0.25, y: 0.65, z: 0 };
  const events = [];
  let snapshot = null;
  for (let i = 0; i < 5; i += 1) {
    snapshot = interpreter.process({
      landmarks: [primary, secondary],
      handedness: [[{ categoryName: 'Left', score: 0.99 }], [{ categoryName: 'Right', score: 0.99 }]],
      frameTimestampMs: i * 33,
      inferenceCompletedAtMs: i * 33,
    }, i * 33);
    if (snapshot.controlEvent) events.push(snapshot.controlEvent);
  }
  assert.deepEqual(events, ['materialize']);
  assert.equal(snapshot.primary?.id === snapshot.controlId, false);
});

test('pinch ratio is aspect-corrected to actual pixels (16:9 is not square)', () => {
  // Fixture gap is purely vertical (0.05 normalized) over a mostly
  // horizontal palm span (0.24 normalized).
  const landmarks = handAtRatio(0.05 / PALM);
  const wide = analyzeHand(landmarks, { width: 1920, height: 1080 });
  const square = analyzeHand(landmarks, { width: 640, height: 640 });
  // Vertical gap at 1080p: 0.05 * 1080 = 54px exactly.
  assert.ok(Math.abs(wide.pinchDistancePx - 54) < 1, `wide dist=${wide.pinchDistancePx}`);
  assert.ok(wide.palmWidthPx > 400, `wide palm=${wide.palmWidthPx}`);
  // The naive normalized ratio (0.05/0.242) differs from the pixel ratio on
  // a non-square frame - aspect correction must produce the pixel one.
  assert.ok(Math.abs(wide.pinchRatio2D - 54 / wide.palmWidthPx) < 0.001);
  assert.ok(Math.abs(wide.pinchRatio2D - square.pinchRatio2D) > 0.03,
    `wide=${wide.pinchRatio2D} square=${square.pinchRatio2D}`);
});

test('edge-on palm falls back to palm length instead of exploding the ratio', () => {
  const landmarks = handAtRatio(0.3);
  // Collapse the MCP span (edge-on hand): pinky MCP onto index MCP.
  landmarks[17] = { ...landmarks[5] };
  const metrics = analyzeHand(landmarks, { width: 1920, height: 1080 });
  assert.ok(metrics.palmWidthPx > 100, `fallback palm=${metrics.palmWidthPx}`);
  assert.ok(metrics.pinchRatio2D < 2, `ratio=${metrics.pinchRatio2D}`);
});
