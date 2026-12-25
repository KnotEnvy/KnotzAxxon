/**
 * Velocity, temporal anti-aliasing and motion blur.
 *
 * Camera motion is recovered from depth for every pixel. Meshes that moved on
 * their own (ships, turrets, rotating machinery) are then drawn over it with
 * their previous transform, so both effects follow real per-object motion.
 */

import * as THREE from 'three';
import { runCleanups } from '../../core/Lifetime.js';
import { UNDERLAY_Y } from '../Underlay.js';
import { NOISE_GLSL, colorTarget, draw, screenMaterial } from './Fullscreen.js';

/** Eight Halton (2,3) offsets, centred, in pixels. */
const JITTER = [[0, -0.1667], [-0.25, 0.1667], [0.25, -0.3889], [-0.375, -0.0556], [0.125, 0.2778], [-0.125, -0.2778], [0.375, 0.0556], [-0.4375, 0.3889]];
/** A camera jump longer than this is a cut, not motion. */
const CUT_DISTANCE = 14;
/** Shutter time in seconds: 180 degrees at 60 fps, whatever the display rate. */
const SHUTTER = 1 / 120;

const CAMERA_VELOCITY_FRAG = /* glsl */`
  layout(location = 0) out vec4 outVelocity;
  uniform sampler2D tDepth;
  uniform mat4 uProjectionInverse;
  uniform mat4 uCurrent;
  uniform mat4 uPrevious;
  uniform vec4 uGround;   // world up in view space, camera height above the underlay
  uniform bool uOrtho;
  void main() {
    float depth = texture(tDepth, vUv).r;
    vec4 v = uProjectionInverse * vec4(vec3(vUv, depth) * 2.0 - 1.0, 1.0);
    v /= v.w;
    if (depth >= 1.0 && !uOrtho) {
      // No depth: this is either the underlay plane far below or the sky.
      vec3 ray = normalize(v.xyz);
      float fall = -dot(ray, uGround.xyz), reach = uGround.w / max(fall, 1e-4);
      v = fall > 0.0 && reach < 700.0 ? vec4(ray * reach, 1.0) : vec4(ray, 0.0);
    }
    vec4 now = uCurrent * v, was = uPrevious * v;
    outVelocity = vec4((now.xy / now.w - was.xy / was.w) * 0.5, 0.0, 1.0);
  }
`;

const MOVER_VERT = /* glsl */`
  uniform mat4 uCurrent;
  uniform mat4 uPrevious;
  out vec4 vNow;
  out vec4 vWas;
  #ifdef SPIN
    in vec3 aPivot;
    in vec4 aSpin;
    uniform vec2 uSpinTime;   // now, previous
    vec3 turned(float time) {
      vec3 v = position - aPivot; float a = aSpin.w * time, c = cos(a), s = sin(a);
      return aPivot + v * c + cross(aSpin.xyz, v) * s + aSpin.xyz * dot(aSpin.xyz, v) * (1.0 - c);
    }
  #endif
  void main() {
    vec3 now = position, was = position;
    #ifdef USE_INSTANCING
      // Missiles and debris fly with the action. Pool slots are recycled, so
      // there is no previous pose: treat them as holding still on screen.
      now = (instanceMatrix * vec4(position, 1.0)).xyz; was = now;
    #endif
    #ifdef SPIN
      now = turned(uSpinTime.x); was = turned(uSpinTime.y);
    #endif
    vNow = uCurrent * vec4(now, 1.0);
    vWas = uPrevious * vec4(was, 1.0);
    vec4 mvPosition = modelViewMatrix * vec4(now, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const MOVER_FRAG = /* glsl */`
  precision highp float;
  precision highp sampler2D;
  layout(location = 0) out vec4 outVelocity;
  uniform sampler2D tDepth;
  uniform bool uStill;
  in vec4 vNow;
  in vec4 vWas;
  void main() {
    float slope = fwidth(gl_FragCoord.z);
    if (gl_FragCoord.z > texelFetch(tDepth, ivec2(gl_FragCoord.xy), 0).r + slope * 1.5 + 2e-6) discard;
    outVelocity = vec4(uStill ? vec2(0.0) : (vNow.xy / vNow.w - vWas.xy / vWas.w) * 0.5, 0.0, 1.0);
  }
`;

const RESOLVE_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform sampler2D tHistory;
  uniform sampler2D tVelocity;
  uniform sampler2D tDepth;
  uniform vec2 uSize;
  uniform float uBlend;

  // Weighting by inverse brightness stops single hot texels from crawling.
  vec3 pack(vec3 c) {
    c = clamp(c, 0.0, 1000.0);   // an infinite highlight would poison history
    c /= 1.0 + max(c.r, max(c.g, c.b));
    return vec3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * (c.r - c.b), 0.5 * c.g - 0.25 * (c.r + c.b));
  }
  vec3 unpack(vec3 c) {
    float t = c.x - c.z; c = max(vec3(t + c.y, c.x + c.z, t - c.y), 0.0);
    return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-3);
  }

  /** Five-tap Catmull-Rom: resampled history stays sharp instead of melting. */
  vec3 history(vec2 uv) {
    vec2 p = uv * uSize, c = floor(p - 0.5) + 0.5, f = p - c;
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f), w12 = w1 + w2;
    vec2 a = (c - 1.0) / uSize, m = (c + w2 / w12) / uSize, z = (c + 2.0) / uSize;
    vec4 sum = vec4(textureLod(tHistory, vec2(m.x, a.y), 0.0).rgb, 1.0) * (w12.x * w0.y)
      + vec4(textureLod(tHistory, vec2(a.x, m.y), 0.0).rgb, 1.0) * (w0.x * w12.y)
      + vec4(textureLod(tHistory, m, 0.0).rgb, 1.0) * (w12.x * w12.y)
      + vec4(textureLod(tHistory, vec2(z.x, m.y), 0.0).rgb, 1.0) * (w3.x * w12.y)
      + vec4(textureLod(tHistory, vec2(m.x, z.y), 0.0).rgb, 1.0) * (w12.x * w3.y);
    return max(sum.rgb / sum.a, 0.0);
  }

  void main() {
    ivec2 px = ivec2(gl_FragCoord.xy), last = ivec2(uSize) - 1;
    vec4 texel = texelFetch(tColor, px, 0);
    vec3 now = pack(texel.rgb), sum = vec3(0.0), sum2 = vec3(0.0);
    // Bolts, trails and guide lines carry no velocity of their own, so history
    // would erase them. Their alpha marks them; the sky itself writes one.
    float effect = clamp((texelFetch(tDepth, px, 0).r >= 1.0 ? texel.a - 1.0 : texel.a) * 2.5, 0.0, 1.0);
    float nearest = 2.0; ivec2 source = px;
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
      ivec2 q = clamp(px + ivec2(x, y), ivec2(0), last);
      vec3 c = pack(texelFetch(tColor, q, 0).rgb);
      sum += c; sum2 += c * c;
      // Silhouettes borrow the velocity of whatever is in front.
      float d = texelFetch(tDepth, q, 0).r;
      if (d < nearest) { nearest = d; source = q; }
    }
    vec2 velocity = texelFetch(tVelocity, source, 0).xy, was = vUv - velocity;
    if (uBlend >= 1.0 || was.x < 0.0 || was.y < 0.0 || was.x > 1.0 || was.y > 1.0) { outColor = vec4(unpack(now), effect); return; }

    vec3 mean = sum / 9.0, spread = sqrt(max(sum2 / 9.0 - mean * mean, 0.0)) * 1.2 + 1e-4;
    vec3 old = pack(history(was)), offset = old - mean, reach = abs(offset / spread);
    float excess = max(reach.x, max(reach.y, reach.z));
    if (excess > 1.0) old = mean + offset / excess;
    // Fast pixels lean on the current frame: the blur hides aliasing there,
    // and stale history is what players notice as smearing.
    float speed = length(velocity * uSize);
    float blend = max(clamp(uBlend + speed * 0.006, 0.0, 0.3), effect * 0.85);
    outColor = vec4(unpack(mix(old, now, blend)), effect);
  }
`;

const BLUR_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform sampler2D tVelocity;
  uniform vec2 uSize;
  uniform float uShutter;
  uniform float uFrame;
  ${NOISE_GLSL}
  void main() {
    vec4 centre = texelFetch(tColor, ivec2(gl_FragCoord.xy), 0);
    // Effects travel at their own speed, not the scenery's behind them.
    vec2 v = texelFetch(tVelocity, ivec2(gl_FragCoord.xy), 0).xy * uShutter * (1.0 - clamp(centre.a, 0.0, 1.0));
    float pixels = length(v * uSize), limit = uSize.y * 0.03;
    if (pixels < 0.75) { outColor = centre; return; }
    v *= min(1.0, limit / pixels); pixels = min(pixels, limit);
    float noise = ign(gl_FragCoord.xy + 5.588238 * uFrame) - 0.5;
    vec3 sum = centre.rgb; float total = 1.0;
    for (int i = 0; i < BLUR_SAMPLES; i++) {
      vec2 uv = vUv + v * ((float(i) + 0.5 + noise) / float(BLUR_SAMPLES) - 0.5);
      // A sample that is not itself moving (the player's ship) must stay crisp.
      float moving = length(texture(tVelocity, uv).xy * uShutter * uSize);
      float w = smoothstep(0.15, 0.6, moving / pixels);
      sum += textureLod(tColor, uv, 0.0).rgb * w; total += w;
    }
    outColor = vec4(sum / total, 1.0);
  }
`;

export class TemporalPass {
  constructor() {
    this._owned = [];
    const own = resource => { this._owned.push(resource); return resource; };
    this.velocity = own(colorTarget({ format: THREE.RGFormat, depth: true }));
    this.history = [own(colorTarget()), own(colorTarget())];
    this.cameraVelocity = own(screenMaterial('CameraVelocity', CAMERA_VELOCITY_FRAG,
      { tDepth: null, uProjectionInverse: new THREE.Matrix4(), uCurrent: new THREE.Matrix4(), uPrevious: new THREE.Matrix4(),
        uGround: new THREE.Vector4(), uOrtho: false }));
    const mover = defines => own(new THREE.ShaderMaterial({
      name: 'MoverVelocity', defines, glslVersion: THREE.GLSL3, vertexShader: MOVER_VERT, fragmentShader: MOVER_FRAG,
      side: THREE.DoubleSide, blending: THREE.NoBlending, toneMapped: false,
      uniforms: {
        tDepth: { value: null }, uCurrent: { value: new THREE.Matrix4() }, uPrevious: { value: new THREE.Matrix4() },
        uSpinTime: { value: new THREE.Vector2() }, uStill: { value: false },
      },
    }));
    this.mover = mover({}); this.spinner = mover({ SPIN: '' }); this.swarm = mover({});
    this.swarm.uniforms.uStill.value = true;
    this.resolve = own(screenMaterial('TemporalResolve', RESOLVE_FRAG,
      { tColor: null, tHistory: null, tVelocity: null, tDepth: null, uSize: new THREE.Vector2(1, 1), uBlend: 1 }));
    this.blur = own(screenMaterial('MotionBlur', BLUR_FRAG,
      { tColor: null, tVelocity: null, uSize: new THREE.Vector2(1, 1), uShutter: 0.5, uFrame: 0 }, { defines: { BLUR_SAMPLES: 8 } }));

    this._scene = new THREE.Scene();
    this._scene.matrixWorldAutoUpdate = false;
    this._proxies = [];
    this._swarms = [];
    this._frustum = new THREE.Frustum();
    /** Last world matrix per mesh; weak, so despawned entities just vanish. */
    this._seen = new WeakMap();
    this._previousViewProjection = new THREE.Matrix4();
    this._currentViewProjection = new THREE.Matrix4();
    this._previousPosition = new THREE.Vector3();
    this._tick = 0;
    this._time = this._previousTime = 0;
    this.antialias = this.motionBlur = true;
    this.reset();
  }

  applyQuality(q) {
    this.antialias = !!q.taa;
    this._blurSamples = q.motionBlurSamples ?? 0;
    this.blur.defines = { BLUR_SAMPLES: Math.max(1, this._blurSamples) };
    this.blur.needsUpdate = true;
    this.reset();
  }

  get blurs() { return this.motionBlur && this._blurSamples > 0; }
  get enabled() { return this.antialias || this.blurs; }

  /** Forget history: after a cut, a resize or a context loss it describes nothing. */
  reset() { this._valid = false; }

  setSize(width, height) {
    const w = this.enabled ? width : 1, h = this.enabled ? height : 1;
    this.velocity.setSize(w, h);
    for (const target of this.history) target.setSize(this.antialias ? w : 1, this.antialias ? h : 1);
    this.reset();
  }

  /** Offset the projection by a sub-pixel; returns a function that restores it. */
  jitter(camera, width, height, frame) {
    this._currentViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (!this.antialias) return () => {};
    const e = camera.projectionMatrix.elements, [x, y] = JITTER[frame % JITTER.length];
    const slot = camera.isOrthographicCamera ? 12 : 8, sign = camera.isOrthographicCamera ? 1 : -1;
    const a = e[slot], b = e[slot + 1], inverse = camera.projectionMatrixInverse.clone();
    e[slot] += sign * x * 2 / width; e[slot + 1] += sign * y * 2 / height;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    return () => { e[slot] = a; e[slot + 1] = b; camera.projectionMatrixInverse.copy(inverse); };
  }

  /** Per-draw matrices; `this` is the proxy being drawn. */
  _proxyUniforms(_r, _s, _c, _g, material) {
    const u = material.uniforms;
    u.uCurrent.value.multiplyMatrices(this.owner._currentViewProjection, this.matrixWorld);
    u.uPrevious.value.multiplyMatrices(this.owner._previousViewProjection, this.previous);
    material.uniformsNeedUpdate = true;
  }

  _proxy(index) {
    return this._proxies[index] ??= Object.assign(new THREE.Mesh(), {
      matrixAutoUpdate: false, matrixWorldAutoUpdate: false, frustumCulled: false, previous: new THREE.Matrix4(),
      onBeforeRender: this._proxyUniforms,
    });
  }

  /** Queue an instanced pool that was rewritten this frame, sharing its buffer. */
  _collectSwarm(object) {
    let record = this._seen.get(object);
    if (!record) this._seen.set(object, record = { version: -1 });
    const version = object.instanceMatrix.version, moved = version !== record.version;
    record.version = version;
    if (!moved || !object.count) return;
    let proxy = this._swarms.find(p => p.instanceMatrix === object.instanceMatrix);
    if (!proxy) {
      proxy = new THREE.InstancedMesh(object.geometry, this.swarm, 0);
      proxy.instanceMatrix = object.instanceMatrix;
      proxy.matrixAutoUpdate = proxy.matrixWorldAutoUpdate = proxy.frustumCulled = false;
      proxy.onBeforeRender = this._proxyUniforms; proxy.owner = this; proxy.previous = proxy.matrixWorld;
      this._swarms.push(proxy);
    }
    proxy.geometry = object.geometry; proxy.count = object.count; proxy.matrixWorld.copy(object.matrixWorld);
    this._scene.add(proxy);
  }

  /** Find visible opaque meshes whose transform changed since the last frame. */
  _collect(object, count) {
    if (!object.visible) return count;
    const material = object.material;
    if (object.isInstancedMesh) {
      if (material && !material.transparent && material.depthWrite) this._collectSwarm(object);
    } else if (object.isMesh && material && !material.transparent && !Array.isArray(material)) {
      const world = object.matrixWorld, spins = !!object.geometry.attributes.aSpin;
      let record = this._seen.get(object);
      if (!record) this._seen.set(object, record = { matrix: world.clone(), tick: this._tick });
      const known = record.tick === this._tick - 1;
      if (known && (spins || !record.matrix.equals(world)) && (!object.frustumCulled || this._frustum.intersectsObject(object))) {
        const proxy = this._proxy(count++);
        proxy.owner = this; proxy.geometry = object.geometry; proxy.material = spins ? this.spinner : this.mover;
        proxy.matrixWorld.copy(world); proxy.previous.copy(record.matrix);
        this._scene.add(proxy);
      }
      record.matrix.copy(world); record.tick = this._tick;
    }
    for (const child of object.children) count = this._collect(child, count);
    return count;
  }

  /** Build the velocity buffer for this frame. Call while the projection is jittered. */
  renderVelocity(renderer, ctx) {
    const { camera, scene, root } = ctx;
    this._tick++;
    this._previousTime = this._time; this._time = ctx.time;
    const cut = this._ortho !== !!camera.isOrthographicCamera || this._previousPosition.distanceTo(camera.position) > CUT_DISTANCE;
    if (cut) this.reset();
    if (!this._valid) this._previousViewProjection.copy(this._currentViewProjection);
    this._ortho = !!camera.isOrthographicCamera;
    this._previousPosition.copy(camera.position);

    this._scene.clear();
    this._frustum.setFromProjectionMatrix(this._currentViewProjection);
    const movers = this._collect(root, 0);
    const u = this.cameraVelocity.uniforms;
    u.tDepth.value = scene.depthTexture;
    u.uProjectionInverse.value.copy(camera.projectionMatrixInverse);
    // Composed in double precision so large world coordinates cancel exactly.
    u.uCurrent.value.multiplyMatrices(this._currentViewProjection, camera.matrixWorld);
    u.uPrevious.value.multiplyMatrices(this._previousViewProjection, camera.matrixWorld);
    const m = camera.matrixWorld.elements;
    u.uGround.value.set(m[1], m[5], m[9], Math.max(0, m[13] - UNDERLAY_Y));
    u.uOrtho.value = this._ortho;
    renderer.setRenderTarget(this.velocity);
    renderer.clear(false, true, false);
    draw(renderer, this.cameraVelocity, this.velocity);
    if (this._scene.children.length && this._valid) {
      for (const material of [this.mover, this.spinner, this.swarm]) {
        material.uniforms.tDepth.value = scene.depthTexture;
        material.uniforms.uSpinTime.value.set(this._time, this._previousTime);
      }
      renderer.render(this._scene, camera);
    }
    // Drop references so despawned geometry is not kept alive by the pool.
    this._scene.clear();
    for (let i = 0; i < movers; i++) this._proxies[i].geometry = EMPTY;
    this._previousViewProjection.copy(this._currentViewProjection);
  }

  /** @returns {THREE.Texture} the anti-aliased image */
  renderResolve(renderer, ctx, source) {
    const [target, previous] = this.history, u = this.resolve.uniforms;
    u.tColor.value = source; u.tHistory.value = previous.texture; u.tVelocity.value = this.velocity.texture;
    u.tDepth.value = ctx.scene.depthTexture; u.uSize.value.set(ctx.width, ctx.height);
    u.uBlend.value = this._valid ? 0.09 : 1;
    draw(renderer, this.resolve, target);
    this.history.reverse();
    return target.texture;
  }

  renderBlur(renderer, ctx, source, target) {
    const u = this.blur.uniforms;
    u.tColor.value = source; u.tVelocity.value = this.velocity.texture; u.uSize.value.set(ctx.width, ctx.height);
    // Velocity spans one displayed frame; the exposure is a fixed time.
    u.uShutter.value = Math.min(1, SHUTTER / Math.max(ctx.dt, 1 / 500));
    u.uFrame.value = ctx.frame % 64;
    draw(renderer, this.blur, target);
  }

  endFrame() { this._valid = true; }

  dispose() {
    this._scene?.clear();
    this._proxies.length = 0;
    this._swarms.length = 0;
    runCleanups(this._owned.splice(0).map(resource => () => resource.dispose()));
  }
}

const EMPTY = new THREE.BufferGeometry();
