import { glowSprite } from './Textures.js';
import { runCleanups } from '../core/Lifetime.js';
import { planetMaterial, planetRingMaterial } from './CelestialMaterials.js';
import { atmosphere } from './SurfaceShading.js';
import { hdri } from './Hdri.js';
/**
 * Procedural sky.
 *
 * The gradient, nebula and starfield are rendered once into a cubemap when a
 * sector loads and used as `scene.background`. A second bake grades a measured
 * HDRI into the same palette, adds light bounced off the deck, and becomes
 * `scene.environment` through PMREM: image-based diffuse and specular light for
 * every surface, at no per-frame cost.
 *
 * The sun disc and the distant planet stay as real objects so they can be
 * animated and occluded.
 */

import * as THREE from 'three';
import { TAU } from '../core/Utils.js';

const _ambient = new THREE.Color();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
/** Shadow-map coverage, metres across. */
const SHADOW_SPAN = 116;

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAG = /* glsl */`
  precision highp float;

  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uNebulaA;
  uniform vec3 uNebulaB;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uStarDensity;
  uniform float uNebulaAmount;
  uniform float uSeed;
  /** 0 bakes the visible sky, 1 bakes the light it casts. */
  uniform float uLighting;
  uniform sampler2D uHdri;
  uniform vec4 uHdriGrade;   // rgb tint * gain, w turn
  uniform vec3 uBounce;
  uniform float uSkyDetail;

  varying vec3 vDir;

  /* --- hash / noise ------------------------------------------------- */

  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }

  vec3 hash33(vec3 p) {
    p = vec3(dot(p, vec3(127.1, 311.7, 74.7)),
             dot(p, vec3(269.5, 183.3, 246.1)),
             dot(p, vec3(113.5, 271.9, 124.6)));
    return fract(sin(p) * 43758.5453123);
  }

  float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i + vec3(0.0, 0.0, 0.0));
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
               mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
  }

  float fbm(vec3 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 5; i++) {
      v += a * vnoise(p);
      p *= 2.03;
      a *= 0.5;
    }
    return v;
  }

  /* --- stars --------------------------------------------------------- */

  /**
   * Point stars: quantise the direction into cells, jitter one star per cell,
   * and light the pixel by how close it lands. Two layers at different scales
   * give a believable magnitude distribution.
   */
  vec3 stars(vec3 dir, float scale, float density, float brightness) {
    vec3 p = dir * scale;
    vec3 i = floor(p);
    vec3 f = fract(p) - 0.5;
    vec3 acc = vec3(0.0);
    for (int x = -1; x <= 1; x++) {
      for (int y = -1; y <= 1; y++) {
        for (int z = -1; z <= 1; z++) {
          vec3 o = vec3(float(x), float(y), float(z));
          vec3 h = hash33(i + o + uSeed);
          if (h.x > density) continue;
          vec3 pos = o + (h - 0.5) * 0.9;
          float d = length(f - pos);
          float mag = pow(h.y, 3.0);
          float star = (1.0 - smoothstep(0.0, 0.16, d)) * mag;
          // colour by "temperature"
          vec3 tint = mix(vec3(0.62, 0.76, 1.0), vec3(1.0, 0.82, 0.62), h.z);
          acc += star * tint * brightness;
        }
      }
    }
    return acc;
  }

  void main() {
    vec3 dir = normalize(vDir);
    float up = dir.y;

    /* base gradient: ground haze -> horizon -> zenith */
    vec3 col = mix(uHorizon, uZenith, pow(clamp(up, 0.0, 1.0), 0.62));
    col = mix(col, uGround, pow(clamp(-up, 0.0, 1.0), 0.45));

    /* nebula clouds, denser near the galactic band */
    vec3 np = dir * 2.2 + uSeed;
    float band = exp(-pow((dir.y - 0.05) * 2.6, 2.0));
    float n = fbm(np);
    float n2 = fbm(np * 2.7 + n * 1.4);
    float clouds = smoothstep(0.35, 0.95, n * 0.65 + n2 * 0.45) * band;
    vec3 neb = mix(uNebulaA, uNebulaB, smoothstep(0.2, 0.8, n2));
    col += neb * clouds * uNebulaAmount * 0.62;

    /* dust lanes cut back into the nebula */
    float dust = smoothstep(0.55, 0.95, fbm(np * 3.6 + 11.0)) * band;
    col *= 1.0 - dust * 0.42 * uNebulaAmount;

    /* measured radiance, graded into the sector palette */
    vec2 pano = vec2(atan(dir.z, dir.x) * 0.15915494 + 0.5 + uHdriGrade.w, asin(clamp(dir.y, -1.0, 1.0)) * 0.31830989 + 0.5);
    vec3 measured = textureLod(uHdri, pano, 0.0).rgb;
    // Keep the measured intensity, pull its hue halfway to the sector's own.
    measured = mix(vec3(dot(measured, vec3(0.2126, 0.7152, 0.0722))), measured, 0.5) * uHdriGrade.rgb;
    if (uLighting > 0.5) {
      col = col * 0.9 + measured;
      // Below the horizon a surface sees the lit deck, not the sky's nadir.
      col = mix(col, uBounce + measured * 0.25, smoothstep(0.04, -0.35, up));
      float key = max(dot(dir, normalize(uSunDir)), 0.0);
      col += uSunColor * (pow(key, 90.0) * 2.4 + pow(key, 8.0) * 0.16);
      gl_FragColor = vec4(col, 1.0);
      return;
    }
    col += measured * uSkyDetail * smoothstep(-0.02, 0.2, up);

    /* stars, dimmed inside bright nebula */
    float occl = 1.0 - clamp(clouds * 1.3, 0.0, 0.85);
    col += stars(dir, 90.0, uStarDensity, 1.5) * occl;
    col += stars(dir, 240.0, uStarDensity * 0.55, 0.7) * occl;

    /* sun bloom in the sky itself */
    float sd = max(dot(dir, normalize(uSunDir)), 0.0);
    col += uSunColor * pow(sd, 340.0) * 6.0;
    col += uSunColor * pow(sd, 12.0) * 0.30;
    col += uSunColor * pow(sd, 3.0) * 0.06;

    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * Per-sector sky palettes.
 *
 * `hdri` names the measured map, `light` its tint and `lightGain` its level.
 * `bounce` is the radiance returned by lit decks below. `haze` fills the space
 * under the lane; `scatter` is how strongly fog glows toward the sun.
 */
export const SKY_PRESETS = {
  dusk: {
    zenith: 0x15265c, horizon: 0x7d4c86, ground: 0x18101f,
    nebulaA: 0xc9609f, nebulaB: 0x4f8ade, nebulaAmount: 1.05,
    // The sun hangs ahead of the ship; the key light comes from behind-left so
    // approaching barrier faces are front-lit instead of silhouetted.
    sunColor: 0xffbc86, sunDir: [-0.46, 0.64, 0.62], keyDir: [-0.5, 0.7, -0.52], keyColor: 0xffdcc0, sunIntensity: 4.6,
    fog: 0x2f3058, fogDensity: 0.0036,
    ambient: 0x5a6f95, ambientIntensity: 0.4,
    hdri: 'city', light: 0xaebcff, lightGain: 0.25, bounce: 0x262b48,
    haze: 0x374266, hazeDensity: 0.0013, scatter: 0.12,
  },
  deepspace: {
    zenith: 0x05091c, horizon: 0x10224a, ground: 0x03050e,
    nebulaA: 0x2f9ae8, nebulaB: 0x8a45d8, nebulaAmount: 1.6,
    sunColor: 0xfff0dc, sunDir: [0.52, 0.70, 0.49], keyDir: [0.45, 0.75, -0.5], sunIntensity: 4.2,
    fog: 0x0c1a38, fogDensity: 0.0016,
    ambient: 0x46587c, ambientIntensity: 0.25,
    hdri: 'space', light: 0xc4d0f0, lightGain: 0.13, bounce: 0x0d1c3c,
    haze: 0x16336e, hazeDensity: 0.00016, scatter: 0.05,
  },
  ember: {
    zenith: 0x2e0a18, horizon: 0x962c14, ground: 0x2c0d06,
    nebulaA: 0xff7a30, nebulaB: 0xc11a42, nebulaAmount: 1.15,
    sunColor: 0xff9a58, sunDir: [0.34, 0.60, -0.72], sunIntensity: 4.4,
    fog: 0x642a1c, fogDensity: 0.0038,
    ambient: 0x8a4430, ambientIntensity: 0.5,
    hdri: 'city', light: 0xffb38c, lightGain: 0.27, bounce: 0x4c2418,
    haze: 0x7c2e16, hazeDensity: 0.0012, scatter: 0.14,
  },
  void: {
    zenith: 0x03061a, horizon: 0x0e1c42, ground: 0x02040c,
    nebulaA: 0x1c6f9e, nebulaB: 0x5a2090, nebulaAmount: 0.95,
    sunColor: 0xe6f4ff, sunDir: [-0.22, 0.76, -0.61], sunIntensity: 3.8,
    fog: 0x0e1a36, fogDensity: 0.0030,
    ambient: 0x30446a, ambientIntensity: 0.5,
    hdri: 'city', light: 0x9ab4ff, lightGain: 0.23, bounce: 0x18223f,
    haze: 0x21335e, hazeDensity: 0.0011, scatter: 0.06,
  },
};

export class Sky {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene main scene (receives background/environment)
   */
  constructor(renderer, scene, cubeSize = 1024) {
    this.renderer = renderer;
    this.scene = scene;
    /** Unit vector toward the shadow-casting key light; updated in place. */
    this.keyDirection = new THREE.Vector3(0, 1, 0);
    this._previousScene = {
      background: scene.background, environment: scene.environment, fog: scene.fog,
      backgroundIntensity: scene.backgroundIntensity, environmentIntensity: scene.environmentIntensity,
      fogColor: scene.fog?.color.clone(), fogDensity: scene.fog?.density,
    };
    try {
      this._skyScene = new THREE.Scene();
      this._material = new THREE.ShaderMaterial({
        vertexShader: SKY_VERT,
        fragmentShader: SKY_FRAG,
        side: THREE.BackSide,
        depthWrite: false,
        toneMapped: false,
        uniforms: {
          uZenith: { value: new THREE.Color() },
          uHorizon: { value: new THREE.Color() },
          uGround: { value: new THREE.Color() },
          uNebulaA: { value: new THREE.Color() },
          uNebulaB: { value: new THREE.Color() },
          uSunDir: { value: new THREE.Vector3(0, 0.3, 1) },
          uSunColor: { value: new THREE.Color() },
          uStarDensity: { value: 0.05 },
          uNebulaAmount: { value: 1 },
          uSeed: { value: 0 },
          uLighting: { value: 0 },
          uHdri: { value: null },
          uHdriGrade: { value: new THREE.Vector4() },
          uBounce: { value: new THREE.Color() },
          uSkyDetail: { value: 0 },
        },
      });
      this._skyGeometry = new THREE.BoxGeometry(10, 10, 10);
      this._skyMesh = new THREE.Mesh(this._skyGeometry, this._material);
      this._skyScene.add(this._skyMesh);

      this._cubeRT = new THREE.WebGLCubeRenderTarget(cubeSize, { type: THREE.HalfFloatType, depthBuffer: false });
      this._cubeCam = new THREE.CubeCamera(0.1, 100, this._cubeRT);
      this._pmrem = new THREE.PMREMGenerator(renderer);
      this._pmrem.compileCubemapShader();
      this._envRT = null;

      /* --- sun + celestial bodies ------------------------------------- */

      this.group = new THREE.Group();
      this.group.matrixAutoUpdate = false;
      scene.add(this.group);

      this.sunLight = new THREE.DirectionalLight(0xffffff, 3);
      this.sunLight.castShadow = true;
      this.sunLight.shadow.mapSize.set(2048, 2048);
      this.sunLight.shadow.camera.near = 1;
      this.sunLight.shadow.camera.far = 260;
      this.sunLight.shadow.bias = -0.0006;
      this.sunLight.shadow.normalBias = 0.04;
      // Tight frustum: the playfield is only ~60 units wide, so a huge shadow
      // camera just wasted texels and dragged extra geometry into the depth pass.
      this.sunLight.shadow.radius = 1.8;
      const cam = this.sunLight.shadow.camera, half = SHADOW_SPAN / 2;
      cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
      cam.updateProjectionMatrix();
      scene.add(this.sunLight);
      scene.add(this.sunLight.target);

      this.ambient = new THREE.HemisphereLight(0x33507a, 0x100c14, 1.0);
      scene.add(this.ambient);

      /** Rim light from the opposite side — separates silhouettes from the sky. */
      this.rimLight = new THREE.DirectionalLight(0x7cc4f5, 0.10);
      scene.add(this.rimLight, this.rimLight.target);

      this._buildBodies();
      this.apply('dusk', 1);
      this._previousScene = null;
    } catch (error) {
      try { this.dispose(); } catch { /* keep the construction error */ }
      throw error;
    }
  }

  _ownBody(resource) {
    (this._bodyResources ??= new Set()).add(resource);
    return resource;
  }

  /**
   * Celestial bodies are placed just inside the camera's far plane and scaled
   * to keep a fixed angular size. Parking them at a "realistic" distance would
   * put them outside the frustum, where they simply never draw.
   */
  setRange(far) {
    this.bodyDist = far * 0.72;
  }

  _buildBodies() {
    this.bodyDist = 900;
    // angular sizes, as a fraction of the placement distance
    this.sunRatio = 0.011;
    this.glowRatio = 0.145;
    this.planetRatio = 0.13;

    // sun disc (unlit, blooms hard)
    const sunGeo = this._ownBody(new THREE.SphereGeometry(1, 24, 16));
    this.sunDisc = new THREE.Mesh(sunGeo, this._ownBody(new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, fog: false })));
    this.group.add(this.sunDisc);

    // corona sprite
    this.sunGlow = new THREE.Sprite(this._ownBody(new THREE.SpriteMaterial({
      map: glowSprite(), color: 0xffc98a, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, fog: false, opacity: 0.55,
    })));
    this.group.add(this.sunGlow);

    // a big moody planet hanging off to one side
    const planetGeo = this._ownBody(new THREE.SphereGeometry(1, 48, 32));
    this.planetMat = this._ownBody(planetMaterial());
    this.planet = new THREE.Mesh(planetGeo, this.planetMat);
    this.planetDir = new THREE.Vector3(-0.48, 0.16, 0.86).normalize();
    this.group.add(this.planet);

    const ringGeo = this._ownBody(new THREE.RingGeometry(1.45, 2.3, 96, 1));
    this.planetRing = new THREE.Mesh(ringGeo, this._ownBody(planetRingMaterial()));
    this.planetRing.rotation.set(-1.15, 0.35, 0.2);
    this.group.add(this.planetRing);
  }

  /**
   * Switch to a sky preset. Re-bakes the cubemap and the environment map.
   * @param {string} name key in SKY_PRESETS
   * @param {number} seed varies the nebula and star layout per run
   */
  apply(name, seed = 1, blend = false) {
    const p = SKY_PRESETS[name] ?? SKY_PRESETS.dusk;
    // Crossfade fog and light over a couple of seconds instead of cutting.
    const from = blend && this.scene.fog ? {
      air: atmosphere.slice(),
      fog: this.scene.fog.color.clone(), density: this.scene.fog.density,
      sun: this.sunLight.color.clone(), sunI: this.sunLight.intensity,
      amb: this.ambient.color.clone(), ambI: this.ambient.intensity, ground: this.ambient.groundColor.clone(),
    } : null;
    this.preset = p;
    this.presetName = name;

    const u = this._material.uniforms;
    u.uZenith.value.setHex(p.zenith);
    u.uHorizon.value.setHex(p.horizon);
    u.uGround.value.setHex(p.ground);
    u.uNebulaA.value.setHex(p.nebulaA);
    u.uNebulaB.value.setHex(p.nebulaB);
    u.uNebulaAmount.value = p.nebulaAmount;
    u.uSunColor.value.setHex(p.sunColor);
    u.uSunDir.value.fromArray(p.sunDir).normalize();
    u.uSeed.value = (seed % 997) * 0.37;
    u.uHdri.value = hdri(p.hdri);
    const tint = _ambient.setHex(p.light);
    u.uHdriGrade.value.set(tint.r, tint.g, tint.b, 0).multiplyScalar(u.uHdri.value ? p.lightGain : 0);
    u.uHdriGrade.value.w = 0.18;
    u.uBounce.value.setHex(p.bounce);
    // Only the star field belongs in the visible sky; the city map has buildings.
    u.uSkyDetail.value = p.hdri === 'space' ? 0.22 : 0;

    // The bake is a cube render plus PMREM; the run's first sector applies the
    // sky twice (reset, then sector entry), so skip an identical re-bake.
    const bakeKey = `${name}:${seed}`;
    if (bakeKey !== this._bakeKey || !this._envRT) {
      this._bake();
      this._bakeKey = bakeKey;
    }

    // fog: one instance, mutated, so blends and materials keep their reference
    if (!this.scene.fog) this.scene.fog = new THREE.FogExp2(p.fog, p.fogDensity);
    this.scene.fog.color.setHex(p.fog);
    this.scene.fog.density = p.fogDensity;

    // lights
    const dir = new THREE.Vector3().fromArray(p.keyDir ?? p.sunDir).normalize();
    this._discDir = new THREE.Vector3().fromArray(p.sunDir).normalize();
    this.sunLight.color.setHex(p.keyColor ?? p.sunColor);
    this.sunLight.intensity = p.sunIntensity;
    this._sunDir = dir;
    this.rimLight.position.copy(dir).multiplyScalar(-140).setY(60);
    this.ambient.color.setHex(p.ambient);
    this.ambient.intensity = p.ambientIntensity;
    // Bounce light off the deck: lift the ground term above the fog colour.
    this.ambient.groundColor.setHex(p.fog).lerp(_ambient.setHex(p.ambient), 0.45);
    const sun = _ambient.setHex(p.sunColor), haze = new THREE.Color(p.haze), toSun = this._discDir;
    atmosphere.set([
      toSun.x, toSun.y, toSun.z, p.scatter,
      sun.r, sun.g, sun.b, 9,
      haze.r, haze.g, haze.b, p.hazeDensity,
      -5, 24, 0, 0,
    ]);
    this._blendTo = {
      air: atmosphere.slice(),
      fog: this.scene.fog.color.clone(), density: p.fogDensity,
      sun: this.sunLight.color.clone(), sunI: p.sunIntensity,
      amb: this.ambient.color.clone(), ambI: p.ambientIntensity, ground: this.ambient.groundColor.clone(),
    };
    this._blendFrom = from;
    this._blend = from ? 0 : 1;
    if (from) this._applyBlend(0);

    // celestial placement
    this.sunDisc.material.color.setHex(p.sunColor);
    this.sunGlow.material.color.setHex(p.sunColor);
    const hot = name === 'ember';
    this.planetMat.uniforms.uOcean.value.setHex(hot ? 0x44282b : 0x173956);
    this.planetMat.uniforms.uLand.value.setHex(hot ? 0x94775d : 0x557b87);
    this.planetMat.uniforms.uAir.value.setHex(hot ? 0xe6a679 : 0x65b7da);
    this.planetMat.uniforms.uSun.value.copy(this._discDir).sub(this.planetDir).normalize();
    this.planetRing.material.uniforms.uColor.value.setHex(hot ? 0xba9b82 : 0x9ea8bc);
  }

  _applyBlend(t) {
    const a = this._blendFrom, b = this._blendTo;
    if (!a || !b) return;
    const k = t * t * (3 - 2 * t);
    this.scene.fog.color.copy(a.fog).lerp(b.fog, k);
    for (let i = 0; i < atmosphere.length; i++) atmosphere[i] = a.air[i] + (b.air[i] - a.air[i]) * k;
    this.scene.fog.density = a.density + (b.density - a.density) * k;
    this.sunLight.color.copy(a.sun).lerp(b.sun, k);
    this.sunLight.intensity = a.sunI + (b.sunI - a.sunI) * k;
    this.ambient.color.copy(a.amb).lerp(b.amb, k);
    this.ambient.intensity = a.ambI + (b.ambI - a.ambI) * k;
    this.ambient.groundColor.copy(a.ground).lerp(b.ground, k);
  }

  /** Match the visible sky's resolution to the quality tier. */
  setCubeSize(size) {
    if (this._cubeRT.width === size) return;
    this._cubeRT.setSize(size, size);
    this._bake();
  }

  _bake() {
    const r = this.renderer;
    const prevRT = r.getRenderTarget();
    const prevTone = r.toneMapping;
    const prevFace = r.getActiveCubeFace?.() ?? 0;
    const prevMip = r.getActiveMipmapLevel?.() ?? 0;
    const prevXR = r.xr?.enabled;
    let failure;
    r.toneMapping = THREE.NoToneMapping;
    try {
      this._cubeCam.update(r, this._skyScene);
      // Lighting is low-frequency: a quarter of the texels is plenty for PMREM.
      this._lightRT ??= new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, depthBuffer: false });
      this._lightCam ??= new THREE.CubeCamera(0.1, 100, this._lightRT);
      this._material.uniforms.uLighting.value = 1;
      this._lightCam.update(r, this._skyScene);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (this._material) this._material.uniforms.uLighting.value = 0;
      r.toneMapping = prevTone;
      if (r.xr) r.xr.enabled = prevXR;
      if (failure) {
        try { r.setRenderTarget(prevRT, prevFace, prevMip); } catch { /* retain bake failure */ }
      } else r.setRenderTarget(prevRT, prevFace, prevMip);
    }

    this.scene.background = this._cubeRT.texture;
    this.scene.backgroundIntensity = 1;

    const next = this._pmrem.fromCubemap(this._lightRT.texture);
    const previous = this._envRT;
    this._envRT = next;
    this.scene.environment = next.texture;
    previous?.dispose();
    this.scene.environmentIntensity = 1.0;
  }

  /**
   * Keep the sky rig anchored to the camera and the shadow frustum centred on
   * the action. Called every frame.
   */
  update(dt, time, focus) {
    if (this._blend < 1) {
      this._blend = Math.min(1, this._blend + dt / 2.4);
      this._applyBlend(this._blend);
    }
    // celestial bodies ride along with the player so they stay "infinitely" far
    this.group.position.set(focus.x, 0, focus.z);
    this.group.updateMatrix();

    const R = this.bodyDist;
    const d = this._sunDir;
    const disc = this._discDir ?? d;
    this.sunDisc.position.set(disc.x * R, disc.y * R + R * 0.08, disc.z * R);
    this.sunDisc.scale.setScalar(R * this.sunRatio);
    this.sunGlow.position.copy(this.sunDisc.position);
    this.sunGlow.scale.setScalar(R * this.glowRatio);

    const pd = this.planetDir;
    this.planet.position.set(pd.x * R, pd.y * R, pd.z * R);
    this.planet.scale.setScalar(R * this.planetRatio);
    this.planetRing.position.copy(this.planet.position);
    this.planetRing.scale.setScalar(R * this.planetRatio);

    this.planet.rotation.y += dt * 0.008;
    this.planetRing.rotation.z += dt * 0.004;

    // directional light follows the player, offset back along its own direction
    // Offset from target to light, constant for a preset, so shadows never swing.
    const ox = d.x * 140, oy = d.y * 140 + 90, oz = d.z * 140 - 24;
    const target = this.sunLight.target.position.set(focus.x, 0, focus.z + 24);
    // Move the shadow camera in whole texels: static geometry then rasterises
    // identically every frame and its edges stop crawling as the ship advances.
    const texel = SHADOW_SPAN / this.sunLight.shadow.mapSize.width;
    _right.set(oz, 0, -ox).normalize();
    _up.set(ox, oy, oz).cross(_right).normalize();
    const du = target.dot(_right), dv = target.dot(_up);
    target.addScaledVector(_right, Math.round(du / texel) * texel - du)
      .addScaledVector(_up, Math.round(dv / texel) * texel - dv);
    this.sunLight.position.set(target.x + ox, target.y + oy, target.z + oz);
    this.keyDirection?.set(ox, oy, oz).normalize();
    this.sunLight.target.updateMatrixWorld();

    this.rimLight.position.set(focus.x - d.x * 120, 70, focus.z - d.z * 120);
    this.rimLight.target.position.set(focus.x, 0, focus.z);
    this.rimLight.target.updateMatrixWorld();
  }

  setShadowQuality(enabled, mapSize) {
    this.sunLight.castShadow = enabled;
    if (this.sunLight.shadow.mapSize.width !== mapSize) {
      this.sunLight.shadow.mapSize.set(mapSize, mapSize);
      this.sunLight.shadow.map?.dispose();
      this.sunLight.shadow.map = null;
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const resources = new Set(this._bodyResources);
    this.group?.traverse(object => {
      if (object.geometry && !object.isSprite) resources.add(object.geometry);
      for (const material of [].concat(object.material ?? [])) resources.add(material);
    });
    for (const resource of [this._material, this._skyGeometry ?? this._skyMesh?.geometry,
      this._cubeRT, this._lightRT, this._envRT, this._pmrem]) if (resource) resources.add(resource);
    const previous = this._previousScene;
    runCleanups([
      () => this.group?.removeFromParent(),
      ...[this.sunLight, this.rimLight, this.ambient].flatMap(light => [
        () => light?.removeFromParent(), () => light?.target?.removeFromParent(), () => light?.dispose?.(),
      ]),
      () => {
        if (previous || this.scene.background === this._cubeRT?.texture) {
          this.scene.background = previous?.background ?? null;
          this.scene.backgroundIntensity = previous?.backgroundIntensity ?? 1;
        }
        if (previous || this.scene.environment === this._envRT?.texture) {
          this.scene.environment = previous?.environment ?? null;
          this.scene.environmentIntensity = previous?.environmentIntensity ?? 1;
        }
        if (previous) {
          this.scene.fog = previous.fog;
          if (previous.fogColor) {
            previous.fog.color.copy(previous.fogColor);
            previous.fog.density = previous.fogDensity;
          }
        }
      },
      ...[...resources].map(resource => () => resource.dispose()),
    ]);
  }
}
