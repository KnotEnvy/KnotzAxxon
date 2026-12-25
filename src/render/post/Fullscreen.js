/** Shared plumbing for full-screen passes. */

import * as THREE from 'three';

const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const geometry = new THREE.BufferGeometry();
geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
const triangle = new THREE.Mesh(geometry);
triangle.frustumCulled = false;

const VERT = /* glsl */`
  out vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

export function screenMaterial(name, fragmentShader, uniforms, { defines = {}, blending = THREE.NoBlending } = {}) {
  return new THREE.ShaderMaterial({
    name, defines, blending, glslVersion: THREE.GLSL3, toneMapped: false,
    depthTest: false, depthWrite: false,
    vertexShader: VERT,
    fragmentShader: `precision highp float;\nprecision highp sampler2D;\nin vec2 vUv;\n${fragmentShader}`,
    uniforms: Object.fromEntries(Object.entries(uniforms).map(([key, value]) => [key, { value }])),
  });
}

/** Colour-only half-float target; these passes never need their own depth. */
export function colorTarget({ filter = THREE.LinearFilter, format = THREE.RGBAFormat, count = 1, type = THREE.HalfFloatType, depth = false } = {}) {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    type, format, count, minFilter: filter, magFilter: filter, depthBuffer: depth, stencilBuffer: false,
  });
  return target;
}

/** Draw one full-screen triangle. The caller owns renderer.autoClear. */
export function draw(renderer, material, target) {
  triangle.material = material;
  renderer.setRenderTarget(target);
  // Every texel is about to be replaced. Saying so spares tile-based phone GPUs
  // from loading the old contents first. Additive passes need theirs.
  if (target && material.blending === THREE.NoBlending) renderer.clear(true, false, false);
  renderer.render(triangle, camera);
}

/** Interleaved gradient noise: a dither whose error TAA and small blurs remove well. */
export const NOISE_GLSL = /* glsl */`
  float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
`;

export const LUMA_GLSL = /* glsl */`
  float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;
