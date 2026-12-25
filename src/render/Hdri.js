/**
 * Measured radiance maps for image-based lighting.
 *
 * Loaded once during boot. A missing or unreadable file is not fatal: the sky
 * bake falls back to its procedural palette and the game stays playable.
 */

import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';

const FILES = { city: 'city-night.hdr', space: 'milky-way.hdr' };
const maps = new Map();

export async function loadHdris(base = './') {
  const loader = new HDRLoader();
  await Promise.all(Object.entries(FILES).map(async ([name, file]) => {
    try {
      const texture = await loader.loadAsync(`${base}hdri/${file}`);
      texture.wrapS = THREE.RepeatWrapping;
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.generateMipmaps = false;
      maps.get(name)?.dispose();
      maps.set(name, texture);
    } catch (error) {
      console.warn(`HDRI ${file} unavailable; using the procedural sky for lighting.`, error);
    }
  }));
}

export const hdri = name => maps.get(name) ?? null;

export function disposeHdris() {
  for (const texture of maps.values()) texture.dispose();
  maps.clear();
}
