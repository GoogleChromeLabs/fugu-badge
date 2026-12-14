/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 4-color EPAPER4 palette, Atkinson dithering, Espruino 2-bit image packing,
 * static 29x29 QR bitmask, Fugu pufferfish SVG artwork, and Reef Stickers.
 */

export const EPAPER4 = Object.freeze([
  Object.freeze([0, 0, 0]),       // 0: Black
  Object.freeze([255, 255, 255]), // 1: White
  Object.freeze([255, 204, 51]),  // 2: Yellow (#FFCC33)
  Object.freeze([219, 55, 39]),   // 3: Red (#DB3727)
]);

export const EINK_PREVIEW_TUNING_KEY = "fugu_eink_preview_tuning_v1";

export const DEFAULT_EINK_PREVIEW_PALETTE = Object.freeze({
  enabled: true,
  black: "#000000",
  white: "#e5e3d8",
  yellow: "#d2b532",
  red: "#7f180e",
  contrast: 1.0,
  warmth: 0,
});

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function parseHexRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

export function normalizeEinkPreviewPalette(cfg) {
  const src = cfg && typeof cfg === "object" ? cfg : {};
  const enabled = src.enabled === undefined ? DEFAULT_EINK_PREVIEW_PALETTE.enabled : Boolean(src.enabled);
  const black =
    typeof src.black === "string" && HEX_COLOR_RE.test(src.black)
      ? src.black.toLowerCase()
      : DEFAULT_EINK_PREVIEW_PALETTE.black;
  const white =
    typeof src.white === "string" && HEX_COLOR_RE.test(src.white)
      ? src.white.toLowerCase()
      : DEFAULT_EINK_PREVIEW_PALETTE.white;
  const yellow =
    typeof src.yellow === "string" && HEX_COLOR_RE.test(src.yellow)
      ? src.yellow.toLowerCase()
      : DEFAULT_EINK_PREVIEW_PALETTE.yellow;
  const red =
    typeof src.red === "string" && HEX_COLOR_RE.test(src.red)
      ? src.red.toLowerCase()
      : DEFAULT_EINK_PREVIEW_PALETTE.red;
  const rawContrast = Number(src.contrast);
  const contrast = Number.isFinite(rawContrast)
    ? Math.max(0.5, Math.min(1.8, rawContrast))
    : DEFAULT_EINK_PREVIEW_PALETTE.contrast;
  const rawWarmth = Number(src.warmth);
  const warmth = Number.isFinite(rawWarmth)
    ? Math.max(-40, Math.min(40, rawWarmth))
    : DEFAULT_EINK_PREVIEW_PALETTE.warmth;

  let rgb;
  if (!enabled) {
    rgb = EPAPER4.map((c) => [c[0], c[1], c[2]]);
  } else {
    rgb = [black, white, yellow, red].map((hex) => {
      const base = parseHexRgb(hex);
      const r = (base[0] - 128) * contrast + 128 + warmth;
      const g = (base[1] - 128) * contrast + 128 + warmth * 0.25;
      const b = (base[2] - 128) * contrast + 128 - warmth;
      return [
        Math.round(clamp255(r)),
        Math.round(clamp255(g)),
        Math.round(clamp255(b)),
      ];
    });
  }

  return { enabled, black, white, yellow, red, contrast, warmth, rgb };
}

export function loadEinkPreviewTuning(storage = typeof globalThis !== "undefined" ? globalThis.localStorage : null) {
  try {
    if (!storage || typeof storage.getItem !== "function") {
      return normalizeEinkPreviewPalette(null);
    }
    const raw = storage.getItem(EINK_PREVIEW_TUNING_KEY);
    if (!raw) return normalizeEinkPreviewPalette(null);
    return normalizeEinkPreviewPalette(JSON.parse(raw));
  } catch {
    return normalizeEinkPreviewPalette(null);
  }
}

export function saveEinkPreviewTuning(cfg, storage = typeof globalThis !== "undefined" ? globalThis.localStorage : null) {
  const norm = normalizeEinkPreviewPalette(cfg);
  try {
    if (storage && typeof storage.setItem === "function") {
      storage.setItem(
        EINK_PREVIEW_TUNING_KEY,
        JSON.stringify({
          enabled: norm.enabled,
          black: norm.black,
          white: norm.white,
          yellow: norm.yellow,
          red: norm.red,
          contrast: norm.contrast,
          warmth: norm.warmth,
        })
      );
    }
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return norm;
}

export function renderIndicesToRgba(indices, width, height, paletteCfg = null) {
  const w = width | 0;
  const h = height | 0;
  const pixelCount = w * h;
  if (w <= 0 || h <= 0) {
    throw new RangeError(`Invalid dimensions ${width}x${height}`);
  }
  if (!indices || indices.length < pixelCount) {
    throw new RangeError(`Expected at least ${pixelCount} indices, got ${indices ? indices.length : 0}`);
  }
  const { rgb } = normalizeEinkPreviewPalette(paletteCfg);
  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0, off = 0; i < pixelCount; i++, off += 4) {
    const col = rgb[indices[i] & 3];
    out[off] = col[0];
    out[off + 1] = col[1];
    out[off + 2] = col[2];
    out[off + 3] = 255;
  }
  return out;
}

function buildGaussianKernel(radius) {
  if (radius <= 0) return [1];
  let row = [1];
  const n = radius * 2;
  for (let step = 0; step < n; step++) {
    const next = new Array(row.length + 1);
    next[0] = 1;
    next[row.length] = 1;
    for (let i = 1; i < row.length; i++) {
      next[i] = row[i - 1] + row[i];
    }
    row = next;
  }
  return row;
}

function runSeparableBinomialPass(src, dst, tmp, w, h, radius) {
  const kernel = buildGaussianKernel(radius);
  const shift = radius * 2;
  const half = 1 << (shift - 1);
  const lastX = w - 1;
  const lastY = h - 1;

  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = x + k;
        const cx = sx < 0 ? 0 : (sx > lastX ? lastX : sx);
        const off = (rowBase + cx) * 4;
        const wt = kernel[k + radius];
        accR += src[off] * wt;
        accG += src[off + 1] * wt;
        accB += src[off + 2] * wt;
      }
      const outOff = (rowBase + x) * 4;
      tmp[outOff] = (accR + half) >> shift;
      tmp[outOff + 1] = (accG + half) >> shift;
      tmp[outOff + 2] = (accB + half) >> shift;
      tmp[outOff + 3] = src[outOff + 3];
    }
  }

  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = y + k;
        const cy = sy < 0 ? 0 : (sy > lastY ? lastY : sy);
        const off = (cy * w + x) * 4;
        const wt = kernel[k + radius];
        accR += tmp[off] * wt;
        accG += tmp[off + 1] * wt;
        accB += tmp[off + 2] * wt;
      }
      const outOff = (rowBase + x) * 4;
      dst[outOff] = (accR + half) >> shift;
      dst[outOff + 1] = (accG + half) >> shift;
      dst[outOff + 2] = (accB + half) >> shift;
      dst[outOff + 3] = tmp[outOff + 3];
    }
  }
}

/**
 * Applies perceptual separable Gaussian smoothing to an RGBA preview buffer so
 * small display scales (such as 140px Badge Scale or 44px avatars) optically
 * blend Atkinson dither dots cleanly without modifying hardware 2-bit indices.
 */
export function smoothPreviewRgba(rgba, width, height, radius = 0) {
  const w = width | 0;
  const h = height | 0;
  const r = Math.max(0, Math.min(12, Math.round(Number(radius) || 0)));
  if (!rgba || w <= 0 || h <= 0 || r <= 0) return rgba;
  const len = w * h * 4;
  if (rgba.length < len) {
    throw new RangeError(`Expected at least ${len} RGBA bytes, got ${rgba.length}`);
  }
  const tmp = new Uint8ClampedArray(len);
  let cur = rgba;
  let dst = new Uint8ClampedArray(len);
  let rem = r;
  while (rem > 0) {
    const step = Math.min(4, rem);
    runSeparableBinomialPass(cur, dst, tmp, w, h, step);
    rem -= step;
    if (rem > 0) {
      cur = dst;
      dst = new Uint8ClampedArray(len);
    }
  }
  return dst;
}

export function reconstructSoftPortraitFromIndices(indices, width, height, opts = {}) {
  const w = width | 0;
  const h = height | 0;
  const pixelCount = w * h;
  if (w <= 0 || h <= 0) {
    throw new RangeError(`Invalid dimensions ${width}x${height}`);
  }
  if (!indices || indices.length < pixelCount) {
    throw new RangeError(`Expected at least ${pixelCount} indices, got ${indices ? indices.length : 0}`);
  }

  const o = opts && typeof opts === "object" ? opts : {};
  const is352 = w === 352 && h === 352;
  const framed = o.framed !== undefined ? Boolean(o.framed) : true;
  const defaultAperture = is352 ? 134 : Math.max(1, Math.floor(Math.min(w, h) / 2) - 4);
  const apertureRadius =
    typeof o.apertureRadius === "number" && Number.isFinite(o.apertureRadius) && o.apertureRadius > 0
      ? o.apertureRadius
      : defaultAperture;
  const radius = Number.isInteger(o.radius) && o.radius >= 0 ? Math.min(o.radius, 4) : 2;
  const kernel = buildGaussianKernel(radius);

  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const rSq = apertureRadius * apertureRadius;

  const inside = new Uint8Array(pixelCount);
  const srcR = new Float32Array(pixelCount);
  const srcG = new Float32Array(pixelCount);
  const srcB = new Float32Array(pixelCount);

  for (let y = 0; y < h; y++) {
    const dy = y - cy;
    const dySq = dy * dy;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      const dx = x - cx;
      if (dx * dx + dySq <= rSq) inside[idx] = 1;
      const col = EPAPER4[indices[idx] & 3];
      srcR[idx] = col[0];
      srcG[idx] = col[1];
      srcB[idx] = col[2];
    }
  }

  // Radially clamp all outer pixels (r > apertureRadius) to the nearest r = apertureRadius - 0.5
  // interior pixel BEFORE blurring so baked Victorian bezel pixels can never bleed inward or
  // reappear when panning/zooming.
  if (framed) {
    const fallbackIdx =
      Math.max(0, Math.min(h - 1, Math.round(cy))) * w + Math.max(0, Math.min(w - 1, Math.round(cx)));
    const clampR = Math.max(0, apertureRadius - 0.5);
    for (let y = 0; y < h; y++) {
      const dy = y - cy;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        if (inside[idx] === 1) continue;
        const dx = x - cx;
        const dist = Math.hypot(dx, dy) || 1;
        let sr = clampR;
        let sx = Math.max(0, Math.min(w - 1, Math.round(cx + (dx * sr) / dist)));
        let sy = Math.max(0, Math.min(h - 1, Math.round(cy + (dy * sr) / dist)));
        while (inside[sy * w + sx] !== 1 && sr > 0) {
          sr = Math.max(0, sr - 0.5);
          sx = Math.max(0, Math.min(w - 1, Math.round(cx + (dx * sr) / dist)));
          sy = Math.max(0, Math.min(h - 1, Math.round(cy + (dy * sr) / dist)));
        }
        const sIdx = inside[sy * w + sx] === 1 ? (sy * w + sx) : fallbackIdx;
        srcR[idx] = srcR[sIdx];
        srcG[idx] = srcG[sIdx];
        srcB[idx] = srcB[sIdx];
      }
    }
  }

  const tmpR = new Float32Array(pixelCount);
  const tmpG = new Float32Array(pixelCount);
  const tmpB = new Float32Array(pixelCount);

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let wSum = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = x + k;
        if (sx < 0 || sx >= w) continue;
        const nIdx = rowOff + sx;
        const wt = kernel[k + radius];
        accR += srcR[nIdx] * wt;
        accG += srcG[nIdx] * wt;
        accB += srcB[nIdx] * wt;
        wSum += wt;
      }
      const inv = wSum > 0 ? 1 / wSum : 1;
      tmpR[idx] = accR * inv;
      tmpG[idx] = accG * inv;
      tmpB[idx] = accB * inv;
    }
  }

  const rgba = new Uint8ClampedArray(pixelCount * 4);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let wSum = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = y + k;
        if (sy < 0 || sy >= h) continue;
        const nIdx = sy * w + x;
        const wt = kernel[k + radius];
        accR += tmpR[nIdx] * wt;
        accG += tmpG[nIdx] * wt;
        accB += tmpB[nIdx] * wt;
        wSum += wt;
      }
      const inv = wSum > 0 ? 1 / wSum : 1;
      const off = idx * 4;
      rgba[off] = Math.round(clamp255(accR * inv));
      rgba[off + 1] = Math.round(clamp255(accG * inv));
      rgba[off + 2] = Math.round(clamp255(accB * inv));
      rgba[off + 3] = 255;
    }
  }

  return { rgba, width: w, height: h, apertureRadius, framed };
}

export const PORTHOLE_SIZE = 352;
export const PORTHOLE_BYTES = 30980;
export const SPRITE_SIZE = 88;
export const STICKER_SPRITE_SIZE = 176;
export const SPRITES_PACK_MAGIC = "FGSP";

export const REEF_STICKERS = Object.freeze([
  Object.freeze({ id: "happy-fugu", label: "Happy Fugu" }),
  Object.freeze({ id: "puffed-fugu", label: "Puffed Fugu" }),
  Object.freeze({ id: "starfish", label: "Golden Starfish" }),
  Object.freeze({ id: "pearl-clam", label: "Pearl Clam" }),
  Object.freeze({ id: "crab", label: "Reef Crab" }),
]);

// Version 3-L 29x29 QR bitmask encoding https://googlechromelabs.github.io/fugu-badge
export const QR_ROWS = Object.freeze([
  "11111110010000101011101111111",
  "10000010110110110110101000001",
  "10111010011100101010001011101",
  "10111010110101110100001011101",
  "10111010001010001001101011101",
  "10000010101001111110001000001",
  "11111110101010101010101111111",
  "00000000000010101000100000000",
  "11111011111011100111010101010",
  "00001000110000100111111110001",
  "01000111010110111100101100000",
  "10111000011100101010110111010",
  "10101110110101000100000001100",
  "11010100101011001011111110001",
  "11100011001000111100100101100",
  "01011101011010110000100100010",
  "00100110100011100101000001100",
  "10000000110000001111111110101",
  "10001111010111010010110100100",
  "10010000101100001001101100010",
  "10000011001111100101111110111",
  "00000000100010000000100011111",
  "11111110110000010001101011100",
  "10000010001000100011100010000",
  "10111010111011110100111110101",
  "10111010100100001110100001111",
  "10111010111000111010011111110",
  "10000010100100011011111101010",
  "11111110111011111101010110100",
]);

const FUGU_BODY =
  '<linearGradient id="d" x1="83.081" x2="105.28" y1="36.552" y2="36.552" gradientUnits="userSpaceOnUse">' +
  '<stop stop-color="#8D6E63" offset=".0037206"/><stop stop-color="#76594F" offset=".4152"/>' +
  '<stop stop-color="#4E342E" offset=".9989"/></linearGradient>' +
  '<path d="m89.2 43.21c-0.84-0.18-3.53-2.77-6.12-5.84 4.16-2.1 16.11-7.47 20.68-7.47 0.46 0 0.69 0.06 0.78 0.09 0.34 0.12 0.71 0.33 0.73 1.26 0.07 2.9-3.13 7.42-4.52 7.99l-1.24 0.52c-2.69 1.12-8.28 3.47-10.2 3.47-0.03-0.02-0.07-0.02-0.11-0.02z" fill="url(#d)"/>' +
  '<path d="m103.76 31.39h0.04c0.03 1.67-2.37 5.78-3.62 6.45-0.36 0.15-0.78 0.32-1.25 0.52-1.91 0.8-7.6 3.18-9.39 3.34-0.77-0.45-2.36-1.98-4.05-3.86 5.03-2.38 14.65-6.45 18.27-6.45m0-3c-6.12 0-22.98 8.27-22.97 8.55 0 0 5.96 7.51 8.25 7.76 0.09 0.01 0.18 0.01 0.28 0.01 2.54 0 9.26-2.97 12.01-4.09 2.85-1.17 8.22-10.44 3.72-12.05-0.34-0.12-0.78-0.18-1.29-0.18z" fill="#5D4037"/>' +
  '<polyline points="30.29 103.37 31.17 108.44 37.99 106.57" fill="#8D6E63"/>' +
  '<polyline points="47.01 107.96 50.67 111.08 55.27 108.39" fill="#A1887F"/>' +
  '<polyline points="70.45 105.84 76.92 107.91 78.15 102.63" fill="#BCAAA4"/>' +
  '<polyline points="84.19 96.2 90.9 95.4 90.06 90.03" fill="#8D6E63"/>' +
  '<linearGradient id="c" x1="90.754" x2="108.35" y1="79.097" y2="79.097" gradientUnits="userSpaceOnUse">' +
  '<stop stop-color="#8D6E63" offset=".0037206"/><stop stop-color="#76594F" offset=".4152"/>' +
  '<stop stop-color="#4E342E" offset=".9989"/></linearGradient>' +
  '<path d="m97.03 83.58c-2.7 0-4.91-0.32-6.27-0.58l2.37-8.25c0.73-0.06 1.82-0.13 3.09-0.13 5.15 0 8.91 1.04 10.58 2.94 1.19 1.35 1.74 2.5 1.5 3.15-0.18 0.5-1.19 1.75-6.55 2.54-1.54 0.21-3.13 0.33-4.72 0.33z" fill="url(#c)"/>' +
  '<path d="m96.21 76.12c4.64 0 8.09 0.89 9.45 2.43 0.77 0.87 1.04 1.41 1.13 1.66-0.37 0.28-1.63 1.01-5.28 1.55-1.46 0.21-2.97 0.32-4.5 0.32-1.68 0-3.17-0.13-4.36-0.29l1.61-5.62c0.57-0.03 1.23-0.05 1.95-0.05m0-3c-2.45 0-4.25 0.23-4.25 0.23l-3.08 10.76s3.35 0.97 8.15 0.97c1.52 0 3.19-0.1 4.93-0.35 7.27-1.07 10.13-3.43 5.95-8.16-2.54-2.89-7.9-3.45-11.7-3.45z" fill="#5D4037"/>' +
  '<linearGradient id="b" x1="64.17" x2="64.17" y1="27.642" y2="107.86" gradientTransform="matrix(.9998 -.0211 .0211 .9998 -1.3443 1.3702)" gradientUnits="userSpaceOnUse">' +
  '<stop stop-color="#5D2813" offset=".1715"/><stop stop-color="#6A3A27" offset=".2429"/>' +
  '<stop stop-color="#8D6859" offset=".3885"/><stop stop-color="#C5B2AA" offset=".5932"/>' +
  '<stop stop-color="#fff" offset=".7926"/></linearGradient>' +
  '<path d="m52.52 107.19c-37.81-0.61-44.98-29.22-46.31-41.49-0.61-5.6-0.56-10.55-0.53-13.82 0.02-1.77 0.03-3.01-0.05-3.85 0.32-0.14 0.89-0.29 1.25-0.38 1.27-0.33 3.01-0.78 3.15-2.46 0.13-1.54-1.28-2.47-2.42-3.21-0.15-0.1-0.34-0.22-0.52-0.35 3.71-3.46 20.01-14.52 46.65-14.52h0.63c18.29 0.12 32.11 8.38 41.07 24.55 0.37 0.67 0.62 1.12 0.84 1.43 1.78 2.55 4.66 2.82 5.82 2.82 0.39 0 0.63-0.03 0.63-0.03 0.15-0.02 0.3-0.06 0.44-0.12l13.32-5.84c0.58-0.13 1.11-0.19 1.59-0.19 1.18 0 3.94 0 4.24 7.24 0.36 8.46-2.77 8.7-3.95 8.79-0.06 0-0.13 0.01-0.2 0.01-1.42 0-4.41-0.79-7.31-1.55-3.76-0.99-7.65-2.01-10.28-2.01-0.83 0-1.51 0.1-2.07 0.31-3.31 1.21-4.05 4.22-3.98 5.71-0.04 2.2-1.38 38.98-41 38.98-0.31-0.01-0.66-0.01-1.01-0.02z" fill="url(#b)"/>' +
  '<path d="m53.76 28.63h0.62c11.37 0.07 21.04 3.4 28.75 9.9 6.22 5.24 9.45 11.07 11 13.86 0.4 0.72 0.66 1.19 0.92 1.56 2.19 3.13 5.67 3.47 7.07 3.47 0.41 0 0.7-0.03 0.8-0.04 0.3-0.03 0.6-0.11 0.88-0.24l13.18-5.78c0.41-0.08 0.79-0.12 1.12-0.12 0.8 0 2.48 0 2.72 5.78 0.3 6.99-1.77 7.15-2.54 7.21h-0.08c-1.22 0-4.25-0.8-6.92-1.5-3.85-1.01-7.84-2.06-10.67-2.06-1.01 0-1.86 0.13-2.6 0.4-4.09 1.5-5.04 5.22-4.98 7.14-0.03 0.91-0.45 10.06-5.25 18.99-6.59 12.25-18.1 18.46-34.22 18.46-0.34 0-0.68 0-1.02-0.01-36.59-0.57-43.53-28.24-44.82-40.11-0.6-5.51-0.55-10.41-0.51-13.64 0.01-1.1 0.02-2.01 0.01-2.76 0.02 0 0.04-0.01 0.06-0.01 1.32-0.34 4.05-1.05 4.29-3.81 0.15-1.73-0.85-2.92-1.88-3.75 5.05-3.85 19.63-12.94 44.07-12.94m0-3.05c-31.09 0-47.47 14.49-48.44 15.71-0.97 1.23 3.32 2.41 3.2 3.77s-4.74 0.92-4.43 2.87-0.36 9.06 0.61 17.94c0.63 5.76 4.74 42.15 47.8 42.84 0.36 0.01 0.72 0.01 1.07 0.01 42 0 42.52-40.53 42.52-40.53s-0.21-3.09 2.98-4.25c0.41-0.15 0.93-0.21 1.55-0.21 4.55 0 14.12 3.56 17.59 3.56 0.11 0 0.22 0 0.32-0.01 4.13-0.32 5.62-4.05 5.35-10.37-0.23-5.45-1.87-8.7-5.77-8.7-0.63 0-1.32 0.08-2.06 0.26l-13.46 5.9s-0.17 0.02-0.46 0.02c-0.96 0-3.22-0.22-4.57-2.17-1.76-2.52-11.65-26.43-43.15-26.63-0.23-0.01-0.44-0.01-0.65-0.01z" fill="#6D4C41"/>' +
  '<linearGradient id="a" x1="37.747" x2="63.178" y1="49.106" y2="49.106" gradientTransform="matrix(.9998 -.0211 .0211 .9998 -1.3443 1.3702)" gradientUnits="userSpaceOnUse">' +
  '<stop stop-color="#5D4037" offset=".0022355"/><stop stop-color="#462D28" offset=".7745"/>' +
  '<stop stop-color="#3E2723" offset=".9989"/></linearGradient>' +
  '<path d="m37.31 43.68s4.13 2.45 1.83 7.32 5.92 8.24 12.4 8.35 11.54-10.92 11.2-15.99c-0.35-5.06-15.24-5.74-25.43 0.32z" fill="url(#a)"/>' +
  '<polyline points="26.79 89.88 28.89 95.75 34.49 93.08" fill="#BCAAA4"/>' +
  '<polyline points="42.28 96.62 45.56 101.61 50.22 97.71" fill="#BCAAA4"/>' +
  '<polyline points="16.25 86.69 15.43 96.38 24.03 95.47" fill="#D7CCC8"/>' +
  '<polyline points="62.26 97.53 66.89 101.26 70.23 95.98" fill="#BCAAA4"/>' +
  '<polyline points="55.12 104.31 59.74 108.04 63.09 102.76" fill="#BCAAA4"/>' +
  '<polyline points="76.49 94.53 82.87 96.17 82.74 89.65" fill="#D7CCC8"/>' +
  '<polyline points="37.77 79.99 40.25 85.68 44.45 81.59" fill="#6D4C41"/>' +
  '<polyline points="52.45 87.68 56.87 91.85 59.18 86.33" fill="#6D4C41"/>' +
  '<polyline points="53.86 70.2 57.51 75.45 60.27 69.66" fill="#8D6E63"/>' +
  '<polyline points="67.45 67.52 72.89 70.58 73 64.1" fill="#8D6E63"/>' +
  '<polyline points="81.12 71.93 86.55 74.98 86.67 68.51" fill="#8D6E63"/>' +
  '<polyline points="71.83 82.9 77.01 86.42 77.63 79.98" fill="#5D4037"/>' +
  '<polyline points="86.87 58.21 88.2 50.26 80.04 51.38" fill="#3E2723"/>' +
  '<polyline points="77.45 45.42 76.45 37.42 68.98 41.08" fill="#3E2723"/>' +
  '<polyline points="83.66 38.32 82.49 28.88 73.68 33.21" fill="#4E342E"/>' +
  '<polyline points="77.15 31.71 74.62 22.57 66.54 28.27" fill="#3E2723"/>' +
  '<polyline points="44.38 29.09 36.37 22.65 32.34 32.32" fill="#4E342E" stroke="#3E2723" stroke-miterlimit="10" stroke-width=".8152"/>' +
  '<polyline points="63.01 34.13 58.71 22.46 50.9 32.1" fill="#3E2723"/>' +
  '<polyline points="55.09 28.11 49 19.79 42.82 27.93" fill="#3E2723"/>' +
  '<polyline points="30.01 30.61 21.44 25.28 18.55 35.26" fill="#3E2723"/>' +
  '<polyline points="71.23 30.98 67.42 21.27 59.44 27.41" fill="#4E342E"/>' +
  '<polyline points="20.57 72.15 21.14 77.91 25.96 74.98" fill="#6D4C41"/>' +
  '<polyline points="12.55 75.13 7 82.08 14.42 82.08" fill="#BCAAA4"/>' +
  '<polyline points="16.24 56.96 12.28 62.42 18.7 64.05" fill="#6D4C41"/>' +
  '<polyline points="34.25 66.48 35.09 73.04 40.15 69.3" fill="#8D6E63"/>';

const FUGU_EYE_DEFAULT =
  '<ellipse cx="25" cy="39.05" rx="8.66" ry="9.16" fill="#fff"/>' +
  '<ellipse cx="25" cy="39.05" rx="4.6" ry="4.87"/>';

const _spriteCache = new Map();
let _fuguSvgSeq = 0;

export function nearestEPAPER4Index(r, g, b) {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < 4; i++) {
    const p = EPAPER4[i];
    const dr = r - p[0];
    const dg = g - p[1];
    const db = b - p[2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function clamp255(v) {
  return v < 0 ? 0 : (v > 255 ? 255 : v);
}

/**
 * Builds an inline SVG string for one of the Fugu pufferfish mascot poses.
 */
export function getFuguSvg(pose = "cruising", opts = {}) {
  const flipX = Boolean(opts.flipX);
  const idPrefix =
    opts.idPrefix === undefined
      ? `fg${++_fuguSvgSeq}_`
      : String(opts.idPrefix).replace(/[^a-zA-Z0-9_-]/g, "");
  const bodyArt = idPrefix
    ? FUGU_BODY
        .replace(/id="(a|b|c|d)"/g, `id="${idPrefix}$1"`)
        .replace(/url\(#(a|b|c|d)\)/g, `url(#${idPrefix}$1)`)
    : FUGU_BODY;
  const bgId = `${idPrefix}fg_bg`;
  const bgLayer = opts.withBlueBg
    ? `<defs><radialGradient id="${bgId}" cx="12%" cy="10%" r="110%"><stop offset="0%" stop-color="#05EAFF"/><stop offset="50%" stop-color="#00ACC1"/><stop offset="100%" stop-color="#005B66"/></radialGradient></defs><rect x="-40" y="-40" width="240" height="240" fill="url(#${bgId})"/>`
    : "";

  let viewBox = "-8 -8 144 144";
  let inner = bodyArt + FUGU_EYE_DEFAULT;
  let overlay = "";

  if (pose === "cruising") {
    if (opts.noBubbles) {
      viewBox = "0 0 128 128";
    } else {
      viewBox = "-18 -10 156 146";
      overlay =
        '<circle cx="-4" cy="40" r="4.8" fill="#FFFFFF" stroke="#000000" stroke-width="1.8"/>' +
        '<circle cx="-11" cy="24" r="3.4" fill="#FFFFFF" stroke="#000000" stroke-width="1.6"/>' +
        '<circle cx="-3" cy="10" r="5.6" fill="#FFFFFF" stroke="#000000" stroke-width="1.8"/>';
    }
  } else if (pose === "puffed") {
    viewBox = "-28 -26 184 180";
    const surprisedEye =
      '<ellipse cx="25" cy="39.05" rx="11.2" ry="11.6" fill="#FFFFFF" stroke="#3E2723" stroke-width="2.2"/>' +
      '<ellipse cx="25" cy="39.05" rx="3.1" ry="3.4" fill="#000000"/>' +
      '<circle cx="22.8" cy="36.2" r="1.4" fill="#FFFFFF"/>';
    inner = `<g transform="translate(64,64) scale(1.06, 1.20) translate(-64,-64)">${bodyArt}${surprisedEye}</g>`;
    overlay =
      '<polygon points="56,-14 63,-2 71,-14 67,1" fill="#FFCC33" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="10,-10 24,2 14,10" fill="#DB3727" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="116,4 134,-6 124,18" fill="#FFCC33" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="-20,52 -2,45 -4,63" fill="#FFCC33" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="132,76 148,86 126,90" fill="#DB3727" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="8,112 22,126 28,108" fill="#DB3727" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="94,116 112,130 100,104" fill="#FFCC33" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<polygon points="54,138 62,124 70,138" fill="#DB3727" stroke="#000000" stroke-width="1.6" stroke-linejoin="round"/>' +
      '<path d="M-14 26 Q-22 36 -16 46" fill="none" stroke="#DB3727" stroke-width="3.2" stroke-linecap="round"/>' +
      '<path d="M138 30 Q146 42 138 56" fill="none" stroke="#DB3727" stroke-width="3.2" stroke-linecap="round"/>';
  } else if (pose === "professor") {
    viewBox = "-12 -10 152 146";
    overlay =
      '<circle cx="25" cy="39.05" r="12.2" fill="rgba(255,255,255,0.22)" stroke="#000000" stroke-width="3.4"/>' +
      '<path d="M17.5 32.8 L22.5 29.8" stroke="#FFCC33" stroke-width="2.4" stroke-linecap="round"/>' +
      '<path d="M12.8 38.5 Q8.5 36.2 5.2 39.2" fill="none" stroke="#000000" stroke-width="2.6" stroke-linecap="round"/>' +
      '<line x1="37.2" y1="36.8" x2="64" y2="33" stroke="#000000" stroke-width="2.8" stroke-linecap="round"/>';
  } else if (pose === "sleepy") {
    viewBox = "-16 -18 156 154";
    const sleepEye =
      '<ellipse cx="25" cy="39.05" rx="8.66" ry="9.16" fill="#D7CCC8"/>' +
      '<path d="M17.6 39.2 Q25 46.8 32.4 39.2" fill="none" stroke="#3E2723" stroke-width="3.2" stroke-linecap="round"/>' +
      '<line x1="20" y1="42.2" x2="18" y2="45" stroke="#3E2723" stroke-width="1.8" stroke-linecap="round"/>' +
      '<line x1="25" y1="43.2" x2="25" y2="46.6" stroke="#3E2723" stroke-width="1.8" stroke-linecap="round"/>' +
      '<line x1="30" y1="42.2" x2="32" y2="45" stroke="#3E2723" stroke-width="1.8" stroke-linecap="round"/>';
    inner = bodyArt + sleepEye;
  } else if (pose === "champion") {
    viewBox = "-10 -24 148 158";
    overlay =
      '<g transform="translate(27, -2) rotate(-13 19 18)">' +
      '<path d="M2 24 L0 6 L11 14 L19 0 L27 14 L38 6 L36 24 Z" fill="#FFCC33" stroke="#000000" stroke-width="2.6" stroke-linejoin="round"/>' +
      '<rect x="2" y="21" width="34" height="5" rx="1.2" fill="#DB3727" stroke="#000000" stroke-width="1.8"/>' +
      '<circle cx="19" cy="14" r="2.7" fill="#DB3727" stroke="#000000" stroke-width="1.1"/>' +
      '<circle cx="9.5" cy="17" r="2.0" fill="#DB3727" stroke="#000000" stroke-width="1.0"/>' +
      '<circle cx="28.5" cy="17" r="2.0" fill="#DB3727" stroke="#000000" stroke-width="1.0"/>' +
      '</g>';
  }

  const body = flipX
    ? `<g transform="translate(128,0) scale(-1,1)">${inner}${overlay}</g>`
    : `${inner}${overlay}`;
  const clsAttr = typeof opts.className === "string" && opts.className
    ? ` class="${opts.className.replace(/[^a-zA-Z0-9 _-]/g, "")}"`
    : "";
  const ariaAttr = opts.ariaHidden ? ' aria-hidden="true" focusable="false"' : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${clsAttr}${ariaAttr}>${bgLayer}${body}</svg>`;
}

export function svgToDataUrl(svgStr) {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgStr);
}

export async function loadFuguSprite(pose, opts = {}) {
  const key = pose + JSON.stringify(opts);
  if (_spriteCache.has(key)) return _spriteCache.get(key);
  const img = new Image();
  img.src = svgToDataUrl(getFuguSvg(pose, { idPrefix: "", ...opts }));
  await img.decode();
  _spriteCache.set(key, img);
  return img;
}

/**
 * Builds an inline SVG string for a closed bivalve clam shell (unopened Don't Puff tile).
 */
export function getClosedClamSvg(opts = {}) {
  const cls = typeof opts.className === "string" && opts.className
    ? opts.className.replace(/[^a-zA-Z0-9 _-]/g, "")
    : "dp-clam-closed-svg";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" class="${cls}" aria-hidden="true" focusable="false">` +
    '<path d="M16 36 L13 40 L35 40 L32 36 Z" fill="#94a3b8" stroke="#0f172a" stroke-width="2" stroke-linejoin="round"/>' +
    '<path d="M6 26 C6 13 15 8 24 8 C33 8 42 13 42 26 C42 33 34 38 24 38 C14 38 6 33 6 26 Z" fill="#cbd5e1" stroke="#0f172a" stroke-width="2.4" stroke-linejoin="round"/>' +
    '<path d="M10 24 C10 15 16.5 11 24 11 C31.5 11 38 15 38 24" fill="none" stroke="#f8fafc" stroke-width="2" stroke-linecap="round" opacity="0.85"/>' +
    '<path d="M24 37 L24 10 M24 37 L16 11.5 M24 37 L32 11.5 M24 37 L10 17.5 M24 37 L38 17.5" fill="none" stroke="#64748b" stroke-width="1.6" stroke-linecap="round"/>' +
    '<path d="M7.5 27 Q16 31.5 24 30.5 Q32 31.5 40.5 27" fill="none" stroke="#0f172a" stroke-width="2.3" stroke-linecap="round"/>' +
    '<path d="M9.5 29.5 Q16.5 33.2 24 32.5 Q31.5 33.2 38.5 29.5" fill="none" stroke="#f8fafc" stroke-width="1.4" stroke-linecap="round" opacity="0.8"/>' +
    "</svg>"
  );
}

/**
 * Builds an inline SVG string for an open clam shell with a gleaming centered pearl
 * (revealed safe Don't Puff tile; clue numbers layer cleanly over the center).
 */
export function getOpenClamPearlSvg(opts = {}) {
  const cls = typeof opts.className === "string" && opts.className
    ? opts.className.replace(/[^a-zA-Z0-9 _-]/g, "")
    : "dp-clam-open-svg";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" class="${cls}" aria-hidden="true" focusable="false">` +
    '<path d="M7 25 C5 12 13 6 24 6 C35 6 43 12 41 25 Z" fill="#fde68a" stroke="#0f172a" stroke-width="2.2" stroke-linejoin="round"/>' +
    '<path d="M24 24 L24 8 M24 24 L15 9.5 M24 24 L33 9.5 M24 24 L10 15.5 M24 24 L38 15.5" fill="none" stroke="#d97706" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/>' +
    '<ellipse cx="24" cy="26" rx="16.5" ry="9" fill="#fff7ed" stroke="#0f172a" stroke-width="1.6"/>' +
    '<circle cx="24" cy="24.5" r="11.2" fill="#ffffff" stroke="#64748b" stroke-width="1.8"/>' +
    '<path d="M16.5 28.5 A9.5 9.5 0 0 0 32.2 27.2 A10.5 10.5 0 0 1 16.5 28.5 Z" fill="#fef3c7"/>' +
    '<circle cx="20.2" cy="19.6" r="2.6" fill="#ffffff" opacity="0.95"/>' +
    '<path d="M6 27 Q24 43 42 27 Q24 34 6 27 Z" fill="#fbbf24" stroke="#0f172a" stroke-width="2.2" stroke-linejoin="round"/>' +
    "</svg>"
  );
}

/**
 * Builds a dynamically red/orange tinted inline SVG for the Reef Memory
 * blocking sea creatures (starfish, jellyfish, or octopus).
 */
export function getMemoryBlockerSvg(creature = "starfish", colorHex = "#ff4d1a", opts = {}) {
  const safeHex = /^#[0-9a-fA-F]{6}$/.test(String(colorHex || "")) ? String(colorHex) : "#ff4d1a";
  const cls = typeof opts.className === "string" && opts.className
    ? opts.className.replace(/[^a-zA-Z0-9 _-]/g, "")
    : "mem-blocker-svg";
  const gid = `mb_${++_fuguSvgSeq}`;
  const defs =
    `<defs><radialGradient id="${gid}" cx="38%" cy="32%" r="70%">` +
    '<stop offset="0%" stop-color="#fff1e6" stop-opacity="0.92"/>' +
    `<stop offset="32%" stop-color="${safeHex}"/>` +
    `<stop offset="100%" stop-color="${safeHex}" stop-opacity="0.88"/>` +
    "</radialGradient></defs>";
  let body;
  if (creature === "jellyfish") {
    body =
      `<path d="M26 56 C24 24 42 12 64 12 C86 12 104 24 102 56 C94 64 84 56 76 62 C68 68 60 68 52 62 C44 56 34 64 26 56 Z" fill="url(#${gid})" stroke="#1f1210" stroke-width="4" stroke-linejoin="round"/>` +
      '<ellipse cx="50" cy="30" rx="14" ry="7" fill="#ffffff" opacity="0.34" transform="rotate(-18 50 30)"/>' +
      '<circle cx="52" cy="43" r="5" fill="#1f1210"/><circle cx="76" cy="43" r="5" fill="#1f1210"/>' +
      '<circle cx="50.5" cy="41.5" r="1.8" fill="#ffffff"/><circle cx="74.5" cy="41.5" r="1.8" fill="#ffffff"/>' +
      '<path d="M56 52 Q64 47 72 52" fill="none" stroke="#1f1210" stroke-width="3" stroke-linecap="round"/>' +
      `<path d="M36 62 C30 78 44 92 34 112 M50 64 C48 82 58 96 50 116 M64 66 C68 84 58 98 66 118 M78 64 C84 82 74 96 82 115 M92 62 C98 78 86 92 94 110" fill="none" stroke="${safeHex}" stroke-width="6.5" stroke-linecap="round"/>` +
      '<path d="M36 62 C30 78 44 92 34 112 M50 64 C48 82 58 96 50 116 M64 66 C68 84 58 98 66 118 M78 64 C84 82 74 96 82 115 M92 62 C98 78 86 92 94 110" fill="none" stroke="#1f1210" stroke-width="2" stroke-linecap="round" opacity="0.55"/>';
  } else if (creature === "octopus") {
    body =
      `<path d="M20 92 C14 78 24 68 38 72 M32 108 C24 94 34 80 48 80 M52 114 C48 98 54 84 62 82 M76 114 C80 98 74 84 66 82 M96 108 C104 94 94 80 80 80 M108 92 C114 78 104 68 90 72" fill="none" stroke="${safeHex}" stroke-width="11" stroke-linecap="round"/>` +
      '<path d="M20 92 C14 78 24 68 38 72 M32 108 C24 94 34 80 48 80 M52 114 C48 98 54 84 62 82 M76 114 C80 98 74 84 66 82 M96 108 C104 94 94 80 80 80 M108 92 C114 78 104 68 90 72" fill="none" stroke="#1f1210" stroke-width="3.2" stroke-linecap="round"/>' +
      `<path d="M32 58 C26 30 40 12 64 12 C88 12 102 30 96 58 C94 74 82 82 64 82 C46 82 34 74 32 58 Z" fill="url(#${gid})" stroke="#1f1210" stroke-width="4" stroke-linejoin="round"/>` +
      '<ellipse cx="50" cy="28" rx="11" ry="6" fill="#ffffff" opacity="0.32" transform="rotate(-22 50 28)"/>' +
      '<circle cx="51" cy="54" r="8" fill="#ffffff" stroke="#1f1210" stroke-width="3"/>' +
      '<circle cx="77" cy="54" r="8" fill="#ffffff" stroke="#1f1210" stroke-width="3"/>' +
      '<circle cx="53" cy="55" r="4" fill="#1f1210"/><circle cx="79" cy="55" r="4" fill="#1f1210"/>' +
      '<path d="M44 44 L58 49 M84 44 L70 49" stroke="#1f1210" stroke-width="3.2" stroke-linecap="round"/>' +
      '<path d="M56 70 Q64 64 72 70" fill="none" stroke="#1f1210" stroke-width="3" stroke-linecap="round"/>';
  } else {
    body =
      `<path d="M64 10 L79 44 L116 48 L88 73 L96 110 L64 90 L32 110 L40 73 L12 48 L49 44 Z" fill="url(#${gid})" stroke="#1f1210" stroke-width="4.2" stroke-linejoin="round"/>` +
      '<circle cx="64" cy="28" r="3" fill="#fff7ed" opacity="0.7"/>' +
      '<circle cx="96" cy="53" r="3" fill="#fff7ed" opacity="0.7"/>' +
      '<circle cx="32" cy="53" r="3" fill="#fff7ed" opacity="0.7"/>' +
      '<circle cx="83" cy="91" r="3" fill="#fff7ed" opacity="0.7"/>' +
      '<circle cx="45" cy="91" r="3" fill="#fff7ed" opacity="0.7"/>' +
      '<circle cx="53" cy="58" r="6" fill="#ffffff" stroke="#1f1210" stroke-width="2.6"/>' +
      '<circle cx="75" cy="58" r="6" fill="#ffffff" stroke="#1f1210" stroke-width="2.6"/>' +
      '<circle cx="54" cy="59" r="3" fill="#1f1210"/><circle cx="76" cy="59" r="3" fill="#1f1210"/>' +
      '<path d="M47 49 L59 53 M81 49 L69 53" stroke="#1f1210" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M56 74 Q64 68 72 74" fill="none" stroke="#1f1210" stroke-width="3" stroke-linecap="round"/>';
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" class="${cls}" aria-hidden="true" focusable="false">${defs}${body}</svg>`;
}

/**
 * Clears pixels outside `rInner` (default 166 for 352x352 circular portholes) to EPAPER4 white.
 * Accepts an ImageData object, RGBA buffer, or Uint8Array palette index buffer.
 */
export function applyPortholeCornerMask(target, width = PORTHOLE_SIZE, height = PORTHOLE_SIZE, rInner = 166) {
  const data = target && target.data ? target.data : target;
  const w = (target && target.width) || width;
  const h = (target && target.height) || height;
  if (!data || !w || !h || rInner <= 0) return target;

  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const rSq = rInner * rInner;
  const pixelCount = w * h;
  const isIndexBuf = data instanceof Uint8Array && data.length === pixelCount;
  const whiteRgb = EPAPER4[1];

  for (let y = 0; y < h; y++) {
    const dy = y - cy;
    const dySq = dy * dy;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      if (dx * dx + dySq <= rSq) continue;
      const idx = rowOff + x;
      if (isIndexBuf) {
        data[idx] = 1;
      } else {
        const off = idx * 4;
        data[off] = whiteRgb[0];
        data[off + 1] = whiteRgb[1];
        data[off + 2] = whiteRgb[2];
        data[off + 3] = 255;
      }
    }
  }
  return target;
}

/**
 * Pure Atkinson 4-color error-diffusion kernel.
 * Accepts either `(rgba, width, height, opts)` or `(ctx, x0, y0, w, h, opts)`.
 */
export function applyAtkinsonEPAPER4(target, a, b, c, d, e) {
  if (target && typeof target.getImageData === "function") {
    const imgData = target.getImageData(a, b, c, d);
    const indices = applyAtkinsonEPAPER4(imgData.data, c, d, e || {});
    target.putImageData(imgData, a, b);
    return indices;
  }

  const data = target;
  const w = a;
  const h = b;
  const opts = c || {};
  const brightness = opts.brightness || 0;
  const rawContrast = opts.contrast || 0;
  const contrastVal = Math.max(-200, Math.min(240, rawContrast));
  const contrast = (259 * (contrastVal + 255)) / (255 * (259 - contrastVal));
  const rInner = typeof opts.rInner === "number" && opts.rInner > 0 ? opts.rInner : 0;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const rSq = rInner * rInner;
  const pixelCount = w * h;
  const mask = opts.mask instanceof Uint8Array && opts.mask.length === pixelCount ? opts.mask : null;
  const outIndices =
    opts.paletteIndicesOut instanceof Uint8Array && opts.paletteIndicesOut.length === pixelCount
      ? opts.paletteIndicesOut
      : new Uint8Array(pixelCount);

  const bufR = new Float32Array(pixelCount);
  const bufG = new Float32Array(pixelCount);
  const bufB = new Float32Array(pixelCount);

  for (let i = 0, n = 0; i < pixelCount; i++, n += 4) {
    let r = data[n];
    let g = data[n + 1];
    let blue = data[n + 2];
    if (brightness !== 0 || contrastVal !== 0) {
      r = (r + brightness - 128) * contrast + 128;
      g = (g + brightness - 128) * contrast + 128;
      blue = (blue + brightness - 128) * contrast + 128;
    }
    bufR[i] = r;
    bufG[i] = g;
    bufB[i] = blue;
  }

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const dy = y - cy;
    const dySq = dy * dy;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      if (mask && mask[idx] !== 1) continue;
      if (rInner > 0) {
        const dx = x - cx;
        if (dx * dx + dySq > rSq) {
          outIndices[idx] = 1;
          const outN = idx * 4;
          data[outN] = EPAPER4[1][0];
          data[outN + 1] = EPAPER4[1][1];
          data[outN + 2] = EPAPER4[1][2];
          data[outN + 3] = 255;
          continue;
        }
      }
      const r = clamp255(bufR[idx]);
      const g = clamp255(bufG[idx]);
      const blue = clamp255(bufB[idx]);

      const ci = nearestEPAPER4Index(r, g, blue);
      outIndices[idx] = ci;
      const pal = EPAPER4[ci];
      const outN = idx * 4;
      data[outN] = pal[0];
      data[outN + 1] = pal[1];
      data[outN + 2] = pal[2];
      data[outN + 3] = 255;

      const er = (r - pal[0]) * 0.125;
      const eg = (g - pal[1]) * 0.125;
      const eb = (blue - pal[2]) * 0.125;
      if (er === 0 && eg === 0 && eb === 0) continue;

      if (x + 1 < w && (!mask || mask[idx + 1] === 1)) {
        const i1 = idx + 1;
        bufR[i1] += er; bufG[i1] += eg; bufB[i1] += eb;
      }
      if (x + 2 < w && (!mask || mask[idx + 2] === 1)) {
        const i2 = idx + 2;
        bufR[i2] += er; bufG[i2] += eg; bufB[i2] += eb;
      }
      if (y + 1 < h) {
        const nextRow = idx + w;
        if (x - 1 >= 0 && (!mask || mask[nextRow - 1] === 1)) {
          const j0 = nextRow - 1;
          bufR[j0] += er; bufG[j0] += eg; bufB[j0] += eb;
        }
        if (!mask || mask[nextRow] === 1) {
          bufR[nextRow] += er; bufG[nextRow] += eg; bufB[nextRow] += eb;
        }
        if (x + 1 < w && (!mask || mask[nextRow + 1] === 1)) {
          const j2 = nextRow + 1;
          bufR[j2] += er; bufG[j2] += eg; bufB[j2] += eb;
        }
      }
      if (y + 2 < h && (!mask || mask[idx + w * 2] === 1)) {
        const j3 = idx + w * 2;
        bufR[j3] += er; bufG[j3] += eg; bufB[j3] += eb;
      }
    }
  }
  return outIndices;
}

/**
 * Corner-masks to EPAPER4 white before Atkinson dithering and snaps outer corners
 * in the resulting index buffer to 1 (white) so discarded pixels never diffuse error inward.
 */
export function encodePortholePortrait(target, width = PORTHOLE_SIZE, height = PORTHOLE_SIZE, opts = {}) {
  const rInner = typeof opts.rInner === "number" ? opts.rInner : 166;
  if (target && typeof target.getImageData === "function") {
    const imgData = target.getImageData(0, 0, width, height);
    applyPortholeCornerMask(imgData, width, height, rInner);
    const indices = applyAtkinsonEPAPER4(imgData.data, width, height, { ...opts, rInner });
    applyPortholeCornerMask(indices, width, height, rInner);
    applyPortholeCornerMask(imgData, width, height, rInner);
    target.putImageData(imgData, 0, 0);
    return indices;
  }
  applyPortholeCornerMask(target, width, height, rInner);
  const indices = applyAtkinsonEPAPER4(target, width, height, { ...opts, rInner });
  applyPortholeCornerMask(indices, width, height, rInner);
  applyPortholeCornerMask(target, width, height, rInner);
  return indices;
}

const VICTORIAN_BOLT_ANGLES = Object.freeze([25, 52, 78, 102, 128, 155, 205, 232, 258, 282, 308, 335]);

function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function lerpRgb(c0, c1, t) {
  const f = clamp01(t);
  return [
    c0[0] + (c1[0] - c0[0]) * f,
    c0[1] + (c1[1] - c0[1]) * f,
    c0[2] + (c1[2] - c0[2]) * f,
  ];
}

function shadeVictorianMetal(nx, ny, nz, copperTone = false) {
  const len = Math.hypot(nx, ny, nz) || 1;
  const x = nx / len, y = ny / len, z = nz / len;
  // Directional top-left light L = (-0.68, -0.68, 0.28) and halfway vector H = normalize(L + V).
  const rawDot = x * -0.68 + y * -0.68 + z * 0.28;
  const diff = clamp01(rawDot * 0.72 + 0.38);
  const hDot = Math.max(0, x * -0.423 + y * -0.423 + z * 0.797);
  const spec = Math.pow(hDot, 16);

  let rgb;
  if (copperTone) {
    if (diff < 0.34) rgb = lerpRgb([30, 8, 5], [160, 32, 22], diff / 0.34);
    else if (diff < 0.72) rgb = lerpRgb([160, 32, 22], [225, 76, 38], (diff - 0.34) / 0.38);
    else rgb = lerpRgb([225, 76, 38], [255, 214, 96], (diff - 0.72) / 0.28);
    if (spec > 0.04) rgb = lerpRgb(rgb, [255, 240, 168], spec * 0.72);
  } else {
    if (diff < 0.3) rgb = lerpRgb([36, 10, 5], [168, 52, 26], diff / 0.3);
    else if (diff < 0.62) rgb = lerpRgb([168, 52, 26], [238, 162, 40], (diff - 0.3) / 0.32);
    else rgb = lerpRgb([238, 162, 40], [255, 244, 184], (diff - 0.62) / 0.38);
    if (spec > 0.03) rgb = lerpRgb(rgb, [255, 252, 228], spec * 0.78);
  }
  return rgb;
}

const _victorianBezelCache = new Map();

function getCachedVictorianBezel(w, h) {
  const key = `${w}x${h}`;
  const cached = _victorianBezelCache.get(key);
  if (cached) return cached;

  const pixelCount = w * h;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const s = Math.min(w, h) / 352;
  const frameRgba = new Uint8ClampedArray(pixelCount * 4);
  frameRgba.fill(255);
  const frameMask = new Uint8Array(pixelCount);
  const solidStamp = new Int8Array(pixelCount).fill(-1);

  const setFramePixel = (idx, rgb, stamp = -1) => {
    frameMask[idx] = 1;
    solidStamp[idx] = stamp;
    const off = idx * 4;
    frameRgba[off] = clamp255(rgb[0]);
    frameRgba[off + 1] = clamp255(rgb[1]);
    frameRgba[off + 2] = clamp255(rgb[2]);
    frameRgba[off + 3] = 255;
  };
  const dimFramePixel = (idx, mul) => {
    if (frameMask[idx] !== 1 || solidStamp[idx] !== -1) return;
    const off = idx * 4;
    frameRgba[off] = clamp255(frameRgba[off] * mul);
    frameRgba[off + 1] = clamp255(frameRgba[off + 1] * mul);
    frameRgba[off + 2] = clamp255(frameRgba[off + 2] * mul);
  };

  for (let y = 0; y < h; y++) {
    const py = y / s;
    const gy = (y - cy) / s;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const px = x / s;
      const gx = (x - cx) / s;
      const r = Math.hypot(gx, gy);
      const idx = rowOff + x;

      if (r > 134 && r <= 162.5) {
        const ux = gx / r, uy = gy / r;
        if (r > 160.8) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else if (r > 159.5) {
          setFramePixel(idx, [42, 12, 8], -1);
        } else if (r > 154.5) {
          const nz = Math.sqrt(Math.max(0.1, 1 - 0.75 * 0.75));
          setFramePixel(idx, shadeVictorianMetal(ux * 0.75, uy * 0.75, nz, true), -1);
        } else if (r > 141.0) {
          const ridge = (r - 147.75) / 6.75;
          const nx = ux * ridge * 0.55;
          const ny = uy * ridge * 0.55;
          const nz = Math.sqrt(Math.max(0.15, 1 - nx * nx - ny * ny));
          const metal = shadeVictorianMetal(nx, ny, nz, false);
          if (Math.abs(r - 152.8) < 0.55 || Math.abs(r - 142.7) < 0.55) {
            metal[0] *= 0.36;
            metal[1] *= 0.36;
            metal[2] *= 0.36;
          }
          setFramePixel(idx, metal, -1);
        } else if (r > 137.0) {
          const nz = Math.sqrt(Math.max(0.1, 1 - 0.78 * 0.78));
          setFramePixel(idx, shadeVictorianMetal(-ux * 0.78, -uy * 0.78, nz, true), -1);
        } else {
          setFramePixel(idx, [0, 0, 0], 0);
        }
        continue;
      }

      // Left hinge mounting plate + right clevis lugs anchored behind bezel edge.
      if (px >= 13 && px <= 27 && py >= 144 && py <= 207 && r > 155) {
        const edge = px <= 14.3 || px >= 25.8 || py <= 145.3 || py >= 205.7;
        const pny = (py - 175.5) / 48;
        const rgb = shadeVictorianMetal(-0.18, pny * 0.35, 0.9, false);
        setFramePixel(idx, edge ? [0, 0, 0] : rgb, edge ? 0 : -1);
      } else if (px >= 324 && px <= 338 && r > 154 && ((py >= 156 && py <= 167) || (py >= 184 && py <= 195))) {
        const isTop = py <= 170;
        const cyLug = isTop ? 161.5 : 189.5;
        const edge = px >= 336.7 || (isTop ? (py <= 157.3 || py >= 165.7) : (py <= 185.3 || py >= 193.7));
        const rgb = shadeVictorianMetal(0.22, (py - cyLug) / 8, 0.88, false);
        setFramePixel(idx, edge ? [0, 0, 0] : rgb, edge ? 0 : -1);
      }
    }
  }

  // Stamp small mounting-plate rivets & 12 bezel bolts.
  const drawRivet = (rx, ry, rad) => {
    const x0 = Math.max(0, Math.floor((rx - rad - 3) * s));
    const x1 = Math.min(w - 1, Math.ceil((rx + rad + 3) * s));
    const y0 = Math.max(0, Math.floor((ry - rad - 3) * s));
    const y1 = Math.min(h - 1, Math.ceil((ry + rad + 3) * s));
    for (let y = y0; y <= y1; y++) {
      const py = y / s;
      const rowOff = y * w;
      for (let x = x0; x <= x1; x++) {
        const px = x / s;
        const idx = rowOff + x;
        const shDist = Math.hypot(px - (rx + 1.3), py - (ry + 1.3));
        if (shDist <= rad + 0.45) dimFramePixel(idx, 0.32);
        const bx = px - rx, by = py - ry;
        const dr = Math.hypot(bx, by);
        if (dr > rad) continue;
        if (dr > rad - 1.1) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const sx = bx / (rad * 0.85), sy = by / (rad * 0.85);
          const sz = Math.sqrt(Math.max(0.08, 1 - sx * sx - sy * sy));
          const isGlint = Math.abs(px - (rx - rad * 0.3)) <= 0.7 && Math.abs(py - (ry - rad * 0.3)) <= 0.7;
          setFramePixel(idx, isGlint ? [255, 255, 255] : shadeVictorianMetal(sx, sy, sz, false), isGlint ? 1 : -1);
        }
      }
    }
  };

  drawRivet(20, 151, 3.0);
  drawRivet(20, 200, 3.0);
  for (let i = 0; i < VICTORIAN_BOLT_ANGLES.length; i++) {
    const radAng = (VICTORIAN_BOLT_ANGLES[i] * Math.PI) / 180;
    drawRivet(175.5 + Math.cos(radAng) * 147.8, 175.5 + Math.sin(radAng) * 147.8, 4.6);
  }

  // Left protruding double-barrel hinge & finials.
  for (let y = Math.floor(135 * s); y <= Math.ceil(216 * s); y++) {
    const py = y / s;
    const rowOff = y * w;
    for (let x = Math.floor(2 * s); x <= Math.ceil(18 * s); x++) {
      const px = x / s;
      const idx = rowOff + x;
      if (px > 14.5 && px <= 17.5 && py >= 143 && py <= 209) dimFramePixel(idx, 0.38);
      const topFin = Math.hypot(px - 9, py - 140.5);
      const botFin = Math.hypot(px - 9, py - 210.5);
      const inBarrel = px >= 3 && px <= 15 && py >= 142 && py <= 209;
      if (!inBarrel && topFin > 4.5 && botFin > 4.5) continue;

      if (inBarrel) {
        const seam = Math.abs(py - 163.5) < 0.7 || Math.abs(py - 187.5) < 0.7;
        const border = px < 4.3 || px > 13.7 || py < 143.2 || py > 207.8;
        if (seam || border) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const nx = (px - 9) / 6.2;
          const nz = Math.sqrt(Math.max(0.12, 1 - nx * nx));
          const isMidCopper = py > 163.5 && py < 187.5;
          const isGlint = Math.abs(px - 6.8) <= 0.6 && ((py >= 148 && py <= 158) || (py >= 193 && py <= 203));
          setFramePixel(idx, isGlint ? [255, 255, 255] : shadeVictorianMetal(nx, -0.08, nz, isMidCopper), isGlint ? 1 : -1);
        }
      } else {
        const fd = topFin <= 4.5 ? topFin : botFin;
        const fcy = topFin <= 4.5 ? 140.5 : 210.5;
        if (fd > 3.3) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const fx = (px - 9) / 4.2, fy = (py - fcy) / 4.2;
          const fz = Math.sqrt(Math.max(0.1, 1 - fx * fx - fy * fy));
          setFramePixel(idx, shadeVictorianMetal(fx, fy, fz, false), -1);
        }
      }
    }
  }

  // Right protruding swing dog-latch & winged T-screw.
  for (let y = Math.floor(140 * s); y <= Math.ceil(211 * s); y++) {
    const py = y / s;
    const rowOff = y * w;
    for (let x = Math.floor(330 * s); x <= Math.ceil(349 * s); x++) {
      const px = x / s;
      const idx = rowOff + x;
      const colDist = Math.hypot(px - 339, py - 175.5);
      const topWing = Math.hypot((px - 341) / 7.2, (py - 147) / 5.0);
      const botWing = Math.hypot((px - 341) / 7.2, (py - 204) / 5.0);
      const inShaft = px >= 337 && px <= 344 && py >= 145 && py <= 206;
      if (colDist > 7.5 && topWing > 1.0 && botWing > 1.0 && !inShaft) continue;

      if (topWing <= 1.0 || botWing <= 1.0) {
        const wd = topWing <= 1.0 ? topWing : botWing;
        const wcy = topWing <= 1.0 ? 147 : 204;
        if (wd > 0.72) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const nx = (px - 341) / 7.5, ny = (py - wcy) / 5.5;
          const nz = Math.sqrt(Math.max(0.12, 1 - nx * nx - ny * ny));
          const glint = topWing <= 1.0 && Math.abs(px - 338.5) <= 0.65 && Math.abs(py - 145.5) <= 0.65;
          setFramePixel(idx, glint ? [255, 255, 255] : shadeVictorianMetal(nx, ny, nz, false), glint ? 1 : -1);
        }
      } else if (colDist <= 7.5) {
        if (colDist > 6.1) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const sx = (px - 339) / 7.0, sy = (py - 175.5) / 7.0;
          const sz = Math.sqrt(Math.max(0.1, 1 - sx * sx - sy * sy));
          const glint = Math.abs(px - 336.5) <= 0.65 && Math.abs(py - 173) <= 0.65;
          setFramePixel(idx, glint ? [255, 255, 255] : shadeVictorianMetal(sx, sy, sz, true), glint ? 1 : -1);
        }
      } else {
        const edge = px <= 338.1 || px >= 342.9;
        if (edge) {
          setFramePixel(idx, [0, 0, 0], 0);
        } else {
          const nx = (px - 340.5) / 4.0;
          const nz = Math.sqrt(Math.max(0.15, 1 - nx * nx));
          const glint = Math.abs(px - 339) <= 0.55;
          setFramePixel(idx, glint ? [255, 255, 255] : shadeVictorianMetal(nx, 0, nz, false), glint ? 1 : -1);
        }
      }
    }
  }

  // Quantize only masked bezel/hardware pixels without error bleed outside frameMask.
  const frameIndices = applyAtkinsonEPAPER4(frameRgba, w, h, { contrast: 14, mask: frameMask });
  const compositedIndices = new Uint8Array(pixelCount);
  const outerWhiteMask = new Uint8Array(pixelCount);
  for (let idx = 0; idx < pixelCount; idx++) {
    if (frameMask[idx] === 1) {
      compositedIndices[idx] = solidStamp[idx] >= 0 ? solidStamp[idx] : frameIndices[idx];
    } else {
      const x = idx % w;
      const y = (idx / w) | 0;
      if (Math.hypot((x - cx) / s, (y - cy) / s) > 135) {
        outerWhiteMask[idx] = 1;
      }
    }
  }

  const entry = { frameMask, compositedIndices, outerWhiteMask };
  if (_victorianBezelCache.size >= 8) _victorianBezelCache.clear();
  _victorianBezelCache.set(key, entry);
  return entry;
}

/**
 * Renders a 3D shaded cast-brass/copper Victorian submarine porthole frame
 * (with recessed inner glass shadow, glass sheen, 12 domed rivets, left double-barrel
 * hinge, and right winged dog-latch) around the dithered portrait inside r <= 134,
 * updating `rgba` in place for WYSIWYG preview and returning EPAPER4 indices.
 */
export function composeVictorianPorthole352(rgba, width = PORTHOLE_SIZE, height = PORTHOLE_SIZE, opts = {}) {
  const w = width | 0;
  const h = height | 0;
  const pixelCount = w * h;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const s = Math.min(w, h) / 352;
  const brightness = opts.brightness || 0;
  const contrastVal = Math.max(-200, Math.min(240, opts.contrast || 0));
  const cf = (259 * (contrastVal + 255)) / (255 * (259 - contrastVal));
  const whiteRgb = EPAPER4[1];

  // Step A: Shade & prepare portrait interior inside r <= 135 before Atkinson quantization.
  for (let y = 0; y < h; y++) {
    const gy = (y - cy) / s;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const gx = (x - cx) / s;
      const r = Math.hypot(gx, gy);
      const off = (rowOff + x) * 4;
      if (r > 135) {
        rgba[off] = whiteRgb[0];
        rgba[off + 1] = whiteRgb[1];
        rgba[off + 2] = whiteRgb[2];
        rgba[off + 3] = 255;
        continue;
      }
      let pr = rgba[off];
      let pg = rgba[off + 1];
      let pb = rgba[off + 2];
      if (brightness !== 0 || contrastVal !== 0) {
        pr = (pr + brightness - 128) * cf + 128;
        pg = (pg + brightness - 128) * cf + 128;
        pb = (pb + brightness - 128) * cf + 128;
      }
      if (r >= 123 && r > 0) {
        const tSh = clamp01((r - 123) / 11);
        const dirSh = clamp01((-gx * 0.707 - gy * 0.707) / r);
        const mul = 1 - tSh * dirSh * 0.42;
        pr *= mul;
        pg *= mul;
        pb *= mul;
      }
      if (r >= 116 && r <= 123) {
        const deg = ((Math.atan2(gy, gx) * 180) / Math.PI + 360) % 360;
        if (deg >= 210 && deg <= 242) {
          const radFall = clamp01(1 - Math.abs(r - 119.5) / 3.5);
          const angFall = clamp01(1 - Math.abs(deg - 226) / 16);
          const sheen = radFall * angFall * 55;
          pr += sheen;
          pg += sheen;
          pb += sheen;
        }
      }
      rgba[off] = clamp255(pr);
      rgba[off + 1] = clamp255(pg);
      rgba[off + 2] = clamp255(pb);
      rgba[off + 3] = 255;
    }
  }
  const outIndices = applyAtkinsonEPAPER4(rgba, w, h, { rInner: 135 * s });

  // Step B: Composite lazily cached quantized 3D Victorian metal bezel over portrait interior.
  const { frameMask, compositedIndices, outerWhiteMask } = getCachedVictorianBezel(w, h);
  for (let idx = 0; idx < pixelCount; idx++) {
    if (frameMask[idx] === 1) {
      const ci = compositedIndices[idx];
      outIndices[idx] = ci;
      const pal = EPAPER4[ci];
      const off = idx * 4;
      rgba[off] = pal[0];
      rgba[off + 1] = pal[1];
      rgba[off + 2] = pal[2];
      rgba[off + 3] = 255;
    } else if (outerWhiteMask[idx] === 1) {
      outIndices[idx] = 1;
      const off = idx * 4;
      rgba[off] = whiteRgb[0];
      rgba[off + 1] = whiteRgb[1];
      rgba[off + 2] = whiteRgb[2];
      rgba[off + 3] = 255;
    }
  }
  return outIndices;
}

/**
 * Packs palette indices (0..3) into packed 2-bit MSB-first pixel bytes
 * (4 pixels per byte, row-major).
 */
export function packEPAPER4Bytes(width, height, indices) {
  const pixelCount = width * height;
  if (!indices || indices.length !== pixelCount) {
    throw new RangeError(`Expected ${pixelCount} indices, got ${indices ? indices.length : 0}`);
  }
  const pixelBytes = Math.floor((pixelCount * 2 + 7) / 8);
  const out = new Uint8Array(pixelBytes);
  for (let n = 0; n < pixelCount; n++) {
    out[n >> 2] |= (indices[n] & 3) << ((3 - (n & 3)) * 2);
  }
  return out;
}

/**
 * Packs palette indices (0..3) with Espruino header:
 * - width <= 255 && height <= 255: 3-byte `[width, height, 2]` header (sprites).
 * - width > 255 || height > 255: 4-byte `"FV"` (host Victorian framed)
 *   header `[0x46, 0x56, width & 0xff, (width >> 8) & 0xff]`.
 */
export function packEPAPER4WithHeader(width, height, indices) {
  if (width < 1 || width > 65535 || height < 1 || height > 65535) {
    throw new RangeError(`Image dimensions must fit 1..65535 (got ${width}x${height})`);
  }
  const body = packEPAPER4Bytes(width, height, indices);
  const useFvHeader = width > 255 || height > 255;
  if (useFvHeader && width !== height) {
    throw new RangeError(`Large FV header requires square image (got ${width}x${height})`);
  }
  const hdrLen = useFvHeader ? 4 : 3;
  const out = new Uint8Array(hdrLen + body.length);
  if (useFvHeader) {
    out[0] = 0x46; // 'F'
    out[1] = 0x56; // 'V'
    out[2] = width & 0xff;
    out[3] = (width >> 8) & 0xff;
  } else {
    out[0] = width & 255;
    out[1] = height & 255;
    out[2] = 2;
  }
  out.set(body, hdrLen);
  return out;
}

/**
 * Packs palette indices (0..3) into Espruino's 2-bit MSB-first image buffer.
 */
export function packEspruinoImage2Bit(indices, width, height) {
  return packEPAPER4WithHeader(width, height, indices);
}

export function unpackEspruinoImage2Bit(bytes) {
  if (!bytes || bytes.length < 3) {
    throw new RangeError("Packed Espruino image must have at least 3 header bytes");
  }
  if (bytes.length >= 4 && bytes[0] === 0x46 && bytes[1] === 0x56) {
    const fvDim = bytes[2] | (bytes[3] << 8);
    const fvCount = fvDim * fvDim;
    const fvExpected = 4 + Math.floor((fvCount * 2 + 7) / 8);
    if (fvDim > 255 || (bytes[2] !== 2 && bytes.length >= fvExpected)) {
      if (bytes.length < fvExpected) {
        throw new RangeError(`Truncated FV 2bpp image: expected ${fvExpected} bytes, got ${bytes.length}`);
      }
      const indices = new Uint8Array(fvCount);
      for (let n = 0; n < fvCount; n++) {
        indices[n] = (bytes[4 + (n >> 2)] >> ((3 - (n & 3)) * 2)) & 3;
      }
      return { width: fvDim, height: fvDim, bpp: 2, indices, framed: true };
    }
  }
  const width = bytes[0];
  const height = bytes[1];
  const bpp = bytes[2];
  if (bpp !== 2) {
    throw new Error(`Unsupported Espruino bpp=${bpp}; expected 2`);
  }
  const pixelCount = width * height;
  const expectedLen = 3 + Math.floor((pixelCount * 2 + 7) / 8);
  if (bytes.length < expectedLen) {
    throw new RangeError(`Truncated 2bpp image: expected ${expectedLen} bytes, got ${bytes.length}`);
  }
  const indices = new Uint8Array(pixelCount);
  for (let n = 0; n < pixelCount; n++) {
    indices[n] = (bytes[3 + (n >> 2)] >> ((3 - (n & 3)) * 2)) & 3;
  }
  return { width, height, bpp, indices, framed: false };
}

/**
 * Encodes a 352x352 palette index grid as a raw uncompressed 30,980-byte FV payload.
 */
export function encodePortraitPayload(indices) {
  const rawBytes = packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, indices);
  return {
    rawBytes,
    wireBytes: rawBytes,
    compressed: false,
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
  };
}

/**
 * Builds the `fugu_sprites.bin` Flash pack read by firmware via slice-based
 * `Storage.read("fugu_sprites.bin", off, len)` calls into `Uint8Array` views
 * for 2-bit `Graphics.drawImage` descriptors.
 * Layout:
 *   0..3  : "FGSP"
 *   4     : version (1)
 *   5     : spriteCount
 *   6..   : table of spriteCount * 6 bytes [uint32LE offset, uint16LE length]
 *   data  : concatenated packed Espruino 2-bit image chunks
 */
export function buildSpritesPack(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 64) {
    throw new RangeError("Sprite pack requires 1..64 sprite entries");
  }
  const chunks = entries.map((entry) => {
    if (entry.packed instanceof Uint8Array) return entry.packed;
    return packEspruinoImage2Bit(entry.indices, entry.width, entry.height);
  });

  const count = chunks.length;
  const headerSize = 6 + count * 6;
  const totalData = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(headerSize + totalData);
  for (let i = 0; i < 4; i++) {
    out[i] = SPRITES_PACK_MAGIC.charCodeAt(i);
  }
  out[4] = 1;
  out[5] = count;

  let cursor = headerSize;
  for (let i = 0; i < count; i++) {
    const chunk = chunks[i];
    const tOff = 6 + i * 6;
    out[tOff] = cursor & 0xff;
    out[tOff + 1] = (cursor >>> 8) & 0xff;
    out[tOff + 2] = (cursor >>> 16) & 0xff;
    out[tOff + 3] = (cursor >>> 24) & 0xff;
    out[tOff + 4] = chunk.length & 0xff;
    out[tOff + 5] = (chunk.length >>> 8) & 0xff;
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

export function parseSpritesPackIndex(bytes) {
  if (!bytes || bytes.length < 6) throw new Error("Sprite pack too short");
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== SPRITES_PACK_MAGIC.charCodeAt(i)) {
      throw new Error("Invalid FGSP magic header");
    }
  }
  const version = bytes[4];
  const count = bytes[5];
  if (bytes.length < 6 + count * 6) throw new Error("Truncated FGSP index table");
  const entries = [];
  for (let i = 0; i < count; i++) {
    const tOff = 6 + i * 6;
    const offset =
      (bytes[tOff] | (bytes[tOff + 1] << 8) | (bytes[tOff + 2] << 16) | (bytes[tOff + 3] << 24)) >>> 0;
    const length = bytes[tOff + 4] | (bytes[tOff + 5] << 8);
    if (offset < 6 + count * 6 || offset + length > bytes.length) {
      throw new Error(`Sprite ${i} out of bounds (${offset}+${length})`);
    }
    entries.push({
      index: i,
      offset,
      length,
      width: bytes[offset],
      height: bytes[offset + 1],
      bpp: bytes[offset + 2],
    });
  }
  return { version, count, entries };
}

/**
 * Draws a crisp simulated visitor portrait when no webcam feed is used.
 */
export function drawVisitorPortrait(ctx, styleId = "alex", w = 250, h = 250) {
  ctx.save();
  const bgGrad = ctx.createLinearGradient(0, 0, w, h);
  if (styleId === "maya") {
    bgGrad.addColorStop(0, "#E4E1DA");
    bgGrad.addColorStop(1, "#9B8E82");
  } else if (styleId === "sam") {
    bgGrad.addColorStop(0, "#EFEAE0");
    bgGrad.addColorStop(1, "#A89B8C");
  } else {
    bgGrad.addColorStop(0, "#EDE9E2");
    bgGrad.addColorStop(1, "#A39588");
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  const cx = w * 0.46;
  const shoulderGrad = ctx.createLinearGradient(cx - 80, h * 0.65, cx + 80, h);
  if (styleId === "maya") {
    shoulderGrad.addColorStop(0, "#3D322E");
    shoulderGrad.addColorStop(1, "#1F1917");
  } else if (styleId === "sam") {
    shoulderGrad.addColorStop(0, "#4A433D");
    shoulderGrad.addColorStop(1, "#26211E");
  } else {
    shoulderGrad.addColorStop(0, "#DC4B36");
    shoulderGrad.addColorStop(0.55, "#B33022");
    shoulderGrad.addColorStop(1, "#701C14");
  }
  ctx.fillStyle = shoulderGrad;
  ctx.beginPath();
  ctx.moveTo(cx - 95, h + 6);
  ctx.quadraticCurveTo(cx - 80, h * 0.68, cx - 22, h * 0.64);
  ctx.lineTo(cx + 24, h * 0.64);
  ctx.quadraticCurveTo(cx + 76, h * 0.68, cx + 84, h + 6);
  ctx.closePath();
  ctx.fill();

  const skinBase =
    styleId === "maya"
      ? ["#E4B693", "#B97D56"]
      : styleId === "sam"
        ? ["#C98C62", "#9A623F"]
        : ["#F6C9A6", "#CF9068"];
  ctx.fillStyle = skinBase[0];
  ctx.beginPath();
  ctx.roundRect(cx - 18, h * 0.51, 36, 44, 12);
  ctx.fill();

  if (styleId === "maya") {
    ctx.fillStyle = "#261B17";
    ctx.beginPath();
    ctx.ellipse(cx, h * 0.39, 54, 62, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const faceGrad = ctx.createRadialGradient(cx - 14, h * 0.32, 6, cx, h * 0.39, 58);
  faceGrad.addColorStop(0, "#FFE2C8");
  faceGrad.addColorStop(0.6, skinBase[0]);
  faceGrad.addColorStop(1, skinBase[1]);
  ctx.fillStyle = faceGrad;
  ctx.beginPath();
  ctx.ellipse(cx, h * 0.39, 44, 52, 0, 0, Math.PI * 2);
  ctx.fill();

  for (const dx of [-16, 16]) {
    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath();
    ctx.ellipse(cx + dx, h * 0.37, 7.5, 5.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#2A1E1A";
    ctx.beginPath();
    ctx.arc(cx + dx, h * 0.37, 3.8, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = "#9B2C24";
  ctx.beginPath();
  ctx.moveTo(cx - 16, h * 0.49);
  ctx.quadraticCurveTo(cx, h * 0.51, cx + 16, h * 0.49);
  ctx.quadraticCurveTo(cx, h * 0.62, cx - 16, h * 0.49);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = styleId === "sam" ? "#E04433" : "#3B261E";
  ctx.beginPath();
  ctx.ellipse(cx, h * 0.25, 47, 28, -0.05, Math.PI, Math.PI * 2);
  ctx.fill();

  const hx = w * 0.8;
  const hy = h * 0.72;
  ctx.save();
  ctx.translate(hx, hy);
  ctx.rotate(-0.18);
  ctx.fillStyle = skinBase[0];
  ctx.beginPath();
  ctx.roundRect(-14, -8, 28, 28, 10);
  ctx.fill();
  for (const [fx, fy, fh] of [[-11, -24, 20], [-4, -29, 24], [3.5, -28, 23], [10.5, -22, 18]]) {
    ctx.beginPath();
    ctx.roundRect(fx - 3, fy, 6, fh, 3);
    ctx.fill();
  }
  ctx.restore();
  ctx.restore();
}

/**
 * Draws any of the 5 selectable 4-color Reef Stickers into a square target canvas.
 */
export function drawReefSticker(ctx, stickerId = "happy-fugu", w = 250, h = 250, sprites = null) {
  ctx.save();
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const minS = Math.min(w, h);
  const scale = minS / 240;

  ctx.fillStyle = "#FFCC33";
  for (let a = 0; a < 18; a++) {
    const ang = (a * Math.PI * 2) / 18;
    const rx = cx + Math.cos(ang) * (minS * 0.42);
    const ry = cy + Math.sin(ang) * (minS * 0.42);
    ctx.beginPath();
    ctx.arc(rx, ry, 2.8 * scale, 0, Math.PI * 2);
    ctx.fill();
  }

  const fuguNormal = (sprites && sprites.cruisingImg) || _spriteCache.get('cruising{"noBubbles":true}');
  const fuguPuffed = (sprites && sprites.puffedImg) || _spriteCache.get("puffed{}");

  if (stickerId === "happy-fugu" || stickerId === "fugu") {
    if (fuguNormal) {
      const s = minS * 0.72;
      ctx.drawImage(fuguNormal, cx - s / 2 + 8 * scale, cy - s / 2 + 4 * scale, s, s);
    }
    for (const [bx, by, br] of [[42, 92, 8], [32, 62, 5.5], [46, 36, 10]]) {
      ctx.fillStyle = "#FFFFFF";
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 2.6 * scale;
      ctx.beginPath();
      ctx.arc(bx * scale, by * scale, br * scale, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else if (stickerId === "puffed-fugu" || stickerId === "puffed") {
    ctx.save();
    ctx.translate(cx, cy);
    for (let i = 0; i < 16; i++) {
      const ang = (i * Math.PI * 2) / 16;
      ctx.strokeStyle = i % 2 === 0 ? "#DB3727" : "#FFCC33";
      ctx.lineWidth = 3.5 * scale;
      ctx.beginPath();
      ctx.moveTo(Math.cos(ang) * 74 * scale, Math.sin(ang) * 74 * scale);
      ctx.lineTo(Math.cos(ang) * 102 * scale, Math.sin(ang) * 102 * scale);
      ctx.stroke();
    }
    ctx.restore();
    if (fuguPuffed) {
      const s = minS * 0.8;
      ctx.drawImage(fuguPuffed, cx - s / 2, cy - s / 2, s, s);
    }
  } else if (stickerId === "starfish") {
    ctx.save();
    ctx.translate(cx, cy + 4 * scale);
    ctx.scale(scale, scale);
    ctx.fillStyle = "#FFCC33";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 5;
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? 86 : 42;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#DB3727";
    ctx.beginPath(); ctx.arc(-26, 6, 8, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(26, 6, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#000000";
    ctx.beginPath(); ctx.arc(-15, -10, 6.5, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(15, -10, 6.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath(); ctx.arc(-17, -12, 2.2, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(13, -12, 2.2, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.arc(0, 2, 13, 0.2, Math.PI - 0.2); ctx.stroke();
    ctx.restore();
  } else if (stickerId === "pearl-clam") {
    ctx.save();
    ctx.translate(cx, cy + 12 * scale);
    ctx.scale(scale, scale);
    ctx.fillStyle = "#DB3727";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(-78, -4);
    ctx.bezierCurveTo(-86, -86, 86, -86, 78, -4);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = "#FFCC33";
    ctx.lineWidth = 3;
    for (const dx of [-36, -18, 0, 18, 36]) {
      ctx.beginPath();
      ctx.moveTo(dx * 0.4, -6);
      ctx.lineTo(dx * 1.4, -66);
      ctx.stroke();
    }
    const pg = ctx.createRadialGradient(-10, -24, 4, 0, -14, 34);
    pg.addColorStop(0, "#FFFFFF");
    pg.addColorStop(0.7, "#FFF3C4");
    pg.addColorStop(1, "#FFCC33");
    ctx.fillStyle = pg;
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(0, -14, 32, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.beginPath(); ctx.arc(-11, -25, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#FFCC33";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(-84, 6);
    ctx.quadraticCurveTo(0, 62, 84, 6);
    ctx.quadraticCurveTo(0, 18, -84, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  } else if (stickerId === "crab") {
    ctx.save();
    ctx.translate(cx, cy + 12 * scale);
    ctx.scale(scale, scale);
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const s of [-1, 1]) {
      for (const [y0, dx, y1] of [[8, 82, 24], [18, 86, 44], [26, 72, 62]]) {
        ctx.beginPath();
        ctx.moveTo(s * 42, y0);
        ctx.lineTo(s * dx, y1 - 8);
        ctx.lineTo(s * (dx + 8), y1);
        ctx.stroke();
      }
    }
    ctx.fillStyle = "#DB3727";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4.5;
    for (const s of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(s * 60, -44, 24, s < 0 ? 0.8 : Math.PI * 0.75, s < 0 ? Math.PI * 2.25 : Math.PI * 2.15);
      ctx.lineTo(s * 60, -44);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(s * 38, -8);
      ctx.lineTo(s * 54, -26);
      ctx.stroke();
    }
    ctx.fillStyle = "#DB3727";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 5;
    ctx.beginPath(); ctx.ellipse(0, 12, 54, 38, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#FFCC33";
    ctx.beginPath(); ctx.ellipse(0, 22, 34, 18, 0, 0, Math.PI * 2); ctx.fill();
    for (const s of [-1, 1]) {
      ctx.strokeStyle = "#000000";
      ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(s * 18, -22); ctx.lineTo(s * 22, -40); ctx.stroke();
      ctx.fillStyle = "#FFFFFF";
      ctx.lineWidth = 3.5;
      ctx.beginPath(); ctx.arc(s * 22, -46, 12, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = "#000000";
      ctx.beginPath(); ctx.arc(s * 22, -46, 5.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.arc(0, 4, 14, 0.2, Math.PI - 0.2); ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

/**
 * Generates the 11-entry FGSP binary pack (`fugu_sprites.bin`) in the browser from SVG sprites
 * and Reef Stickers (50,441 B total):
 * - 0..2: 88x88 2-bit Fugu poses (1,939 B each)
 * - 3..7: 176x176 2-bit Reef Stickers (7,747 B each)
 * - 8..10: 88x88 2-bit Fugu opacity masks for poses 0..2 (1,939 B each)
 */
export async function generateBrowserSpritesPack(documentObj = typeof document !== "undefined" ? document : null) {
  if (!documentObj) throw new Error("Canvas sprite generation requires a DOM document");
  const cruisingNoBubbles = await loadFuguSprite("cruising", { noBubbles: true });
  const puffedImg = await loadFuguSprite("puffed", {});
  const fuguImgs = [
    cruisingNoBubbles,
    await loadFuguSprite("professor", { flipX: true }),
    await loadFuguSprite("champion", {}),
  ];

  const fuguCanvas = documentObj.createElement("canvas");
  fuguCanvas.width = SPRITE_SIZE;
  fuguCanvas.height = SPRITE_SIZE;
  const fuguCtx = fuguCanvas.getContext("2d", { willReadFrequently: true });

  const fuguEntries = [];
  const maskEntries = [];
  const pixelCount = SPRITE_SIZE * SPRITE_SIZE;
  for (const img of fuguImgs) {
    fuguCtx.clearRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
    fuguCtx.drawImage(img, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
    const rgba = fuguCtx.getImageData(0, 0, SPRITE_SIZE, SPRITE_SIZE).data;
    const maskIdx = new Uint8Array(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      maskIdx[p] = rgba[p * 4 + 3] >= 128 ? 1 : 0;
    }
    maskEntries.push({
      packed: packEspruinoImage2Bit(maskIdx, SPRITE_SIZE, SPRITE_SIZE),
    });

    fuguCtx.fillStyle = "#FFFFFF";
    fuguCtx.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
    fuguCtx.drawImage(img, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
    const indices = applyAtkinsonEPAPER4(fuguCtx, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
    fuguEntries.push({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices,
    });
  }

  const stickerCanvas = documentObj.createElement("canvas");
  stickerCanvas.width = STICKER_SPRITE_SIZE;
  stickerCanvas.height = STICKER_SPRITE_SIZE;
  const stickerCtx = stickerCanvas.getContext("2d", { willReadFrequently: true });
  const stickerSprites = { cruisingImg: cruisingNoBubbles, puffedImg };
  const stickerEntries = REEF_STICKERS.map((s) => {
    drawReefSticker(stickerCtx, s.id, STICKER_SPRITE_SIZE, STICKER_SPRITE_SIZE, stickerSprites);
    const indices = applyAtkinsonEPAPER4(stickerCtx, 0, 0, STICKER_SPRITE_SIZE, STICKER_SPRITE_SIZE);
    return {
      width: STICKER_SPRITE_SIZE,
      height: STICKER_SPRITE_SIZE,
      indices,
    };
  });

  return buildSpritesPack([...fuguEntries, ...stickerEntries, ...maskEntries]);
}
