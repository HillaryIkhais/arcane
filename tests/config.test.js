import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HAND_SCALE,
  OBJECT_DEFINITIONS,
  SETTINGS,
  nextObjectId,
} from '../src/config.js';

test('the object sequence is Swan, Snoopy, Flowers, Dragon', () => {
  assert.deepEqual(
    OBJECT_DEFINITIONS.map((definition) => definition.id),
    ['swan', 'snoopy', 'flowers', 'dragon'],
  );
});

test('next and previous wrap around the complete object sequence', () => {
  assert.equal(nextObjectId('swan', 1), 'snoopy');
  assert.equal(nextObjectId('dragon', 1), 'swan');
  assert.equal(nextObjectId('swan', -1), 'dragon');
});

test('a full dissolve → cloud → materialize → settle arc lasts 0.7–1.2 s', () => {
  const total = SETTINGS.disintegrateDuration
    + SETTINGS.energyFlowDuration
    + SETTINGS.materializeDuration
    + SETTINGS.settleDuration;
  assert.ok(total >= 0.7 && total <= 1.2, `transition arc = ${total.toFixed(2)} s`);
});

test('per-model size profiles are fixed multiples of hand length', () => {
  // Reference spec: swan height 1.2–1.4×, Snoopy 0.85–1.05×, bouquet 1.15–1.4×,
  // dragon wingspan 1.3–1.5× hand length.
  const ranges = {
    swan: [1.2, 1.4],
    snoopy: [0.85, 1.05],
    flowers: [1.15, 1.4],
    dragon: [1.3, 1.5],
  };
  for (const definition of OBJECT_DEFINITIONS) {
    const [min, max] = ranges[definition.id];
    assert.ok(
      definition.sizeRatio >= min && definition.sizeRatio <= max,
      `${definition.id} sizeRatio ${definition.sizeRatio} outside ${min}–${max}`,
    );
    assert.ok(definition.contactOffset.x > 0, `${definition.id} sits right of the thumb`);
    assert.ok(Number.isFinite(definition.anchorNorm.y), `${definition.id} has a contact anchor`);
  }
});

test('the interaction volume is 2.0–2.5 wide and 1.6–2.0 high in hand lengths', () => {
  assert.ok(HAND_SCALE.cuboidWidthMul >= 2.0 && HAND_SCALE.cuboidWidthMul <= 2.5);
  assert.ok(HAND_SCALE.cuboidHeightMul >= 1.6 && HAND_SCALE.cuboidHeightMul <= 2.0);
});

test('the combined span × depth scale envelope is 0.8–1.2 of base scale', () => {
  assert.equal(HAND_SCALE.scaleFactorMin, 0.8);
  assert.equal(HAND_SCALE.scaleFactorMax, 1.2);
});

test('orientation is hand-derived and never a turntable', () => {
  assert.ok(HAND_SCALE.orientationYawLimit <= 0.5, 'yaw stays within the restrained range');
  assert.ok(HAND_SCALE.orientationPitchLimit <= 0.35);
  assert.ok(HAND_SCALE.orientationRollLimit <= 0.45);
  assert.ok(Math.abs(HAND_SCALE.bankLimit) <= 0.15, 'velocity banking stays subtle');
});
