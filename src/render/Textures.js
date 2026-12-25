/**
 * Procedural texture forge.
 *
 * Every surface here is generated at boot. Structural sets are computed as
 * float height fields and shipped to the GPU as albedo, normal and packed
 * occlusion/roughness/metalness maps; liveries and sprites are painted into 2D
 * canvases.
 */

import * as THREE from 'three';
import { runCleanups } from '../core/Lifetime.js';
import { Rng, clamp01, lerp, smoothstep } from '../core/Utils.js';

const cache = new Map();
let samplingAnisotropy = null;

/** Mutate sampling in place: image data and shared texture identity stay live. */
export function setTextureAnisotropy(texture, aniso) {
  if (!texture?.isTexture || texture.isRenderTargetTexture) return;
  const value = Number.isFinite(aniso) ? Math.max(1, Math.floor(aniso)) : 1;
  if (texture.anisotropy === value) return;
  texture.anisotropy = value;
  texture.needsUpdate = true;
}

function sampleCached(value) {
  if (samplingAnisotropy === null) return;
  if (value?.isTexture) setTextureAnisotropy(value, samplingAnisotropy);
  else if (value && typeof value === 'object') {
    for (const texture of Object.values(value)) setTextureAnisotropy(texture, samplingAnisotropy);
  }
}

/** Applies to warm cache hits and to textures forged later in this lifetime. */
export function setAnisotropy(aniso) {
  samplingAnisotropy = Number.isFinite(aniso) ? Math.max(1, Math.floor(aniso)) : 1;
  for (const value of cache.values()) sampleCached(value);
}

/** Memoise by key so quality changes don't re-forge everything. */
function once(key, build) {
  if (!cache.has(key)) cache.set(key, build());
  const value = cache.get(key);
  sampleCached(value);
  return value;
}

export function disposeTextures() {
  const textures = new Set();
  for (const v of cache.values()) {
    if (v?.isTexture) textures.add(v);
    else if (v && typeof v === 'object') for (const t of Object.values(v)) if (t?.isTexture) textures.add(t);
  }
  cache.clear();
  samplingAnisotropy = null;
  runCleanups([...textures].map(texture => () => texture.dispose()));
}

/* ------------------------------------------------------------------ */
/* Canvas plumbing                                                     */
/* ------------------------------------------------------------------ */

function canvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  return { c, ctx };
}

function finish(c, { srgb = false, repeat = 1, aniso = 8 } = {}) {
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = aniso;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Fill with soft value-noise blobs — cheap and good enough for grime. */
function noiseFill(ctx, size, rng, { octaves = 4, alpha = 0.5, dark = true } = {}) {
  ctx.save();
  for (let o = 0; o < octaves; o++) {
    const cell = size / (4 << o);
    const a = (alpha / (o + 1)) * 0.9;
    for (let y = 0; y < size; y += cell) {
      for (let x = 0; x < size; x += cell) {
        const v = rng.next();
        const g = dark ? Math.floor(v * 90) : Math.floor(140 + v * 115);
        ctx.fillStyle = `rgba(${g},${g},${g},${a * v})`;
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
  ctx.restore();
}

/** Streaky vertical wear, the thing that makes metal read as used. */
function streaks(ctx, size, rng, count, color, maxAlpha) {
  for (let i = 0; i < count; i++) {
    const x = rng.next() * size;
    const w = rng.range(0.5, 3.5);
    const y0 = rng.next() * size;
    const h = rng.range(size * 0.08, size * 0.5);
    const g = ctx.createLinearGradient(0, y0, 0, y0 + h);
    g.addColorStop(0, `rgba(${color},0)`);
    g.addColorStop(0.25, `rgba(${color},${maxAlpha * rng.range(0.4, 1)})`);
    g.addColorStop(1, `rgba(${color},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(x, y0, w, h);
  }
}

/* ------------------------------------------------------------------ */
/* Measured-style PBR forge                                            */
/* ------------------------------------------------------------------ */

let forgeSize = 1024;

/** Edge length for the large structural sets. Applies to sets forged later. */
export function setForgeSize(size) { forgeSize = size; }

function dataTexture(data, size, srgb = false) {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Tiling fractal value noise in 0..1, centred on 0.5. */
function tileNoise(size, freq, seed, octaves = 4, gain = 0.5) {
  const out = new Float32Array(size * size), rng = new Rng(seed);
  let amp = 1, total = 0;
  for (let o = 0; o < octaves && freq <= size / 2; o++, freq *= 2, amp *= gain) {
    const lattice = new Float32Array(freq * freq);
    for (let i = 0; i < lattice.length; i++) lattice[i] = rng.next();
    // One row of interpolation weights serves both axes.
    const lo = new Int32Array(size), hi = new Int32Array(size), t = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      const p = i * freq / size;
      lo[i] = p | 0; hi[i] = (lo[i] + 1) % freq; t[i] = smoothstep(p - lo[i]);
    }
    for (let y = 0; y < size; y++) {
      const a = lo[y] * freq, b = hi[y] * freq, ty = t[y];
      for (let x = 0; x < size; x++) {
        const l = lo[x], h = hi[x], tx = t[x];
        const top = lattice[a + l] + (lattice[a + h] - lattice[a + l]) * tx;
        const bot = lattice[b + l] + (lattice[b + h] - lattice[b + l]) * tx;
        out[y * size + x] += (top + (bot - top) * ty) * amp;
      }
    }
    total += amp;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

/** Tangent-space normals straight from the float height field: no 8-bit terracing. */
function normalsFromHeight(height, size, strength) {
  const d = new Uint8Array(size * size * 4), m = size - 1, k = strength * size / 512;
  for (let y = 0; y < size; y++) {
    const up = ((y - 1) & m) * size, row = y * size, down = ((y + 1) & m) * size;
    for (let x = 0; x < size; x++) {
      const l = (x - 1) & m, r = (x + 1) & m;
      const nx = (height[row + l] - height[row + r]) * k, ny = (height[up + x] - height[down + x]) * k;
      const inv = 127.5 / Math.sqrt(nx * nx + ny * ny + 1), i = (row + x) * 4;
      d[i] = nx * inv + 127.5; d[i + 1] = ny * inv + 127.5; d[i + 2] = inv + 127.5; d[i + 3] = 255;
    }
  }
  return dataTexture(d, size);
}

/** Split a square into panels on an integer grid, biased toward long plates. */
function panelLayout(rng, cells, minCells, split) {
  const out = [], stack = [[0, 0, cells, cells]];
  while (stack.length) {
    const [x, y, w, h] = stack.pop();
    const canX = w >= minCells * 2, canY = h >= minCells * 2;
    const large = w * h > cells * cells / 5;
    if ((canX || canY) && (large || rng.bool(split))) {
      const alongX = canX && (!canY || (w === h ? rng.bool(0.5) : w > h));
      const cut = rng.int(minCells, (alongX ? w : h) - minCells);
      if (alongX) stack.push([x, y, cut, h], [x + cut, y, w - cut, h]);
      else stack.push([x, y, w, cut], [x, y + cut, w, h - cut]);
    } else out.push([x, y, w, h]);
  }
  return out;
}

/**
 * Riveted armour plate as a full metal/rough set.
 *
 * Paint is dielectric; along worn edges it is chipped through to bare metal,
 * which flips metalness, brightens albedo and lowers roughness together.
 * Cavities collect grime: darker, rougher and occluded.
 *
 * @returns {{map, normalMap, ormMap}} ORM packs occlusion, roughness, metalness
 */
function forgePlate(size, seed, { tint, cells = 12, minCells = 2, wear = 0.5, rough = [0.38, 0.62], streak = 0, relief = 5, vents = 0, split = 0.34, dirt = 1 }) {
  const rng = new Rng(seed), n = size * size, px = size / 1024;
  const broad = tileNoise(size, 4, seed + 1, 5), fine = tileNoise(size, 48, seed + 2, 3), grain = tileNoise(size, 256, seed + 3, 2);
  const height = new Float32Array(n), cavity = new Float32Array(n), edge = new Float32Array(n);
  const tone = new Float32Array(n).fill(1), polish = new Float32Array(n);
  const step = size / cells, groove = 2.4 * px, bevel = 7 * px;

  for (const [cx, cy, cw, ch] of panelLayout(rng, cells, minCells, split)) {
    const x0 = Math.round(cx * step), y0 = Math.round(cy * step), x1 = Math.round((cx + cw) * step), y1 = Math.round((cy + ch) * step);
    const w = x1 - x0, h = y1 - y0, lift = rng.range(0, 0.35), shade = rng.range(0.90, 1.08), gloss = rng.next();
    const kind = rng.next(), chamfer = rng.bool(0.4) ? rng.range(14, 34) * px : 0;
    const vent = kind < vents && w > 110 * px && h > 90 * px, hatch = !vent && kind < 0.34, ribbed = !vent && !hatch && kind < 0.44;
    const inset = 26 * px, boltR = 4.6 * px, boltAt = 17 * px, pitch = 74 * px;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = y * size + x, dx = Math.min(x - x0, x1 - 1 - x), dy = Math.min(y - y0, y1 - 1 - y);
      let d = Math.min(dx, dy);
      if (chamfer) d = Math.min(d, (dx + dy - chamfer) * 0.7071);
      const lip = smoothstep((d - groove * 0.5) / groove), slope = smoothstep((d - groove) / bevel);
      let z = lip * 0.6 + slope * (0.5 + lift);
      cavity[i] = 1 - smoothstep(d / (groove * 3.2));
      edge[i] = lip * (1 - smoothstep((d - groove * 1.6) / (bevel * 1.7)));
      tone[i] = shade; polish[i] = gloss;

      if (hatch) {
        const e = d - inset, seam = 1 - smoothstep(Math.abs(e) / (2.4 * px));
        z -= seam * 0.45; cavity[i] = Math.max(cavity[i], seam * 0.8);
        if (e > 0) z += smoothstep(e / (6 * px)) * 0.18;
      } else if (vent && d > inset) {
        const s = ((y - y0) / (15 * px)) % 1, open = smoothstep((d - inset) / (4 * px));
        z += open * (s - 1) * 0.95; cavity[i] = Math.max(cavity[i], open * (1 - s) * 0.95);
      } else if (ribbed && d > inset) {
        const s = Math.abs((((w > h ? x - x0 : y - y0) / (30 * px)) % 1) - 0.5) * 2;
        z += smoothstep((s - 0.35) / 0.25) * 0.3 * smoothstep((d - inset) / (5 * px));
      }
      // Fasteners along every plate edge, evenly spaced and inset.
      const along = dx < dy ? y - y0 : x - x0, length = dx < dy ? h : w, count = Math.max(1, Math.round((length - boltAt * 2) / pitch));
      const gap = (length - boltAt * 2) / count, nearest = boltAt + clampIndex((along - boltAt) / gap, count) * gap;
      const r = Math.hypot(Math.min(dx, dy) - boltAt, along - nearest);
      if (!chamfer && r < boltR * 2) {
        const head = 1 - smoothstep((r - boltR * 0.75) / (boltR * 0.4));
        z += head * 0.42;
        const ring = 1 - smoothstep(Math.abs(r - boltR * 1.35) / (boltR * 0.5));
        cavity[i] = Math.max(cavity[i], ring * 0.7); edge[i] = Math.max(edge[i], head * 0.55);
      }
      height[i] = z;
    }
  }

  // Runs of grime below seams, drawn down V so they fall on upright faces.
  const runs = new Float32Array(n);
  for (let k = 0; k < streak; k++) {
    const x = rng.int(0, size - 1), y = rng.int(0, size - 1), len = rng.range(70, 330) * px, half = rng.range(2, 11) * px, a = rng.range(0.2, 0.75);
    for (let j = 0; j < len; j++) for (let q = -Math.ceil(half); q <= half; q++) {
      const i = ((y - j + size) & (size - 1)) * size + ((x + q + size) & (size - 1));
      runs[i] = Math.max(runs[i], a * (1 - j / len) * (1 - Math.abs(q) / half) * (0.4 + fine[i] * 0.9));
    }
  }

  const albedo = new Uint8Array(n * 4), orm = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const g = broad[i], f = fine[i], s = grain[i];
    const chip = wear * smoothstep((edge[i] * 0.75 + (f - 0.5) * 1.7 + (g - 0.5) * 1.5 - 0.42) / 0.16);
    const scuff = wear * smoothstep((f + (g - 0.5) * 1.2 - 0.80) / 0.12) * 0.3;
    const bare = Math.min(1, chip + scuff), grime = clamp01(cavity[i] * 0.85 + runs[i] + smoothstep((g - 0.55) / 0.3) * 0.2);
    const paint = tone[i] * (0.88 + g * 0.24) * (0.94 + s * 0.12) * (1 - grime * 0.55 * dirt);
    const j = i * 4;
    for (let c = 0; c < 3; c++) {
      const metal = [0.52, 0.54, 0.57][c] * (0.88 + s * 0.2), rust = [0.24, 0.17, 0.12][c];
      let v = tint[c] * paint;
      v += (rust - v) * runs[i] * 0.3;
      albedo[j + c] = clamp01(v + (metal - v) * bare) * 255;
    }
    const base = lerp(rough[0], rough[1], polish[i] * 0.4 + g * 0.6);
    orm[j] = (1 - cavity[i] * 0.72 * dirt) * 255;
    orm[j + 1] = clamp01(base + (s - 0.5) * 0.07 + grime * 0.32 * dirt - bare * 0.14) * 255;
    orm[j + 2] = bare * (1 - grime * 0.6) * 255;
    albedo[j + 3] = orm[j + 3] = 255;
    height[i] += (f - 0.5) * 0.09 + (s - 0.5) * 0.035 - bare * 0.05;
  }
  return { map: dataTexture(albedo, size, true), normalMap: normalsFromHeight(height, size, relief), ormMap: dataTexture(orm, size) };
}

const clampIndex = (v, max) => Math.max(0, Math.min(max, Math.round(v)));

/* ------------------------------------------------------------------ */
/* Public texture sets                                                 */
/* ------------------------------------------------------------------ */

/** Painted fortress armour: large upright plates, grime runs, chipped edges. */
export function hullSet(tint = [0.37, 0.42, 0.50]) {
  return once(`hull:${tint.join()}`, () => forgePlate(forgeSize, 0xa5f3, { tint, cells: 6, minCells: 1, wear: 0.5, streak: 44, rough: [0.50, 0.70], relief: 3.4, vents: 0.08 }));
}

/** Flight deck: tighter plating, polished by traffic, so it carries reflections. */
export function deckSet() {
  return once('deck', () => forgePlate(forgeSize, 0x77c1, { tint: [0.19, 0.225, 0.28], cells: 4, minCells: 2, wear: 0.16, rough: [0.22, 0.36], relief: 1.15, split: 0.16, dirt: 0.32 }));
}

/** Open catwalk grating with worn bar tops. */
export function gratingSet() {
  return once('grate', () => {
    const size = 256, n = size * size, noise = tileNoise(size, 8, 0x4242, 4);
    const height = new Float32Array(n), albedo = new Uint8Array(n * 4), orm = new Uint8Array(n * 4);
    const bar = (v, count, duty) => { const f = Math.abs((v * count / size) % 1 - 0.5) * 2; return 1 - smoothstep((f - duty) / 0.16); };
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x, j = i * 4, h = Math.max(bar(x, 16, 0.5), bar(y, 8, 0.32) * 0.82), g = noise[i];
      height[i] = h + g * 0.1;
      const worn = h * smoothstep((g - 0.35) / 0.4) * 0.5, v = 0.045 + h * (0.26 + g * 0.16) + worn * 0.16;
      albedo[j] = v * 0.95 * 255; albedo[j + 1] = v * 255; albedo[j + 2] = v * 1.06 * 255;
      orm[j] = (0.25 + h * 0.75) * 255; orm[j + 1] = (0.78 - worn * 0.42) * 255; orm[j + 2] = h * 235;
      albedo[j + 3] = orm[j + 3] = 255;
    }
    return { map: dataTexture(albedo, size, true), normalMap: normalsFromHeight(height, size, 4), ormMap: dataTexture(orm, size) };
  });
}

/** Cratered regolith; vertex colour supplies the hue. */
export function rockSet() {
  return once('rock', () => {
    const size = 512, n = size * size, m = size - 1, rng = new Rng(0x70c4);
    const height = tileNoise(size, 5, 0x51, 7, 0.55), dust = tileNoise(size, 9, 0x52, 4);
    for (let i = 0; i < n; i++) height[i] *= 1.5;
    for (let k = 0; k < 90; k++) {
      const cx = rng.int(0, m), cy = rng.int(0, m), r = 4 + 40 * rng.next() ** 3, depth = 0.1 + r * 0.011, R = Math.ceil(r * 1.5);
      for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) {
        const d = Math.hypot(x, y) / r;
        if (d < 1.5) height[((cy + y) & m) * size + ((cx + x) & m)] += d < 1 ? (d * d - 0.75) * depth : 0.25 * depth * (1 - (d - 1) * 2);
      }
    }
    const albedo = new Uint8Array(n * 4), orm = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const v = clamp01(0.42 + height[i] * 0.34 + (dust[i] - 0.5) * 0.3), j = i * 4;
      albedo[j] = v * 255; albedo[j + 1] = v * 0.97 * 255; albedo[j + 2] = v * 0.93 * 255;
      orm[j] = clamp01(0.35 + height[i] * 0.75) * 255; orm[j + 1] = clamp01(0.98 - dust[i] * 0.3) * 255; orm[j + 2] = 0;
      albedo[j + 3] = orm[j + 3] = 255;
    }
    return { map: dataTexture(albedo, size, true), normalMap: normalsFromHeight(height, size, 6), ormMap: dataTexture(orm, size) };
  });
}

/**
 * Shared micro-surface for every lit material, projected without UVs.
 * RG normal, B roughness variation, A height for cavity and broad wear.
 */
export function detailTexture() {
  return once('detail', () => {
    const size = 512, n = size * size, m = size - 1, rng = new Rng(0xd37a);
    const height = tileNoise(size, 6, 0x91, 7, 0.62), stain = tileNoise(size, 5, 0x92, 5, 0.6), macro = tileNoise(size, 4, 0x93, 5, 0.55);
    // Hairline scratches in every direction: what makes bare metal read as handled.
    for (let k = 0; k < 170; k++) {
      let x = rng.next() * size, y = rng.next() * size, a = rng.next() * Math.PI * 2;
      const len = rng.range(20, 210), deep = rng.range(0.03, 0.13), bend = rng.range(-0.004, 0.004);
      for (let j = 0; j < len; j++, x += Math.cos(a), y += Math.sin(a), a += bend) height[(y & m) * size + (x & m)] -= deep;
    }
    const map = normalsFromHeight(height, size, 3.2), d = map.image.data;
    for (let i = 0; i < n; i++) {
      d[i * 4 + 2] = clamp01(0.5 + (stain[i] - 0.5) * 2.4) * 255;
      d[i * 4 + 3] = clamp01(0.5 + (macro[i] - 0.5) * 2.6) * 255;
    }
    return map;
  });
}

/**
 * Fuel drum livery: safety yellow with white bands and a black FUEL stencil,
 * wrapped twice around a cylinder so it reads from any side.
 */
export function fuelDrumTexture(aniso = 4) {
  return once(`fuel:${aniso}`, () => {
    const w = 512, h = 256;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#e6b21e';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#f2efe6';
    for (const y of [18, h - 46]) ctx.fillRect(0, y, w, 28);
    ctx.fillStyle = '#1a1612';
    for (const y of [10, h - 18]) ctx.fillRect(0, y, w, 8);
    ctx.font = 'bold 92px Consolas, "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const x of [w * 0.25, w * 0.75]) ctx.fillText('FUEL', x, h * 0.5);
    // chevrons under the stencil and weathering on top
    ctx.fillStyle = '#1a1612';
    for (let x = 12; x < w; x += 44) {
      ctx.beginPath(); ctx.moveTo(x, h * 0.7); ctx.lineTo(x + 16, h * 0.7); ctx.lineTo(x + 26, h * 0.76); ctx.lineTo(x + 10, h * 0.76); ctx.fill();
    }
    const rng = new Rng(0xf0e1);
    streaks(ctx, w, rng, 22, '60,40,20', 0.35);
    return finish(c, { srgb: true, aniso });
  });
}

/** Diagonal hazard chevrons for barrier faces. */
export function hazardTexture(aniso = 8, color = '#ffb43a') {
  return once(`hazard:${color}:${aniso}`, () => {
    const size = 256;
    const { c, ctx } = canvas(size);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, size, size);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = size / 9;
    ctx.beginPath();
    for (let i = -size; i < size * 2; i += size / 4.5) {
      ctx.moveTo(i, 0);
      ctx.lineTo(i + size, size);
    }
    ctx.stroke();
    ctx.restore();
    const rng = new Rng(0x5150);
    ctx.globalAlpha = 0.35;
    noiseFill(ctx, size, rng, { octaves: 2, alpha: 0.4 });
    ctx.globalAlpha = 1;
    return finish(c, { srgb: true, aniso });
  });
}

/* ------------------------------------------------------------------ */
/* Sprites                                                             */
/* ------------------------------------------------------------------ */

/** Soft radial glow — the workhorse particle sprite. */
export function glowSprite(size = 128, falloff = 2.2) {
  return once(`glow:${size}:${falloff}`, () => {
    const { c, ctx } = canvas(size);
    const img = ctx.createImageData(size, size);
    const d = img.data;
    const half = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const dy = (y - half) / half;
        const r = Math.hypot(dx, dy);
        const a = Math.pow(clamp01(1 - r), falloff);
        const i = (y * size + x) * 4;
        d[i] = d[i + 1] = d[i + 2] = 255;
        d[i + 3] = a * 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  });
}

/** Soft overlapping lobes give steam and wreck smoke a billowing silhouette. */
export function smokeSprite(size = 128) {
  return once(`smoke:${size}`, () => {
    const { c, ctx } = canvas(size), img = ctx.createImageData(size, size);
    const rng = new Rng(0x5a0ce);
    const lobes = Array.from({ length: 12 }, () => [rng.range(-0.48,0.48), rng.range(-0.48,0.48), rng.range(0.18,0.4)]);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const px = (x+0.5)/size*2-1, py = (y+0.5)/size*2-1;
      let density = 0;
      for (const [cx,cy,r] of lobes) density += Math.exp(-((px-cx)**2+(py-cy)**2)/(r*r)*2)*0.36;
      const edge = 1-smoothstep((Math.hypot(px,py)-0.72)/0.26);
      const i = (y*size+x)*4;
      img.data[i] = img.data[i+1] = img.data[i+2] = 255;
      img.data[i+3] = clamp01(density)*edge*210;
    }
    ctx.putImageData(img,0,0);
    return new THREE.CanvasTexture(c);
  });
}

/** Ring gradient used for shockwaves. */
export function ringSprite(size = 256) {
  return once(`ring:${size}`, () => {
    const { c, ctx } = canvas(size);
    const half = size / 2;
    // A thin, soft-shouldered band. Thickness here is the single biggest
    // factor in whether a shockwave reads as an edge or as a smoke ring.
    const g = ctx.createRadialGradient(half, half, 0, half, half, half);
    g.addColorStop(0.00, 'rgba(255,255,255,0)');
    g.addColorStop(0.80, 'rgba(255,255,255,0)');
    g.addColorStop(0.90, 'rgba(255,255,255,0.85)');
    g.addColorStop(0.955, 'rgba(255,255,255,0.28)');
    g.addColorStop(1.00, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  });
}

/** Soft elliptical blob for the ship's ground shadow. */
export function blobShadowSprite(size = 256) {
  return once(`blob:${size}`, () => {
    const { c, ctx } = canvas(size);
    const half = size / 2;
    ctx.save();
    ctx.translate(half, half);
    ctx.scale(1, 0.62);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, half);
    g.addColorStop(0, 'rgba(0,0,0,0.85)');
    g.addColorStop(0.45, 'rgba(0,0,0,0.5)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, half, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    const t = new THREE.CanvasTexture(c);
    t.needsUpdate = true;
    return t;
  });
}
