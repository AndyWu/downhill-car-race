// Shared PBR material library. See src/graphics/README-materials block at bottom of index.js for the key list.
import * as THREE from 'three';
import { RECIPES, bakeFoliage } from './textures.js';
import { applyWorldUV } from './worldUV.js';
import { G, injectGlobals, installFog, tickTime } from './shared.js';
import { getTier, setTier } from './quality.js';
import { applyWetMud } from './wetmud.js';
import { applyMacro } from './macro.js';
import { applyStochastic } from './stochastic.js';
import { applyMudCoat } from './mudcoat.js';

export function createMaterials(renderer, opts = {}) {
  installFog();
  if (opts.quality) setTier(opts.quality);
  const tier = getTier();
  const maxA = renderer?.capabilities?.getMaxAnisotropy?.() ?? 4;
  const aniso = Math.min(opts.anisotropy ?? tier.aniso, maxA);
  const big = opts.bigTextureSize ?? tier.tex;
  const small = opts.textureSize ?? Math.min(256, tier.tex);
  const T = {};
  const M = {};

  const pbr = (set, extra = {}) => new THREE.MeshStandardMaterial({
    map: set.map, normalMap: set.normalMap, normalScale: new THREE.Vector2(1, 1),
    roughnessMap: set.ormMap, aoMap: set.ormMap, aoMapIntensity: 1,
    roughness: 1, metalness: 0, ...extra,
  });
  const timed = (mat) => { mat.onBeforeRender = tickTime; return mat; };

  T.dirtRoad = RECIPES.dirtRoad(big, aniso);
  M.dirtRoad = pbr(T.dirtRoad, { name: 'dirtRoad', normalScale: new THREE.Vector2(1.3, 1.3) });

  T.mud = RECIPES.mud(big, aniso);
  M.mud = pbr(T.mud, { name: 'mud', normalScale: new THREE.Vector2(1.4, 1.4) });
  // wet mud: `mats.mud.userData.wet.value` (0..1, default .85) is a global wetness uniform shared by all clones.
  // UV expectation for parallax depth: 1 UV unit = 2.4 m (userData.parallax.uvMetres), 5 cm deep.
  applyWetMud(M.mud, { steps: tier.parallax, uvMetres: 2.4, depth: 0.05 });
  M.setWetness = (v) => { M.mud.userData.wet.value = v; };

  T.rock = RECIPES.rock(small, aniso);
  M.rock = pbr(T.rock, { name: 'rock', normalScale: new THREE.Vector2(1.5, 1.5) });

  T.sand = RECIPES.sand(small, aniso);
  M.sand = pbr(T.sand, { name: 'sand' });

  T.grass = RECIPES.grass(small, aniso);
  M.grass = pbr(T.grass, { name: 'grass' });

  T.woodWeathered = RECIPES.woodWeathered(big, aniso);
  M.woodWeathered = pbr(T.woodWeathered, { name: 'woodWeathered', normalScale: new THREE.Vector2(1.2, 1.2) });

  T.barnPaint = RECIPES.barnPaint(big, aniso);
  M.barnPaint = pbr(T.barnPaint, { name: 'barnPaint', normalScale: new THREE.Vector2(1.2, 1.2) });

  T.metalRusted = RECIPES.metalRusted(small, aniso);
  M.metalRusted = pbr(T.metalRusted, { name: 'metalRusted', metalness: 1, metalnessMap: T.metalRusted.ormMap });

  T.rope = RECIPES.rope(small, aniso);
  M.rope = pbr(T.rope, { name: 'rope' });

  T.gravel = RECIPES.gravel(small, aniso);
  M.gravel = pbr(T.gravel, { name: 'gravel', normalScale: new THREE.Vector2(1.3, 1.3) });

  T.hay = RECIPES.hay(small, aniso);
  M.hay = pbr(T.hay, { name: 'hay' });

  T.rubber = RECIPES.rubber(small, aniso);
  M.rubber = pbr(T.rubber, { name: 'rubber' });

  // ---- streets and buildings (village, speedway) + corn wall
  T.cobbles = RECIPES.cobbles(big, aniso);
  M.cobbles = pbr(T.cobbles, { name: 'cobbles', normalScale: new THREE.Vector2(1.2, 1.2) });
  T.asphalt = RECIPES.asphalt(small, aniso);
  M.asphalt = pbr(T.asphalt, { name: 'asphalt', normalScale: new THREE.Vector2(0.5, 0.5) });
  T.asphaltLines = RECIPES.asphaltLines(big, aniso);
  M.asphaltLines = pbr(T.asphaltLines, { name: 'asphaltLines', normalScale: new THREE.Vector2(0.32, 0.32) });
  M.asphaltLines.normalMap = T.asphalt.normalMap.clone();   // stone relief at its own 1 m scale, finer than the 13 x 8 m painted tile
  M.asphaltLines.normalMap.repeat.set(13, 8); M.asphaltLines.normalMap.needsUpdate = true;
  for (const k of ['plaster', 'brickwall', 'roofTile', 'concrete', 'cornwall', 'cornTop']) { T[k] = RECIPES[k](small, aniso); M[k] = pbr(T[k], { name: k }); }
  M.cornwall.side = M.cornTop.side = THREE.DoubleSide;

  // stochastic (hex) sampling: low = off, medium = gravel only, default/high = gravel + road detail layer
  if (tier.stochastic >= 1) applyStochastic(M.gravel, { mode: 'full', scale: 3.0 });
  if (tier.stochastic >= 2) applyStochastic(M.dirtRoad, { mode: 'detail', detailScale: 2.3, detailStrength: 0.55, detailMean: 0.12 });
  // anti-tiling macro variation on ground-type materials (UV-space, no world coords needed)
  applyMacro(M.dirtRoad, { scale: 0.07, strength: 0.5, tint: 0.55 });
  applyMacro(M.grass, { scale: 0.08, strength: 0.5, tint: 0.5 });
  applyMacro(M.sand, { scale: 0.08, strength: 0.4, tint: 0.4 });
  applyMacro(M.gravel, { scale: 0.09, strength: 0.4, tint: 0.4 });
  applyMacro(M.cobbles, { scale: 0.11, strength: 0.45, tint: 0.6 });
  applyMacro(M.asphaltLines, { scale: 0.13, strength: 0.4, tint: 0.35 });
  applyMacro(M.plaster, { scale: 0.13, strength: 0.28, tint: 0.4 });
  applyMacro(M.concrete, { scale: 0.13, strength: 0.35, tint: 0.4 });
  applyMacro(M.rock, { scale: 0.1, strength: 0.35, tint: 0.3 });

  // ---- paintChipped: map.a = paint coverage. material.color tints the painted area only; chips show raw primer/rust.
  T.paintChipped = RECIPES.paintChipped(small, aniso);
  const makePaint = (color = 0xb02a1e, extra = {}) => {
    const m = pbr(T.paintChipped, { name: 'paintChipped', color: new THREE.Color(color), metalness: 0.1, ...extra });
    m.onBeforeCompile = (shader) => {
      injectGlobals(shader);
      shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', /* glsl */`
	#ifdef USE_MAP
		vec4 gPs = texture2D( map, vMapUv );
		diffuseColor.rgb = mix( gPs.rgb, diffuseColor.rgb * gPs.rgb, smoothstep( 0.15, 0.6, gPs.a ) );
	#endif`);
    };
    m.customProgramCacheKey = () => 'paintChipped';
    return m;
  };
  M.paintChipped = makePaint(0xb02a1e);
  M.makePaint = makePaint;

  // ---- water: murky, glossy, env-reflective (fresnel via PBR) with two scrolling ripple layers + rain rings.
  // UVs expected in metres (1 UV unit = 1 ripple tile).
  T.water = RECIPES.waterNormal(256, aniso);
  M.water = timed(new THREE.MeshStandardMaterial({
    name: 'water', color: new THREE.Color(0x232619), roughness: 0.04, metalness: 0.0,
    normalMap: T.water.normalMap, normalScale: new THREE.Vector2(0.22, 0.22),
    transparent: true, opacity: 0.97, depthWrite: false, envMapIntensity: 0.65,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, // decal-like: sits on terrain without z-fighting
  }));
  M.water.onBeforeCompile = (shader) => {
    injectGlobals(shader);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nuniform float gfxTime; uniform sampler2D gfxReflTex; uniform mat4 gfxReflVP; uniform float gfxReflOn;').replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
	#ifdef USE_COLOR_ALPHA
	{
		float gRim = vColor.a;
		float gBody = smoothstep( 0.3, 0.85, gRim );
		diffuseColor.rgb = mix( vec3( 0.014, 0.011, 0.007 ), diffuseColor.rgb, gBody );
		diffuseColor.a = opacity * mix( smoothstep( 0.02, 0.3, gRim ), 1.0, gBody );
	}
	#endif`).replace('#include <lights_fragment_end>', /* glsl */`#include <lights_fragment_end>
	if ( gfxReflOn > 0.5 ) {
		vec3 gwp = cameraPosition + transpose( mat3( viewMatrix ) ) * ( - vViewPosition );
		vec4 grc = gfxReflVP * vec4( gwp, 1.0 );
		vec2 gruv = grc.xy / grc.w * 0.5 + 0.5 + ( normal.xy - nonPerturbedNormal.xy ) * 0.08;
		vec3 grcol = texture2D( gfxReflTex, gruv ).rgb;
		float gfres = 0.12 + 0.88 * pow( 1.0 - saturate( dot( normal, geometryViewDir ) ), 4.0 );
		reflectedLight.indirectSpecular = grcol * vec3( 0.78, 0.84, 0.76 ) * gfres * 1.1;
	}`).replace('#include <normal_fragment_maps>', /* glsl */`
	{
		vec2 wuv = vNormalMapUv; float t = gfxTime;
		vec3 n1 = texture2D( normalMap, wuv + vec2( t * 0.021, t * 0.013 ) ).xyz * 2.0 - 1.0;
		vec3 n2 = texture2D( normalMap, wuv * 1.9 + vec2( - t * 0.017, t * 0.026 ) + 0.31 ).xyz * 2.0 - 1.0;
		vec2 rg = n1.xy + n2.xy;
		vec2 q = wuv * 5.0; vec2 cell = floor( q ); vec2 f = fract( q ) - 0.5;
		float hh = fract( sin( dot( cell, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
		vec2 ctr = vec2( hh, fract( hh * 7.13 ) ) * 0.5 - 0.25;
		float ph = fract( t * 0.3 + hh * 3.7 );
		float d = length( f - ctr );
		float rr = ph * 0.5;
		float ring = sin( ( d - rr ) * 42.0 ) * exp( - abs( d - rr ) * 16.0 ) * ( 1.0 - ph ) * step( mix( 0.45, 0.04, gfxRain ), hh );
		rg += normalize( f - ctr + 1e-4 ) * ring * 0.7;
		vec3 mapN = normalize( vec3( rg * normalScale, 1.0 ) );
		normal = normalize( tbn * mapN );
	}`);
  };
  M.water.customProgramCacheKey = () => 'gfxWater';
  // Puddle variant: expects geometry from makePuddleGeometry (RGBA vertex colours: alpha fades the rim into the mud).
  M.waterMaterials = [];
  M.waterPuddle = M.water.clone();
  M.waterPuddle.vertexColors = true; M.waterPuddle.name = 'waterPuddle';
  M.waterPuddle.onBeforeCompile = M.water.onBeforeCompile;
  M.waterPuddle.onBeforeRender = tickTime;
  M.waterPuddle.customProgramCacheKey = () => 'gfxWaterPuddle';
  M.waterMaterials.push(M.water, M.waterPuddle); // pass to postFX.setPlanarReflection({ materials: mats.waterMaterials })
  /** Irregular puddle outline (flat, y=0, normals up, UV in metres, soft alpha rim, deeper = darker). */
  M.makePuddleGeometry = (rx = 2, rz = 1.5, seed = 1, seg = 40) => {
    const rings = 5, pos = [], col = [], uv = [], idx = [];
    const ph = [seed * 1.7, seed * 3.1, seed * 5.3];
    const outline = (a) => 1 + 0.16 * Math.sin(a * 2 + ph[0]) + 0.09 * Math.sin(a * 3 + ph[1]) + 0.05 * Math.sin(a * 5 + ph[2]);
    for (let k = 0; k <= rings; k++) {
      for (let j = 0; j < (k ? seg : 1); j++) {
        const a = k ? (j / seg) * Math.PI * 2 : 0, rr = (k / rings) * (k ? outline(a) : 0);
        const x = Math.cos(a) * rr * rx, z = Math.sin(a) * rr * rz;
        pos.push(x, 0, z); uv.push(x, z);
        const t = k / rings, alpha = t < 0.6 ? 1 : 1 - ((t - 0.6) / 0.4) ** 1.2;
        const dk = 0.55 + 0.45 * t;
        col.push(dk, dk, dk, Math.max(0, alpha));
      }
    }
    const ringStart = (k) => (k === 0 ? 0 : 1 + (k - 1) * seg);
    for (let j = 0; j < seg; j++) idx.push(0, ringStart(1) + ((j + 1) % seg), ringStart(1) + j);
    for (let k = 1; k < rings; k++) for (let j = 0; j < seg; j++) {
      const a = ringStart(k) + j, b = ringStart(k) + ((j + 1) % seg), c = ringStart(k + 1) + j, d = ringStart(k + 1) + ((j + 1) % seg);
      idx.push(a, b, c, b, d, c);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(pos.map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
    g.setIndex(idx);
    return g;
  };

  // ---- foliage: alpha-tested leaf cards, wind sway, sun back-light translucency
  T.foliage = bakeFoliage(512, aniso);
  const wind = { value: 0.6 };
  M.foliage = timed(new THREE.MeshStandardMaterial({
    name: 'foliage', map: T.foliage, alphaTest: 0.38, side: THREE.DoubleSide, roughness: 0.78, metalness: 0,
    color: new THREE.Color(0xc2cdb0), shadowSide: THREE.DoubleSide,
  }));
  M.foliage.userData.wind = wind;
  M.foliage.onBeforeCompile = (shader) => {
    injectGlobals(shader);
    shader.uniforms.gWind = wind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float gWind; uniform float gfxTime; uniform float gfxWind;')
      .replace('#include <begin_vertex>', /* glsl */`#include <begin_vertex>
	{
		#ifdef USE_INSTANCING   // merged meshes are in world space (position.y is an altitude there): the scene's own sway handles those
		vec2 gO = instanceMatrix[3].xz;
		float gh = max( position.y, 0.0 );
		float gp = gfxTime * 1.6 + ( gO.x + gO.y ) * 0.37;
		transformed.x += ( sin( gp + gh * 1.7 ) + 0.5 * sin( gp * 2.3 + gh * 3.1 ) ) * 0.018 * gh * ( gWind + gfxWind * 1.6 );
		transformed.z += cos( gp * 0.9 + gh * 1.3 ) * 0.014 * gh * ( gWind + gfxWind * 1.6 );
		#endif
	}`);
    // leaf cards carry canopy-shaped normals: do not flip them on back faces (that gave every second card a black side)
    shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_begin>', THREE.ShaderChunk.normal_fragment_begin.replace('gl_FrontFacing ? 1.0 : - 1.0', '1.0'));
    shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_end>', /* glsl */`#include <lights_fragment_end>
	#if NUM_DIR_LIGHTS > 0
	{
		vec3 gLd = directionalLights[ 0 ].direction;
		vec3 gV = normalize( vViewPosition );
		float gT = pow( saturate( - dot( gV, gLd ) ), 2.0 );
		reflectedLight.directDiffuse += directionalLights[ 0 ].color * diffuseColor.rgb * vec3( 1.0, 1.2, 0.55 ) * gT * 0.55;
	}
	#endif`);
  };
  M.foliage.customProgramCacheKey = () => 'gfxFoliage2';
  // assign to foliage meshes so shadows honour the alpha cutout
  M.foliage.userData.depthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: T.foliage, alphaTest: 0.38, side: THREE.DoubleSide });

  /** Make any material decal-safe (polygon offset) so thin patches (mud, puddles) don't z-fight with terrain. */
  M.asDecal = (m, k = 1) => { m.polygonOffset = true; m.polygonOffsetFactor = -1 * k; m.polygonOffsetUnits = -2 * k; return m; };

  M.glass = new THREE.MeshStandardMaterial({
    name: 'glass', color: 0xa9c3cc, roughness: 0.04, metalness: 0, transparent: true, opacity: 0.2,
    envMapIntensity: 1.6, depthWrite: false, side: THREE.DoubleSide,
  });

  // ---- world-space / triplanar variants (cloned, original untouched)
  M.worldUV = (nameOrMat, o) => {
    const base = typeof nameOrMat === 'string' ? M[nameOrMat] : nameOrMat;
    const m = base.clone();
    m.name = base.name + '_worldUV';
    return applyWorldUV(m, o);
  };
  M.applyWorldUV = applyWorldUV;
  M.textures = T;
  M.uniforms = G;
  M.applyMudCoat = applyMudCoat;
  M.applyWetMud = applyWetMud;
  M.applyMacro = applyMacro;
  M.setWind = (v) => { wind.value = v; };
  M.dispose = () => {
    for (const k in M) if (M[k]?.isMaterial) M[k].dispose();
    for (const k in T) { const e = T[k]; if (e?.isTexture) e.dispose(); else for (const t of Object.values(e ?? {})) t?.dispose?.(); }
  };
  return M;
}
