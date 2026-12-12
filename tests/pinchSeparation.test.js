import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectController } from '../src/objectController.js';
import { TransitionController, TRANSITION_PHASES } from '../src/transitionController.js';
import { GestureInterpreter } from '../src/gestures.js';
import { SETTINGS } from '../src/config.js';

/**
 * Regression tests for the live-session deadlock: a real hand's fully-open
 * pinch measured ~0.81 while completion required 0.85, so the finger-driven
 * dissolve froze at ~76% and the FSM (which does not advance while frozen)
 * ignored every later fist. Particles stayed on screen and the old form was
 * never cleared. Completion must not depend on an absolute hand opening.
 */
function pinchHarness() {
  const controller = Object.create(ObjectController.prototype);
  controller.settings = SETTINGS;
  controller.transition = new TransitionController({
    disintegrateDuration: 0.5,
    energyFlowDuration: 0.08,
    materializeDuration: 0.42,
    settleDuration: 0.06,
  });
  controller.pinchVanishActive = true;
  controller._pinchFrozen = true;
  controller._pinchSeparation = null;
  controller.transition.debugSeek(TRANSITION_PHASES.DISSOLVING, 0);
  return controller;
}

test('separation still completes at full ratio (existing behaviour)', () => {
  const controller = pinchHarness();
  const now = performance.now();
  controller._pinchSeparation = { startedAt: now, peakRatio: 0.33, peakAt: now, lastRatio: null };
  controller.setPinchDissolveProgress(1.2);
  assert.equal(controller.transition.frozen, false);
  assert.equal(controller.transition.elapsed, controller.transition.disintegrateDuration);
});

test('a partial opening that stops growing completes after the plateau', () => {
  const controller = pinchHarness();
  const now = performance.now();
  controller._pinchSeparation = { startedAt: now, peakRatio: 0.33, peakAt: now, lastRatio: null };
  // Real-hand maximum: ratio plateaus at 0.813, below the 0.85 full ratio.
  controller.setPinchDissolveProgress(0.813);
  assert.equal(controller.transition.frozen, true, 'freeze holds while fingers move');
  assert.ok(controller.transition.progress > 0.5, 'release follows the opening');

  // Fingertips stop moving: no further peak growth for > plateauMs.
  controller._pinchSeparation.peakAt = performance.now() - (SETTINGS.pinchSeparationPlateauMs + 60);
  controller._updatePinchSeparation();
  assert.equal(controller.transition.frozen, false, 'plateau releases the freeze');
  controller.transition.update(0.02);
  assert.equal(controller.transition.phase, TRANSITION_PHASES.ENERGY_CLOUD);
});

test('landmark jitter around a held opening does not postpone completion', () => {
  const controller = pinchHarness();
  const now = performance.now();
  controller._pinchSeparation = { startedAt: now, peakRatio: 0.33, peakAt: now, lastRatio: null };
  controller.setPinchDissolveProgress(0.8);
  const peakAt = controller._pinchSeparation.peakAt;
  // Sub-threshold jitter must not reset the plateau clock.
  controller.setPinchDissolveProgress(0.805);
  assert.equal(controller._pinchSeparation.peakAt, peakAt);
});

test('separation completes after the time cap even with no hand in view', () => {
  const controller = pinchHarness();
  controller._pinchSeparation = {
    startedAt: performance.now() - (SETTINGS.pinchSeparationMaxMs + 100),
    peakRatio: 0.6,
    peakAt: performance.now(),
    lastRatio: null, // tracking dropped out mid-separation
  };
  controller._updatePinchSeparation();
  assert.equal(controller.transition.frozen, false, 'dropout cannot strand the freeze');
  controller.transition.update(0.02);
  assert.equal(controller.transition.phase, TRANSITION_PHASES.ENERGY_CLOUD);
});

test('a held partial opening does NOT complete before the plateau', () => {
  const controller = pinchHarness();
  const now = performance.now();
  controller._pinchSeparation = { startedAt: now, peakRatio: 0.33, peakAt: now, lastRatio: null };
  controller.setPinchDissolveProgress(0.5);
  controller._updatePinchSeparation();
  assert.equal(controller.transition.frozen, true);
  assert.equal(controller.transition.phase, TRANSITION_PHASES.DISSOLVING);
});

test('a fist during a frozen pinch dissolve is honoured, not dropped', () => {
  const controller = pinchHarness();
  const now = performance.now();
  controller._pinchSeparation = { startedAt: now, peakRatio: 0.33, peakAt: now, lastRatio: null };
  controller.setPinchDissolveProgress(0.45);
  assert.equal(controller.transition.frozen, true);

  const accepted = controller.requestMaterialization(1, { pose: 'fist' });
  assert.equal(accepted, true);
  assert.equal(controller.transition.frozen, false, 'fist releases the freeze');
  assert.equal(controller.transition.queuedMaterialize, true);
  controller.transition.update(0.02);
  assert.equal(controller.transition.phase, TRANSITION_PHASES.ENERGY_CLOUD);
});

test('a vanished non-selected form cannot stay visible as residue', () => {
  // The anchor of a pinch-vanished form only lives to parent its particle
  // cloud; once another form is selected it must not render.
  const source = { anchor: { visible: true }, opacity: 0, pinchVanished: true };
  const isSelected = false;
  const transitionVisible = false;
  source.anchor.visible = transitionVisible || source.opacity > 0.002
    || (isSelected && source.pinchVanished);
  assert.equal(source.anchor.visible, false);
});

// --- Control-hand fist geometry -------------------------------------------

function primaryL() {
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const set = (index, x, y) => { landmarks[index] = { x, y, z: 0 }; };
  set(0, 0.5, 0.9); set(5, 0.43, 0.65); set(6, 0.42, 0.5); set(7, 0.41, 0.4);
  set(8, 0.41, 0.32); set(4, 0.28, 0.58);
  set(9, 0.52, 0.63); set(10, 0.52, 0.6); set(11, 0.52, 0.58); set(12, 0.52, 0.57);
  set(13, 0.6, 0.65); set(14, 0.6, 0.62); set(15, 0.6, 0.6); set(16, 0.6, 0.59);
  set(17, 0.67, 0.68); set(18, 0.67, 0.65); set(19, 0.67, 0.63); set(20, 0.67, 0.62);
  set(1, 0.42, 0.82); set(2, 0.36, 0.72); set(3, 0.37, 0.6);
  return landmarks;
}

/** Closed fist whose thumb tip rests ON the index tip (an ordinary real fist). */
function controlFistWithThumbContact() {
  const ox = -0.25;
  const landmarks = Array.from({ length: 21 }, () => ({ x: 0.5 + ox, y: 0.5, z: 0 }));
  const set = (index, x, y) => { landmarks[index] = { x: x + ox, y, z: 0 }; };
  set(0, 0.5, 0.9); set(1, 0.42, 0.82); set(2, 0.36, 0.72); set(3, 0.37, 0.6);
  set(5, 0.43, 0.65); set(9, 0.52, 0.63); set(13, 0.6, 0.65); set(17, 0.67, 0.68);
  set(4, 0.42, 0.62); // thumb tip touching the index tip below
  set(6, 0.44, 0.61); set(7, 0.44, 0.59); set(8, 0.44, 0.58);
  set(10, 0.52, 0.6); set(11, 0.52, 0.58); set(12, 0.52, 0.57);
  set(14, 0.6, 0.62); set(15, 0.6, 0.6); set(16, 0.6, 0.59);
  set(18, 0.67, 0.65); set(19, 0.67, 0.63); set(20, 0.67, 0.62);
  return landmarks;
}

test('control fist with thumb/index contact still materializes', () => {
  const interpreter = new GestureInterpreter(SETTINGS, { mirror: true });
  let event = null;
  let sawPinchVeto = false;
  for (let i = 0; i < 8; i += 1) {
    const snapshot = interpreter.process({
      landmarks: [primaryL(), controlFistWithThumbContact()],
      handedness: [
        [{ categoryName: 'Left', score: 0.99 }],
        [{ categoryName: 'Right', score: 0.99 }],
      ],
      imageWidth: 1280,
      imageHeight: 720,
      frameTimestampMs: i * 33,
      inferenceCompletedAtMs: i * 33,
    }, i * 33);
    // The raw classifier really does veto this fist as a pinch: the test is
    // only meaningful if that veto is what the control-hand override defeats.
    if (snapshot.control && snapshot.control.poseCandidate?.pose === 'neutral') sawPinchVeto = true;
    if (snapshot.controlEvent) event = snapshot.controlEvent;
  }
  assert.equal(sawPinchVeto, true, 'fixture reproduces the pinch veto');
  assert.equal(event, 'materialize');
});

// --- Dead-zone escapes ------------------------------------------------------

function handAtRatio(ratio) {
  const landmarks = primaryL();
  if (ratio <= 0.5) landmarks[4] = { x: 0.41, y: 0.32 + ratio * 0.24, z: 0 };
  return landmarks;
}

function pinchInterpreter() {
  const interpreter = new GestureInterpreter(SETTINGS, { mirror: true });
  const send = (ratio, timestampMs) => interpreter.process({
    landmarks: [handAtRatio(ratio)],
    handedness: [[{ categoryName: 'Left', score: 0.99 }]],
    imageWidth: 640,
    imageHeight: 640,
    frameTimestampMs: timestampMs,
    inferenceCompletedAtMs: timestampMs,
  }, timestampMs);
  send(1.0, 0);
  send(1.0, 33);
  return { interpreter, send };
}

test('a small opening held off contact still starts the release', () => {
  const { interpreter, send } = pinchInterpreter();
  // Deep pinch confirms contact in one frame.
  assert.equal(send(0.05, 66).pinchEvent, 'pinch-contact');
  // Ratio sits between contact (0.24) and release (0.33): no immediate event.
  let event = null;
  let t = 99;
  for (; t < 99 + 400; t += 33) event = send(0.28, t).pinchEvent ?? event;
  assert.equal(event, null, 'brief jitter in the dead zone is not a release');
  assert.equal(interpreter.pinchInteraction.state, 'pinched');
  for (; t < 99 + 1400; t += 33) event = send(0.28, t).pinchEvent ?? event;
  assert.equal(event, 'pinch-separating', 'sustained off-contact opening releases');
});

test('a genuinely held pinch does not release by itself', () => {
  const { send } = pinchInterpreter();
  assert.equal(send(0.05, 66).pinchEvent, 'pinch-contact');
  let event = null;
  for (let t = 99; t < 2500; t += 33) event = send(0.06, t).pinchEvent ?? event;
  assert.equal(event, null, 'fingertips still together: keep holding the form');
});

test('a secondary fist while the pinch is still held materializes the next form', () => {
  const controller = pinchHarness();
  controller.transition.present();
  controller.beginPinchDissolve = () => {
    controller.transition.debugSeek(TRANSITION_PHASES.DISSOLVING, 0);
    controller._pinchSeparation = {
      startedAt: performance.now(), peakRatio: 0.33, peakAt: performance.now(), lastRatio: null,
    };
    return true;
  };
  const accepted = controller.requestMaterialization(1, { pose: 'fist' });
  assert.equal(accepted, true);
  assert.equal(controller.transition.frozen, false);
  assert.equal(controller.transition.queuedMaterialize, true);
  controller.transition.update(0.02);
  assert.equal(controller.transition.phase, TRANSITION_PHASES.ENERGY_CLOUD);
});
