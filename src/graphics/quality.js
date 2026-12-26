// Quality tiers. Chosen from ?q= (low | medium | default | high) or createMaterials(renderer,{quality}).
export const TIERS = {
  low: {
    name: 'low', grass: 0.35, ao: false, steps: [0.7, 0.6, 0.5], dpr: 1, msaa: 0, bloom: false, reflection: false, refraction: false, motionBlur: false,
    shadowMap: 1024, shadowEvery: 4, shadowExtent: 32, parallax: 0, stochastic: 0, tex: 256, aniso: 1, shadowType: 'basic', headlightShadow: false, maxDrops: 10, grade: 0.6,
  },
  medium: {
    name: 'medium', grass: 0.5, ao: false, steps: [0.85, 0.75, 0.65, 0.55], dpr: 1.5, msaa: 0, bloom: true, reflection: true, reflScale: 0.3, refraction: true, motionBlur: false,
    shadowMap: 1536, shadowEvery: 2, shadowExtent: 38, parallax: 6, stochastic: 1, tex: 320, aniso: 4, shadowType: 'pcf', headlightShadow: false, maxDrops: 20, grade: 1,
  },
  default: {
    name: 'default', grass: 1, ao: true, steps: [1, 0.9, 0.8, 0.7, 0.6], dpr: 2, msaa: 4, bloom: true, reflection: true, reflScale: 0.4, refraction: true, motionBlur: true,
    shadowMap: 2048, shadowEvery: 1, shadowExtent: 42, parallax: 10, stochastic: 2, tex: 384, aniso: 8, shadowType: 'pcf', headlightShadow: true, maxDrops: 32, grade: 1,
  },
  high: {
    name: 'high', grass: 1, ao: true, steps: [1, 0.9, 0.8, 0.7, 0.6], dpr: 2, msaa: 4, bloom: true, reflection: true, reflScale: 0.5, refraction: true, motionBlur: true,
    shadowMap: 2048, shadowEvery: 1, shadowExtent: 42, parallax: 16, stochastic: 2, tex: 512, aniso: 8, shadowType: 'pcf', headlightShadow: true, maxDrops: 32, grade: 1,
  },
};
const ALIAS = { med: 'medium', mid: 'medium', normal: 'default', std: 'default', hi: 'high', lo: 'low' };
function fromURL() {
  try { const q = new URLSearchParams(location.search).get('q'); return q ? (ALIAS[q] || q) : null; } catch { return null; }
}
let current = TIERS[fromURL()] || TIERS.default;
export function setTier(name) { const n = ALIAS[name] || name; if (TIERS[n]) current = TIERS[n]; return current; }
export function getTier() { return current; }
