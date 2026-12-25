/**
 * Scene-wide surface shading.
 *
 * Extends three's built-in physical shader and fog chunks once, so every lit
 * object goes through the same model: fortress slices, streamed props, Blender
 * models without UVs, instanced debris. Nothing has to opt in.
 *
 *   1. Micro-surface. A tiling detail map is projected on three object-space
 *      planes and perturbs the normal, roughness and albedo.
 *   2. Scene alpha as a side channel. Opaque surfaces write `-gloss / 4`, which
 *      tells the reflection pass what is shiny without a second render target.
 *      Blended effects then add positive alpha on top, so anything above zero
 *      marks bolts, glows and guide lines that have no depth or velocity.
 *   3. Atmosphere. Exponential aerial perspective, a haze layer that thickens
 *      below the deck, and light scattered toward the camera around the sun.
 */

import * as THREE from 'three';
import { detailTexture } from './Textures.js';

/**
 * Shared by reference with every material: three deep-clones uniform vectors
 * and textures but passes typed arrays through untouched.
 *
 *   [0] xyz direction to the sun   w  in-scatter strength
 *   [1] rgb sun colour             w  forward-scatter exponent
 *   [2] rgb haze colour            w  haze density at the haze ceiling
 *   [3] x   haze ceiling (world Y) y  scale height   z,w unused
 */
export const atmosphere = new Float32Array(16);

const FOG_PARS_VERTEX = /* glsl */`
#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogWorld;
#endif
`;

const FOG_VERTEX = /* glsl */`
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  // The view matrix is rigid, so its transpose undoes the rotation.
  vFogWorld = cameraPosition + mvPosition.xyz * mat3( viewMatrix );
#endif
`;

const FOG_PARS_FRAGMENT = /* glsl */`
#ifdef USE_FOG
  uniform vec3 fogColor;
  uniform vec4 uAtmos[4];
  varying float vFogDepth;
  varying vec3 vFogWorld;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif
`;

const FOG_FRAGMENT = /* glsl */`
#ifdef USE_FOG
  {
    #ifdef FOG_EXP2
      float aerial = fogDensity * fogDensity * vFogDepth * vFogDepth;
    #else
      float aerial = 4.0 * smoothstep( fogNear, fogFar, vFogDepth );
    #endif
    // Analytic integral of an exponential height layer along the view ray.
    vec2 heights = clamp( ( vec2( cameraPosition.y, vFogWorld.y ) - uAtmos[3].x ) / uAtmos[3].y, -5.0, 12.0 );
    vec2 layer = exp( - heights );
    float span = heights.x - heights.y;
    float meanLayer = abs( span ) > 0.01 ? ( layer.y - layer.x ) / span : layer.x;
    float haze = uAtmos[2].w * max( meanLayer, 0.0 ) * vFogDepth;

    vec3 ray = isOrthographic
      ? - vec3( viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2] )
      : normalize( vFogWorld - cameraPosition );
    float phase = pow( saturate( dot( ray, uAtmos[0].xyz ) * 0.5 + 0.5 ), uAtmos[1].w );
    vec3 scatter = mix( fogColor, uAtmos[2].rgb, haze / max( haze + aerial, 1e-5 ) )
      + uAtmos[1].rgb * phase * uAtmos[0].w;
    float fogFactor = 1.0 - exp( - aerial - haze );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, scatter, fogFactor );
    #ifdef OPAQUE
      gl_FragColor.a *= 1.0 - fogFactor;
    #endif
  }
#endif
`;

const SURFACE_VERTEX_PARS = /* glsl */`
varying vec3 vSurfacePos;
varying vec3 vSurfaceNrm;
`;

const SURFACE_VERTEX = /* glsl */`
vSurfacePos = position;
vSurfaceNrm = normal;
`;

const SURFACE_FRAGMENT_PARS = /* glsl */`
varying vec3 vSurfacePos;
varying vec3 vSurfaceNrm;
uniform sampler2D uDetailMap;
#ifndef USE_NORMALMAP_OBJECTSPACE
  uniform mat3 normalMatrix;
#endif
`;

/** Runs after normal, roughness and metalness are known, before lighting. */
const SURFACE_FRAGMENT = /* glsl */`
{
  vec3 w = pow( abs( vSurfaceNrm ) + 1e-4, vec3( 5.0 ) );
  w /= w.x + w.y + w.z;
  vec3 p = vSurfacePos * 0.27;
  // Most faces are axis-aligned and need one projection, not three. Gradients
  // are taken outside the branches, where they are well defined.
  vec3 gx = dFdx( p ), gy = dFdy( p );
  vec4 dx = vec4( 0.5 ), dy = dx, dz = dx;
  if ( w.x > 0.02 ) dx = textureGrad( uDetailMap, p.zy, gx.zy, gy.zy );
  if ( w.y > 0.02 ) dy = textureGrad( uDetailMap, p.xz, gx.xz, gy.xz );
  if ( w.z > 0.02 ) dz = textureGrad( uDetailMap, p.xy, gx.xy, gy.xy );
  vec4 detail = dx * w.x + dy * w.y + dz * w.z;
  // Tangent offsets re-expressed on their object-space axes.
  vec3 bump = vec3( 0.0, dx.y - 0.5, dx.x - 0.5 ) * w.x
            + vec3( dy.x - 0.5, 0.0, dy.y - 0.5 ) * w.y
            + vec3( dz.x - 0.5, dz.y - 0.5, 0.0 ) * w.z;
  normal = normalize( normal + normalMatrix * bump * 0.06 );

  // Broad wear: the same map read an order of magnitude larger, so panels,
  // lanes and whole deck sections differ in polish instead of only pixels.
  vec3 q = vSurfacePos * 0.021 + 0.37;
  float wear = texture2D( uDetailMap, abs( vSurfaceNrm.y ) > 0.6 ? q.xz : q.xy + q.z ).a;
  roughnessFactor = clamp( roughnessFactor * ( 0.86 + detail.b * 0.18 + ( wear - 0.5 ) * 0.55 ), 0.05, 1.0 );
  diffuseColor.rgb *= 0.84 + detail.a * 0.12 + wear * 0.20;
}
`;

const REFLECTIVITY_FRAGMENT = /* glsl */`
#ifdef OPAQUE
  // Grazing glints can exceed half-float range; infinity breaks later averages.
  gl_FragColor.rgb = min( gl_FragColor.rgb, vec3( 1000.0 ) );
  {
    float polish = 1.0 - material.roughness;
    float f0 = max( material.specularColorBlended.g, 0.04 );
    gl_FragColor.a = -0.25 * clamp( polish * sqrt( polish ) * ( 0.62 + 1.6 * f0 ), 0.0, 0.92 );
  }
#endif
`;

/** Insert `code` after an include; loud, because a silent miss loses the effect. */
function after(source, include, code) {
  const token = `#include <${include}>`;
  if (!source.includes(token)) throw new Error(`Surface shading: three no longer uses ${include}`);
  return source.replace(token, `${token}\n${code}`);
}

/** Reuse the roughness texel in place of `fetch` for materials marked PACKED_ORM. */
function packed(chunk, fetch) {
  const source = THREE.ShaderChunk[chunk];
  if (!source.includes(fetch)) throw new Error(`Surface shading: three changed ${chunk}`);
  return `#ifdef PACKED_ORM\n${source.replace(fetch, 'texelRoughness')}\n#else\n${source}\n#endif`;
}

let installed = false;

/** Patch three's shader library. Must run before the first material compiles. */
export function installSurfaceShading() {
  // The forge is disposed with the engine, so refresh the texture every time.
  const detail = detailTexture();
  // Uniform cloning would otherwise upload one copy per material.
  detail.clone = () => detail;
  for (const id of ['standard', 'physical']) THREE.ShaderLib[id].uniforms.uDetailMap = { value: detail };
  if (installed) return;
  installed = true;

  Object.assign(THREE.ShaderChunk, {
    fog_pars_vertex: FOG_PARS_VERTEX,
    fog_vertex: FOG_VERTEX,
    fog_pars_fragment: FOG_PARS_FRAGMENT,
    fog_fragment: FOG_FRAGMENT,
    // Forged sets pack occlusion, roughness and metalness: fetch once, use thrice.
    metalnessmap_fragment: packed('metalnessmap_fragment', 'texture2D( metalnessMap, vMetalnessMapUv )'),
    aomap_fragment: packed('aomap_fragment', 'texture2D( aoMap, vAoMapUv )'),
    opaque_fragment: THREE.ShaderChunk.opaque_fragment.replace('diffuseColor.a = 1.0;', 'diffuseColor.a = 0.0;'),
  });
  for (const shader of Object.values(THREE.ShaderLib)) {
    if (shader.uniforms?.fogColor) shader.uniforms.uAtmos = { value: atmosphere };
  }
  for (const id of ['standard', 'physical']) {
    const shader = THREE.ShaderLib[id];
    shader.vertexShader = after(after(shader.vertexShader, 'common', SURFACE_VERTEX_PARS), 'begin_vertex', SURFACE_VERTEX);
    shader.fragmentShader = after(after(after(shader.fragmentShader,
      'common', SURFACE_FRAGMENT_PARS), 'normal_fragment_maps', SURFACE_FRAGMENT), 'opaque_fragment', REFLECTIVITY_FRAGMENT);
  }
}
