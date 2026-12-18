import * as THREE from 'three';

interface SharedSkinMaps {
  normalMap: THREE.DataTexture;
  roughnessMap: THREE.DataTexture;
}

let cachedSkinMaps: SharedSkinMaps | null = null;

/**
 * Synthesizes seamless 256×256 procedural micro-pore skin normal & roughness maps once at runtime
 * (0 KB download, shared across FPV hands and all 4 characters so close-up skin never looks plastic).
 */
function getSharedSkinMaps(): SharedSkinMaps {
  if (cachedSkinMaps) return cachedSkinMaps;

  const size = 256;
  const height = new Float32Array(size * size);

  // Deterministic tileable periodic hash for micro-pores + gentle skin cell grain
  const hash2 = (x: number, y: number, seed: number): number => {
    const ix = ((x % size) + size) % size;
    const iy = ((y % size) + size) % size;
    let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };

  const smoothNoise = (u: number, v: number, freq: number, seed: number): number => {
    const x = u * freq;
    const y = v * freq;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const x1 = (x0 + 1) % freq;
    const y1 = (y0 + 1) % freq;
    const n00 = hash2(x0, y0, seed);
    const n10 = hash2(x1, y0, seed);
    const n01 = hash2(x0, y1, seed);
    const n11 = hash2(x1, y1, seed);
    const nx0 = n00 + (n10 - n00) * sx;
    const nx1 = n01 + (n11 - n01) * sx;
    return nx0 + (nx1 - nx0) * sy;
  };

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // 3-octave skin micro-relief: broad skin grain + fine creases + tiny pore dimples
      const broad = smoothNoise(u, v, 16, 11);
      const mid = smoothNoise(u, v, 40, 29);
      const fine = smoothNoise(u, v, 96, 53);
      const poreRaw = smoothNoise(u, v, 128, 79);
      const poreDimple = poreRaw < 0.24 ? -(0.24 - poreRaw) * 2.2 : 0.0;
      height[y * size + x] = broad * 0.38 + mid * 0.34 + fine * 0.28 + poreDimple * 0.26;
    }
  }

  const normalData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);
  const bumpScale = 1.65;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (height[y * size + xp] - height[y * size + xm]) * bumpScale;
      const dy = (height[yp * size + x] - height[ym * size + x]) * bumpScale;
      const invLen = 1 / Math.hypot(dx, dy, 1.0);
      const nx = -dx * invLen;
      const ny = -dy * invLen;
      const nz = invLen;

      const idx = (y * size + x) * 4;
      normalData[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalData[idx + 3] = 255;

      // Subtle oiliness roughness micro-variation (matte pores ~0.62, slightly smoother ridges ~0.46)
      const hVal = height[y * size + x];
      const rough = THREE.MathUtils.clamp(0.56 - (hVal - 0.5) * 0.22, 0.42, 0.66);
      const rByte = Math.round(rough * 255);
      roughData[idx] = rByte;
      roughData[idx + 1] = rByte;
      roughData[idx + 2] = rByte;
      roughData[idx + 3] = 255;
    }
  }

  const normalMap = new THREE.DataTexture(normalData, size, size, THREE.RGBAFormat);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(3.2, 3.2);
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.generateMipmaps = true;
  normalMap.minFilter = THREE.LinearMipmapLinearFilter;
  normalMap.magFilter = THREE.LinearFilter;
  normalMap.needsUpdate = true;

  const roughnessMap = new THREE.DataTexture(roughData, size, size, THREE.RGBAFormat);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(3.2, 3.2);
  roughnessMap.colorSpace = THREE.NoColorSpace;
  roughnessMap.generateMipmaps = true;
  roughnessMap.minFilter = THREE.LinearMipmapLinearFilter;
  roughnessMap.magFilter = THREE.LinearFilter;
  roughnessMap.needsUpdate = true;

  cachedSkinMaps = { normalMap, roughnessMap };
  return cachedSkinMaps;
}

/**
 * Upgrades a standard skin material (`HandSkin` or `SkinMat`) with:
 * - Seamless micro-pore normal & oiliness roughness variation
 * - Lightweight mobile-friendly Pre-Integrated Wrapped-Diffuse Subsurface Scattering (SSS)
 *   + warm backlit Fresnel scatter on fingers, knuckles, ears, and cheeks (~10 ALU ops)
 */
export function upgradeSkinMaterial(
  mat: THREE.MeshStandardMaterial,
  opts: { normalStrength?: number; sssStrength?: number } = {},
): THREE.MeshStandardMaterial {
  const { normalMap, roughnessMap } = getSharedSkinMaps();
  const normalStrength = opts.normalStrength ?? 0.24;
  const sssStrength = opts.sssStrength ?? 0.34;

  if (!mat.normalMap) {
    mat.normalMap = normalMap;
    mat.normalScale = new THREE.Vector2(normalStrength, normalStrength);
  }
  if (!mat.roughnessMap) {
    mat.roughnessMap = roughnessMap;
    mat.roughness = 0.96; // Multiplied by roughnessMap (~0.42..0.66) -> authentic skin specular!
  }
  mat.metalness = 0.0;

  const cacheTag = `holyboard-skin-sss-v1-${sssStrength.toFixed(2)}`;
  mat.customProgramCacheKey = () => cacheTag;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSssStrength = { value: sssStrength };
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uSssStrength;`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
{
  // Cheap pre-integrated skin subsurface scattering (warm blood-scatter terminator + grazing translucency)
  vec3 sssTint = vec3(0.96, 0.29, 0.14);
  float nDotV = clamp(dot(normalize(normal), normalize(geometryViewDir)), 0.0, 1.0);
  float rimScatter = pow(1.0 - nDotV, 2.75);
  float directLum = dot(reflectedLight.directDiffuse, vec3(0.30, 0.55, 0.15));
  float indirectLum = dot(reflectedLight.indirectDiffuse, vec3(0.30, 0.55, 0.15));
  // Soft warm scatter bleeds across shadow terminator & grazing edges (fingers, ears, nose)
  float terminatorBand = smoothstep(0.02, 0.42, directLum + indirectLum * 0.65) * (1.0 - smoothstep(0.45, 1.15, directLum));
  vec3 sssAdd = diffuseColor.rgb * sssTint * uSssStrength * (terminatorBand * 0.46 + rimScatter * (0.24 + directLum * 0.32));
  reflectedLight.directDiffuse += sssAdd;
}`,
      );
  };
  mat.needsUpdate = true;
  return mat;
}

/**
 * Upgrades sculpted eyeball materials (`EyeScleraMat`, `EyeIrisMat`, `EyePupilMat`) to glossy
 * wet clearcoat physical shading so indoor garage bulbs & golden sun glint naturally in players' eyes!
 */
export function upgradeEyeMaterial(
  src: THREE.MeshStandardMaterial,
  irisColorHex?: number,
): THREE.MeshPhysicalMaterial {
  const isIris = src.name === 'EyeIrisMat';
  const isPupil = src.name === 'EyePupilMat';

  const baseColor = isIris && irisColorHex !== undefined
    ? new THREE.Color(irisColorHex)
    : src.color.clone();

  return new THREE.MeshPhysicalMaterial({
    name: src.name,
    color: baseColor,
    roughness: isPupil ? 0.05 : isIris ? 0.14 : 0.10,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.025,
    reflectivity: 1.0,
    ior: 1.38, // Human corneal IOR (~1.376) for natural catchlights
    envMapIntensity: 1.5,
  });
}
