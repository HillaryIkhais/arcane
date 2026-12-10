import test from 'node:test';
import assert from 'node:assert/strict';
import { ExperienceFlow, FLOW_STATES } from '../src/experienceFlow.js';
import { SETTINGS } from '../src/config.js';
import { TRANSITION_PHASES } from '../src/transitionController.js';

function makeFlow() {
  const states = [];
  const events = [];
  const flow = new ExperienceFlow({
    settings: SETTINGS,
    onStateChange: (next, previous) => states.push({ next, previous }),
    onEnvironment: () => events.push('environment'),
    onInitialMaterialize: () => events.push('initial-materialize'),
    onDeactivate: () => events.push('deactivate'),
  });
  return { flow, states, events };
}

/** Walk from camera idle to an active, fully formed object. */
function activate(flow, start = 1000) {
  flow.notePrimary(true, true, start);
  flow.update(start + SETTINGS.activationHoldMs + 1);
  flow.update(start + SETTINGS.activationHoldMs + SETTINGS.environmentEnterMs + 2);
  assert.equal(flow.state, FLOW_STATES.INITIAL_MATERIALIZATION);
  flow.syncTransition(TRANSITION_PHASES.ACTIVE, start + 900);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
}

test('camera idle follows the exact activation sequence', () => {
  const { flow, states } = makeFlow();
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);
  assert.equal(flow.environmentVisible, false);
  assert.equal(flow.gesturesLive, false);

  flow.notePrimary(true, false, 1000);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE); // a fist is not activation

  flow.notePrimary(true, true, 1010);
  assert.equal(flow.state, FLOW_STATES.ACTIVATION_DETECTED);
  assert.equal(flow.gesturesLive, false);

  flow.update(1082);
  assert.equal(flow.state, FLOW_STATES.ENVIRONMENT_ENTERING);
  assert.equal(flow.environmentVisible, true);

  flow.update(1265);
  assert.equal(flow.state, FLOW_STATES.INITIAL_MATERIALIZATION);

  flow.syncTransition(TRANSITION_PHASES.MATERIALIZING, 1270);
  assert.equal(flow.state, FLOW_STATES.INITIAL_MATERIALIZATION);
  flow.syncTransition(TRANSITION_PHASES.SETTLING, 1700);
  assert.equal(flow.state, FLOW_STATES.SETTLING);
  flow.syncTransition(TRANSITION_PHASES.ACTIVE, 1800);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
  assert.equal(flow.gesturesLive, true);

  assert.deepEqual(states.map((entry) => entry.next), [
    FLOW_STATES.ACTIVATION_DETECTED,
    FLOW_STATES.ENVIRONMENT_ENTERING,
    FLOW_STATES.INITIAL_MATERIALIZATION,
    FLOW_STATES.SETTLING,
    FLOW_STATES.ACTIVE,
  ]);
  assert.equal(flow.rejectedTransitions, 0);
});

test('the cuboid and first object are one coordinated activation event', () => {
  const { flow, events } = makeFlow();
  flow.notePrimary(true, true, 1000);
  flow.update(1000 + SETTINGS.activationHoldMs + 1);
  assert.equal(flow.state, FLOW_STATES.ENVIRONMENT_ENTERING);
  assert.deepEqual(events, ['environment']);

  flow.update(1000 + SETTINGS.activationHoldMs + SETTINGS.environmentEnterMs + 2);
  assert.equal(flow.state, FLOW_STATES.INITIAL_MATERIALIZATION);
  assert.deepEqual(events, ['environment', 'initial-materialize']);
});

test('the transformation cycle stays inside the same spatial environment', () => {
  const { flow } = makeFlow();
  activate(flow);

  flow.syncTransition(TRANSITION_PHASES.DISSOLVING, 2000);
  assert.equal(flow.state, FLOW_STATES.DISSOLVING);
  assert.equal(flow.environmentVisible, true);
  assert.equal(flow.gesturesLive, true); // a fist may queue during dissolve

  flow.syncTransition(TRANSITION_PHASES.ENERGY_CLOUD, 2300);
  assert.equal(flow.state, FLOW_STATES.PARTICLE_TRANSITION);
  flow.syncTransition(TRANSITION_PHASES.MATERIALIZING, 2400);
  assert.equal(flow.state, FLOW_STATES.MATERIALIZING);
  flow.syncTransition(TRANSITION_PHASES.SETTLING, 2900);
  assert.equal(flow.state, FLOW_STATES.SETTLING);
  flow.syncTransition(TRANSITION_PHASES.ACTIVE, 3050);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
  assert.equal(flow.rejectedTransitions, 0);
});

test('tracking loss preserves the visual state and suspends all gestures', () => {
  const { flow } = makeFlow();
  activate(flow, 1000);
  flow.notePrimary(true, false, 3000);

  flow.notePrimary(false, false, 3050);
  flow.update(3300);
  assert.equal(flow.state, FLOW_STATES.ACTIVE); // inside the grace period

  flow.update(3400);
  assert.equal(flow.state, FLOW_STATES.TRACKING_LOST);
  assert.equal(flow.environmentVisible, true);
  assert.equal(flow.gesturesLive, false);

  // A hand returning with an open palm must not be read as a dissolve.
  flow.notePrimary(true, false, 3450);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
  assert.equal(flow.gesturesLive, true);
});

test('sustained absence returns to camera idle and re-arms activation', () => {
  const { flow } = makeFlow();
  activate(flow, 1000);
  flow.notePrimary(true, false, 2000);

  flow.update(2400);
  assert.equal(flow.state, FLOW_STATES.TRACKING_LOST);
  flow.update(2000 + SETTINGS.idleTimeoutMs + 1);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);
  assert.equal(flow.environmentVisible, false);
  assert.equal(flow.pointHeld, false);

  flow.notePrimary(true, true, 7000);
  assert.equal(flow.state, FLOW_STATES.ACTIVATION_DETECTED);
});

test('a sustained primary fist deactivates without touching secondary transforms', () => {
  const { flow, events } = makeFlow();
  activate(flow, 1000);
  const t = 2000;
  flow.notePrimary(true, false, t);

  // A brief flex is not an exit.
  assert.equal(flow.notePrimaryExit(true, t), false);
  assert.equal(flow.notePrimaryExit(true, t + SETTINGS.exitHoldMs - 1), false);
  assert.equal(flow.notePrimaryExit(false, t + SETTINGS.exitHoldMs), false);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);

  // A curl held past the confirmation window is.
  const heldAt = t + SETTINGS.exitHoldMs + 500;
  assert.equal(flow.notePrimaryExit(true, heldAt), false);
  assert.equal(flow.notePrimaryExit(true, heldAt + SETTINGS.exitHoldMs), true);
  assert.equal(flow.state, FLOW_STATES.DEACTIVATING);
  assert.equal(flow.environmentVisible, true); // still fading, not rebuilt
  assert.equal(flow.gesturesLive, false); // secondary fist cannot advance now
  assert.deepEqual(events.filter((event) => event === 'deactivate'), ['deactivate']);

  assert.equal(flow.completeDeactivation(heldAt + SETTINGS.exitHoldMs + SETTINGS.exitFadeMs), true);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);
  assert.equal(flow.environmentVisible, false);
  assert.equal(flow.rejectedTransitions, 0);
});

test('tracking loss and brief fists never close the spatial field', () => {
  const { flow } = makeFlow();
  activate(flow, 1000);
  flow.notePrimary(true, false, 2000);
  flow.notePrimaryExit(true, 2000);
  flow.notePrimaryExit(false, 2300);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);

  flow.notePrimaryExit(true, 2400);
  flow.notePrimary(false, false, 2450);
  flow.update(2800);
  assert.equal(flow.state, FLOW_STATES.TRACKING_LOST);
  assert.equal(flow.notePrimaryExit(true, 2850), false);
  assert.equal(flow.state, FLOW_STATES.TRACKING_LOST);

  flow.notePrimary(true, false, 2900);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
  assert.equal(flow.notePrimaryExit(true, 2900 + 100), false);
  assert.equal(flow.notePrimaryExit(true, 2900 + 100 + SETTINGS.exitHoldMs), true);
  assert.equal(flow.state, FLOW_STATES.DEACTIVATING);
  assert.equal(flow.rejectedTransitions, 0);
});

test('a held L pose after exit does not immediately re-summon the space', () => {
  const { flow } = makeFlow();
  activate(flow, 1000);
  const exitAt = 2000 + SETTINGS.exitHoldMs;
  flow.notePrimaryExit(true, 2000);
  flow.notePrimaryExit(true, exitAt);
  assert.equal(flow.state, FLOW_STATES.DEACTIVATING);

  flow.notePrimary(true, true, exitAt + 20);
  flow.completeDeactivation(exitAt + SETTINGS.exitFadeMs + 1);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);

  flow.notePrimary(true, true, exitAt + SETTINGS.exitFadeMs + 100);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);
  flow.notePrimary(false, false, exitAt + SETTINGS.exitFadeMs + 200);
  flow.notePrimary(true, true, exitAt + SETTINGS.exitFadeMs + 300);
  assert.equal(flow.state, FLOW_STATES.ACTIVATION_DETECTED);
});

test('invalid state jumps are rejected instead of guessed', () => {
  const { flow } = makeFlow();
  assert.equal(flow.setState(FLOW_STATES.ACTIVE, 0), false);
  assert.equal(flow.setState(FLOW_STATES.MATERIALIZING, 0), false);
  assert.equal(flow.rejectedTransitions, 2);
  assert.equal(flow.state, FLOW_STATES.CAMERA_IDLE);
});

test('preview mode keeps the environment active without a gesture', () => {
  const { flow } = makeFlow();
  flow.enterPreview();
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
  assert.equal(flow.environmentVisible, true);
  assert.equal(flow.gesturesLive, true);
  flow.notePrimary(false, false, 5000);
  flow.update(99999);
  assert.equal(flow.state, FLOW_STATES.ACTIVE);
});
