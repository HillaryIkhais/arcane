import test from 'node:test';
import assert from 'node:assert/strict';

import {
  combinedScaleFactor,
  cuboidDims,
  depthScaleFactor,
  handLengthWorld,
  handMetrics,
  handOrientation,
  spanScaleFactor,
  thumbContactAnchor,
} from '../src/handSpatial.js';

/** Geometry-valid 21-landmark hand, raw camera space (y down, z depth). */
function makeLandmarks(overrides = {}) {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const set = (index, x, y, z = 0) => {
    landmarks[index] = { x, y, z };
  };

  set(0, 0.5, 0.9);            // wrist
  set(1, 0.42, 0.82); set(2, 0.36, 0.72); set(3, 0.37, 0.6);
  set(4, 0.35, 0.52);          // thumb tip — the contact anchor
  set(5, 0.43, 0.65);          // index MCP
  set(6, 0.42, 0.5); set(7, 0.41, 0.4);
  set(8, 0.41, 0.32);          // index tip
  set(9, 0.52, 0.63);          // middle MCP
  set(10, 0.52, 0.46); set(11, 0.52, 0.38); set(12, 0.52, 0.28);
  set(13, 0.6, 0.65); set(14, 0.6, 0.49); set(15, 0.6, 0.41); set(16, 0.6, 0.33);
  set(17, 0.67, 0.68);         // pinky MCP
  set(18, 0.68, 0.56); set(19, 0.68, 0.49); set(20, 0.68, 0.43);

  for (const [index, point] of Object.entries(overrides)) {
    landmarks[Number(index)] = point;
  }
  return landmarks;
}

test('handMetrics reads span as thumb-index distance in palm widths', () => {
  const landmarks = makeLandmarks();
  const metrics = handMetrics(landmarks);

  assert.ok(metrics, 'metrics are produced for a 21-landmark hand');
  assert.ok(metrics.palmWidth > 0);
  // Thumb (0.35,0.52) → index tip (0.41,0.32) ÷ palm width.
  assert.ok(metrics.span > 0.5 && metrics.span < 3, `span=${metrics.span}`);
  assert.ok(metrics.apparentSize > 0);
  assert.deepEqual(
    [metrics.thumbTip.x, metrics.thumbTip.y],
    [0.35, 0.52],
    'the thumb tip is retained for the contact anchor',
  );
});

test('handMetrics rejects a malformed hand', () => {
  assert.equal(handMetrics(null), null);
  assert.equal(handMetrics([{ x: 0, y: 0 }]), null);
});

test('thumbContactAnchor sits on the thumb tip, jitter-damped toward the palm', () => {
  const landmarks = makeLandmarks();
  const anchor = thumbContactAnchor(landmarks, 0.85);
  const tip = landmarks[4];

  // Blended 85% toward the thumb, so it stays much closer to the tip than to
  // the palm and never displaces the fingertip as the reference.
  assert.ok(Math.abs(anchor.x - tip.x) < 0.1, `anchor.x=${anchor.x}`);
  assert.ok(Math.abs(anchor.y - tip.y) < 0.1, `anchor.y=${anchor.y}`);
  // A full blend reproduces the raw tip exactly.
  const full = thumbContactAnchor(landmarks, 1);
  assert.equal(full.x, tip.x);
  assert.equal(full.y, tip.y);
});

test('spanScaleFactor applies a deadband then a clamped linear response', () => {
  const baseline = 1.2;
  const options = { deadband: 0.1, gain: 1.6, min: 0.72, max: 1.5 };

  assert.equal(spanScaleFactor(baseline, baseline, options), 1, 'baseline → 1');
  assert.equal(spanScaleFactor(baseline + 0.05, baseline, options), 1, 'inside deadband → 1');
  assert.equal(spanScaleFactor(baseline - 0.05, baseline, options), 1, 'inside deadband → 1');

  const grown = spanScaleFactor(baseline + 0.3, baseline, options);
  assert.ok(grown > 1, `span grew → factor grew (${grown})`);

  const shrunk = spanScaleFactor(baseline - 0.3, baseline, options);
  assert.ok(shrunk < 1, `span shrank → factor shrank (${shrunk})`);

  assert.equal(spanScaleFactor(baseline + 5, baseline, options), 1.5, 'clamped at max');
  assert.equal(spanScaleFactor(0.001, baseline, options), 0.72, 'clamped at min');
});

test('spanScaleFactor is safe with missing baselines and honours the per-object multiplier', () => {
  assert.equal(spanScaleFactor(1.4, null), 1, 'no baseline → 1');
  assert.equal(spanScaleFactor(Number.NaN, 1.2), 1, 'NaN span → 1');

  const options = { deadband: 0.1, gain: 1.6, min: 0.5, max: 2 };
  const mild = spanScaleFactor(1.6, 1.2, { ...options, multiplier: 1 });
  const strong = spanScaleFactor(1.6, 1.2, { ...options, multiplier: 1.5 });
  assert.ok(strong > mild, 'a larger multiplier reacts more strongly');
});

test('depthScaleFactor maps apparent size to a clamped zoom', () => {
  const options = { gain: 1, min: 0.8, max: 1.3 };

  assert.equal(depthScaleFactor(0.3, 0.3, options), 1, 'at baseline → 1');
  assert.ok(depthScaleFactor(0.42, 0.3, options) > 1, 'closer hand → larger form');
  assert.ok(depthScaleFactor(0.2, 0.3, options) < 1, 'farther hand → smaller form');
  assert.equal(depthScaleFactor(10, 0.3, options), 1.3, 'clamped at max');
  assert.equal(depthScaleFactor(0.01, 0.3, options), 0.8, 'clamped at min');
  assert.equal(depthScaleFactor(0.3, 0, options), 1, 'zero baseline → 1');
});

test('handOrientation keeps an upright hand near neutral and clamps extremes', () => {
  const neutral = handOrientation(makeLandmarks());
  assert.ok(Math.abs(neutral.yaw) < 0.2, `yaw=${neutral.yaw}`);
  assert.ok(Math.abs(neutral.roll) < 0.2, `roll=${neutral.roll}`);

  // Index aimed far to the right and down: yaw/roll must stay inside limits.
  const extreme = handOrientation(makeLandmarks({
    8: { x: 0.95, y: 0.95, z: 0 },
    5: { x: 0.43, y: 0.65, z: 0 },
    9: { x: 0.9, y: 0.63, z: 0 },
  }));
  assert.ok(extreme.yaw <= 0.5 + 1e-9, `yaw clamped (${extreme.yaw})`);
  assert.ok(extreme.roll <= 0.45 + 1e-9, `roll clamped (${extreme.roll})`);

  // An index tipped toward the lens produces pitch but stays clamped.
  const pitched = handOrientation(makeLandmarks({
    8: { x: 0.41, y: 0.32, z: -0.4 },
    5: { x: 0.43, y: 0.65, z: 0 },
  }));
  assert.ok(Math.abs(pitched.pitch) <= 0.35 + 1e-9, `pitch clamped (${pitched.pitch})`);
});

test('handOrientation mirrors yaw and roll with the preview', () => {
  const landmarks = makeLandmarks({ 8: { x: 0.6, y: 0.32, z: 0 } });
  const raw = handOrientation(landmarks, { mirror: false });
  const mirrored = handOrientation(landmarks, { mirror: true });

  assert.ok(
    Math.sign(mirrored.yaw) === -Math.sign(raw.yaw) || raw.yaw === 0,
    'yaw flips sign under mirroring',
  );
  assert.deepEqual(handOrientation(null), { yaw: 0, pitch: 0, roll: 0 });
});

test('cuboidDims scales every edge from the live hand length', () => {
  const dims = cuboidDims(1.05);
  assert.ok(Math.abs(dims.width - 2.2 * 1.05) < 1e-9);
  assert.ok(Math.abs(dims.height - 1.9 * 1.05) < 1e-9);
  assert.ok(Math.abs(dims.depth - 1.3 * 1.05) < 1e-9);

  // The box is defined in hand lengths, so doubling the hand doubles the box.
  const twice = cuboidDims(2.1);
  assert.ok(Math.abs(twice.width / dims.width - 2) < 1e-9);

  // A missing/invalid length falls back to unit size rather than NaN geometry.
  const fallback = cuboidDims(Number.NaN);
  assert.ok(Number.isFinite(fallback.width) && fallback.width > 0);
});

test('handLengthWorld measures the projected wrist→middle-MCP span', () => {
  const landmarks = makeLandmarks();
  // Identity projector: the "world" distance equals the landmark distance.
  const identity = (point) => ({ x: point.x, y: point.y, z: point.z ?? 0 });
  const length = handLengthWorld(landmarks, identity);

  const wrist = landmarks[0];
  const middleMcp = landmarks[9];
  const expected = Math.hypot(
    wrist.x - middleMcp.x,
    wrist.y - middleMcp.y,
    (wrist.z ?? 0) - (middleMcp.z ?? 0),
  );
  assert.ok(Math.abs(length - expected) < 1e-9, `length=${length} expected=${expected}`);

  assert.equal(handLengthWorld(landmarks, null), null, 'no projector → null');
  assert.equal(handLengthWorld(null, identity), null, 'no hand → null');
});

test('combinedScaleFactor keeps span and depth inside one shared envelope', () => {
  assert.equal(combinedScaleFactor(1, 1), 1, 'neutral inputs → base scale');
  assert.ok(Math.abs(combinedScaleFactor(1.2, 1.1) - 1.2) < 1e-9, 'normal product passes through');
  assert.equal(combinedScaleFactor(1.5, 1.3), 1.2, 'compounding cannot grow past 1.2');
  assert.equal(combinedScaleFactor(0.72, 0.8), 0.8, 'compounding cannot shrink below 0.8');
  assert.equal(combinedScaleFactor(Number.NaN, 1), 1, 'invalid input is neutral');
});
