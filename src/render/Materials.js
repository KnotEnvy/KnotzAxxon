/**
 * Shared material library.
 *
 * Fortress geometry is merged into a handful of big meshes, so per-block
 * variation comes from vertex colours rather than separate materials — hence
 * `vertexColors: true` on the structural materials.
 *
 * Metalness is physical: paint, rubber and rock are dielectric, bare alloy is
 * metal, and mapped sets switch per texel where paint has chipped. Micro-detail
 * normal and roughness come from SurfaceShading for every material here.
 */

import * as THREE from 'three';
import * as Tex from './Textures.js';
import { installSurfaceShading } from './SurfaceShading.js';
import { runCleanups } from '../core/Lifetime.js';

/**
 * Per-vertex light animation, evaluated in the vertex shader so a whole
 * chunk of fortress lighting still costs one draw call.
 *
 *   aAnim.x  mode  0 steady | 1 strobe | 2 chase | 3 breathe | 4 flicker
 *   aAnim.y  rate  cycles per second
 *   aAnim.z  phase 0..1 (chase lights derive it from world Z)
 */
export const LIGHT_ANIM = { STEADY: 0, STROBE: 1, CHASE: 2, BREATHE: 3, FLICKER: 4 };

const ANIM_GLSL = /* glsl */`
  float lightGain(vec3 anim, float time) {
    float c = fract(time * anim.y + anim.z);
    if (anim.x < 0.5) return 1.0;
    if (anim.x < 1.5) return 0.08 + 1.45 * smoothstep(0.0, 0.03, c) * (1.0 - smoothstep(0.12, 0.2, c));
    if (anim.x < 2.5) return 0.18 + 1.35 * pow(c, 6.0);
    if (anim.x < 3.5) return 0.55 + 0.45 * sin(c * 6.2832);
    float n = fract(sin(floor(time * anim.y * 7.0 + anim.z * 91.0) * 12.9898) * 43758.5453);
    return n > 0.22 ? 1.0 : 0.25;
  }
`;

/** Rodrigues rotation about a per-vertex pivot and axis; w is rad/s. */
const SPIN_GLSL = /* glsl */`
  attribute vec3 aPivot;
  attribute vec4 aSpin;
  uniform float uSpinTime;
  vec3 spinAround(vec3 v, vec3 k, float a) {
    float c = cos(a), s = sin(a);
    return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c);
  }
`;

export class Materials {
  constructor(aniso = 8) {
    this.aniso = aniso;
    this._neon = new Map();
    this._disposables = [];
    /** Shared clock for every patched (non-ShaderMaterial) animated material. */
    this.clock = { value: 0 };
    try {
      Tex.setAnisotropy(aniso);
      installSurfaceShading();
      this.build();
    } catch (error) {
      try { this.dispose(); } catch { /* keep the construction error */ }
      throw error;
    }
  }

  /** Include instance/imported maps and shader samplers without cloning owners. */
  setAnisotropy(aniso, scene) {
    this.aniso = aniso;
    Tex.setAnisotropy(aniso);
    const materials = new Set(this._disposables);
    scene?.traverse(object => {
      for (const m of [].concat(object.material ?? [])) materials.add(m);
    });
    for (const m of materials) {
      for (const value of Object.values(m)) Tex.setTextureAnisotropy(value, aniso);
      for (const uniform of Object.values(m.uniforms ?? {})) {
        for (const value of [].concat(uniform.value)) Tex.setTextureAnisotropy(value, aniso);
      }
    }
  }

  track(m) {
    // One packed map in all three slots: let the shader fetch it once.
    if (m.aoMap && m.aoMap === m.roughnessMap && m.aoMap === m.metalnessMap) m.defines = { ...m.defines, PACKED_ORM: '' };
    this._disposables.push(m);
    const release = () => {
      const index = this._disposables.indexOf(m);
      if (index !== -1) this._disposables.splice(index, 1);
      m.removeEventListener('dispose', release);
    };
    m.addEventListener('dispose', release);
    return m;
  }

  build() {
    const hull = Tex.hullSet(), deck = Tex.deckSet(), grate = Tex.gratingSet(), rock = Tex.rockSet();
    /** Bind a forged set; its packed map drives occlusion, roughness and metalness. */
    const surface = ({ map, normalMap, ormMap }) => ({
      map, normalMap, aoMap: ormMap, roughnessMap: ormMap, metalnessMap: ormMap, roughness: 1, metalness: 1,
    });

    /** Main fortress armour. */
    this.hull = this.track(new THREE.MeshStandardMaterial({
      ...surface(hull),
      normalScale: new THREE.Vector2(1.1, 1.1),
      vertexColors: true,
      envMapIntensity: 1.15,
    }));

    /** Deck plates and heavy structure: satin, so the lane mirrors its lights. */
    this.deck = this.track(new THREE.MeshStandardMaterial({
      ...surface(deck),
      normalScale: new THREE.Vector2(0.8, 0.8),
      vertexColors: true,
      envMapIntensity: 0.85,
    }));

    /** Catwalks, grilles, vents. */
    this.grating = this.track(new THREE.MeshStandardMaterial({
      ...surface(grate),
      normalScale: new THREE.Vector2(0.7, 0.7),
      vertexColors: true,
      envMapIntensity: 1.2,
    }));

    /** Hazard chevrons on barrier faces. */
    this.hazard = this.track(new THREE.MeshStandardMaterial({
      map: Tex.hazardTexture(this.aniso),
      emissiveMap: Tex.hazardTexture(this.aniso),
      emissive: new THREE.Color(0xffb43a),
      emissiveIntensity: 0.38,
      metalness: 0.12,
      roughness: 0.52,
      vertexColors: true,
    }));

    /** Unlit dark filler — struts, undersides, greebles. */
    this.darkMetal = this.track(new THREE.MeshStandardMaterial({
      color: 0x4a5869,
      metalness: 0.62,
      roughness: 0.44,
      vertexColors: true,
    }));

    /** Enemy chassis: same plating, warmer and more worn. */
    this.enemyHull = this.track(new THREE.MeshStandardMaterial({
      ...surface(hull),
      color: 0xc26a5c,
      envMapIntensity: 1.3,
      // Keep enemy armor legible in deep deck shadows without brightening scenery.
      emissive: 0x965448,
      emissiveIntensity: 0.22,
    }));
    this.addRim(this.enemyHull, 0xffaa7d, 0.65, 2.4);

    // Small moving targets need broad material separation; the fortress's
    // dense panel texture overwhelms their few screen pixels.
    this.enemyArmor = this.track(new THREE.MeshStandardMaterial({
      color: 0x995c48, metalness: .48, roughness: .42, envMapIntensity: 1.2,
      emissive: 0x4b2419, emissiveIntensity: .16,
    }));
    this.addRim(this.enemyArmor, 0xffb68a, .32, 2.8);
    this.enemyMetal = this.track(new THREE.MeshStandardMaterial({
      color: 0x526579, metalness: .56, roughness: .38, envMapIntensity: 1.15,
    }));
    this.addRim(this.enemyMetal, 0x8facbf, .16, 3);

    /**
     * Player chassis.
     *
     * Vertex-painted silver armor, slate panels and warm identification marks.
     * A restrained rim separates the silhouette without bleaching the livery.
     */
    this.playerHull = this.track(new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      metalness: 0.52,
      roughness: 0.34,
      envMapIntensity: 1.2,
    }));
    this.addRim(this.playerHull, 0x8fecff, 0.48, 2.8);

    this.playerAccent = this.track(new THREE.MeshStandardMaterial({
      color: 0x233548,
      metalness: 0.58,
      roughness: 0.38,
      envMapIntensity: 1.1,
    }));
    this.addRim(this.playerAccent, 0x3fa8d8, 0.28, 3.0);

    this.glass = this.track(new THREE.MeshPhysicalMaterial({
      color: 0x0e2f40,
      metalness: 0.35,
      roughness: 0.12,
      clearcoat: 1,
      clearcoatRoughness: 0.04,
      envMapIntensity: 2.0,
    }));

    /** Fuel drums: stencilled safety livery, open-ended cylinder capped by geometry. */
    this.fuelDrum = this.track(new THREE.MeshStandardMaterial({
      map: Tex.fuelDrumTexture(this.aniso),
      metalness: 0.25,
      roughness: 0.55,
      side: THREE.DoubleSide,
      emissive: 0x3a2a08,
      emissiveIntensity: 0.5,
    }));

    /** Deck paint: runway lines, chevrons, pad markings. Raised a hair above the plates. */
    this.paint = this.track(new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.05,
      roughness: 0.72,
      vertexColors: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }));

    /** Asteroids and rubble: cratered regolith lit by the sky environment. */
    this.rock = this.track(new THREE.MeshStandardMaterial({
      color: 0xffffff,
      ...surface(rock),
      metalness: 0,
      normalScale: new THREE.Vector2(1.3, 1.3),
      vertexColors: true,
      envMapIntensity: 1.35,
    }));
    // A cool sky rim keeps dark-side rocks from reading as holes in the nebula.
    this.addSpin(this.addRim(this.rock, 0x829bb5, 0.28, 2.8));

    /** Rotating machinery: radar dishes, fans, orbiting wreckage. */
    this.spinMetal = this.addSpin(this.track(new THREE.MeshStandardMaterial({
      color: 0x3a4a5e,
      metalness: 0.78,
      roughness: 0.36,
      vertexColors: true,
      envMapIntensity: 1.3,
    })));

    this.glow = Tex.glowSprite();
    this.smoke = Tex.smokeSprite();
    this.ring = Tex.ringSprite();
    this.blob = Tex.blobShadowSprite();
  }

  /**
   * Adds a fresnel rim term to a standard material by patching its shader.
   * Cheaper and cleaner than an inverted-hull outline pass: no extra draw
   * calls, and it follows the real surface normal.
   */
  addRim(material, color, strength = 1, power = 3) {
    const uniforms = {
      uRimColor: { value: new THREE.Color(color) },
      uRimStrength: { value: strength },
      uRimPower: { value: power },
    };
    material.userData.rim = uniforms;
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {',
          'uniform vec3 uRimColor;\nuniform float uRimStrength;\nuniform float uRimPower;\nvoid main() {')
        .replace('#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
           // both normal and vViewPosition are in view space at this point
           vec3 rimView = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vViewPosition);
           float rimFacing = 1.0 - saturate(dot(normal, rimView));
           totalEmissiveRadiance += uRimColor * pow(rimFacing, uRimPower) * uRimStrength;`);
    };
    material.needsUpdate = true;
    return material;
  }

  /**
   * Rotates geometry in the vertex shader around per-vertex `aPivot` and
   * `aSpin` (axis xyz, rad/s w). A merged chunk of dishes and fans keeps
   * spinning at zero CPU cost and no extra draw calls. Spinning meshes do not
   * cast shadows: the depth material would not share the rotation.
   */
  addSpin(material) {
    const clock = this.clock;
    const previous = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
      previous?.call(material, shader, renderer);
      shader.uniforms.uSpinTime = clock;
      shader.vertexShader = SPIN_GLSL + shader.vertexShader
        .replace('#include <beginnormal_vertex>',
          '#include <beginnormal_vertex>\n objectNormal = spinAround(objectNormal, aSpin.xyz, aSpin.w * uSpinTime);')
        .replace('#include <begin_vertex>',
          '#include <begin_vertex>\n transformed = aPivot + spinAround(transformed - aPivot, aSpin.xyz, aSpin.w * uSpinTime);');
    };
    material.customProgramCacheKey = () => 'spin';
    material.needsUpdate = true;
    return material;
  }

  /**
   * One shared emissive material for every glowing strip in the level.
   * Hue *and* brightness ride in the vertex colour, which means the whole
   * fortress lighting rig is a single draw call per chunk and each piece can
   * still sit deliberately above or below the bloom threshold. `aAnim` adds
   * strobes, runway chasers and breathing conduits without touching the CPU.
   */
  get neonVertex() {
    if (!this._neonVertex) {
      const m = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        vertexColors: true,
        toneMapped: false,
        fog: true,
      });
      const clock = this.clock;
      m.onBeforeCompile = (shader) => {
        shader.uniforms.uLightTime = clock;
        shader.vertexShader = 'attribute vec3 aAnim;\nuniform float uLightTime;\nvarying float vLightGain;\n'
          + ANIM_GLSL + shader.vertexShader.replace('#include <begin_vertex>',
            '#include <begin_vertex>\n vLightGain = lightGain(aAnim, uLightTime);');
        shader.fragmentShader = 'varying float vLightGain;\n' + shader.fragmentShader.replace('#include <color_fragment>',
          '#include <color_fragment>\n diffuseColor.rgb *= vLightGain;');
      };
      m.customProgramCacheKey = () => 'neon-anim';
      this._neonVertex = this.track(m);
    }
    return this._neonVertex;
  }

  /**
   * Unlit emissive material — bright enough that the bloom pass picks it up.
   * `toneMapped: false` keeps neon from being crushed by ACES.
   */
  neon(color, intensity = 1.6, opts = {}) {
    const key = `${color}:${intensity}:${opts.transparent ? 1 : 0}:${opts.opacity ?? 1}:${opts.depthWrite ?? true}:${!!opts.additive}:${opts.side ?? THREE.FrontSide}`;
    if (this._neon.has(key)) return this._neon.get(key);
    const c = new THREE.Color(color).multiplyScalar(intensity);
    const m = new THREE.MeshBasicMaterial({
      color: c,
      toneMapped: false,
      transparent: !!opts.transparent,
      opacity: opts.opacity ?? 1,
      depthWrite: opts.depthWrite ?? true,
      blending: opts.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: opts.side ?? THREE.FrontSide,
    });
    this._neon.set(key, m);
    return this.track(m);
  }

  /**
   * Additive textured material for billboards drawn as regular meshes.
   * SpriteMaterial only works on THREE.Sprite — using it on an InstancedMesh
   * throws inside the renderer, so instanced billboards need this instead.
   */
  billboard(texture, color = 0xffffff, opts = {}) {
    return this.track(new THREE.MeshBasicMaterial({
      map: texture,
      color,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
      ...opts,
    }));
  }

  /** Additive sprite material, for real THREE.Sprite objects only. */
  sprite(texture, color = 0xffffff, opts = {}) {
    return this.track(new THREE.SpriteMaterial({
      map: texture,
      color,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
      ...opts,
    }));
  }

  /**
   * Animated energy barrier. Scrolling hex-ish interference plus a rim
   * fresnel, additive so it glows without hiding what's behind it.
   */
  forceField(color = 0x45e0ff) {
    const m = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(color) },
        uOpacity: { value: 0.85 },
      },
      vertexShader: /* glsl */`
        varying vec2 vUv;
        varying vec3 vView;
        varying vec3 vNormalV;
        void main() {
          vUv = uv;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vView = -mv.xyz;
          vNormalV = normalMatrix * normal;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform float uTime;
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;
        varying vec3 vView;
        varying vec3 vNormalV;

        float hexGrid(vec2 p) {
          p.y += 0.5 * mod(floor(p.x), 2.0);
          vec2 f = fract(p) - 0.5;
          return 1.0 - smoothstep(0.30, 0.46, max(abs(f.x), abs(f.y)));
        }

        void main() {
          vec2 p = vUv * vec2(14.0, 8.0);
          p.y -= uTime * 0.55;
          float cells = hexGrid(p);
          float lines = smoothstep(0.86, 1.0, sin((vUv.y * 46.0) - uTime * 5.0) * 0.5 + 0.5);
          vec3 viewDir = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vView);
          float fres = pow(clamp(1.0 - abs(dot(normalize(vNormalV), viewDir)), 0.0, 1.0), 2.0);
          float pulse = 0.72 + 0.28 * sin(uTime * 2.4);

          float a = (0.10 + cells * 0.32 + lines * 0.45 + fres * 0.85) * uOpacity * pulse;
          gl_FragColor = vec4(uColor * (0.9 + fres * 2.4 + lines * 1.6), a);
        }
      `,
    });
    return this.track(m);
  }

  /**
   * Pulsing power core — used for reactors, boss weak points and pickups.
   */
  energyCore(color = 0xff3d55) {
    const m = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(color) },
        uIntensity: { value: 1.0 },
      },
      vertexShader: /* glsl */`
        varying vec3 vNormalV;
        varying vec3 vView;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vNormalV = normalMatrix * normal;
          vView = -mv.xyz;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform float uTime;
        uniform vec3 uColor;
        uniform float uIntensity;
        varying vec3 vNormalV;
        varying vec3 vView;
        void main() {
          vec3 viewDir = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vView);
          float fres = pow(clamp(1.0 - abs(dot(normalize(vNormalV), viewDir)), 0.0, 1.0), 1.6);
          float pulse = 0.6 + 0.4 * sin(uTime * 6.0);
          float a = (0.35 + fres * 0.9) * uIntensity;
          gl_FragColor = vec4(uColor * (1.4 + fres * 2.2) * pulse * uIntensity, a);
        }
      `,
    });
    return this.track(m);
  }

  /** Advance every time-driven shader. */
  update(time) {
    this.clock.value = time;
    for (const m of this._disposables) {
      if (m.uniforms?.uTime) m.uniforms.uTime.value = time;
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const materials = [...this._disposables];
    this._disposables.length = 0;
    this._neon.clear();
    runCleanups(materials.map(m => () => m.dispose?.()));
  }
}
