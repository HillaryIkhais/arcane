export class OneEuroFilter {
  constructor(minCutoff = 1, beta = 0, dCutoff = 1) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.lastValue = null;
    this.lastDerivative = 0;
    this.lastTime = null;
  }

  alpha(cutoff, deltaTime) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / deltaTime);
  }

  filter(value, timestamp) {
    if (!Number.isFinite(value)) return this.lastValue ?? 0;
    if (this.lastValue === null || this.lastTime === null) {
      this.lastValue = value;
      this.lastTime = timestamp;
      return value;
    }
    const deltaTime = Math.max((timestamp - this.lastTime) / 1000, 1 / 240);
    const derivative = (value - this.lastValue) / deltaTime;
    const derivativeAlpha = this.alpha(this.dCutoff, deltaTime);
    this.lastDerivative += derivativeAlpha * (derivative - this.lastDerivative);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.lastDerivative);
    const valueAlpha = this.alpha(cutoff, deltaTime);
    this.lastValue += valueAlpha * (value - this.lastValue);
    this.lastTime = timestamp;
    return this.lastValue;
  }
}

export class OneEuroVector2 {
  constructor({ minCutoff = 1, beta = 0, dCutoff = 1 } = {}) {
    this.filters = ['x', 'y'].map(() => new OneEuroFilter(minCutoff, beta, dCutoff));
    this.value = null;
  }

  filter(point, timestamp) {
    const x = this.filters[0].filter(point.x ?? 0, timestamp);
    const y = this.filters[1].filter(point.y ?? 0, timestamp);
    this.value = { x, y };
    return this.value;
  }
}

export class OneEuroVector3 {
  constructor({ minCutoff = 1, beta = 0, dCutoff = 1 } = {}) {
    this.filters = ['x', 'y', 'z'].map(() => new OneEuroFilter(minCutoff, beta, dCutoff));
    this.value = null;
    this.velocity = { x: 0, y: 0, z: 0 };
  }

  filter(point, timestamp) {
    const values = ['x', 'y', 'z'].map((key, index) =>
      this.filters[index].filter(point[key] ?? 0, timestamp),
    );
    this.value = { x: values[0], y: values[1], z: values[2] };
    const derivatives = this.filters.map((filter) => filter.lastDerivative);
    this.velocity = { x: derivatives[0], y: derivatives[1], z: derivatives[2] };
    return this.value;
  }

  /** Render-side prediction compensates for the sensor-to-draw interval. */
  predict(milliseconds, maxDistance) {
    if (!this.value) return null;
    const seconds = Math.max(milliseconds, 0) / 1000;
    const step = {
      x: this.velocity.x * seconds,
      y: this.velocity.y * seconds,
      z: this.velocity.z * seconds,
    };
    const magnitude = Math.hypot(step.x, step.y, step.z);
    if (magnitude <= maxDistance) {
      return {
        x: this.value.x + step.x,
        y: this.value.y + step.y,
        z: this.value.z + step.z,
      };
    }
    const scale = maxDistance / magnitude;
    return {
      x: this.value.x + step.x * scale,
      y: this.value.y + step.y * scale,
      z: this.value.z + step.z * scale,
    };
  }
}
