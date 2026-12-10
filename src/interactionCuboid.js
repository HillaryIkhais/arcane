import * as THREE from 'three';

const BOX_SIZE = Object.freeze({ width: 2.3, height: 2.05, depth: 1.4 });
const SEGMENTS_PER_EDGE = 10;

function damp(current, target, lambda, delta) {
  return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * delta));
}

function buildEdges(size) {
  // `size` is a THREE.Vector3: x = width, y = height, z = depth.
  const hx = size.x / 2;
  const hy = size.y / 2;
  const hz = size.z / 2;
  const edges = [];
  for (const y of [-1, 1]) {
    for (const z of [-1, 1]) {
      edges.push([new THREE.Vector3(-hx, y * hy, z * hz), new THREE.Vector3(hx, y * hy, z * hz)]);
    }
  }
  for (const x of [-1, 1]) {
    for (const z of [-1, 1]) {
      edges.push([new THREE.Vector3(x * hx, -hy, z * hz), new THREE.Vector3(x * hx, hy, z * hz)]);
    }
  }
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      edges.push([new THREE.Vector3(x * hx, y * hy, -hz), new THREE.Vector3(x * hx, y * hy, hz)]);
    }
  }
  return edges;
}

/**
 * The spatial container, now a living environment.
 *
 * It keeps the essential structure — eight corners, twelve edges, transparent
 * interior, perspective containment — but the edges draw themselves in
 * sequence, light pulses flow along them, corners illuminate one after
 * another, and everything brightens with the primary hand's velocity. A
 * localized sprite marks a pinch. All of it remains translucent so the person
 * and the object stay the focus.
 */
export class InteractionCuboid {
  constructor(glowTexture, { lambda = 9 } = {}) {
    // The volume follows the spatial anchor closely enough to feel attached,
    // with just enough damping to remove landmark jitter.
    this.followLambda = lambda;
    this.group = new THREE.Group();
    this.group.name = 'interaction-cuboid';
    this.group.rotation.set(0.025, -0.17, 0.012);

    this.targetPosition = new THREE.Vector3();
    this.currentPosition = new THREE.Vector3();
    this.visibleTarget = false;
    this.visibleCurrent = false;
    this.reveal = 0;
    this.velocity = 0;
    this.pinchActive = false;
    this.accent = new THREE.Color(0xcfefff);
    this._localPinch = new THREE.Vector3();

    // The box is sized in hand lengths and may be re-sized as the viewer
    // moves; every edge, corner and the interior are rebuilt from it.
    this.size = new THREE.Vector3(BOX_SIZE.width, BOX_SIZE.height, BOX_SIZE.depth);
    this.edges = buildEdges(this.size);

    // Each edge is subdivided so a travelling pulse can be expressed through
    // vertex colours while remaining a single LineSegments draw call.
    const segmentCount = this.edges.length * SEGMENTS_PER_EDGE;
    this.segmentPositions = new Float32Array(segmentCount * 6);
    this.segmentColors = new Float32Array(segmentCount * 6);
    this.segmentGeometry = new THREE.BufferGeometry();
    const positionAttribute = new THREE.BufferAttribute(this.segmentPositions, 3);
    positionAttribute.setUsage(THREE.DynamicDrawUsage);
    this.segmentGeometry.setAttribute('position', positionAttribute);
    const colorAttribute = new THREE.BufferAttribute(this.segmentColors, 3);
    colorAttribute.setUsage(THREE.DynamicDrawUsage);
    this.segmentGeometry.setAttribute('color', colorAttribute);

    this.edgeMaterial = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.edgeLines = new THREE.LineSegments(this.segmentGeometry, this.edgeMaterial);
    this.edgeLines.name = 'cuboid-edges';
    this.edgeLines.renderOrder = 5;
    this.edgeLines.frustumCulled = false;
    this.group.add(this.edgeLines);

    // A faint interior tint gives depth without hiding the webcam.
    this.interiorMaterial = new THREE.MeshBasicMaterial({
      color: 0xc9f6ff,
      transparent: true,
      opacity: 0.012,
      side: THREE.BackSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.interior = new THREE.Mesh(
      new THREE.BoxGeometry(this.size.x, this.size.y, this.size.z),
      this.interiorMaterial,
    );
    this.interior.name = 'cuboid-transparent-interior';
    this.interior.renderOrder = 1;
    this.group.add(this.interior);

    this.nodeMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });
    this.haloMaterial = new THREE.SpriteMaterial({
      map: glowTexture,
      color: 0xffffff,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });

    // Corners illuminate in sequence, so each one needs its own material.
    this.nodes = [];
    let cornerIndex = 0;
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1]) {
          const position = new THREE.Vector3(
            (x * this.size.x) / 2,
            (y * this.size.y) / 2,
            (z * this.size.z) / 2,
          );
          // Faceted octahedra read as measured corner points rather than soft
          // decorative dots, while keeping one tiny draw per marker.
          const node = new THREE.Mesh(
            new THREE.OctahedronGeometry(0.032, 0),
            this.nodeMaterial.clone(),
          );
          node.position.copy(position);
          node.renderOrder = 7;
          this.group.add(node);

          const halo = new THREE.Sprite(this.haloMaterial.clone());
          halo.position.copy(position);
          halo.scale.setScalar(0.18);
          halo.renderOrder = 6;
          this.group.add(halo);

          this.nodes.push({ node, halo, index: cornerIndex, position });
          cornerIndex += 1;
        }
      }
    }

    this.pinchSprite = new THREE.Sprite(this.haloMaterial.clone());
    this.pinchSprite.name = 'cuboid-pinch-focus';
    this.pinchSprite.scale.setScalar(0.4);
    this.pinchSprite.renderOrder = 8;
    this.pinchSprite.visible = false;
    this.group.add(this.pinchSprite);

    this.group.visible = false;
  }

  setTarget(position, visible = true) {
    if (position) this.targetPosition.copy(position);
    this.visibleTarget = visible;
  }

  /**
   * Re-size the volume. Called with hand-relative dimensions so the box tracks
   * the viewer rather than the object, which is what keeps it stable across
   * SWAN → SNOOPY → FLOWERS → DRAGON. The edge count never changes, so the
   * pre-allocated segment buffers are reused and only the geometry objects
   * that are sized from the box are rebuilt.
   */
  setSize(width, height, depth) {
    const w = Number.isFinite(width) ? Math.max(0.1, width) : this.size.x;
    const h = Number.isFinite(height) ? Math.max(0.1, height) : this.size.y;
    const d = Number.isFinite(depth) ? Math.max(0.1, depth) : this.size.z;
    if (
      Math.abs(w - this.size.x) < 0.005 &&
      Math.abs(h - this.size.y) < 0.005 &&
      Math.abs(d - this.size.z) < 0.005
    ) {
      return false;
    }

    this.size.set(w, h, d);
    this.edges = buildEdges(this.size);

    this.interior.geometry.dispose();
    this.interior.geometry = new THREE.BoxGeometry(w, h, d);

    let index = 0;
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1]) {
          const entry = this.nodes[index];
          if (entry) {
            entry.position.set((x * w) / 2, (y * h) / 2, (z * d) / 2);
            entry.node.position.copy(entry.position);
            entry.halo.position.copy(entry.position);
          }
          index += 1;
        }
      }
    }
    return true;
  }

  setInteraction({ velocity = 0, pinchActive = false, pinchPoint = null, accent = null } = {}) {
    this.velocity = Number.isFinite(velocity) ? Math.max(0, Math.min(velocity, 20)) : 0;
    this.pinchActive = Boolean(pinchActive && pinchPoint);
    if (pinchPoint) this._localPinch.copy(pinchPoint);
    if (accent !== null && accent !== undefined) this.accent.set(accent);
  }

  update(delta, elapsed) {
    const step = Number.isFinite(delta) ? Math.max(0, Math.min(delta, 0.1)) : 0;
    this.currentPosition.x = damp(this.currentPosition.x, this.targetPosition.x, this.followLambda, step);
    this.currentPosition.y = damp(this.currentPosition.y, this.targetPosition.y, this.followLambda, step);
    this.currentPosition.z = damp(this.currentPosition.z, this.targetPosition.z, this.followLambda, step);

    this.visibleCurrent = damp(this.visibleCurrent, this.visibleTarget ? 1 : 0, 8, step);
    this.reveal = damp(this.reveal, this.visibleTarget ? 1 : 0, 2.6, step);
    this.group.position.copy(this.currentPosition);
    this.group.visible = this.visibleCurrent > 0.01;

    const opacity = this.visibleCurrent;
    const speedGlow = Math.min(this.velocity, 8) * 0.045;

    // Self-drawing edges with a restrained travelling light pulse.
    const tinted = this.accent;
    for (let edgeIndex = 0; edgeIndex < this.edges.length; edgeIndex += 1) {
      const [start, end] = this.edges[edgeIndex];
      const staggered = THREE.MathUtils.clamp((this.reveal - edgeIndex * 0.022) / 0.66, 0, 1);
      const drawn = staggered * staggered * (3 - 2 * staggered);
      const pulseT = (elapsed * (0.11 + speedGlow * 0.02) + edgeIndex * 0.143) % 1;

      for (let segment = 0; segment < SEGMENTS_PER_EDGE; segment += 1) {
        const t0 = segment / SEGMENTS_PER_EDGE;
        const t1 = (segment + 1) / SEGMENTS_PER_EDGE;
        const base = (edgeIndex * SEGMENTS_PER_EDGE + segment) * 6;

        // Segments beyond the current draw length collapse to a point.
        const a = Math.min(t0, drawn);
        const b = Math.min(t1, drawn);
        this.segmentPositions[base] = start.x + (end.x - start.x) * a;
        this.segmentPositions[base + 1] = start.y + (end.y - start.y) * a;
        this.segmentPositions[base + 2] = start.z + (end.z - start.z) * a;
        this.segmentPositions[base + 3] = start.x + (end.x - start.x) * b;
        this.segmentPositions[base + 4] = start.y + (end.y - start.y) * b;
        this.segmentPositions[base + 5] = start.z + (end.z - start.z) * b;

        const centre = (t0 + t1) * 0.5;
        const distance = Math.min(Math.abs(centre - pulseT), 1 - Math.abs(centre - pulseT));
        const pulse = Math.exp(-(distance * distance) / 0.0016);
        const baseLight = 0.19 + 0.05 * Math.sin(elapsed * 1.5 + edgeIndex);
        const light = baseLight + pulse * (0.72 + speedGlow * 0.8);
        const visible = b > a ? light : 0;
        for (let vertex = 0; vertex < 2; vertex += 1) {
          const colourOffset = base + vertex * 3;
          this.segmentColors[colourOffset] = visible * (0.82 + tinted.r * 0.18);
          this.segmentColors[colourOffset + 1] = visible * (0.88 + tinted.g * 0.12);
          this.segmentColors[colourOffset + 2] = visible * (0.92 + tinted.b * 0.08);
        }
      }
    }
    this.segmentGeometry.attributes.position.needsUpdate = true;
    this.segmentGeometry.attributes.color.needsUpdate = true;
    this.edgeMaterial.opacity = opacity;
    this.interiorMaterial.opacity = 0.012 * opacity * (1 + speedGlow * 0.4);

    // Sequential corner illumination, then a slow breathing pulse.
    for (const entry of this.nodes) {
      const illumination = THREE.MathUtils.clamp((this.reveal - entry.index * 0.048) / 0.42, 0, 1);
      const breath = 0.78 + 0.22 * Math.sin(elapsed * 1.4 + entry.index * 0.9);
      const light = illumination * breath * (1 + speedGlow * 0.35);
      entry.node.material.opacity = 0.9 * light * opacity;
      entry.node.scale.setScalar(0.72 + light * 0.45);
      entry.halo.material.opacity = 0.55 * light * opacity;
      entry.halo.scale.setScalar(0.12 + light * 0.18);
    }

    this.pinchSprite.visible = this.pinchActive && this.visibleCurrent > 0.05;
    if (this.pinchSprite.visible) {
      this.group.updateWorldMatrix(true, false);
      this.group.worldToLocal(this._localPinch);
      this.pinchSprite.position.copy(this._localPinch);
      const pulse = 0.85 + 0.15 * Math.sin(elapsed * 9);
      this.pinchSprite.scale.setScalar(0.3 * pulse);
      this.pinchSprite.material.opacity = 0.5 * opacity * pulse;
      this.pinchSprite.material.color.copy(this.accent);
    }

    this.group.rotation.y = -0.17 + Math.sin(elapsed * 0.24) * 0.012;
    this.group.rotation.x = 0.025 + Math.cos(elapsed * 0.19) * 0.008;
  }

  dispose() {
    this.segmentGeometry.dispose();
    this.edgeMaterial.dispose();
    this.interior.geometry.dispose();
    this.interiorMaterial.dispose();
    this.nodeMaterial.dispose();
    for (const entry of this.nodes) {
      entry.node.geometry.dispose();
      entry.node.material.dispose();
      entry.halo.material.dispose();
    }
    this.haloMaterial.dispose();
    this.pinchSprite.material.dispose();
    this.group.removeFromParent();
  }
}

export { BOX_SIZE };
