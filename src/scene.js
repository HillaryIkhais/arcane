import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { AmbientField } from './ambientField.js';
import { INTERACTION } from './config.js';
import { AmbientParticleField, createParticleAtlas, createRadialTexture } from './effects.js';
import { BOX_SIZE, InteractionCuboid } from './interactionCuboid.js';

export class ARScene {
  constructor(canvas, settings) {
    this.canvas = canvas;
    this.settings = settings;
    this.pixelRatioCap = settings.maxPixelRatio;
    this.qualityLevel = 'high';
    this.shadowsEnabled = true;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 80);
    this.camera.position.set(0, 0, 5);

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(0x000000, 0);
    // EffectComposer issues several renderer.render() calls per frame. With
    // autoReset on, info.render only describes the final output pass, so QA
    // would report one draw call. Reset once per frame instead.
    this.renderer.info.autoReset = false;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, settings.maxPixelRatio));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.interactionRoot = new THREE.Group();
    this.interactionRoot.name = 'interaction-root';
    this.scene.add(this.interactionRoot);

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.interactionPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    this.worldPoint = new THREE.Vector3();

    this.glowTexture = createRadialTexture();
    this.particleAtlas = createParticleAtlas();
    this.ambientParticles = new AmbientParticleField(this.scene, { count: 24 });
    this.ambientField = new AmbientField({ atlasTexture: this.particleAtlas });
    this.scene.add(this.ambientField.group);
    this.createLighting();
    this.cuboid = new InteractionCuboid(this.glowTexture, {
      lambda: INTERACTION.cuboidLambda ?? 9,
    });
    this.interactionRoot.add(this.cuboid.group);
    this.cuboidSize = new THREE.Vector3(BOX_SIZE.width, BOX_SIZE.height, BOX_SIZE.depth);

    this.interactionState = {
      visible: false,
      handPosition: new THREE.Vector3(),
      handVelocity: 0,
      handVelocityVector: new THREE.Vector3(),
      pinchActive: false,
      pinchPoint: null,
      objectPosition: null,
      personality: 'swan',
    };
    this._pinch = new THREE.Vector3();
    this._object = new THREE.Vector3();

    // Restrained bloom: only genuinely bright particles cross the threshold.
    // UnrealBloomPass normally adds alpha as well as RGB, which would make the
    // overlay fully opaque and hide the webcam. Custom alpha factors keep the
    // read buffer's alpha while preserving the additive RGB glow.
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(
      new THREE.Vector2(window.innerWidth, window.innerHeight),
      settings.bloomStrength ?? 0.22,
      settings.bloomRadius ?? 0.25,
      settings.bloomThreshold ?? 1.0,
    );
    this.bloom.blendMaterial.blending = THREE.CustomBlending;
    this.bloom.blendMaterial.blendEquation = THREE.AddEquation;
    this.bloom.blendMaterial.blendSrc = THREE.SrcAlphaFactor;
    this.bloom.blendMaterial.blendDst = THREE.OneFactor;
    this.bloom.blendMaterial.blendEquationAlpha = THREE.AddEquation;
    this.bloom.blendMaterial.blendSrcAlpha = THREE.ZeroFactor;
    this.bloom.blendMaterial.blendDstAlpha = THREE.OneFactor;
    this.bloom.blendMaterial.premultipliedAlpha = false;
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.bloomAllowed = true;
    this.qualityBloomEnabled = true;
    this.resize();
  }

  createLighting() {
    // Neutral studio fill: a cyan sky light used to tint the white swan and
    // the snow-white Snoopy. The reference lighting keeps whites white.
    const hemisphere = new THREE.HemisphereLight(0xe9eef0, 0x14110c, 1.0);
    this.scene.add(hemisphere);

    const key = new THREE.DirectionalLight(0xfff2da, 2.2);
    key.position.set(-3, 4, 5);
    key.castShadow = true;
    key.shadow.mapSize.width = 1024;
    key.shadow.mapSize.height = 1024;
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 20;
    key.shadow.camera.left = -4;
    key.shadow.camera.right = 4;
    key.shadow.camera.top = 4;
    key.shadow.camera.bottom = -4;
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.02;
    this.scene.add(key);
    this.keyLight = key;

    const rim = new THREE.DirectionalLight(0xdfe9f2, 0.7);
    rim.position.set(4, -1, 3);
    this.scene.add(rim);

    const aura = new THREE.PointLight(0xffe9cf, 1.05, 7, 2);
    aura.position.set(0, 0.2, 1.8);
    this.scene.add(aura);
    this.auraLight = aura;

    // ShadowMaterial renders only the cast shadow, not a dark rectangle over
    // the webcam. That keeps transparent-canvas compositing honest.
    const shadowPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.18 }),
    );
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = -1.35;
    shadowPlane.receiveShadow = true;
    shadowPlane.name = 'shadow-ground-plane';
    this.interactionRoot.add(shadowPlane);
    this.shadowPlane = shadowPlane;
  }

  resize() {
    const width = Math.max(window.innerWidth, 1);
    const height = Math.max(window.innerHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    const ratio = Math.min(window.devicePixelRatio || 1, this.pixelRatioCap);
    this.renderer.setPixelRatio(ratio);
    this.composer?.setSize(width, height);
    this.bloom?.setSize(width, height);
    this.ambientField?.setPixelRatio(ratio);
  }

  /**
   * Apply an adaptive quality level without rebuilding the scene. The bloom
   * alpha fix stays intact at every level: disabling bloom simply skips the
   * pass, and reduced strength still preserves the read buffer's alpha.
   */
  setQuality(quality) {
    this.qualityLevel = quality.name.toLowerCase();
    this.pixelRatioCap = quality.pixelRatioCap;

    this.qualityBloomEnabled = quality.bloomEnabled;
    this.bloom.enabled = this.bloomAllowed && this.qualityBloomEnabled;
    this.bloom.strength = quality.bloomStrength;

    this.shadowsEnabled = quality.shadows;
    this.renderer.shadowMap.enabled = quality.shadows;
    this.keyLight.castShadow = quality.shadows;
    if (this.keyLight.shadow.mapSize.width !== quality.shadowMapSize) {
      this.keyLight.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
      this.keyLight.shadow.map?.dispose();
      this.keyLight.shadow.map = null;
    }
    this.ambientField.setDensity(quality.ambientDensity);
    this.resize();
  }

  /** Precompile every loaded material so a first reveal never stalls. */
  async compile() {
    try {
      if (this.renderer.compileAsync) {
        await this.renderer.compileAsync(this.scene, this.camera);
      } else {
        this.renderer.compile(this.scene, this.camera);
      }
    } catch {
      // A precompile miss only costs a first-use stall; never block startup.
    }
  }

  /**
   * Draw every loaded form once into a tiny offscreen target during loading.
   *
   * Precompiling shaders is not enough: the first time a model is actually
   * drawn, three uploads its geometries and textures and builds mipmaps. For
   * the flower bouquet that is close to a second of main-thread work, which
   * used to land in the middle of the fist→materialize handoff as a frozen
   * frame. Uploading here moves that cost behind the loading screen.
   */
  warmup(items) {
    const list = [...items].filter((item) => item?.root);
    if (!list.length) return;
    const previousTarget = this.renderer.getRenderTarget();
    const target = new THREE.WebGLRenderTarget(8, 8);
    const previousVisibility = list.map((item) => ({
      anchor: item.anchor.visible,
      root: item.root.visible,
    }));
    try {
      this.renderer.setRenderTarget(target);
      for (const item of list) {
        item.anchor.visible = true;
        item.root.visible = true;
        this.renderer.render(this.scene, this.camera);
      }
    } catch {
      // Warmup is best-effort; a miss only costs a first-use stall.
    } finally {
      list.forEach((item, index) => {
        item.anchor.visible = previousVisibility[index].anchor;
        item.root.visible = previousVisibility[index].root;
      });
      this.renderer.setRenderTarget(previousTarget);
      target.dispose();
    }
  }

  /**
   * Bloom is a settled-state grade, not a transition effect. During a dissolve
   * the object-derived cloud is large and bright enough that the deep bloom
   * mips spread it into a full-screen white rectangle; suppress bloom until
   * the form has landed. Adaptive quality still gates it independently.
   */
  setBloomAllowed(allowed) {
    const next = Boolean(allowed);
    if (next === this.bloomAllowed) return;
    this.bloomAllowed = next;
    this.bloom.enabled = next && this.qualityBloomEnabled;
  }

  screenToWorld(screenX, screenY, z = 0) {
    this.pointer.set((screenX / window.innerWidth) * 2 - 1, -(screenY / window.innerHeight) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.interactionPlane.constant = -z;
    const hit = this.raycaster.ray.intersectPlane(this.interactionPlane, this.worldPoint);
    return hit ? hit.clone() : new THREE.Vector3(0, 0, z);
  }

  setCuboidTarget(position, visible = true, dims = null) {
    this.cuboid.setTarget(position, visible);
    if (dims) this.cuboid.setSize(dims.width, dims.height, dims.depth);
  }

  /** Hand motion, pinch and current object feed the living environment. */
  setInteraction({
    visible = false,
    handPosition = null,
    handVelocity = 0,
    handVelocityVector = null,
    pinchActive = false,
    pinchPoint = null,
    pinchInteractionActive = false,
    objectPosition = null,
    personality = null,
  } = {}) {
    const state = this.interactionState;
    state.visible = visible;
    if (handPosition) state.handPosition.copy(handPosition);
    state.handVelocity = Number.isFinite(handVelocity) ? handVelocity : 0;
    if (handVelocityVector) state.handVelocityVector.copy(handVelocityVector);
    else state.handVelocityVector.set(0, 0, 0);
    state.pinchActive = Boolean(pinchActive && pinchPoint);
    state.pinchInteractionActive = Boolean(pinchInteractionActive);
    state.pinchPoint = pinchPoint ? this._pinch.copy(pinchPoint) : null;
    state.objectPosition = objectPosition ? this._object.copy(objectPosition) : null;
    if (personality) state.personality = personality;
  }

  setAuraColor(color, intensity = 1) {
    // 18% personality tint over a warm studio key. A fully saturated aura
    // light turned the white swan cyan and the white Snoopy blue; the accent
    // should be a hint, not a colour replacement.
    this.auraLight.color.setHex(0xffe9cf).lerp(new THREE.Color(color), 0.18);
    this.auraLight.intensity = 0.8 * intensity;
  }

  update(elapsed, delta, particleColor, motion = {}) {
    const interaction = this.interactionState;
    this.ambientParticles.update(elapsed, delta, particleColor);

    this.cuboid.setInteraction({
      velocity: interaction.handVelocity,
      pinchActive: interaction.pinchActive && !interaction.pinchInteractionActive,
      pinchPoint: interaction.pinchPoint,
      accent: particleColor,
    });
    this.cuboid.update(delta, elapsed);
    // The volume is hand-relative, so the ambient field and the ground shadow
    // must follow its live size rather than the original fixed box.
    this.cuboidSize.copy(this.cuboid.size);

    this.ambientField.update(delta, elapsed, {
      visible: interaction.visible || this.cuboid.visibleTarget,
      handPosition: interaction.visible ? interaction.handPosition : null,
      handVelocity: interaction.visible ? interaction.handVelocity : 0,
      handVelocityVector: interaction.handVelocityVector,
      pinchActive: interaction.pinchActive,
      pinchPoint: interaction.pinchPoint,
      pinchInteractionActive: interaction.pinchInteractionActive,
      objectPosition: interaction.objectPosition,
      cuboidPosition: this.cuboid.group.position,
      cuboidSize: this.cuboidSize,
      personality: interaction.personality,
      energy: motion.energy ?? 0,
      beat: motion.beat ?? 0,
    });

    // Keep the shadow plane horizontal and directly beneath the cuboid so
    // shadows stay grounded under the object as the hand moves.
    if (this.shadowPlane) {
      this.shadowPlane.position.copy(this.cuboid.group.position);
      this.shadowPlane.position.y = this.cuboid.group.position.y - this.cuboid.size.y / 2 - 0.3;
      this.shadowPlane.rotation.set(-Math.PI / 2, 0, 0);
      this.shadowPlane.visible = this.shadowsEnabled && this.cuboid.group.visible;
    }
  }

  render() {
    this.renderer.info.reset();
    this.composer.render();
  }

  /** Honest renderer identity for QA; never substitute SwiftShader for GPU. */
  getRendererInfo() {
    const gl = this.renderer.getContext();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      vendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      quality: this.qualityLevel,
      pixelRatio: this.renderer.getPixelRatio(),
      bloomEnabled: this.bloom.enabled,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
    };
  }

  dispose() {
    this.ambientParticles.dispose();
    this.ambientField.dispose();
    this.cuboid.dispose();
    this.glowTexture.dispose();
    this.particleAtlas.dispose();
    this.composer.dispose();
    if (this.shadowPlane) {
      this.shadowPlane.geometry.dispose();
      this.shadowPlane.material.dispose();
      this.shadowPlane.removeFromParent();
    }
    if (this.keyLight) {
      this.keyLight.shadow.map?.dispose();
      this.scene.remove(this.keyLight);
    }
    this.renderer.dispose();
  }
}
