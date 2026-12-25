/**
 * Screen-space lighting: ambient occlusion, one bounce of diffuse light,
 * contact shadows and reflections.
 *
 * Everything is traced at half resolution against the scene's depth buffer,
 * denoised once, then combined with the full-resolution image using
 * depth-aware weights. All maths is in view space through the real projection
 * matrices, so the orthographic arcade rig and the perspective rigs share it.
 */

import * as THREE from 'three';
import { runCleanups } from '../../core/Lifetime.js';
import { NOISE_GLSL, LUMA_GLSL, colorTarget, draw, screenMaterial } from './Fullscreen.js';

const VIEW_GLSL = /* glsl */`
  uniform sampler2D tDepth;
  uniform mat4 uProjection;
  uniform mat4 uProjectionInverse;
  uniform vec2 uSize;
  uniform float uFrame;

  vec3 viewAt(vec2 uv, float depth) {
    vec4 p = uProjectionInverse * vec4(vec3(uv, depth) * 2.0 - 1.0, 1.0);
    return p.xyz / p.w;
  }
  ivec2 bounded(ivec2 p) { return clamp(p, ivec2(0), ivec2(uSize) - 1); }
  float depthAt(ivec2 p) { return texelFetch(tDepth, p, 0).r; }
  vec3 viewTexel(ivec2 p) { p = bounded(p); return viewAt((vec2(p) + 0.5) / uSize, depthAt(p)); }

  /** Pick the shorter derivative on each axis so silhouettes keep clean normals. */
  vec3 viewNormal(ivec2 p, vec3 c) {
    vec3 r = viewTexel(p + ivec2(1, 0)) - c, l = c - viewTexel(p - ivec2(1, 0));
    vec3 u = viewTexel(p + ivec2(0, 1)) - c, d = c - viewTexel(p - ivec2(0, 1));
    // At the frame edge one neighbour is the pixel itself, a zero vector.
    ivec2 last = ivec2(uSize) - 1;
    bool right = p.x <= 0 || (p.x < last.x && abs(r.z) < abs(l.z));
    bool up = p.y <= 0 || (p.y < last.y && abs(u.z) < abs(d.z));
    vec3 n = cross(right ? r : l, up ? u : d);
    return n * inversesqrt(max(dot(n, n), 1e-20));
  }
  vec3 toScreen(vec3 v) { vec4 c = uProjection * vec4(v, 1.0); return c.xyz / c.w * 0.5 + 0.5; }
`;

const TRACE_FRAG = /* glsl */`
  layout(location = 0) out vec4 outLight;    // rgb bounced light, a ambient visibility
  layout(location = 1) out vec4 outContact;  // r key-light visibility, g linear depth
  uniform sampler2D tColor;
  uniform vec3 uKeyDir;
  uniform float uPixelsPerUnit;
  uniform bool uOrtho;
  ${NOISE_GLSL}
  ${LUMA_GLSL}
  ${VIEW_GLSL}

  const float RADIUS = 5.5;

  void main() {
    ivec2 px = ivec2(gl_FragCoord.xy) * 2;
    float depth = depthAt(bounded(px));
    if (depth >= 1.0) { outLight = vec4(0.0, 0.0, 0.0, 1.0); outContact = vec4(1.0, -1e4, 0.0, 0.0); return; }
    vec3 P = viewTexel(px), N = viewNormal(px, P);
    float noise = ign(gl_FragCoord.xy + 5.588238 * uFrame);

    float reach = min(RADIUS * uPixelsPerUnit / (uOrtho ? 1.0 : -P.z), uSize.y * 0.22);
    float bias = 0.03 + 0.0009 * -P.z;
    float occlusion = 0.0;
    vec3 bounce = vec3(0.0);
    if (reach > 1.5) for (int i = 0; i < AO_SAMPLES; i++) {
      float a = (float(i) + 0.35 + noise * 0.6) / float(AO_SAMPLES);
      float angle = (float(i) * 2.399963 + noise * 6.283185);
      ivec2 q = px + ivec2(vec2(cos(angle), sin(angle)) * reach * a);
      if (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, ivec2(uSize)))) continue;
      vec3 v = viewTexel(q) - P;
      float d2 = dot(v, v), facing = dot(v, N) - bias;
      float falloff = max(1.0 - d2 / (RADIUS * RADIUS), 0.0);
      float form = falloff * falloff * max(facing, 0.0) * inversesqrt(d2 + 0.02);
      occlusion += form;
      #ifdef BOUNCE
        vec3 c = texelFetch(tColor, q, 0).rgb;
        bounce += c * min(1.0, 5.0 / max(luma(c), 1e-3)) * form / (1.0 + d2 * 0.08);
      #endif
    }
    float visible = 1.0 - clamp(occlusion * 2.3 / float(AO_SAMPLES), 0.0, 0.95);
    bounce *= 5.0 / float(AO_SAMPLES);

    // Contact: a short march toward the key light catches the gap between an
    // object and its footing that shadow-map bias always leaves open.
    float lit = 1.0;
    float towardKey = dot(N, uKeyDir);
    if (towardKey > 0.02) {
      const float LENGTH = 3.0;
      for (int i = 0; i < CONTACT_STEPS; i++) {
        float t = (float(i) + noise) / float(CONTACT_STEPS);
        vec3 r = P + N * bias + uKeyDir * LENGTH * t * t;
        vec3 s = toScreen(r);
        if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) break;
        float gap = viewTexel(ivec2(s.xy * uSize)).z - r.z;
        if (gap > bias && gap < 1.4) { lit = smoothstep(0.35, 1.0, t); break; }
      }
      lit = mix(1.0, lit, smoothstep(0.02, 0.2, towardKey));
    }
    outLight = vec4(bounce, visible);
    outContact = vec4(lit, P.z, 0.0, 0.0);
  }
`;

const DENOISE_FRAG = /* glsl */`
  layout(location = 0) out vec4 outLight;
  layout(location = 1) out vec4 outContact;
  layout(location = 2) out vec4 outMirror;
  uniform sampler2D tLight;
  uniform sampler2D tContact;
  uniform sampler2D tReflect;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy), last = textureSize(tLight, 0) - 1;
    vec2 centre = texelFetch(tContact, p, 0).rg;
    // Sky: nothing downstream reads it.
    if (centre.g < -9999.0) { outLight = vec4(0.0, 0.0, 0.0, 1.0); outContact = vec4(1.0, centre.g, 0.0, 0.0); outMirror = vec4(0.0); return; }
    vec4 light = vec4(0.0), mirror = vec4(0.0); float contact = 0.0, total = 0.0, rays = 0.0;
    for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
      ivec2 q = clamp(p + ivec2(x, y), ivec2(0), last);
      vec2 c = texelFetch(tContact, q, 0).rg;
      float w = exp(-abs(c.g - centre.g) * 1.6) * (3.2 - 0.32 * float(x * x + y * y));
      if (w < 0.01) continue;
      light += texelFetch(tLight, q, 0) * w; contact += c.r * w; total += w;
      #ifdef REFLECT
        // Average radiance by confidence so misses fade a reflection, not blacken it.
        vec4 m = texelFetch(tReflect, q, 0);
        mirror.rgb += m.rgb * m.a * w; rays += m.a * w;
      #endif
    }
    outLight = light / total;
    outContact = vec4(contact / total, centre.g, 0.0, 0.0);
    outMirror = vec4(mirror.rgb / max(rays, 1e-4), rays / total);
  }
`;

const REFLECT_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;   // rgb reflected radiance, a confidence
  uniform sampler2D tColor;
  uniform bool uOrtho;
  ${NOISE_GLSL}
  ${LUMA_GLSL}
  ${VIEW_GLSL}

  void main() {
    ivec2 px = bounded(ivec2(gl_FragCoord.xy) * 2);
    float gloss = max(-4.0 * texelFetch(tColor, px, 0).a, 0.0);
    float depth = depthAt(px);
    outColor = vec4(0.0);
    if (gloss < 0.035 || depth >= 1.0) return;

    vec3 P = viewTexel(px), N = viewNormal(px, P);
    vec3 V = uOrtho ? vec3(0.0, 0.0, -1.0) : normalize(P);
    float a = ign(gl_FragCoord.xy + 5.588238 * uFrame), b = ign(gl_FragCoord.yx + 17.0 + 3.1 * uFrame);
    // Rough surfaces scatter their rays; TAA integrates the cone over time.
    vec3 T = normalize(cross(N, abs(N.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
    vec3 B = cross(N, T);
    float spread = (1.0 - sqrt(gloss)) * 0.07 * sqrt(b);
    vec3 H = normalize(N + (T * cos(a * 6.283185) + B * sin(a * 6.283185)) * spread);
    vec3 R = reflect(V, H);
    float away = dot(R, N);
    if (away < 0.02) return;

    float reach = 46.0, t = 0.0, previous = 0.0;
    vec3 start = P + N * (0.05 + 0.0012 * -P.z);
    bool hit = false;
    vec3 s;
    for (int i = 0; i < SSR_STEPS; i++) {
      float f = (float(i) + 0.4 + 0.6 * a) / float(SSR_STEPS);
      previous = t; t = reach * f * f;
      vec3 r = start + R * t;
      if (!uOrtho && r.z > -0.4) break;
      s = toScreen(r);
      if (s.x <= 0.0 || s.y <= 0.0 || s.x >= 1.0 || s.y >= 1.0) break;
      float gap = viewTexel(ivec2(s.xy * uSize)).z - r.z;
      if (gap > 0.0 && gap < 0.7 + (t - previous) * 1.5) { hit = true; break; }
    }
    if (!hit) return;
    for (int i = 0; i < 5; i++) {
      float mid = 0.5 * (previous + t);
      vec3 r = start + R * mid;
      s = toScreen(r);
      if (viewTexel(ivec2(s.xy * uSize)).z > r.z) t = mid; else previous = mid;
    }
    s = toScreen(start + R * t);
    if (depthAt(bounded(ivec2(s.xy * uSize))) >= 1.0) return;
    vec3 c = textureLod(tColor, s.xy, 0.0).rgb;
    c *= min(1.0, 6.0 / max(luma(c), 1e-3));
    vec2 rim = smoothstep(vec2(0.0), vec2(0.09), s.xy) * smoothstep(vec2(0.0), vec2(0.09), 1.0 - s.xy);
    float fresnel = 0.55 + 0.45 * pow(1.0 - max(dot(-V, N), 0.0), 3.0);
    outColor = vec4(c, rim.x * rim.y * gloss * fresnel * (1.0 - smoothstep(0.6, 1.0, t / reach)));
  }
`;

const COMBINE_FRAG = /* glsl */`
  layout(location = 0) out vec4 outColor;
  uniform sampler2D tColor;
  uniform sampler2D tLight;
  uniform sampler2D tContact;
  uniform sampler2D tReflect;
  uniform vec3 uShadowTint;
  uniform bool uOrtho;
  ${LUMA_GLSL}
  ${VIEW_GLSL}

  void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    vec4 scene = texelFetch(tColor, px, 0);
    float depth = depthAt(px);
    vec3 col = scene.rgb;
    if (depth < 1.0) {
      float z = viewAt(vUv, depth).z;
      ivec2 last = textureSize(tLight, 0) - 1;
      vec2 f = gl_FragCoord.xy * 0.5 - 0.5; ivec2 base = ivec2(floor(f)); f = fract(f);
      vec4 light = vec4(0.0), mirror = vec4(0.0); float lit = 0.0, total = 0.0;
      for (int i = 0; i < 4; i++) {
        ivec2 o = ivec2(i & 1, i >> 1), q = clamp(base + o, ivec2(0), last);
        vec2 c = texelFetch(tContact, q, 0).rg, k = mix(1.0 - f, f, vec2(o));
        float w = (k.x * k.y + 0.02) * exp(-abs(c.g - z) * 2.5) + 1e-5;
        light += texelFetch(tLight, q, 0) * w; lit += c.r * w; total += w;
        #ifdef REFLECT
          mirror += texelFetch(tReflect, q, 0) * w;
        #endif
      }
      light /= total; lit /= total; mirror /= total;
      // Glowing surfaces light themselves; only reflected light is occluded.
      // Blended effects float in front of the depth buffer: leave them alone.
      float glow = max(smoothstep(0.7, 1.5, max(col.r, max(col.g, col.b))), clamp(scene.a * 1.5, 0.0, 1.0));
      float shade = mix(light.a * light.a * 0.35 + light.a * 0.65, 1.0, glow);
      vec3 tone = mix(uShadowTint, vec3(1.0), shade);
      col *= tone * mix(mix(0.42, 1.0, lit), 1.0, glow);
      // Albedo is unknown here, so estimate it from the lit colour's own hue.
      vec3 surface = mix(vec3(0.24), col / max(luma(col), 0.05) * 0.24, 0.4);
      col += light.rgb * surface * (1.0 - glow);
      #ifdef REFLECT
        col = col * (1.0 - mirror.a * 0.55) + mirror.rgb * mirror.a;
      #endif
    }
    outColor = vec4(col, scene.a);
  }
`;

export class ScreenSpacePass {
  constructor() {
    this._owned = [];
    const own = resource => { this._owned.push(resource); return resource; };
    const view = () => ({
      tDepth: null, uProjection: new THREE.Matrix4(), uProjectionInverse: new THREE.Matrix4(),
      uSize: new THREE.Vector2(1, 1), uFrame: 0,
    });
    this.traced = own(colorTarget({ count: 2, filter: THREE.NearestFilter }));
    this.clean = own(colorTarget({ count: 3, filter: THREE.NearestFilter }));
    // Contact visibility and depth need two channels, not four.
    for (const target of [this.traced, this.clean]) target.textures[1].format = THREE.RGFormat;
    this.reflected = own(colorTarget({ filter: THREE.NearestFilter }));
    this.trace = own(screenMaterial('ScreenSpaceTrace', TRACE_FRAG,
      { ...view(), tColor: null, uKeyDir: new THREE.Vector3(0, 1, 0), uPixelsPerUnit: 1, uOrtho: false },
      { defines: { AO_SAMPLES: 10, CONTACT_STEPS: 10 } }));
    this.denoise = own(screenMaterial('ScreenSpaceDenoise', DENOISE_FRAG, { tLight: null, tContact: null, tReflect: null }));
    this.reflect = own(screenMaterial('ScreenSpaceReflect', REFLECT_FRAG,
      { ...view(), tColor: null, uOrtho: false }, { defines: { SSR_STEPS: 24 } }));
    this.combine = own(screenMaterial('ScreenSpaceCombine', COMBINE_FRAG,
      { ...view(), tColor: null, tLight: null, tContact: null, tReflect: null, uShadowTint: new THREE.Color(0.05, 0.06, 0.10), uOrtho: false }));
    this.enabled = true;
    this.reflections = true;
  }

  applyQuality(q) {
    this.enabled = q.aoSamples > 0;
    this.reflections = q.ssrSteps > 0;
    const define = (material, defines) => { material.defines = defines; material.needsUpdate = true; };
    define(this.trace, { AO_SAMPLES: Math.max(1, q.aoSamples), CONTACT_STEPS: q.contactSteps || 1, ...(q.bounce && { BOUNCE: '' }) });
    define(this.reflect, { SSR_STEPS: Math.max(1, q.ssrSteps) });
    for (const material of [this.denoise, this.combine]) define(material, this.reflections ? { REFLECT: '' } : {});
  }

  setSize(width, height) {
    const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
    // Disabled effects keep a single texel instead of idle video memory.
    this.traced.setSize(this.enabled ? w : 1, this.enabled ? h : 1);
    this.clean.setSize(this.enabled ? w : 1, this.enabled ? h : 1);
    const mirror = this.enabled && this.reflections;
    this.reflected.setSize(mirror ? w : 1, mirror ? h : 1);
  }

  /** @param {{camera, scene, width, height, frame, keyDir}} ctx */
  render(renderer, ctx, target) {
    const { camera, scene } = ctx, ortho = !!camera.isOrthographicCamera;
    for (const material of [this.trace, this.reflect, this.combine]) {
      const u = material.uniforms;
      u.tDepth.value = scene.depthTexture; u.tColor.value = scene.texture;
      u.uProjection.value.copy(camera.projectionMatrix);
      u.uProjectionInverse.value.copy(camera.projectionMatrixInverse);
      u.uSize.value.set(ctx.width, ctx.height);
      u.uFrame.value = ctx.frame % 64;
      u.uOrtho.value = ortho;
    }
    this.trace.uniforms.uPixelsPerUnit.value = camera.projectionMatrix.elements[5] * ctx.height * 0.5;
    this.trace.uniforms.uKeyDir.value.copy(ctx.keyDir).transformDirection(camera.matrixWorldInverse);
    draw(renderer, this.trace, this.traced);
    this.denoise.uniforms.tLight.value = this.traced.textures[0];
    this.denoise.uniforms.tContact.value = this.traced.textures[1];
    this.denoise.uniforms.tReflect.value = this.reflected.texture;
    if (this.reflections) draw(renderer, this.reflect, this.reflected);
    draw(renderer, this.denoise, this.clean);
    const c = this.combine.uniforms;
    c.tLight.value = this.clean.textures[0]; c.tContact.value = this.clean.textures[1]; c.tReflect.value = this.clean.textures[2];
    draw(renderer, this.combine, target);
  }

  dispose() { runCleanups(this._owned.splice(0).map(resource => () => resource.dispose())); }
}
