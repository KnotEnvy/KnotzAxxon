/**
 * Bloom and eye adaptation.
 *
 * A progressive downsample/upsample chain: each level is a small filter on a
 * quarter of the pixels, which gives a wide, smooth falloff for less bandwidth
 * than one large blur. Exposure is measured from the same HDR image.
 */

import * as THREE from 'three';
import { runCleanups } from '../../core/Lifetime.js';
import { LUMA_GLSL, colorTarget, draw, screenMaterial } from './Fullscreen.js';

const DOWN_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform vec2 uTexel;
  uniform float uThreshold;   // below zero after the first level
  ${LUMA_GLSL}
  vec3 tap(float x, float y) { return textureLod(tColor, vUv + vec2(x, y) * uTexel, 0.0).rgb; }
  vec4 box(vec3 a, vec3 b, vec3 c, vec3 d) {
    vec3 m = (a + b + c + d) * 0.25;
    // Karis weighting on the first level only: no flicker from single texels.
    float w = uThreshold >= 0.0 ? 1.0 / (1.0 + 0.12 * luma(m)) : 1.0;
    return vec4(m * w, w);
  }
  void main() {
    vec3 a = tap(-2.0, 2.0), b = tap(0.0, 2.0), c = tap(2.0, 2.0);
    vec3 d = tap(-2.0, 0.0), e = tap(0.0, 0.0), f = tap(2.0, 0.0);
    vec3 g = tap(-2.0, -2.0), h = tap(0.0, -2.0), i = tap(2.0, -2.0);
    vec3 j = tap(-1.0, 1.0), k = tap(1.0, 1.0), l = tap(-1.0, -1.0), m = tap(1.0, -1.0);
    vec4 sum = box(j, k, l, m) * 0.5 + (box(a, b, d, e) + box(b, c, e, f) + box(d, e, g, h) + box(e, f, h, i)) * 0.125;
    vec3 col = max(sum.rgb / sum.a, 0.0);
    if (uThreshold >= 0.0) {
      float peak = max(col.r, max(col.g, col.b)), knee = 0.45;
      float soft = clamp(peak - uThreshold + knee, 0.0, 2.0 * knee);
      col *= max(soft * soft / (4.0 * knee), peak - uThreshold) / max(peak, 1e-4);
      col *= min(1.0, 10.0 / max(peak, 1e-4));
    }
    outColor = vec4(col, 1.0);
  }
`;

const UP_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform vec2 uTexel;
  uniform float uSpread;
  void main() {
    vec2 o = uTexel * 1.15;
    vec3 c = textureLod(tColor, vUv, 0.0).rgb * 4.0;
    c += (textureLod(tColor, vUv + vec2(o.x, 0.0), 0.0).rgb + textureLod(tColor, vUv - vec2(o.x, 0.0), 0.0).rgb
        + textureLod(tColor, vUv + vec2(0.0, o.y), 0.0).rgb + textureLod(tColor, vUv - vec2(0.0, o.y), 0.0).rgb) * 2.0;
    c += textureLod(tColor, vUv + o, 0.0).rgb + textureLod(tColor, vUv - o, 0.0).rgb
       + textureLod(tColor, vUv + vec2(o.x, -o.y), 0.0).rgb + textureLod(tColor, vUv + vec2(-o.x, o.y), 0.0).rgb;
    outColor = vec4(c / 16.0 * uSpread, 1.0);
  }
`;

const METER_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform sampler2D tPrevious;
  uniform float uRate;
  ${LUMA_GLSL}
  void main() {
    float sum = 0.0, total = 0.0;
    for (int y = 0; y < 10; y++) for (int x = 0; x < 10; x++) {
      vec2 uv = (vec2(x, y) + 0.5) / 10.0;
      // Weighted to the lane. Clamped so an explosion cannot stop the lens down.
      float w = 1.2 - length(uv - 0.5);
      sum += log2(clamp(luma(textureLod(tColor, uv, 0.0).rgb), 0.004, 1.2)) * w; total += w;
    }
    float now = sum / total;
    outColor = vec4(uRate >= 1.0 ? now : mix(texelFetch(tPrevious, ivec2(0), 0).r, now, uRate), 0.0, 0.0, 1.0);
  }
`;

const MAX_LEVELS = 6;

export class BloomPass {
  constructor() {
    this._owned = [];
    const own = resource => { this._owned.push(resource); return resource; };
    this.levels = Array.from({ length: MAX_LEVELS }, () => own(colorTarget()));
    this.meters = [own(colorTarget({ filter: THREE.NearestFilter })), own(colorTarget({ filter: THREE.NearestFilter }))];
    this.down = own(screenMaterial('BloomDown', DOWN_FRAG, { tColor: null, uTexel: new THREE.Vector2(), uThreshold: 1 }));
    this.up = own(screenMaterial('BloomUp', UP_FRAG, { tColor: null, uTexel: new THREE.Vector2(), uSpread: 1 }, { blending: THREE.AdditiveBlending }));
    this.meter = own(screenMaterial('ExposureMeter', METER_FRAG, { tColor: null, tPrevious: null, uRate: 1 }));
    this.enabled = true;
    this.strength = 0.5;
    /** At or below this a surface is lit, not glowing; emissives are authored around it. */
    this.threshold = 0.92;
    this._count = MAX_LEVELS;
    this.reset();
  }

  get texture() { return this.levels[0].texture; }
  get exposure() { return this.meters[0].texture; }

  applyQuality(q) { this.enabled = !!q.bloom; this.strength = q.bloomStrength ?? 0.5; }
  reset() { this._metered = false; }

  setSize(width, height) {
    this._count = 0;
    for (const level of this.levels) {
      width >>= 1; height >>= 1;
      const live = this.enabled && width >= 8 && height >= 8;
      level.setSize(live ? width : 1, live ? height : 1);
      if (live) this._count++;
    }
  }

  render(renderer, ctx, source) {
    const m = this.meter.uniforms;
    m.tColor.value = source; m.tPrevious.value = this.meters[0].texture;
    m.uRate.value = this._metered ? 1 - Math.exp(-1.6 * ctx.dt) : 1;
    draw(renderer, this.meter, this.meters[1]);
    this.meters.reverse(); this._metered = true;
    if (!this.enabled || !this._count) return;

    const d = this.down.uniforms, u = this.up.uniforms;
    let texture = source, width = ctx.width, height = ctx.height;
    for (let i = 0; i < this._count; i++) {
      d.tColor.value = texture; d.uTexel.value.set(1 / width, 1 / height); d.uThreshold.value = i ? -1 : this.threshold;
      draw(renderer, this.down, this.levels[i]);
      ({ texture, width, height } = this.levels[i]);
    }
    for (let i = this._count - 1; i > 0; i--) {
      u.tColor.value = this.levels[i].texture; u.uTexel.value.set(1 / this.levels[i].width, 1 / this.levels[i].height);
      u.uSpread.value = 0.86;
      draw(renderer, this.up, this.levels[i - 1]);
    }
  }

  dispose() { runCleanups(this._owned.splice(0).map(resource => () => resource.dispose())); }
}
