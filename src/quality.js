/**
 * Adaptive rendering quality.
 *
 * FPS is sampled in fixed windows and changes require sustained evidence plus
 * a cooldown, so quality never oscillates between levels frame to frame. Manual
 * overrides (?quality=high|balanced|performance) lock the automatic controller
 * for deterministic captures and benchmarks.
 */

export const QUALITY_LEVELS = Object.freeze({
  high: Object.freeze({
    name: 'HIGH',
    pixelRatioCap: 1.75,
    bloomEnabled: true,
    bloomStrength: 0.36,
    shadows: true,
    shadowMapSize: 1024,
    ambientDensity: 1,
    cloudDensity: 1,
  }),
  balanced: Object.freeze({
    name: 'BALANCED',
    pixelRatioCap: 1.25,
    bloomEnabled: true,
    bloomStrength: 0.26,
    shadows: true,
    shadowMapSize: 512,
    ambientDensity: 0.7,
    cloudDensity: 0.7,
  }),
  performance: Object.freeze({
    name: 'PERFORMANCE',
    pixelRatioCap: 1,
    bloomEnabled: false,
    bloomStrength: 0.2,
    shadows: false,
    shadowMapSize: 512,
    ambientDensity: 0.45,
    cloudDensity: 0.5,
  }),
});

const ORDER = ['performance', 'balanced', 'high'];

export class QualityManager {
  constructor({ onChange = () => {}, windowMs = 2000, cooldownMs = 9000 } = {}) {
    this.onChange = onChange;
    this.windowMs = windowMs;
    this.cooldownMs = cooldownMs;
    this.level = 'high';
    this.locked = false;
    this.windowStart = 0;
    this.windowFrames = 0;
    this.windowTime = 0;
    this.lowWindows = 0;
    this.highWindows = 0;
    this.lastChange = -Infinity;
    this.lastFps = 60;
    this.history = [];
  }

  setLevel(name, reason = 'manual') {
    const key = String(name).toLowerCase();
    if (!QUALITY_LEVELS[key] || key === this.level) return false;
    this.level = key;
    this.lastChange = this.clock;
    this.lowWindows = 0;
    this.highWindows = 0;
    this.history.push({ level: key, reason, at: this.clock });
    this.onChange(QUALITY_LEVELS[key], key, reason);
    return true;
  }

  lock() {
    this.locked = true;
  }

  /** Feed one rendered frame. `timestampMs` is the rAF timestamp. */
  update(fps, timestampMs) {
    this.clock = timestampMs;
    if (!Number.isFinite(timestampMs) || this.locked) return this.level;

    if (!this.windowStart) this.windowStart = timestampMs;
    this.windowFrames += 1;
    this.windowTime += Number.isFinite(fps) && fps > 0 ? 1 / fps : 1 / 60;

    const windowElapsed = timestampMs - this.windowStart;
    if (windowElapsed < this.windowMs) return this.level;

    const averageFps = this.windowFrames / Math.max(this.windowTime, 0.001);
    this.lastFps = averageFps;
    this.windowStart = timestampMs;
    this.windowFrames = 0;
    this.windowTime = 0;

    // Three consecutive poor windows are required before stepping down; five
    // comfortable windows are required before stepping back up. Combined with
    // the cooldown this prevents visible quality pumping.
    if (averageFps < 24) {
      this.lowWindows += 1;
      this.highWindows = 0;
    } else if (averageFps > 50) {
      this.highWindows += 1;
      this.lowWindows = 0;
    } else {
      this.lowWindows = 0;
      this.highWindows = 0;
    }

    if (timestampMs - this.lastChange < this.cooldownMs) return this.level;

    const index = ORDER.indexOf(this.level);
    if (this.lowWindows >= 3 && index > 0) {
      this.setLevel(ORDER[index - 1], `sustained ${averageFps.toFixed(1)} FPS`);
    } else if (this.highWindows >= 5 && index < ORDER.length - 1) {
      this.setLevel(ORDER[index + 1], `sustained ${averageFps.toFixed(1)} FPS`);
    }
    return this.level;
  }

  getState() {
    return {
      level: this.level,
      label: QUALITY_LEVELS[this.level].name,
      locked: this.locked,
      lastFps: +this.lastFps.toFixed(1),
      history: this.history.map((entry) => ({ ...entry })),
    };
  }
}
