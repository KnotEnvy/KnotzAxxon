/**
 * Post-processing frame graph.
 *
 *   scene (HDR colour + depth)
 *     -> ScreenSpace  occlusion, bounce light, contact shadows, reflections
 *     -> Temporal     velocity, temporal anti-aliasing, motion blur
 *     -> Bloom        glow and eye adaptation
 *     -> Composite    lens, ACES tone curve, grade, gameplay feedback -> screen
 *
 * Everything before the composite is scene-linear HDR. Quality tiers switch
 * whole stages off, and a stage that is off keeps no full-size targets.
 */

import * as THREE from 'three';
import { clamp01, damp } from '../core/Utils.js';
import { runCleanups } from '../core/Lifetime.js';
import { ScreenSpacePass } from './post/ScreenSpace.js';
import { TemporalPass } from './post/Temporal.js';
import { BloomPass } from './post/Bloom.js';
import { CompositePass } from './post/Composite.js';

/** Owns the two full-size targets and the ordered stages that share them. */
class Composer {
  constructor(width, height, passes) {
    const options = { type: THREE.HalfFloatType, samples: 0, stencilBuffer: false };
    this.passes = passes;
    /** Scene colour (alpha carries gloss) with a readable depth buffer. */
    this.renderTarget1 = new THREE.WebGLRenderTarget(width, height, { ...options, depthBuffer: true });
    this.renderTarget1.depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    /** Lit image, reused as the motion-blur output. */
    this.renderTarget2 = new THREE.WebGLRenderTarget(width, height, { ...options, depthBuffer: false });
  }
  /** The target whose format scene materials compile against. */
  get readBuffer() { return this.renderTarget1; }
  setSize(width, height) { this.renderTarget1.setSize(width, height); this.renderTarget2.setSize(width, height); }
  dispose() {
    runCleanups([() => this.renderTarget1.dispose(), () => this.renderTarget1.depthTexture?.dispose(), () => this.renderTarget2.dispose()]);
  }
}

export class PostFX {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   * @param {object} quality preset from Settings
   */
  constructor(renderer, scene, camera, quality) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    /** Direction toward the key light, world space. Kept current by the engine. */
    this.keyDir = new THREE.Vector3(0, 1, 0);
    this._frame = 0;
    this._time = 0;

    this._passes = [];
    try {
      const size = renderer.getDrawingBufferSize(new THREE.Vector2());
      const add = pass => { this._passes.push(pass); return pass; };
      this.screenSpace = add(new ScreenSpacePass());
      this.temporal = add(new TemporalPass());
      this.bloom = add(new BloomPass());
      this.composite = add(new CompositePass());
      this.composer = new Composer(size.x, size.y, this._passes);

      /* Live-tunable effect state, driven by the game. */
      this.state = {
        aberration: 0,
        radial: 0,
        damage: 0,
        flash: 0,
        desat: 0,
        shakeBoost: 0,
      };
      this._target = { aberration: 0, radial: 0, damage: 0, desat: 0 };

      this.applyQuality(quality);
      this.setSize(size.x, size.y);
    } catch (error) {
      try { this.dispose(); } catch { /* keep the construction error */ }
      throw error;
    }
  }

  applyQuality(q) {
    this.quality = q;
    for (const pass of this._passes) pass.applyQuality(q);
    this._chromaBase = q.chromatic ? 1 : 0;
    if (this._size) this.setSize(...this._size);
  }

  /** Player preference on top of the quality tier. */
  setMotionBlur(on) {
    this.temporal.motionBlur = on;
    if (this._size) this.setSize(...this._size);
  }

  resetTransient() {
    for (const key of Object.keys(this.state)) this.state[key] = 0;
    for (const key of Object.keys(this._target)) this._target[key] = 0;
    this.setEdgePulse(0);
    this.resetHistory();
    this.update(0, 0);
  }

  /** Drop accumulated frames and exposure after a cut or a lost context. */
  resetHistory() {
    this.temporal?.reset();
    this.bloom?.reset();
  }

  setScanlines(on) {
    this.composite.uniforms.uScanline.value = on ? 0.55 : 0;
  }

  /** Trigger a full-screen flash. */
  flash(strength = 1, color = 0xffffff) {
    this.state.flash = Math.max(this.state.flash, strength);
    this.composite.uniforms.uFlashColor.value.setHex(color);
  }

  /** Player took a hit — punchy red pulse. */
  hurt(amount = 1) {
    this._target.damage = Math.min(1, this._target.damage + amount);
    this.state.damage = Math.min(1, this.state.damage + amount * 0.9);
  }

  setBoost(t) {
    this._target.radial = t;
    this._target.aberration = this._chromaBase * (t * 0.6);
  }

  setDesaturation(t) {
    this._target.desat = t;
  }

  /** Red breathing at the frame edge — used for critical hull. */
  setEdgePulse(v) {
    this.composite.uniforms.uEdgePulse.value = Math.max(0, v);
  }

  update(dt, time) {
    const s = this.state;
    const u = this.composite.uniforms;

    s.radial = damp(s.radial, this._target.radial, 7, dt);
    s.aberration = damp(s.aberration, this._target.aberration, 8, dt);
    s.damage = damp(s.damage, 0, 3.4, dt);
    this._target.damage = damp(this._target.damage, 0, 3.4, dt);
    s.desat = damp(s.desat, this._target.desat, 6, dt);
    s.flash = damp(s.flash, 0, 9, dt);
    if (s.flash < 0.002) s.flash = 0;

    this._time = time;
    u.uTime.value = time;
    u.uRadial.value = s.radial;
    u.uAberration.value = s.aberration + s.damage * this._chromaBase * 2.2;
    u.uDamage.value = clamp01(s.damage);
    u.uDesat.value = s.desat;
    u.uFlash.value = s.flash;
  }

  setSize(width, height) {
    width = Math.max(1, width); height = Math.max(1, height);
    this._size = [width, height];
    this.composer.setSize(width, height);
    for (const pass of this._passes) pass.setSize(width, height);
  }

  render(dt) {
    const { renderer, camera, temporal, screenSpace } = this;
    const { renderTarget1: scene, renderTarget2: work } = this.composer;
    const [width, height] = this._size;
    const ctx = { camera, scene, width, height, dt, frame: this._frame++, time: this._time, keyDir: this.keyDir, root: this.scene };

    // Matrices are needed for jitter before three would refresh them itself.
    camera.updateMatrixWorld();
    const autoClear = renderer.autoClear;
    const restore = temporal.jitter(camera, width, height, ctx.frame);
    try {
      renderer.setRenderTarget(scene);
      renderer.autoClear = true;
      renderer.render(this.scene, camera);
      renderer.autoClear = false;

      let image = scene.texture;
      if (screenSpace.enabled) { screenSpace.render(renderer, ctx, work); image = work.texture; }
      if (temporal.enabled) temporal.renderVelocity(renderer, ctx);
      if (temporal.antialias) image = temporal.renderResolve(renderer, ctx, image);
      if (temporal.blurs) {
        // Never read and write one target: without TAA the lit image may
        // already sit in `work`, so blur into the scene target instead.
        const target = image === work.texture ? scene : work;
        temporal.renderBlur(renderer, ctx, image, target);
        image = target.texture;
      }
      temporal.endFrame();
      this.bloom.render(renderer, ctx, image);
      this.composite.render(renderer, image, this.bloom);
    } finally {
      restore();
      renderer.autoClear = autoClear;
      renderer.setRenderTarget(null);
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    runCleanups([
      ...this._passes.map(pass => () => pass.dispose?.()),
      () => this.composer?.dispose(),
    ]);
  }
}
