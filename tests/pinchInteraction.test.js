import test from 'node:test';
import assert from 'node:assert/strict';
import { GestureInterpreter } from '../src/gestures.js';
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

test('losing the primary hand mid-pinch resets to ready', () => {
  const interpreter = primedInterpreter();
  frame(interpreter, 0.2, 100);
  assert.equal(frame(interpreter, 0.2, 133).pinchEvent, 'pinch-contact');
  interpreter.process({ landmarks: [], handedness: [] }, 166);
  assert.equal(interpreter.pinchInteraction.state, 'ready');
  frame(interpreter, 1.0, 199);
  frame(interpreter, 1.0, 232);
  assert.equal(frame(interpreter, 0.2, 265).pinchEvent, null);
  assert.equal(frame(interpreter, 0.2, 298).pinchEvent, 'pinch-contact');
});

test('pinch ratio is palm-relative, not screen-relative', () => {
  const interpreter = primedInterpreter();
  const snapshot = frame(interpreter, 0.15, 100);
  assert.ok(Math.abs(snapshot.pinchRatio - 0.15) < 0.02, `ratio=${snapshot.pinchRatio}`);
});
