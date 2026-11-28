import { deflateSync } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { join } from 'node:path';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  let at = SIGNATURE.length;
  let width = 0, height = 0, colourType = 0, palette = null, trns = null;
  const idat = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') { width = view.getUint32(at - 17); height = view.getUint32(at - 13); colourType = data[9]; }
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: height * (stride + 1) + 1 });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      if (ft === 0) samples[o + i] = raw[src + i];
      else if (ft === 1) samples[o + i] = raw[src + i] + a;
      else if (ft === 2) samples[o + i] = raw[src + i] + b;
      else if (ft === 3) samples[o + i] = raw[src + i] + ((a + b) >> 1);
      else samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height, rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s], rgba[d + 3] = samples[s + 1];
  } else if (colourType === 2) {
    let key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    let key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else { for (let i = 0; i < n; i++) { const a = i >= bpp ? cur[i - bpp] : 0; const b = prev === null ? 0 : prev[i]; const c = prev !== null && i >= bpp ? prev[i - bpp] : 0; out[i] = cur[i] - paeth(a, b, c); } }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

function filterAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) { filterRow(t, cur, prev, bpp, trial[t]); const s = signedSum(trial[t]); if (s < best) { best = s; type = t; } }
    raw.set(trial[type], y * (stride + 1) + 1);
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

function filterUniform(samples, width, height, bpp, ft) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = ft;
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRow(ft, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

function rgbaToSamples(rgba, w, h, colourType) {
  const n = w * h, stride = w * (colourType === 6 ? 4 : 3);
  const s = new Uint8Array(h * stride);
  if (colourType === 6) return rgba;
  for (let i = 0, j = 0; i < n; i++, j += 3) { s[j] = rgba[i * 4]; s[j + 1] = rgba[i * 4 + 1]; s[j + 2] = rgba[i * 4 + 2]; }
  return s;
}


function encodeRgba(rgba, w, h) {
  const n = w * h;
  const colorMap = new Map();
  let grey = true, allOpaque = true;
  for (let i = 0; i < n; i++) {
    const o = i * 4, r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) allOpaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    colorMap.set(key, colorMap.has(key) ? colorMap.get(key) + 1 : 1);
  }
  const candidates = [];
  const keyOf = (i) => (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
  const mkPal = (ordered) => {
    const lut = new Map(ordered.map((v, i) => [v, i]));
    const idx = new Uint8Array(n);
    for (let i = 0; i < n; i++) idx[i] = lut.get(keyOf(i));
    const alphaArr = new Uint8Array(ordered.length);
    for (let e = 0; e < ordered.length; e++) alphaArr[e] = ordered[e] & 0xff;
    return { samples: idx, bpp: 1, colourType: 3, palette: ordered.slice(), trns: alphaArr };
  };
  if (colorMap.size <= 256) {
    const entries = [...colorMap.keys()];
    candidates.push(mkPal(entries));
    candidates.push(mkPal([...colorMap.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0])));
    const lum = (k) => { const r = k >>> 24, g = (k >>> 16) & 0xff, b = (k >>> 8) & 0xff; return r * 77 + g * 150 + b * 29; };
    candidates.push(mkPal(entries.slice().sort((a, b) => lum(a) - lum(b))));
  }
  if (grey) candidates.push({ samples: array2ch(rgba, n), bpp: 2, colourType: 4, opaque: allOpaque, grey: true });
  if (grey && allOpaque) {
    const g = new Uint8Array(n);
    for (let i = 0; i < n; i++) g[i] = rgba[i * 4];
    candidates.push({ samples: g, bpp: 1, colourType: 0, opaque: true });
  }
  const ct = allOpaque ? 2 : 6;
  candidates.push({ samples: rgbaToSamples(rgba, w, h, ct), bpp: ct === 6 ? 4 : 3, colourType: ct, opaque: allOpaque });
  if (!allOpaque) {
    let trnsKey = -1, unique = true;
    const oset = new Set();
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const rgb = (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
      if (rgba[o + 3] === 255) { oset.add(rgb); continue; }
      if (trnsKey === -1) trnsKey = rgb; else if (trnsKey !== rgb) { unique = false; break; }
    }
    if (unique && trnsKey !== -1 && !oset.has(trnsKey)) candidates.push({ samples: rgbaToSamples(rgba, w, h, 2), bpp: 3, colourType: 2, trnsKey });
  }

  let best = null;
  for (const cand of candidates) {
    const raws = [];
    for (let ft = 0; ft <= 4; ft++) raws.push(filterUniform(cand.samples, w, h, cand.bpp, ft));
    raws.push(filterAdaptive(cand.samples, w, h, cand.bpp));
    const deflated = pickDeflate(raws);
    const chunks = [['IHDR', ihdrOf(w, h, cand.colourType)]];
    if (cand.palette !== undefined) {
      const plte = new Uint8Array(cand.palette.length * 3);
      for (let e = 0; e < cand.palette.length; e++) { const v = cand.palette[e]; plte[e * 3] = v >>> 24; plte[e * 3 + 1] = (v >>> 16) & 0xff; plte[e * 3 + 2] = (v >>> 8) & 0xff; }
      chunks.push(['PLTE', plte]);
      if (cand.trns.some((a) => a !== 255)) chunks.push(['tRNS', cand.trns]);
    }
    if (cand.trnsKey !== undefined && cand.trnsKey !== -1) {
      const t = new Uint8Array(6);
      t[1] = cand.trnsKey >>> 16; t[3] = (cand.trnsKey >>> 8) & 0xff; t[5] = cand.trnsKey & 0xff;
      chunks.push(['tRNS', t]);
    }
    chunks.push(['IDAT', deflated], ['IEND', new Uint8Array(0)]);
    const png = pngOf(chunks);
    if (best === null || png.length < best.length) best = png;
  }
  return best;
}

function array2ch(rgba, n) { const s = new Uint8Array(n * 2); for (let i = 0; i < n; i++) { s[i * 2] = rgba[i * 4]; s[i * 2 + 1] = rgba[i * 4 + 3]; } return s; }

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = encodeRgba(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), Buffer.from(out));
}

function pickDeflate(raws) {
  let best = null;
  const sizes = new Float64Array(raws.length);
  for (let i = 0; i < raws.length; i++) {
    const d = deflateSync(raws[i], { level: 9, strategy: 0 });
    sizes[i] = d.length;
    if (best === null || d.length < best.length) best = d;
  }
  const order = Array.from({ length: raws.length }, (_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  const top = Math.min(2, order.length);
  for (let k = 0; k < top; k++) {
    const i = order[k];
    for (const strat of [1, 4]) {
      const d = deflateSync(raws[i], { level: 9, strategy: strat });
      if (d.length < best.length) best = d;
    }
  }
  return best;
}
