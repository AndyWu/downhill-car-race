// Procedural, tileable PBR texture baking (albedo sRGB, tangent normal, ORM = AO/Rough/Metal).
// Everything is generated at startup in plain JS typed arrays => fully offline, deterministic.
import * as THREE from 'three';
import { fbm, vnoise, worley, hash2, clamp, mix, smoothstep } from './noise.js';

const cache = new Map();

function makeTex(data, w, h, srgb, aniso) {
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = aniso;
  t.needsUpdate = true;
  return t;
}

/**
 * shade(u,v,c): fill c.{r,g,b (sRGB 0..1), a, h (0..1), rough, ao, metal}
 * returns { map, normalMap, ormMap }
 */
function bake(name, size, shade, { normalStrength = 3, aniso = 8, needsOrm = true } = {}) {
  const key = name + size;
  if (cache.has(key)) return cache.get(key);
  const N = size, n = N * N;
  const alb = new Uint8ClampedArray(n * 4), orm = new Uint8ClampedArray(n * 4), nrm = new Uint8ClampedArray(n * 4);
  const hgt = new Float32Array(n);
  const c = {};
  for (let j = 0; j < N; j++) {
    const v = j / N;
    for (let i = 0; i < N; i++) {
      const u = i / N;
      c.r = c.g = c.b = 0.5; c.a = 1; c.h = 0.5; c.rough = 0.8; c.ao = 1; c.metal = 0;
      shade(u, v, c);
      const k = j * N + i, p = k * 4;
      alb[p] = c.r * 255; alb[p + 1] = c.g * 255; alb[p + 2] = c.b * 255; alb[p + 3] = c.a * 255;
      orm[p] = c.ao * 255; orm[p + 1] = c.rough * 255; orm[p + 2] = c.metal * 255; orm[p + 3] = Math.min(255, Math.max(0, c.h * 255)); // height (for parallax)
      hgt[k] = c.h;
    }
  }
  const S = normalStrength * N / 256 * 4;
  for (let j = 0; j < N; j++) {
    const jm = ((j - 1 + N) % N) * N, jp = ((j + 1) % N) * N, jc = j * N;
    for (let i = 0; i < N; i++) {
      const im = (i - 1 + N) % N, ip = (i + 1) % N;
      const gx = (hgt[jc + ip] - hgt[jc + im]) * S;
      const gy = (hgt[jp + i] - hgt[jm + i]) * S;
      const il = 1 / Math.sqrt(gx * gx + gy * gy + 1);
      const p = (jc + i) * 4;
      nrm[p] = (-gx * il * 0.5 + 0.5) * 255;
      nrm[p + 1] = (-gy * il * 0.5 + 0.5) * 255;
      nrm[p + 2] = (il * 0.5 + 0.5) * 255;
      nrm[p + 3] = 255;
    }
  }
  const out = {
    map: makeTex(new Uint8Array(alb.buffer), N, N, true, aniso),
    normalMap: makeTex(new Uint8Array(nrm.buffer), N, N, false, aniso),
    ormMap: needsOrm ? makeTex(new Uint8Array(orm.buffer), N, N, false, aniso) : null,
  };
  out.map.name = name + '_albedo'; out.normalMap.name = name + '_normal';
  if (out.ormMap) out.ormMap.name = name + '_orm';
  cache.set(key, out);
  return out;
}

/**
 * Paints tapered, curved strokes (grass blades, corn leaves) into wrapping buffers. Each stroke has its own depth, so nearer strokes cover farther ones.
 * returns { h: height 0..1 (0 = gap), t: position along the stroke 0..1, id: random id per stroke, e: 0 centre .. 1 edge }
 */
function strokes(N, count, seed, make) {
  const h = new Float32Array(N * N), t = new Float32Array(N * N), id = new Float32Array(N * N), e = new Float32Array(N * N);
  let q = seed >>> 0; const R = () => { q = (Math.imul(q, 1664525) + 1013904223) >>> 0; return q / 4294967296; };
  const o = {};
  for (let i = 0; i < count; i++) {
    make(i / count, R, o);   // o: x, y (0..1 start), dx, dy (0..1 direction), bx, by (bend, 0..1), w (half width 0..1), z (base height), r (rise along the stroke)
    const rid = R(), len = Math.hypot(o.dx, o.dy) + 0.5 * Math.hypot(o.bx, o.by), n = Math.max(3, Math.ceil(len * N * 1.6)), wp = o.w * N;
    for (let k = 0; k <= n; k++) {
      const s = k / n, x = (o.x + o.dx * s + o.bx * s * s) * N, y = (o.y + o.dy * s + o.by * s * s) * N, w = Math.max(0.55, wp * Math.min(1, (0.35 + s * 2.2)) * Math.pow(1 - s, 0.6)), z = o.z + o.r * s;
      const tx = o.dx + 2 * o.bx * s, ty = o.dy + 2 * o.by * s, tl = Math.hypot(tx, ty) || 1, m = Math.ceil(w);
      for (let j = -m; j <= m; j++) for (let l = -m; l <= m; l++) {
        const px = Math.floor(x) + l, py = Math.floor(y) + j, d = Math.abs(((px + 0.5 - x) * -ty + (py + 0.5 - y) * tx) / tl), al = Math.abs(((px + 0.5 - x) * tx + (py + 0.5 - y) * ty) / tl);
        if (d > w || al > 1) continue;
        const p = (((py % N) + N) % N) * N + (((px % N) + N) % N), zz = z * (1 - 0.25 * (d / w) * (d / w));
        if (zz > h[p]) { h[p] = zz; t[p] = s; id[p] = rid; e[p] = d / w; }
      }
    }
  }
  return { h, t, id, e };
}

const wrapd = (d) => d - Math.round(d);
const set = (c, r, g, b) => { c.r = r; c.g = g; c.b = b; };
const lerp3 = (c, r1, g1, b1, r2, g2, b2, t) => { c.r = mix(r1, r2, t); c.g = mix(g1, g2, t); c.b = mix(b1, b2, t); };
const mul = (c, k) => { c.r *= k; c.g *= k; c.b *= k; };
const W = {};

export const RECIPES = {
  // ---------------------------------------------------------------- dirt road with tyre ruts + pebbles
  dirtRoad(size, aniso) {
    return bake('dirtRoad', size, (u, v, c) => {
      const uu = u + (vnoise(v * 6, 0.5, 6, 1, 5) - 0.5) * 0.05;
      const n1 = fbm(u, v, 4, 4, 5, 1), n2 = fbm(u, v, 24, 24, 3, 2), grain = vnoise(u * size / 3, v * size / 3, size / 3, size / 3, 3);
      const d1 = wrapd(uu - 0.25) / 0.06, d2 = wrapd(uu - 0.75) / 0.06;
      const rut = Math.max(Math.exp(-d1 * d1), Math.exp(-d2 * d2));
      let h = 0.58 - rut * 0.2 + n1 * 0.22 + n2 * 0.08 + grain * 0.04;
      lerp3(c, 0.43, 0.33, 0.22, 0.3, 0.22, 0.145, n1);
      const dust = smoothstep(0.58, 0.8, n2) * (1 - rut) * 0.35;
      c.r = mix(c.r, 0.55, dust); c.g = mix(c.g, 0.45, dust); c.b = mix(c.b, 0.33, dust);
      c.r = mix(c.r, 0.3, rut * 0.35); c.g = mix(c.g, 0.22, rut * 0.35); c.b = mix(c.b, 0.15, rut * 0.35);
      mul(c, 0.85 + grain * 0.3);
      let rough = 0.94 - rut * 0.14 + (grain - 0.5) * 0.08, ao = 0.75 + clamp(h - 0.3) * 0.35;
      worley(u, v, 26, 11, W);
      if (W.id < 0.18) {
        const rad = 0.1 + 0.16 * (W.id / 0.18);
        const q = W.f1 / rad;
        if (q < 1) {
          const dome = Math.sqrt(1 - q * q);
          const tone = 0.55 + 0.7 * hash2(Math.floor(W.id * 1e4), 3, 4);
          const g = 0.46 * tone;
          c.r = mix(c.r, g * 1.04, dome > 0.15 ? 1 : dome / 0.15); c.g = mix(c.g, g, dome > 0.15 ? 1 : dome / 0.15); c.b = mix(c.b, g * 0.92, dome > 0.15 ? 1 : dome / 0.15);
          h += dome * 0.12; rough = 0.86;
        } else if (q < 1.5) ao *= 0.8 + (q - 1) * 0.4;
      }
      c.h = h; c.rough = rough; c.ao = ao;
    }, { normalStrength: 4, aniso });
  },

  // ---------------------------------------------------------------- wet mud
  mud(size, aniso) {
    return bake('mud', size, (u, v, c) => {
      // two tyre ruts along V (u = .3/.7) with herringbone tread pressed in; rut floors hold standing water
      const uu = u + (vnoise(v * 5, 0.5, 5, 1, 35) - 0.5) * 0.06;
      const d1 = wrapd(uu - 0.3) / 0.075, d2 = wrapd(uu - 0.7) / 0.075;
      const rA = Math.exp(-d1 * d1), rB = Math.exp(-d2 * d2), rut = Math.max(rA, rB);
      const dd = rA > rB ? d1 : d2;
      const tread = smoothstep(0.42, 0.58, ((v * 14 + Math.abs(dd) * 2.4) % 1 + 1) % 1) * smoothstep(0.15, 0.6, rut);
      const wet = smoothstep(0.52, 0.64, fbm(u, v, 3, 3, 4, 31));
      const lumps = fbm(u, v, 8, 8, 5, 32);
      const ridges = 1 - Math.abs(2 * fbm(u, v, 5, 5, 3, 33) - 1);
      const grain = vnoise(u * size / 4, v * size / 4, size / 4, size / 4, 34);
      let h = 0.58 + lumps * 0.26 + ridges * 0.14 + grain * 0.025;
      h = mix(h, 0.42 + fbm(u, v, 20, 20, 2, 35) * 0.03, wet * 0.8);
      h -= rut * 0.36 + tread * rut * 0.07;
      const wetMask = Math.max(wet, smoothstep(0.4, 0.95, rut));
      lerp3(c, 0.27, 0.185, 0.11, 0.38, 0.275, 0.17, lumps);
      c.r = mix(c.r, 0.16, wetMask * 0.8); c.g = mix(c.g, 0.115, wetMask * 0.8); c.b = mix(c.b, 0.075, wetMask * 0.8);
      worley(u, v, 40, 36, W);
      let rough = mix(0.84, 0.2, wetMask) + (grain - 0.5) * 0.16;
      if (W.id < 0.12 && W.f1 < 0.3) { const d = Math.sqrt(1 - (W.f1 / 0.3) ** 2); h += d * 0.12; c.r = mix(c.r, 0.36, d * 0.7); c.g = mix(c.g, 0.31, d * 0.7); c.b = mix(c.b, 0.26, d * 0.7); rough = 0.6; }
      c.h = clamp(h); c.rough = clamp(rough, 0.08, 1); c.ao = 0.5 + 0.5 * clamp(h * 1.5 + 0.1);
    }, { normalStrength: 3.2, aniso });
  },

  // ---------------------------------------------------------------- gravel: grey/brown stones with dark soil in the gaps
  gravel(size, aniso) {
    return bake('gravel', size, (u, v, c) => {
      // dirt-dominant ground (matches dirtRoad) with sparse loose stones scattered as a masked overlay
      const n1 = fbm(u, v, 4, 4, 5, 171), grain = vnoise(u * size / 3, v * size / 3, size / 3, size / 3, 172);
      lerp3(c, 0.4, 0.31, 0.205, 0.29, 0.215, 0.14, n1);
      mul(c, 0.85 + grain * 0.3);
      let h = 0.4 + n1 * 0.2 + grain * 0.04, ao = 0.8 + 0.2 * n1, rough = 0.94;
      const layer = (f, seed, cover, rmin, rmax, hgt) => {
        worley(u, v, f, seed, W);
        const id = W.id, k = Math.floor(id * 1e4);
        if (hash2(k, 21, seed) > cover) return;
        const rad = rmin + (rmax - rmin) * hash2(k, 5, seed);
        const q = W.f1 / rad;
        if (q >= 1.12) return;
        const pick = hash2(k, 9, seed);
        let r, g, b;
        if (pick < 0.35) { r = 0.33; g = 0.32; b = 0.3; }
        else if (pick < 0.65) { r = 0.4; g = 0.33; b = 0.25; }
        else if (pick < 0.88) { r = 0.22; g = 0.21; b = 0.2; }
        else { r = 0.44; g = 0.41; b = 0.36; }
        const t = 0.75 + 0.5 * hash2(k, 11, seed);
        const dome = q < 1 ? Math.sqrt(1 - q * q) : 0;
        const e = smoothstep(0.0, 0.2, dome);
        c.r = mix(c.r, r * t, e); c.g = mix(c.g, g * t, e); c.b = mix(c.b, b * t, e);
        h += dome * hgt * (0.5 + 0.5 * pick);
        ao = q < 1 ? mix(ao, 0.75 + 0.25 * dome, e) : ao * (0.82 + 0.18 * (q - 1) / 0.12); // contact shadow ring
        rough = mix(rough, 0.7 + 0.2 * pick, e);
      };
      layer(9, 166, 0.16, 0.18, 0.5, 0.55);   // few big stones
      layer(21, 162, 0.17, 0.2, 0.55, 0.4);  // medium
      layer(46, 164, 0.2, 0.25, 0.6, 0.25); // small chips
      mul(c, 0.92 + 0.16 * vnoise(u * 128, v * 128, 128, 128, 165));
      c.h = clamp(h); c.rough = rough; c.ao = ao;
    }, { normalStrength: 3.2, aniso });
  },

  // ---------------------------------------------------------------- tileable ripple normal for water
  waterNormal(size, aniso) {
    return bake('waterNormal', size, (u, v, c) => {
      const a = fbm(u, v, 5, 5, 5, 41, 0.55);
      const r = Math.sin((u * 6 + fbm(u, v, 3, 3, 3, 42) * 1.5) * Math.PI * 2) * 0.5 + 0.5;
      c.h = a * 0.8 + r * 0.04; set(c, 0.1, 0.1, 0.1);
    }, { normalStrength: 2.2, aniso, needsOrm: false });
  },

  // ---------------------------------------------------------------- fractured rock
  rock(size, aniso) {
    return bake('rock', size, (u, v, c) => {
      const wu = u + (fbm(u, v, 4, 4, 3, 55) - 0.5) * 0.1, wv = v + (fbm(u, v, 4, 4, 3, 56) - 0.5) * 0.1;
      worley(wu, wv, 6, 51, W);
      const crack = 0.4 + 0.6 * smoothstep(0.0, 0.2, W.f2 - W.f1);
      const strata = Math.sin((v + fbm(u, v, 3, 3, 3, 52) * 0.25) * Math.PI * 2 * 9) * 0.5 + 0.5;
      const fine = fbm(u, v, 12, 12, 5, 53), grit = vnoise(u * 96, v * 96, 96, 96, 57);
      const h = crack * 0.35 + fine * 0.45 + W.id * 0.15 + grit * 0.05;
      const tone = 0.8 + (W.id - 0.5) * 0.25 + (fine - 0.5) * 0.7 + (grit - 0.5) * 0.15;
      set(c, 0.42 * tone, 0.39 * tone, 0.35 * tone);
      c.r += strata * 0.04; c.g += strata * 0.025;
      const lich = smoothstep(0.6, 0.74, fbm(u, v, 7, 7, 3, 54)) * 0.5;
      c.r = mix(c.r, 0.40, lich); c.g = mix(c.g, 0.45, lich); c.b = mix(c.b, 0.23, lich);
      mul(c, 0.6 + 0.4 * crack);
      c.h = h; c.rough = 0.9 - fine * 0.15; c.ao = 0.55 + 0.45 * crack;
    }, { normalStrength: 4.2, aniso });
  },

  // ---------------------------------------------------------------- sand with wind ripples
  sand(size, aniso) {
    return bake('sand', size, (u, v, c) => {
      const warp = fbm(u, v, 3, 3, 3, 61);
      const ph = (v + warp * 0.14 + (fbm(u, v, 8, 2, 2, 63) - 0.5) * 0.02) * Math.PI * 2 * 10;
      const rip = 1 - Math.abs(Math.sin(ph));
      const grain = vnoise(u * size / 2, v * size / 2, size / 2, size / 2, 62);
      const lowf = fbm(u, v, 5, 5, 4, 64);
      lerp3(c, 0.65, 0.54, 0.38, 0.83, 0.72, 0.52, rip);
      mul(c, 0.86 + lowf * 0.28);
      if (grain > 0.93) mul(c, 1.14);
      c.h = rip * 0.4 + lowf * 0.25 + grain * 0.06; c.rough = 0.95; c.ao = 0.7 + rip * 0.3;
    }, { normalStrength: 2.4, aniso });
  },

  // ---------------------------------------------------------------- muted grass ground
  grass(size, aniso) {
    if (cache.has('grass' + size)) return cache.get('grass' + size);
    const N = size, B = strokes(N, Math.round(N * N / 11), 71, (k, R, o) => {   // short blades lying in every direction, the top layer brightest
      const a = R() * Math.PI * 2, l = 0.02 + R() * 0.026, c = (R() - 0.5) * 0.02;
      o.x = R(); o.y = R(); o.dx = Math.cos(a) * l; o.dy = Math.sin(a) * l; o.bx = -Math.sin(a) * c; o.by = Math.cos(a) * c; o.w = 0.0036; o.z = 0.12 + k * 0.45; o.r = 0.4;
    });
    return bake('grass', size, (u, v, c) => {
      const p = Math.round(v * N) * N + Math.round(u * N), h = B.h[p], id = B.id[p];
      const clump = fbm(u, v, 8, 8, 4, 71), dry = fbm(u, v, 3, 3, 3, 73), soil = smoothstep(0.66, 0.8, fbm(u, v, 5, 5, 3, 74)) * (1 - 0.6 * h);
      lerp3(c, 0.2, 0.29, 0.1, 0.34, 0.4, 0.16, clamp(clump * 0.7 + id * 0.45));
      const dr = clamp(smoothstep(0.45, 0.72, dry) * 0.5 + (id > 0.86 ? 0.55 : 0));
      c.r = mix(c.r, 0.48, dr); c.g = mix(c.g, 0.42, dr); c.b = mix(c.b, 0.22, dr);
      c.r = mix(c.r, 0.3, soil); c.g = mix(c.g, 0.23, soil); c.b = mix(c.b, 0.15, soil);
      mul(c, 0.5 + 0.72 * h);
      c.h = h * 0.8 + clump * 0.2; c.rough = 0.88; c.ao = 0.45 + 0.6 * h;
    }, { normalStrength: 0.85, aniso });
  },
  // ---------------------------------------------------------------- street and building surfaces (layouts match the flat fallbacks in scene/materials.js)
  cobbles(size, aniso) {
    const N = 12;   // rows / setts per tile (even, so the half-sett offset tiles)
    return bake('cobbles', size, (u, v, c) => {
      const wu = u + (vnoise(u * 14, v * 14, 14, 14, 301) - 0.5) * 0.012, wv = v + (vnoise(u * 14, v * 14, 14, 14, 302) - 0.5) * 0.012;
      const rv = wv * N, row0 = Math.floor(rv), row = ((row0 % N) + N) % N, cu = wu * N + (row % 2) * 0.5 + (hash2(row, 3, 303) - 0.5) * 0.3, ci = Math.floor(cu), cell = ((ci % N) + N) % N;
      const a = hash2(cell, row, 304), b = hash2(cell, row, 305), d = hash2(cell, row, 306);
      const gx = 0.05 + a * 0.035, gy = 0.05 + b * 0.035, x = Math.abs(cu - ci - 0.5) * 2, y = Math.abs(rv - row0 - 0.5) * 2;
      const dx = Math.max(0, x - (0.72 - gx)) / 0.28, dy = Math.max(0, y - (0.72 - gy)) / 0.28, r = Math.sqrt(dx * dx + dy * dy);   // rounded-corner sett
      const top = 1 - smoothstep(0.62, 0.98, r), dome = 1 - 0.22 * (x * x + y * y);
      const g = fbm(u, v, 32, 32, 3, 307), f = vnoise(u * 160, v * 160, 160, 160, 308), dirt = fbm(u, v, 4, 4, 3, 309);
      lerp3(c, 0.4, 0.385, 0.36, 0.6, 0.575, 0.53, a * 0.75 + g * 0.3);
      if (d > 0.9) { c.r *= 1.03; c.g *= 0.97; c.b *= 0.91; } else if (d < 0.14) mul(c, 0.87);
      mul(c, 0.86 + f * 0.22);
      const jr = 0.35 + dirt * 0.12, jg = 0.32 + dirt * 0.12, jb = 0.25 + dirt * 0.08;   // sandy, slightly mossy joints
      c.r = mix(jr, c.r, top); c.g = mix(jg, c.g, top); c.b = mix(jb, c.b, top);
      c.h = top * dome * (0.8 + 0.2 * b) * 0.85 + g * 0.1 + f * 0.03; c.rough = mix(0.95, 0.58 + 0.25 * g, top); c.ao = 0.68 + 0.32 * top;
    }, { normalStrength: 1.0, aniso });
  },
  asphalt(size, aniso) {   // 2 m tile: dark binder with embedded stones
    return bake('asphalt', size, (u, v, c) => {
      const w = worley(u, v, 46, 311, W), f = fbm(u, v, 24, 24, 3, 312), n = fbm(u, v, 3, 3, 3, 313), id = w.id ?? f, st = 1 - smoothstep(0.25, 0.55, w.f1);
      const k = 0.24 + n * 0.05 + st * (0.05 + 0.13 * id) + (f - 0.5) * 0.06;
      set(c, k, k * 0.99, k * 0.97); c.h = st * 0.6 + f * 0.3; c.rough = 0.92 - st * 0.18; c.ao = 0.75 + 0.25 * st;
    }, { normalStrength: 0.9, aniso });
  },
  asphaltLines(size, aniso) {   // u = across the whole road (edge lines at 0.154 / 0.846), v = 8 m along it: worn paint, tyre-polished lanes, stains
    return bake('asphaltLines', size, (u, v, c) => {
      const n = fbm(u, v, 6, 6, 4, 311), f = vnoise(u * 200, v * 200, 200, 200, 314), stain = smoothstep(0.6, 0.8, fbm(u, v, 5, 3, 3, 315));
      const lane = Math.exp(-(((Math.abs(u - 0.5) - 0.13) / 0.075) ** 2)), rub = lane * (0.55 + 0.75 * vnoise(u * 60, v * 3, 60, 3, 316));
      let k = (0.27 + n * 0.1) * (0.9 + 0.2 * f) * (1 - 0.3 * rub) * (1 - 0.22 * stain);
      set(c, k * 1.0, k * 0.99, k * 0.97);
      const line = Math.abs(u - 0.154) < 0.008 || Math.abs(u - 0.846) < 0.008 || (Math.abs(u - 0.5) < 0.006 && v < 0.5);
      if (line) { const wear = smoothstep(0.42, 0.62, vnoise(u * 90, v * 90, 90, 90, 319) * 0.55 + n * 0.5); c.r = mix(0.86, k * 1.2, wear * 0.55); c.g = mix(0.86, k * 1.2, wear * 0.55); c.b = mix(0.82, k * 1.2, wear * 0.55); }
      c.rough = 0.9 - 0.2 * rub - (line ? 0.25 : 0) - 0.12 * stain; c.h = 0.5; c.ao = 1;
    }, { normalStrength: 0.1, aniso });
  },
  plaster(size, aniso) {
    return bake('plaster', size, (u, v, c) => {
      const n = fbm(u, v, 3, 3, 5, 321), m = fbm(u, v, 9, 9, 4, 322), f = vnoise(u * 110, v * 110, 110, 110, 323), stain = smoothstep(0.55, 0.8, fbm(u, v, 6, 2, 4, 324)), chip = 0.3 * smoothstep(0.6, 0.72, fbm(u, v, 7, 7, 4, 325));
      lerp3(c, 0.76, 0.72, 0.64, 0.89, 0.86, 0.79, n * 0.7 + m * 0.3); mul(c, (0.95 + f * 0.08) * (1 - 0.13 * stain));
      c.r = mix(c.r, 0.62, chip); c.g = mix(c.g, 0.56, chip); c.b = mix(c.b, 0.47, chip);
      c.h = m * 0.5 + f * 0.12 - chip * 0.35 + 0.35; c.rough = 0.93; c.ao = 1 - 0.25 * chip;
    }, { normalStrength: 0.8, aniso });
  },
  brickwall(size, aniso) {
    return bake('brickwall', size, (u, v, c) => {
      const w1 = (vnoise(u * 30, v * 30, 30, 30, 331) - 0.5) * 0.004, rv = (v + w1) * 14, row = Math.floor(rv), rw = ((row % 14) + 14) % 14, cu = (u + w1) * 6 + (rw % 2) * 0.5, ci = Math.floor(cu), cell = ((ci % 6) + 6) % 6, fu = cu - ci, fv = rv - row;
      const h = hash2(cell, rw, 332), h2 = hash2(cell, rw, 333), g = fbm(u, v, 24, 24, 3, 334), f = vnoise(u * 120, v * 120, 120, 120, 335);
      const top = smoothstep(0.03, 0.075, Math.min(fu, 1 - fu)) * smoothstep(0.06, 0.15, Math.min(fv, 1 - fv));
      lerp3(c, 0.42, 0.2, 0.15, 0.68, 0.36, 0.26, h * 0.8 + g * 0.3); if (h2 > 0.85) mul(c, 0.68); mul(c, 0.88 + f * 0.22);
      const m = 0.6 + g * 0.16; c.r = mix(m, c.r, top); c.g = mix(m * 0.96, c.g, top); c.b = mix(m * 0.87, c.b, top);
      c.h = top * (0.7 + 0.2 * h2) + g * 0.12; c.rough = 0.93 - 0.1 * top * h; c.ao = 0.65 + 0.35 * top;
    }, { normalStrength: 1.1, aniso });
  },
  roofTile(size, aniso) {
    return bake('roofTile', size, (u, v, c) => {
      const rv = v * 12, row = Math.floor(rv) % 12, cu = u * 8 + (row % 2) * 0.5, cell = Math.floor(cu) % 8, fu = cu - Math.floor(cu), fv = rv - Math.floor(rv);
      const h = hash2(cell, row, 341), h2 = hash2(cell, row, 342), g = fbm(u, v, 16, 16, 4, 343), moss = smoothstep(0.62, 0.76, fbm(u, v, 5, 5, 4, 344));
      const arch = Math.sqrt(Math.max(0, 1 - (2 * fu - 1) ** 2)), lap = 1 - fv, gap = smoothstep(0, 0.09, Math.min(fu, 1 - fu)), edge = smoothstep(0, 0.1, fv);
      lerp3(c, 0.46, 0.22, 0.15, 0.74, 0.4, 0.27, h * 0.75 + g * 0.35); if (h2 > 0.88) mul(c, 0.7);
      c.r = mix(c.r, 0.32, moss * 0.55); c.g = mix(c.g, 0.32, moss * 0.55); c.b = mix(c.b, 0.18, moss * 0.55);
      mul(c, (0.55 + 0.45 * gap) * (0.62 + 0.38 * edge) * (0.9 + 0.2 * g)); c.h = arch * 0.5 + lap * 0.35 + g * 0.06; c.rough = 0.86; c.ao = (0.6 + 0.4 * gap) * (0.65 + 0.35 * edge);
    }, { normalStrength: 1.1, aniso });
  },
  concrete(size, aniso) {
    return bake('concrete', size, (u, v, c) => {
      const n = fbm(u, v, 4, 4, 5, 351), f = vnoise(u * 120, v * 120, 120, 120, 352), pit = smoothstep(0.86, 0.93, vnoise(u * 44, v * 44, 44, 44, 353)), stain = smoothstep(0.55, 0.78, fbm(u, v, 5, 2, 4, 354));
      const k = (0.52 + n * 0.17) * (0.94 + f * 0.1) * (1 - 0.12 * pit) * (1 - 0.16 * stain); set(c, k, k * 0.985, k * 0.95);
      c.h = n * 0.4 + f * 0.1 - pit * 0.12 + 0.2; c.rough = 0.9; c.ao = 1 - 0.3 * pit;
    }, { normalStrength: 0.8, aniso });
  },
  cornwall(size, aniso) {   // 1.9 m x 1.3 m of standing corn: stalks behind, long arching leaves in front (row 0 = ground side)
    if (cache.has('cornwall' + size)) return cache.get('cornwall' + size);
    const N = size, B = strokes(N, 230, 361, (k, R, o) => {
      o.x = R(); o.y = R(); o.z = 0.25 + k * 0.5;
      if (k < 0.12) { o.dx = (R() - 0.5) * 0.03; o.dy = 0.75; o.bx = 0; o.by = 0; o.w = 0.011; o.r = 0; o.z = 0.18 + R() * 0.12; return; }
      const sd = R() < 0.5 ? -1 : 1, l = 0.2 + R() * 0.22; o.dx = sd * l * 0.55; o.dy = l * (1.0 + R() * 0.5); o.bx = sd * l * 0.5; o.by = -l * (0.8 + R() * 1.1); o.w = 0.016 + R() * 0.012; o.r = 0.25;
    });
    return bake('cornwall', size, (u, v, c) => {
      const p = Math.round(v * N) * N + Math.round(u * N), h = B.h[p], id = B.id[p], e = B.e[p], f = vnoise(u * 90, v * 24, 90, 24, 362);
      lerp3(c, 0.2, 0.31, 0.09, 0.45, 0.55, 0.2, id * 0.8 + f * 0.25); if (id > 0.9) { c.r = 0.55; c.g = 0.5; c.b = 0.27; }
      mul(c, h > 0 ? 0.3 + 0.95 * h : 0.1); if (h > 0 && e < 0.16) mul(c, 1.22);
      c.h = h; c.rough = 0.72; c.ao = 0.25 + 0.75 * h;
    }, { normalStrength: 0.7, aniso });
  },
  cornTop(size, aniso) {   // the field from above, 3 m tile, 4 rows across u: leaves arching out of every row, dark gaps between the rows, pale tassels
    if (cache.has('cornTop' + size)) return cache.get('cornTop' + size);
    const N = size, B = strokes(N, 620, 371, (k, R, o) => {
      const tas = k > 0.86, a = R() * Math.PI * 2, l = tas ? 0.02 + R() * 0.02 : 0.07 + R() * 0.07;
      o.x = (Math.floor(R() * 4) + 0.5) / 4 + (R() - 0.5) * 0.05; o.y = R(); o.dx = Math.cos(a) * l; o.dy = Math.sin(a) * l; o.bx = (R() - 0.5) * 0.05; o.by = (R() - 0.5) * 0.05;
      o.w = tas ? 0.004 : 0.011 + R() * 0.006; o.z = tas ? 0.95 : 0.55 + 0.35 * k; o.r = tas ? 0.05 : -0.35;
    });
    return bake('cornTop', size, (u, v, c) => {
      const p = Math.round(v * N) * N + Math.round(u * N), h = B.h[p], id = B.id[p], e = B.e[p];
      lerp3(c, 0.24, 0.36, 0.11, 0.48, 0.57, 0.22, id * 0.8 + 0.2 * vnoise(u * 40, v * 40, 40, 40, 372)); if (h > 0.93) set(c, 0.72, 0.63, 0.37);
      mul(c, h > 0 ? 0.4 + 0.7 * h : 0.3); if (h > 0 && e < 0.16) mul(c, 1.18);
      c.h = h; c.rough = 0.75; c.ao = 0.35 + 0.65 * h;
    }, { normalStrength: 0.7, aniso });
  },
  woodWeathered(size, aniso) {
    return bake('wood', size, (u, v, c) => {
      const bv = v * 4, b = Math.floor(bv), fv = bv - b;
      const id = hash2(b, 0, 81);
      const edge = smoothstep(0, 0.04, fv) * smoothstep(0, 0.04, 1 - fv);
      const gap = 1 - edge;
      const seed = 81 + b * 7;
      const gr = fbm(u, v, 3, 60, 4, seed, 0.55);
      const warp = fbm(u, v, 2, 8, 3, seed + 3);
      const lines = Math.abs(Math.sin((fv * 20 + warp * 6) * Math.PI));
      const bleach = clamp(fbm(u, v, 3, 3, 3, 82) * 0.8 + id * 0.35 - 0.1);
      lerp3(c, 0.36, 0.27, 0.19, 0.58, 0.55, 0.5, bleach);
      mul(c, 0.78 + gr * 0.45);
      mul(c, 1 - 0.22 * (1 - lines) * (1 - bleach * 0.6));
      const ck = fbm(u, v, 2, 40, 3, seed + 9);
      const crackMask = smoothstep(0.5, 0.62, fbm(u, v, 3, 3, 3, 83));
      const crack = (1 - smoothstep(0.0, 0.035, Math.abs(ck - 0.5))) * crackMask;
      mul(c, 1 - crack * 0.7);
      worley(u, v, 5, 84, W);
      let knot = 0;
      if (W.id < 0.35) { knot = Math.exp(-((W.f1 / 0.2) ** 2)); const ring = Math.sin(W.f1 * 55) * 0.5 + 0.5; mul(c, 1 - 0.5 * knot + (ring - 0.5) * 0.18 * knot); }
      const grime = clamp(gap * 1.0 + crack * 0.9 + (1 - smoothstep(0, 0.25, fv)) * 0.3);
      const edgeW = (1 - smoothstep(0.02, 0.12, Math.min(fv, 1 - fv))) * edge; // bare, sun-bleached board edges
      c.r = mix(c.r, 0.62, edgeW * 0.45); c.g = mix(c.g, 0.58, edgeW * 0.45); c.b = mix(c.b, 0.52, edgeW * 0.45);
      const mold = smoothstep(0.58, 0.72, fbm(u, v, 4, 4, 4, 85)) * 0.5;
      c.r = mix(c.r, 0.3, mold * 0.4); c.g = mix(c.g, 0.34, mold * 0.4); c.b = mix(c.b, 0.26, mold * 0.4);
      mul(c, 1 - grime * 0.7);
      c.h = 0.55 - (1 - lines) * 0.07 + gr * 0.06 - gap * 0.42 - crack * 0.25 - knot * 0.05;
      c.rough = clamp(0.84 + gr * 0.12 - bleach * 0.05 + edgeW * 0.08); c.ao = clamp(1 - grime * 0.85 - crack * 0.3);
    }, { normalStrength: 3.2, aniso });
  },

  // ---------------------------------------------------------------- weathered red barn paint (tile = 2x2 m, 8 vertical planks, grain along V)
  barnPaint(size, aniso) {
    return bake('barnPaint', size, (u, v, c) => {
      const bu = u * 8, b = Math.floor(bu), fu = bu - b;
      const edge = smoothstep(0, 0.035, fu) * smoothstep(0, 0.035, 1 - fu);
      const gap = 1 - edge;
      const seed = 91 + b * 5;
      const gr = fbm(u, v, 60, 3, 4, seed, 0.55);
      const lines = Math.abs(Math.sin((fu * 16 + fbm(u, v, 8, 2, 3, seed + 1) * 5) * Math.PI));
      // bare wood
      const wood = 0.74 + gr * 0.5;
      const wr = 0.47 * wood * (0.8 + 0.2 * lines), wg = 0.43 * wood * (0.8 + 0.2 * lines), wb = 0.39 * wood * (0.82 + 0.18 * lines);
      // paint presence (streaky, peeling more at plank edges)
      const streak = fbm(u, v, 16, 2, 4, 92), blob = fbm(u, v, 3, 3, 4, 93), rag = fbm(u, v, 28, 28, 3, 98);
      const pm = streak * 0.4 + blob * 0.5 + rag * 0.12 + (1 - edge) * 0.05 + (1 - smoothstep(0, 0.18, fu)) * 0.05;
      const paint = 1 - smoothstep(0.585, 0.615, pm);
      const rim = 1 - smoothstep(0.0, 0.05, Math.abs(pm - 0.6));
      const chalk = fbm(u, v, 3, 3, 3, 95);
      let pr = 0.38, pg = 0.07, pb = 0.05;
      const vary = 0.78 + 0.45 * fbm(u, v, 8, 8, 3, 94);
      pr *= vary; pg *= vary; pb *= vary;
      pr = mix(pr, 0.5, chalk * 0.4); pg = mix(pg, 0.22, chalk * 0.4); pb = mix(pb, 0.18, chalk * 0.4);
      pr = mix(pr, 0.55, rim * 0.5); pg = mix(pg, 0.27, rim * 0.5); pb = mix(pb, 0.22, rim * 0.5);
      const sk = 0.6 + 0.55 * fbm(u, v, 44, 2, 3, 96) * (0.7 + 0.5 * fbm(u, v, 6, 6, 3, 99));
      pr *= sk; pg *= sk; pb *= sk;
      c.r = mix(wr, pr, paint); c.g = mix(wg, pg, paint); c.b = mix(wb, pb, paint);
      const grime = clamp(gap * 1.0 + (1 - paint) * 0.2 * (1 - fbm(u, v, 6, 6, 2, 97)) + rim * 0.12);
      const edgeW = (1 - smoothstep(0.02, 0.1, Math.min(fu, 1 - fu))) * edge * paint; // worn paint on plank edges
      c.r = mix(c.r, 0.5, edgeW * 0.4); c.g = mix(c.g, 0.34, edgeW * 0.4); c.b = mix(c.b, 0.3, edgeW * 0.4);
      const rain = smoothstep(0.55, 0.8, fbm(u, v, 30, 2, 3, 100)); // dark rain-run streaks
      mul(c, 1 - rain * 0.25);
      const mildew = smoothstep(0.6, 0.75, fbm(u, v, 5, 5, 4, 101)) * 0.4;
      c.r = mix(c.r, 0.28, mildew * 0.35); c.g = mix(c.g, 0.3, mildew * 0.35); c.b = mix(c.b, 0.24, mildew * 0.35);
      mul(c, 1 - grime * 0.7);
      c.h = paint * 0.2 + gr * 0.08 + (1 - lines) * 0.04 - gap * 0.5 + 0.45;
      c.rough = mix(0.93, 0.58 + chalk * 0.22, paint); c.ao = clamp(1 - gap * 0.9 - rim * 0.15 - (1 - paint) * 0.1);
    }, { normalStrength: 3.6, aniso });
  },

  // ---------------------------------------------------------------- rusted steel
  metalRusted(size, aniso) {
    return bake('metalRusted', size, (u, v, c) => {
      const rustN = fbm(u, v, 5, 5, 5, 101), streak = fbm(u, v, 30, 3, 3, 103);
      const scratch = vnoise(u * size, v * 6, size, 6, 105);
      worley(u, v, 30, 102, W);
      const pit = W.f1 < 0.2 && W.id < 0.45 ? 1 - W.f1 / 0.2 : 0;
      const rustMask = smoothstep(0.4, 0.6, rustN * 0.75 + streak * 0.4 + pit * 0.2);
      const rc = fbm(u, v, 12, 12, 3, 104);
      lerp3(c, 0.27, 0.115, 0.055, 0.58, 0.29, 0.105, rc);
      const clean = 0.8 + scratch * 0.35;
      c.r = mix(0.3 * clean, c.r, rustMask); c.g = mix(0.3 * clean, c.g, rustMask); c.b = mix(0.315 * clean, c.b, rustMask);
      c.r = mix(c.r, 0.07, pit * 0.8); c.g = mix(c.g, 0.04, pit * 0.8); c.b = mix(c.b, 0.03, pit * 0.8);
      c.h = 0.5 + rustN * 0.3 * rustMask + (1 - rustMask) * scratch * 0.03 - pit * 0.3;
      c.metal = mix(1.0, 0.18, rustMask); c.rough = mix(0.38, 0.9, rustMask) - (1 - rustMask) * (1 - scratch) * 0.08;
      c.ao = 1 - pit * 0.6;
    }, { normalStrength: 3, aniso });
  },

  // ---------------------------------------------------------------- twisted rope (u around, v along; 3 strands)
  rope(size, aniso) {
    return bake('rope', size, (u, v, c) => {
      const a = (u * 3 + v * 3) % 1, b = ((u - v) % 1 + 1) % 1;
      const hh = Math.pow(Math.sin(Math.PI * a), 0.6);
      const fibre = vnoise(a * 64, b * 3, 64, 3, 111) * 0.6 + vnoise(a * 128, b * 8, 128, 8, 112) * 0.4;
      const dirt = fbm(u, v, 4, 4, 3, 113);
      const t = 0.62 + fibre * 0.55;
      set(c, 0.6 * t, 0.49 * t, 0.33 * t);
      mul(c, 0.75 + dirt * 0.4);
      mul(c, 0.3 + 0.7 * hh);
      c.h = hh * 0.7 + fibre * 0.22; c.rough = 0.95; c.ao = 0.35 + 0.65 * hh;
    }, { normalStrength: 3.5, aniso });
  },

  // ---------------------------------------------------------------- chipped paint (alpha = paint coverage, tinted by material.color)
  paintChipped(size, aniso) {
    return bake('paintChipped', size, (u, v, c) => {
      worley(u, v, 9, 121, W);
      const n = fbm(u, v, 7, 7, 5, 122);
      const edgeWear = 1 - smoothstep(0, 0.3, W.f1) * 0;
      const m = n * 0.8 + (W.id > 0.7 ? (1 - W.f1) * 0.12 : 0);
      const paint = 1 - smoothstep(0.6, 0.66, m);
      const rim = 1 - smoothstep(0, 0.04, Math.abs(m - 0.63));
      const scuff = vnoise(u * 200, v * 9, 200, 9, 123);
      const l = 0.9 - fbm(u, v, 12, 12, 3, 124) * 0.12 - (scuff > 0.8 ? 0.06 : 0);
      const under = fbm(u, v, 16, 16, 3, 125);
      // alpha = paint; rgb in painted area = grime multiplier; in chipped area = raw primer/rust colour
      if (paint > 0.5) set(c, l, l, l); else lerp3(c, 0.34, 0.33, 0.32, 0.5, 0.26, 0.12, smoothstep(0.35, 0.7, under));
      c.a = paint;
      c.h = 0.55 * (paint) + 0.4 + rim * 0.05; c.rough = mix(0.8, 0.42, paint) + (scuff - 0.5) * 0.1; c.ao = 0.7 + 0.3 * paint;
      c.metal = paint > 0.5 ? 0.0 : 0.5;
    }, { normalStrength: 3, aniso });
  },

  // ---------------------------------------------------------------- straw / hay
  hay(size, aniso) {
    return bake('hay', size, (u, v, c) => {
      const A = vnoise(u * 220, v * 12, 220, 12, 131), B = vnoise(u * 12, v * 220, 12, 220, 132);
      const dir = fbm(u, v, 3, 3, 3, 133);
      const s = dir > 0.5 ? A : B, s2 = dir > 0.5 ? B : A;
      const tone = 0.55 + s * 0.6;
      set(c, 0.74 * tone, 0.6 * tone, 0.3 * tone);
      mul(c, 0.7 + 0.3 * s2);
      const dark = fbm(u, v, 6, 6, 3, 134); mul(c, 0.7 + 0.5 * dark);
      c.h = s * 0.6 + s2 * 0.15; c.rough = 0.92; c.ao = 0.4 + 0.6 * s;
    }, { normalStrength: 2.5, aniso });
  },

  // ---------------------------------------------------------------- rubber
  rubber(size, aniso) {
    return bake('rubber', size, (u, v, c) => {
      const g = vnoise(u * 128, v * 128, 128, 128, 141), f = fbm(u, v, 6, 6, 3, 142);
      const k = 0.05 + g * 0.03 + f * 0.03;
      set(c, k, k, k * 1.05);
      c.h = g * 0.4 + f * 0.3; c.rough = 0.8 + g * 0.12; c.ao = 0.8 + f * 0.2;
    }, { normalStrength: 1.6, aniso });
  },
};

/**
 * Leaf atlas with alpha (canvas, 2:1). u 0..0.5 = round clump of small broad leaves, u 0.5..1 = conifer branch (stem runs bottom -> top).
 * RGB is bled into the transparent area so mips do not get dark halos.
 */
export function bakeFoliage(size, aniso) {
  const key = 'foliage' + size;
  if (cache.has(key)) return cache.get(key);
  const cv = document.createElement('canvas');
  cv.width = size * 2; cv.height = size;
  const g = cv.getContext('2d', { willReadFrequently: true });
  let s = 12345;
  const R = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const leaf = (x, y, len, wid, ang, hue, lum) => {
    g.save(); g.translate(x, y); g.rotate(ang);
    const grd = g.createLinearGradient(0, -wid, 0, wid);
    grd.addColorStop(0, `hsl(${76 + hue * 22},${30 + hue * 12}%,${lum}%)`);
    grd.addColorStop(1, `hsl(${84 + hue * 22},${34 + hue * 10}%,${lum + 9}%)`);
    g.fillStyle = grd;
    g.beginPath(); g.moveTo(0, 0);
    g.bezierCurveTo(len * 0.25, -wid, len * 0.7, -wid * 0.8, len, 0);
    g.bezierCurveTo(len * 0.7, wid * 0.8, len * 0.25, wid, 0, 0);
    g.fill();
    g.strokeStyle = `hsla(76,28%,${lum + 20}%,0.5)`; g.lineWidth = Math.max(0.7, wid * 0.12);
    g.beginPath(); g.moveTo(0, 0); g.lineTo(len * 0.9, 0); g.stroke();
    g.restore();
  };
  // ---- broadleaf clump: twigs radiating from the middle, then leaves from the dark inside layer to the bright outside layer
  const c = size / 2;
  g.strokeStyle = 'rgb(62,48,34)';
  for (let b = 0; b < 9; b++) {
    const a = (b / 9) * Math.PI * 2 + R() * 0.4, l = size * (0.26 + R() * 0.14);
    g.lineWidth = size * 0.008; g.beginPath(); g.moveTo(c, c); g.quadraticCurveTo(c + Math.cos(a + 0.3) * l * 0.5, c + Math.sin(a + 0.3) * l * 0.5, c + Math.cos(a) * l, c + Math.sin(a) * l); g.stroke();
  }
  const N = 330;
  for (let i = 0; i < N; i++) {
    const t = i / N, a = R() * Math.PI * 2, lobes = 0.86 + 0.14 * Math.sin(a * 5 + 1) * Math.cos(a * 3);
    const r = Math.pow(R(), 0.6) * size * 0.405 * lobes, len = size * (0.062 + R() * 0.034);
    leaf(c + Math.cos(a) * r, c + Math.sin(a) * r, len, len * (0.27 + R() * 0.08), a + (R() - 0.5) * 2.4, R(), 15 + t * 17 + R() * 7);
  }
  // ---- conifer branch: a stem with drooping side twigs, needles on both sides of every twig
  const ox = size, cx = size * 1.5;
  g.save(); g.beginPath(); g.rect(ox + 2, 0, size - 2, size); g.clip();
  const needles = (x0, y0, x1, y1, nl, lum) => {
    const L = Math.hypot(x1 - x0, y1 - y0), a = Math.atan2(y1 - y0, x1 - x0), n = Math.ceil(L / (size * 0.0062));
    for (let i = 0; i < n; i++) {
      const t = i / n, x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t;
      for (const sd of [-1, 1]) {
        const na = a + sd * (0.75 + R() * 0.4), ln = nl * (0.7 + R() * 0.5) * (1 - 0.35 * t);
        g.strokeStyle = `hsl(${100 + R() * 30},${22 + R() * 14}%,${lum + R() * 10}%)`; g.lineWidth = size * 0.0055;
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(na) * ln, y + Math.sin(na) * ln); g.stroke();
      }
    }
  };
  g.strokeStyle = 'rgb(66,50,36)'; g.lineWidth = size * 0.014; g.beginPath(); g.moveTo(cx, size); g.lineTo(cx, size * 0.08); g.stroke();
  for (let i = 0; i < 13; i++) {
    const t = i / 12, y = size * (0.95 - t * 0.8), l = size * (0.41 - 0.3 * t) * (0.85 + R() * 0.25);
    for (const sd of [-1, 1]) {
      const ang = -Math.PI / 2 + sd * (0.98 + R() * 0.16);
      const ex = cx + Math.cos(ang) * l, ey = y + Math.sin(ang) * l;
      g.strokeStyle = 'rgb(66,50,36)'; g.lineWidth = size * 0.007; g.beginPath(); g.moveTo(cx, y); g.lineTo(ex, ey); g.stroke();
      needles(cx, y, ex, ey, size * 0.052, 14 + t * 8);
    }
  }
  needles(cx, size * 0.98, cx, size * 0.05, size * 0.05, 22);
  g.restore();
  const img = g.getImageData(0, 0, size * 2, size), d = img.data;
  for (let y = 0; y < size; y++) for (let x = 0; x < size * 2; x++) {
    const i = (y * size * 2 + x) * 4;
    if (d[i + 3] < 8) { if (x < size) { d[i] = 58; d[i + 1] = 74; d[i + 2] = 36; } else { d[i] = 40; d[i + 1] = 56; d[i + 2] = 38; } d[i + 3] = 1; }   // alpha 1/255 keeps the bled colour through the premultiplied canvas
  }
  // upload raw bytes (a canvas would premultiply and lose the bled colour)
  const flip = new Uint8Array(d.length), row = size * 2 * 4;
  for (let y = 0; y < size; y++) flip.set(d.subarray(y * row, (y + 1) * row), (size - 1 - y) * row);
  const tex = new THREE.DataTexture(flip, size * 2, size, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = aniso; tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.name = 'foliage_albedo'; tex.needsUpdate = true;
  cache.set(key, tex);
  return tex;
}

/** grey, mean-0.5 macro variation texture used by world-UV terrain shading to break tiling */
export function bakeMacro(size = 128) {
  if (cache.has('macro')) return cache.get('macro');
  const d = new Uint8Array(size * size * 4);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const v = fbm(i / size, j / size, 4, 4, 5, 151) * 0.65 + fbm(i / size, j / size, 11, 11, 3, 152) * 0.35;
    const k = clamp((v - 0.5) * 1.8 + 0.5) * 255, p = (j * size + i) * 4;
    d[p] = d[p + 1] = d[p + 2] = k; d[p + 3] = 255;
  }
  const t = makeTex(d, size, size, false, 4);
  cache.set('macro', t);
  return t;
}
