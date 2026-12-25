/**
 * Condense Poly Haven HDRIs (CC0) into the small radiance maps the game ships.
 *
 *   node scripts/assets/build-hdri.mjs <in_1k.hdr> <out.hdr> [--mirror-ground] [--clamp=N]
 *
 * Box-filters to 512x256 in linear light, normalises mean luminance to 1 so
 * every sector preset can grade it by intensity alone, and clamps point lights
 * that would otherwise turn into PMREM fireflies. `--mirror-ground` replaces
 * the lower hemisphere with the reflected sky, for sectors with no ground.
 */
import fs from 'node:fs';

const [input, output, ...flags] = process.argv.slice(2);
if (!input || !output) throw Error('usage: build-hdri.mjs <in.hdr> <out.hdr> [--mirror-ground] [--clamp=N]');
const mirror = flags.includes('--mirror-ground');
const cap = Number(flags.find(f => f.startsWith('--clamp='))?.slice(8) ?? 40);
const W = 512, H = 256;

function readHdr(buf) {
  let p = 0;
  const line = () => { let s = ''; while (buf[p] !== 10) s += String.fromCharCode(buf[p++]); p++; return s; };
  if (!line().startsWith('#?')) throw Error('not a Radiance file');
  while (line() !== '') { /* header */ }
  const m = /^-Y (\d+) \+X (\d+)$/.exec(line());
  if (!m) throw Error('unsupported orientation');
  const h = +m[1], w = +m[2], out = new Float32Array(w * h * 3), row = new Uint8Array(w * 4);
  for (let y = 0; y < h; y++) {
    if (buf[p] !== 2 || buf[p + 1] !== 2) throw Error('expected RLE scanlines');
    p += 4;
    for (let c = 0; c < 4; c++) {
      for (let x = 0; x < w;) {
        let n = buf[p++];
        if (n > 128) { n -= 128; const v = buf[p++]; while (n--) row[c * w + x++] = v; }
        else while (n--) row[c * w + x++] = buf[p++];
      }
    }
    for (let x = 0; x < w; x++) {
      const e = row[3 * w + x], s = e ? 2 ** (e - 136) : 0;
      for (let c = 0; c < 3; c++) out[(y * w + x) * 3 + c] = row[c * w + x] * s;
    }
  }
  return { w, h, data: out };
}

function writeHdr({ w, h, data }) {
  const parts = [Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`)];
  const px = new Uint8Array(w * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3, m = Math.max(data[i], data[i + 1], data[i + 2]);
      if (m < 1e-32) { for (let c = 0; c < 4; c++) px[c * w + x] = 0; continue; }
      const e = Math.floor(Math.log2(m)) + 1, s = 256 / 2 ** e;
      for (let c = 0; c < 3; c++) px[c * w + x] = Math.min(255, data[i + c] * s);
      px[3 * w + x] = e + 128;
    }
    const out = [2, 2, w >> 8, w & 255];
    for (let c = 0; c < 4; c++) {
      const ch = px.subarray(c * w, (c + 1) * w);
      for (let x = 0; x < w;) {
        let run = 1; while (x + run < w && run < 127 && ch[x + run] === ch[x]) run++;
        if (run > 2) { out.push(128 + run, ch[x]); x += run; continue; }
        const start = x;
        while (x < w && x - start < 128 && !(x + 2 < w && ch[x] === ch[x + 1] && ch[x] === ch[x + 2])) x++;
        out.push(x - start, ...ch.subarray(start, x));
      }
    }
    parts.push(Buffer.from(out));
  }
  return Buffer.concat(parts);
}

const src = readHdr(fs.readFileSync(input)), dst = new Float32Array(W * H * 3);
const fx = src.w / W, fy = src.h / H;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
  const sy = mirror && y >= H / 2 ? H - 1 - y : y;
  let s = 0;
  for (let j = 0; j < fy; j++) for (let i = 0; i < fx; i++) s += src.data[((sy * fy + j) * src.w + x * fx + i) * 3 + c];
  dst[(y * W + x) * 3 + c] = s / (fx * fy);
}
const mean = () => {
  let sum = 0, weight = 0;
  for (let y = 0; y < H; y++) {
    const solid = Math.sin((y + 0.5) / H * Math.PI);
    for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; sum += solid * (0.2126 * dst[i] + 0.7152 * dst[i + 1] + 0.0722 * dst[i + 2]); weight += solid; }
  }
  return sum / weight;
};
for (let pass = 0; pass < 3; pass++) {
  const k = 1 / mean();
  for (let i = 0; i < dst.length; i += 3) {
    const peak = Math.max(dst[i], dst[i + 1], dst[i + 2]) * k, s = k * (peak > cap ? cap / peak : 1);
    dst[i] *= s; dst[i + 1] *= s; dst[i + 2] *= s;
  }
}
const file = writeHdr({ w: W, h: H, data: dst });
fs.writeFileSync(output, file);
console.log(output, `${W}x${H}`, `${(file.length / 1024).toFixed(0)} KiB`, 'mean', mean().toFixed(3));
