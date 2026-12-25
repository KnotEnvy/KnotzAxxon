/**
 * Final image: exposure, lens effects, filmic tone curve, grade and the
 * gameplay feedback layers (damage, flash, critical-hull pulse, CRT).
 * One shader, so the whole finish costs a single full-screen pass.
 */

import * as THREE from 'three';
import { runCleanups } from '../../core/Lifetime.js';
import { LUMA_GLSL, draw, screenMaterial } from './Fullscreen.js';

const FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;

  uniform sampler2D tDiffuse;
  uniform sampler2D tBloom;
  uniform sampler2D tExposure;
  uniform float uBloom;
  uniform float uExposure;
  uniform float uSharpen;
  uniform vec3 uShadowGrade;
  uniform vec3 uHighGrade;
  uniform float uTime;
  uniform vec2 uResolution;
  uniform vec2 uTexel;
  uniform float uFxaa;
  uniform float uAberration;
  uniform float uVignette;
  uniform float uGrain;
  uniform float uScanline;
  uniform float uDamage;
  uniform float uFlash;
  uniform vec3 uFlashColor;
  uniform float uRadial;
  uniform float uDesat;
  uniform float uEdgePulse;
  uniform float uContrast;
  ${LUMA_GLSL}

  float hash(vec2 p) {
    p = fract(p * vec2(443.897, 441.423));
    p += dot(p, p.yx + 19.19);
    return fract((p.x + p.y) * p.x);
  }

  vec3 raw(vec2 uv) { return textureLod(tDiffuse, uv, 0.0).rgb; }
  /* Edge filters work on compressed values, then expand back to HDR. */
  vec3 squash(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
  vec3 expand(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-3); }

  /** FXAA 3.11, console variant, for the tier that skips temporal AA. */
  vec3 fxaa(vec2 uv) {
    vec3 m = squash(raw(uv));
    float nw = luma(squash(raw(uv + vec2(-1.0, -1.0) * uTexel))), ne = luma(squash(raw(uv + vec2(1.0, -1.0) * uTexel)));
    float sw = luma(squash(raw(uv + vec2(-1.0, 1.0) * uTexel))), se = luma(squash(raw(uv + uTexel))), lm = luma(m);
    float lo = min(lm, min(min(nw, ne), min(sw, se))), hi = max(lm, max(max(nw, ne), max(sw, se)));
    if (hi - lo < max(0.02, hi * 0.125)) return expand(m);
    vec2 dir = vec2(-((nw + ne) - (sw + se)), (nw + sw) - (ne + se));
    float reduce = max((nw + ne + sw + se) * 0.03125, 0.0078125);
    dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + reduce), -8.0, 8.0) * uTexel;
    vec3 a = 0.5 * (squash(raw(uv - dir / 6.0)) + squash(raw(uv + dir / 6.0)));
    vec3 b = a * 0.5 + 0.25 * (squash(raw(uv - dir * 0.5)) + squash(raw(uv + dir * 0.5)));
    float l = luma(b);
    return expand(l < lo || l > hi ? a : b);
  }

  /** Contrast-adaptive sharpen: restores texture that temporal AA softens. */
  vec3 sharpen(vec2 uv) {
    vec3 c = squash(raw(uv));
    vec3 n = squash(raw(uv + vec2(0.0, uTexel.y))), s = squash(raw(uv - vec2(0.0, uTexel.y)));
    vec3 e = squash(raw(uv + vec2(uTexel.x, 0.0))), w = squash(raw(uv - vec2(uTexel.x, 0.0)));
    vec3 lo = min(c, min(min(n, s), min(e, w))), hi = max(c, max(max(n, s), max(e, w)));
    vec3 amount = sqrt(clamp(min(lo, 1.0 - hi) / max(hi, 1e-4), 0.0, 1.0)) * uSharpen;
    return expand(clamp((c + (c * 4.0 - n - s - e - w) * amount * 0.25), lo * 0.9, min(hi * 1.1, 0.999)));
  }

  /** ACES reference and output transforms, fitted by Stephen Hill. */
  vec3 filmic(vec3 c) {
    const mat3 inset = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
    const mat3 outset = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
    c = inset * c;
    c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
    return clamp(outset * c, 0.0, 1.0);
  }

  vec3 encode(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }

  void main() {
    vec2 uv = vUv, toCenter = uv - 0.5;
    float dist = length(toCenter);

    /* --- lens: speed blur, sharpening, fringing (scene-linear) -------- */
    vec3 col;
    if (uRadial > 0.001) {
      vec3 acc = vec3(0.0); float total = 0.0;
      // Taps bunch up near the centre so the middle of the screen stays sharp.
      for (int i = 0; i < 10; i++) {
        float t = float(i) / 9.0, w = 1.0 - t * 0.55;
        acc += raw(0.5 + toCenter * (1.0 - t * uRadial * 0.12 * smoothstep(0.05, 0.85, dist))) * w;
        total += w;
      }
      col = acc / total;
    } else col = uFxaa > 0.5 ? fxaa(uv) : sharpen(uv);
    if (uAberration > 0.001) {
      vec2 shift = normalize(toCenter + 1e-6) * uAberration * (0.0016 + dist * 0.0052);
      col.r = raw(uv + shift).r;
      col.b = raw(uv - shift).b;
    }
    #ifdef BLOOM
      col += textureLod(tBloom, uv, 0.0).rgb * uBloom;
    #endif

    /* --- exposure and tone -------------------------------------------- */
    float metered = texelFetch(tExposure, ivec2(0), 0).r;
    // Half-strength adaptation in a narrow range: sectors stay readable
    // without losing their own mood.
    col *= uExposure * exp2(clamp((-3.5 - metered) * 0.42, -0.55, 0.75));
    float falloff = 1.0 - smoothstep(0.32, 1.02, dist);
    col *= mix(1.0, falloff, uVignette * 0.55);
    col = filmic(col);
    col = encode(col);

    /* --- grade: split tone, contrast, saturation ----------------------- */
    float tone = luma(col);
    col += uShadowGrade * (1.0 - smoothstep(0.0, 0.5, tone)) + uHighGrade * smoothstep(0.35, 1.0, tone);
    col = (col - 0.42) * uContrast + 0.42;
    float grey = luma(col);
    col = mix(vec3(grey), col, 1.12 * (1.0 - uDesat));

    if (uDamage > 0.001) col = mix(col, vec3(grey * 1.15, grey * 0.14, grey * 0.20), uDamage * 0.75);
    if (uEdgePulse > 0.001) col = mix(col, vec3(0.85, 0.06, 0.12), smoothstep(0.30, 0.78, dist) * uEdgePulse * 0.55);

    /* --- CRT scanlines ------------------------------------------------- */
    if (uScanline > 0.001) {
      float mask = 0.91 + 0.09 * sin(uv.y * uResolution.y * 1.5);
      vec3 phosphor = 0.92 + 0.08 * sin(uv.x * uResolution.x * 3.14159 + vec3(0.0, 2.094, 4.188));
      col = mix(col, col * mask * phosphor, uScanline);
    }

    /* --- grain, flash, dither ------------------------------------------ */
    float n = hash(uv * uResolution + fract(uTime) * 719.7) - 0.5;
    col += n * uGrain * (1.0 - grey * 0.6);
    col = mix(col, uFlashColor, clamp(uFlash, 0.0, 1.0));
    outColor = vec4(clamp(col + n / 255.0, 0.0, 1.0), 1.0);
  }
`;

export class CompositePass {
  constructor() {
    this.material = screenMaterial('Composite', FRAG, {
      tDiffuse: null, tBloom: null, tExposure: null, uBloom: 0.5, uExposure: 1.6, uSharpen: 0.6,
      uShadowGrade: new THREE.Vector3(-0.012, 0.000, 0.016), uHighGrade: new THREE.Vector3(0.026, 0.008, -0.016),
      uTime: 0, uResolution: new THREE.Vector2(1, 1), uTexel: new THREE.Vector2(1, 1), uFxaa: 0,
      uAberration: 0, uVignette: 1, uGrain: 0, uScanline: 0, uDamage: 0, uFlash: 0, uFlashColor: new THREE.Color(1, 1, 1),
      uRadial: 0, uDesat: 0, uEdgePulse: 0, uContrast: 1.13,
    }, { defines: { BLOOM: '' } });
    this.uniforms = this.material.uniforms;
  }

  applyQuality(q) {
    this.uniforms.uGrain.value = q.grain ? 0.018 : 0;
    this.uniforms.uFxaa.value = q.taa ? 0 : 1;
    this.uniforms.uSharpen.value = q.taa ? 0.65 : 0;
    this.material.defines = q.bloom ? { BLOOM: '' } : {};
    this.material.needsUpdate = true;
  }

  setSize(width, height) {
    this.uniforms.uResolution.value.set(width, height);
    this.uniforms.uTexel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
  }

  render(renderer, source, bloom) {
    const u = this.uniforms;
    u.tDiffuse.value = source; u.tBloom.value = bloom.texture; u.tExposure.value = bloom.exposure; u.uBloom.value = bloom.strength;
    draw(renderer, this.material, null);
  }

  dispose() { runCleanups([() => this.material.dispose()]); }
}
